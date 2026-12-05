// SPDX-License-Identifier: Apache-2.0
// 移植及修改自 KohakuBlueleaf/PixelOE（Copyright 2024 KohakuBlueLeaf）与 sm079/pixeloe-web。

import { rgbToLab } from './color.js';
import { clamp01, median, planar, plane, type PlanarImage } from './image.js';

export type WeightMapping = 'current' | 'polarity' | 'contrast_ratio' | 'contrast_gated';
export type WeightNormalize = 'global' | 'none';
export type SharpenMode = 'none' | 'unsharp' | 'laplacian';

type Stat = 'median' | 'min' | 'max';
interface Bounds { x0: number; x1: number; y0: number; y1: number }

function patchStat(lum: Float32Array, width: number, patch: Bounds, buf: Float32Array, stat: Stat): number {
  const { x0, x1, y0, y1 } = patch;
  if (stat === 'median') {
    let i = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) buf[i++] = lum[y * width + x];
    }
    buf.fill(0, i);
    return median(buf);
  }
  const outside = (x1 - x0) * (y1 - y0) < buf.length;
  let value = outside ? 0 : stat === 'max' ? -Infinity : Infinity;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const l = lum[y * width + x];
      value = stat === 'max' ? Math.max(value, l) : Math.min(value, l);
    }
  }
  return value;
}

function addPatch(acc: Float32Array, counts: Uint32Array, w: number, patch: Bounds, value: number): void {
  for (let y = patch.y0; y < patch.y1; y++) {
    for (let x = patch.x0; x < patch.x1; x++) {
      acc[y * w + x] += value;
      counts[y * w + x]++;
    }
  }
}

// 模拟上游 unfold/fold：按步长取零填充窗口，统计量回填到覆盖区后求平均。
function localStat(lum: Float32Array, w: number, h: number, kernel: number, stride: number, stat: Stat): Float32Array {
  const pad = Math.floor(kernel / 2);
  const rows = Math.floor((h + 2 * pad - kernel) / stride) + 1;
  const columns = Math.floor((w + 2 * pad - kernel) / stride) + 1;
  const acc = new Float32Array(w * h);
  const counts = new Uint32Array(w * h);
  const buf = new Float32Array(kernel * kernel);
  for (let py = 0; py < rows; py++) {
    const y = py * stride - pad;
    for (let px = 0; px < columns; px++) {
      const x = px * stride - pad;
      const patch = { x0: Math.max(x, 0), x1: Math.min(x + kernel, w), y0: Math.max(y, 0), y1: Math.min(y + kernel, h) };
      const value = patchStat(lum, w, patch, buf, stat);
      addPatch(acc, counts, w, patch, value);
    }
  }
  for (let i = 0; i < acc.length; i++) acc[i] /= counts[i] + 1e-8;
  return acc;
}

function normalizeWeight(weights: Float32Array): void {
  let min = Infinity;
  let max = -Infinity;
  for (const weight of weights) {
    min = Math.min(min, weight);
    max = Math.max(max, weight);
  }
  for (let i = 0; i < weights.length; i++) weights[i] = (weights[i] - min) / (max - min + 1e-8);
}

const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));
function mapWeight(med: number, bright: number, dark: number, mean: number, mapping: WeightMapping): number {
  const contrast = bright + dark;
  const polarity = (med - 0.5) * 10 + (dark - bright) * 3;
  if (mapping === 'contrast_ratio') return sigmoid((med - 0.5) * 10 - (bright - dark) / (contrast + 1e-8) * 3);
  if (mapping === 'contrast_gated') return 0.5 + (sigmoid(polarity) - 0.5) * sigmoid((contrast - mean) * 3);
  return sigmoid(polarity);
}

export function expansionWeight(im: PlanarImage, patchSize: number, mapping: WeightMapping, normalize: WeightNormalize): Float32Array {
  const { w, h } = im;
  const n = w * h;
  const lum = plane(rgbToLab(im), 0).map((l) => l / 100);
  const stride = Math.max(1, Math.floor(patchSize / 2));
  const med = localStat(lum, w, h, patchSize * 2, stride, 'median');
  const min = localStat(lum, w, h, patchSize, stride, 'min');
  const max = localStat(lum, w, h, patchSize, stride, 'max');
  let mean = 0;
  if (mapping === 'contrast_gated') {
    for (let i = 0; i < n; i++) mean += max[i] - min[i];
    mean /= n;
  }
  const weights = new Float32Array(n);
  for (let i = 0; i < n; i++) weights[i] = mapWeight(med[i], max[i] - med[i], med[i] - min[i], mean, mapping);
  if (normalize === 'global') normalizeWeight(weights);
  return weights;
}

// 灰度形态学使用柔边圆盘。卷积和形态学沿用上游零填充。
const SAMPLE_X = Float64Array.of(-0.5, 0.5, -0.5, 0.5, 0, 0, -0.5, 0.5);
const SAMPLE_Y = Float64Array.of(-0.5, -0.5, 0.5, 0.5, -0.5, 0.5, 0, 0);
function diskKernel(radius: number, trim = 0): Float32Array {
  const center = Math.floor(radius) - trim;
  const size = center * 2 + 1;
  const kernel = new Float32Array(size * size);
  for (let i = 0; i < kernel.length; i++) {
    const x = i % size - center;
    const y = Math.floor(i / size) - center;
    let min = Infinity;
    let max = 0;
    for (let j = 0; j < SAMPLE_X.length; j++) {
      const d = Math.hypot(x + SAMPLE_X[j], y + SAMPLE_Y[j]);
      min = Math.min(min, d);
      max = Math.max(max, d);
    }
    if (max <= radius) kernel[i] = 1;
    else if (min <= radius) kernel[i] = (radius - min) / (max - min);
  }
  return kernel;
}

const KERNELS = [diskKernel(1), diskKernel(1.5), diskKernel(2, 1), diskKernel(2.5), diskKernel(3, 1), diskKernel(3.5)];

function morphPlane(source: Float32Array, out: Float32Array, w: number, h: number, kernel: Float32Array, dilate: boolean): void {
  const sign = dilate ? 1 : -1;
  const size = Math.sqrt(kernel.length);
  const radius = Math.floor(size / 2);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let best = -Infinity;
      for (let k = 0; k < kernel.length; k++) {
        const sy = y + Math.floor(k / size) - radius;
        const sx = x + k % size - radius;
        const sample = sy >= 0 && sy < h && sx >= 0 && sx < w ? source[sy * w + sx] : 0;
        best = Math.max(best, sample * sign + (kernel[k] - 1));
      }
      out[y * w + x] = best * sign;
    }
  }
}

function morph(input: PlanarImage, kernel: Float32Array, iterations: number, dilate: boolean): PlanarImage {
  const { w, h } = input;
  let source = input;
  for (let i = 0; i < iterations; i++) {
    const out = planar(w, h);
    for (let ch = 0; ch < 3; ch++) morphPlane(plane(source, ch), plane(out, ch), w, h, kernel, dilate);
    source = out;
  }
  if (dilate) source.data.forEach((v, i) => { source.data[i] = clamp01(v); });
  return source;
}

export function expandOutline(input: PlanarImage, weights: Float32Array, thickness: number): PlanarImage {
  const kernel = KERNELS[thickness - 1];
  const eroded = morph(input, kernel, 1, false);
  const dilated = morph(input, kernel, 1, true);
  const n = weights.length;
  for (let ch = 0; ch < 3; ch++) {
    for (let i = 0; i < n; i++) {
      const j = ch * n + i;
      eroded.data[j] = eroded.data[j] * weights[i] + dilated.data[j] * (1 - weights[i]);
    }
  }
  // 上游合并形态学的开、闭操作：使用同一圆盘腐蚀一次、膨胀两次、腐蚀一次。
  const closeOpenKernel = KERNELS[Math.max(thickness - 1, 1) - 1];
  const first = morph(eroded, closeOpenKernel, 1, false);
  const second = morph(first, closeOpenKernel, 2, true);
  return morph(second, closeOpenKernel, 1, false);
}

function convolve(src: Float32Array, dst: Float32Array, w: number, h: number, kernel: Float64Array): void {
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let k = 0; k < kernel.length; k++) {
        const sy = y + Math.floor(k / 3) - 1;
        const sx = x + k % 3 - 1;
        if (sy >= 0 && sy < h && sx >= 0 && sx < w) sum += kernel[k] * src[sy * w + sx];
      }
      dst[y * w + x] = sum;
    }
  }
}

export function sharpen(input: PlanarImage, mode: SharpenMode, amount: number): PlanarImage {
  if (mode === 'none') return input;
  const unsharp = mode === 'unsharp';
  const side = Math.exp(-0.5);
  const sum = 1 + 2 * side;
  const g = Float64Array.of(side / sum, 1 / sum, side / sum);
  const kernel = unsharp ? Float64Array.from({ length: 9 }, (_, i) => g[Math.floor(i / 3)] * g[i % 3])
    : Float64Array.of(0, -1, 0, -1, 4, -1, 0, -1, 0);
  const out = planar(input.w, input.h);
  for (let ch = 0; ch < 3; ch++) convolve(plane(input, ch), plane(out, ch), input.w, input.h, kernel);
  for (let i = 0; i < out.data.length; i++) {
    const delta = unsharp ? input.data[i] - out.data[i] : out.data[i];
    out.data[i] = clamp01(input.data[i] + amount * (unsharp && Math.abs(delta) < 0.1 ? 0 : delta));
  }
  return out;
}
