const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtemp, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');

const source = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9lVXAAAAAASUVORK5CYII=', 'base64');
const reportProfile = { formats: ['report'] };
const input = { imageBase64: source.toString('base64'), filename: '../../upload.png', exportProfile: reportProfile };
const webp = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
const png = (filename) => ({ filename, contentType: 'image/png', bytes: source });

function project() {
  return { width: 3, height: 1, activeLayerId: 'layer', layers: [{ id: 'layer', name: '主图', locked: false }], cells: ['A', 'A', 'A'] };
}

const editing = {
  inspectPattern(snapshot) {
    const passed = snapshot.cells.includes('A');
    return { passed, errors: passed ? [] : ['全空'], warnings: [], metrics: {} };
  },
  previewPatternEdit(snapshot, request) {
    const next = structuredClone(snapshot);
    const changes = request.operations[0].cells.map(({ x, y, colorId }) => {
      const before = next.cells[x];
      next.cells[x] = colorId;
      return { x, y, before, after: colorId };
    });
    return { project: next, changes, beforeQuality: this.inspectPattern(snapshot), afterQuality: this.inspectPattern(next) };
  },
};

const engine = {
  async generatePattern(bytes, options) {
    assert.deepEqual(bytes, source);
    const snapshot = project();
    if (options.name === '全空') snapshot.cells.fill(null);
    return { project: snapshot, previews: [png('original.png'), png('pixel-art.png'), png('pattern-preview.png')] };
  },
  async previewPattern(_project, profile, { changes }) {
    const previews = [png('pattern-preview.png')];
    if (changes?.length) previews.push(png('edit-comparison.png'));
    if (profile.formats.includes('board-pdf')) {
      for (let sheet = 1; sheet <= 11; sheet += 1) {
        previews.push(png(`board-preview-${String(sheet).padStart(2, '0')}.png`));
      }
    }
    return previews;
  },
  async renderExports(_project, profile, report) {
    const outputs = {
      report: { filename: 'quality-report.json', contentType: 'application/json', bytes: Buffer.from(JSON.stringify(report)) },
      png: png('pattern.png'),
    };
    return profile.formats.map((format) => outputs[format]);
  },
};

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t, options = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'beads-service-'));
  let service;
  t.after(async () => {
    await service?.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  async function start(overrides = {}) {
    const { createAgentPatternServer } = require('../agent-pattern-server.cjs');
    service = createAgentPatternServer({ dataDir, engine, editing, port: 0, logger: null, ...options, ...overrides });
    return (await service.listen()).url;
  }
  let url = await start();
  async function request(route, body, headers = {}, status = 200) {
    const response = await fetch(new URL(route, `${url}/`), {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (status !== null) assert.equal(response.status, status, status !== response.status ? await response.text() : route);
    return response;
  }
  async function json(route, body, status = 200, headers = {}) {
    return (await request(route, body, headers, status)).json();
  }
  async function ready(id, headers) {
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const state = await json(`/jobs/${id}`, undefined, 200, headers);
      if (state.status === 'ready') return state;
      assert.notEqual(state.status, 'failed', JSON.stringify(state.error));
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('生成任务长时间未完成');
  }
  return {
    dataDir, json, request, ready,
    async restart(beforeStart) {
      await service.close();
      beforeStart?.();
      url = await start();
    },
  };
}

function edits(state, x) {
  return {
    baseRevision: state.revisionId,
    layerId: 'layer',
    operations: [{ type: 'set_cells', cells: [{ x, y: 0, colorId: null }] }],
    constraints: { maxChangedCells: 1 },
  };
}

function review(revisionId, exportProfile = reportProfile) {
  return { revisionId, exportProfile, verdict: 'pass', findings: ['已检查轮廓'] };
}

test('幂等生成只进入一次队列，同键不同内容返回 409，并保留原图用于独立派生任务', async (t) => {
  let generated = 0;
  const app = await fixture(t, { engine: { ...engine, async generatePattern(...args) {
    generated += 1;
    return engine.generatePattern(...args);
  } } });
  const key = { 'idempotency-key': 'upload-1' };
  const first = await app.json('/jobs', input, 202, key);
  const saved = await app.ready(first.id);
  assert.deepEqual(saved.layers, [{ id: 'layer', name: '主图', locked: false }]);
  assert.equal((await app.json('/jobs', input, 202, key)).id, first.id);
  assert.equal((await app.json('/jobs', { ...input, options: { width: 54 } }, 409, key)).error.code, 'IDEMPOTENCY_CONFLICT');
  await app.restart();
  assert.equal((await app.json('/jobs', input, 202, key)).id, first.id);
  const derived = await app.json(`/jobs/${first.id}/regenerate`, { baseRevision: saved.revisionId, options: { width: 54 } }, 202);
  assert.notEqual(derived.id, first.id);
  assert.notEqual((await app.ready(derived.id)).revisionId, saved.revisionId);
  assert.equal((await app.ready(first.id)).revisionId, saved.revisionId);
  assert.equal(generated, 2);
});

test('生成保留原图和 A4 同版式预览，制品 URL 相对于 API 基址', async (t) => {
  const app = await fixture(t);
  const { id } = await app.json('/jobs', { ...input, options: { maxColors: 1 }, exportProfile: { formats: ['board-pdf'] } }, 202);
  const { previews } = await app.ready(id);
  assert.ok(previews.some(({ filename }) => filename === 'original.png'));
  const page = previews.find(({ filename }) => filename === 'board-preview-01.png');
  assert.ok(page);
  assert.equal(previews.filter(({ filename }) => filename.startsWith('board-preview-')).length, 11);
  assert.equal(new URL(page.url, 'https://example.test/beads/').pathname, `/beads/${page.url}`);
  const response = await app.request(page.url);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), source);
});

test('待处理上限和上传上限返回稳定 JSON', async (t) => {
  const blocked = deferred();
  t.after(blocked.resolve);
  const app = await fixture(t, {
    maxActiveJobs: 1, maxUploadBytes: source.length,
    engine: { ...engine, async generatePattern(...args) {
      await blocked.promise;
      return engine.generatePattern(...args);
    } },
  });
  assert.equal((await app.json('/jobs', { ...input, imageBase64: Buffer.concat([source, Buffer.of(0)]).toString('base64') }, 413)).error.code, 'UPLOAD_TOO_LARGE');
  assert.equal((await app.json('/jobs', { ...input, imageBase64: 'abcd===' }, 400)).error.code, 'INVALID_IMAGE');
  assert.equal((await app.json('/jobs', { ...input, options: { maxColors: 49 } }, 400)).error.code, 'INVALID_REQUEST');
  assert.equal((await app.json('/jobs', { ...input, options: { speckleReduction: 5 } }, 400)).error.code, 'INVALID_REQUEST');
  const job = await app.json('/jobs', input, 202);
  assert.equal((await app.json('/jobs', input, 429)).error.code, 'QUEUE_FULL');
  blocked.resolve();
  await app.ready(job.id);
  assert.ok((await app.json('/jobs', input, 202)).id);
});

test('生成队列先完成已开始的任务，再按接收顺序处理等待任务', async (t) => {
  const blocked = deferred();
  const started = deferred();
  t.after(blocked.resolve);
  const sequence = [];
  const app = await fixture(t, { engine: { ...engine, async generatePattern(bytes, options) {
    sequence.push(options.name);
    if (options.name === 'first') {
      started.resolve();
      await blocked.promise;
    }
    return engine.generatePattern(bytes, options);
  } } });
  async function enqueue(name) {
    return (await app.json('/jobs', { ...input, options: { name } }, 202)).id;
  }
  const first = await enqueue('first');
  await started.promise;
  const second = await enqueue('second');
  const third = await enqueue('third');
  assert.equal((await app.json(`/jobs/${first}`)).status, 'running');
  assert.equal((await app.json(`/jobs/${second}`)).status, 'queued');
  assert.equal((await app.json(`/jobs/${third}`)).status, 'queued');
  blocked.resolve();
  await app.ready(third);
  assert.deepEqual(sequence, ['first', 'second', 'third']);
});

test('重启会重新执行中断的任务且保持任务 ID', async (t) => {
  const app = await fixture(t);
  const { id } = await app.json('/jobs', input, 202);
  await app.ready(id);
  await app.restart(() => {
    const db = new DatabaseSync(path.join(app.dataDir, 'agent-pattern.sqlite'));
    db.prepare("UPDATE jobs SET status = 'running', revision_id = NULL WHERE id = ?").run(id);
    db.close();
  });
  assert.equal((await app.ready(id)).id, id);
});

test('并发提交两个同基线预览时只提交一个版本，旧预览和跨任务预览无法提交', async (t) => {
  const app = await fixture(t);
  const { id } = await app.json('/jobs', input, 202);
  const route = `/jobs/${id}`;
  const state = await app.ready(id);
  const a = await app.json(`${route}/edit-previews`, edits(state, 0), 201);
  const b = await app.json(`${route}/edit-previews`, edits(state, 1), 201);
  assert.deepEqual(a.changes, [{ x: 0, y: 0, before: 'A', after: null }]);
  const results = await Promise.all([a, b].map(({ previewId }) => app.request(`${route}/revisions`, { previewId }, {}, null)));
  assert.deepEqual(results.map(({ status }) => status).sort(), [201, 409]);
  const committed = await results.find(({ status }) => status === 201).json();
  const conflict = await results.find(({ status }) => status === 409).json();
  assert.equal(conflict.error.code, 'REVISION_CONFLICT');
  assert.equal(conflict.error.details.revisionId, committed.revisionId);
  const { id: other } = await app.json('/jobs', input, 202);
  await app.ready(other);
  assert.equal((await app.json(`/jobs/${other}/revisions`, { previewId: a.previewId }, 404)).error.code, 'PREVIEW_NOT_FOUND');
  assert.ok((await app.ready(id)).previews.some(({ filename }) => filename === 'original.png'));
});

test('质量报告与成品都要求同版本、同规范化配置、有效通过审查和客观质检', async (t) => {
  const app = await fixture(t);
  const { id } = await app.json('/jobs', input, 202);
  const route = `/jobs/${id}`;
  const { revisionId } = await app.ready(id);
  const wanted = { revisionId, exportProfile: reportProfile };
  assert.equal((await app.json(`${route}/exports`, wanted, 409)).error.code, 'REVIEW_REQUIRED');
  const approved = { ...reportProfile, transparentBackground: true, showColorCodes: true, showGuideLines: true };
  assert.deepEqual((await app.ready(id)).exportProfile, approved);
  await app.json(`${route}/reviews`, { revisionId, verdict: 'pass', findings: ['已检查轮廓'] }, 201);
  for (const profile of [{ formats: ['report', 'png'] }, { ...reportProfile, showGuideLines: false }]) {
    assert.equal((await app.json(`${route}/reviews`, review(revisionId, profile), 409)).error.code, 'EXPORT_PROFILE_MISMATCH');
    assert.equal((await app.json(`${route}/exports`, { revisionId, exportProfile: profile }, 409)).error.code, 'EXPORT_PROFILE_MISMATCH');
  }
  const { artifacts } = await app.json(`${route}/exports`, { revisionId, exportProfile: approved });
  const [artifact] = artifacts;
  const response = await app.request(artifact.url);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.equal(response.headers.get('content-length'), String(bytes.length));
  assert.equal(artifact.size, bytes.length);
  assert.equal(artifact.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(JSON.parse(bytes).revisionId, revisionId);
  const preview = await app.json(`${route}/edit-previews`, edits({ revisionId }, 0), 201);
  const changed = await app.json(`${route}/revisions`, { previewId: preview.previewId }, 201);
  assert.equal((await app.json(`${route}/exports`, { ...wanted, ...changed }, 409)).error.code, 'REVIEW_REQUIRED');
  await app.json(`${route}/reviews`, { ...review(revisionId), verdict: 'revise' }, 201);
  assert.equal((await app.json(artifact.url, undefined, 404)).error.code, 'ARTIFACT_NOT_FOUND');
  const failed = await app.json('/jobs', { ...input, options: { name: '全空' } }, 202);
  const failedRoute = `/jobs/${failed.id}`;
  const bad = await app.ready(failed.id);
  await app.json(`${failedRoute}/reviews`, review(bad.revisionId), 201);
  assert.equal((await app.json(`${failedRoute}/exports`, { ...wanted, revisionId: bad.revisionId }, 422)).error.code, 'QUALITY_GATE_FAILED');
});

test('独立审查令牌、跨任务制品隔离、错误的远程反代来源和制品有效期', async (t) => {
  let now = Date.now();
  const app = await fixture(t, { apiToken: 'api', reviewToken: 'review', now: () => now, artifactTtlMs: 100, jobTtlMs: 1000 });
  const api = { authorization: 'Bearer api' };
  const reviewer = { authorization: 'Bearer review' };
  const anon = await app.json('/jobs', input, 401, { 'x-forwarded-for': '203.0.113.1' });
  assert.equal(anon.error.code, 'AUTH_REQUIRED');
  const { id } = await app.json('/jobs', input, 202, api);
  const route = `/jobs/${id}`;
  const { revisionId, previews } = await app.ready(id, api);
  assert.equal((await app.json(`${route}/reviews`, review(revisionId), 403, api)).error.code, 'REVIEW_FORBIDDEN');
  await app.json(`${route}/reviews`, review(revisionId), 201, reviewer);
  assert.equal((await app.json('/jobs', input, 403, reviewer)).error.code, 'WRITE_FORBIDDEN');
  const exported = await app.json(`${route}/exports`, { revisionId, exportProfile: reportProfile }, 200, api);
  const { id: other } = await app.json('/jobs', input, 202, api);
  assert.equal((await app.json(previews[0].url.replace(id, other), undefined, 404, api)).error.code, 'ARTIFACT_NOT_FOUND');
  assert.equal((await app.json(exported.artifacts[0].url, undefined, 401)).error.code, 'AUTH_REQUIRED');
  now += 101;
  assert.equal((await app.json(exported.artifacts[0].url, undefined, 410, api)).error.code, 'ARTIFACT_EXPIRED');
  now += 1000;
  assert.equal((await app.json(route, undefined, 410, api)).error.code, 'JOB_EXPIRED');
});

test('匿名回环模式拒绝远程反代与跨站来源，导出复检失败不返回成品', async (t) => {
  const app = await fixture(t, { engine: { ...engine, async renderExports() { throw new Error('输出未通过复检'); } } });
  assert.equal((await app.json('/jobs', input, 401, { 'x-forwarded-for': '203.0.113.1' })).error.code, 'AUTH_REQUIRED');
  assert.equal((await app.json('/jobs', input, 401, { origin: 'https://other.invalid' })).error.code, 'AUTH_REQUIRED');
  const { id } = await app.json('/jobs', input, 202);
  const { revisionId } = await app.ready(id);
  await app.json(`/jobs/${id}/reviews`, review(revisionId), 201);
  const result = await app.json(`/jobs/${id}/exports`, { revisionId, exportProfile: reportProfile }, 422);
  assert.equal(result.error.code, 'ARTIFACT_GATE_FAILED');
  assert.equal(result.artifacts, undefined);
});

test('原始 WebP 以原字节进入生成队列并保留给派生任务', async (t) => {
  const app = await fixture(t, { engine: { ...engine, async generatePattern(bytes) {
    assert.deepEqual(bytes, webp);
    return { project: project(), previews: [png('original.png'), png('pixel-art.png'), png('pattern-preview.png')] };
  } } });
  const { id } = await app.json('/jobs', { ...input, imageBase64: webp.toString('base64'), filename: 'upload.webp' }, 202);
  const { revisionId } = await app.ready(id);
  const child = await app.json(`/jobs/${id}/regenerate`, { baseRevision: revisionId }, 202);
  assert.notEqual((await app.ready(child.id)).revisionId, revisionId);
});

test('渲染期间撤回通过审查会拦截正在生成的报告', async (t) => {
  const renderStarted = deferred();
  const blocked = deferred();
  t.after(blocked.resolve);
  const app = await fixture(t, { engine: { ...engine, async renderExports(...args) {
    renderStarted.resolve();
    await blocked.promise;
    return engine.renderExports(...args);
  } } });
  const { id } = await app.json('/jobs', input, 202);
  const route = `/jobs/${id}`;
  const { revisionId } = await app.ready(id);
  await app.json(`${route}/reviews`, review(revisionId), 201);
  const exporting = app.request(`${route}/exports`, { revisionId }, {}, null);
  await Promise.race([renderStarted.promise, exporting.then(() => assert.fail('导出未进入渲染'))]);
  await app.json(`${route}/reviews`, { ...review(revisionId), verdict: 'needs_human' }, 201);
  blocked.resolve();
  const response = await exporting;
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, 'REVIEW_REQUIRED');
});

test('过期预览及版本数量超限保留当前版本', async (t) => {
  let now = Date.now();
  const app = await fixture(t, { now: () => now, previewTtlMs: 100, maxRevisions: 1 });
  const { id } = await app.json('/jobs', input, 202);
  const route = `/jobs/${id}`;
  const state = await app.ready(id);
  const expired = await app.json(`${route}/edit-previews`, edits(state, 0), 201);
  now += 101;
  assert.equal((await app.json(`${route}/revisions`, { previewId: expired.previewId }, 410)).error.code, 'PREVIEW_EXPIRED');
  const active = await app.json(`${route}/edit-previews`, edits(state, 1), 201);
  assert.equal((await app.json(`${route}/revisions`, { previewId: active.previewId }, 429)).error.code, 'REVISION_LIMIT');
  assert.equal((await app.ready(id)).revisionId, state.revisionId);
});
