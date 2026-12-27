import { vi } from 'vitest';

import { installTrackedCanvas, TrackedCanvas } from './trackedCanvas.ts';

/**
 * A tracked canvas for custody tests that need to know WHICH failure left a call, not only that one did.
 *
 * `armSentinel` names one step of one canvas, counted from the canvases made after arming (0 is the first), or of a
 * canvas that already exists (`target`, an input the call borrows): the
 * constructor, a missing 2D context, a 2D context that throws, a read, a draw, a write, or the smoothing flag. The step
 * throws `sentinel()`, one fixed object per arming that is NOT an `Error` (a plain marker), so a test can assert that
 * the exact value left the call, and that nothing which only handles `Error` instances released or replaced it.
 * `cleanup` makes a reset to 0 refuse (both sides, or one side) on the canvases made while armed; the attempt is still
 * recorded, so "each side attempted once" stays a count. A fault fires once.
 */
export type SentinelStep = 'construct' | 'nullContext' | 'contextThrows' | 'read' | 'draw' | 'write' | 'smoothing';
export type SentinelCleanup = 'none' | 'both' | 'width' | 'height';

export type SentinelPlan = {
  step: SentinelStep | null;
  /** The nth canvas made after arming (0 is the first). Ignored when `target` is given. */
  ordinal: number;
  cleanup: SentinelCleanup;
  /** A canvas made BEFORE arming (an input the call only borrows) whose own step should fail instead. */
  target?: TrackedCanvas;
};

export type SentinelMarker = { readonly marker: string };

let plan: SentinelPlan = { step: null, ordinal: -1, cleanup: 'none' };
let armed = false;
let counter = 0;
let fired = false;
let thrown: SentinelMarker | null = null;
/** Resets refused by the cleanup fault, so a test can say the refusal really happened. */
let refusedResets = 0;

const fire = (label: string): SentinelMarker => {
  fired = true;
  thrown = Object.freeze({ marker: label });
  return thrown;
};

export class SentinelCanvas extends TrackedCanvas {
  readonly ordinal: number;

  constructor(width: number, height: number) {
    if (armed && plan.step === 'construct' && plan.ordinal === counter && !fired) {
      counter += 1;
      throw fire('construct');
    }
    super(width, height);
    const ordinal = armed ? counter++ : -1;
    this.ordinal = ordinal;
    const hits = (step: SentinelStep) =>
      armed &&
      !fired &&
      plan.step === step &&
      (plan.target ? plan.target === this : ordinal >= 0 && plan.ordinal === ordinal);
    const ctx = this.ctx as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const [name, step] of [
      ['getImageData', 'read'],
      ['drawImage', 'draw'],
      ['putImageData', 'write'],
    ] as const) {
      const real = ctx[name]!.bind(ctx);
      ctx[name] = (...args: unknown[]) => {
        if (hits(step)) throw fire(`${step}#${ordinal}`);
        return real(...args);
      };
    }
    let smoothing = true;
    Object.defineProperty(ctx, 'imageSmoothingEnabled', {
      configurable: true,
      get: () => smoothing,
      set: (value: boolean) => {
        if (hits('smoothing')) throw fire(`smoothing#${ordinal}`);
        smoothing = value;
      },
    });
    for (const side of ['width', 'height'] as const) {
      const own = Object.getOwnPropertyDescriptor(this, side)!;
      Object.defineProperty(this, side, {
        configurable: true,
        get: own.get,
        set: (value: number) => {
          if (armed && ordinal >= 0 && value === 0 && (plan.cleanup === 'both' || plan.cleanup === side)) {
            this.record(`set-${side}:${value}`);
            refusedResets += 1;
            throw new Error('The canvas cannot be resized');
          }
          own.set!(value);
        },
      });
    }
  }

  getContext() {
    // The pixel double asks a draw source for its context to read the pixels and swallows a refusal; a request made by
    // the double is not the code under test asking, so only the code under test is refused.
    const askedByTheCodeUnderTest = !/fixtures\/pixelCanvas\.ts/.test(new Error().stack ?? '');
    if (
      askedByTheCodeUnderTest &&
      armed &&
      (plan.target ? plan.target === this : this.ordinal >= 0 && plan.ordinal === this.ordinal)
    ) {
      if (plan.step === 'contextThrows' && !fired) throw fire(`contextThrows#${this.ordinal}`);
      if (plan.step === 'nullContext') {
        fired = true;
        return null as never;
      }
    }
    return super.getContext();
  }
}

/** Replaces the global `OffscreenCanvas` and starts a fresh list; `vi.unstubAllGlobals()` undoes it. */
export const installSentinelCanvas = (): readonly TrackedCanvas[] => {
  const made = installTrackedCanvas();
  vi.stubGlobal('OffscreenCanvas', SentinelCanvas as unknown as typeof OffscreenCanvas);
  disarmSentinel();
  return made;
};

/** Faults apply to the canvases made from now on; the ordinal starts again at 0. */
export const armSentinel = (next: Partial<SentinelPlan>) => {
  plan = { step: null, ordinal: -1, cleanup: 'none', ...next };
  armed = true;
  counter = 0;
  fired = false;
  thrown = null;
  refusedResets = 0;
};

export const disarmSentinel = () => {
  armed = false;
  plan = { step: null, ordinal: -1, cleanup: 'none' };
};

/** What the armed fault threw (the exact object), or null while it has not fired. */
export const sentinel = (): SentinelMarker | null => thrown;
export const sentinelFired = (): boolean => fired;
export const refusedResetCount = (): number => refusedResets;

/** How many times each side was set to 0, whether or not the assignment was accepted. */
export const resetAttempts = (canvas: TrackedCanvas): { width: number; height: number } => ({
  width: canvas.events.filter(({ kind }) => kind === 'set-width:0').length,
  height: canvas.events.filter(({ kind }) => kind === 'set-height:0').length,
});

/** Any assignment to either side, to any value: what a borrowed canvas must never see. */
export const wasResized = (canvas: TrackedCanvas): boolean =>
  canvas.events.some(({ kind }) => /^set-(width|height):/.test(kind));
