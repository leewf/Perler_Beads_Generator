import type { PixelImage } from './pixels.js';

const UNKNOWN = 0;
const BACKGROUND = 1;
const FOREGROUND = 2;
const VISITED = 3;
const FOREGROUND_THRESHOLD = 0.94;
const BACKGROUND_THRESHOLD = 0.06;
const directions = [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, -1], [-1, 1], [1, 1]];
const clampAlpha = (value: number) => Math.max(0, Math.min(1, value));

function erodeTrimapAxis(source: Uint8Array, width: number, height: number, radius: number, horizontal: boolean) {
  const result = new Uint8Array(source.length);
  const lineCount = horizontal ? height : width;
  const lineLength = horizontal ? width : height;
  const stride = horizontal ? 1 : width;
  for (let line = 0; line < lineCount; line++) {
    const offset = horizontal ? line * width : line;
    const counts = [0, 0, 0];
    let left = 0;
    let right = 0;
    for (let x = 0; x < lineLength; x++) {
      while (right < Math.min(lineLength, x + radius + 1)) counts[source[offset + right++ * stride]]++;
      while (left < x - radius) counts[source[offset + left++ * stride]]--;
      const area = right - left;
      if (counts[FOREGROUND] === area) result[offset + x * stride] = FOREGROUND;
      if (counts[BACKGROUND] === area) result[offset + x * stride] = BACKGROUND;
    }
  }
  return result;
}

function makeTrimap(mask: Float32Array, width: number, height: number, radius: number) {
  const seeds = new Uint8Array(mask.length);
  for (let p = 0; p < mask.length; p++) {
    if (!Number.isFinite(mask[p]) || mask[p] < 0 || mask[p] > 1) throw new RangeError('alpha 蒙版必须包含 0–1 的有效数值。');
    if (mask[p] >= FOREGROUND_THRESHOLD) seeds[p] = FOREGROUND;
    else if (mask[p] <= BACKGROUND_THRESHOLD) seeds[p] = BACKGROUND;
  }
  const horizontal = erodeTrimapAxis(seeds, width, height, radius, true);
  const trimap = erodeTrimapAxis(horizontal, width, height, radius, false);
  const canSampleBoth = restoreUnsupportedInterior(trimap, seeds, width, height);
  return { trimap, canSampleBoth };
}

function restoreUnsupportedInterior(trimap: Uint8Array, seeds: Uint8Array, width: number, height: number): boolean {
  let unknownCount = 0;
  let hasForeground = false;
  let hasBackground = false;
  for (const label of trimap) {
    if (label === UNKNOWN) unknownCount++;
    else if (label === FOREGROUND) hasForeground = true;
    else hasBackground = true;
  }
  if (!hasForeground || !hasBackground || !unknownCount) return false;

  const queue = new Uint32Array(unknownCount);
  for (let start = 0; start < trimap.length; start++) {
    if (trimap[start] !== UNKNOWN) continue;
    let end = 1;
    let touchesForeground = false;
    let hasBackgroundEvidence = false;
    queue[0] = start;
    trimap[start] = VISITED;
    for (let head = 0; head < end; head++) {
      const p = queue[head];
      if (seeds[p] === BACKGROUND) hasBackgroundEvidence = true;
      const x = p % width;
      const y = Math.floor(p / width);
      for (const [dx, dy] of directions) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const neighbor = ny * width + nx;
        const label = trimap[neighbor];
        if (label === BACKGROUND) hasBackgroundEvidence = true;
        else if (label === FOREGROUND) touchesForeground = true;
        else if (label === UNKNOWN) {
          trimap[neighbor] = VISITED;
          queue[end++] = neighbor;
        }
      }
    }
    // 被前景包围且没有强背景证据的内区保留原始不透明度。允许衣物延伸到图像裁切边。
    if (touchesForeground && !hasBackgroundEvidence) {
      for (let i = 0; i < end; i++) trimap[queue[i]] = FOREGROUND;
    }
  }
  for (let p = 0; p < trimap.length; p++) if (trimap[p] === VISITED) trimap[p] = UNKNOWN;
  return true;
}

type ColorSample = { index: number; distance: number };
const emptySamples = (): ColorSample[] => directions.map(() => ({ index: 0, distance: 0 }));

/** 局部颜色采样抠图。从可信前、背景估计 C=αF+(1-α)B，弱证据处保留 ISNet 先验。 */
export function refineAlphaMatte(image: PixelImage, mask: Float32Array): PixelImage {
  const { width, height, data } = image;
  const count = width * height;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || !Number.isSafeInteger(count)) {
    throw new RangeError('图像宽高必须为正整数，像素数必须在有效范围内。');
  }
  if (!(data instanceof Uint8ClampedArray) || data.length !== count * 4 || mask.length !== count) {
    throw new RangeError('RGBA 或蒙版长度与图像尺寸不匹配。');
  }
  const radius = Math.max(1, Math.min(8, Math.round(Math.max(width, height) / 448)));
  const search = radius * 6 + 8;
  const { trimap, canSampleBoth } = makeTrimap(mask, width, height, radius);
  if (!canSampleBoth) {
    for (let p = 0; p < count; p++) {
      const alpha = p * 4 + 3;
      if (trimap[p] === BACKGROUND) data[alpha] = 0;
      else if (trimap[p] === UNKNOWN) data[alpha] *= mask[p];
    }
    return image;
  }
  // 颜色候选来自当前 RGBA。但收集时需要读取原始 alpha，避免受已处理像素影响。
  // 可信前景不写 alpha。可信背景在第 2 遍清空，因此这里的可信种子都保持原样。
  const foreground = emptySamples();
  const background = emptySamples();
  for (let p = 0; p < mask.length; p++) {
    if (trimap[p] !== UNKNOWN || data[p * 4 + 3] === 0) continue;
    const x = p % width;
    const y = Math.floor(p / width);
    const i = p * 4;
    let nf = 0;
    let nb = 0;
    for (const [dx, dy] of directions) {
      for (let step = 1; step <= search; step++) {
        const sx = x + dx * step;
        const sy = y + dy * step;
        if (sx < 0 || sx >= width || sy < 0 || sy >= height) break;
        const sample = sy * width + sx;
        const label = trimap[sample];
        if (label === UNKNOWN || data[sample * 4 + 3] !== 255) continue;
        const entry = label === FOREGROUND ? foreground[nf++] : background[nb++];
        entry.index = sample * 4;
        entry.distance = step * (dx && dy ? Math.SQRT2 : 1);
        break;
      }
    }
    refineUnknownPixel(data, i, mask[p], search, foreground, nf, background, nb);
  }
  for (let p = 0; p < mask.length; p++) {
    if (trimap[p] === BACKGROUND) data[p * 4 + 3] = 0;
  }
  return image;
}

function refineUnknownPixel(
  rgba: Uint8ClampedArray, index: number, prior: number, search: number,
  foreground: ColorSample[], foregroundCount: number, background: ColorSample[], backgroundCount: number,
): void {
  const [r, g, b] = [rgba[index], rgba[index + 1], rgba[index + 2]];
  let bestCost = Infinity;
  let opacity = prior;
  let confidence = 0;
  let bestF = 0;
  let bestB = 0;
  for (let f = 0; f < foregroundCount; f++) {
    const fi = foreground[f].index;
    for (let k = 0; k < backgroundCount; k++) {
      const bi = background[k].index;
      const dr = rgba[fi] - rgba[bi];
      const dg = rgba[fi + 1] - rgba[bi + 1];
      const db = rgba[fi + 2] - rgba[bi + 2];
      const separation = dr * dr + dg * dg + db * db;
      if (separation < 144) continue;
      const cr = r - rgba[bi];
      const cg = g - rgba[bi + 1];
      const cb = b - rgba[bi + 2];
      const alpha = clampAlpha((cr * dr + cg * dg + cb * db) / separation);
      const residual = (cr - alpha * dr) ** 2 + (cg - alpha * dg) ** 2 + (cb - alpha * db) ** 2;
      const distance = (foreground[f].distance + background[k].distance) / search;
      // 低残差优先。近处样本和 ISNet 先验约束同色或跨材质造成的歧义。
      const cost = residual + 96 * distance + 64 * (prior - alpha) ** 2;
      if (cost >= bestCost) continue;
      bestCost = cost;
      opacity = alpha;
      confidence = separation / (separation + 48) * 800 / (800 + residual);
      bestF = fi;
      bestB = bi;
    }
  }
  const alpha = prior + confidence * (opacity - prior);
  const sourceAlpha = rgba[index + 3];
  rgba[index + 3] = sourceAlpha * alpha;
  // 源图自带非全不透明颜色时保留其 straight RGB。观察色中混入的背景只从不透明源像素估计。
  if (sourceAlpha !== 255 || rgba[index + 3] === 0 || rgba[index + 3] === 255 || !confidence) return;
  // 正则化逆混合，避免很小的 alpha 放大色差。样本不匹配时优先保留原色。
  const regularization = 0.04;
  for (let channel = 0; channel < 3; channel++) {
    const corrected = alpha * (rgba[index + channel] - (1 - alpha) * rgba[bestB + channel]);
    const estimated = (corrected + regularization * rgba[bestF + channel]) / (alpha * alpha + regularization);
    rgba[index + channel] += confidence * (estimated - rgba[index + channel]);
  }
}
