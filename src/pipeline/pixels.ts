export type PixelImage = {
  width: number;
  height: number;
  /** 逐行排列的 RGBA 像素，每个像素占 4 个字节。 */
  data: Uint8ClampedArray;
};

export async function fileToPixelImage(file: File): Promise<PixelImage> {
  const url = URL.createObjectURL(file);
  try {
    const image = await loadImage(url);
    const width = image.naturalWidth;
    const height = image.naturalHeight;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Canvas is not available.');
    context.imageSmoothingEnabled = true;
    context.drawImage(image, 0, 0, width, height);
    const { data } = context.getImageData(0, 0, width, height);
    return { width, height, data };
  } finally {
    // 解码或像素读取失败时也应释放对象 URL。
    URL.revokeObjectURL(url);
  }
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Could not load this image.'));
    image.src = url;
  });
}
