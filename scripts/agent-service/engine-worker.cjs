const { parentPort, workerData } = require('node:worker_threads');
const engine = require('../agent-pattern-engine.cjs');

async function run() {
  const { method, args } = workerData;
  if (method === 'generatePattern') args[0] = Buffer.from(args[0]);
  const result = await engine[method](...args);
  parentPort.postMessage(result);
}

run().catch((error) => {
  process.nextTick(() => { throw error; });
});
