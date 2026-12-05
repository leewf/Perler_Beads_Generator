const { randomUUID } = require('node:crypto');
const { mkdirSync } = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { ApiError } = require('./protocol.cjs');

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS service_lock (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1), pid INTEGER NOT NULL, nonce TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, parent_id TEXT, filename TEXT NOT NULL, source BLOB,
  options TEXT NOT NULL, profile TEXT NOT NULL, status TEXT NOT NULL, revision_id TEXT,
  initial_revision TEXT, error TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_queue ON jobs(status, created_at);
CREATE INDEX IF NOT EXISTS jobs_expiry ON jobs(expires_at);
CREATE TABLE IF NOT EXISTS idempotency (
  owner TEXT NOT NULL, route TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  PRIMARY KEY(owner, route, key)
);
CREATE TABLE IF NOT EXISTS revisions (
  id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  project TEXT NOT NULL, quality TEXT NOT NULL, created_at INTEGER NOT NULL,
  base_revision TEXT, changes TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS revisions_job ON revisions(job_id);
CREATE TABLE IF NOT EXISTS previews (
  id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  base_revision TEXT NOT NULL, project TEXT, quality TEXT, changes TEXT, expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS previews_job ON previews(job_id);
CREATE TABLE IF NOT EXISTS reviews (
  id TEXT NOT NULL UNIQUE, revision_id TEXT NOT NULL REFERENCES revisions(id) ON DELETE CASCADE,
  profile TEXT NOT NULL, verdict TEXT NOT NULL, findings TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(revision_id, profile)
);
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, binding TEXT NOT NULL, review_id TEXT,
  filename TEXT NOT NULL, content_type TEXT NOT NULL, bytes BLOB,
  size INTEGER NOT NULL, sha256 TEXT NOT NULL, expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS artifacts_binding ON artifacts(job_id, kind, binding);
CREATE INDEX IF NOT EXISTS artifacts_expiry ON artifacts(expires_at);
`;

function processExists(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

function openStore(config) {
  const { dataDir, now, maxActiveJobs, maxStoredJobs, maxJobArtifactBytes, maxPreviews } = config;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dataDir, 'agent-pattern.sqlite'), { enableForeignKeyConstraints: true });
  function run(sql, ...params) { return db.prepare(sql).run(...params); }
  function get(sql, ...params) { return db.prepare(sql).get(...params); }
  function all(sql, ...params) { return db.prepare(sql).all(...params); }
  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const nonce = randomUUID();
  try {
    db.exec(SCHEMA);
    transaction(() => {
      const lock = get('SELECT pid FROM service_lock WHERE singleton = 1');
      if (lock && processExists(lock.pid)) throw new Error('数据目录已有运行中的图纸服务。');
      run('INSERT OR REPLACE INTO service_lock VALUES (1, ?, ?)', process.pid, nonce);
      run("UPDATE jobs SET status = 'queued' WHERE status = 'running' AND expires_at > ?", now());
    });
  } catch (error) {
    db.close();
    throw error;
  }

  function cleanup() {
    const time = now();
    transaction(() => {
      run('UPDATE artifacts SET bytes = NULL WHERE expires_at <= ? AND bytes IS NOT NULL', time);
      run('UPDATE jobs SET source = NULL WHERE expires_at <= ? AND source IS NOT NULL', time);
      run('UPDATE previews SET project = NULL, quality = NULL, changes = NULL WHERE expires_at <= ? AND project IS NOT NULL', time);
      run('DELETE FROM previews WHERE expires_at <= ?', time - config.jobTtlMs);
      run('DELETE FROM artifacts WHERE expires_at <= ?', time - config.jobTtlMs);
      run('DELETE FROM revisions WHERE job_id IN (SELECT id FROM jobs WHERE expires_at <= ?)', time);
      run('DELETE FROM jobs WHERE expires_at <= ?', time - config.jobTtlMs);
    });
  }

  function close() {
    run('DELETE FROM service_lock WHERE singleton = 1 AND nonce = ?', nonce);
    db.close();
  }

  function jobFor(id, owner) {
    const job = get(`SELECT id, owner, parent_id, filename, options, profile, status, revision_id,
      initial_revision, error, expires_at FROM jobs WHERE id = ? AND owner = ?`, id, owner);
    if (!job) throw new ApiError(404, 'JOB_NOT_FOUND', '任务不存在。');
    if (job.expires_at <= now()) throw new ApiError(410, 'JOB_EXPIRED', '任务已过期。');
    return job;
  }

  function enqueue({ owner, route, key, fingerprint, options, profile, filename, bytes, parentId, baseRevision }) {
    return transaction(() => {
      if (key) {
        const existing = get('SELECT * FROM idempotency WHERE owner = ? AND route = ? AND key = ?', owner, route, key);
        if (existing) {
          if (existing.fingerprint !== fingerprint) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', '相同幂等键对应的请求内容已变化。');
          return jobFor(existing.job_id, owner);
        }
      }
      if (parentId) {
        const parent = jobFor(parentId, owner);
        if (parent.revision_id !== baseRevision) throw revisionConflict(parent.revision_id);
        ({ source: bytes } = get('SELECT source FROM jobs WHERE id = ?', parentId));
      }
      const time = now();
      const counts = get(`SELECT count(*) AS stored, count(*) FILTER(WHERE status IN ('queued', 'running')) AS active
        FROM jobs WHERE expires_at > ?`, time);
      if (counts.active >= maxActiveJobs) throw new ApiError(429, 'QUEUE_FULL', '生成队列已满。');
      if (counts.stored >= maxStoredJobs) throw new ApiError(429, 'JOB_LIMIT', '已达到保留任务数量上限。');
      const jobId = randomUUID();
      run(`INSERT INTO jobs(id, owner, parent_id, filename, source, options, profile, status, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`, jobId, owner, parentId ?? null, filename, bytes,
      JSON.stringify(options), JSON.stringify(profile), time, time + config.jobTtlMs);
      if (key) run('INSERT INTO idempotency VALUES (?, ?, ?, ?, ?)', owner, route, key, fingerprint, jobId);
      return jobFor(jobId, owner);
    });
  }

  function claimJob() {
    return transaction(() => {
      const job = get(`SELECT id, source, options, profile, expires_at FROM jobs
        WHERE status = 'queued' AND expires_at > ? ORDER BY created_at, rowid LIMIT 1`, now());
      if (!job) return null;
      run("UPDATE jobs SET status = 'running' WHERE id = ?", job.id);
      return job;
    });
  }

  function addRevision(jobId, project, quality) {
    const revisionId = randomUUID();
    run("INSERT INTO revisions VALUES (?, ?, ?, ?, ?, NULL, '[]')", revisionId, jobId, JSON.stringify(project), JSON.stringify(quality), now());
    return revisionId;
  }

  function addArtifacts(jobId, kind, binding, entries, expiresAt, reviewId = null) {
    const stored = get('SELECT coalesce(sum(size), 0) AS size FROM artifacts WHERE job_id = ? AND bytes IS NOT NULL AND expires_at > ?', jobId, now());
    const incoming = entries.reduce((sum, entry) => sum + entry.size, 0);
    if (stored.size + incoming > maxJobArtifactBytes) throw new ApiError(429, 'ARTIFACT_LIMIT', '任务制品存储已达上限。');
    return entries.map((entry) => {
      const artifactId = randomUUID();
      run('INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        artifactId, jobId, kind, binding, reviewId, entry.filename, entry.contentType, entry.bytes, entry.size, entry.sha256, expiresAt);
      return artifactMetadata({ id: artifactId, job_id: jobId, filename: entry.filename, content_type: entry.contentType,
        sha256: entry.sha256, size: entry.size });
    });
  }

  function finishJob(job, snapshot, quality, entries) {
    transaction(() => {
      if (job.expires_at <= now()) return;
      const revisionId = addRevision(job.id, snapshot, quality);
      addArtifacts(job.id, 'revision', revisionId, entries, job.expires_at);
      run("UPDATE jobs SET status = 'ready', revision_id = ?, initial_revision = ? WHERE id = ?",
        revisionId, revisionId, job.id);
    });
  }

  function failJob(jobId, error) {
    run("UPDATE jobs SET status = 'failed', error = ? WHERE id = ? AND status = 'running'", JSON.stringify(error), jobId);
  }

  function revisionFor(jobId, revisionId) {
    const revision = get('SELECT * FROM revisions WHERE id = ? AND job_id = ?', revisionId, jobId);
    if (!revision) throw new ApiError(404, 'REVISION_NOT_FOUND', '版本不存在。');
    return { project: JSON.parse(revision.project), quality: JSON.parse(revision.quality) };
  }

  function state(job) {
    const result = { id: job.id, status: job.status, revisionId: job.revision_id, previews: [], quality: null,
      exportProfile: JSON.parse(job.profile), error: job.error ? JSON.parse(job.error) : null };
    if (!job.revision_id) return result;
    const { project, quality } = revisionFor(job.id, job.revision_id);
    const metadata = all(`SELECT id, job_id, filename, content_type, sha256, size FROM artifacts
      WHERE job_id = ? AND kind = 'revision' AND expires_at > ? AND bytes IS NOT NULL
      AND (binding = ? OR (binding = ? AND filename IN ('original.png','background.png','sampling-preview.png')))
      ORDER BY rowid`, job.id, now(), job.revision_id, job.initial_revision);
    return { ...result, previews: metadata.map(artifactMetadata), quality, width: project.width, height: project.height,
      activeLayerId: project.activeLayerId, layers: project.layers.map(({ id, name, locked }) => ({ id, name, locked })) };
  }

  function savePreview(job, baseRevision, project, quality, changes, entries) {
    return transaction(() => {
      assertCurrent(jobFor(job.id, job.owner), baseRevision);
      const count = get('SELECT count(*) AS count FROM previews WHERE job_id = ? AND expires_at > ?', job.id, now());
      if (count.count >= maxPreviews) throw new ApiError(429, 'PREVIEW_LIMIT', '任务的编辑预览数量已达上限。');
      const previewId = randomUUID();
      const expiresAt = Math.min(job.expires_at, now() + config.previewTtlMs);
      run('INSERT INTO previews VALUES (?, ?, ?, ?, ?, ?, ?)', previewId, job.id, baseRevision,
        JSON.stringify(project), JSON.stringify(quality), JSON.stringify(changes), expiresAt);
      const previews = addArtifacts(job.id, 'preview', previewId, entries, expiresAt);
      return { previewId, previews };
    });
  }

  function applyPreview(job, previewId) {
    return transaction(() => {
      const current = jobFor(job.id, job.owner);
      const preview = get('SELECT * FROM previews WHERE id = ? AND job_id = ?', previewId, job.id);
      if (!preview) throw new ApiError(404, 'PREVIEW_NOT_FOUND', '编辑预览不存在。');
      if (preview.expires_at <= now()) throw new ApiError(410, 'PREVIEW_EXPIRED', '编辑预览已过期。');
      assertCurrent(current, preview.base_revision);
      const { count } = get('SELECT count(*) AS count FROM revisions WHERE job_id = ?', job.id);
      if (count >= config.maxRevisions) throw new ApiError(429, 'REVISION_LIMIT', '任务的版本数量已达上限。');
      const revisionId = randomUUID();
      run('INSERT INTO revisions VALUES (?, ?, ?, ?, ?, ?, ?)', revisionId, job.id,
        preview.project, preview.quality, now(), preview.base_revision, preview.changes);
      const update = run('UPDATE jobs SET revision_id = ? WHERE id = ? AND revision_id = ?', revisionId, job.id, preview.base_revision);
      if (update.changes !== 1) throw revisionConflict(current.revision_id);
      run(`UPDATE artifacts SET kind = 'revision', binding = ?, expires_at = ?
        WHERE job_id = ? AND kind = 'preview' AND binding = ?`, revisionId, job.expires_at, job.id, previewId);
      return revisionId;
    });
  }

  function reviewFor(revisionId, profile) {
    return get('SELECT id, verdict, findings, created_at FROM reviews WHERE revision_id = ? AND profile = ?', revisionId, profile);
  }

  function saveReview(revisionId, profile, verdict, findings) {
    return transaction(() => {
      const previous = reviewFor(revisionId, profile);
      const reviewId = randomUUID();
      run(`INSERT INTO reviews VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(revision_id, profile) DO UPDATE SET
        id = excluded.id, verdict = excluded.verdict, findings = excluded.findings, created_at = excluded.created_at`,
      reviewId, revisionId, profile, verdict, JSON.stringify(findings), now());
      if (previous) run('UPDATE artifacts SET bytes = NULL WHERE review_id = ?', previous.id);
      return reviewId;
    });
  }

  function saveExports(job, revisionId, profile, reviewId, entries) {
    return transaction(() => {
      jobFor(job.id, job.owner);
      const review = reviewFor(revisionId, profile);
      if (review?.id !== reviewId || review.verdict !== 'pass') {
        throw new ApiError(409, 'REVIEW_REQUIRED', '导出期间对应审查已更新，请按当前审查结果重试。');
      }
      return addArtifacts(job.id, 'export', revisionId, entries, Math.min(job.expires_at, now() + config.artifactTtlMs), reviewId);
    });
  }

  function artifactFor(jobId, artifactId) {
    const artifact = get('SELECT * FROM artifacts WHERE id = ? AND job_id = ?', artifactId, jobId);
    if (!artifact) throw new ApiError(404, 'ARTIFACT_NOT_FOUND', '制品不存在。');
    if (artifact.expires_at <= now()) throw new ApiError(410, 'ARTIFACT_EXPIRED', '制品下载地址已过期。');
    const currentReview = artifact.review_id && get('SELECT verdict FROM reviews WHERE id = ?', artifact.review_id);
    if (!artifact.bytes || (artifact.kind === 'export' && currentReview?.verdict !== 'pass')) {
      throw new ApiError(404, 'ARTIFACT_NOT_FOUND', '制品不存在。');
    }
    return artifact;
  }

  return { cleanup, close, jobFor, enqueue, claimJob, finishJob, failJob, revisionFor, state, savePreview,
    applyPreview, reviewFor, saveReview, saveExports, artifactFor };
}

function artifactMetadata(row) {
  return { filename: row.filename, contentType: row.content_type, url: `jobs/${row.job_id}/artifacts/${row.id}`,
    sha256: row.sha256, size: row.size };
}

function revisionConflict(revisionId) {
  return new ApiError(409, 'REVISION_CONFLICT', '基线版本已更新。', { revisionId });
}

function assertCurrent(job, revisionId) {
  if (job.status !== 'ready') throw new ApiError(409, 'JOB_NOT_READY', '任务尚未生成可编辑的版本。');
  if (job.revision_id !== revisionId) throw revisionConflict(job.revision_id);
}

module.exports = { openStore, assertCurrent };
