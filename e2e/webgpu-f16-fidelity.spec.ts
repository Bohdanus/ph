/**
 * PEWORK-258 step A: run the rgba16float bit-fidelity probe on each adapter this browser offers
 * and record, per path, how many of the 262,144 half values came back changed.
 *
 * This is a measurement, not a gate. The counts are attached as JSON and logged with the adapter
 * that produced them, so a run on a software adapter (SwiftShader) and one on a real GPU can be
 * told apart later. The only assertions are that the probe ran completely and that its result
 * names an adapter kind; no count is asserted, because the counts are what is being measured
 * (King document 32, item 9: on SwiftShader `textureStore` changed 1,032 non-NaN patterns).
 *
 * Without WebGPU, or without the requested adapter, the test is skipped with the reason recorded.
 */
import { expect, test } from './fixtures/extended-test';
import { WEBGPU_STORAGE_SELF_TEST_TIMEOUT_MS } from './helpers/timeouts';

const PROBE_MODULE = '/src/engine/backends/webgpu/f16-fidelity-probe.ts';
const PATHS = [
  'copy-buffer',
  'copy-texture',
  'compute-load',
  'compute-store',
  'compute-load-store',
  'compute-store-uniform',
];

type PathResult = {
  path: string;
  values: number;
  mismatches: number;
  nonNaNMismatches: number;
  byClass: Record<string, number>;
  samples: string[];
};
type Report = { version: 1; adapter: { kind: 'software' | 'hardware' } & Record<string, unknown>; paths: PathResult[] };

test.describe('WebGPU rgba16float bit fidelity (PEWORK-258)', () => {
  test.describe.configure({ timeout: WEBGPU_STORAGE_SELF_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  for (const fallback of [false, true]) {
    test(`${fallback ? 'fallback (software)' : 'default'} adapter: every half pattern through each path`, async ({
      page,
    }, testInfo) => {
      const run = await page.evaluate(
        async ({ url, forceFallbackAdapter }) => {
          const gpu = (navigator as Navigator & { gpu?: GPU }).gpu;
          if (!gpu) return { skipped: 'navigator.gpu is absent' };
          const adapter = await gpu.requestAdapter({ forceFallbackAdapter });
          if (!adapter) return { skipped: `no ${forceFallbackAdapter ? 'fallback ' : ''}adapter` };
          const probe = await import(/* @vite-ignore */ url);
          const legacy = (adapter as GPUAdapter & { isFallbackAdapter?: boolean }).isFallbackAdapter;
          const summary = probe.summarizeAdapter(adapter.info ?? {}, legacy);
          const device = await adapter.requestDevice();
          try {
            return { report: (await probe.runF16FidelityProbe(device, summary)) as unknown };
          } finally {
            device.destroy();
          }
        },
        { url: PROBE_MODULE, forceFallbackAdapter: fallback }
      );
      if ('skipped' in run) {
        testInfo.annotations.push({ type: 'skip-reason', description: run.skipped as string });
        test.skip(true, run.skipped as string);
        return;
      }
      const report = run.report as Report;
      const record = {
        userAgent: await page.evaluate(() => navigator.userAgent),
        requested: fallback ? 'fallback' : 'default',
        ...report,
      };
      const counts = Object.fromEntries(
        report.paths.map((p) => [
          p.path,
          { changed: p.mismatches, nonNaN: p.nonNaNMismatches, byClass: p.byClass, samples: p.samples.slice(0, 3) },
        ])
      );
      console.log(`PEWORK-258 f16 probe ${record.requested} ${JSON.stringify({ adapter: report.adapter, counts })}`);
      await testInfo.attach(`f16-fidelity-${record.requested}.json`, {
        body: JSON.stringify(record, null, 2),
        contentType: 'application/json',
      });

      expect(['software', 'hardware']).toContain(report.adapter.kind);
      if (fallback) expect(report.adapter.kind, 'a forced fallback adapter is classed as software').toBe('software');
      expect(report.paths.map((p) => p.path)).toEqual(PATHS);
      for (const path of report.paths) expect(path.values, `${path.path} compared every value`).toBe(262_144);
    });
  }
});
