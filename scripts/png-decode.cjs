const { constants: bufferConstants } = require('node:buffer');
const { readFileSync } = require('node:fs');
const { deflateSync, inflateSync } = require('node:zlib');

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit += 1) {
    value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  }
  return value;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

function checkDimensions(width, height, channels) {
  const rgbaLength = width * height * 4;
  const scanlineLength = (width * channels + 1) * height;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 0x7fffffff || height > 0x7fffffff ||
      !Number.isSafeInteger(rgbaLength) || !Number.isSafeInteger(scanlineLength) ||
      rgbaLength > bufferConstants.MAX_LENGTH || scanlineLength > bufferConstants.MAX_LENGTH) {
    throw new RangeError('PNG 尺寸无效或超出 Buffer 容量。');
  }
}

function readHeader(data) {
  if (data.length !== 13) throw new Error('PNG 的 IHDR 长度无效。');
  const width = data.readUInt32BE(0);
  const height = data.readUInt32BE(4);
  const colorType = data[9];
  if (data[8] !== 8 || (colorType !== 2 && colorType !== 6) || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) {
    throw new Error('仅支持 8 位、非交错的 RGB 或 RGBA PNG。');
  }
  const channels = colorType === 2 ? 3 : 4;
  checkDimensions(width, height, channels);
  return { width, height, channels };
}

function readChunks(file) {
  if (!file.subarray(0, signature.length).equals(signature)) throw new Error('PNG 文件签名无效。');
  let header;
  let transparentRgb;
  const idat = [];
  let offset = signature.length;
  while (offset + 12 <= file.length) {
    const length = file.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (length > 0x7fffffff || end > file.length) throw new Error('PNG 数据块长度无效。');
    const type = file.toString('latin1', offset + 4, offset + 8);
    if (crc32(file.subarray(offset + 4, end - 4)) !== file.readUInt32BE(end - 4)) {
      throw new Error(`PNG 数据块 ${type} 的 CRC 校验失败。`);
    }
    const data = file.subarray(offset + 8, end - 4);
    if (!header && type !== 'IHDR') throw new Error('PNG 的首个数据块必须是 IHDR。');
    switch (type) {
      case 'IHDR':
        if (header) throw new Error('PNG 包含重复的 IHDR。');
        header = readHeader(data);
        break;
      case 'IDAT':
        idat.push(data);
        break;
      case 'IEND':
        if (length !== 0 || idat.length === 0 || end !== file.length) throw new Error('PNG 数据块结尾无效。');
        return { ...header, transparentRgb, idat };
      case 'tRNS':
        transparentRgb = readTransparency(data, header, idat.length, transparentRgb);
        break;
      case 'PLTE':
        break;
      default:
        if (/^[A-Z]/.test(type)) throw new Error(`PNG 包含不支持的关键数据块 ${type}。`);
    }
    offset = end;
  }
  throw new Error('PNG 缺少完整的 IEND 数据块。');
}

function readTransparency(data, header, idatCount, transparentRgb) {
  if (header.channels !== 3 || idatCount !== 0 || transparentRgb || data.length !== 6) {
    throw new Error('PNG 的 tRNS 数据块无效。');
  }
  return [data.readUInt16BE(0), data.readUInt16BE(2), data.readUInt16BE(4)];
}

function paeth(left, above, upperLeft) {
  const estimate = left + above - upperLeft;
  const leftDistance = Math.abs(estimate - left);
  const aboveDistance = Math.abs(estimate - above);
  const upperLeftDistance = Math.abs(estimate - upperLeft);
  if (leftDistance <= aboveDistance && leftDistance <= upperLeftDistance) return left;
  if (aboveDistance <= upperLeftDistance) return above;
  return upperLeft;
}

// PNG 滤波以字节为单位，左侧指同一通道的前一个像素。
const predictors = [
  () => 0,
  (left) => left,
  (_left, above) => above,
  (left, above) => Math.floor((left + above) / 2),
  paeth,
];

function unfilter(scanlines, stride, height, channels) {
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    const scanlineStart = rowStart + y;
    const filter = scanlines[scanlineStart];
    const predict = predictors[filter];
    if (!predict) throw new Error(`PNG 使用了未知滤波类型 ${filter}。`);
    for (let x = 0; x < stride; x += 1) {
      const index = rowStart + x;
      const left = x >= channels ? pixels[index - channels] : 0;
      const above = y > 0 ? pixels[index - stride] : 0;
      const upperLeft = y > 0 && x >= channels ? pixels[index - stride - channels] : 0;
      pixels[index] = (scanlines[scanlineStart + 1 + x] + predict(left, above, upperLeft)) & 0xff;
    }
  }
  return pixels;
}

function rgbToRgba(rgb, transparentRgb) {
  const rgba = Buffer.alloc((rgb.length / 3) * 4);
  for (let source = 0, target = 0; source < rgb.length; source += 3, target += 4) {
    const [r, g, b] = [rgb[source], rgb[source + 1], rgb[source + 2]];
    rgba[target] = r;
    rgba[target + 1] = g;
    rgba[target + 2] = b;
    const isTransparent = transparentRgb && r === transparentRgb[0] && g === transparentRgb[1] && b === transparentRgb[2];
    rgba[target + 3] = isTransparent ? 0 : 255;
  }
  return rgba;
}

function decodePng(filePath) {
  const { width, height, channels, transparentRgb, idat } = readChunks(readFileSync(filePath));
  const stride = width * channels;
  const expectedLength = (stride + 1) * height;
  const scanlines = inflateSync(Buffer.concat(idat), { maxOutputLength: expectedLength });
  if (scanlines.length !== expectedLength) throw new Error('PNG 解压后的数据长度与宽高不符。');
  const pixels = unfilter(scanlines, stride, height, channels);
  return { width, height, data: channels === 4 ? pixels : rgbToRgba(pixels, transparentRgb) };
}

function encodePng(width, height, rgbaBuffer) {
  checkDimensions(width, height, 4);
  if (!Buffer.isBuffer(rgbaBuffer) || rgbaBuffer.length !== width * height * 4) {
    throw new RangeError('RGBA Buffer 长度必须与 PNG 宽高匹配。');
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;

  // 样图统一写为 8 位 RGBA。每行首字节保留为 0，即 None 滤波。
  const stride = width * 4;
  const scanlines = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    rgbaBuffer.copy(scanlines, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    signature,
    makeChunk('IHDR', header),
    makeChunk('IDAT', deflateSync(scanlines)),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

module.exports = { decodePng, encodePng };
