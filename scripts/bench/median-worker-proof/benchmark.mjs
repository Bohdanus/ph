import { Worker } from 'node:worker_threads';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { MedianProofClient } from './client.ts';
import { planMedianProof, prepareMedianProof, runMedianProof } from './core.ts';

// CPU-only Node experiment. Each measurement includes the caller's transfer copy.
const width = 256, height = 256;
const source = new Uint8ClampedArray(width * height * 4);
for (let i = 0; i < source.length; i++) source[i] = (i * 31 + (i >>> 5)) & 255;
const plan = planMedianProof({ width, height, masked: false });
const input = { scope: 'benchmark:1', width, height, source, alphaMode: 'ignore-transparent', budgetBytes: plan.peakBytes };
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function measure(label, run) {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  // The shared sliced runner unrefs its MessageChannel in Node.
  const keepAlive = setInterval(() => {}, 1000);
  try {
    await wait(20);
    const start = performance.now();
    const result = await run();
    const elapsedMs = performance.now() - start;
    await wait(20);
    return { label, elapsedMs, maxEventLoopDelayMs: delay.max / 1e6, hash: digest(result) };
  } finally {
    clearInterval(keepAlive);
    delay.disable();
  }
}
async function mainRun() {
  const prepared = prepareMedianProof('main', width, height, source, undefined, input.alphaMode, plan.peakBytes);
  const result = await runMedianProof(prepared.request);
  if (result.status !== 'done') throw new Error(result.status);
  return result.output;
}
let worker, client;
async function workerRun() {
  if (!worker) {
    worker = new Worker(new URL('./node-worker.mjs', import.meta.url));
    client = new MedianProofClient((message, transfer) => worker.postMessage(message, transfer));
    worker.on('message', (message) => client.receive(message));
  }
  const result = await client.start(input);
  if (result.status !== 'done') throw new Error(result.status);
  return result.output;
}
try {
  const samples = [];
  samples.push(await measure('main cold', mainRun));
  samples.push(await measure('worker cold including startup', workerRun));
  samples.push(await measure('main warm', mainRun));
  samples.push(await measure('worker warm', workerRun));
  const equal = samples.every((sample) => sample.hash === samples[0].hash);
  if (!equal) throw new Error('Worker output differs.');
  console.log(JSON.stringify({ environment: 'Node worker_threads', node: process.version, width, height,
    estimatedTypedArrayPeakBytesPerRun: plan.peakBytes, equal, samples,
    limitations: 'Single cold/warm samples; no browser, GPU, presentation, RSS or GC peak qualification.' }, null, 2));
} finally {
  if (worker) await worker.terminate();
  client?.confirmTerminated();
}
