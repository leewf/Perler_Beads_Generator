const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { createServer } = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const cli = path.join(__dirname, 'beads-cli.cjs');
const token = 'cli-test-token';
const file = Buffer.from([0, 10, 128, 255]);
const sha256 = createHash('sha256').update(file).digest('hex');
const artifact = { filename: 'pattern.png', contentType: 'image/png', url: '/file', sha256, size: 4 };
const ready = { id: 'job-1', status: 'ready', revisionId: 'rev-1', previews: [artifact], quality: {}, error: null };

async function mockServer(t, handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    try {
      const buffers = [];
      for await (const chunk of req) buffers.push(chunk);
      const rawBody = Buffer.concat(buffers).toString();
      const request = {
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        body: rawBody ? JSON.parse(rawBody) : undefined,
      };
      requests.push(request);
      await handler({ ...request, idempotencyKey: req.headers['idempotency-key'] }, res);
    } catch (error) {
      res.destroy(error);
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

async function fixtures(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'beads-cli-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function jsonFile(dir, name, value) {
  const filename = path.join(dir, name);
  await fs.writeFile(filename, JSON.stringify(value));
  return filename;
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(value));
}

function runWithEnv(url, overrides, ...args) {
  return new Promise(resolve => {
    const env = { ...process.env, BEADS_API_URL: url, BEADS_API_TOKEN: token, BEADS_REVIEW_TOKEN: '', ...overrides };
    execFile(process.execPath, [cli, ...args], { timeout: 5000, env }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code : 0, stdout, stderr });
    });
  });
}

function run(url, ...args) {
  return runWithEnv(url, {}, ...args);
}

function success(result) {
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

function failed(result, exitCode, code) {
  assert.equal(result.code, exitCode, result.stderr);
  assert.equal(result.stdout, '');
  const payload = JSON.parse(result.stderr);
  assert.equal(payload.error.code, code);
  assert.equal(typeof payload.error.message, 'string');
  return payload.error;
}

test('参数缺失、多余、未知或重复时输出结构化错误，且不发请求', async t => {
  const api = await mockServer(t, (_, res) => sendJson(res, 200, ready));
  const invalid = [
    [], ['unrecognized'], ['status'], ['status', 'job', 'extra'], ['status', '--job'],
    ['generate', 'input.png', '--unexpected', 'x'], ['generate', 'input.png', '--profile'],
    ['generate', 'input.png', '--profile', 'a', '--profile', 'b'],
    ['download', 'manifest.json'], ['apply-edit', '..', 'preview'],
  ];
  for (const args of invalid) failed(await run(api.url, ...args), 2, 'USAGE_ERROR');
  assert.deepEqual(api.requests, []);
});

test('生成上传 Base64 原图，并转发选项及导出配置', async t => {
  const dir = await fixtures(t);
  const api = await mockServer(t, (_, res) => sendJson(res, 202, ready));
  const image = path.join(dir, 'input.png');
  await fs.writeFile(image, file);
  const options = await jsonFile(dir, 'options.json', { maxColors: 12 });
  const profile = await jsonFile(dir, 'profile.json', { formats: ['png'] });
  assert.deepEqual(success(await run(api.url, 'generate', image, '--options', options, '--profile', profile)), ready);
  assert.deepEqual(api.requests, [{
    method: 'POST', url: '/jobs', authorization: `Bearer ${token}`,
    body: { filename: 'input.png', imageBase64: 'AAqA/w==', options: { maxColors: 12 }, exportProfile: { formats: ['png'] } },
  }]);
});

test('状态保留服务返回的四种任务状态和错误字段', async t => {
  const statuses = ['queued', 'running', 'ready', 'failed'];
  const api = await mockServer(t, ({ url }, res) => {
    const status = url.split('/').pop();
    sendJson(res, 200, { ...ready, status, error: status === 'failed' ? { code: 'GEN_FAILED' } : null });
  });
  for (const status of statuses) {
    assert.deepEqual(success(await run(`${api.url}/agent`, 'status', status)), {
      ...ready, status, error: status === 'failed' ? { code: 'GEN_FAILED' } : null,
    });
  }
  assert.deepEqual(api.requests.map(({ method, url }) => [method, url]), statuses.map(status => ['GET', `/agent/jobs/${status}`]));
});

test('编辑、采用预览、审查、导出与重生成走对应 HTTP 路由', async t => {
  const dir = await fixtures(t);
  const api = await mockServer(t, (_, res) => sendJson(res, 200, { received: true }));
  const edit = { baseRevision: 'rev-1', operations: [], layerId: 'layer-1' };
  const review = { revisionId: 'rev-1', verdict: 'pass', findings: [], exportProfile: { formats: ['png'] } };
  const exports = { revisionId: 'rev-1', exportProfile: { formats: ['png'] } };
  const regenerate = { baseRevision: 'rev-1', options: { maxColors: 18 } };
  const commands = [
    ['preview-edit', 'edit-previews', edit], ['apply-edit', 'revisions', { previewId: 'preview-1' }],
    ['review', 'reviews', review], ['export', 'exports', exports], ['regenerate', 'regenerate', regenerate],
  ];
  for (const [command, , body] of commands) {
    const arg = command === 'apply-edit' ? 'preview-1' : await jsonFile(dir, `${command}.json`, body);
    assert.deepEqual(success(await run(api.url, command, 'job/1', arg)), { received: true });
  }
  assert.deepEqual(api.requests, commands.map(([, route, body]) => ({
    method: 'POST', url: `/jobs/job%2F1/${route}`, authorization: `Bearer ${token}`, body,
  })));
});

test('仅 review 使用独立审查令牌，其他命令使用 API 令牌', async t => {
  const dir = await fixtures(t);
  const review = await jsonFile(dir, 'review.json', { revisionId: 'rev-1', verdict: 'pass' });
  const api = await mockServer(t, (_, res) => sendJson(res, 200, ready));
  const env = { BEADS_REVIEW_TOKEN: 'review-test-token' };
  success(await runWithEnv(api.url, env, 'review', 'job-1', review));
  success(await runWithEnv(api.url, env, 'status', 'job-1'));
  assert.deepEqual(api.requests.map(({ authorization }) => authorization), ['Bearer review-test-token', `Bearer ${token}`]);
});

test('生成和重生成传送幂等键，并在本地拒绝无效值', async t => {
  const dir = await fixtures(t);
  const keys = [];
  const api = await mockServer(t, ({ idempotencyKey }, res) => {
    keys.push(idempotencyKey);
    sendJson(res, 202, ready);
  });
  const image = path.join(dir, 'input.png');
  await fs.writeFile(image, file);
  const regenerate = await jsonFile(dir, 'regenerate.json', { baseRevision: 'rev-1', options: {} });
  success(await run(api.url, 'generate', image, '--idempotency-key', 'initial:01'));
  success(await run(api.url, 'regenerate', 'job-1', regenerate, '--idempotency-key', 'retry.2'));
  failed(await run(api.url, 'generate', image, '--idempotency-key', 'invalid key'), 2, 'USAGE_ERROR');
  failed(await run(api.url, 'regenerate', 'job-1', regenerate, '--idempotency-key', 'a'.repeat(129)), 2, 'USAGE_ERROR');
  assert.deepEqual(keys, ['initial:01', 'retry.2']);
});

test('无效的请求 JSON 不会发到 API', async t => {
  const dir = await fixtures(t);
  const api = await mockServer(t, (_, res) => sendJson(res, 200, ready));
  const bad = path.join(dir, 'bad.json');
  await fs.writeFile(bad, '{');
  failed(await run(api.url, 'review', 'job-1', bad), 2, 'INVALID_JSON');
  const array = await jsonFile(dir, 'array.json', []);
  failed(await run(api.url, 'review', 'job-1', array), 2, 'INVALID_JSON');
  assert.deepEqual(api.requests, []);
});

test('API 409 保留服务错误代码、详情及 HTTP 状态', async t => {
  const api = await mockServer(t, (_, res) => sendJson(res, 409, {
    error: { code: 'STALE_REVISION', message: '版本已更新', details: { revisionId: 'rev-2' } },
  }));
  assert.deepEqual(failed(await run(api.url, 'apply-edit', 'job-1', 'preview-1'), 1, 'STALE_REVISION'), {
    code: 'STALE_REVISION', message: '版本已更新', status: 409, details: { revisionId: 'rev-2' },
  });
});

test('API 请求不跟随重定向', async t => {
  const api = await mockServer(t, (_, res) => res.writeHead(308, { Location: '/other' }).end());
  failed(await run(api.url, 'apply-edit', 'job-1', 'preview-1'), 1, 'REDIRECT_ERROR');
  assert.deepEqual(api.requests.map(request => request.url), ['/jobs/job-1/revisions']);
});

test('下载状态预览、导出成品及直接数组清单，返回校验后的绝对路径', async t => {
  const dir = await fixtures(t);
  const api = await mockServer(t, (_, res) => res.end(file));
  const manifests = [ready, { revisionId: 'rev-1', artifacts: [{ ...artifact, url: 'file' }] }, [artifact]];
  for (const [index, manifest] of manifests.entries()) {
    const manifestFile = await jsonFile(dir, `manifest-${index}.json`, manifest);
    const output = path.join(dir, `out-${index}`);
    assert.deepEqual(success(await run(`${api.url}/agent`, 'download', manifestFile, '--out', output)), {
      files: [{ filename: 'pattern.png', path: path.join(output, 'pattern.png'), sha256, size: 4 }],
    });
    assert.deepEqual(await fs.readFile(path.join(output, 'pattern.png')), file);
    assert.deepEqual(await fs.readdir(output), ['pattern.png']);
  }
  assert.deepEqual(api.requests.map(request => [request.url, request.authorization]), [
    ['/file', `Bearer ${token}`], ['/agent/file', `Bearer ${token}`], ['/file', `Bearer ${token}`],
  ]);
});

test('跨源直链和重定向不发送密钥，返回原源时也不恢复密钥', async t => {
  const dir = await fixtures(t);
  let api;
  const cdn = await mockServer(t, ({ url }, res) => {
    if (url === '/return') return res.writeHead(302, { Location: `${api.url}/file` }).end();
    res.end(file);
  });
  api = await mockServer(t, ({ url }, res) => {
    if (url === '/redirect') return res.writeHead(302, { Location: `${cdn.url}/return` }).end();
    res.end(file);
  });
  const manifest = await jsonFile(dir, 'manifest.json', [
    { ...artifact, filename: 'direct.png', url: `${cdn.url}/direct` },
    { ...artifact, filename: 'redirect.png', url: '/redirect' },
  ]);
  assert.equal(success(await run(api.url, 'download', manifest, '--out', path.join(dir, 'out'))).files.length, 2);
  assert.deepEqual(cdn.requests.map(({ url, authorization }) => [url, authorization]), [['/direct', undefined], ['/return', undefined]]);
  assert.deepEqual(api.requests.map(({ url, authorization }) => [url, authorization]), [['/redirect', `Bearer ${token}`], ['/file', undefined]]);
});

test('停止循环跳转和非 HTTP 制品跳转', async t => {
  const dir = await fixtures(t);
  const api = await mockServer(t, ({ url }, res) => {
    const location = url === '/loop' ? '/loop' : 'file:///local.png';
    res.writeHead(302, { Location: location }).end();
  });
  for (const [index, url] of ['/loop', '/unsafe'].entries()) {
    const manifest = await jsonFile(dir, `manifest-${index}.json`, [{ ...artifact, url }]);
    failed(await run(api.url, 'download', manifest, '--out', path.join(dir, 'out')), 1, 'REDIRECT_ERROR');
  }
  assert.ok(api.requests.length <= 7);
});

test('制品过期时保留服务错误代码、详情及 HTTP 状态', async t => {
  const dir = await fixtures(t);
  const output = path.join(dir, 'out');
  const error = { code: 'ARTIFACT_EXPIRED', message: '制品地址已过期', details: { artifactId: 'artifact-1' } };
  const api = await mockServer(t, (_, res) => sendJson(res, 410, { error }));
  const manifest = await jsonFile(dir, 'manifest.json', [artifact]);
  assert.deepEqual(failed(await run(api.url, 'download', manifest, '--out', output), 1, 'ARTIFACT_EXPIRED'), {
    ...error, status: 410,
  });
  assert.deepEqual(await fs.readdir(output), []);
});

test('SHA-256 或字节数不符时清理临时文件', async t => {
  const dir = await fixtures(t);
  const api = await mockServer(t, (_, res) => res.end(file));
  const cases = [
    [{ sha256: '0'.repeat(64) }, 'HASH_MISMATCH'], [{ size: 3 }, 'SIZE_MISMATCH'], [{ size: 5 }, 'SIZE_MISMATCH'],
  ];
  const output = path.join(dir, 'out');
  await fs.mkdir(output);
  for (const [index, [override, error]] of cases.entries()) {
    const manifest = await jsonFile(dir, `manifest-${index}.json`, [{ ...artifact, ...override }]);
    failed(await run(api.url, 'download', manifest, '--out', output), 1, error);
    assert.deepEqual(await fs.readdir(output), []);
  }
});

test('多件下载中断后重跑同一清单，只请求尚未保存的制品', async t => {
  const dir = await fixtures(t);
  const output = path.join(dir, 'out');
  let secondReady = false;
  const api = await mockServer(t, ({ url }, res) => {
    if (url === '/second' && !secondReady) return sendJson(res, 503, { error: { code: 'UNAVAILABLE', message: '暂不可用' } });
    res.end(file);
  });
  const manifest = await jsonFile(dir, 'manifest.json', [artifact, { ...artifact, filename: 'second.png', url: '/second' }]);
  failed(await run(api.url, 'download', manifest, '--out', output), 1, 'UNAVAILABLE');
  assert.deepEqual(await fs.readdir(output), ['pattern.png']);
  assert.deepEqual(await fs.readFile(path.join(output, 'pattern.png')), file);

  secondReady = true;
  const result = success(await run(api.url, 'download', manifest, '--out', output));
  assert.deepEqual(result.files, [
    { filename: 'pattern.png', path: path.join(output, 'pattern.png'), size: 4, sha256 },
    { filename: 'second.png', path: path.join(output, 'second.png'), size: 4, sha256 },
  ]);
  assert.deepEqual(await fs.readFile(path.join(output, 'second.png')), file);
  assert.deepEqual(api.requests.map(({ url }) => url), ['/file', '/second', '/second']);
});

test('与清单等长但哈希不同的文件保留为冲突', async t => {
  const dir = await fixtures(t);
  const output = path.join(dir, 'out');
  await fs.mkdir(output);
  const target = path.join(output, artifact.filename);
  await fs.writeFile(target, 'abcd');
  const api = await mockServer(t, (_, res) => res.end(file));
  const manifest = await jsonFile(dir, 'manifest.json', [artifact]);
  failed(await run(api.url, 'download', manifest, '--out', output), 1, 'FILE_CONFLICT');
  assert.equal(await fs.readFile(target, 'utf8'), 'abcd');
  assert.deepEqual(api.requests, []);
});

test('已有符号链接或目录联接保留为冲突', async t => {
  const dir = await fixtures(t);
  const output = path.join(dir, 'out');
  const external = path.join(dir, 'external');
  await fs.mkdir(output);
  await fs.mkdir(external);
  const original = path.join(external, artifact.filename);
  const target = path.join(output, artifact.filename);
  await fs.writeFile(original, file);
  try {
    await fs.symlink(original, target, 'file');
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error.code)) throw error;
    await fs.symlink(external, target, 'junction');
    t.diagnostic('Windows 未授予文件符号链接权限，本次覆盖目录联接');
  }
  const api = await mockServer(t, (_, res) => res.end(file));
  const manifest = await jsonFile(dir, 'manifest.json', [artifact]);
  failed(await run(api.url, 'download', manifest, '--out', output), 1, 'FILE_CONFLICT');
  assert.equal((await fs.lstat(target)).isSymbolicLink(), true);
  assert.deepEqual(await fs.readdir(external), [artifact.filename]);
  assert.deepEqual(await fs.readFile(original), file);
  assert.deepEqual(api.requests, []);
});

test('目标已存在或下载期间被创建时保留原文件', async t => {
  const dir = await fixtures(t);
  const output = path.join(dir, 'out');
  const target = path.join(output, 'pattern.png');
  await fs.mkdir(output);
  const api = await mockServer(t, async (_, res) => {
    await fs.writeFile(target, 'created during request', { flag: 'wx' });
    res.end(file);
  });
  const manifest = await jsonFile(dir, 'manifest.json', [artifact]);
  failed(await run(api.url, 'download', manifest, '--out', output), 1, 'FILE_CONFLICT');
  assert.equal(await fs.readFile(target, 'utf8'), 'created during request');
  failed(await run(api.url, 'download', manifest, '--out', output), 1, 'FILE_CONFLICT');
  assert.equal(api.requests.length, 1);
  assert.deepEqual(await fs.readdir(output), ['pattern.png']);
});

test('清单中的路径、无效校验字段与重复文件名在发请求前被拒绝', async t => {
  const dir = await fixtures(t);
  const api = await mockServer(t, (_, res) => res.end(file));
  const invalid = [
    [{ ...artifact, filename: '../escaped.png' }], [{ ...artifact, filename: 'nested\\escaped.png' }],
    [{ ...artifact, filename: 'NUL.png' }], [{ ...artifact, sha256: 'bad' }], [{ ...artifact, size: -1 }],
    [{ ...artifact, url: 'http://user:pass@127.0.0.1/file' }], [artifact, { ...artifact, filename: 'PATTERN.png' }],
  ];
  for (const [index, manifest] of invalid.entries()) {
    const manifestFile = await jsonFile(dir, `invalid-${index}.json`, manifest);
    failed(await run(api.url, 'download', manifestFile, '--out', path.join(dir, 'out')), 2, 'INVALID_MANIFEST');
  }
  assert.deepEqual(api.requests, []);
});
