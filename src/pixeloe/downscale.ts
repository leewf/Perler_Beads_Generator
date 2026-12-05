// SPDX-License-Identifier: Apache-2.0
// 移植及修改自 KohakuBlueleaf/PixelOE（Copyright 2024 KohakuBlueLeaf）与 sm079/pixeloe-web。

import { labToRgb, rgbToLab } from './color.js';
import { median, planar, plane, type PlanarImage } from './image.js';
import { resize, type ResizeMode } from './resize.js';

export type DownscaleMode = 'contrast' | 'k_centroid' | ResizeMode;

function gather(src: Float32Array, width: number, x: number, y: number, size: number, buf: Float32Array): void {
  for (let dy = 0; dy < size; dy++) {
    const offset = (y + dy) * width + x;
    for (let dx = 0; dx < size; dx++) buf[dy * size + dx] = src[offset + dx];
  }
}

function chooseLightness(values: Float32Array): number {
  // 上游取行主序展平后 n/2 位置。偶数边长时该位置在中间行左端。
  const middle = values[Math.floor(values.length / 2)];
  let min = Infinity;
  let max = -Infinity;
  let mean = 0;
  for (const value of values) {
    min = Math.min(min, value);
    max = Math.max(max, value);
    mean += value;
  }
  mean /= values.length;
  const med = median(values);
  const brighter = max - med;
  const darker = med - min;
  if (med < mean && brighter > darker) return min;
  if (med > mean && brighter < darker) return max;
  return middle;
}

function contrastDownscale(input: PlanarImage, size: number): PlanarImage {
  const lab = rgbToLab(input);
  const out = planar(input.w / size, input.h / size);
  const n = out.w * out.h;
  const buf = new Float32Array(size * size);
  for (let ch = 0; ch < 3; ch++) {
    const src = plane(lab, ch);
    for (let i = 0; i < n; i++) {
      gather(src, input.w, (i % out.w) * size, Math.floor(i / out.w) * size, size, buf);
      out.data[ch * n + i] = ch === 0 ? chooseLightness(buf) : median(buf);
    }
  }
  return labToRgb(out);
}

function packPatches(im: PlanarImage, ow: number, oh: number, size: number): Float32Array {
  const n = size * size;
  const result = new Float32Array(ow * oh * n * 3);
  const buf = new Float32Array(n);
  for (let ch = 0; ch < 3; ch++) {
    const src = plane(im, ch);
    for (let i = 0; i < ow * oh; i++) {
      gather(src, im.w, (i % ow) * size, Math.floor(i / ow) * size, size, buf);
      for (let j = 0; j < n; j++) result[(i * n + j) * 3 + ch] = buf[j];
    }
  }
  return result;
}

function initCentroids(patches: Float32Array, count: number, size: number): Float32Array {
  const centroids = new Float32Array(count * 6);
  for (let patch = 0; patch < count; patch++) {
    for (let ch = 0; ch < 3; ch++) {
      let min = Infinity;
      let max = -Infinity;
      for (let j = 0; j < size; j++) {
        const v = patches[(patch * size + j) * 3 + ch];
        min = Math.min(min, v);
        max = Math.max(max, v);
      }
      centroids[patch * 6 + ch] = max;
      centroids[patch * 6 + ch + 3] = min;
    }
  }
  return centroids;
}

function distance(r: number, g: number, b: number, centroids: Float32Array, i: number): number {
  return (r - centroids[i]) ** 2 + (g - centroids[i + 1]) ** 2 + (b - centroids[i + 2]) ** 2;
}

function fitCentroids(patches: Float32Array, centroids: Float32Array, counts: Uint32Array, i: number, n: number, sums: Float64Array): number {
  sums.fill(0);
  const end = (i + 1) * n * 3;
  const base = i * 6;
  let second = 0;
  for (let p = i * n * 3; p < end; p += 3) {
    const r = patches[p];
    const g = patches[p + 1];
    const b = patches[p + 2];
    const secondCloser = distance(r, g, b, centroids, base + 3) < distance(r, g, b, centroids, base);
    const c = secondCloser ? 3 : 0;
    second += Number(secondCloser);
    sums[c] += r;
    sums[c + 1] += g;
    sums[c + 2] += b;
  }
  counts[i * 2] = n - second;
  counts[i * 2 + 1] = second;
  let change = 0;
  for (let c = 0; c < 6; c++) {
    const count = counts[i * 2 + Math.floor(c / 3)];
    if (!count) continue;
    const next = sums[c] / count;
    change = Math.max(change, Math.abs(next - centroids[base + c]));
    centroids[base + c] = next;
  }
  return change;
}

function kCentroidDownscale(input: PlanarImage, size: number): PlanarImage {
  const out = planar(input.w / size, input.h / size);
  const p = out.w * out.h;
  const n = size * size;
  const patches = packPatches(input, out.w, out.h, size);
  const centroids = initCentroids(patches, p, n);
  const counts = new Uint32Array(p * 2);
  const sums = new Float64Array(6);
  // 所有块按同一收敛阈值结束，平票时保留第一个质心。
  for (let it = 0; it < 4; it++) {
    let diff = 0;
    for (let i = 0; i < p; i++) diff = Math.max(diff, fitCentroids(patches, centroids, counts, i, n, sums));
    if (diff < 1 / 256) break;
  }
  for (let i = 0; i < p; i++) {
    const j = counts[2 * i + 1] > counts[2 * i] ? 3 : 0;
    for (let ch = 0; ch < 3; ch++) out.data[ch * p + i] = centroids[i * 6 + j + ch];
  }
  return out;
}

export function downscale(input: PlanarImage, size: number, mode: DownscaleMode): PlanarImage {
  if (mode === 'contrast') return contrastDownscale(input, size);
  if (mode === 'k_centroid') return kCentroidDownscale(input, size);
  return resize(input, input.w / size, input.h / size, mode);
}
