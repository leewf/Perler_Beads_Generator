const { createHash } = require('node:crypto');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const { imageSize } = require('image-size');

async function checkPatternPng(bytes, raster, project, transparent) {
  const { grid, scale, canvas } = raster;
  if (bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('PNG 成品签名无效。');
  const image = await loadImage(bytes);
  const { width, height } = image;
  if (width !== canvas.width || height !== canvas.height) throw new Error('PNG 成品尺寸与图纸布局不一致。');
  const decoded = createCanvas(width, height).getContext('2d');
  decoded.drawImage(image, 0, 0);
  const expectedBackground = transparent ? 0 : 255;
  if (decoded.getImageData(0, 0, 1, 1).data[3] !== expectedBackground) throw new Error('PNG 成品背景透明度与配置不一致。');
  const left = Math.floor(grid.x * scale);
  const span = Math.ceil((grid.x + grid.width) * scale) - left;
  let emptyCells = 0;
  let filledCells = 0;
  for (let y = 0; y < grid.rows; y += 1) {
    const sampleY = Math.floor((grid.y + (y + 0.25) * grid.cellSize) * scale);
    const row = decoded.getImageData(left, sampleY, span, 1).data;
    for (let x = 0; x < grid.columns; x += 1) {
      const sampleX = Math.floor((grid.x + (x + 0.25) * grid.cellSize) * scale) - left;
      const occupied = Boolean(project.cells[y * project.width + x]);
      if (row[sampleX * 4 + 3] !== (occupied ? 255 : expectedBackground)) {
        throw new Error(`PNG 成品第 ${x + 1} 列第 ${y + 1} 行的透明度与工程格子不一致。`);
      }
      if (occupied) filledCells += 1;
      else emptyCells += 1;
    }
  }
  return { width, height, transparent, emptyCells, filledCells };
}

// 校验共享渲染器生成的 PDF 结构、交叉引用和逐页 JPEG，不依赖外部 PDF 查看器。
function checkPdf(bytes, pages, rasterWidth, rasterHeight, a4 = false) {
  const text = bytes.toString('latin1');
  const tail = /startxref\n(\d+)\n%%EOF$/.exec(text);
  const xrefStart = Number(tail?.[1]);
  const xref = text.slice(xrefStart).split('\n');
  const objectCount = 3 + pages * 3;
  const invalid = (message) => { throw new Error(`PDF 成品复检失败（${message}）。`); };
  if (!text.startsWith('%PDF-1.4\n') || !tail || xref[0] !== 'xref' || xref[1] !== `0 ${objectCount}`) invalid('文件结构');
  const offsets = [null];
  for (let id = 1; id < objectCount; id += 1) {
    const entry = /^(\d{10}) 00000 n $/.exec(xref[id + 2] ?? '');
    const offset = Number(entry?.[1]);
    if (!entry || !text.startsWith(`${id} 0 obj\n`, offset) || offset <= offsets[id - 1] || offset >= xrefStart) invalid(`对象 ${id}`);
    offsets.push(offset);
  }
  offsets.push(xrefStart);
  const object = (id) => text.slice(offsets[id], offsets[id + 1]);
  const expectedKids = Array.from({ length: pages }, (_, index) => `${3 + 3 * index} 0 R`).join(' ');
  if (!object(1).includes('/Type /Catalog /Pages 2 0 R') || !object(2).includes(`/Kids [${expectedKids}] /Count ${pages}`)) invalid('页树');
  const mediaBoxes = [];
  const pageByImageHash = new Map();
  for (let index = 0; index < pages; index += 1) {
    const pageId = 3 + 3 * index;
    const page = object(pageId);
    const box = /\/Type \/Page \/Parent 2 0 R \/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/.exec(page);
    if (!box || !page.includes(`/Im0 ${pageId + 1} 0 R >> >> /Contents ${pageId + 2} 0 R`)) invalid(`第 ${index + 1} 页资源`);
    const [, pageWidth, pageHeight] = box;
    if (a4 ? pageWidth !== '595.28' || pageHeight !== '841.89' : Number(pageWidth) <= 0 || Number(pageHeight) <= 0) invalid(`第 ${index + 1} 页尺寸`);
    if (!object(pageId + 2).includes(`${pageWidth} 0 0 ${pageHeight} 0 0 cm\n/Im0 Do\nQ`)) invalid(`第 ${index + 1} 页内容流`);
    const imageId = pageId + 1;
    const descriptor = /\/Filter \/DCTDecode \/Length (\d+) >>\nstream\n/.exec(object(imageId));
    if (!descriptor) invalid(`第 ${index + 1} 页图像流`);
    const begin = offsets[imageId] + descriptor.index + descriptor[0].length;
    const end = begin + Number(descriptor[1]);
    const jpeg = bytes.subarray(begin, end);
    if (end > offsets[imageId + 1] || !text.startsWith('\nendstream\nendobj\n', end) || jpeg.subarray(-2).toString('hex') !== 'ffd9') invalid(`第 ${index + 1} 页 JPEG 长度`);
    const info = imageSize(jpeg);
    if (info.type !== 'jpg' || info.width !== rasterWidth || info.height !== rasterHeight) invalid(`第 ${index + 1} 页 JPEG 尺寸`);
    if (a4) {
      // 每块板的页眉含不同的分板坐标。相同 JPEG 表示有页面被错误复用。
      const hash = createHash('sha256').update(jpeg).digest('hex');
      const previous = pageByImageHash.get(hash);
      if (previous !== undefined) invalid(`第 ${index + 1} 页与第 ${previous} 页的 JPEG 重复`);
      pageByImageHash.set(hash, index + 1);
    }
    mediaBoxes.push([Number(pageWidth), Number(pageHeight)]);
  }
  return { pages, mediaBoxes, rasterWidth, rasterHeight };
}

function checkBoardCoverage(project, tiles) {
  const { width, height } = project;
  const covered = new Uint8Array(width * height);
  let coveredCells = 0;
  const ranges = tiles.map((tile, index) => {
    const { x, y, width: tileWidth, height: tileHeight, overlapRight, overlapBottom } = tile;
    const right = x + tileWidth;
    const bottom = y + tileHeight;
    if (![x, y, tileWidth, tileHeight].every(Number.isInteger) || x < 0 || y < 0 || tileWidth < 1 || tileHeight < 1
      || right > width || bottom > height || tile.index !== index
      || overlapRight !== Math.min(2, width - right) || overlapBottom !== Math.min(2, height - bottom)) {
      throw new Error(`A4 第 ${index + 1} 页格子或重叠区超出图纸。`);
    }
    for (let row = y; row < bottom; row += 1) {
      for (let column = x; column < right; column += 1) {
        const cell = row * width + column;
        if (covered[cell]) throw new Error(`A4 分板主区重复覆盖第 ${column + 1} 列第 ${row + 1} 行。`);
        covered[cell] = 1;
        coveredCells += 1;
      }
    }
    return {
      page: index + 1, row: tile.row + 1, column: tile.column + 1,
      firstColumn: x + 1, lastColumn: right, firstRow: y + 1, lastRow: bottom, overlapRight, overlapBottom,
    };
  });
  if (coveredCells !== covered.length) throw new Error('A4 分板主区没有覆盖图纸的所有格子。');
  return { coveredCells, tiles: ranges };
}

module.exports = { checkPatternPng, checkPdf, checkBoardCoverage };
