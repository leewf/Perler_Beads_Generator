// 先运行 npm run build，再运行 node --test scripts/test-quality-metrics.cjs。
const assert = require('node:assert/strict');
const { test } = require('node:test');

const colors = { D: 'mard-h7', L: 'mard-h2', '.': null };
const quality = import('../generated/dist/src/quality/patternQA.js');

async function analyze(...rows) {
  const { analyzePattern } = await quality;
  return analyzePattern([...rows.join('')].map((symbol) => colors[symbol]), rows[0].length, rows.length, 2);
}

function silhouette(positions) {
  const width = Math.max(...positions) + 3;
  return positions.map((x) => '.'.repeat(x) + 'D'.repeat(width - x));
}

test('均匀斜线和正常 2,3,2,3 交替的 jaggy 为零', async () => {
  for (const positions of [[0, 1, 2, 3, 4], [0, 2, 5, 7, 10]]) {
    const report = await analyze(...silhouette(positions));
    assert.equal(report.jaggy_rate, 0);
    assert.deepEqual(report.jaggy_cells, []);
  }
});

test('3,1,3 和 4,2,3 步长在中间的短步终点报告 jaggy', async () => {
  for (const [positions, x] of [[[0, 3, 4, 7], 4], [[0, 4, 6, 9], 6]]) {
    const rows = silhouette(positions);
    const report = await analyze(...rows);
    assert.ok(report.jaggy_rate > 0);
    assert.deepEqual(report.jaggy_cells, [{ x, y: 2 }]);
    const transposed = [...rows[0]].map((_, column) => rows.map((row) => row[column]).join(''));
    assert.deepEqual((await analyze(...transposed)).jaggy_cells, [{ x: 2, y: x }]);
  }
});

test('同色 L 拐角命中，实心 2×2 和转折后仍延长的 L 不命中', async () => {
  const report = await analyze('DD', 'D.');
  assert.equal(report.double_rate, 1 / 3);
  assert.deepEqual(report.double_cells, [{ x: 0, y: 0 }]);
  assert.equal((await analyze('DD', 'DD')).double_rate, 0);
  assert.equal((await analyze('DDD', 'D..')).double_rate, 0);
});

test('浅色亮边命中，深色边包浅色内核时为零', async () => {
  const report = await analyze('LDDD', 'LDDD', 'LDDD', 'LDDD');
  assert.equal(report.fringe_count, 2);
  assert.deepEqual(report.fringe_cells, [{ x: 0, y: 1 }, { x: 0, y: 2 }]);
  assert.equal((await analyze('DDDD', 'DLLD', 'DLLD', 'DDDD')).fringe_count, 0);
});

test('同色干净图案和缺少色卡 Lab 的内邻不产生 fringe', async () => {
  assert.equal((await analyze('DDD', 'DDD', 'DDD')).fringe_count, 0);
  const { analyzePattern } = await quality;
  const cells = [...'LDDL?DLDD'].map((symbol) => colors[symbol] ?? 'unknown');
  assert.equal(analyzePattern(cells, 3, 3, 3).fringe_count, 0);
});

test('pinholes 只计被四邻围住的一格或两格封闭空区', async () => {
  const report = await analyze('DDDDDDDD', 'D.D..DDD', 'DDDDDDDD', 'D...DD.D', 'DDDDDD.D');
  assert.equal(report.pinhole_count, 2);
  assert.deepEqual(report.pinhole_cells, [{ x: 1, y: 1 }, { x: 3, y: 1 }, { x: 4, y: 1 }]);
});

test('检查合成图时保留完整命中数量，坐标按行截取前 50 个，指标不拦截', async () => {
  const { inspectPattern } = await quality;
  const rows = Array(60).fill('LDDD');
  const { metrics, passed } = inspectPattern({ width: 4, height: 60, cells: [...rows.join('')].map((symbol) => colors[symbol]) }, 2);
  assert.equal(passed, true);
  assert.equal(metrics.fringe_count, 58);
  assert.equal(metrics.fringe_cells.length, 50);
  assert.deepEqual(metrics.fringe_cells[0], { x: 0, y: 1 });
  assert.deepEqual(metrics.fringe_cells[49], { x: 0, y: 50 });
  assert.equal(metrics.speckleRatio, 0);
});
