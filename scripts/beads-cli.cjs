#!/usr/bin/env node

const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { parseArgs } = require('node:util');

const API_TIMEOUT_MS = 60_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const commands = new Map([
  ['generate', {
    usage: '<image> [--options <json文件>] [--profile <json文件>] [--idempotency-key <键>]',
    count: 1,
    flags: ['options', 'profile', 'idempotency-key'],
  }],
  ['status', { usage: '<job>', count: 1 }],
  ['preview-edit', { usage: '<job> <json文件>', count: 2, route: 'edit-previews' }],
  ['apply-edit', { usage: '<job> <preview>', count: 2, route: 'revisions' }],
  ['review', { usage: '<job> <json文件>', count: 2, route: 'reviews' }],
  ['export', { usage: '<job> <json文件>', count: 2, route: 'exports' }],
  ['regenerate', {
    usage: '<job> <json文件> [--idempotency-key <键>]',
    count: 2,
    route: 'regenerate',
    flags: ['idempotency-key'],
  }],
  ['download', { usage: '<制品清单json文件> --out <目录>', count: 1, flags: ['out'] }],
]);
const usages = Array.from(commands, ([command, { usage }]) => `${command} ${usage}`);

class CliError extends Error {
  constructor(code, message, fields = {}, exitCode = 1) {
    super(message);
    this.payload = { code, message, ...fields };
    this.exitCode = exitCode;
  }
}

function usageError(message) {
  return new CliError('USAGE_ERROR', message, { details: { commands: usages } }, 2);
}

function parseCommand([name, ...args]) {
  const command = commands.get(name);
  if (!command) throw usageError('请指定有效命令。');

  const options = Object.fromEntries((command.flags ?? []).map(flag => [flag, { type: 'string' }]));
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true, tokens: true });
  } catch {
    throw usageError(`命令用法 ${name} ${command.usage}`);
  }

  const seen = new Set();
  for (const token of parsed.tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name) || !token.value.trim()) throw usageError(`命令用法 ${name} ${command.usage}`);
    seen.add(token.name);
  }
  if (parsed.positionals.length !== command.count || parsed.positionals.some(value => !value.trim())) {
    throw usageError(`命令用法 ${name} ${command.usage}`);
  }
  if (name === 'download' && !parsed.values.out) throw usageError(`命令用法 ${name} ${command.usage}`);
  const key = parsed.values['idempotency-key'];
  if (key !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/.test(key)) throw usageError('幂等键格式无效。');
  return { name, route: command.route, args: parsed.positionals, flags: parsed.values };
}

function httpUrl(value, base) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value, base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

function apiConfig(command) {
  const base = httpUrl(process.env.BEADS_API_URL);
  if (!base || base.search) {
    throw new CliError('CONFIG_ERROR', '请将 BEADS_API_URL 设置为有效的 HTTP 或 HTTPS API 基址。', {}, 2);
  }
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  const reviewToken = command === 'review' ? process.env.BEADS_REVIEW_TOKEN : undefined;
  return { base, token: reviewToken || process.env.BEADS_API_TOKEN };
}

async function readFile(filename, encoding) {
  try {
    return await fs.readFile(filename, encoding);
  } catch (error) {
    throw new CliError('INPUT_FILE_ERROR', '读取输入文件失败。', { details: { path: filename, reason: error.code } });
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readJson(filename, requireObject = true) {
  const text = await readFile(filename, 'utf8');
  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!requireObject || isObject(value)) return value;
  } catch {
    // JSON 解析错误可能包含输入内容，诊断只报告文件路径。
  }
  throw new CliError('INVALID_JSON', requireObject ? '输入文件必须包含有效的 JSON 对象。' : '清单文件必须包含有效的 JSON。', {
    details: { path: filename },
  }, 2);
}

function httpFailure(error, signal) {
  if (error instanceof CliError) return error;
  if (signal.aborted) return new CliError('TIMEOUT', 'HTTP 请求超时。');
  return new CliError('NETWORK_ERROR', 'HTTP 请求或响应传输失败。');
}

async function sendRequest(url, headers, signal, request = {}) {
  try {
    return await fetch(url, { ...request, headers, signal, redirect: 'manual' });
  } catch (error) {
    throw httpFailure(error, signal);
  }
}

function httpStatusError(status, data) {
  const error = data?.error;
  const code = typeof error?.code === 'string' && error.code ? error.code : 'HTTP_ERROR';
  const message = typeof error?.message === 'string' && error.message ? error.message : `HTTP 请求失败（${status}）。`;
  return new CliError(code, message, { status, details: error?.details });
}

async function readResponseJson(response, signal) {
  let text;
  try {
    text = await response.text();
  } catch (error) {
    throw httpFailure(error, signal);
  }
  try {
    return JSON.parse(text);
  } catch {
    if (response.ok) throw new CliError('INVALID_RESPONSE', 'API 响应不是有效的 JSON。', { status: response.status });
    return undefined;
  }
}

async function requestApi(api, route, payload, idempotencyKey) {
  const headers = { Accept: 'application/json' };
  if (api.token) headers.Authorization = `Bearer ${api.token}`;
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const request = {};
  if (payload !== undefined) {
    headers['Content-Type'] = 'application/json';
    request.method = 'POST';
    request.body = JSON.stringify(payload);
  }
  const signal = AbortSignal.timeout(API_TIMEOUT_MS);
  const response = await sendRequest(new URL(route, api.base), headers, signal, request);
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel();
    throw new CliError('REDIRECT_ERROR', 'API 返回了重定向。', { status: response.status });
  }

  const data = await readResponseJson(response, signal);
  if (!response.ok) throw httpStatusError(response.status, data);
  return data;
}

function manifestError(message) {
  return new CliError('INVALID_MANIFEST', message, {}, 2);
}

function safeFilename(filename) {
  if (typeof filename !== 'string' || filename.length === 0) return false;
  if (/[<>:"/\\|?*\x00-\x1F\x7F]|[ .]$/.test(filename)) return false;
  const stem = filename.split('.')[0].trimEnd();
  return !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)$/iu.test(stem);
}

function parseManifest(value, base) {
  const entries = Array.isArray(value) ? value : value?.artifacts ?? value?.previews ?? value?.files;
  if (!Array.isArray(entries) || entries.length === 0) throw manifestError('制品清单必须包含至少一个制品。');

  const names = new Set();
  return entries.map((entry, index) => {
    if (!isObject(entry)) throw manifestError(`第 ${index + 1} 个制品必须是对象。`);
    const { filename, size, sha256 } = entry;
    const url = httpUrl(entry.url, base);
    if (!safeFilename(filename) || !url || !Number.isSafeInteger(size) || size < 0 ||
        typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256)) {
      throw manifestError(`第 ${index + 1} 个制品的文件名、地址、字节数或 SHA-256 无效。`);
    }
    const name = filename.normalize('NFC').toLowerCase();
    if (names.has(name)) throw manifestError(`清单中存在重复文件名（第 ${index + 1} 项）。`);
    names.add(name);
    return { filename, url, size, sha256: sha256.toLowerCase() };
  });
}

async function artifactResponse(api, url, signal) {
  let sendToken = Boolean(api.token);
  let redirects = 0;
  while (true) {
    sendToken = sendToken && url.origin === api.base.origin;
    const headers = sendToken ? { Authorization: `Bearer ${api.token}` } : {};
    const response = await sendRequest(url, headers, signal);
    if (response.status === 200) return response;
    if (response.status >= 400 && url.origin === api.base.origin) {
      throw httpStatusError(response.status, await readResponseJson(response, signal));
    }
    await response.body?.cancel();
    if (response.status < 300 || response.status >= 400) throw httpStatusError(response.status);

    const next = httpUrl(response.headers.get('location'), url);
    const downgrade = url.protocol === 'https:' && next?.protocol === 'http:';
    if (!REDIRECT_STATUSES.has(response.status) || !next || downgrade || redirects >= MAX_REDIRECTS) {
      throw new CliError('REDIRECT_ERROR', '制品重定向地址无效、协议降级或超出跳转次数上限。', {
        status: response.status,
      });
    }
    redirects += 1;
    url = next;
  }
}

function outputError(target, error) {
  const fields = { details: { path: target, reason: error.code } };
  if (error.code === 'EEXIST') return new CliError('FILE_CONFLICT', '目标文件已存在。', fields);
  return new CliError('OUTPUT_FILE_ERROR', '写入下载文件失败。', fields);
}

function downloadResult({ filename, sha256, size }, target) {
  return { filename, path: target, sha256, size };
}

function sameFile(original, current) {
  return current.isFile() && current.dev === original.dev && current.ino === original.ino &&
    current.size === original.size && current.mtimeNs === original.mtimeNs && current.ctimeNs === original.ctimeNs;
}

async function reuseLocalFile(artifact, target) {
  let original;
  try {
    original = await fs.lstat(target, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw outputError(target, error);
  }

  const conflict = () => outputError(target, { code: 'EEXIST' });
  if (!original.isFile() || original.size !== BigInt(artifact.size)) throw conflict();
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
  let handle;
  try {
    handle = await fs.open(target, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    if (!sameFile(original, await handle.stat({ bigint: true }))) throw conflict();
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      bytes += chunk.length;
      if (bytes > artifact.size) throw conflict();
      hash.update(chunk);
    }
    if (bytes !== artifact.size || hash.digest('hex') !== artifact.sha256 ||
        !sameFile(original, await fs.lstat(target, { bigint: true }))) throw conflict();
    return downloadResult(artifact, target);
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (error.code === 'ENOENT' || error.code === 'ELOOP') throw conflict();
    throw outputError(target, error);
  } finally {
    await handle?.close();
  }
}

async function downloadArtifact(api, artifact, output, target) {
  const { filename, url, sha256, size } = artifact;
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const hash = createHash('sha256');
  let bytes = 0;
  const sizeError = () => new CliError('SIZE_MISMATCH', '制品字节数与清单不一致。', {
    details: { filename, expected: size, actual: bytes },
  });
  const checkBytes = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > size) return callback(sizeError());
      hash.update(chunk);
      callback(null, chunk);
    },
  });

  const temporary = path.join(output, `.beads-${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await fs.open(temporary, 'wx', 0o600);
    const response = await artifactResponse(api, url, signal);
    if (response.body) await pipeline(response.body, checkBytes, handle.createWriteStream(), { signal });
    else await handle.close();
    if (bytes !== size) throw sizeError();
    const actualHash = hash.digest('hex');
    if (actualHash !== sha256) throw new CliError('HASH_MISMATCH', '制品 SHA-256 与清单不一致。', {
      details: { filename, expected: sha256, actual: actualHash },
    });
    // 硬链接以单次文件系统操作发布完整文件，并原子检查目标是否已存在。
    await fs.link(temporary, target);
    return downloadResult(artifact, target);
  } catch (error) {
    if (error instanceof CliError) throw error;
    if (signal.aborted || error instanceof TypeError) throw httpFailure(error, signal);
    // 临时名冲突和目标名冲突是不同的失败。
    if (!handle && error.code === 'EEXIST') {
      throw new CliError('OUTPUT_FILE_ERROR', '创建下载临时文件失败。', { details: { path: target } });
    }
    throw outputError(target, error);
  } finally {
    if (handle) {
      await handle.close();
      await fs.unlink(temporary).catch(error => {
        if (error.code !== 'ENOENT') throw outputError(target, error);
      });
    }
  }
}

async function download(api, manifestFile, out) {
  const manifest = parseManifest(await readJson(manifestFile, false), api.base);
  const output = path.resolve(out);
  try {
    await fs.mkdir(output, { recursive: true });
  } catch (error) {
    throw new CliError('OUTPUT_FILE_ERROR', '创建下载目录失败。', { details: { path: output, reason: error.code } });
  }
  const targets = manifest.map(artifact => ({ artifact, target: path.join(output, artifact.filename) }));
  for (const entry of targets) entry.existing = await reuseLocalFile(entry.artifact, entry.target);

  const files = [];
  for (const { artifact, target, existing } of targets) {
    files.push(existing ?? await downloadArtifact(api, artifact, output, target));
  }
  return { files };
}

function jobRoute(job) {
  if (job === '.' || job === '..') throw usageError('任务 ID 无效。');
  return `jobs/${encodeURIComponent(job)}`;
}

async function main(argv) {
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) return { commands: usages };
  const { name, route, args: [first, second], flags } = parseCommand(argv);
  const api = apiConfig(name);
  const idempotencyKey = flags['idempotency-key'];
  if (name === 'download') return download(api, first, flags.out);
  if (name === 'generate') {
    const options = flags.options ? await readJson(flags.options) : undefined;
    const exportProfile = flags.profile ? await readJson(flags.profile) : undefined;
    const image = await readFile(first);
    const payload = { filename: path.basename(first), imageBase64: image.toString('base64'), options, exportProfile };
    return requestApi(api, 'jobs', payload, idempotencyKey);
  }

  const resource = jobRoute(first);
  if (name === 'status') return requestApi(api, resource);
  const payload = name === 'apply-edit' ? { previewId: second } : await readJson(second);
  return requestApi(api, `${resource}/${route}`, payload, idempotencyKey);
}

main(process.argv.slice(2)).then(result => {
  process.stdout.write(`${JSON.stringify(result)}\n`);
}).catch(error => {
  const failure = error instanceof CliError ? error : new CliError('CLI_ERROR', '命令执行失败。');
  process.stderr.write(`${JSON.stringify({ error: failure.payload })}\n`);
  process.exitCode = failure.exitCode;
});
