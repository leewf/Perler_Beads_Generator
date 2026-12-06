import { deltaE2000 } from '../colorScience.js';
import { getColor } from '../palette.js';
import { labelOccupiedComponents } from '../quality/patternQA.js';
import type { CellCoordinate } from '../quality/patternQA.js';
import { scanFringe } from '../quality/pixelArtMetrics.js';
import type { BeadProject } from '../types.js';

export type FringeChange = CellCoordinate & { colorId: string | null };

function occupiedNeighbors({ cells, width, height }: BeadProject, x: number, y: number): number[] {
  const index = y * width + x;
  const neighbors: number[] = [];
  if (x > 0) neighbors.push(index - 1);
  if (x + 1 < width) neighbors.push(index + 1);
  if (y > 0) neighbors.push(index - width);
  if (y + 1 < height) neighbors.push(index + width);
  return neighbors.filter((neighbor) => cells[neighbor] != null);
}

function nearestMajority(color: string, neighbors: string[]): string | null {
  const lab = getColor(color)?.lab;
  if (!lab) return null;
  const counts = new Map<string, number>();
  for (const neighbor of neighbors) counts.set(neighbor, (counts.get(neighbor) ?? 0) + 1);
  let best: string | null = null;
  let bestCount = 0;
  let bestDistance = Infinity;
  for (const [id, count] of counts) {
    const inner = getColor(id)?.lab;
    if (!inner || count < bestCount) continue;
    const distance = deltaE2000(lab, inner);
    if (count === bestCount && distance >= bestDistance) continue;
    best = id;
    bestCount = count;
    bestDistance = distance;
  }
  return best;
}

/** 候选来自质检，换色供体来自同一轮的可见合成图。 */
export function proposeFringeChanges(project: BeadProject, mayChange: (index: number) => boolean): FringeChange[] {
  const { cells, width, height } = project;
  const { candidates, contour } = scanFringe(project);
  if (candidates.length === 0) return [];
  const { labels, sizes } = labelOccupiedComponents(cells, width, height);
  const main = sizes.reduce((largest, size, index) => size > sizes[largest] ? index : largest, 0);

  // 一个分量的外缘若全部是同一色号，视为连续描边并保留。
  // 取全图轮廓作为证据，局部选区中的碎片颜色不足以判定描边。
  const contourColors = new Map<number, string | null>();
  contour.forEach((edge, index) => {
    if (!edge) return;
    const label = labels[index];
    const color = cells[index];
    if (!contourColors.has(label)) contourColors.set(label, color);
    else if (contourColors.get(label) !== color) contourColors.set(label, null);
  });

  const changes: FringeChange[] = [];
  for (const index of candidates) {
    if (!mayChange(index) || contourColors.get(labels[index])) continue;
    const x = index % width;
    const y = Math.floor(index / width);
    const neighbors = occupiedNeighbors(project, x, y);
    if (labels[index] !== main || neighbors.length <= 1) {
      changes.push({ x, y, colorId: null });
      continue;
    }
    const interior = neighbors.filter((neighbor) => !contour[neighbor]).map((neighbor) => cells[neighbor]!);
    // 常规候选都有内邻。保留最近色兜底，使候选定义放宽时仍能选择相邻供体。
    const color = cells[index]!;
    const fallback = neighbors.map((neighbor) => cells[neighbor]!).filter((id) => id !== color);
    const replacement = nearestMajority(color, interior) ?? nearestMajority(color, [...new Set(fallback)]);
    const supported = neighbors.some((neighbor) => cells[neighbor] === replacement);
    changes.push({ x, y, colorId: supported ? replacement : null });
  }
  return changes;
}
