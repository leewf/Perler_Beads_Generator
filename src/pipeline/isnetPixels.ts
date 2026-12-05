import type { PixelImage } from './pixels.js';

export const INPUT_SIZE = 1024;
const MAX_INFERENCE_SIDE = 2048;

function sampleAxis(source: number, target: number) {
  const left = new Int32Array(target);
  const right = new Int32Array(target);
  const fraction = new Float32Array(target);
  for (let i = 0; i < target; i += 1) {
    const position = Math.max(0, Math.min(source - 1, (i + 0.5) * source / target - 0.5));
    left[i] = Math.floor(position);
    right[i] = Math.min(source - 1, left[i] + 1);
    fraction[i] = position - left[i];
  }
  return { left, right, fraction };
}

function resizeChannels(source: ArrayLike<number>, sourceWidth: number, sourceHeight: number, width: number, height: number, channels: number) {
  const horizontal = sampleAxis(sourceWidth, width);
  const vertical = sampleAxis(sourceHeight, height);
  const resized = new Float32Array(width * height * channels);
  for (let y = 0; y < height; y += 1) {
    const top = vertical.left[y] * sourceWidth;
    const bottom = vertical.right[y] * sourceWidth;
    const dy = vertical.fraction[y];
    for (let x = 0; x < width; x += 1) {
      const left = horizontal.left[x];
      const right = horizontal.right[x];
      const dx = horizontal.fraction[x];
      const target = (y * width + x) * channels;
      for (let c = 0; c < channels; c += 1) {
        const topLeft = source[(top + left) * channels + c];
        const topRight = source[(top + right) * channels + c];
        const bottomLeft = source[(bottom + left) * channels + c];
        const bottomRight = source[(bottom + right) * channels + c];
        const a = topLeft + (topRight - topLeft) * dx;
        const b = bottomLeft + (bottomRight - bottomLeft) * dx;
        resized[target + c] = a + (b - a) * dy;
      }
    }
  }
  return resized;
}

export function prepareInput(image: PixelImage): Float32Array {
  const { width, height, data } = image;
  const scale = Math.min(1, MAX_INFERENCE_SIDE / Math.max(width, height));
  const scaledWidth = Math.max(1, Math.round(width * scale));
  const scaledHeight = Math.max(1, Math.round(height * scale));
  const scaled = scale < 1 ? resizeChannels(data, width, height, scaledWidth, scaledHeight, 4) : data;
  const rgba = resizeChannels(scaled, scaledWidth, scaledHeight, INPUT_SIZE, INPUT_SIZE, 4);
  const plane = INPUT_SIZE * INPUT_SIZE;
  const input = new Float32Array(plane * 3);
  for (let channel = 0; channel < 3; channel += 1) {
    for (let i = 0; i < plane; i += 1) {
      // 该 ISNet 导出的 RGB 参数为 mean=0.5、std=1.0。
      input[channel * plane + i] = rgba[i * 4 + channel] / 255 - 0.5;
    }
  }
  return input;
}

export function buildMask(values: Float32Array, maskWidth: number, maskHeight: number, width: number, height: number) {
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    if (!Number.isFinite(value)) throw new Error('ISNet 返回了无效蒙版');
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  // rembg 对 sigmoid 输出做逐图 min-max。双线性缩放与线性归一化可交换。
  const cutoff = max > min ? (min + max) / 2 : 0.5;
  const horizontal = sampleAxis(maskWidth, width);
  const vertical = sampleAxis(maskHeight, height);
  const binary = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const top = vertical.left[y] * maskWidth;
    const bottom = vertical.right[y] * maskWidth;
    const dy = vertical.fraction[y];
    for (let x = 0; x < width; x += 1) {
      const left = horizontal.left[x];
      const right = horizontal.right[x];
      const dx = horizontal.fraction[x];
      const a = values[top + left] * (1 - dx) + values[top + right] * dx;
      const b = values[bottom + left] * (1 - dx) + values[bottom + right] * dx;
      binary[y * width + x] = Number(a * (1 - dy) + b * dy >= cutoff);
    }
  }
  return binary;
}

export function applyFeatheredMask(image: PixelImage, mask: Uint8Array): PixelImage {
  const { width, height, data } = image;
  for (let y = 0; y < height; y += 1) {
    const top = Math.max(0, y - 1) * width;
    const row = y * width;
    const bottom = Math.min(height - 1, y + 1) * width;
    for (let x = 0; x < width; x += 1) {
      const left = Math.max(0, x - 1);
      const right = Math.min(width - 1, x + 1);
      // 半径 1px 的二项核，只在蒙版边缘产生半透明像素。
      const weight = mask[top + left] + 2 * mask[top + x] + mask[top + right]
        + 2 * mask[row + left] + 4 * mask[row + x] + 2 * mask[row + right]
        + mask[bottom + left] + 2 * mask[bottom + x] + mask[bottom + right];
      const alpha = (row + x) * 4 + 3;
      data[alpha] = data[alpha] * weight / 16;
    }
  }
  return image;
}
