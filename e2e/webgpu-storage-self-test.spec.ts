/**
 * PEWORK-212 step C: run the storage-texture self-test on the adapters this browser offers and
 * record the per-format matrix. It checks the invariants every adapter must meet, not a
 * particular matrix, because the matrix is what is being measured:
 *  - core formats (r32float, r32uint read-write; rgba8unorm, rgba16float, rgba32float write-only)
 *    pass exactly on the baseline device;
 *  - no case returns wrong values (a "mismatch"): a format either works exactly or is refused.
 * Without WebGPU in this browser the test is skipped with the reason recorded.
 */
import { expect, test } from './fixtures/extended-test';
import { WEBGPU_STORAGE_SELF_TEST_TIMEOUT_MS } from './helpers/timeouts';

const SELF_TEST_MODULE = '/src/engine/backends/webgpu/storage-self-test.ts';

type CaseResult = { status: 'pass' | 'mismatch' | 'fail'; stage?: string; message?: string };
type Matrix = Record<string, Record<'write-only' | 'read-write', CaseResult>>;
type Report = { version: 1; baseline: Matrix; withTiers: { features: string[]; matrix: Matrix } | null };

const CORE_MUST_PASS: [string, 'write-only' | 'read-write'][] = [
  ['r32float', 'write-only'],
  ['r32float', 'read-write'],
  ['r32uint', 'write-only'],
  ['r32uint', 'read-write'],
  ['rgba8unorm', 'write-only'],
  ['rgba16float', 'write-only'],
  ['rgba32float', 'write-only'],
];

function summary(matrix: Matrix): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [format, row] of Object.entries(matrix)) {
    out[format] = (['write-only', 'read-write'] as const)
      .map((a) => `${a}:${row[a].status === 'fail' ? `fail@${row[a].stage}` : row[a].status}`)
      .join(' ');
  }
  return out;
}

test.describe('WebGPU storage-format self-test (PEWORK-212)', () => {
  test.describe.configure({ timeout: WEBGPU_STORAGE_SELF_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  for (const fallback of [false, true]) {
    test(`${fallback ? 'fallback (software)' : 'default'} adapter: exact or refused, never wrong`, async ({
      page,
    }, testInfo) => {
      const run = await page.evaluate(
        async ({ url, forceFallbackAdapter }) => {
          const gpu = (navigator as Navigator & { gpu?: GPU }).gpu;
          if (!gpu) return { skipped: 'navigator.gpu is absent' };
          const adapter = await gpu.requestAdapter({ forceFallbackAdapter });
          if (!adapter) return { skipped: `no ${forceFallbackAdapter ? 'fallback ' : ''}adapter` };
          const { runStorageSelfTest } = await import(/* @vite-ignore */ url);
          const info = (adapter as GPUAdapter & { info?: GPUAdapterInfo }).info;
          return {
            adapter: { vendor: info?.vendor ?? '', architecture: info?.architecture ?? '' },
            report: (await runStorageSelfTest(gpu, { forceFallbackAdapter })) as unknown,
          };
        },
        { url: SELF_TEST_MODULE, forceFallbackAdapter: fallback }
      );
      if ('skipped' in run) {
        testInfo.annotations.push({ type: 'skip-reason', description: run.skipped as string });
        test.skip(true, run.skipped as string);
        return;
      }
      const report = run.report as Report;
      const record = {
        userAgent: await page.evaluate(() => navigator.userAgent),
        adapter: run.adapter,
        baseline: summary(report.baseline),
        withTiers: report.withTiers
          ? { features: report.withTiers.features, ...summary(report.withTiers.matrix) }
          : null,
        details: report,
      };
      console.log(
        `PEWORK-212 self-test ${fallback ? 'fallback' : 'default'}: ${JSON.stringify({ ...record, details: undefined })}`
      );
      await testInfo.attach(`storage-self-test-${fallback ? 'fallback' : 'default'}.json`, {
        body: JSON.stringify(record, null, 2),
        contentType: 'application/json',
      });

      for (const [format, access] of CORE_MUST_PASS) {
        expect(report.baseline[format][access], `${format} ${access} on the baseline device`).toEqual({
          status: 'pass',
        });
      }
      for (const matrix of [report.baseline, report.withTiers?.matrix].filter(Boolean) as Matrix[]) {
        for (const [format, row] of Object.entries(matrix)) {
          for (const access of ['write-only', 'read-write'] as const) {
            expect(row[access].status, `${format} ${access} must not return wrong values`).not.toBe('mismatch');
          }
        }
      }
    });
  }
});
