import type { CellCoordinate } from '../quality/patternQA.js';

export type EditRegion = CellCoordinate & { width: number; height: number };

type CellColor = string | null;

const directions = [[0, -1], [-1, 0], [1, 0], [0, 1]] as const;

export function containsCell(region: EditRegion, x: number, y: number): boolean {
  return x >= region.x && x < region.x + region.width && y >= region.y && y < region.y + region.height;
}

export function* regionCells({ x, y, width, height }: EditRegion, stride: number): Generator<number> {
  for (let row = y; row < y + height; row += 1) {
    for (let col = x; col < x + width; col += 1) yield row * stride + col;
  }
}

export function findSpurCells(
  cells: CellColor[],
  width: number,
  scope: EditRegion,
  maxSpurCells: number,
  canClear: (index: number) => boolean,
): number[] {
  const height = cells.length / width;
  const at = (x: number, y: number) => cellAt(cells, width, height, x, y);
  const result: number[] = [];
  for (const tip of regionCells(scope, width)) {
    const color = cells[tip];
    if (color == null || !canClear(tip)) continue;
    let neighbors = occupiedNeighbors(cells, width, height, tip);
    if (neighbors.length !== 1) continue;

    const branch = [tip];
    let previous = tip;
    let current = neighbors[0];
    while (branch.length <= maxSpurCells) {
      neighbors = occupiedNeighbors(cells, width, height, current);
      if (neighbors.length >= 3) {
        if (hasStableSpurBase(at, width, previous, current, color)) result.push(...branch);
        break;
      }
      if (neighbors.length !== 2 || cells[current] !== color || !canClear(current)) break;
      if (!containsCell(scope, current % width, Math.floor(current / width))) break;
      branch.push(current);
      const next = neighbors[0] === previous ? neighbors[1] : neighbors[0];
      previous = current;
      current = next;
    }
  }
  return result;
}

function hasStableSpurBase(
  at: (x: number, y: number) => CellColor | undefined,
  width: number,
  previous: number,
  base: number,
  color: string,
): boolean {
  const x = base % width;
  const y = Math.floor(base / width);
  const dx = x - previous % width;
  const dy = y - Math.floor(previous / width);
  // 要求细枝接在厚且平的主体边缘。主体在尖角处逐级变宽时保留该细枝。
  for (const offset of [-2, -1, 0, 1, 2]) {
    const col = x + offset * dy;
    const row = y - offset * dx;
    const edge = at(col, row);
    const inner = at(col + dx, row + dy);
    if ((edge != null) !== (inner != null)) return false;
    if (Math.abs(offset) <= 1 && (edge !== color || inner !== color)) return false;
  }
  return true;
}

export function findOutlineFills(cells: CellColor[], width: number, scope: EditRegion): Array<[number, string]> {
  const height = cells.length / width;
  const result: Array<[number, string]> = [];
  for (const index of regionCells(scope, width)) {
    if (cells[index] != null) continue;
    const x = index % width;
    const y = Math.floor(index / width);
    const colors = new Set<string>();
    for (const dx of [-1, 1]) {
      for (const dy of [-1, 1]) {
        const at = (u: number, v: number) => cellAt(cells, width, height, x + u * dx, y + v * dy);
        const color = staircaseColor(at);
        if (color != null) colors.add(color);
      }
    }
    if (colors.size === 1) result.push([index, [...colors][0]]);
  }
  return result;
}

function staircaseColor(at: (u: number, v: number) => CellColor | undefined): string | null {
  const color = at(1, 1);
  if (color == null) return null;
  // 双侧阶梯延伸和内部厚度共同限制候选，避免把尖角、细线或空洞随意填平。
  const support = [[1, 0], [0, 1], [2, 0], [2, 1], [0, 2], [1, 2], [2, -1], [-1, 2]];
  const empty = [[1, -1], [-1, 1], [0, -1], [-1, 0]];
  return support.every(([u, v]) => at(u, v) === color) && empty.every(([u, v]) => at(u, v) === null)
    ? color
    : null;
}

function occupiedNeighbors(cells: CellColor[], width: number, height: number, index: number): number[] {
  const x = index % width;
  const y = Math.floor(index / width);
  const neighbors: number[] = [];
  for (const [dx, dy] of directions) {
    if (cellAt(cells, width, height, x + dx, y + dy) != null) neighbors.push((y + dy) * width + x + dx);
  }
  return neighbors;
}

function cellAt(cells: CellColor[], width: number, height: number, x: number, y: number): CellColor | undefined {
  return x >= 0 && x < width && y >= 0 && y < height ? cells[y * width + x] : undefined;
}
