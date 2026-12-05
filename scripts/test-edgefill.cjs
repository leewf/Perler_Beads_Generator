const assert = require('node:assert/strict');
const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { pathToFileURL } = require('node:url');
const { decodePng, encodePng } = require('./png-decode.cjs');

const root = path.resolve(__dirname, '..');
const fixture = path.join(root, 'tests', 'fixtures', 'complex-bg.png');
const outputDir = path.join(root, '.agentSpace', 'artifacts', 'bg-test');

async function main() {
  const moduleUrl = pathToFileURL(path.join(root, 'generated/dist/src/pipeline/edgeFillBg.js'));
  const { removeBackgroundEdgeFill } = await import(moduleUrl.href);
  const decoded = decodePng(fixture);
  const image = { ...decoded, data: new Uint8ClampedArray(decoded.data) };
  const tolerance = 120;
  const start = performance.now();
  const result = removeBackgroundEdgeFill(image, { tolerance });
  const duration = performance.now() - start;

  const { width, height, data } = result;
  const [centerX, centerY] = [Math.floor(width / 2), Math.floor(height / 2)];
  const centerAlpha = data[(centerY * width + centerX) * 4 + 3];
  let removed = 0;
  let background = 0;
  let removedBackground = 0;
  let removedForeground = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      const isRemoved = image.data[index + 3] !== 0 && data[index + 3] === 0;
      const isBackground = (x - centerX) ** 2 + (y - centerY) ** 2 > 118 ** 2;
      removed += Number(isRemoved);
      background += Number(isBackground);
      removedBackground += Number(isBackground && isRemoved);
      removedForeground += Number(!isBackground && isRemoved);
    }
  }
  mkdirSync(outputDir, { recursive: true });
  const output = path.join(outputDir, 'complex-bg-edge-fill.png');
  writeFileSync(output, encodePng(width, height, Buffer.from(data)));
  console.log(`容差 ${tolerance}，抠除像素 ${removed}/${width * height}（${(removed / (width * height) * 100).toFixed(2)}%）`);
  console.log(`渐变背景抠除 ${removedBackground}/${background}（${(removedBackground / background * 100).toFixed(2)}%），主体误除 ${removedForeground}`);
  console.log(`红圆中心 alpha ${centerAlpha}，快速档耗时 ${duration.toFixed(2)} ms`);
  console.log(`输出：${output}`);
  assert.equal(centerAlpha, 255, '红圆中心应保留');
  assert.equal(removedForeground, 0, '红圆主体应保留');
  assert.ok(removedBackground / background > 0.5, '应抠除大部分渐变背景');

  for (const [w, h] of [[1, 1], [6, 9]]) {
    const solid = { width: w, height: h, data: new Uint8ClampedArray(w * h * 4).fill(255) };
    const cut = removeBackgroundEdgeFill(solid, { tolerance: 1 });
    for (let i = 0; i < cut.data.length; i += 4) {
      assert.deepEqual(cut.data.slice(i, i + 4), Uint8ClampedArray.of(255, 255, 255, 0));
    }
    assert.ok(solid.data.every((byte) => byte === 255), '快速档不得修改输入像素');
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
