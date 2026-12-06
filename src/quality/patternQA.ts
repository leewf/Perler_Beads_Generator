import { completePalette } from '../palette.js';
import { composeVisibleCells } from '../project.js';
import type { BeadProject } from '../types.js';
import { analyzePixelArt, type PixelArtMetrics } from './pixelArtMetrics.js';

export type QualityLevel = 'ok' | 'warn' | 'error';

export type CellCoordinate = { x: number; y: number };

export type QualityCheck = {
  /** 比例用 0 到 1 表示，数量用整数表示。 */
  value: number;
  level: QualityLevel;
  /** 左上角为 (0, 0)，按行排列。 */
  cells: CellCoordinate[];
};

export type QualityReport = PixelArtMetrics & {
  totalBeads: number;
  isolatedBeadRatio: QualityCheck;
  floatingBeads: QualityCheck;
  speckleRatio: QualityCheck;
  colorCount: QualityCheck;
  emptyRatio: QualityCheck;
};

const orthogonalOffsets = [[0, -1], [-1, 0], [1, 0], [0, 1]] as const;
const diagonalOffsets = [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const;
const mardIds = new Set(completePalette.map(({ id }) => id));

function ratio(count: number, total: number): number {
  return total === 0 ? 0 : count / total;
}

function colorsOverLimit(colorCounts: Map<string, number>, maxColors: number): Set<string> {
  if (colorCounts.size <= maxColors) return new Set();
  // 标记超出预算的颜色，从用量最少的颜色开始。同用量时优先保留先出现的颜色。
  const ranked = [...colorCounts].sort((a, b) => b[1] - a[1]);
  return new Set(ranked.slice(maxColors).map(([color]) => color));
}

function matchingNeighbor(
  cells: Array<string | null>,
  width: number,
  height: number,
  { x, y }: CellCoordinate,
  color: string,
  offsets: ReadonlyArray<readonly [number, number]>,
): boolean {
  return offsets.some(([dx, dy]) => {
    const nx = x + dx;
    const ny = y + dy;
    if (nx < 0 || nx >= width || ny < 0 || ny >= height) return false;
    return cells[ny * width + nx] === color;
  });
}

export function analyzePattern(
  cells: Array<string | null>,
  width: number,
  height: number,
  maxColors: number,
): QualityReport {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 0 || height < 0 || width * height !== cells.length) {
    throw new RangeError('图纸宽高必须为非负整数，且格子数量必须与宽高匹配。');
  }
  if (!Number.isSafeInteger(maxColors) || maxColors < 0) {
    throw new RangeError('最大色数必须为非负整数。');
  }

  const colorCounts = new Map<string, number>();
  for (const color of cells) {
    if (color != null) colorCounts.set(color, (colorCounts.get(color) ?? 0) + 1);
  }
  const excessColors = colorsOverLimit(colorCounts, maxColors);
  const isolatedCells: CellCoordinate[] = [];
  const floatingCells: CellCoordinate[] = [];
  const speckleCells: CellCoordinate[] = [];
  const excessColorCells: CellCoordinate[] = [];
  const emptyCells: CellCoordinate[] = [];

  for (let index = 0; index < cells.length; index += 1) {
    const color = cells[index];
    const point = { x: index % width, y: Math.floor(index / width) };
    if (color == null) {
      emptyCells.push(point);
      continue;
    }
    if ((colorCounts.get(color) ?? 0) <= 2) speckleCells.push(point);
    if (excessColors.has(color)) excessColorCells.push(point);
    if (matchingNeighbor(cells, width, height, point, color, orthogonalOffsets)) continue;
    isolatedCells.push(point);
    if (!matchingNeighbor(cells, width, height, point, color, diagonalOffsets)) floatingCells.push(point);
  }

  const totalBeads = cells.length - emptyCells.length;
  const isolatedRatio = ratio(isolatedCells.length, totalBeads);
  const speckleRatio = ratio(speckleCells.length, totalBeads);
  return {
    totalBeads,
    isolatedBeadRatio: { value: isolatedRatio, level: isolatedRatio > 0.03 ? 'warn' : 'ok', cells: isolatedCells },
    floatingBeads: { value: floatingCells.length, level: floatingCells.length > 0 ? 'error' : 'ok', cells: floatingCells },
    speckleRatio: { value: speckleRatio, level: speckleRatio > 0.05 ? 'warn' : 'ok', cells: speckleCells },
    colorCount: { value: colorCounts.size, level: excessColors.size > 0 ? 'error' : 'ok', cells: excessColorCells },
    // 留白比例用于观察构图，当前没有统一的告警阈值。
    emptyRatio: { value: ratio(emptyCells.length, cells.length), level: 'ok', cells: emptyCells },
    ...analyzePixelArt({ cells, width, height }, totalBeads),
  };
}

export type PatternFinding = {
  code: 'empty_pattern' | 'disconnected_cells' | 'unknown_color' | 'color_limit' | 'isolated_color' | 'speckle';
  message: string;
  cells: CellCoordinate[];
};

export type PatternInspection = {
  passed: boolean;
  errors: PatternFinding[];
  warnings: PatternFinding[];
  metrics: PixelArtMetrics & {
    totalBeads: number;
    connectedComponents: number;
    disconnectedBeads: number;
    isolatedBeadRatio: number;
    speckleRatio: number;
    colorCount: number;
    emptyRatio: number;
  };
};

export function composedPatternCells(project: BeadProject): Array<string | null> {
  const { width, height, layers, cells } = project;
  const length = width * height;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 || length > 0xffffffff) {
    throw new RangeError('图纸宽高必须为正整数，且总格数必须在数组长度范围内。');
  }
  if (!layers?.length) {
    if (!Array.isArray(cells) || cells.length !== length) {
      throw new RangeError('图纸格子数量必须与宽高匹配。');
    }
    return cells;
  }
  return composeVisibleCells(layers, width, height);
}

/** 按四邻接标记实际占用格。各分量从左上起按首次出现顺序编号。 */
export function labelOccupiedComponents(cells: Array<string | null>, width: number, height: number) {
  const labels = new Int32Array(cells.length).fill(-1);
  const sizes: number[] = [];
  const queue: number[] = [];
  for (let start = 0; start < cells.length; start += 1) {
    if (cells[start] == null || labels[start] >= 0) continue;
    const label = sizes.length;
    queue.length = 0;
    queue.push(start);
    labels[start] = label;
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const index = queue[cursor];
      const x = index % width;
      const y = Math.floor(index / width);
      for (const [dx, dy] of orthogonalOffsets) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const next = ny * width + nx;
        if (cells[next] == null || labels[next] >= 0) continue;
        labels[next] = label;
        queue.push(next);
      }
    }
    sizes.push(queue.length);
  }
  return { labels, sizes };
}

export function inspectPattern(
  project: BeadProject,
  maxColors: number,
  { requireConnected = false }: { requireConnected?: boolean } = {},
): PatternInspection {
  const { width, height } = project;
  const cells = composedPatternCells(project);
  const { totalBeads, isolatedBeadRatio, floatingBeads: _floatingBeads, speckleRatio, colorCount, emptyRatio, ...pixelArtMetrics } =
    analyzePattern(cells, width, height, maxColors);
  const { labels, sizes } = labelOccupiedComponents(cells, width, height);
  const errors: PatternFinding[] = [];
  const warnings: PatternFinding[] = [];
  const disconnected: CellCoordinate[] = [];
  const unknown: CellCoordinate[] = [];
  const unknownIds = new Set<string>();
  const primary = sizes.reduce((largest, size, index) => size > sizes[largest] ? index : largest, 0);

  for (let index = 0; index < cells.length; index += 1) {
    const color = cells[index];
    if (color == null) continue;
    const point = { x: index % width, y: Math.floor(index / width) };
    if (labels[index] !== primary) disconnected.push(point);
    if (!mardIds.has(color)) {
      unknown.push(point);
      unknownIds.add(color);
    }
  }
  if (totalBeads === 0) {
    errors.push({ code: 'empty_pattern', message: '合成图没有占用格。', cells: [] });
  }
  if (disconnected.length > 0) {
    const findings = requireConnected ? errors : warnings;
    findings.push({ code: 'disconnected_cells', message: `合成图存在 ${sizes.length} 个彼此断开的四邻接分量。`, cells: disconnected });
  }
  if (unknown.length > 0) {
    errors.push({ code: 'unknown_color', message: `合成图含未知 MARD 色号 ${[...unknownIds].join('、')}。`, cells: unknown });
  }
  if (colorCount.level === 'error') {
    errors.push({ code: 'color_limit', message: `合成图使用 ${colorCount.value} 色，超过上限 ${maxColors}。`, cells: colorCount.cells });
  }
  if (isolatedBeadRatio.level === 'warn') {
    warnings.push({ code: 'isolated_color', message: '部分占用格四邻域内没有同色格。', cells: isolatedBeadRatio.cells });
  }
  if (speckleRatio.level === 'warn') {
    warnings.push({ code: 'speckle', message: '部分色号在整张图纸中出现次数较少。', cells: speckleRatio.cells });
  }
  return {
    passed: errors.length === 0,
    errors,
    warnings,
    metrics: {
      totalBeads,
      ...pixelArtMetrics,
      connectedComponents: sizes.length,
      disconnectedBeads: disconnected.length,
      isolatedBeadRatio: isolatedBeadRatio.value,
      speckleRatio: speckleRatio.value,
      colorCount: colorCount.value,
      emptyRatio: emptyRatio.value,
    },
  };
}
