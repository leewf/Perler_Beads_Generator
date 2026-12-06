import { previewPatternEdit } from '../editing/index.js';
import { imageDataToBeads, maskLegacyBackground } from '../imageToBeads.js';
import { pixeloeDownscale } from '../pixeloe/index.js';
import { resizeAlpha } from '../pixeloe/resize.js';
import { createProject, withCells } from '../project.js';
import { analyzePattern, type QualityReport } from '../quality/patternQA.js';
import type { ConvertOptions, ConvertResult } from '../types.js';
import { removeBackgroundAI } from './aiBgRemoval.js';
import { removeBackgroundEdgeFill } from './edgeFillBg.js';
import { fileToPixelImage, type PixelImage } from './pixels.js';
import { denoise, stylizeAnime, stylizeRealistic } from './stylize.js';

export interface PipelineOptions extends ConvertOptions {
  pixelate?: 'legacy' | 'pixeloe';
  denoiseLevel?: 0 | 1 | 2;
  stylize?: 'none' | 'realistic' | 'anime';
  backgroundRemoval?: 'keep' | 'remove-white' | 'edge-fill' | 'ai';
  edgeFillTolerance?: number;
  repairFringe?: boolean;
}

type Progress = (stage: string) => void;
type PipelineRuntime = {
  removeBackgroundAI?: typeof removeBackgroundAI;
  onBackground?: (image: PixelImage) => void;
  onProcessed?: (image: PixelImage) => void;
};
type PipelineResult = ConvertResult & { qualityReport: QualityReport };
export type ProcessingOptions = Pick<PipelineOptions, 'width' | 'pixelate' | 'denoiseLevel' | 'stylize'>;
export type ProcessingResponse =
  | { type: 'progress'; stage: string }
  | { type: 'result'; image: PixelImage }
  | { type: 'error'; message: string };

// 主线程阶段在计算前让浏览器有机会刷新进度文案。
async function announce(stage: string, onProgress?: Progress): Promise<void> {
  if (!onProgress) return;
  onProgress(stage);
  if (typeof window !== 'undefined') await new Promise<void>((resolve) => window.setTimeout(resolve, 32));
}

/** 浏览器文件入口。已有 RGBA 的调用方可直接使用 runPipelineOnImage。 */
export async function runPipeline(file: File, options: PipelineOptions, onProgress?: Progress): Promise<PipelineResult> {
  onProgress?.('decode');
  const image = await fileToPixelImage(file);
  return runPipelineOnImage(image, options, onProgress);
}

/** 转换已解码 RGBA。Node 可注入与浏览器 Worker 使用同一模型的运行时。 */
export async function runPipelineOnImage(
  source: PixelImage,
  options: PipelineOptions,
  onProgress?: Progress,
  runtime: PipelineRuntime = {},
): Promise<PipelineResult> {
  if (!source || !Number.isSafeInteger(source.width) || !Number.isSafeInteger(source.height) || source.width < 1 || source.height < 1) {
    throw new RangeError('图像宽高必须为正整数。');
  }
  if (!(source.data instanceof Uint8ClampedArray) || source.data.length !== source.width * source.height * 4) {
    throw new RangeError('RGBA 像素数据长度必须与图像宽高匹配。');
  }
  const width = Math.max(1, Math.round(options.width));
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(options.maxColors) || options.maxColors < 0) {
    throw new RangeError('目标图纸宽度或色数上限超出有效范围。');
  }
  const processing: ProcessingOptions = {
    width,
    pixelate: options.pixelate ?? 'legacy',
    denoiseLevel: options.denoiseLevel ?? 0,
    stylize: options.stylize ?? 'none',
  };
  const needsProcessing = processing.pixelate === 'pixeloe' || processing.denoiseLevel !== 0 || processing.stylize !== 'none';
  const background = options.backgroundRemoval ?? options.backgroundMode;
  const legacyBackground = background === 'remove-white' && !needsProcessing ? 'remove-white' : 'keep';

  let image = await prepareBackground(source, options, background, needsProcessing, runtime.removeBackgroundAI ?? removeBackgroundAI, onProgress);
  if (runtime.onBackground && background && background !== 'keep') {
    // 经典去背景在格级采样内完成，这里额外导出同一规则生成的像素蒙版供预览。
    runtime.onBackground(legacyBackground === 'remove-white' ? maskLegacyBackground(image, { ...options, backgroundMode: legacyBackground }) : image);
  }
  if (needsProcessing) image = await processImage(image, processing, onProgress);
  runtime.onProcessed?.(image);

  await announce('match', onProgress);
  // PixelOE 输出已是目标宽×高。每个 RGBA 对应一格，只复用色卡匹配、可选抖动和格级整理。
  const inputMode = processing.pixelate === 'pixeloe' ? 'grid' : background === 'ai' ? 'alpha-area' : 'sample';
  let result = imageDataToBeads(image, { ...options, width, backgroundMode: legacyBackground }, inputMode);
  if (background === 'ai' && options.repairFringe !== false && result.totalBeads > 0 && result.totalBeads < result.cells.length) {
    // 格级部分覆盖是自动修复的额外证据。完全不透明的衣物、裁切边和高光交给质检展示。
    const coverage = inputMode === 'grid' ? undefined : resizeAlpha(image, result.width, result.height);
    const hasFringeEvidence = (index: number) => {
      const alpha = coverage ? Math.round(coverage[index]) : image.data[index * 4 + 3];
      return alpha > 0 && alpha < 255;
    };
    const initial = withCells(createProject(result.width, result.height), result.cells);
    const { project, afterQuality } = previewPatternEdit(initial, {
      layerId: initial.activeLayerId,
      operations: [{ type: 'repair_fringe' }],
      constraints: { maxColors: options.maxColors },
    }, hasFringeEvidence);
    result = { ...result, cells: project.cells, totalBeads: afterQuality.metrics.totalBeads, colorsUsed: afterQuality.metrics.colorCount };
  }
  onProgress?.('quality');
  const qualityReport = analyzePattern(result.cells, result.width, result.height, options.maxColors);
  return { ...result, qualityReport };
}

async function prepareBackground(
  image: PixelImage,
  options: PipelineOptions,
  background: PipelineOptions['backgroundRemoval'],
  needsProcessing: boolean,
  removeAi: typeof removeBackgroundAI,
  onProgress?: Progress,
): Promise<PixelImage> {
  if (background === 'ai') {
    await announce('background', onProgress);
    return removeAi(image, (stage, percent) => onProgress?.(`background-ai:${stage}:${Math.round(percent)}`));
  }
  if (background === 'edge-fill') {
    await announce('background', onProgress);
    return removeBackgroundEdgeFill(image, { tolerance: options.edgeFillTolerance ?? options.tolerance });
  }
  if (background === 'remove-white' && needsProcessing) {
    await announce('background', onProgress);
    // 有预处理时，先把旧边框色判定写进 alpha。经典路径仍使用原采样内的旧判定。
    return maskLegacyBackground(image, { ...options, backgroundMode: 'remove-white' });
  }
  return image;
}

/** Worker 与 Node 共用确定性的预处理顺序。 */
export function processPipelineImage(image: PixelImage, options: ProcessingOptions, onProgress?: Progress): PixelImage {
  let next = image;
  if (options.denoiseLevel) {
    onProgress?.('denoise');
    next = denoise(next, options.denoiseLevel);
  }
  if (options.stylize && options.stylize !== 'none') {
    onProgress?.('stylize');
    next = options.stylize === 'realistic' ? stylizeRealistic(next) : stylizeAnime(next);
  }
  if (options.pixelate === 'pixeloe') {
    onProgress?.('pixelate');
    // PixelOE 默认以 4 像素工作块降采样，保留原始 RGBA 色彩供 MARD 色卡匹配。
    const targetHeight = Math.max(1, Math.round((next.height / next.width) * options.width));
    next = pixeloeDownscale(next, { targetWidth: options.width, targetHeight, colors: 0 });
  }
  return next;
}

async function processImage(image: PixelImage, options: ProcessingOptions, onProgress?: Progress): Promise<PixelImage> {
  if (typeof window === 'undefined' || typeof Worker === 'undefined') {
    return processPipelineImage(image, options, onProgress);
  }
  const worker = new Worker(new URL('./processingWorker.js', import.meta.url), { type: 'module' });
  try {
    return await new Promise<PixelImage>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<ProcessingResponse>) => {
        if (data.type === 'progress') onProgress?.(data.stage);
        if (data.type === 'result') resolve(data.image);
        if (data.type === 'error') reject(new Error(data.message));
      };
      worker.onerror = (event) => reject(new Error(event.message || 'Image processing worker failed.'));
      worker.onmessageerror = () => reject(new Error('Could not read the processed image.'));
      // 只转移副本，原图仍可交给其他调用者复用。
      const data = image.data.slice();
      worker.postMessage({ image: { ...image, data }, options }, [data.buffer]);
    });
  } finally {
    worker.terminate();
  }
}
