// SPDX-License-Identifier: Apache-2.0
// 移植及修改自 KohakuBlueleaf/PixelOE（Copyright 2024 KohakuBlueLeaf）与 sm079/pixeloe-web。

import { clamp01, planar, plane, type PlanarImage } from './image.js';

const srgbToLinear = (v: number): number => v > 0.04045 ? ((v + 0.055) / 1.055) ** 2.4 : v / 12.92;
const linearToSrgb = (v: number): number => v > 0.0031308 ? 1.055 * v ** (1 / 2.4) - 0.055 : v * 12.92;
const labF = (t: number): number => t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
const inverseLabF = (t: number): number => t * t * t > 0.008856 ? t * t * t : (t - 16 / 116) / 7.787;

export function rgbToLab(im: PlanarImage): PlanarImage {
  const n = im.w * im.h;
  const out = planar(im.w, im.h);
  for (let i = 0; i < n; i++) {
    const r = srgbToLinear(clamp01(im.data[i]));
    const g = srgbToLinear(clamp01(im.data[n + i]));
    const b = srgbToLinear(clamp01(im.data[2 * n + i]));
    const fx = labF((0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047);
    const fy = labF(0.2126729 * r + 0.7151522 * g + 0.072175 * b);
    const fz = labF((0.0193339 * r + 0.119192 * g + 0.9503041 * b) / 1.08883);
    out.data[i] = 116 * fy - 16;
    out.data[n + i] = 500 * (fx - fy);
    out.data[2 * n + i] = 200 * (fy - fz);
  }
  return out;
}

export function labToRgb(lab: PlanarImage): PlanarImage {
  const n = lab.w * lab.h;
  const out = planar(lab.w, lab.h);
  for (let i = 0; i < n; i++) {
    const l = lab.data[i];
    const fy = (l + 16) / 116;
    const x = inverseLabF(lab.data[n + i] / 500 + fy) * 0.95047;
    const y = l > 7.9996 ? fy * fy * fy : l / 903.3;
    const z = inverseLabF(fy - lab.data[2 * n + i] / 200) * 1.08883;
    out.data[i] = clamp01(linearToSrgb(3.2404542 * x - 1.5371385 * y - 0.4985314 * z));
    out.data[n + i] = clamp01(linearToSrgb(-0.969266 * x + 1.8760108 * y + 0.041556 * z));
    out.data[2 * n + i] = clamp01(linearToSrgb(0.0556434 * x - 0.2040259 * y + 1.0572252 * z));
  }
  return out;
}

function meanStd(values: Float32Array): [number, number] {
  let mean = 0;
  for (const value of values) mean += value;
  mean /= values.length;
  let squares = 0;
  for (const value of values) squares += (value - mean) ** 2;
  return [mean, Math.sqrt(squares / (values.length - 1))];
}

function paddingIndex(i: number, size: number, reflect: boolean): number {
  if (!reflect) return Math.max(0, Math.min(i, size - 1));
  if (i < 0) return -i;
  return i < size ? i : 2 * (size - 1) - i;
}

function gaussianKernel(radius: number): Float32Array {
  let sum = 0;
  const kernel = new Float32Array(radius + 1);
  for (let i = -radius; i <= radius; i++) sum += Math.exp(-(i * i) / (2 * radius * radius));
  for (let i = 0; i <= radius; i++) kernel[i] = Math.exp(-(i * i) / (2 * radius * radius)) / sum;
  return kernel;
}

function blurRows(src: Float32Array, dst: Float32Array, w: number, h: number, k: Float32Array, reflect: boolean): void {
  const radius = k.length - 1;
  const row = new Float32Array(w + 2 * radius);
  for (let y = 0; y < h; y++) {
    const base = y * w;
    for (let i = 0; i < row.length; i++) row[i] = src[base + paddingIndex(i - radius, w, reflect)];
    for (let x = 0; x < w; x++) {
      const cx = x + radius;
      let sum = k[0] * row[cx];
      for (let t = 1; t <= radius; t++) sum += k[t] * (row[cx - t] + row[cx + t]);
      dst[base + x] = sum;
    }
  }
}

function blurColumns(src: Float32Array, dst: Float32Array, w: number, h: number, k: Float32Array, reflect: boolean): void {
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) dst[o + x] = k[0] * src[o + x];
    for (let t = 1; t < k.length; t++) {
      const a = paddingIndex(y - t, h, reflect) * w;
      const b = paddingIndex(y + t, h, reflect) * w;
      for (let x = 0; x < w; x++) dst[o + x] += k[t] * (src[a + x] + src[b + x]);
    }
  }
}

function lowFrequencies(input: PlanarImage): PlanarImage {
  const { w, h } = input;
  const temp = new Float32Array(w * h);
  let current = input;
  // 上游五层高斯模糊使用 2、4、8、16、32 像素半径。
  for (let radius = 2; radius <= 32; radius *= 2) {
    const out = planar(w, h);
    const kernel = gaussianKernel(radius);
    const reflect = w > radius && h > radius;
    for (let ch = 0; ch < 3; ch++) {
      blurRows(plane(current, ch), temp, w, h, kernel, reflect);
      blurColumns(temp, plane(out, ch), w, h, kernel, reflect);
    }
    current = out;
  }
  return current;
}

export function matchColor(source: PlanarImage, target: PlanarImage): PlanarImage {
  const sourceLab = rgbToLab(source);
  const [sm, ss] = meanStd(sourceLab.data);
  const [tm, ts] = meanStd(rgbToLab(target).data);
  // 上游使用整个 Lab 张量的统计量。零方差时用目标均值避免除零。
  for (let i = 0; i < sourceLab.data.length; i++) {
    sourceLab.data[i] = ss > 0 ? ((sourceLab.data[i] - sm) / ss) * ts + tm : tm;
  }
  const rgb = labToRgb(sourceLab);
  const sourceLow = lowFrequencies(rgb).data;
  const targetLow = lowFrequencies(target).data;
  // 小波各层的高频差分可抵消为原值减去最终低频。
  for (let i = 0; i < rgb.data.length; i++) rgb.data[i] += targetLow[i] - sourceLow[i];
  return rgb;
}
