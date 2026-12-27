import { vi } from 'vitest';
import { installTrackedCanvas, TrackedCanvas } from './trackedCanvas.ts';

/**
 * A tracked canvas that can be made to fail at the nth canvas made since the faults were armed, on one step of its use:
 * the constructor, the 2D context (null or an exception), a read, a write, a draw, or either side of a resize.
 *
 * It exists for the custody question a release test asks: a call made some canvases, then something failed. Which of
 * them did the call give back, once per side, and did it touch anything somebody else holds? A canvas whose resize
 * fails still records the attempt, so "each side attempted exactly once" is a count, not a guess.
 */
export type CanvasFault =
  | {
      kind:
        | 'construct'
        | 'nullContext'
        | 'contextThrows'
        | 'read'
        | 'write'
        | 'draw'
        | 'badWidth'
        | 'badHeight'
        | 'badBoth';
      /** 0 is the first canvas made after `armCanvasFaults`. */
      ordinal: number;
    }
  | { kind: 'badAll' | 'badWidthAll' | 'badHeightAll' };

let plan: readonly CanvasFault[] = [];
let counter = 0;
/** Bumped every time faults are armed, so a canvas made before that never answers to an ordinal counted after it. */
let epoch = 0;
let cpuSelectionMask = false;
const fired: string[] = [];

const targets = (kind: string, ordinal: number, madeIn: number = epoch) =>
  madeIn === epoch && plan.some((fault) => 'ordinal' in fault && fault.kind === kind && fault.ordinal === ordinal);

/** The name of the function that asked for the canvas: the first stack frame outside the test doubles. */
const siteOfCaller = (): string => {
  for (const frame of (new Error().stack ?? '').split('\n').slice(1)) {
    if (/canvasFaults|trackedCanvas|pixelCanvas/.test(frame)) continue;
    const name = /at (?:new )?([\w$]+)/.exec(frame)?.[1];
    if (name) return name;
  }
  return 'unknown';
};

export class FaultCanvas extends TrackedCanvas {
  readonly ordinal: number;
  readonly madeIn: number;
  /** The function that made this canvas, for reading a custody report by who allocated what. */
  readonly site: string;

  constructor(width: number, height: number) {
    if (targets('construct', counter)) {
      fired.push(`construct#${counter}`);
      counter += 1;
      throw new RangeError('The canvas is too large');
    }
    super(width, height);
    const ordinal = counter;
    counter += 1;
    this.ordinal = ordinal;
    this.madeIn = epoch;
    this.site = siteOfCaller();
    const madeIn = epoch;
    const ctx = this.ctx;
    if (cpuSelectionMask) {
      // The pixel double records path fills and rasterises none, so a selection mask drawn through it is all zeros.
      // Refusing the fill sends the mask to its own rasteriser, which is the mask a browser also produces.
      (ctx as unknown as { fill: () => void }).fill = () => {
        throw new Error('no path rasteriser');
      };
    }
    const read = ctx.getImageData.bind(ctx);
    ctx.getImageData = (...args: Parameters<typeof read>) => {
      if (targets('read', ordinal, madeIn)) {
        fired.push(`read#${ordinal}`);
        throw new Error('read refused');
      }
      return read(...args);
    };
    const draw = ctx.drawImage.bind(ctx) as (...args: unknown[]) => void;
    (ctx as unknown as { drawImage: (...args: unknown[]) => void }).drawImage = (...args: unknown[]) => {
      if (targets('draw', ordinal, madeIn)) {
        fired.push(`draw#${ordinal}`);
        throw new Error('draw refused');
      }
      draw(...args);
    };
    const write = ctx.putImageData.bind(ctx);
    ctx.putImageData = (...args: Parameters<typeof write>) => {
      if (targets('write', ordinal, madeIn)) {
        fired.push(`write#${ordinal}`);
        throw new Error('write refused');
      }
      write(...args);
    };
    for (const side of ['width', 'height'] as const) {
      const own = Object.getOwnPropertyDescriptor(this, side)!;
      Object.defineProperty(this, side, {
        configurable: true,
        get: own.get,
        set: (value: number) => {
          const refuses =
            plan.some(
              (fault) => fault.kind === 'badAll' || fault.kind === (side === 'width' ? 'badWidthAll' : 'badHeightAll')
            ) ||
            targets('badBoth', ordinal, madeIn) ||
            targets(side === 'width' ? 'badWidth' : 'badHeight', ordinal, madeIn);
          if (refuses) {
            this.record(`set-${side}:${value}`);
            fired.push(`resize-${side}#${ordinal}`);
            throw new Error('The canvas cannot be resized');
          }
          own.set!(value);
        },
      });
    }
  }

  getContext() {
    if (targets('contextThrows', this.ordinal, this.madeIn)) {
      fired.push(`contextThrows#${this.ordinal}`);
      throw new Error('context refused');
    }
    if (targets('nullContext', this.ordinal, this.madeIn)) {
      fired.push(`nullContext#${this.ordinal}`);
      return null as never;
    }
    return super.getContext();
  }
}

/** Replaces the global `OffscreenCanvas` and starts a fresh list; `vi.unstubAllGlobals()` undoes it. */
export const installFaultCanvas = (options: { cpuSelectionMask?: boolean } = {}): readonly TrackedCanvas[] => {
  cpuSelectionMask = options.cpuSelectionMask ?? false;
  const made = installTrackedCanvas();
  vi.stubGlobal('OffscreenCanvas', FaultCanvas as unknown as typeof OffscreenCanvas);
  plan = [];
  counter = 0;
  epoch += 1;
  fired.length = 0;
  return made;
};

/** Faults apply to the canvases made from now on; the ordinal starts again at 0. */
export const armCanvasFaults = (faults: readonly CanvasFault[]) => {
  plan = faults;
  counter = 0;
  epoch += 1;
  fired.length = 0;
};

export const disarmCanvasFaults = () => {
  plan = [];
};

/** What the armed faults did, in order, as `kind#ordinal`. */
export const firedCanvasFaults = (): readonly string[] => [...fired];

/** How many times each side was set to 0, whether or not the assignment was accepted. */
export const releaseAttempts = (canvas: TrackedCanvas): { width: number; height: number } => ({
  width: canvas.events.filter(({ kind }) => kind === 'set-width:0').length,
  height: canvas.events.filter(({ kind }) => kind === 'set-height:0').length,
});

/** Whether the canvas had each side set to 0 exactly once. */
export const releasedOncePerSide = (canvas: TrackedCanvas): boolean => {
  const attempts = releaseAttempts(canvas);
  return attempts.width === 1 && attempts.height === 1;
};

/** The function that made the canvas, when the fault canvas made it. */
export const canvasSite = (canvas: TrackedCanvas): string | undefined =>
  canvas instanceof FaultCanvas ? canvas.site : undefined;

/** Every canvas reachable from `root` through plain objects, arrays, maps and sets. */
export const reachableCanvases = (root: unknown): Set<TrackedCanvas> => {
  const found = new Set<TrackedCanvas>();
  const seen = new WeakSet<object>();
  const visit = (value: unknown, depth: number) => {
    if (!value || typeof value !== 'object' || depth > 10) return;
    if (value instanceof TrackedCanvas) {
      found.add(value);
      return;
    }
    if (seen.has(value)) return;
    seen.add(value);
    if (typeof Node !== 'undefined' && value instanceof Node) return;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return;
    if (value instanceof Map || value instanceof Set) {
      value.forEach((item) => visit(item, depth + 1));
      return;
    }
    for (const key of Object.keys(value)) {
      let child: unknown;
      try {
        child = (value as Record<string, unknown>)[key];
      } catch {
        continue;
      }
      visit(child, depth + 1);
    }
  };
  visit(root, 0);
  return found;
};
