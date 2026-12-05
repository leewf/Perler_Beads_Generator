// 先运行 npm run build，再运行 node --test scripts/test-agent-editing.cjs。
const assert = require('node:assert/strict');
const { test } = require('node:test');

const A = 'mard-a1';
const B = 'mard-a2';
const C = 'mard-a3';
const symbols = { A, B, C, '.': null };
const grid = (...rows) => rows.join('').split('').map((symbol) => symbols[symbol]);
const rect = (x, y, width, height) => ({ x, y, width, height });

async function project(rows, top) {
  const { createProject, composeVisibleCells } = await import('../generated/dist/src/project.js');
  const result = createProject(rows[0].length, rows.length);
  result.layers[0].cells = grid(...rows);
  if (top) result.layers.push({ ...result.layers[0], id: 'top', cells: grid(...top) });
  result.cells = composeVisibleCells(result.layers, result.width, result.height);
  return result;
}

async function preview(pattern, operations, constraints = {}, layerId = 'base') {
  const { previewPatternEdit } = await import('../generated/dist/src/editing/index.js').catch((error) => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.url?.endsWith('/dist/src/editing/index.js')) throw error;
    return {};
  });
  assert.equal(typeof previewPatternEdit, 'function', '缺少编辑预览入口 previewPatternEdit');
  return previewPatternEdit(pattern, { layerId, operations, constraints });
}

async function inspect(pattern, maxColors, options) {
  const { inspectPattern } = await import('../generated/dist/src/quality/patternQA.js');
  assert.equal(typeof inspectPattern, 'function', '缺少合成图质检入口 inspectPattern');
  return inspectPattern(pattern, maxColors, options);
}

const setCells = (...cells) => ({ type: 'set_cells', cells });

test('编辑入口公开同一个合成图质检函数', async () => {
  const editing = await import('../generated/dist/src/editing/index.js');
  const quality = await import('../generated/dist/src/quality/patternQA.js');
  assert.equal(editing.inspectPattern, quality.inspectPattern);
});

test('矩形换色使用内部色号，映射同时生效，差异按行排列', async () => {
  const input = await project(['ABA', 'BAA']);
  const snapshot = structuredClone(input);
  const operation = { type: 'remap_colors', mapping: { [A]: B, [B]: C }, scope: rect(0, 0, 2, 1) };
  const result = await preview(input, [operation]);
  assert.deepEqual(result.changes, [
    { x: 0, y: 0, before: A, after: B },
    { x: 1, y: 0, before: B, after: C },
  ]);
  assert.deepEqual(result.project.cells, grid('BCA', 'BAA'));
  assert.deepEqual(input, snapshot);
  assert.deepEqual(await preview(input, [operation]), result);
});

test('精确修格清空上层后露出下层，前后质检使用真实合成结果', async () => {
  const input = await project(['AAA'], ['.B.']);
  const result = await preview(input, [setCells({ x: 1, y: 0, colorId: null })], { maxColors: 1 }, 'top');
  assert.deepEqual(result.changes, [{ x: 1, y: 0, before: B, after: null }]);
  assert.deepEqual(result.project.cells, grid('AAA'));
  assert.deepEqual(result.project.layers[0].cells, grid('AAA'));
  assert.equal(result.beforeQuality.passed, false);
  assert.equal(result.afterQuality.passed, true);
});

test('无效色号、越界格和非法矩形返回具体错误', async () => {
  const input = await project(['AAA']);
  await assert.rejects(() => preview(input, [setCells({ x: 0, y: 0, colorId: 'A1' })]), /色号.*A1/);
  await assert.rejects(() => preview(input, [setCells({ x: 3, y: 0, colorId: B })]), /坐标.*3.*0/);
  await assert.rejects(() => preview(input, [{ type: 'remap_colors', mapping: { [A]: B }, scope: rect(3, 0, 1, 1) }]), /选区/);
});

test('锁定图层、保护区和修改预算分别拦截写入', async () => {
  const input = await project(['AAA'], ['...']);
  input.layers[1].locked = true;
  const edit = setCells({ x: 2, y: 0, colorId: B }, { x: 0, y: 0, colorId: C });
  await assert.rejects(() => preview(input, [edit], {}, 'top'), /图层.*top.*锁定/);
  await assert.rejects(() => preview(input, [edit], { protectedRegions: [rect(2, 0, 1, 1)] }), /保护.*2.*0/);
  await assert.rejects(() => preview(input, [edit], { maxChangedCells: 1 }), /预算.*1.*2/);
  assert.deepEqual(input.cells, grid('AAA'));
});

test('被上层遮挡的编辑仍计入预算，重复写入以净变化计数', async () => {
  const input = await project(['AAA'], ['BBB']);
  const edit = setCells({ x: 1, y: 0, colorId: C }, { x: 1, y: 0, colorId: B });
  await assert.rejects(() => preview(input, [edit], { maxChangedCells: 0 }), /预算/);
  const result = await preview(input, [edit], { maxChangedCells: 1 });
  assert.deepEqual(result.changes, [{ x: 1, y: 0, before: A, after: B }]);
  assert.deepEqual(result.project.cells, grid('BBB'));
});

test('连通保护检测真实断裂，即使同时合并另一处也会拦截', async () => {
  const input = await project(['AAA.A.A']);
  const edit = setCells({ x: 1, y: 0, colorId: null }, { x: 5, y: 0, colorId: A });
  await assert.rejects(() => preview(input, [edit]), /连通/);
  await assert.rejects(() => preview(input, [setCells({ x: 1, y: 0, colorId: null })]), /连通/);
});

test('旧网页报告保留同色浮豆，新质检区分相邻异色与真实断开的占用格', async () => {
  const { analyzePattern } = await import('../generated/dist/src/quality/patternQA.js');
  assert.equal(analyzePattern(grid('ABA'), 3, 1, 3).floatingBeads.value, 3);
  const joined = await inspect(await project(['ABA']), 3);
  assert.equal(joined.passed, true);
  assert.equal(joined.metrics.connectedComponents, 1);
  assert.ok(joined.warnings.some(({ code }) => code === 'isolated_color'));
  const multiPiece = await project(['AAA.BB']);
  const separated = await inspect(multiPiece, 3);
  assert.equal(separated.passed, true);
  assert.equal(separated.metrics.connectedComponents, 2);
  assert.deepEqual(separated.warnings.find(({ code }) => code === 'disconnected_cells').cells, [
    { x: 4, y: 0 }, { x: 5, y: 0 },
  ]);
  const singlePiece = await inspect(multiPiece, 3, { requireConnected: true });
  assert.equal(singlePiece.passed, false);
  assert.ok(singlePiece.errors.some(({ code }) => code === 'disconnected_cells'));
});

test('短毛刺预览只修所选的完整细枝，保留输入图纸', async () => {
  const input = await project(['AAA..', 'AAAAA', 'AAA..']);
  const operation = { type: 'remove_spurs', scope: rect(3, 1, 2, 1), maxSpurCells: 2 };
  const limited = await preview(input, [{ ...operation, maxSpurCells: 1 }]);
  assert.deepEqual(limited.changes, []);
  const result = await preview(input, [operation]);
  assert.deepEqual(result.changes, [
    { x: 3, y: 1, before: A, after: null }, { x: 4, y: 1, before: A, after: null },
  ]);
  assert.deepEqual(input.cells, grid('AAA..', 'AAAAA', 'AAA..'));
});

test('短毛刺候选保留触碰保护区的整段细枝，同时修剪同选区内的另一段', async () => {
  const input = await project(['..AAA..', 'AAAAAAA', '..AAA..']);
  const operation = { type: 'remove_spurs', scope: rect(0, 0, 7, 3), maxSpurCells: 2 };
  const result = await preview(input, [operation], { protectedRegions: [rect(1, 1, 1, 1)] });
  assert.deepEqual(result.project.cells, grid('..AAA..', 'AAAAA..', '..AAA..'));
  assert.deepEqual(result.changes, [
    { x: 5, y: 1, before: A, after: null }, { x: 6, y: 1, before: A, after: null },
  ]);
});

test('细线和逐级变窄的锐角不进入轮廓修整候选', async () => {
  const samples = [['AAAAA'], ['..A..', '.AAA.', 'AAAAA', 'AAAAA'], ['A...', 'AA..', '.AA.', '..AA']];
  for (const rows of samples) {
    const input = await project(rows);
    const scope = rect(0, 0, input.width, input.height);
    for (const type of ['remove_spurs', 'smooth_outline']) {
      const result = await preview(input, [{ type, scope, maxSpurCells: 3 }]);
      assert.deepEqual(result.changes, [], `${type} 应保留 ${rows.join('/')}`);
    }
  }
});

test('阶梯修整为选区内的厚轮廓补出局部凹阶', async () => {
  const input = await project(['AA....', 'AAA...', 'AAAA..', 'AAAAA.', 'AAAAAA']);
  const operation = { type: 'smooth_outline', scope: rect(3, 1, 1, 1) };
  const result = await preview(input, [operation]);
  assert.deepEqual(result.changes, [{ x: 3, y: 1, before: null, after: A }]);
  assert.equal(result.afterQuality.metrics.connectedComponents, 1);
});

test('阶梯修整跳过受保护的候选格，同时保留同选区其他候选', async () => {
  const input = await project(['AA....', 'AAA...', 'AAAA..', 'AAAAA.', 'AAAAAA']);
  const operation = { type: 'smooth_outline', scope: rect(0, 0, 6, 5) };
  const result = await preview(input, [operation], { protectedRegions: [rect(3, 1, 1, 1)] });
  assert.deepEqual(result.changes, [{ x: 4, y: 2, before: null, after: A }]);
});
