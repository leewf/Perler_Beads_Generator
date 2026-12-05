const { createHash, randomUUID } = require('node:crypto');
const { createReadStream, createWriteStream } = require('node:fs');
const { mkdir, rename, rm, stat } = require('node:fs/promises');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

// rembg 的 ISNet general-use，动态 INT8，输入 float32 [1, 3, 1024, 1024]。
const url = 'https://huggingface.co/Ko033/isnet-general-use-onnx/resolve/5349b617911fd60c619b52f32e2b593517b78df3/onnx/model_quantized.onnx';
const expectedSize = 45_902_969;
const expectedSha256 = '5039225b9a4ac3df55f185d24b7a92d640c86cc4747002d7f23351e394de03a6';
const destination = path.resolve(__dirname, '../public/models/isnet.onnx');

async function existingModelIsValid() {
  const info = await stat(destination).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (info?.size !== expectedSize) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(destination)) hash.update(chunk);
  return hash.digest('hex') === expectedSha256;
}

async function download() {
  if (await existingModelIsValid()) {
    console.log(`ISNet 已存在，大小与 SHA256 验证通过：${destination}`);
    return;
  }
  await mkdir(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${randomUUID()}.part`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok || !response.body) throw new Error(`下载 ISNet 失败（HTTP ${response.status}）。`);
    let received = 0;
    const hash = createHash('sha256');
    const verify = new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        if (received > expectedSize) {
          callback(new Error(`ISNet 文件大于预期的 ${expectedSize} 字节。`));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body), verify, createWriteStream(temporary, { flags: 'wx' }));
    if (received !== expectedSize || hash.digest('hex') !== expectedSha256) {
      throw new Error(`ISNet 大小或 SHA256 校验失败（收到 ${received} 字节）。`);
    }
    await rename(temporary, destination);
    console.log(`ISNet 已下载并验证：${destination}（${received} 字节）。`);
  } finally {
    await rm(temporary, { force: true });
  }
}

download().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
