import type { BackgroundAiProvider, BackgroundAiRequest, BackgroundAiResponse } from './aiBgRemoval';
import type { PixelImage } from './pixels';
import type { InferenceSession } from 'onnxruntime-web';

type Ort = typeof import('onnxruntime-web');
type Progress = Omit<Extract<BackgroundAiResponse, { type: 'progress' }>, 'id' | 'type'>;
type Report = (progress: Progress) => void;

const scope = self as unknown as Pick<Worker, 'onmessage' | 'postMessage'>;
const vendor = new URL('../../vendor/ort/', import.meta.url);
const modelUrl = new URL('../../models/isnet.onnx', import.meta.url);
const INPUT_SIZE = 1024;
const MAX_INFERENCE_SIDE = 2048;
// 与 download-model.cjs 的固定模型一致，供没有 Content-Length 的静态服务使用。
const MODEL_BYTES = 45_902_969;

let runtime: Promise<Ort> | undefined;
let active: InferenceSession | undefined;
let preferWebGpu = true;
let jobs = Promise.resolve();

function loadRuntime(): Promise<Ort> {
  const entry = new URL('ort.all.bundle.min.js', vendor).href;
  runtime ??= import(entry).then(async (ort: Ort) => {
    // Worker 已隔离主线程。单线程 WASM SIMD 可在未启用 COOP/COEP 的静态站点运行。
    ort.env.wasm.numThreads = 1;
    // 直接提供二进制，兼容把 .wasm 作为 application/octet-stream 提供的服务器。
    const response = await fetch(new URL('ort-wasm-simd-threaded.jsep.wasm', vendor));
    if (!response.ok) throw new Error(`本地 ONNX Runtime 读取失败（HTTP ${response.status}）`);
    ort.env.wasm.wasmBinary = await response.arrayBuffer();
    return ort;
  }).catch((error) => {
    runtime = undefined;
    throw error;
  });
  return runtime;
}

async function downloadModel(report: Report): Promise<Uint8Array> {
  report({ stage: 'download', percent: 0 });
  const response = await fetch(modelUrl);
  if (!response.ok || !response.body) {
    throw new Error(`本地 ISNet 模型读取失败（HTTP ${response.status}）。请执行 node scripts/download-model.cjs 并重新构建`);
  }
  const model = new Uint8Array(MODEL_BYTES);
  const reader = response.body.getReader();
  let received = 0;
  let percent = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (received + value.byteLength > MODEL_BYTES) {
        await reader.cancel();
        throw new Error('ISNet 模型文件尺寸与预期不符，请重新下载并构建');
      }
      model.set(value, received);
      received += value.byteLength;
      const next = Math.min(99, Math.floor(received / MODEL_BYTES * 100));
      if (next > percent) report({ stage: 'download', percent: next });
      percent = next;
    }
  } finally {
    reader.releaseLock();
  }
  if (received !== MODEL_BYTES) throw new Error('ISNet 模型文件尺寸与预期不符，请重新下载并构建');
  report({ stage: 'download', percent: 100 });
  return model;
}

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

function prepareInput(image: PixelImage): Float32Array {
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

function buildMask(values: Float32Array, maskWidth: number, maskHeight: number, width: number, height: number) {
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

function applyFeatheredMask(image: PixelImage, mask: Uint8Array): PixelImage {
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

async function getWebGpuAdapter() {
  try {
    return await (navigator as unknown as { gpu?: { requestAdapter: () => Promise<unknown> } }).gpu?.requestAdapter();
  } catch {
    return null;
  }
}

async function removeBackground(image: PixelImage, report: Report): Promise<PixelImage> {
  let model = active ? undefined : await downloadModel(report);
  if (!active) report({ stage: 'initializing', percent: 0 });
  const ort = await loadRuntime();
  const input = new ort.Tensor('float32', prepareInput(image), [1, 3, INPUT_SIZE, INPUT_SIZE]);
  if (preferWebGpu && !active) preferWebGpu = Boolean(await getWebGpuAdapter());
  const providers: BackgroundAiProvider[] = preferWebGpu ? ['webgpu', 'wasm'] : ['wasm'];
  try {
    for (const provider of providers) {
      const bytes = active ? undefined : (model ??= await downloadModel(report));
      let mask: Uint8Array;
      try {
        if (bytes) {
          report({ stage: 'initializing', percent: 0, provider });
          active = await ort.InferenceSession.create(bytes, { executionProviders: [provider], logSeverityLevel: 3 });
        }
        if (!active) throw new Error('ISNet 会话未初始化');
        const session = active;
        report({ stage: 'inference', percent: 0, provider });
        const outputs = await session.run({ [session.inputNames[0]]: input }, [session.outputNames[0]]);
        const output = outputs[session.outputNames[0]];
        try {
          const [batch, channels, height, width] = output.dims;
          const values = output.data;
          if (batch !== 1 || channels !== 1 || !(values instanceof Float32Array) || values.length !== height * width) {
            throw new Error('ISNet 蒙版格式不受支持');
          }
          mask = buildMask(values, width, height, image.width, image.height);
        } finally {
          output.dispose();
        }
      } catch (error) {
        if (active) await active.release().catch(() => undefined);
        active = undefined;
        if (provider === 'wasm') throw error;
        preferWebGpu = false;
        continue;
      }
      const result = applyFeatheredMask(image, mask);
      report({ stage: 'done', percent: 100, provider });
      return result;
    }
    throw new Error('没有可用的推理后端');
  } finally {
    input.dispose();
  }
}

scope.onmessage = ({ data }: MessageEvent<BackgroundAiRequest>) => {
  const { id, image } = data;
  // 串行复用同一模型会话，避免并发初始化或推理撑满浏览器内存。
  jobs = jobs.then(async () => {
    try {
      const report: Report = (progress) => scope.postMessage({ id, type: 'progress', ...progress });
      const result = await removeBackground(image, report);
      scope.postMessage({ id, type: 'result', image: result }, [result.data.buffer]);
    } catch (error) {
      scope.postMessage({ id, type: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  });
};
