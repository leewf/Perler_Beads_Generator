const http = require('node:http');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { openStore, assertCurrent } = require('./agent-service/store.cjs');
const { ApiError, ID, artifactEntries, authenticate, canonical, decodeImage, fields, hash, id, invalid,
  loopback, normalizeOptions, normalizeProfile, readJson } = require('./agent-service/protocol.cjs');

const MIB = 1024 * 1024;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const SUBRESOURCES = ['regenerate', 'edit-previews', 'revisions', 'reviews', 'exports'];
const PREVIEW_FIELDS = ['baseRevision', 'layerId', 'operations', 'constraints'];
const REVIEW_FIELDS = ['revisionId', 'exportProfile', 'verdict', 'findings'];

function configuration(overrides) {
  const config = {
    host: process.env.BEADS_HOST || '127.0.0.1',
    port: process.env.BEADS_PORT === undefined ? 8787 : Number(process.env.BEADS_PORT),
    dataDir: process.env.BEADS_DATA_DIR || path.resolve('.agent-pattern-data'),
    apiToken: process.env.BEADS_API_TOKEN || '',
    reviewToken: process.env.BEADS_REVIEW_TOKEN || '',
    now: Date.now,
    logger: console,
    maxUploadBytes: 12 * MIB,
    maxRequestBytes: 256 * 1024,
    maxActiveJobs: 16,
    maxStoredJobs: 64,
    maxPreviews: 32,
    maxRevisions: 32,
    maxArtifactBytes: 48 * MIB,
    maxJobArtifactBytes: 128 * MIB,
    maxConcurrentOperations: 2,
    jobTtlMs: 24 * HOUR,
    previewTtlMs: 30 * MINUTE,
    artifactTtlMs: 15 * MINUTE,
    engineTimeoutMs: 5 * MINUTE,
    ...overrides,
  };
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) throw new Error('BEADS_PORT 端口无效。');
  for (const [key, value] of Object.entries(config)) {
    if ((key.startsWith('max') || key.endsWith('Ms')) && (!Number.isSafeInteger(value) || value < 1)) {
      throw new Error(`${key} 须为正整数。`);
    }
  }
  for (const token of [config.apiToken, config.reviewToken]) {
    if (typeof token !== 'string' || (token && !/^[!-~]{1,1024}$/.test(token))) throw new Error('Bearer 令牌配置无效。');
  }
  if (config.apiToken && config.apiToken === config.reviewToken) throw new Error('API 和独立审查令牌须使用不同值。');
  if (!loopback(config.host) && !config.apiToken) throw new Error('监听非回环地址须配置 BEADS_API_TOKEN。');
  return config;
}

function engineWorker(method, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'agent-service', 'engine-worker.cjs'), { workerData: { method, args } });
    const timer = setTimeout(() => {
      reject(new Error('图纸适配器执行超时。'));
      void worker.terminate();
    }, timeoutMs);
    worker.once('message', (result) => {
      clearTimeout(timer);
      resolve(result);
      void worker.terminate();
    });
    worker.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    worker.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('图纸适配器在返回结果前退出。'));
    });
  });
}

function respond(res, status, value) {
  const bytes = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': bytes.length });
  res.end(bytes);
}

function findRoute(req) {
  const parts = req.url?.split('?')[0].split('/');
  if (!parts || parts[0] !== '' || parts[1] !== 'jobs') return null;
  if (parts.length === 2) return { action: 'create', method: 'POST' };
  if (!ID.test(parts[2])) return null;
  const jobId = parts[2];
  if (parts.length === 3) return { action: 'status', method: 'GET', jobId };
  const action = parts[3];
  if (parts.length === 4 && SUBRESOURCES.includes(action)) return { action, method: 'POST', jobId };
  if (parts.length === 5 && action === 'artifacts' && ID.test(parts[4])) {
    return { action, method: 'GET', jobId, artifactId: parts[4] };
  }
  return null;
}

function publicError(error) {
  return error instanceof ApiError ? error : new ApiError(500, 'INTERNAL_ERROR', '图纸服务内部错误。');
}

function strictFindings(value, verdict) {
  const optional = verdict !== 'pass' && value === undefined;
  if (optional) return [];
  if (!Array.isArray(value) || value.length > 32 || (value.length === 0 && verdict === 'pass')) {
    throw invalid('findings 须为审查证据数组，通过审查时须包含至少一条证据。');
  }
  for (const entry of value) {
    if (typeof entry === 'string' && entry.trim().length > 0 && entry.length <= 2048) continue;
    if (entry && typeof entry === 'object' && !Array.isArray(entry) && Object.keys(entry).length > 0 && JSON.stringify(entry).length <= 4096) continue;
    throw invalid('findings 每项须为非空文本或证据对象。');
  }
  return value;
}

function checkedQuality(quality) {
  if (!quality || typeof quality.passed !== 'boolean' || !Array.isArray(quality.errors) || !Array.isArray(quality.warnings) ||
    !quality.metrics || typeof quality.metrics !== 'object') throw new Error('编辑模块返回的质检结果无效。');
  return quality;
}

function profileFor(job, requested) {
  const stored = JSON.parse(job.profile);
  if (requested === undefined) return stored;
  if (canonical(normalizeProfile(requested)) !== canonical(stored)) {
    throw new ApiError(409, 'EXPORT_PROFILE_MISMATCH', '审查与导出须使用该任务预览所用的导出配置。', { exportProfile: stored });
  }
  return stored;
}

function createAgentPatternServer(overrides = {}) {
  const config = configuration(overrides);
  const store = openStore(config);
  const inspectModule = () => config.editing ?? import('../generated/dist/src/editing/index.js');
  const runEngine = (method, ...args) => config.engine
    ? config.engine[method](...args)
    : engineWorker(method, args, config.engineTimeoutMs);
  let working = null;
  let closing = false;
  let closePromise;
  let uploads = 0;
  let operations = 0;

  function log(message, error) {
    config.logger?.error(message, error);
  }

  function sweep() {
    try { store.cleanup(); } catch (error) { log('清理过期任务和制品失败。', error); }
  }

  async function generate(job) {
    try {
      const options = JSON.parse(job.options);
      const { project, previews } = await runEngine('generatePattern', Buffer.from(job.source), options);
      const editing = await inspectModule();
      const quality = checkedQuality(editing.inspectPattern(project, options.maxColors));
      const profile = JSON.parse(job.profile);
      const outputs = new Map(previews.map((preview) => [preview.filename, preview]));
      if (!profile.transparentBackground || !profile.showColorCodes || !profile.showGuideLines || profile.formats.includes('board-pdf')) {
        const rendered = await runEngine('previewPattern', project, profile, {});
        if (!rendered.some(({ filename }) => filename === 'pattern-preview.png')) {
          throw new Error('适配器缺少配置对应的标注预览。');
        }
        for (const preview of rendered) outputs.set(preview.filename, preview);
      }
      const entries = artifactEntries([...outputs.values()], config.maxArtifactBytes);
      store.finishJob(job, project, quality, entries);
    } catch (error) {
      log(`任务 ${job.id} 生成失败。`, error);
      const fault = error instanceof ApiError ? error : new ApiError(422, 'GENERATION_FAILED', '原图生成失败，请检查原图和生成选项。');
      store.failJob(job.id, fault.toJSON());
    }
  }

  function wake() {
    if (closing || working) return;
    working = new Promise((resolve) => setImmediate(resolve)).then(async () => {
      while (!closing) {
        const job = store.claimJob();
        if (!job) break;
        await generate(job);
      }
    }).catch((error) => log('生成队列执行失败。', error)).finally(() => { working = null; });
  }

  function idempotency(req) {
    const key = req.headers['idempotency-key'];
    if (key !== undefined && !IDEMPOTENCY_KEY.test(key)) throw invalid('Idempotency-Key 格式无效。');
    return key;
  }

  async function createJob(req, actor) {
    if (uploads >= config.maxConcurrentOperations) throw new ApiError(429, 'UPLOAD_BUSY', '上传并发已达上限。');
    uploads += 1;
    try {
      const cap = Math.ceil(config.maxUploadBytes / 3) * 4 + config.maxRequestBytes;
      const body = await readJson(req, cap, 'UPLOAD_TOO_LARGE');
      fields(body, ['imageBase64', 'filename', 'options', 'exportProfile'], '创建任务');
      if (typeof body.filename !== 'string' || !body.filename.trim() || body.filename.length > 255 || /[\x00-\x1f\x7f]/.test(body.filename)) {
        throw invalid('filename 须为有效的原图文件名。');
      }
      const bytes = decodeImage(body.imageBase64, config.maxUploadBytes);
      // 原图名只用于工程显示，从不进入文件系统路径。
      const filename = path.posix.basename(body.filename.replaceAll('\\', '/'));
      if (!filename || filename === '.' || filename === '..') throw invalid('filename 须包含文件名。');
      const name = filename.replace(/\.[^.]*$/, '').trim().slice(0, 120) || '拼豆图纸';
      const options = normalizeOptions(body.options, { name, width: 52, maxColors: 24 });
      const profile = normalizeProfile(body.exportProfile);
      const fingerprint = hash(canonical({ image: hash(bytes), filename, options, profile }));
      return store.enqueue({ owner: actor.owner, route: 'create', key: idempotency(req), fingerprint, filename, bytes, options, profile });
    } finally {
      uploads -= 1;
    }
  }

  function regenerate(req, job, body) {
    fields(body, ['baseRevision', 'options'], '重新生成');
    const baseRevision = id(body.baseRevision, 'baseRevision');
    const options = normalizeOptions(body.options, JSON.parse(job.options));
    const fingerprint = hash(canonical({ baseRevision, options }));
    return store.enqueue({ owner: job.owner, route: `regenerate/${job.id}`, key: idempotency(req), fingerprint,
      parentId: job.id, baseRevision, options, profile: JSON.parse(job.profile), filename: job.filename });
  }

  async function previewEdit(job, body) {
    fields(body, PREVIEW_FIELDS, '编辑预览');
    const baseRevision = id(body.baseRevision, 'baseRevision');
    assertCurrent(job, baseRevision);
    if (typeof body.layerId !== 'string' || !body.layerId || body.layerId.length > 128 ||
      !Array.isArray(body.operations) || body.operations.length < 1 || body.operations.length > 64) {
      throw invalid('layerId 或 operations 无效。');
    }
    const constraints = fields(body.constraints ?? {}, ['protectedRegions', 'maxChangedCells'], 'constraints');
    const { project } = store.revisionFor(job.id, baseRevision);
    const editing = await inspectModule();
    const options = JSON.parse(job.options);
    let edited;
    try {
      edited = await editing.previewPatternEdit(project, { layerId: body.layerId, operations: body.operations,
        constraints: { ...constraints, maxColors: options.maxColors } });
    } catch (error) {
      throw new ApiError(400, 'INVALID_EDIT', error.message || '编辑操作无效。');
    }
    const before = checkedQuality(edited.beforeQuality);
    const after = checkedQuality(edited.afterQuality);
    const rendered = await runEngine('previewPattern', edited.project, JSON.parse(job.profile), { baseProject: project, changes: edited.changes });
    const entries = artifactEntries(rendered, config.maxArtifactBytes);
    const result = store.savePreview(job, baseRevision, edited.project, after, edited.changes, entries);
    return { ...result, changes: edited.changes, quality: { before, after } };
  }

  function applyEdit(job, body) {
    fields(body, ['previewId'], '保存版本');
    return { revisionId: store.applyPreview(job, id(body.previewId, 'previewId')) };
  }

  function recordReview(job, body, actor) {
    if (!actor.reviewer) throw new ApiError(403, 'REVIEW_FORBIDDEN', '当前令牌缺少审查权限。');
    fields(body, REVIEW_FIELDS, '提交审查');
    const revisionId = id(body.revisionId, 'revisionId');
    const profile = profileFor(job, body.exportProfile);
    if (!['pass', 'revise', 'needs_human'].includes(body.verdict)) throw invalid('审查 verdict 无效。');
    const findings = strictFindings(body.findings, body.verdict);
    store.revisionFor(job.id, revisionId);
    const reviewId = store.saveReview(revisionId, canonical(profile), body.verdict, findings);
    return { reviewId, revisionId, exportProfile: profile, verdict: body.verdict };
  }

  async function exportRevision(job, body) {
    fields(body, ['revisionId', 'exportProfile'], '导出');
    const revisionId = id(body.revisionId, 'revisionId');
    const profile = profileFor(job, body.exportProfile);
    const profileKey = canonical(profile);
    const { project } = store.revisionFor(job.id, revisionId);
    const review = store.reviewFor(revisionId, profileKey);
    if (review?.verdict !== 'pass') throw new ApiError(409, 'REVIEW_REQUIRED', '该版本和导出配置需要有效的通过审查。');
    const editing = await inspectModule();
    const quality = checkedQuality(editing.inspectPattern(project, JSON.parse(job.options).maxColors));
    if (!quality.passed || quality.errors.length > 0) {
      throw new ApiError(422, 'QUALITY_GATE_FAILED', '该版本未通过客观质检。', { quality });
    }
    const report = { revisionId, exportProfile: profile, quality, review: { id: review.id, verdict: review.verdict,
      findings: JSON.parse(review.findings), reviewedAt: new Date(review.created_at).toISOString() } };
    let entries;
    try {
      const outputs = await runEngine('renderExports', project, profile, report);
      entries = artifactEntries(outputs, config.maxArtifactBytes, profile);
    } catch (error) {
      log(`任务 ${job.id} 版本 ${revisionId} 的成品未通过复检。`, error);
      throw new ApiError(422, 'ARTIFACT_GATE_FAILED', '成品未通过导出复检。');
    }
    return { revisionId, artifacts: store.saveExports(job, revisionId, profileKey, review.id, entries) };
  }

  async function withOperation(operation) {
    if (operations >= config.maxConcurrentOperations) throw new ApiError(429, 'OPERATION_BUSY', '渲染并发已达上限。');
    operations += 1;
    try { return await operation(); } finally { operations -= 1; }
  }

  function sendArtifact(res, job, artifactId) {
    const artifact = store.artifactFor(job.id, artifactId);
    res.writeHead(200, { 'Content-Type': artifact.content_type, 'Content-Length': artifact.size,
      'Content-Disposition': `attachment; filename="${artifact.filename}"`, 'Content-Security-Policy': "default-src 'none'; sandbox" });
    res.end(Buffer.from(artifact.bytes));
  }

  async function dispatch(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const actor = authenticate(req, config);
      const route = findRoute(req);
      if (!route) throw new ApiError(404, 'ROUTE_NOT_FOUND', '接口不存在。');
      if (req.method !== route.method) {
        res.setHeader('Allow', route.method);
        throw new ApiError(405, 'METHOD_NOT_ALLOWED', '该接口不支持此请求方法。');
      }
      if (closing) throw new ApiError(503, 'SERVICE_CLOSING', '图纸服务正在停止。');
      if (route.method === 'POST' && route.action !== 'reviews' && !actor.writer) {
        throw new ApiError(403, 'WRITE_FORBIDDEN', '审查令牌仅可读取任务并提交审查。');
      }
      if (route.action === 'create') {
        const job = await createJob(req, actor);
        wake();
        return respond(res, 202, store.state(job));
      }
      let job = store.jobFor(route.jobId, actor.owner);
      if (route.action === 'status') return respond(res, 200, store.state(job));
      if (route.action === 'artifacts') return sendArtifact(res, job, route.artifactId);

      const body = await readJson(req, config.maxRequestBytes);
      job = store.jobFor(route.jobId, actor.owner);
      switch (route.action) {
        case 'regenerate': {
          const generated = regenerate(req, job, body);
          wake();
          return respond(res, 202, store.state(generated));
        }
        case 'edit-previews': return respond(res, 201, await withOperation(() => previewEdit(job, body)));
        case 'revisions': return respond(res, 201, applyEdit(job, body));
        case 'reviews': return respond(res, 201, recordReview(job, body, actor));
        case 'exports': return respond(res, 200, await withOperation(() => exportRevision(job, body)));
      }
    } catch (error) {
      const fault = publicError(error);
      if (fault !== error) log('处理 API 请求失败。', error);
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      if (!req.complete) {
        res.setHeader('Connection', 'close');
        req.resume();
      }
      if (fault.status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
      if (fault.status === 429) res.setHeader('Retry-After', '1');
      return respond(res, fault.status, { error: fault.toJSON() });
    }
  }

  const server = http.createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, dispatch);
  server.on('clientError', (_error, socket) => {
    if (!socket.writable) return socket.destroy();
    const body = JSON.stringify({ error: { code: 'INVALID_HTTP_REQUEST', message: 'HTTP 请求格式错误。' } });
    socket.end(`HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  });
  const timer = setInterval(() => { sweep(); wake(); }, MINUTE);
  timer.unref();

  async function listen() {
    const host = config.host === 'localhost' ? '127.0.0.1' : config.host;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host, port: config.port }, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    sweep();
    wake();
    const address = server.address();
    const addressHost = address.family === 'IPv6' ? `[${address.address}]` : address.address;
    return { ...address, url: `http://${addressHost}:${address.port}` };
  }

  function close() {
    if (closePromise) return closePromise;
    closing = true;
    clearInterval(timer);
    closePromise = (async () => {
      await new Promise((resolve) => server.close(resolve));
      await working;
      store.close();
    })();
    return closePromise;
  }

  return { listen, close };
}

async function main() {
  let service;
  try {
    service = createAgentPatternServer();
    const { url } = await service.listen();
    console.log(`拼豆图纸服务已监听 ${url}`);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void service.close(); });
  } catch (error) {
    await service?.close();
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (require.main === module) void main();
module.exports = { createAgentPatternServer };
