import { completePalette, getColor } from '../palette.js';
import { composeVisibleCells } from '../project.js';
import { composedPatternCells, inspectPattern, labelOccupiedComponents } from '../quality/patternQA.js';
import type { CellCoordinate, PatternInspection } from '../quality/patternQA.js';
import type { BeadLayer, BeadProject } from '../types.js';
import { proposeFringeChanges, type FringeChange } from './fringe.js';
import { containsCell, findOutlineFills, findSpurCells, regionCells } from './outline.js';
import type { EditRegion } from './outline.js';

export { inspectPattern };
export type { EditRegion } from './outline.js';

type CellColor = string | null;

export type PatternEditOperation =
  | { type: 'remap_colors'; mapping: Record<string, string>; scope?: EditRegion }
  | { type: 'set_cells'; cells: Array<CellCoordinate & { colorId: CellColor }> }
  | { type: 'remove_spurs'; scope: EditRegion; maxSpurCells: number }
  | { type: 'smooth_outline'; scope: EditRegion }
  | { type: 'repair_fringe'; scope?: EditRegion };

export type PatternEditConstraints = {
  protectedRegions?: EditRegion[];
  maxChangedCells?: number;
  maxColors?: number;
};

export type PatternEditRequest = {
  layerId: string;
  operations: PatternEditOperation[];
  constraints?: PatternEditConstraints;
};

export type PatternCellChange = CellCoordinate & { before: CellColor; after: CellColor };

export type PatternEditPreview = {
  project: BeadProject;
  changes: PatternCellChange[];
  beforeQuality: PatternInspection;
  afterQuality: PatternInspection;
};

export function previewPatternEdit(
  project: BeadProject,
  request: PatternEditRequest,
  hasFringeEvidence: (index: number) => boolean = () => true,
): PatternEditPreview {
  if (!request || typeof request.layerId !== 'string' || request.layerId.length === 0) {
    throw new TypeError('编辑请求须提供目标图层 ID（layerId）。');
  }
  if (!Array.isArray(request.operations)) throw new TypeError('编辑操作（operations）须为数组。');
  const { width, height } = project;
  const before = composedPatternCells(project);
  const layers = project.layers?.length ? project.layers : [legacyBaseLayer(before)];
  const layerIndex = layers.findIndex(({ id }) => id === request.layerId);
  if (layerIndex < 0) throw new Error(`目标图层 ${request.layerId} 不存在。`);
  const target = layers[layerIndex];
  if (target.locked) throw new Error(`目标图层 ${target.id} 已锁定。`);

  const constraints = validateConstraints(request.constraints, width, height);
  const fullGrid = { x: 0, y: 0, width, height };
  const originalCells = Array.from({ length: before.length }, (_, index) => target.cells?.[index] ?? null);
  const cells = originalCells.slice();
  const nextLayers = layers.slice();
  nextLayers[layerIndex] = { ...target, cells };
  const isProtected = (index: number) => constraints.protectedRegions.some((region) =>
    containsCell(region, index % width, Math.floor(index / width)));
  const changeCell = (index: number, color: CellColor) => {
    if (cells[index] === color) return;
    if (isProtected(index)) {
      throw new Error(`保护区域内的格子 (${index % width}, ${Math.floor(index / width)}) 不允许修改。`);
    }
    cells[index] = color;
  };

  for (const operation of request.operations) {
    const operationType = operation?.type;
    switch (operationType) {
      case 'remap_colors': {
        const scope = operation.scope === undefined ? fullGrid : validateRegion(operation.scope, width, height, '换色选区');
        if (!isRecord(operation.mapping)) throw new TypeError('换色映射（mapping）须为色号对象。');
        const mapping = new Map(Object.entries(operation.mapping));
        for (const [source, replacement] of mapping) {
          validateColor(source);
          validateColor(replacement);
        }
        for (const index of regionCells(scope, width)) {
          const color = cells[index];
          const replacement = color === null ? undefined : mapping.get(color);
          if (replacement !== undefined) changeCell(index, replacement);
        }
        break;
      }
      case 'set_cells': {
        if (!Array.isArray(operation.cells)) throw new TypeError('精确修格的 cells 须为格子数组。');
        for (const cell of operation.cells) {
          const x = cell?.x;
          const y = cell?.y;
          if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || !containsCell(fullGrid, x, y)) {
            throw new RangeError(`格子坐标 (${String(x)}, ${String(y)}) 超出图纸或不是整数。`);
          }
          if (cell.colorId !== null) validateColor(cell.colorId);
          changeCell(y * width + x, cell.colorId);
        }
        break;
      }
      case 'remove_spurs': {
        const scope = validateRegion(operation.scope, width, height, '短毛刺选区');
        if (!Number.isSafeInteger(operation.maxSpurCells) || operation.maxSpurCells < 1) {
          throw new RangeError('短毛刺长度上限（maxSpurCells）须为正整数。');
        }
        if (!target.visible) break;
        const visible = composeVisibleCells(nextLayers, width, height);
        const otherLayers = composeVisibleCells(nextLayers.filter((_, index) => index !== layerIndex), width, height);
        const candidates = findSpurCells(visible, width, scope, operation.maxSpurCells,
          (index) => cells[index] !== null && otherLayers[index] === null && !isProtected(index));
        for (const index of candidates) changeCell(index, null);
        break;
      }
      case 'smooth_outline': {
        const scope = validateRegion(operation.scope, width, height, '轮廓阶梯选区');
        if (!target.visible) break;
        const visible = composeVisibleCells(nextLayers, width, height);
        for (const [index, color] of findOutlineFills(visible, width, scope)) {
          if (isProtected(index)) continue;
          validateColor(color);
          changeCell(index, color);
        }
        break;
      }
      case 'repair_fringe': {
        const scope = operation.scope === undefined ? fullGrid : validateRegion(operation.scope, width, height, '亮边修复选区');
        if (!target.visible) break;
        const visible = composeVisibleCells(nextLayers, width, height);
        const above = composeVisibleCells(nextLayers.slice(layerIndex + 1), width, height);
        const below = composeVisibleCells(nextLayers.slice(0, layerIndex), width, height);
        const current = { ...project, layers: nextLayers, cells: visible };
        const repaired = repairFringeLayer(current, request.layerId, (index) =>
          cells[index] != null && above[index] == null && !isProtected(index) && hasFringeEvidence(index) &&
          containsCell(scope, index % width, Math.floor(index / width)), below);
        repaired.layers[layerIndex].cells.forEach((color, index) => changeCell(index, color));
        break;
      }
      default:
        throw new TypeError(`未知编辑操作（type）：${String(operationType)}。`);
    }
  }

  const changes: PatternCellChange[] = [];
  for (let index = 0; index < cells.length; index += 1) {
    if (originalCells[index] === cells[index]) continue;
    changes.push({ x: index % width, y: Math.floor(index / width), before: originalCells[index], after: cells[index] });
  }
  if (changes.length > constraints.maxChangedCells) {
    throw new RangeError(`修改预算为 ${constraints.maxChangedCells} 格，本次实际修改 ${changes.length} 格。`);
  }
  const after = composeVisibleCells(nextLayers, width, height);
  ensureConnectivity(before, after, width, height);
  const candidate = {
    ...project,
    layers: nextLayers,
    cells: after,
    activeLayerId: project.layers?.length ? project.activeLayerId : target.id,
  };
  return {
    project: candidate,
    changes,
    beforeQuality: inspectPattern(project, constraints.maxColors),
    afterQuality: inspectPattern(candidate, constraints.maxColors),
  };
}

class ConnectivityError extends Error {}

function previewFringeBatch(project: BeadProject, layerId: string, cells: FringeChange[]): BeadProject {
  if (cells.length === 0) return project;
  try {
    return previewPatternEdit(project, { layerId, operations: [{ type: 'set_cells', cells }] }).project;
  } catch (error) {
    if (!(error instanceof ConnectivityError)) throw error;
    if (cells.length === 1) return project;
    const middle = Math.floor(cells.length / 2);
    const left = previewFringeBatch(project, layerId, cells.slice(0, middle));
    return previewFringeBatch(left, layerId, cells.slice(middle));
  }
}

function repairFringeLayer(
  project: BeadProject,
  layerId: string,
  mayChange: (index: number) => boolean,
  below: CellColor[],
): BeadProject {
  let current = project;
  const attempted = new Set<number>();
  for (let round = 0; round < 2; round += 1) {
    // 第二轮处理新暴露的候选。清空不能露出下层的另一种颜色。
    const proposed = proposeFringeChanges(current, (index) => !attempted.has(index) && mayChange(index));
    const changes = proposed.filter(({ x, y, colorId }) => {
      const index = y * project.width + x;
      attempted.add(index);
      return colorId != null || below[index] == null;
    });
    const next = previewFringeBatch(current, layerId, changes);
    if (next === current) break;
    current = next;
  }
  return current;
}

function legacyBaseLayer(cells: CellColor[]): BeadLayer {
  return { id: 'base', name: 'Pattern', customName: false, visible: true, locked: false, includeInUsage: true, opacity: 1, cells };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function validateRegion(region: EditRegion, width: number, height: number, field: string): EditRegion {
  if (!region) throw new TypeError(`${field}须提供 x、y、width、height。`);
  const { x, y, width: regionWidth, height: regionHeight } = region;
  if (![x, y, regionWidth, regionHeight].every(Number.isSafeInteger) || x < 0 || y < 0 ||
    regionWidth < 1 || regionHeight < 1 || regionWidth > width - x || regionHeight > height - y) {
    throw new RangeError(`${field} (${x}, ${y}, ${regionWidth}, ${regionHeight}) 须为图纸内的整数矩形，宽高至少为 1。`);
  }
  return region;
}

function validateConstraints(constraints: PatternEditConstraints = {}, width: number, height: number): Required<PatternEditConstraints> {
  if (!isRecord(constraints)) throw new TypeError('编辑约束（constraints）须为对象。');
  const { protectedRegions = [], maxChangedCells = width * height, maxColors = completePalette.length } = constraints;
  if (!Array.isArray(protectedRegions)) throw new TypeError('保护区域（protectedRegions）须为矩形数组。');
  protectedRegions.forEach((region, index) => validateRegion(region, width, height, `保护区域 ${index + 1}`));
  if (!Number.isSafeInteger(maxChangedCells) || maxChangedCells < 0) {
    throw new RangeError('修改预算（maxChangedCells）须为非负整数。');
  }
  if (!Number.isSafeInteger(maxColors) || maxColors < 0) throw new RangeError('最大色数（maxColors）须为非负整数。');
  return { protectedRegions, maxChangedCells, maxColors };
}

function validateColor(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !getColor(value)) throw new TypeError(`未知 MARD 色号：${String(value)}。`);
}

function ensureConnectivity(before: CellColor[], after: CellColor[], width: number, height: number): void {
  if (!before.some((color, index) => (color == null) !== (after[index] == null))) return;
  const original = labelOccupiedComponents(before, width, height);
  const edited = labelOccupiedComponents(after, width, height);
  const editedByOriginal = new Int32Array(original.sizes.length).fill(-1);
  const overlaps = new Uint8Array(edited.sizes.length);
  for (let index = 0; index < after.length; index += 1) {
    const originalLabel = original.labels[index];
    const editedLabel = edited.labels[index];
    if (originalLabel < 0 || editedLabel < 0) continue;
    if (editedByOriginal[originalLabel] >= 0 && editedByOriginal[originalLabel] !== editedLabel) {
      throw new ConnectivityError(`修改破坏合成图的连通性，原有占用格在 (${index % width}, ${Math.floor(index / width)}) 处分离。`);
    }
    editedByOriginal[originalLabel] = editedLabel;
    overlaps[editedLabel] = 1;
  }
  // 允许从空白建立一块图案，也允许合并或清除已有分量。
  if (original.sizes.length === 0 && edited.sizes.length <= 1) return;
  if (overlaps.includes(0)) throw new ConnectivityError('修改产生了与原有合成图断开的占用格，破坏连通性。');
}
