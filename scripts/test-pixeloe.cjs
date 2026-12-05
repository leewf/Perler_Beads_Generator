'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { deflateSync } = require('node:zlib');

const root = path.resolve(__dirname, '..');
const artifacts = path.join(root, '.agentSpace', 'artifacts', 'pixeloe-test');
const sourceSize = 512;
const targetSize = 64;

function createFixture() {
  const data = new Uint8ClampedArray(sourceSize * sourceSize * 4);
  for (let y = 0; y < sourceSize; y++) {
    for (let x = 0; x < sourceSize; x++) data.set(fixtureColor(x, y), (y * sourceSize + x) * 4);
  }
  return { width: sourceSize, height: sourceSize, data };
}

function fixtureColor(x, y) {
  // 5 像素黑线偏离最近邻的采样点，且双线性窗口混入周围的灰色。
  if (x >= 255 && x <= 259 && y >= 35 && y < 310) return [0, 0, 0, 255];
  // 纹理条和深色区域的小高光用于观察亮细节在缩小后的表现。
  if (x >= 283 && x < 347 && y > 65 && y < 290) {
    const shade = x % 8 < 2 ? 255 : 24;
    return [shade, shade, shade, 255];
  }
  if (x > 304 && x < 475 && y > 45 && y < 275) {
    if ((x - 361) ** 2 + (y - 91) ** 2 <= 9 || (x - 413) ** 2 + (y - 166) ** 2 <= 4) return [255, 255, 255, 255];
    return [30, 43, 61, 255];
  }
  if (x > 28 && x < 217 && y > 54 && y < 274) {
    const t = (x - 29) / 187;
    return [242 - 100 * t, 204 - 70 * t, 137 + 85 * t, 255];
  }
  if (y > 340 && y < 462 && x > 28 && x < 475) {
    if (x < 165) return [220, 91, 82, 255];
    if (x < 308) return [66, 147, 122, 255];
    return [89, 113, 197, 255];
  }
  return [160, 160, 160, 255];
}

const pixelOffset = (x, y, width) => (y * width + x) * 4;

function bilinearPixel(source, data, i, x, y) {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(x0 + 1, source.width - 1);
  const y1 = Math.min(y0 + 1, source.height - 1);
  const tx = x - x0;
  const ty = y - y0;
  for (let ch = 0; ch < 4; ch++) {
    const top = source.data[pixelOffset(x0, y0, source.width) + ch] * (1 - tx)
      + source.data[pixelOffset(x1, y0, source.width) + ch] * tx;
    const bottom = source.data[pixelOffset(x0, y1, source.width) + ch] * (1 - tx)
      + source.data[pixelOffset(x1, y1, source.width) + ch] * tx;
    data[i + ch] = top * (1 - ty) + bottom * ty;
  }
}

function simpleResize(source, width, height, bilinear) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const sy = Math.max(0, (y + 0.5) * source.height / height - 0.5);
    for (let x = 0; x < width; x++) {
      const sx = Math.max(0, (x + 0.5) * source.width / width - 0.5);
      const i = pixelOffset(x, y, width);
      if (bilinear) bilinearPixel(source, data, i, sx, sy);
      else {
        const p = pixelOffset(Math.round(sx), Math.round(sy), source.width);
        data.set(source.data.subarray(p, p + 4), i);
      }
    }
  }
  return { width, height, data };
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) * 0xedb88320);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, payload) {
  const chunk = Buffer.alloc(payload.length + 12);
  chunk.writeUInt32BE(payload.length, 0);
  chunk.write(type, 4, 'ascii');
  chunk.set(payload, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, chunk.length - 4)), chunk.length - 4);
  return chunk;
}

function writePng(name, { width, height, data }) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6], 8);
  const row = width * 4;
  // 每个扫描行首字节为 0，表示未使用 PNG 行过滤器。
  const raw = Buffer.alloc((row + 1) * height);
  for (let y = 0; y < height; y++) raw.set(data.subarray(y * row, (y + 1) * row), y * (row + 1) + 1);
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0)),
  ]);
  fs.writeFileSync(path.join(artifacts, `${name}.png`), png);
}

function measure(name, processImage) {
  const started = performance.now();
  const image = processImage();
  const ms = performance.now() - started;
  const colors = new Set();
  let black = 0;
  let lineBlack = 0;
  let darkest = Infinity;
  for (let i = 0; i < image.data.length; i += 4) {
    const [r, g, b, a] = image.data.subarray(i, i + 4);
    colors.add((r << 24) | (g << 16) | (b << 8) | a);
    darkest = Math.min(darkest, Math.max(r, g, b));
    if (r !== 0 || g !== 0 || b !== 0 || a !== 255) continue;
    black++;
    const x = (i / 4) % image.width;
    const y = Math.floor(i / 4 / image.width);
    // 独立检查黑线附近，排除形态学零填充产生的边界黑像素。
    if (x >= 31 && x <= 33 && y >= 5 && y <= 37) lineBlack++;
  }
  writePng(name, image);
  console.log(`${name}  ${image.width}×${image.height}  ${ms.toFixed(1)} ms  ${colors.size} 种颜色  纯黑 ${black}  线条附近纯黑 ${lineBlack}  最暗像素最大 RGB 通道值 ${darkest}`);
  return { image, ms, black, lineBlack };
}

function loadModule(buildDir) {
  const tsc = require.resolve('typescript/bin/tsc');
  fs.writeFileSync(path.join(buildDir, 'package.json'), '{"type":"commonjs"}\n');
  const result = spawnSync(process.execPath, [tsc, '--strict', '--skipLibCheck', '--target', 'ES2020', '--module', 'commonjs',
    '--outDir', buildDir, 'src/pixeloe/index.ts'], { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, 'PixelOE 模块编译失败');
  return require(path.join(buildDir, 'index.js'));
}

function main() {
  fs.mkdirSync(artifacts, { recursive: true });
  const buildDir = fs.mkdtempSync(path.join(artifacts, 'build-'));
  try {
    const { pixeloeDownscale } = loadModule(buildDir);
    const source = createFixture();
    writePng('source', source);
    const pixeloe = measure('pixeloe', () => pixeloeDownscale(source, { targetWidth: targetSize }));
    const nearest = measure('nearest', () => simpleResize(source, targetSize, targetSize, false));
    const bilinear = measure('bilinear', () => simpleResize(source, targetSize, targetSize, true));
    console.log(`纯黑像素对比（PixelOE / 最近邻 / 双线性） ${pixeloe.black} / ${nearest.black} / ${bilinear.black}`);
    assert.equal(pixeloe.image.width, targetSize);
    assert.equal(pixeloe.image.height, targetSize);
    assert.ok(pixeloe.ms < 2000, 'PixelOE 超过 2 秒');
    assert.ok(pixeloe.lineBlack >= Math.max(nearest.lineBlack, bilinear.lineBlack) + 8, 'PixelOE 未能保留足够多的黑线像素');
  } finally {
    fs.rmSync(buildDir, { recursive: true, force: true });
  }
}

if (require.main === module) main();