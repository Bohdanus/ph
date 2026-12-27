/**
 * A harness for tests that need to see WHEN replay gives a canvas of its own back, and what the bitmap made from it
 * holds (PEWORK-1493). The surfaces are the tracked ones of `trackedCanvas.ts`: they discard their pixels when resized
 * and write down every use after that. The conversion double cuts the bitmap from the pixels its canvas has when the
 * conversion COMPLETES, which is the strictest reading of a platform that is still reading the canvas while the
 * conversion is pending, so a canvas given back too early produces a blank bitmap and the test sees it.
 */
import { vi } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import type { DocumentFrame } from '../document-frame.ts';
import type { DurableReplayLayer } from '../durable-replay.ts';
import type { DurableLayerSource, DurableOperation } from '../history-model.ts';
import type { MaterializationRequest } from '../materialization.ts';
import {
  installTrackedCanvas,
  setCanvasFaults,
  TrackedCanvas,
  type CanvasFaults,
} from '../../__tests__/fixtures/trackedCanvas.ts';
import type { BitmapSource } from '../general-types.ts';
import { materializeLayer } from '../materialization.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';

export type PixelBitmap = { width: number; height: number; pixels: Uint8ClampedArray; close: ReturnType<typeof vi.fn> };

/** A bitmap of the file's own: every pixel distinct and opaque, so a copy that moved or lost one shows. */
export const borrowedBitmap = (width: number, height: number): PixelBitmap => {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index++) {
    pixels.set([(index * 7 + 13) % 251, (index * 11 + 5) % 241, (index * 3 + 1) % 239, 255], index * 4);
  }
  return { width, height, pixels, close: vi.fn() };
};

export type Conversion = {
  readonly canvas: TrackedCanvas;
  readonly width: number;
  readonly height: number;
  settled: boolean;
  /** Completes the conversion with a bitmap cut from the canvas as it is now. */
  settle: () => void;
  /** Completes it with a refusal. */
  fail: (error: Error) => void;
};

export type Conversions = {
  readonly list: Conversion[];
  /** The bitmaps the conversions answered, in order. */
  readonly produced: PixelBitmap[];
  /** While true, a conversion waits for the test to settle it; otherwise it completes on the next timer. */
  hold: boolean;
  /** Every later conversion refuses with this, when set. */
  refusal: Error | null;
  /** The conversion started nth (0-based) refuses with `refusal`, when set; the others complete. */
  refuseAt: number | null;
  /** Where the bitmap is cut from the canvas: when the conversion is asked for, or when it completes (the strict reading). */
  snapshotAt: 'call' | 'settle';
  /** Runs when a conversion completes, before its bitmap is cut. */
  onSettle: ((conversion: Conversion) => void) | null;
  readonly stub: ReturnType<typeof vi.fn>;
};

/** Installs the tracked canvases and a `createImageBitmap` that answers pixel-carrying bitmaps. */
export function installConversions(faults: CanvasFaults = {}) {
  const canvases = installTrackedCanvas(faults);
  const conversions: Conversions = {
    list: [],
    produced: [],
    hold: false,
    refusal: null,
    refuseAt: null,
    snapshotAt: 'settle',
    onSettle: null,
    stub: vi.fn((source: unknown) => {
      const canvas = source as TrackedCanvas;
      const { width, height } = canvas;
      const ordinal = conversions.list.length;
      const early = conversions.snapshotAt === 'call' ? canvas.ctx.pixels.slice() : null;
      return new Promise((resolve, reject) => {
        const conversion: Conversion = {
          canvas,
          width,
          height,
          settled: false,
          settle: () => {
            conversion.settled = true;
            conversions.onSettle?.(conversion);
            if (conversions.refusal && (conversions.refuseAt === null || conversions.refuseAt === ordinal)) {
              canvas.record('convert-refused');
              reject(conversions.refusal);
              return;
            }
            canvas.record('convert-read');
            if (canvas.released) canvas.record('use-after-release:convert');
            const bitmap: PixelBitmap = { width, height, pixels: early ?? canvas.ctx.pixels.slice(), close: vi.fn() };
            conversions.produced.push(bitmap);
            resolve(bitmap);
          },
          fail: (error) => {
            conversion.settled = true;
            canvas.record('convert-refused');
            reject(error);
          },
        };
        conversions.list.push(conversion);
        if (!conversions.hold) setTimeout(conversion.settle, 0);
      });
    }),
  };
  vi.stubGlobal('createImageBitmap', conversions.stub);
  return { canvases, conversions };
}

type SharedSurface = NonNullable<Parameters<typeof materializeLayer>[2]>;

/** A surface the caller lends to replay, once as what replay is given and once as what the tracked canvas writes down. */
export function lentSurface(width: number, height: number) {
  const canvas = new OffscreenCanvas(width, height);
  return { surface: canvas as SharedSurface, tracked: canvas as unknown as TrackedCanvas };
}

export const frameOf = (width: number, height: number, x = 0, y = 0): DocumentFrame => ({ x, y, width, height });

export const blank = (side: number, color = '#ffffff'): DurableLayerSource =>
  ({ kind: 'blank', color, opacity: 1, size: { width: side, height: side } }) as DurableLayerSource;

export function layerOf(
  id: string,
  source: DurableLayerSource,
  pos: { width: number; height: number; x?: number; y?: number },
  operations: DurableOperation[] = []
): DurableReplayLayer {
  return Object.freeze({
    snapshot: Object.freeze({
      id,
      name: id,
      isBedrock: false,
      visible: true,
      opacity: 1,
      fillOpacity: 1,
      locked: false,
      blendMode: 'source-over' as const,
      order: 0,
      pos: { x: pos.x ?? 0, y: pos.y ?? 0, width: pos.width, height: pos.height },
      source,
    }),
    operations: Object.freeze(operations),
  });
}

export const scaleBy = (factor: number, layerId = 'layer-1'): DurableOperation =>
  ({
    kind: 'apply-affine-transform',
    layerId,
    transform: { a: factor, b: 0, c: 0, d: factor, e: 0, f: 0 },
  }) as DurableOperation;

/** A request on a registry that holds the bitmaps the layers name. */
export function requestOn(
  registry: AssetRegistry,
  extra: Partial<MaterializationRequest> = {}
): MaterializationRequest {
  return {
    documentId: 'doc',
    baselineAssetGeneration: registry.getDocumentGeneration('doc'),
    operationSetRevision: 0,
    assetRegistry: registry,
    ...extra,
  };
}

export const rawPixels = (bitmap: unknown): Uint8ClampedArray => (bitmap as { pixels: Uint8ClampedArray }).pixels;

/** How many pixels are not fully transparent. */
export const opaqueCount = (bitmap: unknown): number => {
  const pixels = rawPixels(bitmap);
  let count = 0;
  for (let index = 3; index < pixels.length; index += 4) if (pixels[index] !== 0) count++;
  return count;
};

/** The alpha of one pixel. */
export const alphaAt = (bitmap: unknown, x: number, y: number): number =>
  rawPixels(bitmap)[(y * (bitmap as { width: number }).width + x) * 4 + 3]!;

/** A tracked canvas whose draw throws when it is the one made nth, as a platform that refuses a draw does. */
let drawFailsAt = -1;
export const setDrawFailsAt = (index: number) => {
  drawFailsAt = index;
};
export class RefusingCanvas extends TrackedCanvas {
  constructor(width: number, height: number) {
    super(width, height);
    if (this.index === drawFailsAt) {
      (this.ctx as unknown as { drawImage: () => void }).drawImage = () => {
        throw new Error('draw failed');
      };
    }
  }
}

// ------------------------------------------------------------------------------------------------ seeded scenarios

export function seeded(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (low: number, high: number) => low + Math.floor(next() * (high - low + 1)),
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
    chance: (probability: number) => next() < probability,
  };
}

type Step = 'scale2' | 'scale3' | 'half' | 'turn' | 'flip' | 'brush' | 'same';

export type Fault =
  | null
  | { kind: 'refuse'; scratch: number }
  | { kind: 'context'; scratch: number }
  | { kind: 'draw'; scratch: number }
  | { kind: 'construct'; afterConversions: number };

export type Scenario = {
  seed: number;
  source: 'blank' | 'raster' | 'raster beyond the affine cap';
  width: number;
  height: number;
  /** Where the layer sits, on and off the pixel grid. */
  x: number;
  y: number;
  steps: Step[];
  frame: DocumentFrame | null;
  pixelGridFrame: DocumentFrame | null;
  shared: boolean;
  withoutBitmaps: boolean;
  held: boolean;
};

const STEP_TRANSFORMS: Record<Exclude<Step, 'brush' | 'same'>, [number, number, number, number]> = {
  scale2: [2, 0, 0, 2],
  scale3: [3, 0, 0, 3],
  half: [0.5, 0, 0, 0.5],
  turn: [0, 1, -1, 0],
  flip: [-1, 0, 0, 1],
};

export function scenarioFor(seed: number): Scenario {
  const random = seeded(seed * 7919 + 13);
  const source = random.pick(['blank', 'raster', 'raster beyond the affine cap'] as const);
  const steps: Step[] = [];
  for (let count = random.int(0, 3); count > 0; count--) {
    steps.push(random.pick(['scale2', 'scale3', 'half', 'turn', 'flip', 'brush', 'same'] as const));
  }
  const frame = random.chance(0.6)
    ? frameOf(random.int(8, 40), random.int(8, 30), random.int(-3, 3), random.int(-3, 3))
    : null;
  const hasAffine = steps.some((step) => step !== 'brush' && step !== 'same');
  // A grid the frame itself is on, which is how the compositor asks.
  const pixelGridFrame =
    hasAffine && random.chance(0.5) ? (frame && random.chance(0.5) ? frame : frameOf(40, 30)) : null;
  return {
    seed,
    source,
    width: random.int(1, 9),
    height: random.int(1, 9),
    x: random.pick([0, 0, 0.5, 2, -1.5]),
    y: random.pick([0, 0, 0.25, 1, -2.5]),
    // The raster beyond the cap is only copied, never evaluated: an affine step would refuse it.
    steps:
      source === 'raster beyond the affine cap' ? steps.filter((step) => step === 'brush' || step === 'same') : steps,
    frame,
    pixelGridFrame,
    shared: pixelGridFrame !== null && random.chance(0.5),
    withoutBitmaps: random.chance(0.25),
    held: random.chance(0.4),
  };
}

const pixelsOfSource = (source: unknown): Uint8ClampedArray =>
  source instanceof TrackedCanvas ? source.ctx.pixels : (source as { pixels: Uint8ClampedArray }).pixels;

export type Run = {
  outcome: { ok: true; bounds: unknown; bytes: number[]; size: number[] } | { ok: false; error: unknown };
  canvases: readonly TrackedCanvas[];
  conversions: Conversions;
  borrowed: PixelBitmap | null;
  shared: TrackedCanvas | null;
  registry: AssetRegistry;
  /** The layer's bitmap the caller got, when the run succeeded. */
  result: { bitmap: unknown; lease: { release: () => void } } | null;
};

/**
 * Runs one scenario on the tracked canvases. `fault` fails the scratch canvas (or conversion) made nth, where `scratch`
 * counts the canvases a clean run converts. Every canvas, conversion and bitmap stays inspectable afterwards.
 */
export async function runScenario(
  scenario: Scenario,
  options: { snapshotAt: 'call' | 'settle'; fault?: Fault; scratchOrder?: readonly number[] }
): Promise<Run> {
  const { canvases, conversions } = installConversions();
  conversions.snapshotAt = options.snapshotAt;
  vi.stubGlobal('OffscreenCanvas', RefusingCanvas);
  setDrawFailsAt(-1);
  if (scenario.withoutBitmaps) vi.stubGlobal('createImageBitmap', undefined);
  const fault = options.fault ?? null;
  const target = fault && fault.kind !== 'construct' ? (options.scratchOrder?.[fault.scratch] ?? -1) : -1;
  if (fault?.kind === 'context') setCanvasFaults({ nullContextAt: target });
  if (fault?.kind === 'draw') setDrawFailsAt(target);
  if (fault?.kind === 'refuse') {
    conversions.refusal = new Error('conversion refused');
    conversions.refuseAt = fault.scratch;
  }
  if (fault?.kind === 'construct') {
    conversions.onSettle = () => {
      if (conversions.list.filter(({ settled }) => settled).length > fault.afterConversions)
        setCanvasFaults({ throwOnConstruct: true });
    };
  }
  conversions.hold = scenario.held;

  vi.spyOn(toolProcessors.brush, 'imageProcessor').mockImplementation(((params: { bitmap: BitmapSource }) =>
    (args: { value: number; index: number }) => {
      const staged = params.bitmap;
      const pixels = new Uint8ClampedArray(pixelsOfSource(staged));
      pixels.set([args.value, 1, 2, 255], (args.index % (staged.width * staged.height)) * 4);
      return [{ width: staged.width, height: staged.height, pixels, close: vi.fn() }];
    }) as never);

  // A processor that answers the bitmap it was given, which replay must go on owning as before.
  vi.spyOn(toolProcessors.eraser, 'imageProcessor').mockImplementation(((params: { bitmap: BitmapSource }) => () => [
    params.bitmap,
  ]) as never);

  const registry = new AssetRegistry();
  const { width, height } = scenario;
  let borrowed: PixelBitmap | null = null;
  let source: DurableLayerSource;
  let place = { width, height };
  if (scenario.source === 'blank') {
    source = blank(Math.max(width, height));
  } else {
    borrowed = borrowedBitmap(width, height);
    const assetId = registry.registerBaseline('doc', borrowed as unknown as ImageBitmap, { ownership: 'borrow' });
    source = { kind: 'raster', assetId, width, height } as DurableLayerSource;
    if (scenario.source === 'raster beyond the affine cap') place = { width: 9000, height: 9000 };
  }
  const operations = scenario.steps.map((step, index): DurableOperation => {
    if (step === 'same') {
      return {
        kind: 'apply-raster-processor',
        layerId: 'layer-1',
        processorId: 'eraser',
        version: toolProcessors.eraser.replay.version,
        args: { value: 0, index: 0 },
      } as DurableOperation;
    }
    if (step === 'brush') {
      return {
        kind: 'apply-raster-processor',
        layerId: 'layer-1',
        processorId: 'brush',
        version: toolProcessors.brush.replay.version,
        args: { value: 100 + index, index: index * 3 + 1 },
      } as DurableOperation;
    }
    const [a, b, c, d] = STEP_TRANSFORMS[step];
    return {
      kind: 'apply-affine-transform',
      layerId: 'layer-1',
      transform: { a, b, c, d, e: 0, f: 0 },
    } as DurableOperation;
  });
  const layer = layerOf('layer-1', source, { ...place, x: scenario.x, y: scenario.y }, operations);
  const sharedSurface =
    scenario.shared && scenario.pixelGridFrame
      ? new RefusingCanvas(scenario.pixelGridFrame.width, scenario.pixelGridFrame.height)
      : null;
  const request = requestOn(registry, {
    ...(scenario.frame ? { frame: scenario.frame } : {}),
    ...(scenario.pixelGridFrame ? { pixelGridFrame: scenario.pixelGridFrame } : {}),
  });

  const pending = materializeLayer(
    layer,
    request,
    (sharedSurface ?? undefined) as unknown as SharedSurface | undefined
  ).then(
    (materialized) => ({ materialized }),
    (error: unknown) => ({ error })
  );
  if (scenario.held) {
    // A held conversion waits for the test: settle them in the order they were asked for until the replay is done.
    let done = false;
    void pending.then(() => {
      done = true;
    });
    while (!done) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      conversions.list.find(({ settled }) => !settled)?.settle();
    }
  }
  const finished = await pending;
  if ('error' in finished) {
    return {
      outcome: { ok: false, error: finished.error },
      canvases,
      conversions,
      borrowed,
      shared: sharedSurface,
      registry,
      result: null,
    };
  }
  const { materialized } = finished;
  return {
    outcome: {
      ok: true,
      bounds: materialized.bounds,
      bytes: Array.from(pixelsOfSource(materialized.bitmap)),
      size: [materialized.bitmap.width, materialized.bitmap.height],
    },
    canvases,
    conversions,
    borrowed,
    shared: sharedSurface,
    registry,
    result: materialized,
  };
}
