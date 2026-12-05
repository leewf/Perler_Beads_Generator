const degreesToRadians = Math.PI / 180;
const chromaReference = 25 ** 7;

function linearizeChannel(value: number): number {
  const channel = value / 255;
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

function labComponent(value: number): number {
  return value > 0.008856 ? Math.cbrt(value) : 7.787 * value + 16 / 116;
}

/** 将 0–255 的 sRGB 转为以 D65 为白点的 CIELAB。 */
export function rgbToLab(r: number, g: number, b: number): [number, number, number] {
  const red = linearizeChannel(r);
  const green = linearizeChannel(g);
  const blue = linearizeChannel(b);
  // XYZ 保持在 0–1 标度，对应的 D65 白点为 (0.95047, 1, 1.08883)。
  const x = (0.4124 * red + 0.3576 * green + 0.1805 * blue) / 0.95047;
  const y = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  const z = (0.0193 * red + 0.1192 * green + 0.9505 * blue) / 1.08883;
  const fx = labComponent(x);
  const fy = labComponent(y);
  const fz = labComponent(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function hueDegrees(a: number, b: number): number {
  if (a === 0 && b === 0) return 0;
  const hue = Math.atan2(b, a) / degreesToRadians;
  return hue < 0 ? hue + 360 : hue;
}

function chromaRatio(chroma: number): number {
  const power = chroma ** 7;
  return Math.sqrt(power / (power + chromaReference));
}

/** CIEDE2000 感知色差，参数权重 kL、kC、kH 均为 1。 */
export function deltaE2000(
  lab1: [number, number, number],
  lab2: [number, number, number],
): number {
  const [l1, a1, b1] = lab1;
  const [l2, a2, b2] = lab2;
  const chroma1 = Math.sqrt(a1 * a1 + b1 * b1);
  const chroma2 = Math.sqrt(a2 * a2 + b2 * b2);
  const correction = 1 + (1 - chromaRatio((chroma1 + chroma2) / 2)) / 2;
  const correctedA1 = correction * a1;
  const correctedA2 = correction * a2;
  const correctedC1 = Math.sqrt(correctedA1 * correctedA1 + b1 * b1);
  const correctedC2 = Math.sqrt(correctedA2 * correctedA2 + b2 * b2);
  const hue1 = hueDegrees(correctedA1, b1);
  const hue2 = hueDegrees(correctedA2, b2);
  const chromaProduct = correctedC1 * correctedC2;
  const hueDifference = hue2 - hue1;
  const hueSum = hue1 + hue2;

  // 无彩色对的色相差为零。其余色相差取色环上最短的有向弧。
  let deltaHue = hueDifference;
  let meanHue = hueSum / 2;
  if (chromaProduct === 0) {
    deltaHue = 0;
    meanHue = hueSum;
  } else if (Math.abs(hueDifference) > 180) {
    deltaHue -= 360 * Math.sign(hueDifference);
    meanHue += hueSum < 360 ? 180 : -180;
  }

  const deltaL = l2 - l1;
  const deltaC = correctedC2 - correctedC1;
  const deltaH = 2 * Math.sqrt(chromaProduct) * Math.sin(deltaHue * degreesToRadians / 2);
  const meanL = (l1 + l2) / 2;
  const meanC = (correctedC1 + correctedC2) / 2;
  const t = 1
    - 0.17 * Math.cos((meanHue - 30) * degreesToRadians)
    + 0.24 * Math.cos(2 * meanHue * degreesToRadians)
    + 0.32 * Math.cos((3 * meanHue + 6) * degreesToRadians)
    - 0.20 * Math.cos((4 * meanHue - 63) * degreesToRadians);

  const lightnessOffset = (meanL - 50) ** 2;
  const sl = 1 + 0.015 * lightnessOffset / Math.sqrt(20 + lightnessOffset);
  const sc = 1 + 0.045 * meanC;
  const sh = 1 + 0.015 * meanC * t;
  const rotationOffset = (meanHue - 275) / 25;
  const rotationAngle = 30 * Math.exp(-rotationOffset * rotationOffset);
  const rt = -2 * chromaRatio(meanC) * Math.sin(2 * rotationAngle * degreesToRadians);
  const normalizedL = deltaL / sl;
  const normalizedC = deltaC / sc;
  const normalizedH = deltaH / sh;
  return Math.sqrt(normalizedL ** 2 + normalizedC ** 2 + normalizedH ** 2 + rt * normalizedC * normalizedH);
}
