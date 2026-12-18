import { build } from 'vite';
import { chromium } from 'playwright';
import { cpus } from 'node:os';

const bundle = await build({
  configFile: false,
  logLevel: 'silent',
  build: {
    write: false,
    minify: false,
    lib: { entry: 'src/tools/smudgePickup.ts', name: 'SmudgeBench', formats: ['iife'] },
  },
});
const script = (Array.isArray(bundle) ? bundle[0] : bundle).output.find((item) => item.type === 'chunk').code;
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  await page.addScriptTag({ content: script });
  const results = await page.evaluate(() => {
    const api = globalThis.SmudgeBench;
    const canvas = { width: 1 << 20, height: 1 << 20 };
    const fixtures = [];
    for (const count of [100, 1000, 10000, 50000]) {
      for (const size of [2, 500]) {
        for (const preserveTexture of [false, true]) {
          const points = Array.from({ length: count }, (_, i) => ({
            x: 20 + i * 4,
            y: 100 + 50 * Math.sin(i / 10),
          }));
          const args = { toolName: 'smudge', size, hardness: 50, strength: 60, points, preserveTexture };
          const original = () => {
            const plan = api.planSmudgePickup(args, canvas);
            return plan ? api.estimateSmudgePickupWork(plan) : 0;
          };
          const streamed = () => api.estimateSmudgeStrokeWork(args, canvas);
          const bounded = () => api.smudgeStrokeExceedsWork(args, canvas, api.SMUDGE_SLOW_STROKE_TEXELS);
          const expected = original();
          if (streamed() !== expected || bounded() !== expected > api.SMUDGE_SLOW_STROKE_TEXELS)
            throw new Error('Work estimate differs');
          const timings = (run) => {
            const samples = [];
            for (let i = 0; i < 7; i++) {
              const start = performance.now();
              run();
              samples.push(performance.now() - start);
            }
            return samples.sort((a, b) => a - b)[3];
          };
          fixtures.push({
            count,
            size,
            preserveTexture,
            texels: expected,
            originalMs: timings(original),
            streamedMs: timings(streamed),
            boundedMs: timings(bounded),
          });
        }
      }
    }
    return fixtures;
  });
  console.log(
    JSON.stringify({ browser: browser.version(), cpu: cpus()[0]?.model, platform: process.platform, results }, null, 2)
  );
} finally {
  await browser.close();
}
