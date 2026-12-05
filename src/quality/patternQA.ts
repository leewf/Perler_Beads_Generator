export type QualityLevel = 'ok' | 'warn' | 'error';

export type CellCoordinate = { x: number; y: number };

export type QualityCheck = {
  /** 比例用 0 到 1 表示，数量用整数表示。 */
  value: number;
  level: QualityLevel;
  /** 左上角为 (0, 0)，按行排列。 */
  cells: CellCoordinate[];
};

export type QualityReport = {
  totalBeads: number;
  isolatedBeadRatio: QualityCheck;
  floatingBeads: QualityCheck;
  speckleRatio: QualityCheck;
  colorCount: QualityCheck;
  emptyRatio: QualityCheck;
};

const orthogonalOffsets = [[0, -1], [-1, 0], [1, 0], [0, 1]] as const;
const diagonalOffsets = [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const;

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
  };
}
