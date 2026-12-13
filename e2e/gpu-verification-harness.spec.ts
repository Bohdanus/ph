/**
 * PEWORK-213: the headless GPU verification harness, in a real browser.
 *
 * What it checks, and on what:
 *  - SMOKE: the page asks for a WebGPU adapter, prints what it got (vendor, architecture, whether it
 *    is a software rasterizer, features, limits) and records `software` or `hardware`. Under
 *    `playwright.gpu.config.ts` (strict) NO ADAPTER FAILS the run, so a machine where only WebGL2
 *    works cannot pass; under the shared configuration it is skipped with the reason recorded.
 *    Under the `software` profile a hardware adapter FAILS too (the launch flags did not take).
 *  - CHARTS on the CPU (strict tier): the 16-bit micro-ramp, the slanted edge, the seam torture with
 *    its negative controls, the Siemens star, and the colour fixtures (Macbeth patches and skin ramp,
 *    the 5x clipped night chart, the hair over cyan). These need no adapter and always run.
 *  - MICRO-RAMP on the GPU (tolerant tier): the ramp through an rgba16float texture, by a copy and by
 *    a compute-shader store, read back and compared with the CPU reference. The tolerance of each
 *    check is written beside it.
 *  - COLOUR FIXTURES on the GPU (tolerant tier): the Macbeth chart, the skin ramp, the night chart and
 *    the hair composite through the same compute-shader store, judged by delta E_OK, 8-bit codes,
 *    relative error and matte error.
 *  - SEAM TORTURE on the GPU (tolerant tier): a WGSL tiled blur with the CPU reference's halo rule,
 *    against the CPU monolithic result; a halo that is too small must be caught on the GPU too.
 *  - LEAK AUDIT on the GPU: the wrapped device counts what it creates and destroys; a deliberately
 *    leaked texture is caught, and 200 balanced round trips leak nothing.
 *
 *  - CHAOS, the one GPU injection built: `device.destroy()` on a working device, then `acquireDevice` for a
 *    fresh one that round-trips the ramp again. (Mid-stroke destruction, memory.grow and quota errors are
 *    not built; the pointercancel cases run on the real application in `gpu-harness-chaos-app.spec.ts`.)
 *  - WEBGL2, under `playwright.gpu.config.ts` only: a WebGL2 context exists, its renderer matches the
 *    profile (SwiftShader for `software` and `webgl2`), and an RGBA8 texture drawn through a full-screen
 *    pass reads back bit-exact. This is the one GPU check the `webgl2` profile can run.
 *
 * The `webgl2` profile (`PH_GPU_PROFILE=webgl2`) launches a browser with no WebGPU adapter. There the
 * smoke test PASSES on "no adapter" (and fails if one exists), every WebGPU-only test below SKIPS with
 * the reason it needs WebGPU (WGSL compute shaders, rgba16float storage textures, `GPUDevice`), and the
 * CPU charts and the WebGL2 check run.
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
import {
  CORNER_WINDOW,
  measureSeam,
  measureSeamOutput,
  monolithicOperation,
  SEAM_GATE,
  seamSource,
  tiledOperation,
} from '../src/engine/verification/chart-seam-torture.ts';
import {
  blurredSiemensStar,
  gaussianCutoffEstimate,
  siemensCutoffRadius,
  siemensStarImage,
} from '../src/engine/verification/chart-siemens-star.ts';
import {
  colourRoundTrip,
  COLOUR_ROUND_TRIP_TOLERANCE,
  MACBETH_HEIGHT,
  MACBETH_PATCHES,
  MACBETH_WIDTH,
  macbethLinearRgba,
  macbethPatchLinear,
  rampShape,
  SKIN_RAMP_STEPS,
  skinRampLinearRgba,
  viaHalf,
} from '../src/engine/verification/chart-macbeth.ts';
import {
  greyToRgba,
  NIGHT_HEIGHT,
  NIGHT_WIDTH,
  nightClipped,
  nightPreservation,
  rgbaChannel,
} from '../src/engine/verification/chart-night-clipped.ts';
import {
  differenceMatteReport,
  HAIR_HEIGHT,
  HAIR_WIDTH,
  hairComposite,
  hardKeyReport,
} from '../src/engine/verification/chart-hair-over-cyan.ts';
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
  store: '/src/engine/verification/gpu-rgba16-store.ts',
  seam: '/src/engine/verification/gpu-seam.ts',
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
/** Facts learned during the run that belong in the summary's `environment` (the WebGL2 renderer). */
let environmentExtra: Record<string, string> = {};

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

/**
 * Why each GPU check needs WebGPU and cannot run on WebGL2. Stated beside the skip so a reader of a
 * `webgl2` run learns what was not covered and why, not just that a number of tests skipped.
 */
const WEBGPU_ONLY = {
  microRamp: 'a copy into and a WGSL compute store of an rgba16float texture (WebGL2 has no compute shaders)',
  colourFixtures: 'a WGSL compute store of float32 fixtures into an rgba16float storage texture',
  seam: 'a WGSL tiled-blur compute shader over storage buffers',
  leakAudit: 'a wrapped GPUDevice that counts the textures and buffers it creates and destroys',
  chaos: 'GPUDevice.destroy() and acquireDevice() on the WebGPU device',
} as const;

function requireAdapter(name: string, why: string, testInfo: TestInfo): void {
  if (adapter.status !== 'none') return;
  const reason =
    PROFILE === 'webgl2'
      ? `WebGPU-only (needs ${why}); the webgl2 profile has no WebGPU adapter (${adapter.reason})`
      : `no WebGPU adapter (${adapter.reason})`;
  skipWithReason(name, reason, testInfo);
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
    environment: { userAgent, browserVersion, platform: process.platform, arch: process.arch, ...environmentExtra },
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

/** Bytes of a typed array as base64: `page.evaluate` carries JSON, not typed arrays. */
function toBase64(view: ArrayBufferView): string {
  return Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString('base64');
}

function float32FromBase64(text: string): Float32Array {
  const bytes = Uint8Array.from(Buffer.from(text, 'base64'));
  return new Float32Array(bytes.buffer, 0, bytes.byteLength / 4);
}

function uint16FromBase64(text: string): Uint16Array {
  const bytes = Uint8Array.from(Buffer.from(text, 'base64'));
  return new Uint16Array(bytes.buffer, 0, bytes.byteLength / 2);
}

type StoreFixture = { name: string; width: number; height: number; data: string };

type StoreRun = {
  status: string;
  compilationErrors: number;
  uncaptured: string[];
  /** Fixture name to the base64 of the binary16 bit patterns read back, four per texel. */
  bits: Record<string, string>;
};

/** Stores each fixture (float32 RGBA) into an rgba16float texture with a compute shader and reads it back. */
async function runStoreOnGpu(page: Page, fixtures: StoreFixture[]): Promise<StoreRun> {
  return page.evaluate(
    async ({ urls, items }) => {
      const { acquireDevice } = await import(/* @vite-ignore */ urls.device);
      const { createRgba16StoreRunner } = await import(/* @vite-ignore */ urls.store);
      const acquired = await acquireDevice((navigator as Navigator & { gpu: GPU }).gpu);
      const bits: Record<string, string> = {};
      const uncaptured: string[] = [];
      if (acquired.status !== 'ok')
        return { status: acquired.status as string, compilationErrors: -1, uncaptured, bits };
      const device: GPUDevice = acquired.device;
      device.addEventListener('uncapturederror', (event) => {
        uncaptured.push(String((event as unknown as { error?: { message?: string } }).error?.message ?? 'unknown'));
      });
      const decode = (text: string): Float32Array => {
        const raw = atob(text);
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        return new Float32Array(bytes.buffer, 0, bytes.byteLength / 4);
      };
      const encode = (view: Uint16Array): string => {
        const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
        let text = '';
        for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return btoa(text);
      };
      const runner = await createRgba16StoreRunner(device);
      for (const item of items) {
        bits[item.name] = encode(await runner.run(decode(item.data), item.width, item.height));
      }
      await device.queue.onSubmittedWorkDone();
      device.destroy();
      return { status: 'ok', compilationErrors: runner.compilationErrors as number, uncaptured, bits };
    },
    { urls: MODULES, items: fixtures }
  );
}

type SeamRun = {
  status: string;
  compilationErrors: number;
  uncaptured: string[];
  /** Halo to the base64 of the 1024 x 768 float32 result. */
  outputs: Record<string, string>;
};

/** Runs the WGSL tiled blur on `source` once for each halo. */
async function runSeamOnGpu(page: Page, source: Float32Array, halos: number[]): Promise<SeamRun> {
  return page.evaluate(
    async ({ urls, data, list }) => {
      const { acquireDevice } = await import(/* @vite-ignore */ urls.device);
      const { createGpuSeamRunner } = await import(/* @vite-ignore */ urls.seam);
      const acquired = await acquireDevice((navigator as Navigator & { gpu: GPU }).gpu);
      const outputs: Record<string, string> = {};
      const uncaptured: string[] = [];
      if (acquired.status !== 'ok') {
        return { status: acquired.status as string, compilationErrors: -1, uncaptured, outputs };
      }
      const device: GPUDevice = acquired.device;
      device.addEventListener('uncapturederror', (event) => {
        uncaptured.push(String((event as unknown as { error?: { message?: string } }).error?.message ?? 'unknown'));
      });
      const raw = atob(data);
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      const canvas = new Float32Array(bytes.buffer, 0, bytes.byteLength / 4);
      const runner = await createGpuSeamRunner(device);
      for (const halo of list) {
        const result: Float32Array = await runner.run(canvas, halo);
        const view = new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
        let text = '';
        for (let i = 0; i < view.length; i += 0x8000) text += String.fromCharCode(...view.subarray(i, i + 0x8000));
        outputs[String(halo)] = btoa(text);
      }
      await device.queue.onSubmittedWorkDone();
      device.destroy();
      return { status: 'ok', compilationErrors: runner.compilationErrors as number, uncaptured, outputs };
    },
    { urls: MODULES, data: toBase64(source), list: halos }
  );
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

type Webgl2Run = {
  available: boolean;
  renderer: string;
  glError: number;
  /** RGBA bytes read back from the framebuffer, row-major, one row. */
  pixels: number[];
};

/**
 * Draws an RGBA8 texture into an RGBA8 framebuffer with a full-screen triangle that fetches each texel
 * by integer coordinate (no filtering, no blending), and reads the framebuffer back. A conformant
 * implementation converts 8-bit unorm to float and back without changing a code, so the bytes must come
 * back identical; any difference is a defect in the context, not noise.
 */
async function runWebgl2RoundTrip(page: Page, width: number, texels: number[]): Promise<Webgl2Run> {
  return page.evaluate(
    ({ w, data }) => {
      const canvas = document.createElement('canvas');
      const gl = canvas.getContext('webgl2', { antialias: false, alpha: true, premultipliedAlpha: false });
      if (!gl) return { available: false, renderer: 'no WebGL2', glError: -1, pixels: [] };
      const debug = gl.getExtension('WEBGL_debug_renderer_info');
      const renderer = String(gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
      const compile = (type: number, source: string) => {
        const shader = gl.createShader(type)!;
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? 'shader');
        return shader;
      };
      const program = gl.createProgram()!;
      gl.attachShader(
        program,
        compile(
          gl.VERTEX_SHADER,
          '#version 300 es\nvoid main(){ vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }'
        )
      );
      gl.attachShader(
        program,
        compile(
          gl.FRAGMENT_SHADER,
          '#version 300 es\nprecision highp float; uniform highp sampler2D uTex; out vec4 o; void main(){ o = texelFetch(uTex, ivec2(gl_FragCoord.xy), 0); }'
        )
      );
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) ?? 'link');
      const source = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, source);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(data));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      const target = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, target);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, 1);
      const framebuffer = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
        throw new Error('framebuffer incomplete');
      gl.viewport(0, 0, w, 1);
      gl.disable(gl.BLEND);
      gl.useProgram(program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, source);
      gl.uniform1i(gl.getUniformLocation(program, 'uTex'), 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const out = new Uint8Array(w * 4);
      gl.readPixels(0, 0, w, 1, gl.RGBA, gl.UNSIGNED_BYTE, out);
      return { available: true, renderer, glError: gl.getError(), pixels: Array.from(out) };
    },
    { w: width, data: texels }
  );
}

test.describe('GPU verification harness (PEWORK-213)', () => {
  test.describe.configure({ mode: 'serial', timeout: GPU_HARNESS_TEST_TIMEOUT_MS });

  test.beforeAll(() => {
    results = [];
    skipped = [];
    adapter = { status: 'none', reason: 'not-probed' };
    environmentExtra = {};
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

  test('siemens star on the CPU: 48 spokes, a blur moves the half-contrast cutoff radius outward', () => {
    const base = { chart: 'siemens-star', tier: 'strict', ranOn: 'cpu' } as const;
    const sharp = siemensCutoffRadius(siemensStarImage());
    const order4 = siemensCutoffRadius(blurredSiemensStar(4));
    const order16 = siemensCutoffRadius(blurredSiemensStar(16));
    // The independent implementation gave 13.4779 px for the sharp star and 84.2100 px for sigma 2 (order 16).
    check(
      {
        ...base,
        check: 'sharp star cutoff radius matches the independent implementation',
        metric: 'abs(r_c - 13.477942936644022)',
        comparator: '<=',
        tolerance: 1e-6,
        unit: 'px',
      },
      Math.abs(sharp - 13.477942936644022)
    );
    check(
      {
        ...base,
        check: 'sigma 2 (order 16) cutoff radius matches the independent implementation',
        metric: 'abs(r_c - 84.21003668973722)',
        comparator: '<=',
        tolerance: 1e-6,
        unit: 'px',
      },
      Math.abs(order16 - 84.21003668973722)
    );
    // Negative controls: a blur must read a LARGER cutoff radius, and a larger blur a larger one still.
    check(
      {
        ...base,
        check: 'a blur of sigma 1 (order 4) reads a larger cutoff radius than the sharp star (negative control)',
        metric: 'r_c(blurred) - r_c(sharp)',
        comparator: '>=',
        tolerance: 25,
        unit: 'px',
      },
      order4 - sharp
    );
    check(
      {
        ...base,
        check: 'sigma 2 reads a larger cutoff radius than sigma 1 (negative control)',
        metric: 'r_c(order 16) - r_c(order 4)',
        comparator: '>=',
        tolerance: 30,
        unit: 'px',
      },
      order16 - order4
    );
    // Scale cross-check: the isotropic Gaussian estimate N * sigma / sqrt(2 ln 2) = 81.5 px for sigma 2.
    check(
      {
        ...base,
        check: 'sigma 2 cutoff radius is within 10 percent of the Gaussian estimate',
        metric: 'abs(r_c / estimate - 1)',
        comparator: '<=',
        tolerance: 0.1,
      },
      Math.abs(order16 / gaussianCutoffEstimate(2) - 1)
    );
  });

  test('colour fixtures on the CPU: Macbeth patches and skin ramp, 5x clipped night chart, hair-over-cyan cutout', () => {
    const tolerance = COLOUR_ROUND_TRIP_TOLERANCE;
    const eightBit = (rgba: Float32Array) =>
      Float32Array.from(rgba, (v, i) => (i % 4 === 3 ? v : Math.round(v * 255) / 255));

    // MACBETH: 24 approximate patches as a fixture; a half-precision round trip must not move a colour.
    const macbeth = macbethLinearRgba();
    const macbethBase = { chart: 'macbeth', tier: 'strict', ranOn: 'cpu' } as const;
    const macbethHalf = colourRoundTrip(macbeth, viaHalf(macbeth));
    check(
      { ...macbethBase, check: 'patch count', metric: 'patches', comparator: '==', tolerance: 24 },
      MACBETH_PATCHES.length
    );
    check(
      {
        ...macbethBase,
        check: 'binary16 round trip colour error (worst patch: white, 9.4e-5 in the independent run)',
        metric: 'max delta E_OK',
        comparator: '<=',
        tolerance,
      },
      macbethHalf.maxDeltaE
    );
    check(
      {
        ...macbethBase,
        check: 'binary16 round trip keeps every 8-bit sRGB code',
        metric: 'pixels whose code changed',
        comparator: '<=',
        tolerance: 0,
      },
      macbethHalf.codeMismatches
    );
    check(
      {
        ...macbethBase,
        check: 'negative control: linear light stored in 8 bits is far outside the tolerance',
        metric: 'max delta E_OK',
        comparator: '>=',
        tolerance: 4 * tolerance,
      },
      colourRoundTrip(macbeth, eightBit(macbeth)).maxDeltaE
    );

    // SKIN RAMP: 33 steps, dark skin to light skin in linear light.
    const ramp = skinRampLinearRgba();
    const rampBase = { chart: 'skin-ramp', tier: 'strict', ranOn: 'cpu' } as const;
    check(
      { ...rampBase, check: 'step count', metric: 'steps', comparator: '==', tolerance: 33 },
      ramp.length / 4 === SKIN_RAMP_STEPS ? SKIN_RAMP_STEPS : ramp.length / 4
    );
    check(
      {
        ...rampBase,
        check: 'step 0 is the dark skin patch, exactly',
        metric: 'max abs delta',
        comparator: '<=',
        tolerance: 0,
      },
      maxAbsDelta(ramp.subarray(0, 3), macbethPatchLinear(0).map(Math.fround))
    );
    check(
      {
        ...rampBase,
        check: 'the last step is the light skin patch, exactly',
        metric: 'max abs delta',
        comparator: '<=',
        tolerance: 0,
      },
      maxAbsDelta(ramp.subarray(32 * 4, 32 * 4 + 3), macbethPatchLinear(1).map(Math.fround))
    );
    check(
      {
        ...rampBase,
        check: 'every step rises in Oklab lightness (smallest designed step 0.00527)',
        metric: 'smallest lightness step',
        comparator: '>=',
        tolerance: 0.005,
      },
      rampShape(ramp).minLightnessStep
    );
    const rampHalf = colourRoundTrip(ramp, viaHalf(ramp));
    check(
      {
        ...rampBase,
        check: 'binary16 round trip colour error',
        metric: 'max delta E_OK',
        comparator: '<=',
        tolerance,
      },
      rampHalf.maxDeltaE
    );
    check(
      {
        ...rampBase,
        check: 'binary16 round trip (to nearest) keeps all 33 8-bit sRGB codes (the independent run)',
        metric: 'pixels whose code changed',
        comparator: '<=',
        tolerance: 0,
      },
      rampHalf.codeMismatches
    );

    // NIGHT: a dark gradient times 5, clipped at 1; the dark region keeps half precision, the plateau is exact.
    const night = nightClipped();
    const nightBase = { chart: 'night-clipped', tier: 'strict', ranOn: 'cpu' } as const;
    const nightHalf = nightPreservation(rgbaChannel(viaHalf(greyToRgba(night)), 0));
    check(
      {
        ...nightBase,
        check: 'binary16 keeps the dark region to 2^-11 relative error (round to nearest)',
        metric: 'max relative error',
        comparator: '<=',
        tolerance: 2 ** -11,
      },
      nightHalf.darkMaxRelativeError
    );
    check(
      {
        ...nightBase,
        check: 'the plateau stays exactly 1.0',
        metric: 'plateau pixels that moved',
        comparator: '<=',
        tolerance: 0,
      },
      nightHalf.plateauMisses
    );
    check(
      {
        ...nightBase,
        check: 'the clip line has not moved',
        metric: 'plateau pixels',
        comparator: '==',
        tolerance: 8512,
      },
      nightHalf.plateauPixels
    );
    check(
      {
        ...nightBase,
        check: 'negative control: an 8-bit store loses the darkest pixels outright',
        metric: 'max relative error',
        comparator: '>=',
        tolerance: 0.5,
      },
      nightPreservation(Float32Array.from(night, (v) => Math.round(v * 255) / 255)).darkMaxRelativeError
    );
    check(
      {
        ...nightBase,
        check: 'negative control: a soft clip at 0.95 moves the plateau',
        metric: 'plateau pixels that moved',
        comparator: '>=',
        tolerance: 1,
      },
      nightPreservation(Float32Array.from(night, (v) => Math.min(v, 0.95))).plateauMisses
    );

    // HAIR over cyan: a cutout judged against the analytic composite.
    const composite = hairComposite();
    const hairBase = { chart: 'hair-over-cyan', tier: 'strict', ranOn: 'cpu' } as const;
    const exact = differenceMatteReport(composite);
    const hard = hardKeyReport(composite);
    const half = differenceMatteReport(viaHalf(composite));
    check(
      {
        ...hairBase,
        check: 'difference-matte cutout of the exact composite recovers the matte',
        metric: 'matte error',
        comparator: '<=',
        tolerance: 1e-12,
      },
      exact.matteError
    );
    check(
      {
        ...hairBase,
        check: 'difference-matte cutout recovers the hair colour on the edge pixels',
        metric: 'edge colour contamination (delta E_OK)',
        comparator: '<=',
        tolerance: 1e-12,
      },
      exact.edgeContamination
    );
    check(
      {
        ...hairBase,
        check: 'negative control: a hard key at 0.5 has a matte error of half',
        metric: 'matte error',
        comparator: '>=',
        tolerance: 0.4,
      },
      hard.matteError
    );
    check(
      {
        ...hairBase,
        check: 'negative control: a hard key leaves cyan in the fringe',
        metric: 'edge colour contamination (delta E_OK)',
        comparator: '>=',
        tolerance: 0.1,
      },
      hard.edgeContamination
    );
    // Round to nearest binary16 moves a composite channel by at most 2^-11 relative: matte error at most 5.02e-4.
    check(
      {
        ...hairBase,
        check: 'binary16 composite still cuts out: matte error',
        metric: 'matte error',
        comparator: '<=',
        tolerance: 5.1e-4,
      },
      half.matteError
    );
    check(
      {
        ...hairBase,
        check: 'binary16 composite still cuts out: edge colour contamination (3.3e-3 in the independent run)',
        metric: 'edge colour contamination (delta E_OK)',
        comparator: '<=',
        tolerance: 5e-3,
      },
      half.edgeContamination
    );
  });

  test('micro-ramp on the GPU: a copy and a compute store through rgba16float, read back against the CPU reference', async ({
    page,
  }, testInfo) => {
    requireAdapter('micro-ramp on the GPU', WEBGPU_ONLY.microRamp, testInfo);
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

  test('colour fixtures on the GPU: Macbeth, skin ramp, night chart and hair composite through an rgba16float store', async ({
    page,
  }, testInfo) => {
    requireAdapter('colour fixtures on the GPU', WEBGPU_ONLY.colourFixtures, testInfo);
    await openPage(page);
    const macbeth = macbethLinearRgba();
    const ramp = skinRampLinearRgba();
    const night = greyToRgba(nightClipped());
    const composite = hairComposite();
    const run = await runStoreOnGpu(page, [
      { name: 'macbeth', width: MACBETH_WIDTH, height: MACBETH_HEIGHT, data: toBase64(macbeth) },
      { name: 'ramp', width: SKIN_RAMP_STEPS, height: 1, data: toBase64(ramp) },
      { name: 'night', width: NIGHT_WIDTH, height: NIGHT_HEIGHT, data: toBase64(night) },
      { name: 'hair', width: HAIR_WIDTH, height: HAIR_HEIGHT, data: toBase64(composite) },
    ]);
    expect(run.status).toBe('ok');
    expect(run.compilationErrors).toBe(0);
    expect(run.uncaptured).toEqual([]);
    const decode = (name: string) => Float32Array.from(uint16FromBase64(run.bits[name]!), halfBitsToFloat);
    const base = { tier: 'tolerant', ranOn: 'gpu' } as const;
    // One half-precision step is a relative 2^-10; round to nearest is half of that, and the WebGPU
    // specification lets the GPU return either neighbour, so the GPU may be a whole step from the CPU's value.
    const tolerance = COLOUR_ROUND_TRIP_TOLERANCE;

    const gpuMacbeth = decode('macbeth');
    expect(gpuMacbeth).toHaveLength(macbeth.length);
    const macbethReport = colourRoundTrip(macbeth, gpuMacbeth);
    check(
      {
        ...base,
        chart: 'macbeth',
        check: 'GPU store round trip colour error (3.0e-4 if every conversion is one step high)',
        metric: 'max delta E_OK',
        comparator: '<=',
        tolerance,
      },
      macbethReport.maxDeltaE
    );
    check(
      {
        ...base,
        chart: 'macbeth',
        check: 'GPU store round trip keeps every 8-bit sRGB code (the nearest threshold is 0.47 percent away)',
        metric: 'pixels whose code changed',
        comparator: '<=',
        tolerance: 0,
      },
      macbethReport.codeMismatches
    );
    check(
      {
        ...base,
        chart: 'macbeth',
        check: 'GPU store round trip keeps alpha exactly (1.0 is representable, so no rounding may touch it)',
        metric: 'max alpha change',
        comparator: '<=',
        tolerance: 0,
      },
      macbethReport.maxAlphaDelta
    );

    const gpuRamp = decode('ramp');
    expect(gpuRamp).toHaveLength(ramp.length);
    const rampReport = colourRoundTrip(ramp, gpuRamp);
    check(
      {
        ...base,
        chart: 'skin-ramp',
        check: 'GPU store round trip colour error',
        metric: 'max delta E_OK',
        comparator: '<=',
        tolerance,
      },
      rampReport.maxDeltaE
    );
    // A ramp colour is not an 8-bit code, so it may sit next to a rounding threshold and a conversion that is
    // one half-precision step off may land it on the other side (Apple's Metal does for one of the 33). A code
    // spacing is at least 0.9 percent in linear light and a step 0.1 percent, so it cannot move by two.
    check(
      {
        ...base,
        chart: 'skin-ramp',
        check: 'GPU store round trip moves no 8-bit sRGB code by more than one',
        metric: 'largest code change',
        comparator: '<=',
        tolerance: 1,
      },
      rampReport.maxCodeDelta
    );
    check(
      {
        ...base,
        chart: 'skin-ramp',
        check: 'GPU store round trip keeps alpha exactly',
        metric: 'max alpha change',
        comparator: '<=',
        tolerance: 0,
      },
      rampReport.maxAlphaDelta
    );
    check(
      {
        ...base,
        chart: 'skin-ramp',
        check: 'the ramp still rises at every step after the GPU store',
        metric: 'smallest lightness step',
        comparator: '>=',
        tolerance: 0.005,
      },
      rampShape(gpuRamp).minLightnessStep
    );

    const nightReport = nightPreservation(rgbaChannel(decode('night'), 0));
    check(
      {
        ...base,
        chart: 'night-clipped',
        check: 'dark region keeps one half-precision step of relative error',
        metric: 'max relative error',
        comparator: '<=',
        tolerance: 2 ** -10,
      },
      nightReport.darkMaxRelativeError
    );
    check(
      {
        ...base,
        chart: 'night-clipped',
        check: 'the plateau stays exactly 1.0 (1.0 is representable, any rounding keeps it)',
        metric: 'plateau pixels that moved',
        comparator: '<=',
        tolerance: 0,
      },
      nightReport.plateauMisses
    );
    check(
      {
        ...base,
        chart: 'night-clipped',
        check: 'the clip line has not moved',
        metric: 'plateau pixels',
        comparator: '==',
        tolerance: 8512,
      },
      nightReport.plateauPixels
    );
    // value / 5 against the scene: one step at the top of the dark range is 2^-11, over the gain 5 is 9.8e-5.
    check(
      {
        ...base,
        chart: 'night-clipped',
        check: 'dividing the gain back out recovers the scene to one half-precision step',
        metric: 'max abs(value / 5 - scene)',
        comparator: '<=',
        tolerance: 1e-4,
      },
      nightReport.recoveryMaxError
    );

    // The matte error bound for one half-precision step on every channel is 1.004e-3; the tolerance rounds it up.
    const hairReport = differenceMatteReport(decode('hair'));
    check(
      {
        ...base,
        chart: 'hair-over-cyan',
        check: 'GPU store composite still cuts out: matte error (one-step bound 1.004e-3)',
        metric: 'matte error',
        comparator: '<=',
        tolerance: 1.1e-3,
      },
      hairReport.matteError
    );
    // Contamination divides the error by the edge alpha (at least 1/8); 3.3e-3 for round to nearest, doubled for the GPU.
    check(
      {
        ...base,
        chart: 'hair-over-cyan',
        check: 'GPU store composite still cuts out: edge colour contamination',
        metric: 'edge colour contamination (delta E_OK)',
        comparator: '<=',
        tolerance: 1e-2,
      },
      hairReport.edgeContamination
    );
  });

  test('seam torture on the GPU: a WGSL tiled blur matches the CPU monolithic result, a short halo is caught', async ({
    page,
  }, testInfo) => {
    requireAdapter('seam torture on the GPU', WEBGPU_ONLY.seam, testInfo);
    await openPage(page);
    const source = seamSource();
    const reference = monolithicOperation(source);
    const run = await runSeamOnGpu(page, source, [8, 4, 0]);
    expect(run.status).toBe('ok');
    expect(run.compilationErrors).toBe(0);
    expect(run.uncaptured).toEqual([]);
    const gpu = (halo: number) => float32FromBase64(run.outputs[String(halo)]!);
    const base = { chart: 'seam-torture-gpu', tier: 'tolerant', ranOn: 'gpu' } as const;

    // GPU float32 arithmetic is not the CPU's float64 sums: 34 additions of one rounding each is 2.0e-6; 1e-5 leaves a margin.
    const correct = measureSeamOutput('gpu, halo 8', gpu(8), reference);
    check(
      {
        ...base,
        check: 'WGSL tiled blur, halo 8 of 8, 773x519 selection at (61, 53), against the CPU monolithic result',
        metric: 'max boundary discontinuity',
        comparator: '<',
        tolerance: SEAM_GATE,
      },
      correct.discontinuity
    );
    check(
      {
        ...base,
        check: 'WGSL tiled blur differs from the CPU monolithic result by float32 arithmetic only',
        metric: 'max abs delta',
        comparator: '<=',
        tolerance: 1e-5,
      },
      correct.maxDelta
    );
    check(
      {
        ...base,
        check: `WGSL tiled blur agrees with the CPU monolithic result inside the ${CORNER_WINDOW}-pixel corner windows`,
        metric: 'max abs delta at tile corners',
        comparator: '<=',
        tolerance: 1e-5,
      },
      correct.cornerDelta
    );

    // Negative controls: a halo that is too small MUST show a seam on the GPU as well.
    const control = { ...base, comparator: '>=', tolerance: SEAM_GATE } as const;
    check(
      {
        ...control,
        check: 'negative control: halo of 4 of 8 pixels leaves a seam on the GPU',
        metric: 'max boundary discontinuity',
      },
      measureSeamOutput('gpu, halo 4', gpu(4), reference).discontinuity
    );
    check(
      {
        ...control,
        check: 'negative control: no halo leaves a seam on the GPU',
        metric: 'max boundary discontinuity',
      },
      measureSeamOutput('gpu, halo 0', gpu(0), reference).discontinuity
    );

    // The shader implements the CPU reference's halo rule: the same halo gives the same pixels, seam included.
    check(
      {
        ...base,
        check: 'WGSL halo 4 reproduces the CPU tiling with halo 4',
        metric: 'max abs delta',
        comparator: '<=',
        tolerance: 1e-5,
      },
      maxAbsDelta(gpu(4), tiledOperation(source, { kind: 'short-halo', halo: 4 }))
    );
    check(
      {
        ...base,
        check: 'WGSL halo 0 reproduces the CPU tiling of independent tiles',
        metric: 'max abs delta',
        comparator: '<=',
        tolerance: 1e-5,
      },
      maxAbsDelta(gpu(0), tiledOperation(source, { kind: 'independent' }))
    );
  });

  test('leak audit on the GPU: a deliberately leaked texture is caught, 200 balanced round trips leak nothing', async ({
    page,
  }, testInfo) => {
    requireAdapter('leak audit on the GPU', WEBGPU_ONLY.leakAudit, testInfo);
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
    requireAdapter('chaos: device.destroy then acquireDevice', WEBGPU_ONLY.chaos, testInfo);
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

  test('webgl2: a context exists on the launched browser, its renderer matches the profile, and an RGBA8 texture round-trips bit-exact', async ({
    page,
  }, testInfo) => {
    // Shared configuration: skipped on every platform on purpose (one reviewed entry in skip-baseline.json). The launch
    // flags that make a renderer string meaningful exist only under playwright.gpu.config.ts.
    if (!STRICT) {
      skipWithReason(
        'webgl2 context and round trip',
        'the WebGL2 probe belongs to the GPU harness run (playwright.gpu.config.ts): the shared configuration launches no profile whose renderer could be judged',
        testInfo
      );
    }
    await openPage(page);
    // A grey ramp from the chart (codes 26 to 31) in red, the column index in green and blue, alpha alternating: every
    // byte of every texel is a known value, and alpha is not premultiplied anywhere on this path.
    const ramp = microRampUnorm8();
    const texels: number[] = [];
    for (let column = 0; column < ramp.length; column++) {
      texels.push(ramp[column]!, column & 255, 255 - (column & 255), column % 2 === 0 ? 255 : 128);
    }
    const run = await runWebgl2RoundTrip(page, ramp.length, texels);
    testInfo.annotations.push({ type: 'gl-renderer', description: run.renderer });
    console.log(`[gpu-harness] profile=${PROFILE} webgl2 renderer=${run.renderer}`);
    environmentExtra.webgl2Renderer = run.renderer;
    expect(run.available, 'WebGL2 must exist: the GPU harness run is strict about GPU facts').toBe(true);

    const flag = (value: boolean) => (value ? 1 : 0);
    if (PROFILE === 'software' || PROFILE === 'webgl2') {
      // Both profiles route WebGL2 through ANGLE onto SwiftShader; a hardware renderer means the flags did not take.
      check(
        {
          chart: 'harness',
          check: `webgl2 renderer is SwiftShader under profile ${PROFILE}: ${run.renderer}`,
          tier: 'strict',
          ranOn: 'cpu',
          metric: 'renderer names SwiftShader (1 = yes)',
          comparator: '==',
          tolerance: 1,
        },
        flag(/swiftshader/i.test(run.renderer))
      );
    }
    check(
      {
        chart: 'webgl2-roundtrip',
        check: 'GL error after the draw and the readback',
        tier: 'tolerant',
        ranOn: 'gpu',
        metric: 'gl.getError() (0 = NO_ERROR)',
        comparator: '==',
        tolerance: 0,
      },
      run.glError
    );
    check(
      {
        chart: 'webgl2-roundtrip',
        check: 'every texel of the 1311-column RGBA8 ramp is read back, none dropped',
        tier: 'tolerant',
        ranOn: 'gpu',
        metric: 'bytes read back',
        comparator: '==',
        tolerance: texels.length,
      },
      run.pixels.length
    );
    // Tolerance 0 on a tolerant check, on purpose: unorm8 to float and back is exact by the GL conversion rules, so one code of
    // difference would be a conversion defect to investigate, not rounding to forgive. Measured on SwiftShader and on Metal: 0.
    check(
      {
        chart: 'webgl2-roundtrip',
        check: 'RGBA8 texture drawn with texelFetch reads back bit-exact',
        tier: 'tolerant',
        ranOn: 'gpu',
        metric: 'max abs 8-bit code delta',
        comparator: '<=',
        tolerance: 0,
        unit: 'codes',
      },
      maxAbsDelta(run.pixels, texels)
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
