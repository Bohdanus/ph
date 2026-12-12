/**
 * PEWORK-213: the headless GPU verification harness, in a real browser.
 *
 * What it checks, and on what:
 *  - SMOKE: the page asks for a WebGPU adapter, prints what it got (vendor, architecture, whether it
 *    is a software rasterizer, features, limits) and records `software` or `hardware`. Under
 *    `playwright.gpu.config.ts` (strict) NO ADAPTER FAILS the run, so a machine where only WebGL2
 *    works cannot pass; under the shared configuration it is skipped with the reason recorded.
 *    Under the `software` profile a hardware adapter FAILS too (the launch flags did not take).
 *  - CHARTS on the CPU (strict tier): the 16-bit micro-ramp, the slanted edge, and the seam torture
 *    with its negative controls. These need no adapter and always run.
 *  - MICRO-RAMP on the GPU (tolerant tier): the ramp through an rgba16float texture, by a copy and by
 *    a compute-shader store, read back and compared with the CPU reference. The tolerance of each
 *    check is written beside it.
 *  - LEAK AUDIT on the GPU: the wrapped device counts what it creates and destroys; a deliberately
 *    leaked texture is caught, and 200 balanced round trips leak nothing.
 *
 *  - CHAOS, the one injection built: `device.destroy()` on a working device, then `acquireDevice` for a
 *    fresh one that round-trips the ramp again. (Mid-stroke destruction, memory.grow, pointercancel and
 *    quota errors are not built; see the harness document.)
 *
 * One summary JSON (`gpu-harness-summary.json`, in this project's output directory) is written per
 * run; a failing check names its chart, its tolerance and the number it measured. The two-tier
 * tolerance rule is in docs/implementation/ph-gpu-verification-harness.md.
 *
 * Expected values come from the chart definitions and from the WebGPU specification, never from the
 * code under test; the unit tests under src/engine/verification/__tests__ pin the charts' bytes.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { GPU_HARNESS_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { describeAdapter, judgeAdapter, type AdapterRecord } from '../src/engine/verification/adapter-record.ts';
import {
  blurredSlantedEdge,
  edgeSpreadFunction,
  riseDistance,
  slantedEdgeAngleDegrees,
  slantedEdgeImage,
} from '../src/engine/verification/chart-slanted-edge.ts';
import { CORNER_WINDOW, measureSeam, SEAM_GATE } from '../src/engine/verification/chart-seam-torture.ts';
import {
  distinctCount,
  microRampHalfBits,
  microRampUnorm16,
  microRampUnorm8,
  microRampValues,
  MICRO_RAMP_WIDTH,
} from '../src/engine/verification/chart-micro-ramp.ts';
import { halfBitsToFloat } from '../src/engine/backends/webgpu/half.ts';
import {
  GPU_HARNESS_ENV,
  GPU_PROFILE_ENV,
  isStrictHarness,
  resolveGpuProfile,
} from '../src/engine/verification/launch-profile.ts';
import { maxAbsDelta, maxDeltaEOk, psnrDb } from '../src/engine/verification/metrics.ts';
import {
  buildRunSummary,
  describeCheck,
  evaluateCheck,
  NOT_BUILT,
  type CheckResult,
  type CheckSpec,
  type SkippedEntry,
} from '../src/engine/verification/summary.ts';

const MODULES = {
  snapshot: '/src/engine/capability/snapshot.ts',
  device: '/src/engine/capability/device.ts',
  roundtrip: '/src/engine/verification/gpu-roundtrip.ts',
  leak: '/src/engine/verification/leak-auditor.ts',
};

const profileChoice = resolveGpuProfile(process.env[GPU_PROFILE_ENV]);
if (!profileChoice.ok) throw new Error(profileChoice.reason);
const PROFILE = profileChoice.profile;
const STRICT = isStrictHarness(process.env[GPU_HARNESS_ENV]);

/** The ramp's half-precision values, decoded, and the float32 ramp, for the GPU comparisons. */
const RAMP = microRampValues();
const RAMP_HALF_BITS = microRampHalfBits();

/** One half-precision step in the ramp's binade [0.0625, 0.125): 2^-14. */
const HALF_STEP = 2 ** -14;

// Run state. Reset by `beforeAll`; the describe block is serial, so one worker owns it.
let results: CheckResult[] = [];
let skipped: SkippedEntry[] = [];
let adapter: AdapterRecord = { status: 'none', reason: 'not-probed' };
let userAgent = 'unknown';
let browserVersion = 'unknown';

/** Evaluates a check, records it, and fails the test softly with the line that names chart, tolerance and value. */
function check(spec: CheckSpec, measured: number): CheckResult {
  const result = evaluateCheck(spec, measured);
  results.push(result);
  expect.soft(result.passed, describeCheck(result)).toBe(true);
  return result;
}

function skipWithReason(name: string, reason: string, testInfo: TestInfo): never {
  skipped.push({ name, reason });
  testInfo.annotations.push({ type: 'skip-reason', description: reason });
  test.skip(true, reason);
  throw new Error('unreachable: test.skip(true) ends the test');
}

function requireAdapter(name: string, testInfo: TestInfo): void {
  if (adapter.status === 'none') skipWithReason(name, `no WebGPU adapter (${adapter.reason})`, testInfo);
}

function writeSummary(testInfo: TestInfo) {
  const summary = buildRunSummary({
    generatedAt: new Date().toISOString(),
    profile: PROFILE,
    strictAdapter: STRICT,
    adapter,
    checks: results,
    skipped,
    notBuilt: [...NOT_BUILT],
    environment: { userAgent, browserVersion, platform: process.platform, arch: process.arch },
  });
  const directory = testInfo.project.outputDir;
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'gpu-harness-summary.json');
  writeFileSync(file, `${JSON.stringify(summary, null, 2)}\n`);
  return { summary, file };
}

async function openPage(page: Page) {
  await page.goto('/');
  userAgent = await page.evaluate(() => navigator.userAgent);
  browserVersion = page.context().browser()?.version() ?? 'unknown';
}

type RampRun = {
  status: string;
  compilationErrors: number;
  copyBits: number[];
  storeBits: number[];
  storeLastRowBits: number[];
  uncaptured: string[];
};

/** Acquires a device in the page, runs the micro-ramp round trip once, destroys the device. */
async function runRampOnGpu(page: Page): Promise<RampRun> {
  return page.evaluate(async (urls) => {
    const { acquireDevice } = await import(/* @vite-ignore */ urls.device);
    const { createMicroRampRunner } = await import(/* @vite-ignore */ urls.roundtrip);
    const acquired = await acquireDevice((navigator as Navigator & { gpu: GPU }).gpu);
    if (acquired.status !== 'ok') {
      return {
        status: acquired.status,
        compilationErrors: -1,
        copyBits: [],
        storeBits: [],
        storeLastRowBits: [],
        uncaptured: [],
      };
    }
    const device: GPUDevice = acquired.device;
    const uncaptured: string[] = [];
    device.addEventListener('uncapturederror', (event) => {
      uncaptured.push(String((event as unknown as { error?: { message?: string } }).error?.message ?? 'unknown'));
    });
    const runner = await createMicroRampRunner(device);
    const round = await runner.run();
    await device.queue.onSubmittedWorkDone();
    device.destroy();
    return {
      status: 'ok',
      compilationErrors: runner.compilationErrors as number,
      copyBits: Array.from(round.copyBits as Uint16Array),
      storeBits: Array.from(round.storeBits as Uint16Array),
      storeLastRowBits: Array.from(round.storeLastRowBits as Uint16Array),
      uncaptured,
    };
  }, MODULES);
}

type LeakRun = {
  status: string;
  /** Ledger totals after creating one known texture and buffer set, before destroying them. */
  knownLiveBytes: number;
  knownLiveCount: number;
  knownAfterDestroyCount: number;
  deliberate: { leaked: boolean; deltaBytes: number; deltaCount: number; labels: string[] };
  deliberateAfterCleanupCount: number;
  balanced: {
    leaked: boolean;
    deltaBytes: number;
    deltaCount: number;
    iterations: number;
    created: number;
    elapsedMs: number;
  };
  balancedLiveAfter: number;
};

const BALANCED_ITERATIONS = 200;

async function runLeakAudit(page: Page): Promise<LeakRun> {
  return page.evaluate(
    async ({ urls, iterations }) => {
      const { acquireDevice } = await import(/* @vite-ignore */ urls.device);
      const { createMicroRampRunner } = await import(/* @vite-ignore */ urls.roundtrip);
      const { instrumentDevice, auditOperations } = await import(/* @vite-ignore */ urls.leak);
      const acquired = await acquireDevice((navigator as Navigator & { gpu: GPU }).gpu);
      if (acquired.status !== 'ok') throw new Error(`no device: ${acquired.status}`);
      const device: GPUDevice = acquired.device;
      const { ledger } = instrumentDevice(device);
      // GPUTextureUsage / GPUBufferUsage spelled as numbers: the e2e type environment declares neither.
      const TEXTURE_BINDING = 0x04;
      const BUFFER_COPY_DST = 0x08;

      // 1. Resources of known size through the real device: 524,288 + 65,536 + 4,096 bytes.
      const known = [
        device.createTexture({ size: [256, 256], format: 'rgba16float', usage: TEXTURE_BINDING }),
        device.createTexture({ size: [64, 64, 4], format: 'rgba8unorm', usage: TEXTURE_BINDING }),
        device.createBuffer({ size: 4096, usage: BUFFER_COPY_DST }),
      ];
      const knownLiveBytes = ledger.snapshot().liveBytes as number;
      const knownLiveCount = ledger.snapshot().liveCount as number;
      for (const resource of known) resource.destroy();
      const knownAfterDestroyCount = ledger.snapshot().liveCount as number;

      // 2. The deliberately leaked texture: made, never destroyed.
      const kept: GPUTexture[] = [];
      const leak = await auditOperations(
        ledger,
        () => {
          kept.push(
            device.createTexture({
              size: [256, 256],
              format: 'rgba16float',
              usage: TEXTURE_BINDING,
              label: 'deliberate-leak',
            })
          );
        },
        1
      );
      const labels = ledger.liveEntries().map((entry: { label: string | null }) => entry.label ?? '');
      for (const texture of kept) texture.destroy();
      const deliberateAfterCleanupCount = ledger.snapshot().liveCount as number;

      // 3. 200 balanced round trips of the micro-ramp: each makes and destroys every texture and buffer it uses.
      const runner = await createMicroRampRunner(device);
      const started = performance.now();
      const balanced = await auditOperations(
        ledger,
        async () => {
          await runner.run();
        },
        iterations
      );
      const elapsedMs = performance.now() - started;
      const out: LeakRun = {
        status: 'ok',
        knownLiveBytes,
        knownLiveCount,
        knownAfterDestroyCount,
        deliberate: { leaked: leak.leaked, deltaBytes: leak.deltaBytes, deltaCount: leak.deltaCount, labels },
        deliberateAfterCleanupCount,
        balanced: {
          leaked: balanced.leaked,
          deltaBytes: balanced.deltaBytes,
          deltaCount: balanced.deltaCount,
          iterations: balanced.iterations,
          created: balanced.after.createdCount - balanced.before.createdCount,
          elapsedMs,
        },
        balancedLiveAfter: ledger.snapshot().liveCount as number,
      };
      device.destroy();
      return out;
    },
    { urls: MODULES, iterations: BALANCED_ITERATIONS }
  );
}

type RecoveryRun = {
  firstStatus: string;
  secondStatus: string;
  /** `GPUDeviceLostInfo.reason` of the destroyed device, or `none` if `lost` did not settle in 5 s. */
  lostReason: string;
  distinctDevices: boolean;
  beforeStoreBits: number[];
  afterCopyBits: number[];
  afterStoreBits: number[];
  uncaptured: string[];
};

/** Round-trips the ramp on a device, destroys it, acquires a fresh device, and round-trips the ramp again. */
async function runDeviceRecovery(page: Page): Promise<RecoveryRun> {
  return page.evaluate(async (urls) => {
    const { acquireDevice } = await import(/* @vite-ignore */ urls.device);
    const { createMicroRampRunner } = await import(/* @vite-ignore */ urls.roundtrip);
    const gpu = (navigator as Navigator & { gpu: GPU }).gpu;
    const uncaptured: string[] = [];
    const watch = (device: GPUDevice) =>
      device.addEventListener('uncapturederror', (event) => {
        uncaptured.push(String((event as unknown as { error?: { message?: string } }).error?.message ?? 'unknown'));
      });
    const first = await acquireDevice(gpu);
    if (first.status !== 'ok') {
      return {
        firstStatus: first.status,
        secondStatus: 'not-run',
        lostReason: 'none',
        distinctDevices: false,
        beforeStoreBits: [],
        afterCopyBits: [],
        afterStoreBits: [],
        uncaptured,
      };
    }
    const firstDevice: GPUDevice = first.device;
    watch(firstDevice);
    const before = await (await createMicroRampRunner(firstDevice)).run();
    firstDevice.destroy();
    const lost = await Promise.race([
      firstDevice.lost.then((info) => info.reason as string),
      new Promise<string>((resolve) => {
        setTimeout(() => resolve('none'), 5000);
      }),
    ]);
    // The chaos: the device is gone. Recovery is asking for a fresh adapter and device, as the application does.
    const second = await acquireDevice(gpu);
    if (second.status !== 'ok') {
      return {
        firstStatus: 'ok',
        secondStatus: second.status,
        lostReason: lost,
        distinctDevices: false,
        beforeStoreBits: Array.from(before.storeBits as Uint16Array),
        afterCopyBits: [],
        afterStoreBits: [],
        uncaptured,
      };
    }
    const secondDevice: GPUDevice = second.device;
    watch(secondDevice);
    const after = await (await createMicroRampRunner(secondDevice)).run();
    await secondDevice.queue.onSubmittedWorkDone();
    secondDevice.destroy();
    return {
      firstStatus: 'ok',
      secondStatus: 'ok',
      lostReason: lost,
      distinctDevices: firstDevice !== secondDevice,
      beforeStoreBits: Array.from(before.storeBits as Uint16Array),
      afterCopyBits: Array.from(after.copyBits as Uint16Array),
      afterStoreBits: Array.from(after.storeBits as Uint16Array),
      uncaptured,
    };
  }, MODULES);
}

test.describe('GPU verification harness (PEWORK-213)', () => {
  test.describe.configure({ mode: 'serial', timeout: GPU_HARNESS_TEST_TIMEOUT_MS });

  test.beforeAll(() => {
    results = [];
    skipped = [];
    adapter = { status: 'none', reason: 'not-probed' };
  });

  // Playwright reads the first parameter as a fixture pattern, so it cannot be dropped; no fixture is needed here.
  // eslint-disable-next-line no-empty-pattern
  test.afterAll(async ({}, testInfo) => {
    const { summary, file } = writeSummary(testInfo);
    console.log(`[gpu-harness] summary: ${file} (${summary.totals.passed}/${summary.totals.checks} checks passed)`);
  });

  test('smoke: the page gets a WebGPU adapter and records whether it is software or hardware', async ({
    page,
  }, testInfo) => {
    await openPage(page);
    const snapshot = await page.evaluate(async (urls) => {
      const { takeCapabilitySnapshot } = await import(/* @vite-ignore */ urls.snapshot);
      return JSON.parse(JSON.stringify(await takeCapabilitySnapshot()));
    }, MODULES);
    adapter = describeAdapter(snapshot);
    const verdict = judgeAdapter(adapter, { profile: PROFILE, strict: STRICT });
    // Printed on purpose: this line is what a person reads to learn which machine the run was on.
    const line = `[gpu-harness] profile=${PROFILE} strict=${STRICT} adapter=${JSON.stringify(adapter)} verdict=${verdict.verdict}: ${verdict.detail}`;
    console.log(line);
    testInfo.annotations.push({ type: 'adapter', description: JSON.stringify(adapter) });
    expect(userAgent).toContain('Chrome');

    if (verdict.verdict === 'skip') skipWithReason('adapter smoke', verdict.detail, testInfo);
    check(
      {
        chart: 'harness',
        check: `adapter acceptable for profile ${PROFILE}: ${verdict.detail}`,
        tier: 'strict',
        ranOn: 'cpu',
        metric: 'adapter verdict (1 = acceptable)',
        comparator: '==',
        tolerance: 1,
      },
      verdict.verdict === 'pass' ? 1 : 0
    );
    if (adapter.status === 'available') {
      expect(['software', 'hardware']).toContain(adapter.kind);
      expect(adapter.maxTextureDimension2D).toBeGreaterThanOrEqual(8192);
    }
  });

  test('micro-ramp on the CPU: 1311 columns, every one a distinct 16-bit code, 329 half values, 6 8-bit bands', () => {
    // 0.1 * 65535 = 6553.5 and 0.12 * 65535 = 7864.2, so unorm16 holds codes 6554 to 7864: 1311.
    const base = { chart: 'micro-ramp', tier: 'strict', ranOn: 'cpu', comparator: '==' } as const;
    check({ ...base, check: 'width', metric: 'columns', tolerance: 1311 }, RAMP.length);
    check(
      { ...base, check: 'distinct float32 values', metric: 'distinct values', tolerance: 1311 },
      distinctCount(RAMP)
    );
    check(
      { ...base, check: 'distinct unorm16 codes', metric: 'distinct codes', tolerance: 1311 },
      distinctCount(microRampUnorm16())
    );
    // Half precision has 2^-14 between values here, so the range holds 329 of them (bit patterns 11878 to 12206).
    check(
      { ...base, check: 'distinct binary16 codes', metric: 'distinct codes', tolerance: 329 },
      distinctCount(RAMP_HALF_BITS)
    );
    // The 8-bit world collapses it to codes 26 to 31: the figure a banding pipeline would produce.
    check(
      { ...base, check: 'distinct unorm8 codes (what 8 bits would keep)', metric: 'distinct codes', tolerance: 6 },
      distinctCount(microRampUnorm8())
    );
  });

  test('slanted edge on the CPU: angle 5.1944 degrees, 10-90 rise 0.8089 px against the geometric 0.7967, a blur measures wider', () => {
    const base = { chart: 'slanted-edge', tier: 'strict', ranOn: 'cpu' } as const;
    // The edge advances one pixel every 11 rows: atan(1/11) = 5.194428907734806 degrees.
    check(
      {
        ...base,
        check: 'edge angle matches atan(1/11)',
        metric: 'abs(angle - 5.194428907734806)',
        comparator: '<=',
        tolerance: 1e-12,
        unit: 'deg',
      },
      Math.abs(slantedEdgeAngleDegrees() - 5.194428907734806)
    );
    const rise = riseDistance(edgeSpreadFunction(slantedEdgeImage()));
    // Geometry: a unit pixel projected on the edge normal is a trapezoid; its 10-90 rise is 0.796715 px.
    check(
      {
        ...base,
        check: 'measured rise within the edge-spread tolerance of the geometric rise',
        metric: 'abs(rise - 0.796715)',
        comparator: '<=',
        tolerance: 0.05,
        unit: 'px',
      },
      Math.abs(rise - 0.796714565174163)
    );
    // Negative control: an order-8 binomial blur (sigma 1.47) must read about 4.7 times wider.
    const blurred = riseDistance(edgeSpreadFunction(blurredSlantedEdge(8)));
    check(
      {
        ...base,
        check: 'a blurred edge measures wider (negative control)',
        metric: 'blurred rise / sharp rise',
        comparator: '>=',
        tolerance: 3,
      },
      blurred / rise
    );
  });

  test('seam torture on the CPU: a correct tiling leaves no seam, three broken tilings are caught', () => {
    const base = { chart: 'seam-torture', tier: 'strict', ranOn: 'cpu' } as const;
    const correct = measureSeam({ kind: 'correct' });
    check(
      {
        ...base,
        check: '773x519 selection at (61, 53), correct tiling vs monolithic',
        metric: 'max boundary discontinuity',
        comparator: '<',
        tolerance: SEAM_GATE,
      },
      correct.discontinuity
    );
    check(
      {
        ...base,
        check: 'correct tiling is the monolithic result',
        metric: 'max abs delta',
        comparator: '<=',
        tolerance: 0,
      },
      correct.maxDelta
    );
    // Negative controls: each of these MUST exceed the gate, or the gate could not see a seam.
    const control = { ...base, comparator: '>=', tolerance: SEAM_GATE } as const;
    check(
      {
        ...control,
        check: 'negative control: tiles blurred independently leave a seam',
        metric: 'max boundary discontinuity',
      },
      measureSeam({ kind: 'independent' }).discontinuity
    );
    check(
      {
        ...control,
        check: 'negative control: halo of 4 of 8 pixels leaves a seam',
        metric: 'max boundary discontinuity',
      },
      measureSeam({ kind: 'short-halo', halo: 4 }).discontinuity
    );
    check(
      {
        ...control,
        check: `negative control: no corner halo errs inside the ${CORNER_WINDOW}-pixel corner windows`,
        metric: 'max abs delta at tile corners',
      },
      measureSeam({ kind: 'no-corner-halo' }).cornerDelta
    );
  });

  test('micro-ramp on the GPU: a copy and a compute store through rgba16float, read back against the CPU reference', async ({
    page,
  }, testInfo) => {
    requireAdapter('micro-ramp on the GPU', testInfo);
    await openPage(page);
    const run = await runRampOnGpu(page);
    expect(run.status).toBe('ok');
    expect(run.compilationErrors).toBe(0);
    expect(run.uncaptured).toEqual([]);
    expect(run.copyBits).toHaveLength(MICRO_RAMP_WIDTH);
    expect(run.storeBits).toHaveLength(MICRO_RAMP_WIDTH);

    const copyBits = Uint16Array.from(run.copyBits);
    const storeBits = Uint16Array.from(run.storeBits);
    const decode = (bits: Uint16Array) => Float32Array.from(bits, halfBitsToFloat);
    const bitDelta = (a: Uint16Array, b: Uint16Array) => {
      let worst = 0;
      for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i]! - b[i]!));
      return worst;
    };
    const base = { chart: 'micro-ramp', tier: 'tolerant', ranOn: 'gpu' } as const;

    // COPY: no arithmetic touches the bits, so the tolerance is zero.
    check(
      {
        ...base,
        check: 'copy route returns the written half bits',
        metric: 'max bit-pattern delta',
        comparator: '<=',
        tolerance: 0,
      },
      bitDelta(copyBits, RAMP_HALF_BITS)
    );
    check(
      {
        ...base,
        check: 'copy route keeps every binary16 step',
        metric: 'distinct codes',
        comparator: '==',
        tolerance: 329,
      },
      distinctCount(copyBits)
    );

    // STORE: the GPU rounds float32 to binary16. The WebGPU specification allows either rounding
    // direction here, so the tolerance is one half step: 1 in the bit pattern, 2^-14 in value.
    check(
      {
        ...base,
        check: 'store route rounds to within one half step of the CPU reference',
        metric: 'max bit-pattern delta',
        comparator: '<=',
        tolerance: 1,
      },
      bitDelta(storeBits, RAMP_HALF_BITS)
    );
    // Round-toward-zero loses the top code (12206 becomes 12205): 328 distinct. Anything lower is banding.
    check(
      {
        ...base,
        check: 'store route keeps the steps: at most one code lost to rounding direction',
        metric: 'distinct codes',
        comparator: '>=',
        tolerance: 328,
      },
      distinctCount(storeBits)
    );
    check(
      {
        ...base,
        check: 'store route value error against the float32 ramp',
        metric: 'max abs delta',
        comparator: '<=',
        tolerance: HALF_STEP,
      },
      maxAbsDelta(RAMP, decode(storeBits))
    );
    check(
      {
        ...base,
        check: 'store route PSNR against the float32 ramp',
        metric: 'PSNR',
        comparator: '>=',
        tolerance: 80,
        unit: 'dB',
      },
      psnrDb(RAMP, decode(storeBits))
    );
    // As RGBA grey (linear) so the delta E_OK helper reads it; 5e-4 is roughly five times a half step in lightness.
    const grey = (values: Float32Array) => {
      const out = new Float32Array(values.length * 4);
      values.forEach((v, i) => out.set([v, v, v, 1], i * 4));
      return out;
    };
    check(
      {
        ...base,
        check: 'store route colour error against the float32 ramp',
        metric: 'max delta E_OK',
        comparator: '<=',
        tolerance: 5e-4,
      },
      maxDeltaEOk(grey(RAMP), grey(decode(storeBits)), 4)
    );
    check(
      {
        ...base,
        check: 'store route writes every row alike',
        metric: 'max bit-pattern delta, first vs last row',
        comparator: '<=',
        tolerance: 0,
      },
      bitDelta(storeBits, Uint16Array.from(run.storeLastRowBits))
    );
    // Negative control: the unorm8 quantisation of the same ramp would be far outside the value tolerance.
    const quantised = Float32Array.from(microRampUnorm8(), (c) => c / 255);
    check(
      {
        ...base,
        tier: 'tolerant',
        ranOn: 'cpu',
        check: 'negative control: an 8-bit quantised ramp is outside the value tolerance',
        metric: 'max abs delta',
        comparator: '>=',
        tolerance: HALF_STEP * 8,
      },
      maxAbsDelta(RAMP, quantised)
    );
  });

  test('leak audit on the GPU: a deliberately leaked texture is caught, 200 balanced round trips leak nothing', async ({
    page,
  }, testInfo) => {
    requireAdapter('leak audit on the GPU', testInfo);
    await openPage(page);
    const run = await runLeakAudit(page);
    const base = { chart: 'leak-auditor', tier: 'tolerant', ranOn: 'gpu' } as const;

    // Byte formula on the real device: 256*256*8 + 64*64*4 layers*4 + 4096 = 524,288 + 65,536 + 4,096.
    check(
      {
        ...base,
        check: 'wrapped device counts known resources in bytes',
        metric: 'live bytes',
        comparator: '==',
        tolerance: 593_920,
      },
      run.knownLiveBytes
    );
    check(
      {
        ...base,
        check: 'wrapped device counts known resources',
        metric: 'live resources',
        comparator: '==',
        tolerance: 3,
      },
      run.knownLiveCount
    );
    check(
      {
        ...base,
        check: 'destroying them releases them',
        metric: 'live resources after destroy',
        comparator: '<=',
        tolerance: 0,
      },
      run.knownAfterDestroyCount
    );

    // Negative control: the auditor MUST see a texture that is made and never destroyed.
    check(
      {
        ...base,
        check: 'deliberately leaked 256x256 rgba16float texture is caught',
        metric: 'leaked bytes reported',
        comparator: '==',
        tolerance: 524_288,
      },
      run.deliberate.deltaBytes
    );
    check(
      {
        ...base,
        check: 'the leak is named by its label',
        metric: 'leaked resources named deliberate-leak',
        comparator: '==',
        tolerance: 1,
      },
      run.deliberate.labels.filter((l) => l === 'deliberate-leak').length
    );
    check(
      {
        ...base,
        check: 'cleaning the deliberate leak up brings the ledger back',
        metric: 'live resources after cleanup',
        comparator: '<=',
        tolerance: 0,
      },
      run.deliberateAfterCleanupCount
    );

    // The audit proper.
    check(
      {
        ...base,
        check: `${BALANCED_ITERATIONS} micro-ramp round trips leave no live resource`,
        metric: 'leaked resources',
        comparator: '<=',
        tolerance: 0,
      },
      run.balanced.deltaCount
    );
    check(
      {
        ...base,
        check: `${BALANCED_ITERATIONS} micro-ramp round trips leave no live byte`,
        metric: 'leaked bytes',
        comparator: '<=',
        tolerance: 0,
        unit: 'B',
      },
      run.balanced.deltaBytes
    );
    // A wrapper that recorded nothing would also read as "no leak": seven resources per round trip must be seen.
    check(
      {
        ...base,
        check: 'the auditor saw the allocations it is meant to count',
        metric: 'allocations observed',
        comparator: '>=',
        tolerance: 7 * BALANCED_ITERATIONS,
      },
      run.balanced.created
    );
    check(
      {
        ...base,
        check: 'the device ends with nothing live',
        metric: 'live resources at the end',
        comparator: '<=',
        tolerance: 0,
      },
      run.balancedLiveAfter
    );
    // Advisory: a wall time is not a hardware timing, and never fails the run.
    check(
      {
        chart: 'leak-auditor',
        check: `${BALANCED_ITERATIONS} round trips, wall time (advisory: not a timing gate)`,
        tier: 'advisory',
        ranOn: 'gpu',
        metric: 'elapsed',
        comparator: '<=',
        tolerance: 60_000,
        unit: 'ms',
      },
      run.balanced.elapsedMs
    );
  });

  test('chaos: a destroyed device is replaced by acquireDevice and the ramp round-trips again', async ({
    page,
  }, testInfo) => {
    requireAdapter('chaos: device.destroy then acquireDevice', testInfo);
    await openPage(page);
    const run = await runDeviceRecovery(page);
    const base = { chart: 'chaos-device-destroy', tier: 'tolerant', ranOn: 'gpu' } as const;
    const flag = (value: boolean) => (value ? 1 : 0);
    const bitDelta = (a: ArrayLike<number>, b: ArrayLike<number>) => {
      if (a.length !== b.length || a.length === 0) return Number.NaN;
      let worst = 0;
      for (let i = 0; i < a.length; i++) worst = Math.max(worst, Math.abs(a[i]! - b[i]!));
      return worst;
    };
    check(
      { ...base, check: 'both devices were granted', metric: 'devices granted', comparator: '==', tolerance: 2 },
      flag(run.firstStatus === 'ok') + flag(run.secondStatus === 'ok')
    );
    // The destruction is real: the browser reports the first device lost, and says it was destroyed on purpose.
    check(
      {
        ...base,
        check: 'the first device reports lost with reason "destroyed"',
        metric: 'reason is destroyed (1 = yes)',
        comparator: '==',
        tolerance: 1,
      },
      flag(run.lostReason === 'destroyed')
    );
    check(
      {
        ...base,
        check: 'recovery gives a different device object',
        metric: 'devices are distinct (1 = yes)',
        comparator: '==',
        tolerance: 1,
      },
      flag(run.distinctDevices)
    );
    check(
      {
        ...base,
        check: 'no uncaptured GPU error on either device',
        metric: 'uncaptured errors',
        comparator: '<=',
        tolerance: 0,
      },
      run.uncaptured.length
    );
    // After recovery the same round trip gives the same bytes: the copy route exactly the CPU reference, the store route what it gave before.
    check(
      {
        ...base,
        check: 'recovered copy route returns the written half bits',
        metric: 'max bit-pattern delta',
        comparator: '<=',
        tolerance: 0,
      },
      bitDelta(run.afterCopyBits, RAMP_HALF_BITS)
    );
    check(
      {
        ...base,
        check: 'recovered store route matches the store route before the loss',
        metric: 'max bit-pattern delta',
        comparator: '<=',
        tolerance: 0,
      },
      bitDelta(run.afterStoreBits, run.beforeStoreBits)
    );
    check(
      {
        ...base,
        check: 'recovered store route is within one half step of the CPU reference',
        metric: 'max bit-pattern delta',
        comparator: '<=',
        tolerance: 1,
      },
      bitDelta(run.afterStoreBits, RAMP_HALF_BITS)
    );
  });

  // eslint-disable-next-line no-empty-pattern -- Playwright reads the first parameter as a fixture pattern; none is needed.
  test('the run summary has checks, and none failed', async ({}, testInfo) => {
    const { summary, file } = writeSummary(testInfo);
    await testInfo.attach('gpu-harness-summary.json', { path: file, contentType: 'application/json' });
    expect(summary.totals.checks, 'a run with no checks verified nothing').toBeGreaterThan(0);
    expect(summary.failures).toEqual([]);
    expect(summary.passed).toBe(true);
  });
});
