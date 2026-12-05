const { createHash } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const path = require('node:path');

// 与 download-model.cjs 的固定 INT8 ISNet 文件一致。
const modelPath = path.join(__dirname, '../public/models/isnet.onnx');
const modelSize = 45_902_969;
const modelSha256 = '5039225b9a4ac3df55f185d24b7a92d640c86cc4747002d7f23351e394de03a6';
let session;
let pending = Promise.resolve();

async function openSession(ort) {
  const model = await readFile(modelPath).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    throw new Error('ISNet 模型缺失，请先运行 node scripts/download-model.cjs。', { cause: error });
  });
  if (model.length !== modelSize || createHash('sha256').update(model).digest('hex') !== modelSha256) {
    throw new Error('ISNet 模型大小或 SHA-256 不匹配，请重新运行 node scripts/download-model.cjs。');
  }
  return ort.InferenceSession.create(model, {
    executionProviders: ['cpu'], intraOpNumThreads: 2, interOpNumThreads: 1, logSeverityLevel: 3,
  });
}

async function infer(image) {
  const ort = require('onnxruntime-node');
  const { applyFeatheredMask, buildMask, INPUT_SIZE, prepareInput } = await import('../generated/dist/src/pipeline/isnetPixels.js');
  session ??= await openSession(ort);
  const input = new ort.Tensor('float32', prepareInput(image), [1, 3, INPUT_SIZE, INPUT_SIZE]);
  let output;
  try {
    const [inputName] = session.inputNames;
    const [outputName] = session.outputNames;
    ({ [outputName]: output } = await session.run({ [inputName]: input }, [outputName]));
    const [batch, channels, height, width] = output.dims;
    const values = output.data;
    if (batch !== 1 || channels !== 1 || !(values instanceof Float32Array) || values.length !== height * width) {
      throw new Error('ISNet 蒙版格式不受支持。');
    }
    const mask = buildMask(values, width, height, image.width, image.height);
    return applyFeatheredMask({ ...image, data: image.data.slice() }, mask);
  } finally {
    input.dispose();
    output?.dispose();
  }
}

function removeBackgroundAI(image) {
  // 串行复用同一模型和线程池，限制并行推理内存。
  const run = pending.then(() => infer(image));
  pending = run.catch(() => undefined);
  return run;
}

module.exports = { removeBackgroundAI };
