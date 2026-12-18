/**
 * PEWORK-242 (FLT-04): the in-page half of the filter cost benchmark. Loaded by
 * `filter-cost.bench.ts` with a dynamic `import()` from the Vite dev server, so the kernels below
 * are the same module instances the running app uses. Nothing in `src/` imports this file, and it
 * changes no production behaviour: the processor counter wraps the registry entry at run time in
 * the benchmark's own page only.
 */
import { gaussianBlurRgba8 } from '../../src/filters/gaussian.ts';
import { reduceColorFringingInt } from '../../src/filters/defringe-int.ts';
import { classifyWebGLRenderer } from '../../src/engine/verification/webgl-renderer-record.ts';
import {
  gaussianBlurRgba8Uint16,
  WebGL2GaussianPrototype,
  type GaussianGpuTimings,
} from './webgl2-gaussian-prototype.ts';

/*
 * The app modules are not imported here. A static import would make the e2e TypeScript project
 * type-check the application's `.tsx` graph, which it is not configured for; and a dynamic
 * `import(url)` in a file Vite serves is rewritten to add `?import`, which loads a SECOND instance
 * of the module, so a wrapped processor or a read timer would not be the app's. The runner imports
 * them in `page.evaluate` (which Vite does not transform) and hands them over with
 * `bindAppModules`. The shapes below are the parts this file uses.
 */
type ToolArgs = { toolName: string };
type ProcessorParams = { bitmap?: ImageBitmap; size: { width: number; height: number } };
type ImageProcessor = (params: ProcessorParams) => (args: ToolArgs) => unknown[];
type InvertModule = {
  invert: ImageProcessor;
  invertPixels: (data: Uint8ClampedArray, mask: Uint8Array | null) => void;
};
type RunnerModule = {
  getWebGL2FilterRunner: () => {
    run(
      pixels: Uint8ClampedArray,
      width: number,
      height: number,
      stack: { version: 1; filters: { id: string; type: string; enabled: boolean }[] },
      mask: Uint8Array | null
    ): Uint8ClampedArray;
    gaussianBlur(pixels: Uint8ClampedArray, width: number, height: number, radius: number): Uint8ClampedArray;
    defringe(pixels: Uint8ClampedArray, width: number, height: number, params: DefringeParams): Uint8ClampedArray;
  } | null;
};
/** Reduce Color Fringing's four stored integers (`ReduceColorFringingParams`). */
type DefringeParams = { purpleAmount: number; greenAmount: number; fringeWidth: number; reach: number };
type ProcessorsModule = { toolProcessors: Record<string, { imageProcessor: ImageProcessor }> };
type HistoryModule = { getUndoRedoTimings: () => readonly number[] };

export type AppModules = {
  invert: InvertModule;
  runner: RunnerModule;
  processors: ProcessorsModule;
  history: HistoryModule;
};
let app: AppModules | null = null;

/** Receives the app's own module instances; see the comment above. */
export function bindAppModules(modules: AppModules) {
  app = modules;
}

const modules = (): AppModules => {
  if (!app) throw new Error('bindAppModules first');
  return app;
};

export type KernelOp =
  | { kind: 'invert-cpu-kernel' }
  | { kind: 'invert-processor' }
  | { kind: 'invert-webgl2-runner' }
  | { kind: 'gaussian-cpu'; radius: number; keepReference: boolean }
  | { kind: 'gaussian-cpu-uint16'; radius: number }
  | { kind: 'gaussian-webgl2'; radius: number; readback: 'unorm' | 'uint' }
  | { kind: 'gaussian-webgl2-runner'; radius: number }
  // PEWORK-1039 (DF-6): Reduce Color Fringing, the integer byte oracle (test-only CPU code, timed for the record)
  // and the runner's GPU form, compared with the oracle's bytes when they are stored for the same parameters.
  | { kind: 'defringe-oracle'; params: DefringeParams; keepReference: boolean }
  | { kind: 'defringe-webgl2-runner'; params: DefringeParams };

export type KernelResult = {
  ms: number;
  gpu?: GaussianGpuTimings;
  /** Bytes that differ from the stored CPU reference of the same radius, when one is stored. */
  mismatches?: number;
  maxDelta?: number;
};

type BenchState = {
  width: number;
  height: number;
  source: Uint8ClampedArray | null;
  reference: { radius: number; pixels: Uint8ClampedArray } | null;
  /** The oracle's bytes for one parameter set, keyed by its JSON. */
  defringeReference: { key: string; pixels: Uint8ClampedArray } | null;
  prototype: WebGL2GaussianPrototype | null;
};

const state: BenchState = {
  width: 0,
  height: 0,
  source: null,
  reference: null,
  defringeReference: null,
  prototype: null,
};

const collectGarbage = () => (globalThis as { gc?: () => void }).gc?.();

/** Renderer strings and limits of a fresh WebGL2 context, to tell hardware from software GL. */
export function gpuInfo() {
  const gl = new OffscreenCanvas(1, 1).getContext('webgl2') as WebGL2RenderingContext | null;
  if (!gl) return { webgl2: false as const };
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  const renderer = debug
    ? String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL))
    : String(gl.getParameter(gl.RENDERER));
  const vendor = debug ? String(gl.getParameter(debug.UNMASKED_VENDOR_WEBGL)) : String(gl.getParameter(gl.VENDOR));
  return {
    webgl2: true as const,
    renderer,
    vendor,
    /** Whether `WEBGL_debug_renderer_info` answered: the strings are the unmasked ones. */
    unmasked: debug !== null,
    // The one renderer classifier (PEWORK-1029); `software` keeps its meaning: a CPU rasterizer is named.
    software:
      classifyWebGLRenderer({ available: true, unmasked: debug !== null, vendor, renderer }).kind === 'software',
    maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
    maxRenderbufferSize: gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) as number,
    userAgent: navigator.userAgent,
    hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: (navigator as { deviceMemory?: number }).deviceMemory ?? null,
  };
}

/**
 * A deterministic photo-like source: smooth gradients plus noise, opaque except one band in
 * eight, whose alpha sweeps 0..255 so the transparent and partly transparent paths run too.
 */
export function prepareSource(width: number, height: number) {
  state.source = null;
  state.reference = null;
  state.defringeReference = null;
  collectGarbage();
  const pixels = new Uint8ClampedArray(width * height * 4);
  let seed = 0x9e3779b9;
  for (let y = 0; y < height; y++) {
    const band = ((y * 8) / height) | 0;
    for (let x = 0; x < width; x++) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      const noise = (seed >>> 24) & 31;
      const i = (y * width + x) * 4;
      pixels[i] = ((x * 255) / width + noise) | 0;
      pixels[i + 1] = ((y * 255) / height + noise) | 0;
      pixels[i + 2] = (((x + y) * 127) / (width + height) + noise * 2) | 0;
      pixels[i + 3] = band === 3 ? (x + y) & 255 : 255;
    }
  }
  state.width = width;
  state.height = height;
  state.source = pixels;
  return { width, height, bytes: pixels.byteLength };
}

export function releaseSource() {
  state.source = null;
  state.reference = null;
  state.defringeReference = null;
  state.prototype = null;
  collectGarbage();
}

const compare = (a: Uint8ClampedArray, b: Uint8ClampedArray) => {
  let mismatches = 0;
  let maxDelta = 0;
  for (let i = 0; i < a.length; i++) {
    const delta = Math.abs(a[i]! - b[i]!);
    if (delta) {
      mismatches++;
      if (delta > maxDelta) maxDelta = delta;
    }
  }
  return { mismatches, maxDelta };
};

/** One timed kernel call on the prepared source. Inputs are copied or staged outside the timing. */
export async function runKernel(op: KernelOp): Promise<KernelResult> {
  const { source, width, height } = state;
  if (!source) throw new Error('prepareSource first');
  collectGarbage();
  switch (op.kind) {
    case 'invert-cpu-kernel': {
      const { invertPixels } = modules().invert;
      const copy = new Uint8ClampedArray(source);
      const started = performance.now();
      invertPixels(copy, null);
      return { ms: performance.now() - started };
    }
    case 'invert-processor': {
      // The app's own Invert processor, given an ImageBitmap the way `tempUpdateLayer`, commit and
      // replay give it one. The 1-pixel read at the end makes a deferred canvas finish its work.
      const { invert } = modules().invert;
      const bitmap = await createImageBitmap(new ImageData(new Uint8ClampedArray(source), width, height));
      const started = performance.now();
      const [canvas] = invert({ bitmap, size: { width, height } })({ toolName: 'invert' });
      (canvas as OffscreenCanvas).getContext('2d')!.getImageData(0, 0, 1, 1);
      const ms = performance.now() - started;
      bitmap.close();
      return { ms };
    }
    case 'invert-webgl2-runner': {
      const { getWebGL2FilterRunner } = modules().runner;
      const { invertPixels } = modules().invert;
      const runner = getWebGL2FilterRunner();
      if (!runner) throw new Error('no WebGL2 runner');
      const stack = { version: 1 as const, filters: [{ id: 'a', type: 'adjustment.invert' as const, enabled: true }] };
      const started = performance.now();
      const output = runner.run(source, width, height, stack, null);
      const ms = performance.now() - started;
      const expected = new Uint8ClampedArray(source);
      invertPixels(expected, null);
      return { ms, ...compare(output, expected) };
    }
    case 'gaussian-cpu': {
      const started = performance.now();
      const output = gaussianBlurRgba8(source, width, height, op.radius);
      const ms = performance.now() - started;
      state.reference = op.keepReference ? { radius: op.radius, pixels: output } : null;
      return { ms };
    }
    case 'gaussian-cpu-uint16': {
      const started = performance.now();
      const output = gaussianBlurRgba8Uint16(source, width, height, op.radius);
      const ms = performance.now() - started;
      const reference = state.reference?.radius === op.radius ? state.reference.pixels : null;
      return { ms, ...(reference ? compare(output, reference) : {}) };
    }
    case 'gaussian-webgl2-runner': {
      const runner = modules().runner.getWebGL2FilterRunner();
      if (!runner) throw new Error('no WebGL2 runner');
      const started = performance.now();
      const output = runner.gaussianBlur(source, width, height, op.radius);
      const ms = performance.now() - started;
      const reference = state.reference?.radius === op.radius ? state.reference.pixels : null;
      return { ms, ...(reference ? compare(output, reference) : {}) };
    }
    case 'defringe-oracle': {
      const started = performance.now();
      const output = reduceColorFringingInt({ width, height, data: source }, op.params);
      const ms = performance.now() - started;
      state.defringeReference = op.keepReference ? { key: JSON.stringify(op.params), pixels: output } : null;
      return { ms };
    }
    case 'defringe-webgl2-runner': {
      const runner = modules().runner.getWebGL2FilterRunner();
      if (!runner) throw new Error('no WebGL2 runner');
      const started = performance.now();
      const output = runner.defringe(source, width, height, op.params);
      const ms = performance.now() - started;
      const reference =
        state.defringeReference?.key === JSON.stringify(op.params) ? state.defringeReference.pixels : null;
      return { ms, ...(reference ? compare(output, reference) : {}) };
    }
    case 'gaussian-webgl2': {
      state.prototype ??= new WebGL2GaussianPrototype();
      const { output, timings } = state.prototype.run(source, width, height, op.radius, op.readback);
      const reference = state.reference?.radius === op.radius ? state.reference.pixels : null;
      return { ms: timings.totalMs, gpu: timings, ...(reference ? compare(output, reference) : {}) };
    }
  }
}

export function dropReference() {
  state.reference = null;
  state.defringeReference = null;
  collectGarbage();
}

// ---------------------------------------------------------------------------------------------
// Processor call counting inside the running app.

export type ProcessorCall = {
  tool: string;
  caller: 'preview-or-commit (useLayer)' | 'legacy replay (useHistory)' | 'durable materialization' | 'other';
  startedAt: number;
  ms: number;
  pixels: number;
  /** When the second animation frame after the call ran: the call's result has been painted. */
  paintedAt?: number;
};

type Counter = { calls: ProcessorCall[]; installed: boolean; lastInputAt: number };
const counter: Counter = { calls: [], installed: false, lastInputAt: 0 };

const classify = (stack: string): ProcessorCall['caller'] => {
  // The first application frame below this wrapper names the caller.
  for (const line of stack.split('\n').slice(1)) {
    if (line.includes('/e2e/bench/')) continue;
    if (line.includes('/src/contexts/materialization')) return 'durable materialization';
    if (line.includes('/src/contexts/useHistory') || line.includes('/src/contexts/history-replay'))
      return 'legacy replay (useHistory)';
    if (line.includes('/src/contexts/useLayer')) return 'preview-or-commit (useLayer)';
    if (line.includes('/src/')) return 'other';
  }
  return 'other';
};

/**
 * Wraps the registry's `invert` and `filter` processors so every call is counted, timed and
 * attributed to its caller by stack frame. The registry entries are plain mutable objects (only
 * their `replay` descriptors are frozen), and every caller looks the processor up through the
 * registry at call time, so the wrapper sees preview, commit, legacy replay and durable
 * materialization alike. The wrapped function returns exactly what the original returns.
 */
export function installProcessorCounter() {
  const { toolProcessors } = modules().processors;
  if (counter.installed) return;
  counter.installed = true;
  Error.stackTraceLimit = 30;
  for (const tool of ['invert', 'filter'] as const) {
    const definition = toolProcessors[tool]!;
    const original = definition.imageProcessor;
    definition.imageProcessor = (params: ProcessorParams) => {
      const inner = original(params);
      return (args: ToolArgs) => {
        const caller = classify(new Error().stack ?? '');
        const startedAt = performance.now();
        const result = inner(args);
        const call: ProcessorCall = {
          tool,
          caller,
          startedAt,
          ms: performance.now() - startedAt,
          pixels: params.size.width * params.size.height,
        };
        counter.calls.push(call);
        requestAnimationFrame(() => requestAnimationFrame(() => (call.paintedAt = performance.now())));
        return result;
      };
    };
  }
}

export function takeProcessorCalls(): ProcessorCall[] {
  const calls = counter.calls;
  counter.calls = [];
  return calls;
}

/** Resolves after two animation frames: the frame that paints whatever was queued, and the next. */
export function afterNextPaint(): Promise<number> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        resolve(performance.now());
      });
    });
  });
}

const nextFrame = () =>
  new Promise<number>((resolve) => {
    requestAnimationFrame(resolve);
  });

/** Records the time of the latest pointerdown or keydown, in the capture phase, before any app handler. */
export function installInputClock() {
  const stamp = () => (counter.lastInputAt = performance.now());
  window.addEventListener('pointerdown', stamp, true);
  window.addEventListener('keydown', stamp, true);
}

const DEADLINE_MS = 300_000;

/**
 * Waits for the processor calls an input caused to be painted, and two quiet frames more so a
 * second call in the same interaction is included. Returns input-to-paint and the calls.
 */
export async function waitForProcessorPaint() {
  const deadline = performance.now() + DEADLINE_MS;
  let quiet = 0;
  while (performance.now() < deadline) {
    await nextFrame();
    const fresh = counter.calls.filter((call) => call.startedAt >= counter.lastInputAt);
    const settled = fresh.length > 0 && fresh.every((call) => call.paintedAt !== undefined);
    quiet = settled ? quiet + 1 : 0;
    if (quiet >= 3) {
      const paintedAt = Math.max(...fresh.map((call) => call.paintedAt!));
      return { inputToPaintMs: paintedAt - counter.lastInputAt, calls: takeProcessorCalls() };
    }
  }
  throw new Error('no processor call was painted');
}

const historyRowCount = () => document.querySelectorAll('[title="Click to go back to this state"]').length;

/** Waits until the History panel shows `rows` rows, then for the next paint. */
export async function waitForHistoryRows(rows: number) {
  const deadline = performance.now() + DEADLINE_MS;
  while (historyRowCount() < rows) {
    if (performance.now() > deadline) throw new Error(`History never reached ${rows} rows`);
    await nextFrame();
  }
  const paintedAt = await afterNextPaint();
  return { inputToPaintMs: paintedAt - counter.lastInputAt };
}

const currentHistoryRow = () => {
  const rows = [...document.querySelectorAll('[title="Click to go back to this state"]')];
  return rows.findIndex((row) => row.querySelector('[title="Current state"]') !== null);
};

/**
 * Waits for an undo or redo to finish. The History panel's current-row marker moving is the start
 * signal; the end is `resetHistoryTo` recording its timing (`getUndoRedoTimings`, development
 * builds only, recorded in its `finally` after the durable presentation settles) or, failing that,
 * half a second with no further processor call. Returns the recorded timing when there is one,
 * input-to-paint, and input to the end of the last processor call.
 */
export async function waitForHistoryNavigation() {
  const { history } = modules();
  const timingsBefore = history.getUndoRedoTimings().length;
  const rowBefore = currentHistoryRow();
  const deadline = performance.now() + 120_000;
  while (currentHistoryRow() === rowBefore) {
    if (performance.now() > deadline) throw new Error('the current History row never moved');
    await nextFrame();
  }
  const movedAt = performance.now();
  let quietSince = performance.now();
  let seenCalls = counter.calls.length;
  while (history.getUndoRedoTimings().length === timingsBefore) {
    await nextFrame();
    if (counter.calls.length !== seenCalls) {
      seenCalls = counter.calls.length;
      quietSince = performance.now();
    }
    if (performance.now() - quietSince > 500 || performance.now() > deadline) break;
  }
  const timings = history.getUndoRedoTimings();
  const recorded = timings.length > timingsBefore ? timings[timings.length - 1]! : null;
  await afterNextPaint();
  const fresh = counter.calls.filter((call) => call.startedAt >= counter.lastInputAt);
  const lastCallEnd = fresh.length ? Math.max(...fresh.map((call) => call.startedAt + call.ms)) : null;
  // The settle wait above is not part of the cost: the navigation is painted by the later of the
  // frame that showed the moved row and the paint after the last processor call.
  const paintedAt = Math.max(movedAt, ...fresh.map((call) => call.paintedAt ?? movedAt));
  return {
    undoRedoMs: recorded,
    timingsRecorded: timings.length,
    rowMovedMs: movedAt - counter.lastInputAt,
    inputToLastProcessorEndMs: lastCallEnd === null ? null : lastCallEnd - counter.lastInputAt,
    inputToPaintMs: paintedAt - counter.lastInputAt,
  };
}

// ---------------------------------------------------------------------------------------------
// Semi-transparent round trips.

type RoundTripReport = {
  path: string;
  pixels: number;
  /** Pixels with 0 < alpha < 255 whose RGB changed. */
  changedSemiTransparent: number;
  changedOpaque: number;
  changedTransparentRgb: number;
  maxRgbDelta: number;
  /** The highest alpha at which any pixel's RGB changed. */
  worstAlpha: number;
  alphaChanged: number;
  /** True when a second identical round trip of the first result changes nothing more. */
  stableAfterFirst: boolean;
};

/** Every (value, alpha) pair once: 256 x 256 pixels, with G and B as other functions of x. */
const allPairs = () => {
  const data = new Uint8ClampedArray(256 * 256 * 4);
  for (let alpha = 0; alpha < 256; alpha++) {
    for (let value = 0; value < 256; value++) {
      const i = (alpha * 256 + value) * 4;
      data[i] = value;
      data[i + 1] = 255 - value;
      data[i + 2] = (value * 7) & 255;
      data[i + 3] = alpha;
    }
  }
  return data;
};

const diffReport = (path: string, before: Uint8ClampedArray, after: Uint8ClampedArray, again: Uint8ClampedArray) => {
  const report: RoundTripReport = {
    path,
    pixels: before.length / 4,
    changedSemiTransparent: 0,
    changedOpaque: 0,
    changedTransparentRgb: 0,
    maxRgbDelta: 0,
    worstAlpha: 0,
    alphaChanged: 0,
    stableAfterFirst: true,
  };
  for (let i = 0; i < before.length; i += 4) {
    const alpha = before[i + 3]!;
    let delta = 0;
    for (let c = 0; c < 3; c++) delta = Math.max(delta, Math.abs(before[i + c]! - after[i + c]!));
    if (after[i + 3] !== alpha) report.alphaChanged++;
    if (delta) {
      if (alpha === 0) report.changedTransparentRgb++;
      else if (alpha === 255) report.changedOpaque++;
      else report.changedSemiTransparent++;
      if (alpha > 0) {
        report.maxRgbDelta = Math.max(report.maxRgbDelta, delta);
        report.worstAlpha = Math.max(report.worstAlpha, alpha);
      }
    }
    for (let c = 0; c < 4; c++) if (after[i + c] !== again[i + c]) report.stableAfterFirst = false;
  }
  return report;
};

const putGet = (data: Uint8ClampedArray, settings?: CanvasRenderingContext2DSettings) => {
  const canvas = new OffscreenCanvas(256, 256);
  const ctx = canvas.getContext('2d', settings)!;
  ctx.putImageData(new ImageData(new Uint8ClampedArray(data), 256, 256), 0, 0);
  return ctx.getImageData(0, 0, 256, 256).data;
};

const viaBitmap = async (data: Uint8ClampedArray) => {
  // The app's own staging: a layer canvas becomes an ImageBitmap with default options, and a
  // processor draws it into a fresh OffscreenCanvas and reads it back.
  const layer = new OffscreenCanvas(256, 256);
  layer.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(data), 256, 256), 0, 0);
  const bitmap = await createImageBitmap(layer);
  const stage = new OffscreenCanvas(256, 256);
  const ctx = stage.getContext('2d')!;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return ctx.getImageData(0, 0, 256, 256).data;
};

const invertTwiceViaProcessor = async (data: Uint8ClampedArray) => {
  const { invert } = modules().invert;
  const size = { width: 256, height: 256 };
  let bitmap = await createImageBitmap(new ImageData(new Uint8ClampedArray(data), 256, 256));
  for (let pass = 0; pass < 2; pass++) {
    const [canvas] = invert({ bitmap, size })({ toolName: 'invert' });
    bitmap.close();
    bitmap = await createImageBitmap(canvas as OffscreenCanvas);
  }
  const ctx = new OffscreenCanvas(256, 256).getContext('2d')!;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return ctx.getImageData(0, 0, 256, 256).data;
};

export async function roundTrips(): Promise<RoundTripReport[]> {
  const source = allPairs();
  const reports: RoundTripReport[] = [];
  for (const [label, settings] of [
    ['OffscreenCanvas 2D putImageData -> getImageData (default)', undefined],
    ['OffscreenCanvas 2D putImageData -> getImageData (willReadFrequently)', { willReadFrequently: true }],
  ] as const) {
    const once = putGet(source, settings);
    reports.push(diffReport(label, source, once, putGet(once, settings)));
  }
  const bitmapOnce = await viaBitmap(source);
  reports.push(
    diffReport(
      'layer canvas -> createImageBitmap -> drawImage -> getImageData (app staging)',
      source,
      bitmapOnce,
      await viaBitmap(bitmapOnce)
    )
  );
  const inverted = await invertTwiceViaProcessor(source);
  reports.push(
    diffReport(
      'Invert processor applied twice (should be the identity)',
      source,
      inverted,
      await invertTwiceViaProcessor(inverted)
    )
  );
  return reports;
}

/** A JPEG test photo of the given size, as base64, made in the page so no fixture is committed. */
export async function makePhotoJpeg(width: number, height: number): Promise<string> {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d')!;
  const horizontal = ctx.createLinearGradient(0, 0, width, 0);
  horizontal.addColorStop(0, '#1d3557');
  horizontal.addColorStop(0.5, '#a8dadc');
  horizontal.addColorStop(1, '#e63946');
  ctx.fillStyle = horizontal;
  ctx.fillRect(0, 0, width, height);
  for (let i = 0; i < 400; i++) {
    ctx.fillStyle = `hsla(${(i * 37) % 360}, 60%, ${30 + (i % 50)}%, 0.35)`;
    const r = ((i * 7919) % 97) / 97;
    ctx.beginPath();
    ctx.arc(
      (((i * 104729) % 1000) / 1000) * width,
      (((i * 1299709) % 1000) / 1000) * height,
      20 + r * width * 0.05,
      0,
      Math.PI * 2
    );
    ctx.fill();
  }
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
