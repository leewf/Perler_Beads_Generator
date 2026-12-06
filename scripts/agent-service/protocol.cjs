const { createHash, timingSafeEqual } = require('node:crypto');

const EXPORTS = Object.freeze({
  png: ['pattern.png', 'image/png'],
  svg: ['pattern.svg', 'image/svg+xml'],
  pdf: ['pattern.pdf', 'application/pdf'],
  'board-pdf': ['pattern-boards.pdf', 'application/pdf'],
  json: ['project.json', 'application/json'],
  report: ['quality-report.json', 'application/json'],
});
const DEFAULT_FORMATS = ['png', 'json', 'report'];
const PNG_HEADER = Buffer.from('89504e470d0a1a0a', 'hex');
const FILE_TYPES = new Set(['image/png', 'image/jpeg', 'application/json', 'image/svg+xml', 'application/pdf']);
const FILE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }

  toJSON() {
    return { code: this.code, message: this.message, details: this.details };
  }
}

function invalid(message) {
  return new ApiError(400, 'INVALID_REQUEST', message);
}

function object(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw invalid(`${label} 须为对象。`);
  }
  return value;
}

function fields(value, allowed, label) {
  object(value, label);
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw invalid(`${label} 包含未支持的字段。`);
  return value;
}

function id(value, label) {
  if (typeof value !== 'string' || !ID.test(value)) throw invalid(`${label} 须为有效的服务端 ID。`);
  return value;
}

function normalizeProfile(value = {}) {
  const flags = ['transparentBackground', 'showColorCodes', 'showGuideLines'];
  fields(value, ['formats', ...flags], 'exportProfile');
  const formats = Object.hasOwn(value, 'formats') ? value.formats : DEFAULT_FORMATS;
  if (!Array.isArray(formats) || formats.length < 1 || formats.length > Object.keys(EXPORTS).length ||
    formats.some((format) => typeof format !== 'string' || !Object.hasOwn(EXPORTS, format))) {
    throw invalid('exportProfile.formats 须包含受支持的导出格式。');
  }
  const profile = { formats: Object.keys(EXPORTS).filter((format) => formats.includes(format)) };
  for (const flag of flags) {
    if (Object.hasOwn(value, flag) && typeof value[flag] !== 'boolean') throw invalid(`exportProfile.${flag} 须为布尔值。`);
    profile[flag] = value[flag] ?? true;
  }
  return profile;
}

function inRange(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

const OPTIONS = Object.freeze({
  width: (value) => inRange(value, 1, 256),
  maxColors: (value) => inRange(value, 1, 48),
  backgroundMode: (value) => ['keep', 'remove-white', 'edge-fill', 'ai'].includes(value),
  backgroundRemoval: (value) => ['keep', 'remove-white', 'edge-fill', 'ai'].includes(value),
  backgroundColor: (value) => Array.isArray(value) && value.length === 3 && value.every((channel) => inRange(channel, 0, 255)),
  tolerance: (value) => inRange(value, 0, 120),
  edgeFillTolerance: (value) => inRange(value, 0, 120),
  speckleReduction: (value) => inRange(value, 0, 4),
  generationStyle: (value) => ['realistic', 'cartoon'].includes(value),
  colorMatch: (value) => ['weighted-rgb', 'ciede2000'].includes(value),
  dithering: (value) => typeof value === 'boolean',
  repairFringe: (value) => typeof value === 'boolean',
  pixelate: (value) => ['legacy', 'pixeloe'].includes(value),
  denoiseLevel: (value) => inRange(value, 0, 2),
  stylize: (value) => ['none', 'realistic', 'anime'].includes(value),
  name: (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 120 && !/[\x00-\x1f\x7f]/.test(value),
  boardSettings: (value) => {
    fields(value, ['boardWidth', 'boardHeight', 'showBoardIds'], 'options.boardSettings');
    return Object.entries(value).every(([key, entry]) => key === 'showBoardIds' ? typeof entry === 'boolean' : inRange(entry, 1, 256));
  },
});

function normalizeOptions(value = {}, defaults = {}) {
  fields(value, Object.keys(OPTIONS), 'options');
  for (const [key, entry] of Object.entries(value)) {
    if (!OPTIONS[key](entry)) throw invalid(`options.${key} 的值无效或超出范围。`);
  }
  return { ...defaults, ...value };
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (!value || typeof value !== 'object') return JSON.stringify(value);
  const pairs = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`);
  return `{${pairs.join(',')}}`;
}

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function decodeImage(encoded, maxBytes) {
  if (typeof encoded !== 'string' || encoded.length === 0) {
    throw new ApiError(400, 'INVALID_IMAGE', 'imageBase64 须为原图的 Base64 字符串。');
  }
  if (encoded.length > Math.ceil(maxBytes / 3) * 4) {
    throw new ApiError(413, 'UPLOAD_TOO_LARGE', '原图超出上传大小限制。');
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > maxBytes) throw new ApiError(413, 'UPLOAD_TOO_LARGE', '原图超出上传大小限制。');
  if (bytes.toString('base64') !== encoded) throw new ApiError(400, 'INVALID_IMAGE', '原图 Base64 编码无效。');
  const png = bytes.subarray(0, 8).equals(PNG_HEADER);
  const jpeg = bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  const webp = bytes.length >= 16 && bytes.toString('latin1', 0, 4) === 'RIFF' &&
    bytes.toString('latin1', 8, 12) === 'WEBP' && ['VP8 ', 'VP8L', 'VP8X'].includes(bytes.toString('latin1', 12, 16));
  if (!png && !jpeg && !webp) throw new ApiError(400, 'INVALID_IMAGE', '仅支持 PNG、JPEG 和 WebP 原图。');
  return bytes;
}

async function readJson(req, limit, tooLargeCode = 'REQUEST_TOO_LARGE') {
  const contentType = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json' || req.headers['content-encoding']) {
    throw new ApiError(415, 'UNSUPPORTED_CONTENT_TYPE', '请求须使用未压缩的 application/json。');
  }
  const tooLarge = () => new ApiError(413, tooLargeCode, '请求正文超出大小限制。');
  if (Number(req.headers['content-length']) > limit) throw tooLarge();
  let length = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) throw tooLarge();
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length)));
  } catch {
    throw invalid('请求正文须为有效的 UTF-8 JSON。');
  }
  return object(body, '请求正文');
}

function loopback(host) {
  return ['localhost', '127.0.0.1', '::1', '[::1]', '::ffff:127.0.0.1'].includes(host?.toLowerCase());
}

function privateLocalRequest(req) {
  if (!loopback(req.socket.remoteAddress) || req.headers['sec-fetch-site'] === 'cross-site') return false;
  const proxied = Object.keys(req.headers).some((key) => key.startsWith('x-forwarded-') ||
    ['forwarded', 'via', 'x-real-ip', 'cf-connecting-ip', 'true-client-ip'].includes(key));
  if (proxied || !req.headers.host) return false;
  try {
    const requestUrl = new URL(`http://${req.headers.host}`);
    if (!loopback(requestUrl.hostname)) return false;
    if (req.headers.origin && new URL(req.headers.origin).origin !== requestUrl.origin) return false;
    return true;
  } catch {
    return false;
  }
}

function sameToken(expected, supplied) {
  if (!expected || !supplied) return false;
  return timingSafeEqual(Buffer.from(hash(expected), 'hex'), Buffer.from(hash(supplied), 'hex'));
}

function authenticate(req, { apiToken, reviewToken }) {
  const supplied = /^Bearer ([!-~]+)$/i.exec(req.headers.authorization ?? '')?.[1];
  // 同一服务的数据是单租户工作区，两个令牌仅区分操作角色。
  if (sameToken(reviewToken, supplied)) return { owner: 'workspace', reviewer: true, writer: false };
  if (sameToken(apiToken, supplied)) return { owner: 'workspace', reviewer: !reviewToken, writer: true };
  if (!apiToken && !req.headers.authorization && privateLocalRequest(req)) {
    return { owner: 'workspace', reviewer: !reviewToken, writer: true };
  }
  throw new ApiError(401, 'AUTH_REQUIRED', '访问此接口需要有效的 Bearer 令牌。');
}

function artifactEntries(outputs, limit, profile) {
  // 最多 64 个分板页，每 6 页一张审查图，加上 5 张全图预览。
  if (!Array.isArray(outputs) || outputs.length < 1 || outputs.length > 16) throw new Error('适配器返回的制品数量无效。');
  const entries = [];
  const seen = new Set();
  let total = 0;
  for (const { filename, contentType, bytes } of outputs) {
    if (typeof filename !== 'string' || !FILE_NAME.test(filename) || !FILE_TYPES.has(contentType) ||
      seen.has(filename) || !(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
      throw new Error('适配器返回的制品元数据无效。');
    }
    total += bytes.byteLength;
    if (total > limit) throw new Error('适配器制品超出大小限制。');
    seen.add(filename);
    const buffer = Buffer.from(bytes);
    entries.push({ filename, contentType, bytes: buffer, size: buffer.length, sha256: hash(buffer) });
  }
  if (profile) {
    const expected = new Map(profile.formats.map((format) => EXPORTS[format]));
    if (entries.length !== expected.size || entries.some(({ filename, contentType }) => expected.get(filename) !== contentType)) {
      throw new Error('成品与审查通过的导出格式不一致。');
    }
  } else if (entries.some(({ contentType }) => !contentType.startsWith('image/') || contentType === 'image/svg+xml')) {
    throw new Error('预览须为栅格图像。');
  }
  return entries;
}

module.exports = { ApiError, ID, artifactEntries, authenticate, canonical, decodeImage, fields, hash, id, invalid,
  loopback, normalizeOptions, normalizeProfile, object, readJson };
