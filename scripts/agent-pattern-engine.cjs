const { createCanvas, GlobalFonts, ImageData, loadImage } = require('@napi-rs/canvas');
const { imageSize } = require('image-size');
const { checkPatternPng, checkPdf, checkBoardCoverage } = require('./agent-pattern-checks.cjs');
const { removeBackgroundAI } = require('./agent-pattern-isnet.cjs');

const MAX_IMAGE_PIXELS = 24_000_000;
const MAX_IMAGE_BYTES = 24 * 1024 * 1024;
const MAX_IMAGE_SIDE = 8192;
const MAX_PATTERN_SIDE = 256;
const MAX_PDF_PAGES = 64;
const DEFAULT_FORMATS = ['png', 'json', 'report'];
const FORMATS = ['png', 'svg', 'pdf', 'board-pdf', 'json', 'report'];
const IMAGE_TYPES = ['png', 'jpg', 'webp'];
const CJK_FONTS = ['Microsoft YaHei', 'Noto Sans CJK SC', 'Noto Sans SC', 'WenQuanYi Zen Hei', 'PingFang SC', 'SimSun'];
const FONT_ALIAS = 'Agent Pattern CJK';
let runtime;
let fontFamily;

function loadSharedModules() {
  runtime ??= Promise.all([
    import('../generated/dist/src/pipeline/index.js'),
    import('../generated/dist/src/project.js'),
    import('../generated/dist/src/exporters.js'),
    import('../generated/dist/src/palette.js'),
  ]).then(([pipeline, project, exporters, palette]) => ({ pipeline, project, exporters, palette }));
  return runtime;
}

function resolveFont() {
  if (fontFamily) return fontFamily;
  const configured = process.env.BEADS_CJK_FONT;
  if (configured && !GlobalFonts.registerFromPath(configured, FONT_ALIAS)) {
    throw new Error('BEADS_CJK_FONT 指向的中文字体无法加载。');
  }
  const family = configured ? FONT_ALIAS : CJK_FONTS.find((name) => GlobalFonts.has(name));
  if (!family) throw new Error('缺少中文字体。Linux 可安装 fonts-noto-cjk，也可用 BEADS_CJK_FONT 指定字体文件。');
  fontFamily = `"${family}", sans-serif`;
  return fontFamily;
}

function integer(value, fallback, min, max, label) {
  const chosen = value ?? fallback;
  if (!Number.isInteger(chosen) || chosen < min || chosen > max) throw new RangeError(`${label}必须为 ${min}–${max} 的整数。`);
  return chosen;
}

function choice(value, fallback, values, label) {
  const chosen = value ?? fallback;
  if (!values.includes(chosen)) throw new RangeError(`${label}不受支持（${String(chosen)}）。`);
  return chosen;
}

function generationOptions(options) {
  const backgroundColor = options.backgroundColor ?? [255, 255, 255];
  if (!Array.isArray(backgroundColor) || backgroundColor.length !== 3 || !backgroundColor.every((v) => Number.isInteger(v) && v >= 0 && v <= 255)) {
    throw new RangeError('背景 RGB 必须包含三个 0–255 的整数。');
  }
  return {
    width: integer(options.width, 52, 1, MAX_PATTERN_SIDE, '图纸宽度'),
    maxColors: integer(options.maxColors, 24, 1, 48, '色数上限'),
    generationStyle: choice(options.generationStyle, 'cartoon', ['cartoon', 'realistic'], '生成风格'),
    backgroundRemoval: choice(options.backgroundRemoval ?? options.backgroundMode, 'keep', ['keep', 'remove-white', 'edge-fill', 'ai'], '去背景模式'),
    backgroundMode: 'keep',
    backgroundColor,
    tolerance: integer(options.tolerance, 32, 0, 120, '去背景容差'),
    edgeFillTolerance: integer(options.edgeFillTolerance, options.tolerance ?? 32, 0, 120, '边缘填充容差'),
    speckleReduction: integer(options.speckleReduction, 0, 0, 4, '杂点清理级别'),
    pixelate: choice(options.pixelate, 'legacy', ['legacy', 'pixeloe'], '像素化算法'),
    colorMatch: choice(options.colorMatch, 'ciede2000', ['weighted-rgb', 'ciede2000'], '颜色匹配算法'),
    denoiseLevel: integer(options.denoiseLevel, 0, 0, 2, '降噪级别'),
    stylize: choice(options.stylize, 'none', ['none', 'realistic', 'anime'], '预处理风格'),
    dithering: options.dithering === true,
    repairFringe: options.repairFringe,
  };
}

function validImageSize(width, height) {
  return width > 0 && height > 0 && Math.max(width, height) <= MAX_IMAGE_SIDE && width * height <= MAX_IMAGE_PIXELS;
}

async function decodeSource(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
    throw new RangeError('源图必须为 24 MiB 以内的 PNG、JPEG 或 WebP。');
  }
  let info;
  try {
    info = imageSize(bytes);
  } catch (error) {
    throw new Error('源图必须为有效的 PNG、JPEG 或 WebP。', { cause: error });
  }
  if (!IMAGE_TYPES.includes(info.type)) throw new Error('源图必须为 PNG、JPEG 或 WebP。');
  if (!validImageSize(info.width, info.height)) throw new RangeError('源图超过 8192 像素单边或 2400 万像素总量。');
  const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const image = await loadImage(input);
  const { width, height } = image;
  if (!validImageSize(width, height)) throw new RangeError('解码后源图尺寸超出限制。');
  const ctx = createCanvas(width, height).getContext('2d');
  ctx.drawImage(image, 0, 0);
  return { width, height, data: ctx.getImageData(0, 0, width, height).data };
}

function pixelCanvas({ width, height, data }) {
  const canvas = createCanvas(width, height);
  canvas.getContext('2d').putImageData(new ImageData(data, width, height), 0, 0);
  return canvas;
}

function artifact(filename, contentType, bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new Error(`制品没有有效内容（${filename}）。`);
  return { filename, contentType, bytes };
}

function png(filename, canvas) {
  return artifact(filename, 'image/png', canvas.toBuffer('image/png'));
}

function json(filename, value) {
  return artifact(filename, 'application/json', Buffer.from(JSON.stringify(value, null, 2)));
}

function emptyProjectName(options) {
  const name = options.name ?? options.projectName;
  return (typeof name === 'string' && Array.from(name.trim()).slice(0, 100).join('')) || '拼豆图纸';
}

function printOptions(project, profile) {
  return {
    exportBounds: 'canvas',
    emptyCellStyle: 'blank',
    projectName: project.name,
    transparentBackground: profile.transparentBackground ?? true,
    showColorCodes: profile.showColorCodes ?? true,
    showGuideLines: profile.showGuideLines ?? true,
    rasterFontFamily: resolveFont(),
    rasterPixelLimit: MAX_IMAGE_PIXELS,
  };
}

function validateProject(project, getColor) {
  const { width, height, cells } = project;
  integer(width, 0, 1, MAX_PATTERN_SIDE, '图纸宽度');
  integer(height, 0, 1, MAX_PATTERN_SIDE, '图纸高度');
  if (!Array.isArray(cells) || cells.length !== width * height) throw new Error('工程的格子数与宽高不匹配。');
  if (cells.some((cell) => cell !== null && (typeof cell !== 'string' || !getColor(cell)))) throw new Error('工程包含未知的 MARD 色号。');
}

async function generatePattern(bytes, options = {}) {
  const opts = generationOptions(options);
  const image = await decodeSource(bytes);
  const height = Math.max(1, Math.round(image.height / image.width * opts.width));
  integer(height, 0, 1, MAX_PATTERN_SIDE, '生成后的图纸高度');
  const modules = await loadSharedModules();
  let background;
  let processed;
  const result = await modules.pipeline.runPipelineOnImage(image, opts, undefined, {
    removeBackgroundAI,
    onBackground: (value) => { background = value; },
    onProcessed: (value) => { processed = value; },
  });
  const { width, cells } = result;
  const { createProject, withCells } = modules.project;
  const project = withCells(createProject(width, result.height, emptyProjectName(options)), cells);
  if (options.boardSettings) {
    const { boardWidth, boardHeight, showBoardIds } = options.boardSettings;
    project.boardSettings = {
      boardWidth: integer(boardWidth, project.boardSettings.boardWidth, 1, MAX_PATTERN_SIDE, '分板宽度'),
      boardHeight: integer(boardHeight, project.boardSettings.boardHeight, 1, MAX_PATTERN_SIDE, '分板高度'),
      showBoardIds: showBoardIds ?? project.boardSettings.showBoardIds,
    };
  }
  const previews = [png('original.png', pixelCanvas(image))];
  if (background) previews.push(png('background.png', pixelCanvas(background)));
  if (opts.pixelate === 'pixeloe') previews.push(png('sampling-preview.png', pixelCanvas(processed)));
  previews.push(png('pixel-art.png', projectPixels(project, modules.palette.getColor)));
  previews.push(annotatedPreview(project, {}, modules.exporters));
  return { project, previews };
}

function annotatedPreview(project, profile, exporters) {
  const options = printOptions(project, profile);
  const raster = exporters.renderPrintRaster(project, options, createCanvas);
  return png('pattern-preview.png', raster.canvas);
}

function projectPixels(project, getColor) {
  const { width, height, cells } = project;
  const data = new Uint8ClampedArray(width * height * 4);
  cells.forEach((id, index) => {
    const color = getColor(id);
    if (color) data.set([...color.rgb, 255], index * 4);
  });
  return pixelCanvas({ width, height, data });
}

function editComparison(before, after, changes, getColor) {
  const valid = changes.filter(({ x, y }) => Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < after.width && y < after.height);
  if (valid.length === 0) throw new Error('修改对照缺少有效的格子坐标。');
  const bounds = valid.reduce((box, { x, y }) => ({
    left: Math.min(box.left, x), top: Math.min(box.top, y), right: Math.max(box.right, x), bottom: Math.max(box.bottom, y),
  }), { left: after.width, top: after.height, right: 0, bottom: 0 });
  const left = Math.max(0, bounds.left - 2);
  const top = Math.max(0, bounds.top - 2);
  const columns = Math.min(after.width, bounds.right + 3) - left;
  const rows = Math.min(after.height, bounds.bottom + 3) - top;
  const cell = Math.min(26, Math.floor(850 / Math.max(columns, rows)));
  const inset = 30;
  const gridTop = 48;
  const panelWidth = Math.max(150, inset + columns * cell + 12);
  const canvas = createCanvas(panelWidth * 2 + 12, gridTop + rows * cell + 12);
  const ctx = canvas.getContext('2d');
  const highlights = new Set(valid.map(({ x, y }) => y * after.width + x));
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  [before, after].forEach((project, panel) => {
    const startX = inset + panel * (panelWidth + 12);
    ctx.font = `bold 17px ${resolveFont()}`;
    ctx.fillStyle = '#111827';
    ctx.textAlign = 'left';
    ctx.fillText(panel === 0 ? '修改前' : '修改后', startX, 23);
    ctx.font = `10px ${resolveFont()}`;
    ctx.textAlign = 'center';
    const labelEvery = Math.ceil(22 / cell);
    for (let x = 0; x < columns; x += labelEvery) ctx.fillText(String(left + x + 1), startX + (x + 0.5) * cell, gridTop - 5);
    for (let y = 0; y < rows; y += 1) {
      const dy = gridTop + y * cell;
      if (y % labelEvery === 0) {
        ctx.fillStyle = '#111827';
        ctx.fillText(String(top + y + 1), startX - 13, dy + cell / 2 + 3);
      }
      for (let x = 0; x < columns; x += 1) {
        const index = (top + y) * project.width + left + x;
        const color = getColor(project.cells[index]);
        const dx = startX + x * cell;
        ctx.fillStyle = color?.hex ?? '#eef2f6';
        ctx.fillRect(dx, dy, cell, cell);
        ctx.strokeStyle = highlights.has(index) ? '#f97316' : '#cbd5e1';
        ctx.lineWidth = highlights.has(index) ? Math.min(2, cell / 3) : 0.5;
        ctx.strokeRect(dx, dy, cell, cell);
      }
    }
  });
  return canvas;
}

function boardTiles(project, exporters) {
  if (exporters.boardPageCount(project) > MAX_PDF_PAGES) throw new RangeError(`A4 分板 PDF 最多 ${MAX_PDF_PAGES} 页。`);
  return exporters.planBoardPages(project);
}

function boardPreviews(project, profile, exporters) {
  const tiles = boardTiles(project, exporters);
  const options = printOptions(project, profile);
  const pagesPerSheet = 6;
  const gap = 12;
  const scale = 0.3;
  const pageWidth = Math.ceil(exporters.A4_RASTER_WIDTH * scale);
  const pageHeight = Math.ceil(exporters.A4_RASTER_HEIGHT * scale);
  const sheets = [];
  for (let first = 0; first < tiles.length; first += pagesPerSheet) {
    const group = tiles.slice(first, first + pagesPerSheet);
    const columns = Math.min(2, group.length);
    const rows = Math.ceil(group.length / columns);
    const canvas = createCanvas(columns * (pageWidth + gap) + gap, rows * (pageHeight + gap) + gap);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#d7dee8';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    group.forEach((tile, index) => {
      const x = gap + index % columns * (pageWidth + gap);
      const y = gap + Math.floor(index / columns) * (pageHeight + gap);
      ctx.fillStyle = '#374151';
      ctx.font = `10px ${options.rasterFontFamily}`;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(`第 ${tile.index + 1} / ${tiles.length} 页`, x + pageWidth, y - 2);
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(scale, scale);
      exporters.renderBoardPage(ctx, project, options, tile, tiles.length);
      ctx.restore();
    });
    const suffix = String(sheets.length + 1).padStart(2, '0');
    sheets.push(png(`board-preview-${suffix}.png`, canvas));
  }
  return sheets;
}

async function previewPattern(project, exportProfile = {}, context = {}) {
  const { exporters, palette: { getColor } } = await loadSharedModules();
  validateProject(project, getColor);
  const previews = [annotatedPreview(project, exportProfile, exporters), png('pixel-art.png', projectPixels(project, getColor))];
  if (exportProfile.formats?.includes('board-pdf')) previews.push(...boardPreviews(project, exportProfile, exporters));
  const { baseProject, changes } = context;
  if (baseProject && changes?.length) {
    validateProject(baseProject, getColor);
    if (baseProject.width !== project.width || baseProject.height !== project.height) throw new Error('局部对照需要相同尺寸的工程。');
    previews.push(png('edit-comparison.png', editComparison(baseProject, project, changes, getColor)));
  }
  return previews;
}

function encodeJpeg(canvas) {
  return canvas.toBuffer('image/jpeg', 96);
}

function checkSvg(text) {
  const layout = /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="(\d+)" height="(\d+)" viewBox="0 0 \1 \2"/.exec(text);
  if (!layout || !text.endsWith('</svg>') || !text.includes('>1</text>')) throw new Error('SVG 成品缺少有效图纸尺寸或坐标标记。');
  return { width: Number(layout[1]), height: Number(layout[2]) };
}

async function renderExports(project, exportProfile = {}, report = {}) {
  const formats = exportProfile.formats ?? DEFAULT_FORMATS;
  if (!Array.isArray(formats) || formats.length === 0) throw new Error('成品格式必须为非空数组。');
  const requested = new Set(formats.map((format) => choice(format, undefined, FORMATS, '成品格式')));
  const { exporters, palette: { getColor } } = await loadSharedModules();
  validateProject(project, getColor);
  const files = [];
  const checks = {};
  const needsDrawing = [...requested].some((format) => format !== 'report' && format !== 'json');
  const options = needsDrawing ? printOptions(project, exportProfile) : undefined;
  if (requested.has('png')) {
    const raster = exporters.renderPrintRaster(project, options, createCanvas);
    const file = png('pattern.png', raster.canvas);
    checks[file.filename] = await checkPatternPng(file.bytes, raster, project, options.transparentBackground);
    files.push(file);
  }
  if (requested.has('svg')) {
    const ctx = createCanvas(1, 1).getContext('2d');
    const measureText = (text, { size, bold, italic }) => {
      ctx.font = `${italic ? 'italic ' : ''}${bold ? '700 ' : ''}${size}px ${options.rasterFontFamily}`;
      return ctx.measureText(text).width;
    };
    const text = exporters.renderPrintSVG(project, { ...options, measureText });
    checks['pattern.svg'] = checkSvg(text);
    files.push(artifact('pattern.svg', 'image/svg+xml', Buffer.from(text)));
  }
  if (requested.has('pdf')) {
    const { canvas } = exporters.renderPrintRaster(project, { ...options, transparentBackground: false }, createCanvas);
    const { width, height } = canvas;
    const document = exporters.createSingleImagePdf(encodeJpeg(canvas), width, height);
    const bytes = Buffer.from(await document.arrayBuffer());
    checks['pattern.pdf'] = checkPdf(bytes, 1, width, height);
    files.push(artifact('pattern.pdf', 'application/pdf', bytes));
  }
  if (requested.has('board-pdf')) {
    const tiles = boardTiles(project, exporters);
    const coverage = checkBoardCoverage(project, tiles);
    const document = exporters.renderBoardPdf(project, options, createCanvas, encodeJpeg, tiles);
    const bytes = Buffer.from(await document.arrayBuffer());
    const structure = checkPdf(bytes, tiles.length, exporters.A4_RASTER_WIDTH, exporters.A4_RASTER_HEIGHT, true);
    checks['pattern-boards.pdf'] = { ...structure, ...coverage };
    files.push(artifact('pattern-boards.pdf', 'application/pdf', bytes));
  }
  if (requested.has('json')) files.push(json('project.json', project));
  if (requested.has('report')) files.push(json('quality-report.json', { ...report, artifactChecks: checks }));
  return files;
}

module.exports = { generatePattern, previewPattern, renderExports };
