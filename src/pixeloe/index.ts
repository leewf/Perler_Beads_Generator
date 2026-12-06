// SPDX-License-Identifier: Apache-2.0
// 移植及修改自 KohakuBlueleaf/PixelOE（Copyright 2024 KohakuBlueLeaf）与 sm079/pixeloe-web。
// 来源 https://github.com/KohakuBlueleaf/PixelOE 与 https://github.com/sm079/pixeloe-web

import { matchColor } from './color.js';
import { downscale, type DownscaleMode } from './downscale.js';
import { planar, toPlanar, toRgba, type PixelImage, type PlanarImage } from './image.js';
import { expandOutline, expansionWeight, sharpen, type SharpenMode, type WeightMapping, type WeightNormalize } from './outline.js';
import { quantize, type DitherMode, type QuantMode } from './palette.js';
import { resize, resizeAlpha, resizeForegroundColors, resizeRgbBytes } from './resize.js';

export type { PixelImage, DownscaleMode, SharpenMode, WeightMapping, WeightNormalize, DitherMode, QuantMode };

export interface PixeloeOptions {
  targetWidth: number;
  /** 省略时保持输入宽高比，四舍五入且至少为 1。 */
  targetHeight?: number;
  /** 每格的工作像素边长，pixeloe-web 源码默认为 4。 */
  patchSize?: number;
  /** 上游参数名，和 patchSize 同时传入时以 patchSize 为准。 */
  pixelSize?: number;
  /** 轮廓扩张圆盘档位（0–6），默认 3。设为 0 关闭轮廓扩张。 */
  thickness?: number;
  mode?: DownscaleMode;
  sharpen?: SharpenMode;
  sharpenFactor?: number;
  colorMatch?: boolean;
  weightMapping?: WeightMapping;
  weightNormalize?: WeightNormalize;
  /** 可选的上游调色板大小。默认为 0，交给后续拼豆色卡匹配。 */
  colors?: number;
  quantMode?: QuantMode;
  dither?: DitherMode;
  strictPalette?: boolean;
}

function checkInteger(name: string, value: number, min: number): void {
  if (!Number.isSafeInteger(value) || value < min) throw new RangeError(`${name} 必须是大于或等于 ${min} 的整数`);
}

function quantizationWeights(input: PlanarImage, weights: Float32Array, width: number, height: number): Float32Array {
  const detail = weights.map((v) => Math.abs(v * 2 - 1) * v);
  const result = resize(planar(input.w, input.h, 1, detail), width, height, 'bilinear').data;
  const gamma = Math.sqrt(width * height) / 512;
  return result.map((v) => v ** gamma);
}

/** 执行 PixelOE 像素化，返回目标格尺寸的 RGBA 图像。输入缓冲区保持原样。 */
export function pixeloeDownscale(image: PixelImage, options: PixeloeOptions): PixelImage {
  checkInteger('width', image.width, 1);
  checkInteger('height', image.height, 1);
  if (!(image.data instanceof Uint8ClampedArray) || image.data.length !== image.width * image.height * 4) {
    throw new RangeError('图像 data 必须是与图像尺寸一致的 RGBA Uint8ClampedArray');
  }
  const {
    targetWidth: width, targetHeight: height = Math.max(1, Math.round(width * image.height / image.width)),
    patchSize = options.pixelSize ?? 4, thickness = 3, mode = 'contrast',
    sharpen: sharpenMode = 'none', sharpenFactor = 0.5, colorMatch = true,
    weightMapping = 'current', weightNormalize = 'global',
    colors = 0, quantMode = 'kmeans', dither = 'ordered', strictPalette = false,
  } = options;
  checkInteger('targetWidth', width, 1);
  checkInteger('targetHeight', height, 1);
  checkInteger('patchSize', patchSize, 1);
  checkInteger('thickness', thickness, 0);
  if (thickness > 6) throw new RangeError('thickness 最大为 6');
  checkInteger('colors', colors, 0);
  if (!Number.isFinite(sharpenFactor)) throw new RangeError('sharpenFactor 必须是有限数值');

  const workWidth = width * patchSize;
  const workHeight = height * patchSize;
  checkInteger('工作图像字节数', workWidth * workHeight * 4, 1);
  const alpha = resizeAlpha(image, width, height);
  if (alpha.every((value) => value < 0.5)) return { width, height, data: new Uint8ClampedArray(width * height * 4) };
  const input = alpha.every((value) => value === 255)
    ? toPlanar(resizeRgbBytes(image.data, image.width, image.height, workWidth, workHeight), workWidth, workHeight)
    : resizeForegroundColors(image, workWidth, workHeight);
  const weighted = colors > 0 && !strictPalette && quantMode !== 'kmeans';
  const weights = thickness > 0 || weighted ? expansionWeight(input, patchSize, weightMapping, weightNormalize) : undefined;
  const expanded = thickness > 0 && weights ? expandOutline(input, weights, thickness) : input;
  const sharpened = sharpen(expanded, sharpenMode, sharpenFactor);
  const matched = colorMatch ? matchColor(sharpened, input) : sharpened;
  const down = downscale(matched, patchSize, mode);
  if (colors === 0) return toRgba(down, alpha);

  const paletteWeights = weighted && weights ? quantizationWeights(input, weights, width, height) : undefined;
  const quantized = quantize(down, colors, quantMode, dither, paletteWeights);
  return toRgba(strictPalette ? quantized : matchColor(quantized, down), alpha);
}
