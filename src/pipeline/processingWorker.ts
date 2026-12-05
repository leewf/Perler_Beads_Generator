import { processPipelineImage, type ProcessingOptions, type ProcessingResponse } from './index.js';
import type { PixelImage } from './pixels.js';

type ProcessingRequest = { image: PixelImage; options: ProcessingOptions };

self.onmessage = ({ data }: MessageEvent<ProcessingRequest>) => {
  const send = (message: ProcessingResponse, transfer: Transferable[] = []) => self.postMessage(message, { transfer });
  try {
    const image = processPipelineImage(data.image, data.options, (stage) => send({ type: 'progress', stage }));
    send({ type: 'result', image }, [image.data.buffer]);
  } catch (error) {
    send({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};
