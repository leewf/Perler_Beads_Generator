// SPDX-License-Identifier: Apache-2.0
// 移植及修改自 KohakuBlueleaf/PixelOE（Copyright 2024 KohakuBlueLeaf）与 sm079/pixeloe-web。

import { clamp01, planar, plane, type PixelImage, type PlanarImage } from './image.js';

export type ResizeMode = 'lanczos' | 'nearest' | 'bilinear' | 'bicubic' | 'area';
type Taps = { start: number; weights: Float64Array; clamp?: boolean };

function keys(x: number, a: number): number {
  const t = Math.abs(x);
  if (t <= 1) return ((a + 2) * t - (a + 3)) * t * t + 1;
  if (t < 2) return ((a * t - 5 * a) * t + 8 * a) * t - 4 * a;
  return 0;
}

// 与 Pillow 的双三次预缩放一致：缩小时扩大支持区间，并在每一轴后舍入到 8 位。
function preResizeTaps(input: number, output: number): Taps[] {
  const scale = input / output;
  const filterScale = Math.max(scale, 1);
  const support = 2 * filterScale;
  return Array.from({ length: output }, (_, o) => {
    const center = (o + 0.5) * scale;
    const start = Math.max(Math.trunc(center - support + 0.5), 0);
    const end = Math.min(Math.trunc(center + support + 0.5), input);
    const weights = new Float64Array(end - start);
    let sum = 0;
    for (let i = 0; i < weights.length; i++) sum += weights[i] = keys((start + i - center + 0.5) / filterScale, -0.5);
    for (let i = 0; i < weights.length; i++) weights[i] = sum ? weights[i] / sum : 0;
    return { start, weights };
  });
}

function resizeBytesAxis(data: Uint8ClampedArray, w: number, h: number, length: number, horizontal: boolean): Uint8ClampedArray {
  const outW = horizontal ? length : w;
  const outH = horizontal ? h : length;
  const out = new Uint8ClampedArray(outW * outH * 4);
  const table = preResizeTaps(horizontal ? w : h, length);
  const step = horizontal ? 4 : w * 4;
  for (let i = 0; i < outW * outH; i++) {
    const x = i % outW;
    const y = Math.floor(i / outW);
    const { start, weights } = table[horizontal ? x : y];
    const src = (horizontal ? y * w + start : start * w + x) * 4;
    for (let ch = 0; ch < 3; ch++) {
      let sum = 0;
      for (let j = 0; j < weights.length; j++) sum += data[src + j * step + ch] * weights[j];
      out[i * 4 + ch] = Math.round(sum);
    }
    out[i * 4 + 3] = 255;
  }
  return out;
}

export function resizeRgbBytes(data: Uint8ClampedArray, w: number, h: number, ow: number, oh: number): Uint8ClampedArray {
  const horizontal = w === ow ? data : resizeBytesAxis(data, w, h, ow, true);
  return h === oh ? horizontal : resizeBytesAxis(horizontal, ow, h, oh, false);
}

function lanczosTaps(input: number, output: number, o: number): Taps {
  const scale = output / input;
  const center = o / scale;
  const support = scale < 1 ? 4.5 / scale : 3;
  const start = Math.max(0, Math.ceil(center - support + 0.5));
  const end = Math.min(input, Math.ceil(center + support + 0.5));
  const weights = new Float64Array(end - start);
  let sum = 0;
  for (let i = 0; i < weights.length; i++) {
    const distance = start + i - center;
    if (Math.abs(distance) >= 3) continue;
    const x = Math.PI * distance;
    weights[i] = Math.abs(distance) < 1e-7 ? 1 : Math.sin(x) * Math.sin(x / 3) / (x * x / 3);
    sum += weights[i];
  }
  for (let i = 0; i < weights.length; i++) {
    const weight = weights[i] / (sum + 1e-7);
    weights[i] = Math.abs(weight) > 1e-7 ? weight : 0;
  }
  return { start, weights };
}

function makeTaps(input: number, output: number, o: number, mode: ResizeMode): Taps {
  if (mode === 'lanczos') return lanczosTaps(input, output, o);
  if (mode === 'nearest') return { start: Math.floor(o * input / output), weights: Float64Array.of(1) };
  if (mode === 'area') {
    const start = Math.floor(o * input / output);
    const count = Math.ceil((o + 1) * input / output) - start;
    return { start, weights: new Float64Array(count).fill(1 / count) };
  }
  const position = (o + 0.5) * input / output - 0.5;
  if (mode === 'bilinear') {
    const start = Math.max(0, Math.floor(position));
    if (start === input - 1) return { start, weights: Float64Array.of(1) };
    const t = Math.max(0, position) - start;
    return { start, weights: Float64Array.of(1 - t, t) };
  }
  const start = Math.floor(position);
  const t = position - start;
  const weights = Float64Array.of(keys(t + 1, -0.75), keys(t, -0.75), keys(1 - t, -0.75), keys(2 - t, -0.75));
  return { start: start - 1, weights, clamp: true };
}

function resizePlane(src: Float32Array, dst: Float32Array, w: number, ow: number, table: Taps[], length: number, horizontal: boolean): void {
  for (let i = 0; i < dst.length; i++) {
    const x = i % ow;
    const y = Math.floor(i / ow);
    const { start, weights, clamp } = table[horizontal ? x : y];
    let sum = 0;
    for (let j = 0; j < weights.length; j++) {
      const p = clamp ? Math.max(0, Math.min(start + j, length - 1)) : start + j;
      sum += weights[j] * src[horizontal ? y * w + p : p * w + x];
    }
    dst[i] = sum;
  }
}

function resizeAxis(im: PlanarImage, output: number, mode: ResizeMode, horizontal: boolean): PlanarImage {
  const input = horizontal ? im.w : im.h;
  if (mode === 'lanczos' && input === output) return im;
  const out = planar(horizontal ? output : im.w, horizontal ? im.h : output, im.c);
  const table = Array.from({ length: output }, (_, o) => makeTaps(input, output, o, mode));
  for (let ch = 0; ch < im.c; ch++) resizePlane(plane(im, ch), plane(out, ch), im.w, out.w, table, input, horizontal);
  return out;
}

export function resize(im: PlanarImage, w: number, h: number, mode: ResizeMode): PlanarImage {
  const out = resizeAxis(resizeAxis(im, h, mode, false), w, mode, true);
  if (mode === 'lanczos' && out !== im) out.data.forEach((v, i) => { out.data[i] = clamp01(v); });
  return out;
}

// 直接计算每格在源图中的面积覆盖率。透明度不参与 Lab 或形态学操作。
function coverageTaps(input: number, output: number, o: number): Taps {
  const lo = o * input / output;
  const hi = (o + 1) * input / output;
  const start = Math.floor(lo);
  const weights = new Float64Array(Math.ceil(hi) - start);
  for (let i = 0; i < weights.length; i++) {
    const p = start + i;
    weights[i] = (Math.min(hi, p + 1) - Math.max(lo, p)) / (hi - lo);
  }
  return { start, weights };
}

function coverageResampler(width: number, height: number, w: number, h: number) {
  const temp = new Float32Array(width * h);
  const rows = Array.from({ length: h }, (_, o) => coverageTaps(height, h, o));
  const columns = Array.from({ length: w }, (_, o) => coverageTaps(width, w, o));
  return (source: Float32Array, target: Float32Array): void => {
    resizePlane(source, temp, width, width, rows, height, false);
    resizePlane(temp, target, width, w, columns, width, true);
  };
}

export function resizeAlpha(image: PixelImage, w: number, h: number): Float32Array {
  const out = new Float32Array(w * h);
  const data = image.data;
  let allOpaque = true;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] === 255) continue;
    allOpaque = false;
    break;
  }
  if (allOpaque) return out.fill(255);
  const src = new Float32Array(image.width * image.height);
  for (let i = 0; i < src.length; i++) src[i] = data[i * 4 + 3];
  coverageResampler(image.width, image.height, w, h)(src, out);
  return out;
}

/** 预乘后做面积采样，再为下游 RGB 算法延展可见颜色，避免把透明区当作白底。 */
export function resizeForegroundColors(image: PixelImage, w: number, h: number): PlanarImage {
  const { data, width, height } = image;
  const filtered = planar(w, h);
  const n = w * h;
  const coverage = new Float32Array(n);
  const source = new Float32Array(width * height);
  const resample = coverageResampler(width, height, w, h);
  for (let i = 0; i < source.length; i++) source[i] = data[i * 4 + 3];
  resample(source, coverage);
  for (let ch = 0; ch < 3; ch++) {
    const result = plane(filtered, ch);
    for (let i = 0; i < source.length; i++) source[i] = data[i * 4 + ch] * data[i * 4 + 3] / 255;
    resample(source, result);
    for (let i = 0; i < n; i++) if (coverage[i] > 0) result[i] /= coverage[i];
  }
  extendForegroundColors(filtered, coverage);
  return filtered;
}

function extendForegroundColors(image: PlanarImage, coverage: Float32Array): void {
  const { w, h, data } = image;
  const n = w * h;
  const queue = new Uint32Array(n);
  let end = 0;
  for (let i = 0; i < n; i++) if (coverage[i] > 0) queue[end++] = i;
  const visit = (target: number, source: number) => {
    if (coverage[target] > 0) return;
    coverage[target] = 1;
    queue[end++] = target;
    for (let ch = 0; ch < 3; ch++) data[ch * n + target] = data[ch * n + source];
  };
  // 多起点广度优先遍历只修改 RGB 工作图。格 alpha 始终使用原蒙版的面积积分。
  for (let head = 0; head < end; head++) {
    const i = queue[head];
    const x = i % w;
    if (x > 0) visit(i - 1, i);
    if (x + 1 < w) visit(i + 1, i);
    if (i >= w) visit(i - w, i);
    if (i < n - w) visit(i + w, i);
  }
}
