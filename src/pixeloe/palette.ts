// SPDX-License-Identifier: Apache-2.0
// 移植及修改自 KohakuBlueleaf/PixelOE（Copyright 2024 KohakuBlueLeaf）与 sm079/pixeloe-web。

import { planar, type PlanarImage } from './image.js';

export type QuantMode = 'kmeans' | 'weighted-kmeans' | 'repeat-kmeans';
export type DitherMode = 'none' | 'ordered' | 'error_diffusion';

function initialCentroids(im: PlanarImage, count: number): Float32Array {
  const n = im.w * im.h;
  const min = new Float64Array(3).fill(Infinity);
  const max = new Float64Array(3).fill(-Infinity);
  for (let ch = 0; ch < 3; ch++) {
    for (let i = 0; i < n; i++) {
      min[ch] = Math.min(min[ch], im.data[ch * n + i]);
      max[ch] = Math.max(max[ch], im.data[ch * n + i]);
    }
  }
  const centroids = new Float32Array(count * 3);
  const base = count >= 8 ? Math.floor(count / 4) : 0;
  const rampCount = count - 3 * base;
  for (let i = 0; i < count; i++) {
    const j = i - 3 * base;
    const ramp = j < 0 ? (Math.floor(i / 3) + 1) / base : j / Math.max(1, rampCount - 1);
    for (let ch = 0; ch < 3; ch++) {
      const t = j >= 0 || ch === i % 3 ? ramp : 0;
      centroids[i * 3 + ch] = t * min[ch] + (1 - t) * max[ch];
    }
  }
  return centroids;
}

function repeatTable(weights: Float32Array): Uint32Array {
  const n = weights.length;
  const extra = n * 3;
  let sum = 0;
  for (const weight of weights) sum += Math.max(weight, 1e-8);
  const counts = new Uint32Array(n);
  const remainders = new Float64Array(n);
  let used = 0;
  for (let i = 0; i < n; i++) {
    const exact = Math.max(weights[i], 1e-8) / sum * extra;
    const floor = Math.floor(exact);
    counts[i] = 1 + floor;
    remainders[i] = exact - floor;
    used += floor;
  }
  const order = Uint32Array.from({ length: n }, (_, i) => i).sort((a, b) => remainders[b] - remainders[a] || a - b);
  for (let i = 0; i < extra - used; i++) counts[order[i]]++;
  return counts;
}

function distance(palette: Float32Array, j: number, r: number, g: number, b: number): number {
  return (r - palette[j * 3]) ** 2 + (g - palette[j * 3 + 1]) ** 2 + (b - palette[j * 3 + 2]) ** 2;
}

function nearest(palette: Float32Array, r: number, g: number, b: number): number {
  let best = 0;
  let min = Infinity;
  for (let j = 0; j < palette.length / 3; j++) {
    const d = distance(palette, j, r, g, b);
    if (d >= min) continue;
    min = d;
    best = j;
  }
  return best;
}

function accumulate(im: PlanarImage, palette: Float32Array, sums: Float64Array, totals: Float64Array,
  counts?: Uint32Array, weights?: Float32Array): void {
  const n = im.w * im.h;
  for (let i = 0; i < n; i++) {
    const r = im.data[i];
    const g = im.data[n + i];
    const b = im.data[2 * n + i];
    // 正权重缩放同一像素的所有距离，因此不会改变其最近质心。
    const j = weights?.[i] === 0 ? 0 : nearest(palette, r, g, b);
    const count = counts?.[i] ?? 1;
    sums[j * 3] += r * count;
    sums[j * 3 + 1] += g * count;
    sums[j * 3 + 2] += b * count;
    totals[j] += count;
  }
}

function kmeans(im: PlanarImage, count: number, repeat: boolean, weights?: Float32Array): Float32Array {
  const palette = initialCentroids(im, count);
  const counts = repeat && weights ? repeatTable(weights) : undefined;
  const sums = new Float64Array(count * 3);
  const totals = new Float64Array(count);
  for (let iter = 0; iter < 2 * Math.floor(Math.sqrt(count)); iter++) {
    sums.fill(0);
    totals.fill(0);
    accumulate(im, palette, sums, totals, counts, repeat ? undefined : weights);
    let diff = 0;
    for (let j = 0; j < palette.length; j++) {
      const total = totals[Math.floor(j / 3)];
      if (total === 0) continue;
      const next = sums[j] / total;
      diff = Math.max(diff, Math.abs(next - palette[j]));
      palette[j] = next;
    }
    if (diff < 1 / 256) break;
  }
  return palette;
}

function bayerMatrix(): Float32Array {
  let matrix = Float32Array.of(0, 2, 3, 1);
  const quad = Uint8Array.of(0, 2, 3, 1);
  for (let size = 4; size <= 8; size *= 2) {
    const next = new Float32Array(size * size);
    const half = size / 2;
    for (let i = 0; i < next.length; i++) {
      const x = i % size;
      const y = Math.floor(i / size);
      next[i] = 4 * matrix[(y % half) * half + (x % half)] + quad[2 * Math.floor(y / half) + Math.floor(x / half)];
    }
    matrix = next;
  }
  return matrix.map((value) => value / 64);
}

const BAYER = bayerMatrix();
function orderedNearest(palette: Float32Array, r: number, g: number, b: number, threshold: number): number {
  let first = 0;
  let second = 0;
  let firstDist = Infinity;
  let secondDist = Infinity;
  for (let j = 0; j < palette.length / 3; j++) {
    const d = distance(palette, j, r, g, b);
    if (d < firstDist) {
      second = first;
      secondDist = firstDist;
      first = j;
      firstDist = d;
    } else if (d < secondDist) {
      second = j;
      secondDist = d;
    }
  }
  return threshold > firstDist / (firstDist + secondDist + 1e-6) ? first : second;
}

function mapPalette(im: PlanarImage, palette: Float32Array, ordered: boolean): PlanarImage {
  const n = im.w * im.h;
  const out = planar(im.w, im.h);
  for (let i = 0; i < n; i++) {
    const r = im.data[i];
    const g = im.data[n + i];
    const b = im.data[2 * n + i];
    const threshold = BAYER[(Math.floor(i / im.w) % 8) * 8 + ((i % im.w) % 8)];
    const j = ordered ? orderedNearest(palette, r, g, b, threshold) : nearest(palette, r, g, b);
    for (let ch = 0; ch < 3; ch++) out.data[ch * n + i] = palette[j * 3 + ch];
  }
  return out;
}

function rowErrors(im: PlanarImage, palette: Float32Array, y: number, errors: Float32Array): void {
  const { w, h, data } = im;
  const n = w * h;
  for (let i = 0; i < w * 3; i++) {
    const p = y * w + i;
    const j = nearest(palette, data[p], data[n + p], data[2 * n + p]);
    for (let ch = 0; ch < 3; ch++) errors[ch * 3 * w + i] = data[ch * n + p] - palette[j * 3 + ch];
  }
}

function updateErrors(im: PlanarImage, y: number, errors: Float32Array): void {
  const { w, h, data } = im;
  const n = w * h;
  for (let ch = 0; ch < 3; ch++) {
    for (let row = 1; row <= 2; row++) {
      const cur = (ch * 3 + row) * w;
      const dst = ch * n + (y + row) * w;
      for (let x = 0; x < w; x++) {
        const l = x === 0 ? Math.min(1, w - 1) : x - 1;
        const r = x === w - 1 ? Math.max(0, w - 2) : x + 1;
        const sum = 7 * errors[cur - w + r] + 3 * errors[cur + l] + 5 * errors[cur + x] + errors[cur + r];
        data[dst + x] += Math.fround(sum / 16);
      }
    }
  }
}

function diffuse(im: PlanarImage, palette: Float32Array): PlanarImage {
  const out = planar(im.w, im.h, 3, im.data.slice());
  const errors = new Float32Array(im.w * 9);
  // 每次从当前三行计算误差，然后同时更新其中的后两行。
  for (let y = 0; y + 2 < im.h; y += 2) {
    rowErrors(out, palette, y, errors);
    updateErrors(out, y, errors);
  }
  return out;
}

export function quantize(im: PlanarImage, count: number, mode: QuantMode, dither: DitherMode, weights?: Float32Array): PlanarImage {
  const palette = kmeans(im, count, mode === 'repeat-kmeans', weights);
  const input = dither === 'error_diffusion' ? diffuse(im, palette) : im;
  return mapPalette(input, palette, dither === 'ordered');
}
