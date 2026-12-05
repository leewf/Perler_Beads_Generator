import type { PixelImage } from './pixels';

export type BackgroundAiProvider = 'webgpu' | 'wasm';
export type BackgroundAiProgress = (
  stage: 'download' | 'initializing' | 'inference' | 'done',
  percent: number,
  provider?: BackgroundAiProvider,
) => void;

export type BackgroundAiRequest = { id: number; image: PixelImage };
export type BackgroundAiResponse =
  | { id: number; type: 'progress'; stage: Parameters<BackgroundAiProgress>[0]; percent: number; provider?: BackgroundAiProvider }
  | { id: number; type: 'result'; image: PixelImage }
  | { id: number; type: 'error'; message: string };

type PendingRequest = {
  resolve: (image: PixelImage) => void;
  reject: (error: Error) => void;
  onProgress?: BackgroundAiProgress;
};

let worker: Worker | undefined;
let nextId = 0;
const pending = new Map<number, PendingRequest>();

function fallbackError(detail: string): Error {
  return new Error(`AI 去背景失败（${detail}）。可切换到快速去背景。`);
}

function getWorker(): Worker {
  if (worker) return worker;
  const instance = new Worker(new URL('./bgWorker.js', import.meta.url), { type: 'module' });
  function failWorker(message: string) {
    if (worker !== instance) return;
    instance.terminate();
    worker = undefined;
    for (const request of pending.values()) request.reject(fallbackError(message));
    pending.clear();
  }
  instance.onerror = (event) => failWorker(event.message || '推理 Worker 无法加载');
  instance.onmessageerror = () => failWorker('无法读取推理 Worker 的消息');
  instance.onmessage = ({ data }: MessageEvent<BackgroundAiResponse>) => {
    const request = pending.get(data.id);
    if (!request) return;
    if (data.type === 'progress') {
      request.onProgress?.(data.stage, data.percent, data.provider);
      return;
    }
    pending.delete(data.id);
    if (data.type === 'result') request.resolve(data.image);
    else request.reject(fallbackError(data.message));
  };
  worker = instance;
  return instance;
}

/** 浏览器本地抠图。进度以 0–100 表示，推理阶段同时报告所选执行后端。 */
export async function removeBackgroundAI(image: PixelImage, onProgress?: BackgroundAiProgress): Promise<PixelImage> {
  const { width, height, data } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || data.length !== width * height * 4) {
    throw fallbackError('图像尺寸或像素数据无效');
  }

  // 转移副本，调用者仍可使用原图或用它执行快速档。
  const pixels = data.slice();
  const id = nextId++;
  return new Promise((resolve, reject) => {
    try {
      pending.set(id, { resolve, reject, onProgress });
      const message: BackgroundAiRequest = { id, image: { width, height, data: pixels } };
      getWorker().postMessage(message, [pixels.buffer]);
    } catch (error) {
      pending.delete(id);
      reject(fallbackError(error instanceof Error ? error.message : String(error)));
    }
  });
}
