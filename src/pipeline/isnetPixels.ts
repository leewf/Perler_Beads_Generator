import type { PixelImage } from './pixels.js';

// 浏览器和 Node 共用该 RGBA 后处理。
export { refineAlphaMatte as applyAlphaMatte } from './alphaMatting.js';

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

function checkedPixelCount(width: number, height: number): number {
  const count = width * height;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || !Number.isSafeInteger(count)) {
    throw new RangeError('图像和蒙版的宽高必须为正整数，像素数必须在有效范围内。');
  }
  return count;
}

export function buildMask(values: Float32Array, maskWidth: number, maskHeight: number, width: number, height: number): Float32Array {
  if (checkedPixelCount(maskWidth, maskHeight) !== values.length) throw new RangeError('ISNet 蒙版长度与尺寸不匹配。');
  checkedPixelCount(width, height);
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    if (!Number.isFinite(value)) throw new Error('ISNet 返回了无效蒙版');
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  // 仅在有明显前、背景信号的场景沿用 rembg 的逐图归一化，避免低对比蒙版被拉满。
  const normalize = min < 0.3 && max > 0.7;
  const mask = resizeChannels(values, maskWidth, maskHeight, width, height, 1);
  for (let i = 0; i < mask.length; i++) {
    const value = normalize ? (mask[i] - min) / (max - min) : mask[i];
    mask[i] = Math.max(0, Math.min(1, value));
  }
  return mask;
}
