import { getColor, mappedCode } from './palette';
import type { BeadLayer, BeadProject, UsageRow } from './types';

export type PrintExportOptions = {
  format?: 'png' | 'pdf';
  transparentBackground?: boolean;
  emptyCellStyle?: 'blank' | 'checker';
  exportBounds?: 'pattern' | 'canvas';
  showColorCodes: boolean;
  showGuideLines: boolean;
  projectName?: string;
  authorName?: string;
  layerName?: string;
  layerLabelPrefix?: string;
  rasterFontFamily?: string;
  rasterPixelLimit?: number;
  measureText?: (text: string, style: { size: number; bold?: boolean; italic?: boolean }) => number;
};

const PRINT_EXPORT_PPI = 330;
const CSS_PIXEL_PPI = 96;
const MAX_EXPORT_CANVAS_SIDE = 12000;
const PRINT_EXPORT_SCALE = PRINT_EXPORT_PPI / CSS_PIXEL_PPI;

export function downloadProjectJson(project: BeadProject): void {
  downloadBlob(`${safeName(project.name || '\u62fc\u8c46\u7f16\u8f91\u8bb0\u5f55')}-\u7f16\u8f91\u8bb0\u5f55_perler.json`, JSON.stringify(project, null, 2), 'application/json');
}

export function downloadUsageCsv(project: BeadProject, usage: UsageRow[]): void {
  const totalBeads = usage.reduce((sum, row) => sum + row.count, 0);
  const summaryRows = [
    ['\u9879\u76ee\u540d\u79f0', project.name],
    ['\u8272\u53f7\u54c1\u724c', project.activeBrand],
    ['\u753b\u5e03\u5c3a\u5bf8', `${project.width} x ${project.height}`],
    ['\u603b\u9897\u6570', totalBeads],
    ['\u989c\u8272\u6570', usage.length],
    ['\u6bcf\u5305\u6570\u91cf', `${project.settings.beadsPerPack} \u9897/\u5305`],
    [],
  ];
  const header = ['\u8272\u53f7\u54c1\u724c', '\u8272\u53f7', '\u989c\u8272\u540d\u79f0', 'HEX', '\u6570\u91cf', '\u9884\u8ba1\u5305\u6570'];
  const rows = usage.map((row) =>
    [
      project.activeBrand,
      mappedCode(row.color, project.activeBrand),
      row.color.name,
      row.color.hex,
      row.count,
      row.packs,
    ]
      .map(csvCell)
      .join(',')
  );
  const content = [
    ...summaryRows.map((row) => row.map(csvCell).join(',')),
    header.map(csvCell).join(','),
    ...rows,
  ].join('\n');
  downloadBlob(`${safeName(project.name || '\u62fc\u8c46\u56fe\u7eb8')}-\u7528\u91cf\u6e05\u5355.csv`, `\ufeff${content}`, 'text/csv;charset=utf-8');
}

export function downloadUsageWorkbook(project: BeadProject): void {
  const usageLayers = (project.layers ?? []).filter((layer) => layer.includeInUsage);
  const sheets = [
    {
      name: '\u603b\u6570',
      rows: usageSheetRows(project, '\u603b\u6570', summarizeLayerUsage(project, usageLayers)),
    },
    ...usageLayers.map((layer, index) => ({
      name: usageLayerSheetName(layer, index),
      rows: usageSheetRows(project, usageLayerSheetName(layer, index), summarizeLayerUsage(project, [layer])),
    })),
  ];
  const workbook = createXlsxWorkbook(sheets);
  downloadBlob(`${safeName(project.name || '\u62fc\u8c46\u56fe\u7eb8')}-\u7528\u91cf\u6e05\u5355.xlsx`, workbook, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
}

const PRINT_FONT = "Arial, 'Microsoft YaHei', sans-serif";
const WHITE = '#ffffff';
const CHECKER_GRAY = '#eef2f6';
const INK = '#111827';
const DEFAULT_PRINT_OPTIONS = { showColorCodes: true, showGuideLines: true };
export const A4_RASTER_WIDTH = 2480;
export const A4_RASTER_HEIGHT = 3508;

type PrintCanvas = Pick<HTMLCanvasElement, 'width' | 'height' | 'getContext'>;
type CanvasFactory<T extends PrintCanvas> = (width: number, height: number) => T;

function createBrowserCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

export function downloadPrintPng(project: BeadProject, options: PrintExportOptions = DEFAULT_PRINT_OPTIONS): void {
  printLayerProjects(project, options).forEach((item) => {
    const layerOptions = { ...options, layerName: item.layerName };
    const canvas = renderPrintCanvas(item.project, layerOptions);
    canvas.toBlob((blob) => {
      if (!blob) return;
      downloadBlob(`${printFileName(layerOptions)}.png`, blob, 'image/png');
    });
  });
}

export function downloadPrintPdf(project: BeadProject, options: PrintExportOptions = DEFAULT_PRINT_OPTIONS): void {
  printLayerProjects(project, options).forEach((item) => {
    const layerOptions = { ...options, layerName: item.layerName, transparentBackground: false };
    const canvas = renderPrintCanvas(item.project, layerOptions);
    const jpegBytes = canvasJpegBytes(canvas);
    const pdf = createSingleImagePdf(jpegBytes, canvas.width, canvas.height);
    downloadBlob(`${printFileName(layerOptions)}.pdf`, pdf, 'application/pdf');
  });
}

export function downloadPrintSvg(project: BeadProject, options: PrintExportOptions = DEFAULT_PRINT_OPTIONS): void {
  printLayerProjects(project, options).forEach((item) => {
    const layerOptions = { ...options, layerName: item.layerName };
    const svg = renderPrintSVG(item.project, layerOptions);
    downloadBlob(`${printFileName(layerOptions)}.svg`, svg, 'image/svg+xml;charset=utf-8');
  });
}

export function downloadBoardPdf(project: BeadProject, options: PrintExportOptions = DEFAULT_PRINT_OPTIONS): void {
  const pageOptions = { ...options, projectName: options.projectName?.trim() || project.name };
  if (boardPageCount(project) <= 0) return;
  const pdf = renderBoardPdf(project, pageOptions, createBrowserCanvas, canvasJpegBytes);
  downloadBlob(`${printFileName(pageOptions)}-A4.pdf`, pdf, 'application/pdf');
}

function boardDimensions(project: BeadProject) {
  const boardWidth = resolveBoardSize(project.boardSettings?.boardWidth);
  const boardHeight = resolveBoardSize(project.boardSettings?.boardHeight);
  return { boardWidth, boardHeight, columns: Math.ceil(project.width / boardWidth), rows: Math.ceil(project.height / boardHeight) };
}

export function boardPageCount(project: BeadProject): number {
  const { columns, rows } = boardDimensions(project);
  return columns * rows;
}

export function renderBoardPdf<T extends PrintCanvas>(
  project: BeadProject,
  options: PrintExportOptions,
  createCanvas: CanvasFactory<T>,
  encodeJpeg: (canvas: T) => Uint8Array,
  tiles = planBoardPages(project),
): Blob {
  const canvas = createCanvas(A4_RASTER_WIDTH, A4_RASTER_HEIGHT);
  // 复用一张画布，仅保留已编码的 JPEG，避免分板多时同时占用多张大画布。
  const pages = tiles.map((tile) => {
    renderBoardPage(canvasContext(canvas), project, options, tile, tiles.length);
    return { jpegBytes: encodeJpeg(canvas), width: canvas.width, height: canvas.height };
  });
  return createMultiPagePdf(pages);
}

export function planBoardPages(project: BeadProject): BoardTile[] {
  const { boardWidth, boardHeight, columns, rows } = boardDimensions(project);
  return Array.from({ length: columns * rows }, (_, index) => {
    const row = Math.floor(index / columns);
    const column = index % columns;
    const x = column * boardWidth;
    const y = row * boardHeight;
    const width = Math.min(boardWidth, project.width - x);
    const height = Math.min(boardHeight, project.height - y);
    return {
      index, row, column, x, y, width, height,
      overlapRight: Math.min(2, project.width - x - width),
      overlapBottom: Math.min(2, project.height - y - height),
    };
  });
}

export function renderBoardPage(
  context: CanvasRenderingContext2D,
  project: BeadProject,
  options: PrintExportOptions,
  tile: BoardTile,
  total: number,
): void {
  drawBoardPage(canvasSurface(context, options.rasterFontFamily), project, options, tile, total);
}

type Rect = { x: number; y: number; width: number; height: number };
type Stroke = { color: string; width: number; dash?: number[] };
type Segment = [x1: number, y1: number, x2: number, y2: number];
type TextStyle = {
  size: number;
  fill: string;
  align?: 'left' | 'center' | 'right';
  bold?: boolean;
  italic?: boolean;
  maxWidth?: number;
};
type PrintSurface = {
  rect(rect: Rect, fill: string, stroke?: Stroke, radius?: number): void;
  text(text: string, x: number, y: number, style: TextStyle): void;
  lines(segments: Segment[], stroke: Stroke): void;
  checker(rect: Rect): void;
};
type PrintGrid = Rect & { columns: number; rows: number; cellSize: number; labelBand: number };
type BoardTile = Rect & { index: number; row: number; column: number; overlapRight: number; overlapBottom: number };
type PrintUsage = ReturnType<typeof summarizeProjectUsage>;

function printLayout(project: BeadProject, options: PrintExportOptions) {
  const pattern = options.exportBounds === 'canvas' ? project : cropProjectToPattern(project);
  const usage = summarizeProjectUsage(pattern);
  const longestSide = Math.max(pattern.width, pattern.height);
  const cellSize = longestSide > 100 ? 18 : longestSide > 72 ? 20 : 24;
  const margin = 34;
  const headerHeight = 54;
  const labelBand = 24;
  const grid = makeGrid(margin + labelBand, margin + headerHeight + labelBand, pattern.width, pattern.height, cellSize, labelBand);
  const chipWidth = 92;
  const chipHeight = 30;
  const chipGap = 8;
  const contentWidth = labelBand + grid.width + labelBand;
  const chipsPerRow = Math.max(1, Math.floor(contentWidth / (chipWidth + chipGap)));
  const legendRows = Math.max(1, Math.ceil(usage.length / chipsPerRow));
  const legendHeight = legendRows * (chipHeight + chipGap) + 6;
  const legendTop = grid.y + grid.height + labelBand + 24;
  const width = margin * 2 + contentWidth;
  const height = legendTop + legendHeight + margin;
  return { pattern, usage, grid, margin, headerHeight, chipWidth, chipHeight, chipGap, chipsPerRow, legendTop, width, height };
}

function makeGrid(x: number, y: number, columns: number, rows: number, cellSize: number, labelBand: number): PrintGrid {
  return { x, y, width: columns * cellSize, height: rows * cellSize, columns, rows, cellSize, labelBand };
}

export function renderPrintCanvas(project: BeadProject, options: PrintExportOptions): HTMLCanvasElement {
  return renderPrintRaster(project, options, createBrowserCanvas).canvas;
}

export function renderPrintRaster<T extends PrintCanvas>(
  project: BeadProject,
  options: PrintExportOptions,
  createCanvas: CanvasFactory<T>,
) {
  const layout = printLayout(project, options);
  const printScale = resolvePrintScale(layout.width, layout.height);
  const scale = options.rasterPixelLimit === undefined ? printScale : Math.min(
    printScale,
    MAX_EXPORT_CANVAS_SIDE / Math.max(layout.width, layout.height),
    Math.sqrt(options.rasterPixelLimit / ((layout.width + 1) * (layout.height + 1))),
  );
  const canvas = createCanvas(Math.ceil(layout.width * scale), Math.ceil(layout.height * scale));
  const context = canvasContext(canvas);
  context.scale(scale, scale);
  drawPrintLayout(canvasSurface(context, options.rasterFontFamily), layout, options);
  return { canvas, grid: layout.grid, scale };
}

export function renderPrintSVG(project: BeadProject, options: PrintExportOptions): string {
  const layout = printLayout(project, options);
  if (layout.pattern.width > 150 || layout.pattern.height > 150) {
    console.warn(`SVG 图纸尺寸为 ${layout.pattern.width}×${layout.pattern.height} 格，导出文件可能较大。`);
  }
  const surface = svgSurface(layout.width, layout.height, options.measureText);
  drawPrintLayout(surface, layout, options);
  return surface.finish();
}

function canvasContext(canvas: PrintCanvas): CanvasRenderingContext2D {
  const context = canvas.getContext('2d');
  if (!context) throw new Error('无法创建导出画布的 2D 上下文。');
  return context;
}

function canvasSurface(context: CanvasRenderingContext2D, fontFamily = PRINT_FONT): PrintSurface {
  return {
    rect({ x, y, width, height }, fill, stroke, radius) {
      context.fillStyle = fill;
      if (radius) {
        roundRect(context, x, y, width, height, radius);
        if (fill !== 'none') context.fill();
      } else if (fill !== 'none') {
        context.fillRect(x, y, width, height);
      }
      if (!stroke) return;
      context.strokeStyle = stroke.color;
      context.lineWidth = stroke.width;
      if (radius) context.stroke();
      else context.strokeRect(x, y, width, height);
    },
    text(text, x, y, { size, fill, align = 'left', bold, italic, maxWidth }) {
      context.fillStyle = fill;
      context.font = `${italic ? 'italic ' : ''}${bold ? '700 ' : ''}${size}px ${fontFamily}`;
      context.textAlign = align;
      context.textBaseline = 'middle';
      if (maxWidth === undefined) context.fillText(text, x, y);
      else context.fillText(text, x, y, maxWidth);
    },
    lines(segments, stroke) {
      if (segments.length === 0) return;
      context.strokeStyle = stroke.color;
      context.lineWidth = stroke.width;
      context.setLineDash(stroke.dash ?? []);
      context.beginPath();
      segments.forEach(([x1, y1, x2, y2]) => {
        context.moveTo(x1, y1);
        context.lineTo(x2, y2);
      });
      context.stroke();
      context.setLineDash([]);
    },
    checker({ x, y, width, height }) {
      const halfWidth = width / 2;
      const halfHeight = height / 2;
      context.fillStyle = WHITE;
      context.fillRect(x, y, width, height);
      context.fillStyle = CHECKER_GRAY;
      context.fillRect(x + halfWidth, y, halfWidth, halfHeight);
      context.fillRect(x, y + halfHeight, halfWidth, halfHeight);
    },
  };
}

function svgSurface(width: number, height: number, measureText?: PrintExportOptions['measureText']): PrintSurface & { finish(): string } {
  const nodes = [`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${PRINT_FONT}">`];
  // 棋盘格按格复用同一个矢量图案。空白模式不生成空格节点。
  const checkerCells: string[] = [];
  let checkerOrigin: Rect | undefined;
  let checkerNodeIndex = -1;
  const paint = (attribute: 'fill' | 'stroke', color: string) => {
    const rgba = /^rgba\((.+),\s*([\d.]+)\)$/.exec(color);
    if (!rgba) return `${attribute}="${escapeXml(color)}"`;
    return `${attribute}="rgb(${rgba[1]})" ${attribute}-opacity="${rgba[2]}"`;
  };
  const style = (stroke: Stroke) => `${paint('stroke', stroke.color)} stroke-width="${stroke.width}"`;
  const rectPath = ({ x, y, width: w, height: h }: Rect) => `M${x} ${y}h${w}v${h}h${-w}Z`;
  return {
    rect({ x, y, width: w, height: h }, fill, stroke, radius) {
      const outline = stroke ? ` ${style(stroke)}` : '';
      const corners = radius ? ` rx="${radius}"` : '';
      nodes.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" ${paint('fill', fill)}${outline}${corners}/>`);
    },
    text(text, x, y, { size, fill, align = 'left', bold, italic, maxWidth }) {
      const width = maxWidth === undefined ? 0 : measureText?.(text, { size, bold, italic }) ?? 0;
      const fit = maxWidth !== undefined && width > maxWidth ? ` textLength="${maxWidth}" lengthAdjust="spacingAndGlyphs"` : '';
      const anchor = { left: 'start', center: 'middle', right: 'end' }[align];
      const weight = bold ? ' font-weight="700"' : '';
      const slant = italic ? ' font-style="italic"' : '';
      const validText = text.replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, '');
      nodes.push(`<text x="${x}" y="${y}" text-anchor="${anchor}" dominant-baseline="central" font-size="${size}" ${paint('fill', fill)}${weight}${slant}${fit}>${escapeXml(validText)}</text>`);
    },
    lines(segments, stroke) {
      if (segments.length === 0) return;
      const path = segments.map(([x1, y1, x2, y2]) => `M${x1} ${y1}L${x2} ${y2}`).join('');
      const dash = stroke.dash ? ` stroke-dasharray="${stroke.dash.join(' ')}"` : '';
      nodes.push(`<path d="${path}" fill="none" ${style(stroke)}${dash}/>`);
    },
    checker(cell) {
      if (!checkerOrigin) {
        checkerOrigin = cell;
        checkerNodeIndex = nodes.length;
        nodes.push('');
      }
      checkerCells.push(rectPath(cell));
    },
    finish() {
      if (checkerOrigin) {
        const { x, y, width: w, height: h } = checkerOrigin;
        nodes[checkerNodeIndex] = [
          `<defs><pattern id="empty-cell" x="${x}" y="${y}" width="${w}" height="${h}" patternUnits="userSpaceOnUse" viewBox="0 0 2 2">`,
          `<path d="M0 0H2V2H0Z" fill="${WHITE}"/><path d="M1 0H2V1H1ZM0 1H1V2H0Z" fill="${CHECKER_GRAY}"/>`,
          `</pattern></defs><path d="${checkerCells.join('')}" fill="url(#empty-cell)"/>`,
        ].join('');
      }
      return `${nodes.join('')}</svg>`;
    },
  };
}

function resolvePrintScale(width: number, height: number): number {
  const sideLimit = Math.min(MAX_EXPORT_CANVAS_SIDE / width, MAX_EXPORT_CANVAS_SIDE / height);
  return Math.max(2, Math.min(PRINT_EXPORT_SCALE, sideLimit));
}

function drawPrintLayout(surface: PrintSurface, layout: ReturnType<typeof printLayout>, options: PrintExportOptions): void {
  const { pattern, usage, grid, margin, headerHeight, width, height } = layout;
  if (options.transparentBackground) {
    surface.rect({ x: 0, y: margin, width, height: headerHeight }, 'rgba(255,255,255,0.85)');
  } else {
    surface.rect({ x: 0, y: 0, width, height }, WHITE);
  }
  const beads = usage.reduce((sum, row) => sum + row.count, 0);
  const title = `${printDisplayName(options)} [${pattern.width}x${pattern.height}/${pattern.activeBrand}/${usage.length}色/共${beads}颗]`;
  surface.text(title, margin, margin + 16, { size: 26, fill: INK, bold: true, maxWidth: width - 2 * margin });
  surface.text('Perler Beads Generator', margin, margin + 40, { size: 12, fill: '#6b7280' });
  const author = options.authorName?.trim();
  if (author) {
    surface.text(`Design by ${author}`, width - margin, margin + 28, { size: 18, fill: '#4b5563', align: 'right', bold: true, italic: true });
  }

  drawCoordinateBands(surface, grid);
  drawCells(surface, pattern, grid, options);
  drawGridLines(surface, grid);
  if (options.showGuideLines) drawPrintGuideLines(surface, pattern, grid);
  drawOuterGridFrame(surface, grid);
  drawUsageLegend(surface, layout, options.transparentBackground === true);
}

function drawCoordinateBands(surface: PrintSurface, grid: PrintGrid): void {
  const { x, y, width, height, columns, rows, labelBand, cellSize } = grid;
  const size = Math.max(9, Math.min(labelBand / 2, cellSize * 0.44));
  const style: TextStyle = { size, fill: '#374151', bold: true, align: 'center' };
  for (let column = 0; column < columns; column += 1) {
    const left = x + column * cellSize;
    drawCoordinate(surface, { x: left, y: y - labelBand, width: cellSize, height: labelBand }, column + 1, style);
    drawCoordinate(surface, { x: left, y: y + height, width: cellSize, height: labelBand }, column + 1, style);
  }
  for (let row = 0; row < rows; row += 1) {
    const top = y + row * cellSize;
    drawCoordinate(surface, { x: x - labelBand, y: top, width: labelBand, height: cellSize }, row + 1, style);
    drawCoordinate(surface, { x: x + width, y: top, width: labelBand, height: cellSize }, row + 1, style);
  }
}

function drawCoordinate(surface: PrintSurface, rect: Rect, label: number, style: TextStyle): void {
  surface.rect(rect, '#eef2f6', { color: '#d1d8e0', width: 0.7 });
  surface.text(String(label), rect.x + rect.width / 2, rect.y + rect.height / 2, style);
}

function drawCells(
  surface: PrintSurface,
  project: BeadProject,
  grid: PrintGrid,
  options: PrintExportOptions,
  sourceX = 0,
  sourceY = 0,
): void {
  for (let row = 0; row < grid.rows; row += 1) {
    for (let column = 0; column < grid.columns; column += 1) {
      const color = getColor(project.cells[(sourceY + row) * project.width + sourceX + column]);
      const { cellSize } = grid;
      const cell = { x: grid.x + column * cellSize, y: grid.y + row * cellSize, width: cellSize, height: cellSize };
      paintCell(surface, cell, color, options);
    }
  }
}

function paintCell(surface: PrintSurface, rect: Rect, color: ReturnType<typeof getColor>, options: PrintExportOptions): void {
  if (color || !options.transparentBackground) surface.rect(rect, color?.hex ?? WHITE);
  else if (options.emptyCellStyle === 'checker') surface.checker(rect);
  if (!color || !options.showColorCodes) return;
  const size = Math.min(48, Math.max(8, Math.floor(rect.width * 0.38)));
  const fill = luminance(color.rgb) < 130 ? WHITE : INK;
  surface.text(color.primaryCode, rect.x + rect.width / 2, rect.y + rect.height / 2 + 0.4, { size, fill, align: 'center', bold: true });
}

function gridSegments(grid: PrintGrid, axis: 'column' | 'row', edges: number[]): Segment[] {
  const { x, y, width, height, cellSize } = grid;
  return edges.map((edge) => {
    const offset = edge * cellSize;
    return axis === 'column' ? [x + offset, y, x + offset, y + height] : [x, y + offset, x + width, y + offset];
  });
}

function drawGridLines(surface: PrintSurface, grid: PrintGrid, width = 0.55): void {
  const columns = Array.from({ length: Math.max(0, grid.columns - 1) }, (_, index) => index + 1);
  const rows = Array.from({ length: Math.max(0, grid.rows - 1) }, (_, index) => index + 1);
  const segments = [...gridSegments(grid, 'column', columns), ...gridSegments(grid, 'row', rows)];
  surface.lines(segments, { color: 'rgba(107, 114, 128, 0.46)', width });
}

function drawPrintGuideLines(surface: PrintSurface, project: BeadProject, grid: PrintGrid): void {
  const columns = guideLineEdges(grid.columns, resolveBoardSize(project.boardSettings?.boardWidth));
  const rows = guideLineEdges(grid.rows, resolveBoardSize(project.boardSettings?.boardHeight));
  const solid: Segment[] = [];
  const dashed: Segment[] = [];
  const collect = (segments: Segment[]) => segments.forEach((segment, index) => (index % 2 ? dashed : solid).push(segment));
  collect(gridSegments(grid, 'column', columns));
  collect(gridSegments(grid, 'row', rows));
  surface.lines(solid, { color: 'rgba(224, 82, 91, 0.68)', width: 1.35 });
  surface.lines(dashed, { color: 'rgba(224, 82, 91, 0.68)', width: 1.35, dash: [3, 4] });
}

function resolveBoardSize(size: number | null | undefined): number {
  return typeof size === 'number' && Number.isFinite(size) && size >= 1 ? Math.floor(size) : 29;
}

function guideLineEdges(totalCells: number, boardSize: number): number[] {
  const edges = new Set<number>();
  for (let boardStart = 0; boardStart < totalCells; boardStart += boardSize) {
    const segmentLength = Math.min(boardSize, totalCells - boardStart);
    for (let offset = 1; offset < segmentLength; offset += 5) {
      edges.add(boardStart + offset);
    }
    if (segmentLength > 1) edges.add(boardStart + segmentLength - 1);
  }
  return [...edges].sort((a, b) => a - b);
}

function drawOuterGridFrame(surface: PrintSurface, rect: Rect, width = 1.4): void {
  surface.rect(rect, 'none', { color: INK, width });
}

function drawUsageLegend(surface: PrintSurface, layout: ReturnType<typeof printLayout>, transparent: boolean): void {
  const { usage, grid, legendTop, chipWidth, chipHeight, chipGap, chipsPerRow } = layout;
  usage.forEach((row, index) => {
    const x = grid.x + index % chipsPerRow * (chipWidth + chipGap);
    const y = legendTop + Math.floor(index / chipsPerRow) * (chipHeight + chipGap);
    const chipFill = transparent ? 'rgba(255,255,255,0.85)' : WHITE;
    surface.rect({ x, y, width: chipWidth, height: chipHeight }, chipFill, { color: '#cbd5e1', width: 1 }, 5);
    surface.rect({ x: x + 4, y: y + 4, width: 34, height: chipHeight - 8 }, row.color.hex, { color: 'rgba(17, 24, 39, 0.22)', width: 1 }, 4);
    const textY = y + chipHeight / 2 + 0.5;
    const fill = luminance(row.color.rgb) < 130 ? WHITE : INK;
    surface.text(row.color.primaryCode, x + 21, textY, { size: 12, fill, align: 'center', bold: true });
    surface.text(String(row.count), x + chipWidth - 8, textY, { size: 14, fill: INK, align: 'right', bold: true });
  });
}

function drawBoardPage(surface: PrintSurface, project: BeadProject, options: PrintExportOptions, tile: BoardTile, total: number): void {
  const margin = 120;
  const labelBand = 72;
  const gridTop = 320;
  const { overlapRight: rightOverlap, overlapBottom: bottomOverlap } = tile;
  const columns = tile.width + rightOverlap;
  const rows = tile.height + bottomOverlap;
  const availableWidth = A4_RASTER_WIDTH - 2 * (margin + labelBand);
  const availableHeight = A4_RASTER_HEIGHT - gridTop - margin - labelBand;
  const cellSize = Math.min(availableWidth / columns, availableHeight / rows);
  const grid = makeGrid((A4_RASTER_WIDTH - columns * cellSize) / 2, gridTop, columns, rows, cellSize, labelBand);

  surface.rect({ x: 0, y: 0, width: A4_RASTER_WIDTH, height: A4_RASTER_HEIGHT }, WHITE);
  surface.text(printDisplayName(options), margin, 125, { size: 76, fill: INK, bold: true, maxWidth: A4_RASTER_WIDTH - 2 * margin });
  const coverage = `全局列 ${tile.x + 1}–${tile.x + tile.width}，行 ${tile.y + 1}–${tile.y + tile.height}`;
  surface.text(`${tile.row + 1}行${tile.column + 1}列/共${total}板　${coverage}`, margin, 235, { size: 44, fill: '#374151', bold: true });

  const cellOptions = { ...options, transparentBackground: false };
  drawCoordinateBands(surface, grid);
  drawCells(surface, project, grid, cellOptions, tile.x, tile.y);
  drawBoardOverlap(surface, grid, tile, rightOverlap, bottomOverlap);
  drawGridLines(surface, grid, 2);
  drawOuterGridFrame(surface, grid, 2);
  drawOuterGridFrame(surface, { x: grid.x, y: grid.y, width: tile.width * cellSize, height: tile.height * cellSize }, 4);
}

function drawBoardOverlap(surface: PrintSurface, grid: PrintGrid, tile: BoardTile, right: number, bottom: number): void {
  const { x, y, height, cellSize } = grid;
  const tileWidth = tile.width * cellSize;
  const tint = 'rgba(107,114,128,0.35)';
  // 右侧覆盖到最底部，下侧只覆盖主板宽度，交角不会叠加两次灰色。
  if (right > 0) surface.rect({ x: x + tileWidth, y, width: right * cellSize, height }, tint);
  if (bottom > 0) surface.rect({ x, y: y + tile.height * cellSize, width: tileWidth, height: bottom * cellSize }, tint);
}

function summarizeProjectUsage(project: BeadProject): Array<{ color: NonNullable<ReturnType<typeof getColor>>; count: number }> {
  const counts = new Map<string, number>();
  project.cells.forEach((colorId) => {
    if (!colorId) return;
    counts.set(colorId, (counts.get(colorId) ?? 0) + 1);
  });
  return [...counts.entries()]
    .flatMap(([colorId, count]) => {
      const color = getColor(colorId);
      return color ? [{ color, count }] : [];
    })
    .sort((a, b) => b.count - a.count || a.color.primaryCode.localeCompare(b.color.primaryCode));
}

function printLayerProjects(project: BeadProject, options: PrintExportOptions): Array<{ project: BeadProject; layerName?: string }> {
  const layers = project.layers ?? [];
  const nonEmptyLayers = layers
    .map((layer, index) => ({ layer, index }))
    .filter(({ layer }) => layer.cells.some(Boolean));
  if (nonEmptyLayers.length <= 1) return [{ project }];
  return nonEmptyLayers.map(({ layer, index }) => {
    const layerName = printLayerName(layer, index, options.layerLabelPrefix);
    const layerCells = normalizeLayerCells(layer.cells, project.width, project.height);
    const printLayer = {
      ...layer,
      visible: true,
      cells: layerCells,
    };
    return {
      layerName,
      project: {
        ...project,
        cells: layerCells,
        layers: [printLayer],
        activeLayerId: printLayer.id,
      },
    };
  });
}

function printLayerName(layer: BeadLayer, index: number, layerLabelPrefix = '图层'): string {
  const fallback = layerLabelPrefix === 'Layer' ? `Layer ${index + 1}` : `${layerLabelPrefix}${index + 1}`;
  const custom = layer.customName && layer.name.trim() ? layer.name.trim() : '';
  return custom ? `${fallback}-${custom}` : fallback;
}

function normalizeLayerCells(cells: Array<string | null>, width: number, height: number): Array<string | null> {
  const length = width * height;
  return Array.from({ length }, (_, index) => cells[index] ?? null);
}

type UsageWorkbookRow = Array<string | number>;

function usageSheetRows(
  project: BeadProject,
  sheetTitle: string,
  usage: Array<{ color: NonNullable<ReturnType<typeof getColor>>; count: number; packs: number }>,
): UsageWorkbookRow[] {
  const totalBeads = usage.reduce((sum, row) => sum + row.count, 0);
  return [
    ['\u9879\u76ee\u540d\u79f0', project.name || '\u62fc\u8c46\u56fe\u7eb8'],
    ['\u8868\u683c', sheetTitle],
    ['\u8272\u53f7\u54c1\u724c', project.activeBrand],
    ['\u753b\u5e03\u5c3a\u5bf8', `${project.width} x ${project.height}`],
    ['\u603b\u9897\u6570', totalBeads],
    ['\u989c\u8272\u6570', usage.length],
    ['\u6bcf\u5305\u6570\u91cf', `${project.settings.beadsPerPack} \u9897/\u5305`],
    [],
    ['\u8272\u53f7\u54c1\u724c', '\u8272\u53f7', '\u989c\u8272\u540d\u79f0', 'HEX', '\u6570\u91cf', '\u9884\u8ba1\u5305\u6570'],
    ...usage.map((row) => [
      project.activeBrand,
      mappedCode(row.color, project.activeBrand),
      row.color.name,
      row.color.hex,
      row.count,
      row.packs,
    ]),
  ];
}

function summarizeLayerUsage(
  project: BeadProject,
  layers: BeadLayer[],
): Array<{ color: NonNullable<ReturnType<typeof getColor>>; count: number; packs: number }> {
  const counts = new Map<string, number>();
  layers.forEach((layer) => {
    layer.cells.forEach((colorId) => {
      if (!colorId) return;
      counts.set(colorId, (counts.get(colorId) ?? 0) + 1);
    });
  });
  return [...counts.entries()]
    .flatMap(([colorId, count]) => {
      const color = getColor(colorId);
      return color ? [{ color, count, packs: Math.ceil(count / project.settings.beadsPerPack) }] : [];
    })
    .sort((a, b) => b.count - a.count || a.color.primaryCode.localeCompare(b.color.primaryCode));
}

function usageLayerSheetName(layer: BeadLayer, index: number): string {
  const name = layer.customName && layer.name.trim() ? layer.name.trim() : `\u56fe\u5c42 ${index + 1}`;
  return name;
}

function createXlsxWorkbook(sheets: Array<{ name: string; rows: UsageWorkbookRow[] }>): Blob {
  const safeSheets = uniqueSheetNames(sheets.map((sheet) => sheet.name));
  const files: Array<{ path: string; content: string }> = [
    { path: '[Content_Types].xml', content: xlsxContentTypes(sheets.length) },
    { path: '_rels/.rels', content: xlsxRootRels() },
    { path: 'xl/workbook.xml', content: xlsxWorkbookXml(safeSheets) },
    { path: 'xl/_rels/workbook.xml.rels', content: xlsxWorkbookRels(sheets.length) },
    { path: 'xl/styles.xml', content: xlsxStyles() },
    ...sheets.map((sheet, index) => ({
      path: `xl/worksheets/sheet${index + 1}.xml`,
      content: xlsxWorksheet(sheet.rows),
    })),
  ];
  return new Blob([zipStore(files)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

function xlsxContentTypes(sheetCount: number): string {
  const sheetOverrides = Array.from({ length: sheetCount }, (_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheetOverrides}</Types>`;
}

function xlsxRootRels(): string {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>';
}

function xlsxWorkbookXml(sheetNames: string[]): string {
  const sheets = sheetNames.map((name, index) => `<sheet name="${escapeXml(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets}</sheets></workbook>`;
}

function xlsxWorkbookRels(sheetCount: number): string {
  const sheetRels = Array.from({ length: sheetCount }, (_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheetRels}<Relationship Id="rId${sheetCount + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
}

function xlsxStyles(): string {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>';
}

function xlsxWorksheet(rows: UsageWorkbookRow[]): string {
  const sheetRows = rows.map((row, rowIndex) => {
    const rowNumber = rowIndex + 1;
    const cells = row.map((value, columnIndex) => xlsxCell(value, columnName(columnIndex), rowNumber, rowIndex === 8)).join('');
    return `<row r="${rowNumber}">${cells}</row>`;
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"/></sheetViews><cols><col min="1" max="1" width="16" customWidth="1"/><col min="2" max="2" width="12" customWidth="1"/><col min="3" max="3" width="20" customWidth="1"/><col min="4" max="4" width="12" customWidth="1"/><col min="5" max="6" width="12" customWidth="1"/></cols><sheetData>${sheetRows}</sheetData></worksheet>`;
}

function xlsxCell(value: string | number, column: string, row: number, header: boolean): string {
  const style = header ? ' s="1"' : '';
  if (typeof value === 'number' && Number.isFinite(value)) {
    return `<c r="${column}${row}"${style}><v>${value}</v></c>`;
  }
  return `<c r="${column}${row}" t="inlineStr"${style}><is><t>${escapeXml(String(value))}</t></is></c>`;
}

function uniqueSheetNames(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((name, index) => {
    const base = sanitizeSheetName(name || `Sheet ${index + 1}`);
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      const tail = ` ${suffix}`;
      candidate = `${base.slice(0, 31 - tail.length)}${tail}`;
      suffix += 1;
    }
    used.add(candidate);
    return candidate;
  });
}

function sanitizeSheetName(name: string): string {
  const cleaned = name.replace(/[\[\]:*?/\\]/g, ' ').replace(/\s+/g, ' ').trim();
  return (cleaned || 'Sheet').slice(0, 31);
}

function columnName(index: number): string {
  let value = index + 1;
  let result = '';
  while (value > 0) {
    const remainder = (value - 1) % 26;
    result = String.fromCharCode(65 + remainder) + result;
    value = Math.floor((value - 1) / 26);
  }
  return result;
}

function zipStore(files: Array<{ path: string; content: string }>): ArrayBuffer {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  files.forEach((file) => {
    const nameBytes = encoder.encode(file.path);
    const contentBytes = encoder.encode(file.content);
    const crc = crc32(contentBytes);
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const local = new DataView(localHeader.buffer);
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true);
    local.setUint16(8, 0, true);
    local.setUint16(10, 0, true);
    local.setUint16(12, 0, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, contentBytes.length, true);
    local.setUint32(22, contentBytes.length, true);
    local.setUint16(26, nameBytes.length, true);
    localHeader.set(nameBytes, 30);
    parts.push(localHeader, contentBytes);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const central = new DataView(centralHeader.buffer);
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(4, 20, true);
    central.setUint16(6, 20, true);
    central.setUint16(8, 0x0800, true);
    central.setUint16(10, 0, true);
    central.setUint16(12, 0, true);
    central.setUint16(14, 0, true);
    central.setUint32(16, crc, true);
    central.setUint32(20, contentBytes.length, true);
    central.setUint32(24, contentBytes.length, true);
    central.setUint16(28, nameBytes.length, true);
    central.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);
    centralParts.push(centralHeader);
    offset += localHeader.length + contentBytes.length;
  });
  const centralOffset = offset;
  const centralSize = centralParts.reduce((sum, item) => sum + item.length, 0);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, files.length, true);
  endView.setUint16(10, files.length, true);
  endView.setUint32(12, centralSize, true);
  endView.setUint32(16, centralOffset, true);
  return concatBytes([...parts, ...centralParts, end]);
}

function concatBytes(chunks: Uint8Array[]): ArrayBuffer {
  const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const output = new Uint8Array(length);
  let offset = 0;
  chunks.forEach((chunk) => {
    output.set(chunk, offset);
    offset += chunk.length;
  });
  return output.buffer;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (crc >>> 8) ^ crc32Table[(crc ^ byte) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const crc32Table = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  return value >>> 0;
});

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function cropProjectToPattern(project: BeadProject): BeadProject {
  let minX = project.width;
  let minY = project.height;
  let maxX = -1;
  let maxY = -1;
  project.cells.forEach((colorId, index) => {
    if (!colorId) return;
    const x = index % project.width;
    const y = Math.floor(index / project.width);
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  });
  if (maxX < 0 || maxY < 0) return project;
  const sourceWidth = maxX - minX + 1;
  const sourceHeight = maxY - minY + 1;
  const width = sourceWidth + 2;
  const height = sourceHeight + 2;
  const cells: Array<string | null> = Array.from({ length: width * height }, () => null);
  for (let y = 0; y < sourceHeight; y += 1) {
    for (let x = 0; x < sourceWidth; x += 1) {
      cells[(y + 1) * width + (x + 1)] = project.cells[(minY + y) * project.width + (minX + x)] ?? null;
    }
  }
  return {
    ...project,
    width,
    height,
    cells,
  };
}

function roundRect(context: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, radius: number): void {
  const r = Math.min(radius, width / 2, height / 2);
  context.beginPath();
  context.moveTo(x + r, y);
  context.lineTo(x + width - r, y);
  context.quadraticCurveTo(x + width, y, x + width, y + r);
  context.lineTo(x + width, y + height - r);
  context.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  context.lineTo(x + r, y + height);
  context.quadraticCurveTo(x, y + height, x, y + height - r);
  context.lineTo(x, y + r);
  context.quadraticCurveTo(x, y, x + r, y);
}

function luminance(rgb: [number, number, number]): number {
  return 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
}

function csvCell(value: string | number | undefined): string {
  return `"${String(value ?? '').replace(/"/g, '""')}"`;
}

function safeName(name: string): string {
  return name
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'perler-pattern';
}

function printDisplayName(options: PrintExportOptions): string {
  const baseName = options.projectName?.trim() || defaultPrintName();
  return options.layerName ? `${baseName} ${options.layerName}` : baseName;
}

function printFileName(options: PrintExportOptions): string {
  const baseName = options.projectName?.trim() || defaultPrintName();
  return safeName(options.layerName ? `${baseName}_${options.layerName}` : baseName);
}

function defaultPrintName(): string {
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
  ].join('');
  return `\u62fc\u8c46\u56fe\u7eb8_${stamp}`;
}

function canvasJpegBytes(canvas: HTMLCanvasElement): Uint8Array {
  const dataUrl = canvas.toDataURL('image/jpeg', 0.98);
  const [mime, base64] = dataUrl.split(',', 2);
  if (mime !== 'data:image/jpeg;base64' || !base64) throw new Error('导出画布无法编码为 JPEG。');
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

type PdfImage = { jpegBytes: Uint8Array; width: number; height: number };
type PdfPageSize = { width: number; height: number };

export function createSingleImagePdf(jpegBytes: Uint8Array, imageWidth: number, imageHeight: number): Blob {
  const width = Math.max(480, (imageWidth / PRINT_EXPORT_PPI) * 72);
  const height = width * (imageHeight / imageWidth);
  return createImagePdf([{ jpegBytes, width: imageWidth, height: imageHeight }], { width, height });
}

export function createMultiPagePdf(pages: PdfImage[]): Blob {
  const pointsPerMillimeter = 72 / 25.4;
  return createImagePdf(pages, { width: 210 * pointsPerMillimeter, height: 297 * pointsPerMillimeter });
}

function createImagePdf(pages: PdfImage[], size: PdfPageSize): Blob {
  if (pages.length === 0) throw new Error('PDF 至少需要一页图纸。');
  const encoder = new TextEncoder();
  const parts: BlobPart[] = [];
  const offsets: number[] = [];
  let length = 0;
  const pushText = (text: string) => {
    const bytes = encoder.encode(text);
    parts.push(toArrayBuffer(bytes));
    length += bytes.length;
  };
  const pushBytes = (bytes: Uint8Array) => {
    parts.push(toArrayBuffer(bytes));
    length += bytes.length;
  };
  const object = (id: number, chunks: Array<string | Uint8Array>) => {
    offsets[id] = length;
    pushText(`${id} 0 obj\n`);
    chunks.forEach((chunk) => (typeof chunk === 'string' ? pushText(chunk) : pushBytes(chunk)));
    pushText('\nendobj\n');
  };

  const pageWidth = size.width.toFixed(2);
  const pageHeight = size.height.toFixed(2);
  const content = encoder.encode(`q\n${pageWidth} 0 0 ${pageHeight} 0 0 cm\n/Im0 Do\nQ`);
  const kids = pages.map((_, index) => `${3 + 3 * index} 0 R`).join(' ');

  pushText('%PDF-1.4\n');
  pushBytes(Uint8Array.of(0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a));
  object(1, ['<< /Type /Catalog /Pages 2 0 R >>']);
  object(2, [`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`]);
  pages.forEach(({ jpegBytes, width, height }, index) => {
    // 每页依次分配 Page、图像和内容流三个对象。/Im0 仅在本页资源字典中生效。
    const pageId = 3 + 3 * index;
    const imageId = pageId + 1;
    const contentId = pageId + 2;
    object(pageId, [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] `,
      `/Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    ]);
    object(imageId, [
      `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpegBytes.length} >>\nstream\n`,
      jpegBytes,
      '\nendstream',
    ]);
    object(contentId, [`<< /Length ${content.length} >>\nstream\n`, content, '\nendstream']);
  });

  // xref 和 startxref 均采用从文件头起算的字节偏移，包括二进制 JPEG。
  const xrefStart = length;
  const objectCount = offsets.length;
  pushText(`xref\n0 ${objectCount}\n0000000000 65535 f \n`);
  for (let id = 1; id < objectCount; id += 1) {
    pushText(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
  }
  pushText(`trailer\n<< /Size ${objectCount} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`);
  return new Blob(parts, { type: 'application/pdf' });
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function downloadBlob(fileName: string, content: BlobPart, type: string): void {
  const blob = content instanceof Blob ? content : new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}
