const assert = require('node:assert/strict');
const { test } = require('node:test');

const dark = 'mard-h16';
const light = 'mard-e16';
const medium = 'mard-f11';
const colors = { D: dark, L: light, M: medium, '.': null };
const grid = (rows) => Array.from(rows.join(''), (symbol) => colors[symbol]);
const repair = { type: 'repair_fringe' };

async function preview(rows, constraints) {
  const { createProject, withCells } = await import('../generated/dist/src/project.js');
  const { previewPatternEdit } = await import('../generated/dist/src/editing/index.js');
  const project = withCells(createProject(rows[0].length, rows.length), grid(rows));
  return previewPatternEdit(project, { layerId: 'base', operations: [repair], constraints });
}

test('将连续亮边吸附至内侧颜色，保持总豆数和连通分量', async () => {
  const result = await preview(['.......', '.DDDDD.', '.LDDDD.', '.LDDDD.', '.DDDDD.', '.......']);
  assert.deepEqual(result.changes, [
    { x: 1, y: 2, before: light, after: dark },
    { x: 1, y: 3, before: light, after: dark },
  ]);
  assert.equal(result.beforeQuality.metrics.fringe_count, 2);
  assert.equal(result.afterQuality.metrics.fringe_count, 0);
  assert.equal(result.afterQuality.metrics.totalBeads, result.beforeQuality.metrics.totalBeads);
  assert.equal(result.afterQuality.metrics.connectedComponents, 1);
});

test('第一轮清除单连亮刺，第二轮换色处理新暴露的内侧亮格', async () => {
  const result = await preview(['...L...', '.DDMDD.', '.DDDDD.', '.DDDDD.', '.......']);
  assert.deepEqual(result.changes, [
    { x: 3, y: 0, before: light, after: null },
    { x: 3, y: 1, before: medium, after: dark },
  ]);
  assert.equal(result.afterQuality.metrics.fringe_count, 0);
  assert.equal(result.afterQuality.metrics.connectedComponents, 1);
  assert.equal(result.afterQuality.metrics.pinhole_count, 0);
});

test('有安全清空与断连清空时拆分批次，保留分量的桥接格', async () => {
  const result = await preview([
    '...............', '.DDDDD.........', '.DDDDD.DDD.....', '.DDDDD.LDD.....',
    '.DDDDD.DDDLDD..', '.DDDDD.DDD.....', '...............',
  ]);
  assert.deepEqual(result.changes, [{ x: 7, y: 3, before: light, after: null }]);
  assert.equal(result.afterQuality.metrics.fringe_count, 1);
  assert.equal(result.afterQuality.metrics.connectedComponents, 2);
  assert.equal(result.beforeQuality.metrics.disconnectedBeads - result.afterQuality.metrics.disconnectedBeads, 1);
});

test('保留实心主体外的单色亮描边和保护区', async () => {
  const outlined = await preview(['.......', '.LLLLL.', '.LDDDL.', '.LDDDL.', '.LDDDL.', '.LLLLL.', '.......']);
  assert.ok(outlined.beforeQuality.metrics.fringe_count > 0);
  assert.deepEqual(outlined.changes, []);
  const protectedResult = await preview(['.DDDDD.', '.LDDDD.', '.LDDDD.', '.DDDDD.'], {
    protectedRegions: [{ x: 1, y: 1, width: 1, height: 1 }],
  });
  assert.deepEqual(protectedResult.changes, [{ x: 1, y: 2, before: light, after: dark }]);
});

test('修复读取完整质量候选，质检对外坐标仍限制为 50 个', async () => {
  const result = await preview(['D'.repeat(65), `D${'L'.repeat(63)}D`, 'D'.repeat(65), 'D'.repeat(65)]);
  assert.equal(result.beforeQuality.metrics.fringe_count, 0);
  const border = await preview([`D${'L'.repeat(63)}D`, 'D'.repeat(65), 'D'.repeat(65)]);
  assert.equal(border.beforeQuality.metrics.fringe_count, 63);
  assert.equal(border.beforeQuality.metrics.fringe_cells.length, 50);
  assert.equal(border.changes.length, 63);
  assert.equal(border.afterQuality.metrics.fringe_count, 0);
});

test('AI 生成默认修复部分覆盖边缘，尊重关闭开关和实色像素，非 AI 沿用原语义', async () => {
  const { runPipelineOnImage } = await import('../generated/dist/src/pipeline/index.js');
  const { getColor } = await import('../generated/dist/src/palette.js');
  const rows = ['.......', '.DDDDD.', '.LDDDD.', '.LDDDD.', '.DDDDD.', '.......'];
  const data = new Uint8ClampedArray(rows.length * rows[0].length * 4);
  grid(rows).forEach((color, index) => {
    if (color) data.set([...getColor(color).rgb, index === 15 ? 200 : 255], index * 4);
  });
  const source = { width: 7, height: 6, data };
  const options = { width: 7, maxColors: 2, generationStyle: 'cartoon', backgroundMode: 'keep', backgroundRemoval: 'ai', backgroundColor: [255, 255, 255], tolerance: 32, speckleReduction: 0 };
  const runtime = { removeBackgroundAI: async (image) => image };
  const before = await runPipelineOnImage(source, { ...options, repairFringe: false }, undefined, runtime);
  const after = await runPipelineOnImage(source, options, undefined, runtime);
  assert.equal(before.cells[15], light);
  assert.equal(after.cells[15], dark);
  assert.equal(after.cells[22], light);
  assert.equal(after.qualityReport.fringe_count, 1);
  assert.equal(after.totalBeads, before.totalBeads);
  assert.equal(after.colorsUsed, before.colorsUsed);
  const nonAI = { ...options, backgroundRemoval: 'keep' };
  assert.deepEqual(await runPipelineOnImage(source, nonAI), await runPipelineOnImage(source, { ...nonAI, repairFringe: false }));
  const opaque = { ...source, data: source.data.map((value, index) => index % 4 === 3 ? 255 : value) };
  assert.deepEqual(await runPipelineOnImage(opaque, options, undefined, runtime),
    await runPipelineOnImage(opaque, { ...options, repairFringe: false }, undefined, runtime));
});
