import type { BackgroundAiProvider, BackgroundAiRequest, BackgroundAiResponse } from './aiBgRemoval';
import type { PixelImage } from './pixels';
import type { InferenceSession } from 'onnxruntime-web';
import { applyFeatheredMask, buildMask, INPUT_SIZE, prepareInput } from './isnetPixels.js';

type Ort = typeof import('onnxruntime-web');
type Progress = Omit<Extract<BackgroundAiResponse, { type: 'progress' }>, 'id' | 'type'>;
type Report = (progress: Progress) => void;

const scope = self as unknown as Pick<Worker, 'onmessage' | 'postMessage'>;
const vendor = new URL('../../vendor/ort/', import.meta.url);
const modelUrl = new URL('../../models/isnet.onnx', import.meta.url);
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
