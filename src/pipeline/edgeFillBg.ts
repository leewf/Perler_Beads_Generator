import type { PixelImage } from './pixels';

export interface EdgeFillOptions {
  tolerance: number;
  edgeThreshold?: number;
}

const DEFAULT_EDGE_THRESHOLD = 48;
const CORNER_SIZE = 5;

function sobelWalls(image: PixelImage, threshold: number): Uint8Array {
  const { width, height, data } = image;
  const gray = new Float32Array(width * height);
  for (let i = 0; i < gray.length; i += 1) {
    const offset = i * 4;
    gray[i] = 0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2];
  }

  const walls = new Uint8Array(gray.length);
  const thresholdSquared = threshold * threshold;
  for (let y = 0; y < height; y += 1) {
    const top = Math.max(0, y - 1) * width;
    const middle = y * width;
    const bottom = Math.min(height - 1, y + 1) * width;
    for (let x = 0; x < width; x += 1) {
      const left = Math.max(0, x - 1);
      const right = Math.min(width - 1, x + 1);
      const gx = gray[top + right] + 2 * gray[middle + right] + gray[bottom + right]
        - gray[top + left] - 2 * gray[middle + left] - gray[bottom + left];
      const gy = gray[bottom + left] + 2 * gray[bottom + x] + gray[bottom + right]
        - gray[top + left] - 2 * gray[top + x] - gray[top + right];
      walls[middle + x] = Number(gx * gx + gy * gy > thresholdSquared);
    }
  }
  return walls;
}

function cornerMedian(image: PixelImage, cornerX: number, cornerY: number): number[] {
  const { width, height, data } = image;
  const channels: number[][] = [[], [], []];
  for (let y = cornerY; y < Math.min(cornerY + CORNER_SIZE, height); y += 1) {
    for (let x = cornerX; x < Math.min(cornerX + CORNER_SIZE, width); x += 1) {
      const offset = (y * width + x) * 4;
      for (let c = 0; c < 3; c += 1) channels[c].push(data[offset + c]);
    }
  }
  return channels.map((values) => {
    values.sort((a, b) => a - b);
    const middle = Math.floor(values.length / 2);
    return (values[middle] + values[Math.floor((values.length - 1) / 2)]) / 2;
  });
}

export function removeBackgroundEdgeFill(image: PixelImage, options: EdgeFillOptions): PixelImage {
  const { width, height, data } = image;
  const result = { width, height, data: new Uint8ClampedArray(data) };
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || data.length !== width * height * 4) return result;

  const tolerance = Math.min(120, Math.max(0, options.tolerance));
  if (!(tolerance > 0)) return result;
  const walls = sobelWalls(image, Math.max(0, options.edgeThreshold ?? DEFAULT_EDGE_THRESHOLD));
  const queue = new Uint32Array(width * height);
  const visited = new Uint8Array(queue.length);
  const corners = [[0, 0], [width - 1, 0], [0, height - 1], [width - 1, height - 1]];

  for (const [seedX, seedY] of corners) {
    const regionX = seedX === 0 ? 0 : Math.max(0, width - CORNER_SIZE);
    const regionY = seedY === 0 ? 0 : Math.max(0, height - CORNER_SIZE);
    const [red, green, blue] = cornerMedian(image, regionX, regionY);
    const toleranceSquared = tolerance * tolerance;
    let next = 0;
    let end = 0;
    visited.fill(0);

    function enqueue(index: number) {
      if (visited[index] || walls[index]) return;
      visited[index] = 1;
      const offset = index * 4;
      const difference = (data[offset] - red) ** 2 + (data[offset + 1] - green) ** 2
        + (data[offset + 2] - blue) ** 2;
      if (difference < toleranceSquared) queue[end++] = index;
    }

    enqueue(seedY * width + seedX);
    while (next < end) {
      const index = queue[next++];
      result.data[index * 4 + 3] = 0;
      const x = index % width;
      if (x > 0) enqueue(index - 1);
      if (x + 1 < width) enqueue(index + 1);
      if (index >= width) enqueue(index - width);
      if (index < queue.length - width) enqueue(index + width);
    }
  }
  return result;
}
