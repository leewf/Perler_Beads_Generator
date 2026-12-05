import { adjustColor, bilateralFilter, edgeOverlay, medianFilter, posterize, unsharpMask } from './filters.js';
import type { PixelImage } from './pixels.js';

/** 采样前的写实增强。轻量锐化提升细节，再微调饱和度和对比度。 */
export function stylizeRealistic(image: PixelImage): PixelImage {
  const sharpened = unsharpMask(image, 0.4);
  return adjustColor(sharpened, { saturation: 1.15, contrast: 1.08 });
}

/** 采样前的确定性二次元风格。先平滑色块，再压缩色阶，最后加深明显轮廓。 */
export function stylizeAnime(image: PixelImage): PixelImage {
  // 两轮 5×5 双边滤波使用空间标准差 2、色差标准差 25，平滑小幅色差并保留动漫样图的深色轮廓。
  const smoothed = bilateralFilter(bilateralFilter(image));
  // 六阶量化保留了动漫样图的七个色块颜色，并将复杂背景压缩至 69 色。
  const flattened = posterize(smoothed, 6);
  // 样图上将阈值从 152 提到 176，大幅减少复杂背景渐变的描边，同时保留多数主体轮廓。
  // 高于阈值的像素混入 60% 黑色，让描边清楚且保留底色。
  return edgeOverlay(flattened, 176, 0.6);
}

/** 采样前的可选像素降噪。关闭时直接透传，轻档去除孤立噪点，强档额外平滑并保边。 */
export function denoise(image: PixelImage, level: 0 | 1 | 2): PixelImage {
  if (level === 0) return image;
  const filtered = medianFilter(image, 1);
  return level === 2 ? bilateralFilter(filtered) : filtered;
}
