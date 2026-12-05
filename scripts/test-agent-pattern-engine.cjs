// npm run build 后运行。--ai 会用仓库下载脚本固定的真实模型做 CPU 推理。
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');

function engine() {
  assert.ok(require('node:fs').existsSync(path.join(__dirname, 'agent-pattern-engine.cjs')), '服务端图像引擎尚不存在');
  return require('./agent-pattern-engine.cjs');
}

const readSource = () => readFile(path.join(__dirname, '../docs/realistic-source.jpg'));

function artifacts(entries) {
  assert.equal(new Set(entries.map(({ filename }) => filename)).size, entries.length);
  for (const { filename, contentType, bytes } of entries) {
    assert.ok(filename && contentType && Buffer.isBuffer(bytes) && bytes.length);
  }
  return Object.fromEntries(entries.map(({ filename, bytes }) => [filename, bytes]));
}

async function openPng(bytes) {
  const { createCanvas, loadImage } = require('@napi-rs/canvas');
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const image = await loadImage(bytes);
  const ctx = createCanvas(image.width, image.height).getContext('2d');
  ctx.drawImage(image, 0, 0);
  return { width: image.width, height: image.height, ctx };
}

function pdfPages(bytes) {
  const text = bytes.toString('latin1');
  assert.ok(text.startsWith('%PDF-1.4\n'));
  const offset = /startxref\n(\d+)\n%%EOF$/.exec(text);
  assert.ok(offset);
  assert.ok(text.startsWith('xref\n', Number(offset[1])));
  return [...text.matchAll(/\/Type \/Page \/Parent 2 0 R \/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/g)]
    .map((page) => page.slice(1).map(Number));
}

test('从真实 JPEG 生成项目和去背景、原始像素及标注预览', async () => {
  const { generatePattern } = engine();
  const result = await generatePattern(await readSource(), {
    name: '宠物照片', width: 52, maxColors: 20, pixelate: 'pixeloe', backgroundRemoval: 'edge-fill',
  });
  const { project } = result;
  assert.equal(project.width, 52);
  assert.equal(project.name, '宠物照片');
  assert.equal(project.activeBrand, 'MARD');
  assert.deepEqual(project.cells, project.layers[0].cells);
  assert.ok(project.cells.some(Boolean));
  assert.ok(new Set(project.cells.filter(Boolean)).size <= 20);
  const files = artifacts(result.previews);
  assert.deepEqual(Object.keys(files).sort(), ['background.png', 'original.png', 'pattern-preview.png', 'pixel-art.png', 'sampling-preview.png']);
  const original = await openPng(files['original.png']);
  const background = await openPng(files['background.png']);
  assert.equal(background.width, original.width);
  assert.equal(background.height, original.height);
  const pixelArt = await openPng(files['pixel-art.png']);
  assert.deepEqual([pixelArt.width, pixelArt.height], [project.width, project.height]);
  const { getColor } = await import('../generated/dist/src/palette.js');
  const pixels = pixelArt.ctx.getImageData(0, 0, project.width, project.height).data;
  project.cells.forEach((id, index) => {
    const expected = id ? [...getColor(id).rgb, 255] : [0, 0, 0, 0];
    assert.deepEqual([...pixels.subarray(index * 4, index * 4 + 4)], expected);
  });
  const sampling = await openPng(files['sampling-preview.png']);
  assert.deepEqual([sampling.width, sampling.height], [project.width, project.height]);
  const annotated = await openPng(files['pattern-preview.png']);
  assert.ok(annotated.width > project.width * 4);
});

test('多色源图可生成单色工程并保留占用格', async () => {
  const { generatePattern } = engine();
  const { createCanvas } = require('@napi-rs/canvas');
  const canvas = createCanvas(32, 16);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ff0000';
  ctx.fillRect(0, 0, 16, 16);
  ctx.fillStyle = '#0000ff';
  ctx.fillRect(16, 0, 16, 16);
  const source = canvas.toBuffer('image/png');
  const twoColors = await generatePattern(source, { width: 8, maxColors: 2 });
  assert.equal(new Set(twoColors.project.cells).size, 2, '该输入应能区分两种色卡颜色');
  const monochrome = await generatePattern(source, { width: 8, maxColors: 1 });
  assert.equal(new Set(monochrome.project.cells.filter(Boolean)).size, 1);
  assert.equal(monochrome.project.cells.filter(Boolean).length, 32);
  assert.ok(!artifacts(monochrome.previews)['sampling-preview.png'], '经典采样不提供与实际输入不一致的中间图');
});

test('成品含透明高清 PNG、可标注 SVG、有效 PDF 和完整工程与报告', async () => {
  const { createProject, withCells } = await import('../generated/dist/src/project.js');
  const { renderExports } = engine();
  const project = withCells(createProject(5, 3, '中文图纸'), [
    'mard-a1', null, 'mard-a2', null, 'mard-a3', null, null, null, null, null, 'mard-a1',
  ]);
  project.boardSettings = { boardWidth: 3, boardHeight: 2, showBoardIds: true };
  const report = { passed: true, errors: [], warnings: [], metrics: {} };
  const defaults = artifacts(await renderExports(project, {}, report));
  assert.deepEqual(Object.keys(defaults).sort(), ['pattern.png', 'project.json', 'quality-report.json']);
  const files = artifacts(await renderExports(project, { formats: ['png', 'svg', 'pdf', 'board-pdf', 'json', 'report'] }, report));
  const { width, height, ctx } = await openPng(files['pattern.png']);
  assert.deepEqual([width, height], [812, 1327]);
  assert.equal(ctx.getImageData(0, 0, 1, 1).data[3], 0);
  assert.equal(ctx.getImageData(325, 420, 1, 1).data[3], 0, '第一行第二格保持透明');
  assert.equal(ctx.getImageData(241, 420, 1, 1).data[3], 255, '第一行第一格保持实色');
  const svg = files['pattern.svg'].toString();
  assert.match(svg, /<svg [^>]+viewBox="0 0 236 386"/);
  assert.match(svg, /中文图纸|aria-label="中文图纸/);
  assert.match(svg, /text-anchor="middle"[^>]*>A1<|aria-label="A1"/);
  assert.equal(pdfPages(files['pattern.pdf']).length, 1);
  assert.deepEqual(pdfPages(files['pattern-boards.pdf']), Array.from({ length: 4 }, () => [595.28, 841.89]));
  assert.deepEqual(JSON.parse(files['project.json']), project);
  const savedReport = JSON.parse(files['quality-report.json']);
  assert.equal(savedReport.passed, true);
  assert.ok(savedReport.artifactChecks['pattern.png']);
  const boards = savedReport.artifactChecks['pattern-boards.pdf'];
  assert.equal(boards.pages, 4);
  assert.equal(boards.coveredCells, 15);
  assert.deepEqual(boards.tiles, [
    { page: 1, row: 1, column: 1, firstColumn: 1, lastColumn: 3, firstRow: 1, lastRow: 2, overlapRight: 2, overlapBottom: 1 },
    { page: 2, row: 1, column: 2, firstColumn: 4, lastColumn: 5, firstRow: 1, lastRow: 2, overlapRight: 0, overlapBottom: 1 },
    { page: 3, row: 2, column: 1, firstColumn: 1, lastColumn: 3, firstRow: 3, lastRow: 3, overlapRight: 2, overlapBottom: 0 },
    { page: 4, row: 2, column: 2, firstColumn: 4, lastColumn: 5, firstRow: 3, lastRow: 3, overlapRight: 0, overlapBottom: 0 },
  ]);
});

test('A4 成品复检能发现重复嵌入的页面 JPEG', async () => {
  const { createProject, withCells } = await import('../generated/dist/src/project.js');
  const { A4_RASTER_WIDTH, A4_RASTER_HEIGHT, renderBoardPdf } = await import('../generated/dist/src/exporters.js');
  const { createCanvas } = require('@napi-rs/canvas');
  const { checkPdf } = require('./agent-pattern-checks.cjs');
  const project = withCells(createProject(2, 1, '分板'), ['mard-a1', 'mard-a2']);
  project.boardSettings = { boardWidth: 1, boardHeight: 1, showBoardIds: true };
  let firstJpeg;
  const options = { projectName: project.name, showColorCodes: true, showGuideLines: true };
  const document = renderBoardPdf(project, options, createCanvas, (canvas) => {
    firstJpeg ??= canvas.toBuffer('image/jpeg', 96);
    return firstJpeg;
  });
  const bytes = Buffer.from(await document.arrayBuffer());
  assert.deepEqual(pdfPages(bytes), [[595.28, 841.89], [595.28, 841.89]]);
  assert.throws(() => checkPdf(bytes, 2, A4_RASTER_WIDTH, A4_RASTER_HEIGHT, true), /第 2 页.*第 1 页.*重复/);
});

test('分板审图按顺序展示全部七张 A4 页并控制预览尺寸', async () => {
  const { createProject, withCells } = await import('../generated/dist/src/project.js');
  const { previewPattern } = engine();
  const project = withCells(createProject(7, 1, '分板审图'), Array(7).fill('mard-a1'));
  project.boardSettings = { boardWidth: 1, boardHeight: 1, showBoardIds: true };
  const files = artifacts(await previewPattern(project, { formats: ['board-pdf'] }));
  assert.deepEqual(Object.keys(files).filter((name) => name.startsWith('board-preview-')), ['board-preview-01.png', 'board-preview-02.png']);
  const first = await openPng(files['board-preview-01.png']);
  const last = await openPng(files['board-preview-02.png']);
  assert.deepEqual([first.width, first.height], [1524, 3207]);
  assert.deepEqual([last.width, last.height], [768, 1077]);
  assert.notDeepEqual(first.ctx.getImageData(28, 62, 280, 35).data, last.ctx.getImageData(28, 62, 280, 35).data);
});

test('局部对照把同一坐标的原图和修改后合成图并排绘制', async () => {
  const { createProject, withCells } = await import('../generated/dist/src/project.js');
  const { previewPattern } = engine();
  const base = withCells(createProject(12, 12), [null, 'mard-a1']);
  const candidate = withCells(base, [null, 'mard-h1']);
  const files = artifacts(await previewPattern(candidate, {}, {
    baseProject: base, changes: [{ x: 1, y: 0, before: 'mard-a1', after: 'mard-h1' }],
  }));
  const comparison = await openPng(files['edit-comparison.png']);
  assert.ok(comparison.width > comparison.height);
  assert.ok(comparison.width < 600, '单格编辑只显示带边距的局部');
  assert.notDeepEqual(
    comparison.ctx.getImageData(69, 61, 1, 1).data,
    comparison.ctx.getImageData(Math.floor(comparison.width / 2) + 75, 61, 1, 1).data,
  );
});

test('拒绝无效的图片和不受支持的导出格式', async () => {
  const { generatePattern, renderExports } = engine();
  await assert.rejects(() => generatePattern(Buffer.from('not an image')), /PNG|JPEG|WebP/);
  const { createProject } = await import('../generated/dist/src/project.js');
  await assert.rejects(() => renderExports(createProject(), { formats: ['bmp'] }), /bmp/);
});

test('固定 ISNet 模型在 Node CPU 上真实抠图并保留羽化透明', { skip: !process.argv.includes('--ai') }, async () => {
  const { generatePattern } = engine();
  const { project, previews } = await generatePattern(await readSource(), {
    width: 40, maxColors: 20, backgroundRemoval: 'ai', pixelate: 'pixeloe',
  });
  const { width, height, ctx } = await openPng(artifacts(previews)['background.png']);
  const data = ctx.getImageData(0, 0, width, height).data;
  const counts = { empty: 0, solid: 0, feathered: 0 };
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] === 0) counts.empty += 1;
    else if (data[i] === 255) counts.solid += 1;
    else counts.feathered += 1;
  }
  assert.ok(counts.empty > 100 && counts.solid > 100 && counts.feathered > 100, JSON.stringify(counts));
  assert.ok(project.cells.some(Boolean) && project.cells.some((cell) => cell === null));
  console.log('真实 ISNet alpha 统计', { width, height, ...counts });
});
