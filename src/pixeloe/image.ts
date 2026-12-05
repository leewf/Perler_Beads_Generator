// SPDX-License-Identifier: Apache-2.0
// 移植及修改自 KohakuBlueleaf/PixelOE（Copyright 2024 KohakuBlueLeaf）与 sm079/pixeloe-web。

export interface PixelImage {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

// 内部颜色数据按通道连续排列。RGB 归一化至 [0, 1]，Lab 保持原尺度。
export interface PlanarImage {
  w: number;
  h: number;
  c: number;
  data: Float32Array;
}

export function planar(w: number, h: number, c = 3, data = new Float32Array(w * h * c)): PlanarImage {
  return { w, h, c, data };
}

export function plane(image: PlanarImage, ch: number): Float32Array {
  const n = image.w * image.h;
  return image.data.subarray(ch * n, (ch + 1) * n);
}

export const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));

// 快速选择下中位数，原地重排可复用的缓冲区。
export function median(values: Float32Array): number {
  const k = Math.floor((values.length - 1) / 2);
  let lo = 0;
  let hi = values.length - 1;
  while (lo < hi) {
    const pivot = values[Math.floor((lo + hi) / 2)];
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (values[i] < pivot) i++;
      while (values[j] > pivot) j--;
      if (i > j) break;
      const temp = values[i];
      values[i++] = values[j];
      values[j--] = temp;
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else break;
  }
  return values[k];
}

export function flatten(image: PixelImage): Uint8ClampedArray {
  const { data } = image;
  const rgb = new Uint8ClampedArray(data.length);
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3] / 255;
    for (let ch = 0; ch < 3; ch++) rgb[i + ch] = data[i + ch] * alpha + 255 * (1 - alpha);
    rgb[i + 3] = 255;
  }
  return rgb;
}

export function toPlanar(rgba: Uint8ClampedArray, w: number, h: number): PlanarImage {
  const out = planar(w, h);
  const n = w * h;
  for (let ch = 0; ch < 3; ch++) {
    for (let i = 0; i < n; i++) out.data[ch * n + i] = rgba[i * 4 + ch] / 255;
  }
  return out;
}

export function toRgba(rgb: PlanarImage, alpha: Float32Array): PixelImage {
  const { w: width, h: height } = rgb;
  const n = width * height;
  const data = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    const coverage = Math.round(alpha[i]);
    data[i * 4 + 3] = coverage;
    if (coverage === 0) continue;
    for (let ch = 0; ch < 3; ch++) data[i * 4 + ch] = Math.floor(clamp01(rgb.data[ch * n + i]) * 255);
  }
  return { width, height, data };
}
