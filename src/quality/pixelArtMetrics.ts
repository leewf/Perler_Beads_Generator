import { deltaE2000 } from '../colorScience.js';
import { completePalette } from '../palette.js';
import type { CellCoordinate } from './patternQA.js';

export type PixelArtMetrics = {
  fringe_count: number;
  fringe_rate: number;
  fringe_cells: CellCoordinate[];
  contour_count: number;
  jaggy_count: number;
  jaggy_rate: number;
  jaggy_steps: number;
  jaggy_cells: CellCoordinate[];
  double_count: number;
  double_rate: number;
  double_cells: CellCoordinate[];
  pinhole_count: number;
  pinhole_cells: CellCoordinate[];
};

type Grid = {
  cells: ReadonlyArray<string | null>;
  width: number;
  height: number;
};

const orthogonal = [[1, 0], [0, 1], [-1, 0], [0, -1]] as const;
const diagonal = [[1, 1], [-1, 1], [-1, -1], [1, -1]] as const;
const labById = new Map(completePalette.map(({ id, lab }) => [id, lab]));
const coordinateLimit = 50;
const fringeDistance = 15;
const fringeLightness = 10;

function indexAt({ width, height }: Grid, x: number, y: number): number {
  return x < 0 || x >= width || y < 0 || y >= height ? -1 : y * width + x;
}

function colorAt(grid: Grid, x: number, y: number): string | null {
  return grid.cells[indexAt(grid, x, y)] ?? null;
}

function coordinate(index: number, width: number): CellCoordinate {
  return { x: index % width, y: Math.floor(index / width) };
}

function firstCoordinates(indices: Iterable<number>, width: number): CellCoordinate[] {
  return [...indices].sort((a, b) => a - b).slice(0, coordinateLimit).map((index) => coordinate(index, width));
}

function rate(count: number, total: number): number {
  return total === 0 ? 0 : count / total;
}

function isFringe(
  grid: Grid,
  x: number,
  y: number,
  color: string,
  contour: Uint8Array,
): boolean {
  const lab = labById.get(color);
  if (!lab) return false;
  let lightnessSum = 0;
  let interiorCount = 0;
  for (const [dx, dy] of orthogonal) {
    const index = indexAt(grid, x + dx, y + dy);
    const neighbor = grid.cells[index];
    // 排除同一圈上的切向邻居，避免连续亮边互相遮蔽。
    if (neighbor == null || contour[index]) continue;
    const innerLab = labById.get(neighbor);
    if (!innerLab || neighbor === color || deltaE2000(lab, innerLab) <= fringeDistance) return false;
    lightnessSum += innerLab[0];
    interiorCount += 1;
  }
  return interiorCount > 0 && lab[0] > lightnessSum / interiorCount + fringeLightness;
}

/** 编辑使用全部候选，质检报告单独截断坐标。 */
export function scanFringe(grid: Grid) {
  const { cells, width } = grid;
  const contour = new Uint8Array(cells.length);
  const candidates: number[] = [];
  let contourCount = 0;
  for (let index = 0; index < cells.length; index += 1) {
    if (cells[index] == null) continue;
    const { x, y } = coordinate(index, width);
    if (!orthogonal.some(([dx, dy]) => colorAt(grid, x + dx, y + dy) == null)) continue;
    contour[index] = 1;
    contourCount += 1;
  }
  for (let index = 0; index < cells.length; index += 1) {
    if (!contour[index]) continue;
    const { x, y } = coordinate(index, width);
    if (isFringe(grid, x, y, cells[index]!, contour)) candidates.push(index);
  }
  return { contour, contourCount, candidates };
}

function isDouble(grid: Grid, x: number, y: number, color: string): boolean {
  const arms = orthogonal.filter(([dx, dy]) => colorAt(grid, x + dx, y + dy) === color);
  if (arms.length !== 2) return false;
  if (arms[0][0] === -arms[1][0] && arms[0][1] === -arms[1][1]) return false;
  // 任意同色对角邻居都会违反 N8 条件，同时排除了同色 2×2 窗口。
  if (diagonal.some(([dx, dy]) => colorAt(grid, x + dx, y + dy) === color)) return false;
  return arms.every(([dx, dy]) => colorAt(grid, x + 2 * dx, y + 2 * dy) !== color);
}

function pinholeEnd(grid: Grid, index: number, x: number, y: number): number {
  let adjacentEmpty = -1;
  for (const [dx, dy] of orthogonal) {
    const next = indexAt(grid, x + dx, y + dy);
    if (next < 0) return -1;
    if (grid.cells[next] != null) continue;
    // 每个两格孔只从行优先顺序的首格统计一次。
    if (next < index || adjacentEmpty >= 0) return -1;
    adjacentEmpty = next;
  }
  if (adjacentEmpty < 0) return index;
  const neighbor = coordinate(adjacentEmpty, grid.width);
  for (const [dx, dy] of orthogonal) {
    const next = indexAt(grid, neighbor.x + dx, neighbor.y + dy);
    if (next < 0 || (next !== index && grid.cells[next] == null)) return -1;
  }
  return adjacentEmpty;
}

function scanJaggy(positions: Int32Array, indexFor: (line: number, position: number) => number, hits: Set<number>) {
  let count = 0;
  let steps = 0;
  let older = 0;
  let previous = 0;
  for (let line = 1; line < positions.length; line += 1) {
    const from = positions[line - 1];
    const to = positions[line];
    if (from < 0 || to < 0 || from === to) {
      older = previous = 0;
      continue;
    }
    const step = to - from;
    steps += 1;
    if (Math.sign(step) !== Math.sign(previous)) older = previous = 0;
    if (older !== 0) {
      const d1 = Math.abs(previous) - Math.abs(older);
      const d2 = Math.abs(step) - Math.abs(previous);
      if (d1 * d2 < 0 && Math.abs(d1) + Math.abs(d2) >= 3) {
        count += 1;
        hits.add(indexFor(line - 1, from));
      }
    }
    older = previous;
    previous = step;
  }
  return { count, steps };
}

export function analyzePixelArt(grid: Grid, totalBeads: number): PixelArtMetrics {
  const { cells, width, height } = grid;
  const { contourCount, candidates } = scanFringe(grid);
  const left = new Int32Array(cells.length ? height : 0).fill(-1);
  const right = left.slice();
  const top = new Int32Array(cells.length ? width : 0).fill(-1);
  const bottom = top.slice();
  for (let index = 0; index < cells.length; index += 1) {
    if (cells[index] == null) continue;
    const { x, y } = coordinate(index, width);
    if (left[y] < 0) left[y] = x;
    right[y] = x;
    if (top[x] < 0) top[x] = y;
    bottom[x] = y;
  }

  let doubleCount = 0;
  let pinholeCount = 0;
  const doubleCells: CellCoordinate[] = [];
  const pinholeIndices: number[] = [];
  for (let index = 0; index < cells.length; index += 1) {
    const color = cells[index];
    const { x, y } = coordinate(index, width);
    if (color == null) {
      const end = pinholeEnd(grid, index, x, y);
      if (end < 0) continue;
      pinholeCount += 1;
      if (pinholeCount > coordinateLimit) continue;
      pinholeIndices.push(index);
      if (end !== index) pinholeIndices.push(end);
      continue;
    }
    if (isDouble(grid, x, y, color)) {
      doubleCount += 1;
      if (doubleCells.length < coordinateLimit) doubleCells.push({ x, y });
    }
  }

  const jaggyIndices = new Set<number>();
  const rowIndex = (y: number, x: number) => y * width + x;
  const columnIndex = (x: number, y: number) => y * width + x;
  const scans = [scanJaggy(left, rowIndex, jaggyIndices), scanJaggy(right, rowIndex, jaggyIndices),
    scanJaggy(top, columnIndex, jaggyIndices), scanJaggy(bottom, columnIndex, jaggyIndices)];
  const jaggyCount = scans.reduce((total, scan) => total + scan.count, 0);
  const jaggySteps = scans.reduce((total, scan) => total + scan.steps, 0);
  return {
    fringe_count: candidates.length,
    fringe_rate: rate(candidates.length, contourCount),
    fringe_cells: candidates.slice(0, coordinateLimit).map((index) => coordinate(index, width)),
    contour_count: contourCount,
    jaggy_count: jaggyCount,
    jaggy_rate: rate(jaggyCount, jaggySteps),
    jaggy_steps: jaggySteps,
    jaggy_cells: firstCoordinates(jaggyIndices, width),
    double_count: doubleCount,
    double_rate: rate(doubleCount, totalBeads),
    double_cells: doubleCells,
    pinhole_count: pinholeCount,
    pinhole_cells: firstCoordinates(pinholeIndices, width),
  };
}
