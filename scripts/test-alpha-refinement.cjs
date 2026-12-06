// 先运行 npm run build。ALPHA_MODULES 可指定冻结旧构建。
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const modules = resolve(process.env.ALPHA_MODULES ?? 'generated/dist/src');
const load = (file) => import(pathToFileURL(resolve(modules, file)).href);

function image(width, height, pixel) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(pixel(x, y), (y * width + x) * 4);
  }
  return { width, height, data };
}

async function matte(source, probabilities) {
  const { buildMask, applyAlphaMatte, applyFeatheredMask } = await load('pipeline/isnetPixels.js');
  const mask = buildMask(probabilities, source.width, source.height, source.width, source.height);
  return (applyAlphaMatte ?? applyFeatheredMask)({ ...source, data: source.data.slice() }, mask);
}

const alphaAt = (im, x, y) => im.data[(y * im.width + x) * 4 + 3];

test('原图颜色相反时，相同先验恢复不同的亚像素 alpha 和前景色', async () => {
  const w = 17;
  const mask = Float32Array.from({ length: w * 5 }, (_, i) => i % w < 6 ? 1 : i % w > 10 ? 0 : 0.5);
  const fixtures = [
    { mid: 60, alpha: 51 }, { mid: 180, alpha: 204 },
  ];
  for (const { mid, alpha } of fixtures) {
    const source = image(w, 5, (x) => [x < 8 ? 220 : x > 8 ? 20 : mid, 25, 30, 255]);
    const output = await matte(source, mask);
    assert.ok(Math.abs(alphaAt(output, 8, 2) - alpha) <= 18, `预期 ${alpha}，实际 ${alphaAt(output, 8, 2)}`);
    assert.ok(output.data[(2 * w + 8) * 4] > 200, '半透明宽度处应恢复前景色');
    assert.equal(alphaAt(output, 0, 2), 255);
    assert.equal(alphaAt(output, 16, 2), 0);
  }
});

test('保留窄曲线和凹口，区分混色与仅羽化', async () => {
  const w = 33;
  const h = 21;
  // 深色圆弧在同一列有凹凸变化，末端还有一像素线条。粗蒙版只给出主体和弧线的大致位置。
  const isBody = (x, y) => x <= 16 + Math.round(3 * Math.cos((y - 10) / 3));
  const isLine = (x, y) => y === 10 && x > 19 && x <= 23;
  const source = image(w, h, (x, y) => [isBody(x, y) || isLine(x, y) ? 20 : 240, 40, 60, 255]);
  const mask = Float32Array.from({ length: w * h }, (_, i) => i % w < 12 ? 1 : i % w > 25 ? 0 : 0.46);
  const output = await matte(source, mask);
  for (const [x, y] of [[17, 10], [22, 10]]) assert.ok(alphaAt(output, x, y) > 225, `${x},${y} 应保留`);
  for (const [x, y] of [[17, 2], [22, 9]]) assert.ok(alphaAt(output, x, y) < 30, `${x},${y} 应留空`);
});

test('保留浅色衣物的无背景种子内区，同时保留有强背景证据的镂空', async () => {
  const w = 40;
  const h = 32;
  const cloth = (x, y) => x >= 5 && x <= 34 && y >= 5 && y <= 31;
  const depression = (x, y) => x >= 9 && x <= 19 && y >= 10;
  const hole = (x, y) => x >= 24 && x <= 28 && y >= 13 && y <= 18;
  const source = image(w, h, (x, y) => cloth(x, y) && !hole(x, y) ? [247, 237, 228, 255] : [246, 235, 226, 255]);
  const probabilities = Float32Array.from({ length: w * h }, (_, i) => {
    const x = i % w;
    const y = Math.floor(i / w);
    if (!cloth(x, y) || hole(x, y)) return 0;
    return depression(x, y) ? 0.35 : 1;
  });
  const output = await matte(source, probabilities);
  assert.equal(alphaAt(output, 13, 16), 255, '浅色内区没有可靠背景，低先验不应形成大片半透明');
  assert.equal(alphaAt(output, 13, 31), 255, '衣物到裁切边界时也保留实色');
  assert.equal(alphaAt(output, 26, 15), 0, '有背景种子的封闭区域仍然留空');
  const smallHole = probabilities.slice();
  // 另取独立强背景点，证明面积小到被侵蚀掉时依然有机会保留。
  smallHole[25 * w + 27] = 0;
  assert.equal(alphaAt(await matte(source, smallHole), 27, 25), 0);
});

test('连续 ISNet 蒙版、空满图和源 alpha 均保留有效语义', async () => {
  const { buildMask } = await load('pipeline/isnetPixels.js');
  const source = image(5, 1, (x) => [180, 90, 50, [0, 64, 128, 192, 255][x]]);
  const empty = await matte(source, new Float32Array(5));
  const full = await matte(source, new Float32Array(5).fill(1));
  const ambiguous = await matte(source, new Float32Array(5).fill(0.5));
  assert.deepEqual(Array.from({ length: 5 }, (_, x) => alphaAt(empty, x, 0)), [0, 0, 0, 0, 0]);
  assert.deepEqual(full.data, source.data);
  assert.deepEqual(Array.from({ length: 5 }, (_, x) => alphaAt(ambiguous, x, 0)), [0, 32, 64, 96, 128]);
  const ramp = buildMask(Float32Array.of(0, 1), 2, 1, 4, 1);
  assert.deepEqual(Array.from(ramp), [0, 0.25, 0.75, 1]);
  assert.throws(() => buildMask(Float32Array.of(0, NaN), 2, 1, 4, 1));
  assert.throws(() => buildMask(Float32Array.of(0), 2, 1, 4, 1), RangeError);
  assert.throws(() => buildMask(Float32Array.of(0), 1, 1, 0, 1), RangeError);
  const lowSignal = buildMask(Float32Array.of(0.01, 0.02), 2, 1, 2, 1);
  assert.ok(Math.max(...lowSignal) < 0.03, '弱信号不应拉伸出确定前景');
});

test('精修入口拒绝不匹配的 RGBA、蒙版和非法透明度', async () => {
  const { refineAlphaMatte } = await load('pipeline/alphaMatting.js');
  const source = image(2, 1, () => [0, 0, 0, 255]);
  assert.throws(() => refineAlphaMatte(source, Float32Array.of(0)), RangeError);
  assert.throws(() => refineAlphaMatte({ ...source, width: 3 }, Float32Array.of(0, 0, 0)), RangeError);
  assert.throws(() => refineAlphaMatte({ ...source, height: 0 }, new Float32Array(0)), RangeError);
  assert.throws(() => refineAlphaMatte(source, Float32Array.of(0, NaN)), RangeError);
  assert.throws(() => refineAlphaMatte(source, Float32Array.of(-0.1, 0)), RangeError);
  assert.throws(() => refineAlphaMatte(source, Float32Array.of(0, 1.1)), RangeError);
});

test('PixelOE 不扩张 alpha，透明配色无白底晕染或隐藏 RGB 贡献', async () => {
  const { pixeloeDownscale } = await load('pixeloe/index.js');
  const input = (hidden) => image(16, 16, (x, y) => x < 4 || (x >= 4 && x < 8 && y < 8) ? [26, 34, 42, 128] : [...hidden, 0]);
  const options = { targetWidth: 4, patchSize: 4 };
  const source = input([255, 0, 130]);
  const normal = pixeloeDownscale(source, options);
  const noOutline = pixeloeDownscale(source, { ...options, thickness: 0 });
  const alphas = (result) => Array.from(result.data.filter((_, i) => i % 4 === 3));
  assert.deepEqual(alphas(normal), [128, 128, 0, 0, 128, 128, 0, 0, 128, 0, 0, 0, 128, 0, 0, 0]);
  assert.deepEqual(alphas(normal), alphas(noOutline));
  assert.deepEqual(normal.data, pixeloeDownscale(input([0, 255, 0]), options).data);
  const edge = normal.data.slice(5 * 4, 5 * 4 + 3);
  assert.ok(edge.every((v, i) => Math.abs(v - [26, 34, 42][i]) <= 4), `透明前景颜色被污染 ${edge}`);
  const transparent = pixeloeDownscale(image(4, 4, () => [255, 0, 200, 0]), options);
  assert.ok(transparent.data.every((byte) => byte === 0));
});

test('AI 经典采样和 PixelOE 按覆盖率留空，旧经典采样保留原判定', async () => {
  const { runPipelineOnImage } = await load('pipeline/index.js');
  const source = image(2, 1, (x) => [160, 30, 20, x ? 180 : 50]);
  const options = { width: 2, maxColors: 16, backgroundMode: 'keep', backgroundColor: [255, 255, 255], tolerance: 32 };
  const runtime = { removeBackgroundAI: async (decoded) => decoded };
  for (const pixelate of ['legacy', 'pixeloe']) {
    const ai = await runPipelineOnImage(source, { ...options, pixelate, backgroundRemoval: 'ai' }, undefined, runtime);
    assert.equal(ai.cells[0], null, pixelate);
    assert.notEqual(ai.cells[1], null, pixelate);
  }
  const legacy = await runPipelineOnImage(source, options);
  assert.notEqual(legacy.cells[0], null);
});
