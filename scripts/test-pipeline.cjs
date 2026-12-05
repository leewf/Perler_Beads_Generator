// 先运行 npm run build，再运行 node scripts/test-pipeline.cjs。
const assert = require('node:assert/strict');
const path = require('node:path');
const { decodePng } = require('./png-decode.cjs');

const options = {
  width: 52,
  maxColors: 24,
  backgroundMode: 'keep',
  backgroundColor: [255, 255, 255],
  tolerance: 32,
  speckleReduction: 0,
  generationStyle: 'cartoon',
};

function checkReport(result) {
  const report = result.qualityReport;
  assert.equal(report.totalBeads, result.totalBeads);
  assert.equal(report.colorCount.value, result.colorsUsed);
  assert.equal(report.floatingBeads.value, report.floatingBeads.cells.length);
  for (const key of ['isolatedBeadRatio', 'floatingBeads', 'speckleRatio', 'colorCount', 'emptyRatio']) {
    const check = report[key];
    assert.ok(Number.isFinite(check.value), `${key} 缺少有效数值`);
    assert.ok(['ok', 'warn', 'error'].includes(check.level), `${key} 缺少等级`);
    assert.ok(Array.isArray(check.cells), `${key} 缺少坐标数组`);
    for (const { x, y } of check.cells) {
      assert.ok(x >= 0 && x < result.width && y >= 0 && y < result.height, `${key} 坐标超出图纸`);
    }
  }
}

async function main() {
  const { runPipelineOnImage } = await import('../generated/dist/src/pipeline/index.js');
  const { imageDataToBeads } = await import('../generated/dist/src/imageToBeads.js');
  const decoded = decodePng(path.join(__dirname, '../tests/fixtures/portrait.png'));
  const image = { ...decoded, data: new Uint8ClampedArray(decoded.data) };
  const legacy = await runPipelineOnImage(image, options);
  const stages = [];
  const pixeloe = await runPipelineOnImage(image, { ...options, pixelate: 'pixeloe' }, (stage) => stages.push(stage));
  const height = Math.max(1, Math.round(image.height / image.width * options.width));
  for (const result of [legacy, pixeloe]) {
    assert.equal(result.width, options.width);
    assert.equal(result.height, height);
    assert.equal(result.cells.length, options.width * height);
    assert.ok(result.totalBeads > 0);
    checkReport(result);
  }
  assert.deepEqual(legacy.cells, imageDataToBeads(image, options).cells);
  assert.notDeepEqual(pixeloe.cells, legacy.cells, '同一张样图在两种算法下应得到不同图纸');
  assert.deepEqual(stages, ['pixelate', 'match', 'quality']);

  const alphaGrid = {
    width: 3,
    height: 1,
    data: new Uint8ClampedArray([255, 0, 0, 0, 255, 0, 0, 50, 255, 0, 0, 180]),
  };
  // 格输入尺寸由 RGBA 图像决定。低覆盖率即使超过单像素 alpha 阈值也应留空。
  const grid = imageDataToBeads(alphaGrid, options, 'grid');
  assert.equal(grid.width, 3);
  assert.deepEqual(grid.cells.slice(0, 2), [null, null]);
  assert.notEqual(grid.cells[2], null);

  const legacyRemovalOptions = { ...options, backgroundMode: 'remove-white' };
  const legacyRemoval = await runPipelineOnImage(image, legacyRemovalOptions);
  assert.deepEqual(legacyRemoval.cells, imageDataToBeads(image, legacyRemovalOptions).cells);
  const preprocessingStages = [];
  const processed = await runPipelineOnImage(alphaGrid, {
    ...options, width: 8, backgroundRemoval: 'edge-fill', denoiseLevel: 1, stylize: 'realistic', pixelate: 'pixeloe',
  }, (stage) => preprocessingStages.push(stage));
  assert.deepEqual(preprocessingStages, ['background', 'denoise', 'stylize', 'pixelate', 'match', 'quality']);
  assert.equal(processed.width, 8);
  assert.equal(processed.height, 3);
  assert.equal(processed.cells.length, 24);
  checkReport(processed);
  assert.deepEqual(Array.from(alphaGrid.data), [255, 0, 0, 0, 255, 0, 0, 50, 255, 0, 0, 180]);

  console.log(`管线测试通过。两种算法均产出 ${pixeloe.width}×${pixeloe.height} 格，验证了图案差异、alpha 覆盖率、阶段顺序及质检字段。`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
