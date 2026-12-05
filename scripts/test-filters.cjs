const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { decodePng, encodePng } = require('./png-decode.cjs');

const root = path.resolve(__dirname, '..');
const outputDir = path.join(root, '.agentSpace', 'artifacts', 'filters-test');

function compileFilters(buildDir) {
  const tsc = require.resolve('typescript/bin/tsc');
  execFileSync(process.execPath, [tsc,
    '--module', 'commonjs', '--moduleResolution', 'node', '--target', 'ES2020',
    '--strict', '--skipLibCheck', '--lib', 'DOM,ES2020', '--rootDir', 'src',
    '--outDir', buildDir, 'src/pipeline/filters.ts', 'src/pipeline/stylize.ts',
  ], { cwd: root, stdio: 'inherit' });
  writeFileSync(path.join(buildDir, 'package.json'), '{"type":"commonjs"}\n');
}

function verifyResult(source, output, label) {
  assert.notStrictEqual(output, source, `${label} 应输出新图像。`);
  assert.notStrictEqual(output.data.buffer, source.data.buffer, `${label} 应使用新的像素缓冲区。`);
  assert.equal(output.width, source.width, `${label} 应保持宽度。`);
  assert.equal(output.height, source.height, `${label} 应保持高度。`);
  assert.equal(output.data.length, source.data.length, `${label} 应保持 RGBA 长度。`);
  for (let offset = 3; offset < source.data.length; offset += 4) {
    assert.equal(output.data[offset], source.data[offset], `${label} 应原样保留 alpha。`);
  }
}

function timed(label, run) {
  const started = performance.now();
  const image = run();
  const elapsed = performance.now() - started;
  console.log(`  ${label} ${elapsed.toFixed(2)} ms`);
  return { image, elapsed };
}

function saveImage(stem, image) {
  const rgba = Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength);
  writeFileSync(path.join(outputDir, `${stem}.png`), encodePng(image.width, image.height, rgba));
}

function describeColors(image) {
  const colors = new Set();
  let dark = 0;
  for (let offset = 0; offset < image.data.length; offset += 4) {
    if (image.data[offset + 3] === 0) continue;
    const [red, green, blue] = image.data.subarray(offset, offset + 3);
    colors.add((red << 16) | (green << 8) | blue);
    const luma = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    if (luma < 80) dark += 1;
  }
  return { unique: colors.size, dark };
}

function verifyBoundaryCases(filters) {
  const cases = [
    { width: 1, height: 1, data: Uint8ClampedArray.of(0, 0, 0, 0) },
    { width: 2, height: 2, data: Uint8ClampedArray.of(90, 60, 30, 0, 0, 255, 0, 0, 70, 40, 90, 0, 255, 0, 0, 0) },
    { width: 0, height: 0, data: new Uint8ClampedArray(0) },
  ];
  const operations = {
    '中值（半径 2）': (image) => filters.medianFilter(image, 2),
    双边: (image) => filters.bilateralFilter(image),
    锐化: (image) => filters.unsharpMask(image),
    调色: (image) => filters.adjustColor(image, { saturation: 0, contrast: 0.8, brightness: 12 }),
    色阶: (image) => filters.posterize(image, 6),
    描边: (image) => filters.edgeOverlay(image, 100, 0.6),
    '降噪 1': (image) => filters.denoise(image, 1),
    '降噪 2': (image) => filters.denoise(image, 2),
    写实: filters.stylizeRealistic,
    二次元: filters.stylizeAnime,
  };
  for (const source of cases) {
    const original = source.data.slice();
    assert.strictEqual(filters.denoise(source, 0), source, '关闭降噪应返回原对象。');
    for (const [label, run] of Object.entries(operations)) {
      verifyResult(source, run(source), label);
      assert.deepEqual(source.data, original, `${label} 不得修改原图。`);
    }
  }

  const strip = { width: 3, height: 1, data: Uint8ClampedArray.of(20, 20, 20, 0, 200, 200, 200, 128, 40, 40, 40, 255) };
  const reflected = Uint8ClampedArray.of(200, 200, 200, 0, 40, 40, 40, 128, 200, 200, 200, 255);
  assert.deepEqual(filters.medianFilter(strip, 1).data, reflected, '3×3 中值应使用镜像边界并保留混合 alpha。');
  assert.deepEqual(filters.adjustColor(strip).data, strip.data, '中性调色参数应保持像素值。');
  assert.deepEqual(filters.edgeOverlay(strip, 0, 0).data, strip.data, '描边强度为 0 应保持像素值。');
  assert.throws(() => filters.medianFilter(null, 1), TypeError);
  console.log('边界检查通过（1×1、全透明、零尺寸、单行镜像与 alpha 直通）。');
}

function verifyFixture(name, filters) {
  const png = decodePng(path.join(root, 'tests', 'fixtures', `${name}.png`));
  const source = { ...png, data: new Uint8ClampedArray(png.data) };
  const original = source.data.slice();
  assert.equal(source.width, 512);
  assert.equal(source.height, 512);
  console.log(`${name}.png（${source.width}×${source.height}）`);
  const steps = {
    'denoise-1': () => filters.denoise(source, 1),
    'denoise-2': () => filters.denoise(source, 2),
    realistic: () => filters.stylizeRealistic(source),
    anime: () => filters.stylizeAnime(source),
  };
  for (const [label, run] of Object.entries(steps)) {
    const { image } = timed(label, run);
    verifyResult(source, image, label);
    saveImage(`${name}-${label}`, image);
    if (label === 'anime') verifyAnimeStages(name, source, image, filters);
  }
  assert.deepEqual(source.data, original, `${name} 原图应保持不变。`);
}

function verifyAnimeStages(name, source, styled, filters) {
  const first = timed('双边第 1 轮（半径 2）', () => filters.bilateralFilter(source));
  const second = timed('双边第 2 轮（半径 2）', () => filters.bilateralFilter(first.image));
  const flattened = timed('色阶压缩（六阶）', () => filters.posterize(second.image, 6)).image;
  const before = describeColors(second.image);
  const after = describeColors(flattened);
  const outlinedImage = timed('Sobel 描边', () => filters.edgeOverlay(flattened, 176, 0.6)).image;
  assert.deepEqual(styled.data, outlinedImage.data, '二次元风格应等于各步骤顺序执行的结果。');
  const outlined = describeColors(outlinedImage);
  console.log(`  色阶压缩 RGB 颜色数 ${before.unique} → ${after.unique}`);
  console.log(`  描边后暗像素数（亮度 < 80）${after.dark} → ${outlined.dark}`);
  assert.ok(after.unique <= 6 ** 3 && after.unique <= before.unique, '每通道六阶应限制颜色数。');
  // 动漫样图原本只有七种纯色，六阶量化可以改变颜色值而不合并色块。
  if (name === 'complex-bg') assert.ok(after.unique <= before.unique / 10, '复杂背景颜色数应显著下降。');
  assert.ok(outlined.dark > after.dark, 'Sobel 描边应增加暗像素。');
  assert.ok(Math.max(first.elapsed, second.elapsed) < 3000, '512×512 半径 2 双边滤波应在 3 秒内完成。');
}

function main() {
  mkdirSync(outputDir, { recursive: true });
  const buildDir = mkdtempSync(path.join(outputDir, '.compile-'));
  try {
    compileFilters(buildDir);
    const filters = {
      ...require(path.join(buildDir, 'pipeline', 'filters.js')),
      ...require(path.join(buildDir, 'pipeline', 'stylize.js')),
    };
    for (const fixture of ['anime', 'complex-bg']) verifyFixture(fixture, filters);
    verifyBoundaryCases(filters);
    console.log(`PNG 产物已写入 ${path.relative(root, outputDir)}。`);
  } finally {
    if (path.dirname(path.resolve(buildDir)) === outputDir) rmSync(buildDir, { recursive: true, force: true });
  }
}

main();
