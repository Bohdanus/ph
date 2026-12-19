import { performance } from 'node:perf_hooks';
import { planSmudgePickup, estimateSmudgePickupWork, estimateSmudgeStrokeWork } from '../../src/tools/smudgePickup.ts';

// Run with Node 24. Heap deltas are observations, not peak allocation measurements.
const canvas = { width: 1 << 20, height: 1 << 20 };
// Prefixes model successive pointer moves. Each measurement includes the complete
// work the guard performs for that move.
const cases = [
  ...[100, 1000, 10000, 50000].map((count) => ({
    name: `curved-prefix-${count}`,
    count,
    size: 2,
    point: (i) => ({ x: 20 + i * 4, y: 100 + 50 * Math.sin(i / 10) }),
  })),
  { name: 'straight-small', count: 1000, size: 2, point: (i) => ({ x: 20 + i * 4, y: 30 }) },
  { name: 'curved-small', count: 1000, size: 2, point: (i) => ({ x: 20 + i * 4, y: 100 + 50 * Math.sin(i / 10) }) },
  { name: 'large-tip', count: 1000, size: 500, point: (i) => ({ x: 20 + i * 4, y: 100 + 50 * Math.sin(i / 10) }) },
  { name: 'long-curved', count: 50000, size: 2, point: (i) => ({ x: 20 + i * 4, y: 100 + 50 * Math.sin(i / 10) }) },
  { name: 'repeated', count: 1000, size: 20, point: (i) => ({ x: 20 + Math.floor(i / 10) * 4, y: 30 }) },
];
for (const fixture of cases) {
  const points = Array.from({ length: fixture.count }, (_, i) => fixture.point(i));
  for (const preserveTexture of [false, true]) {
    const args = { toolName: 'smudge', size: fixture.size, hardness: 50, strength: 60, points, preserveTexture };
    const samples = [];
    let plan;
    for (let i = 0; i < 7; i++) {
      globalThis.gc?.();
      const heap = process.memoryUsage().heapUsed;
      const start = performance.now();
      plan = planSmudgePickup(args, canvas);
      samples.push({ ms: performance.now() - start, heapDelta: process.memoryUsage().heapUsed - heap });
    }
    samples.sort((a, b) => a.ms - b.ms);
    const streamed = [];
    for (let i = 0; i < 7; i++) {
      globalThis.gc?.();
      const heap = process.memoryUsage().heapUsed;
      const start = performance.now();
      const work = estimateSmudgeStrokeWork(args, canvas);
      streamed.push({ ms: performance.now() - start, heapDelta: process.memoryUsage().heapUsed - heap });
      if (work !== (plan ? estimateSmudgePickupWork(plan) : 0)) throw new Error('Work estimate differs');
    }
    streamed.sort((a, b) => a.ms - b.ms);
    console.log(
      JSON.stringify({
        fixture: fixture.name,
        preserveTexture,
        points: points.length,
        dabs: plan?.dabs.length ?? 0,
        texels: plan ? estimateSmudgePickupWork(plan) : 0,
        median: samples[3],
        streamedMedian: streamed[3],
      })
    );
  }
}
