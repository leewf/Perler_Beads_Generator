import type { PixelImage } from './pixels.js';

let spatialKernel: { radius: number; sigma: number; weights: Float64Array } | undefined;

function copyImage(image: PixelImage): PixelImage {
  if (!image || !(image.data instanceof Uint8ClampedArray)) {
    throw new TypeError('滤镜需要有效的 RGBA 像素数据。');
  }
  const { width, height, data } = image;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      width < 0 || height < 0 || data.length !== width * height * 4) {
    throw new RangeError('图像的 RGBA 数据长度必须与宽高匹配。');
  }
  return { width, height, data: data.slice() };
}

function checkRadius(radius: number): void {
  if (!Number.isSafeInteger(radius) || radius < 0) {
    throw new RangeError('滤镜半径必须是非负整数。');
  }
}

// 镜像时不重复端点，例如四列图像的索引 -1、4 分别映射到 1、2。
function mirrorIndices(length: number, radius: number): Uint32Array {
  const indices = new Uint32Array(length + 2 * radius);
  if (length <= 1) return indices;
  const period = 2 * (length - 1);
  for (let index = 0; index < indices.length; index += 1) {
    const position = ((index - radius) % period + period) % period;
    indices[index] = Math.min(position, period - position);
  }
  return indices;
}

function medianAt(
  image: PixelImage,
  x: number,
  y: number,
  channel: number,
  columns: Uint32Array,
  rows: Uint32Array,
  samples: Uint8Array,
  size: number,
): number {
  for (let dy = 0; dy < size; dy += 1) {
    const rowStart = rows[y + dy] * image.width;
    for (let dx = 0; dx < size; dx += 1) {
      samples[dy * size + dx] = image.data[(rowStart + columns[x + dx]) * 4 + channel];
    }
  }
  samples.sort();
  return samples[samples.length >>> 1];
}

/** 像素降噪的第一步。对 RGB 各通道独立取 3×3 或 5×5 邻域中值，以去除椒盐噪点。 */
export function medianFilter(image: PixelImage, radius: number): PixelImage {
  const output = copyImage(image);
  checkRadius(radius);
  if (radius === 0 || image.data.length <= 4) return output;
  const { width, height } = image;
  const size = 2 * radius + 1;
  const columns = mirrorIndices(width, radius);
  const rows = mirrorIndices(height, radius);
  const samples = new Uint8Array(size * size);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      for (let channel = 0; channel < 3; channel += 1) {
        output.data[offset + channel] = medianAt(image, x, y, channel, columns, rows, samples, size);
      }
    }
  }
  return output;
}

function getSpatialWeights(radius: number, sigma: number): Float64Array {
  if (spatialKernel?.radius === radius && spatialKernel.sigma === sigma) {
    return spatialKernel.weights;
  }
  const size = 2 * radius + 1;
  const weights = new Float64Array(size * size);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      weights[y * size + x] = Math.exp(-0.5 * (((x - radius) / sigma) ** 2 + ((y - radius) / sigma) ** 2));
    }
  }
  spatialKernel = { radius, sigma, weights };
  return weights;
}

function bilateralAt(
  output: PixelImage,
  image: PixelImage,
  x: number,
  y: number,
  columns: Uint32Array,
  rows: Uint32Array,
  weights: Float64Array,
  size: number,
  inverseSigma: number,
): void {
  const { width, data } = image;
  const offset = (y * width + x) * 4;
  const centerRed = data[offset];
  const centerGreen = data[offset + 1];
  const centerBlue = data[offset + 2];
  let red = 0;
  let green = 0;
  let blue = 0;
  let total = 0;
  for (let dy = 0; dy < size; dy += 1) {
    const rowStart = rows[y + dy] * width;
    for (let dx = 0; dx < size; dx += 1) {
      const sample = (rowStart + columns[x + dx]) * 4;
      const deltaRed = data[sample] - centerRed;
      const deltaGreen = data[sample + 1] - centerGreen;
      const deltaBlue = data[sample + 2] - centerBlue;
      const distance = deltaRed * deltaRed + deltaGreen * deltaGreen + deltaBlue * deltaBlue;
      // 极小的 sigma 可能使倒数溢出，同色像素仍然具有完整的空间权重。
      const colorWeight = distance === 0 ? 1 : Math.exp(-distance * inverseSigma);
      const weight = weights[dy * size + dx] * colorWeight;
      red += data[sample] * weight;
      green += data[sample + 1] * weight;
      blue += data[sample + 2] * weight;
      total += weight;
    }
  }
  output.data[offset] = red / total;
  output.data[offset + 1] = green / total;
  output.data[offset + 2] = blue / total;
}

/** 用于强降噪和二次元平涂。以空间距离及 RGB 色差加权，在平滑邻域时保留明显轮廓。 */
export function bilateralFilter(image: PixelImage, radius = 2, sigmaSpace = 2, sigmaColor = 25): PixelImage {
  const output = copyImage(image);
  checkRadius(radius);
  if (!Number.isFinite(sigmaSpace) || sigmaSpace <= 0 || !Number.isFinite(sigmaColor) || sigmaColor <= 0) {
    throw new RangeError('双边滤波的空间和颜色标准差必须是有限正数。');
  }
  if (radius === 0 || image.data.length <= 4) return output;
  const { width, height } = image;
  const size = 2 * radius + 1;
  const columns = mirrorIndices(width, radius);
  const rows = mirrorIndices(height, radius);
  const weights = getSpatialWeights(radius, sigmaSpace);
  const inverseSigma = 0.5 / (sigmaColor * sigmaColor);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      bilateralAt(output, image, x, y, columns, rows, weights, size, inverseSigma);
    }
  }
  return output;
}

function gaussianKernel(radius: number): Float64Array {
  const weights = new Float64Array(2 * radius + 1);
  const sigma = radius / 2;
  let total = 0;
  for (let index = 0; index < weights.length; index += 1) {
    weights[index] = Math.exp(-0.5 * (((index - radius) / sigma) ** 2));
    total += weights[index];
  }
  return weights.map((weight) => weight / total);
}

function horizontalBlur(image: PixelImage, kernel: Float64Array, columns: Uint32Array): Float32Array {
  const { width, height, data } = image;
  const blurred = new Float32Array(width * height * 3);
  for (let rowStart = 0; rowStart < width * height; rowStart += width) {
    for (let x = 0; x < width; x += 1) {
      const offset = (rowStart + x) * 3;
      let red = 0;
      let green = 0;
      let blue = 0;
      for (let index = 0; index < kernel.length; index += 1) {
        const sample = (rowStart + columns[x + index]) * 4;
        const weight = kernel[index];
        red += data[sample] * weight;
        green += data[sample + 1] * weight;
        blue += data[sample + 2] * weight;
      }
      blurred[offset] = red;
      blurred[offset + 1] = green;
      blurred[offset + 2] = blue;
    }
  }
  return blurred;
}

function sharpenRow(
  result: Uint8ClampedArray,
  blurred: Float32Array,
  width: number,
  y: number,
  rows: Uint32Array,
  kernel: Float64Array,
  amount: number,
): void {
  for (let x = 0; x < width; x += 1) {
    const offset = (y * width + x) * 4;
    for (let channel = 0; channel < 3; channel += 1) {
      let smooth = 0;
      for (let index = 0; index < kernel.length; index += 1) {
        const sample = (rows[y + index] * width + x) * 3 + channel;
        smooth += blurred[sample] * kernel[index];
      }
      const original = result[offset + channel];
      result[offset + channel] = original + amount * (original - smooth);
    }
  }
}

/** 写实增强的第一步。将可分离高斯模糊的残差加回原图，由目标数组限制 RGB 范围。 */
export function unsharpMask(image: PixelImage, amount = 0.5, radius = 2): PixelImage {
  const output = copyImage(image);
  checkRadius(radius);
  if (!Number.isFinite(amount) || amount < 0) throw new RangeError('锐化量必须是有限非负数。');
  if (amount === 0 || radius === 0 || image.data.length <= 4) return output;
  const { width, height } = image;
  const kernel = gaussianKernel(radius);
  const blurred = horizontalBlur(image, kernel, mirrorIndices(width, radius));
  const rows = mirrorIndices(height, radius);
  for (let y = 0; y < height; y += 1) {
    sharpenRow(output.data, blurred, width, y, rows, kernel, amount);
  }
  return output;
}

function luma(red: number, green: number, blue: number): number {
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/** 写实增强的调色步骤。围绕 Rec.709 亮度插值饱和度，围绕 128 拉伸对比度，再叠加亮度。 */
export function adjustColor(
  image: PixelImage,
  options: { saturation?: number; contrast?: number; brightness?: number } = {},
): PixelImage {
  const output = copyImage(image);
  const { saturation = 1, contrast = 1, brightness = 0 } = options ?? {};
  if (![saturation, contrast, brightness].every(Number.isFinite) || saturation < 0 || contrast < 0) {
    throw new RangeError('调色参数必须是有限数，饱和度和对比度必须非负。');
  }
  const { data } = image;
  for (let offset = 0; offset < data.length; offset += 4) {
    const gray = luma(data[offset], data[offset + 1], data[offset + 2]);
    for (let channel = 0; channel < 3; channel += 1) {
      const saturated = gray + (data[offset + channel] - gray) * saturation;
      output.data[offset + channel] = (saturated - 128) * contrast + 128 + brightness;
    }
  }
  return output;
}

/** 二次元平涂的粗量化步骤。每个 RGB 通道映射到最接近的等距色阶，保留黑白端点。 */
export function posterize(image: PixelImage, levels: number): PixelImage {
  const output = copyImage(image);
  if (!Number.isInteger(levels) || levels < 2 || levels > 256) {
    throw new RangeError('色阶数必须是 2 到 256 之间的整数。');
  }
  const scale = levels - 1;
  const palette = new Uint8ClampedArray(256);
  for (let value = 0; value < palette.length; value += 1) {
    palette[value] = Math.round(value / 255 * scale) / scale * 255;
  }
  for (let offset = 0; offset < output.data.length; offset += 4) {
    output.data[offset] = palette[output.data[offset]];
    output.data[offset + 1] = palette[output.data[offset + 1]];
    output.data[offset + 2] = palette[output.data[offset + 2]];
  }
  return output;
}

function sobelMagnitude(
  gray: Float32Array,
  width: number,
  columns: Uint32Array,
  rows: Uint32Array,
  x: number,
  y: number,
): number {
  const left = columns[x];
  const center = columns[x + 1];
  const right = columns[x + 2];
  const top = rows[y] * width;
  const middle = rows[y + 1] * width;
  const bottom = rows[y + 2] * width;
  const gx = gray[top + right] - gray[top + left] + 2 * (gray[middle + right] - gray[middle + left]) +
    gray[bottom + right] - gray[bottom + left];
  const gy = gray[bottom + left] - gray[top + left] + 2 * (gray[bottom + center] - gray[top + center]) +
    gray[bottom + right] - gray[top + right];
  return Math.sqrt(gx * gx + gy * gy);
}

/** 二次元描边的末步。对达到阈值的灰度 Sobel 梯度像素按指定比例混入黑色。 */
export function edgeOverlay(image: PixelImage, threshold: number, strength: number): PixelImage {
  const output = copyImage(image);
  if (!Number.isFinite(threshold) || threshold < 0 || !Number.isFinite(strength) || strength < 0 || strength > 1) {
    throw new RangeError('描边阈值必须非负，描边强度必须在 0 到 1 之间。');
  }
  if (strength === 0 || image.data.length <= 4) return output;
  const { width, height, data } = image;
  const gray = new Float32Array(width * height);
  for (let index = 0; index < gray.length; index += 1) {
    const offset = index * 4;
    gray[index] = luma(data[offset], data[offset + 1], data[offset + 2]);
  }
  const columns = mirrorIndices(width, 1);
  const rows = mirrorIndices(height, 1);
  const retain = 1 - strength;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const magnitude = sobelMagnitude(gray, width, columns, rows, x, y);
      if (magnitude === 0 || magnitude < threshold) continue;
      const offset = (y * width + x) * 4;
      output.data[offset] *= retain;
      output.data[offset + 1] *= retain;
      output.data[offset + 2] *= retain;
    }
  }
  return output;
}
