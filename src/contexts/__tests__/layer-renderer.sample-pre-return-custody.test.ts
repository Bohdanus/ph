/**
 * PEWORK-2374: `composeDocumentSample` makes a full-frame canvas and, when no sample comes out of the call (the 2D context
 * is missing, or a draw throws), is the only code that can give it back: the caller never receives it. A side that will not
 * reset must stay owed to the page, which then refuses heavy work until a retry confirms the reset, instead of being
 * forgotten after one best-effort try. The sample that IS returned belongs to the caller and is never reset here.
 *
 * The composer, the layer drawing and the page's retirement table are the real ones. Only the canvas is a double: its reset
 * and, for one outcome, its context or its draw.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { installTrackedCanvas, TrackedCanvas, usesAfterRelease } from '../../__tests__/fixtures/trackedCanvas.ts';
import { composeDocumentSample } from '../layer-renderer.ts';
import type { Layer } from '../layer-types.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';

const FRAME = { x: 0, y: 0, width: 4, height: 3 };
type Side = 'width' | 'height';
type Reset = 'healthy' | 'ignored' | 'thrown' | 'effective then thrown';
type Outcome = 'returned' | 'no context' | 'draw fails';

const BOTH: readonly Side[] = ['width', 'height'];
const FAILED: readonly Outcome[] = ['no context', 'draw fails'];
const SIDES: readonly (readonly Side[])[] = [BOTH, ['width'], ['height']];

/** What the canvas made while armed does. Only the first canvas made after arming, the composite, is affected. */
const plan = { armed: false, counter: 0, reset: 'healthy' as Reset, sides: BOTH, outcome: 'returned' as Outcome };
let healed = false;
let primary: Error | null = null;
/** Every attempt to set a side to 0 on the composite, whether or not it took. */
const tried = { width: 0, height: 0 };
let composite: ResetCanvas | null = null;

class ResetCanvas extends TrackedCanvas {
  constructor(width: number, height: number) {
    super(width, height);
    if (!plan.armed || plan.counter++ !== 0) return;
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the test reads the composite it is about
    composite = this;
    for (const side of BOTH) {
      const own = Object.getOwnPropertyDescriptor(this, side)!;
      Object.defineProperty(this, side, {
        configurable: true,
        get: own.get,
        set: (value: number) => {
          if (value === 0) tried[side] += 1;
          if (value !== 0 || healed || plan.reset === 'healthy' || !plan.sides.includes(side)) {
            own.set!.call(this, value);
            return;
          }
          if (plan.reset === 'ignored') return;
          if (plan.reset === 'effective then thrown') own.set!.call(this, value);
          throw new Error(`the ${side} cannot be reset`);
        },
      });
    }
    if (plan.outcome === 'draw fails') {
      const draw = this.ctx.drawImage.bind(this.ctx) as (...rest: unknown[]) => void;
      (this.ctx as unknown as { drawImage: (...rest: unknown[]) => void }).drawImage = (...rest) => {
        // The second layer fails, so one layer is already drawn when it does.
        if (this.events.filter(({ kind }) => kind === 'draw').length >= 1) throw primary;
        draw(...rest);
      };
    }
  }

  getContext() {
    if (plan.armed && this === composite && plan.outcome === 'no context') return null as never;
    return super.getContext();
  }
}

let made: readonly TrackedCanvas[] = [];

function stack() {
  const bitmaps = [0, 1].map((index) => {
    const canvas = new OffscreenCanvas(4, 3) as unknown as TrackedCanvas;
    for (let at = 0; at < 4 * 3; at++) canvas.ctx.pixels.set([40 + index * 90, 10, 20, 255], at * 4);
    return canvas;
  });
  const layers: Layer[] = bitmaps.map((bitmap, index) => ({
    id: `l${index}`,
    name: `l${index}`,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: bitmap as unknown as ImageBitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: index,
    pos: { x: 0, y: 0, width: 4, height: 3 },
    presentationBounds: null,
    operations: [],
  }));
  return { bitmaps, layers };
}

function arm(reset: Reset, sides: readonly Side[], outcome: Outcome) {
  Object.assign(plan, { armed: true, counter: 0, reset, sides, outcome });
  healed = false;
  primary = new Error(`the draw failed (${outcome})`);
  tried.width = 0;
  tried.height = 0;
  composite = null;
}

function compose(layers: Layer[]) {
  let value: ReturnType<typeof composeDocumentSample> | undefined;
  let failure: unknown = null;
  try {
    value = composeDocumentSample(layers, FRAME);
  } catch (error) {
    failure = error;
  }
  plan.armed = false;
  return { value, failure };
}

const dimensions = () => [composite!.width, composite!.height];

function install() {
  made = installTrackedCanvas();
  vi.stubGlobal('OffscreenCanvas', ResetCanvas as unknown as typeof OffscreenCanvas);
  plan.armed = false;
  composite = null;
}

afterEach(() => {
  vi.restoreAllMocks();
  // A reset that will not take is owed to the page for good, and the scope reset keeps it, as the page would.
  healed = true;
  pageView().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  plan.armed = false;
  vi.unstubAllGlobals();
});

describe('composeDocumentSample without a sample: a reset that does not take stays owed to the page', () => {
  it.each(
    FAILED.flatMap((outcome) =>
      (['ignored', 'thrown'] as const).flatMap((reset) => SIDES.map((sides) => [outcome, reset, sides] as const))
    )
  )(
    '%s, reset %s on %s: the composite is owed, the next heavy work is refused, a retry settles it once',
    (outcome, reset, sides) => {
      install();
      const { bitmaps, layers } = stack();
      arm(reset, sides, outcome);

      const { value, failure } = compose(layers);

      // The failure that stopped the sample is the answer, whatever the canvas does.
      if (outcome === 'draw fails') {
        expect(failure).toBe(primary);
      } else {
        expect(failure).toBeNull();
        expect(value).toBeNull();
      }
      expect(made.filter((canvas) => canvas === composite)).toHaveLength(1);
      expect(tried).toEqual({ width: 1, height: 1 });
      expect(usesAfterRelease(made)).toEqual([]);
      // The layers' own rasters are borrowed and are never reset.
      expect(bitmaps.map((canvas) => [canvas.width, canvas.height])).toEqual([
        [4, 3],
        [4, 3],
      ]);

      // Owed: the page refuses the next producer until a retry confirms the reset.
      expect(pageView().hasUnsettledMemory()).toBe(true);
      expect(pageView().holdHeavy('next producer')).toBeNull();
      expect(dimensions()).not.toEqual([0, 0]);

      healed = true;
      expect(pageView().retryUnsettledMemory()).toBe(false);
      expect(pageView().hasUnsettledMemory()).toBe(false);
      expect(dimensions()).toEqual([0, 0]);
      const settled = { ...tried };
      expect(pageView().retryUnsettledMemory()).toBe(false);
      expect(tried).toEqual(settled);
      const next = pageView().holdHeavy('next producer');
      expect(next).not.toBeNull();
      next?.();

      // Nothing else was emptied, and a fresh sample is made and handed over untouched.
      expect(bitmaps.map((canvas) => [canvas.width, canvas.height])).toEqual([
        [4, 3],
        [4, 3],
      ]);
      const fresh = composeDocumentSample(layers, FRAME);
      expect(fresh).not.toBeNull();
      expect([fresh!.bitmap.width, fresh!.bitmap.height]).toEqual([4, 3]);
    }
  );
});

describe('composeDocumentSample without a sample: a reset that is confirmed owes nothing', () => {
  it.each(
    FAILED.flatMap((outcome) =>
      (
        [
          ['healthy', BOTH],
          ['effective then thrown', BOTH],
          ['effective then thrown', ['width']],
          ['effective then thrown', ['height']],
        ] as const
      ).map(([reset, sides]) => [outcome, reset, sides] as const)
    )
  )('%s, reset %s on %s: empty, nothing owed, the answer unchanged', (outcome, reset, sides) => {
    install();
    const { layers } = stack();
    arm(reset, sides, outcome);

    const { value, failure } = compose(layers);

    if (outcome === 'draw fails') expect(failure).toBe(primary);
    else expect([failure, value]).toEqual([null, null]);
    expect(tried).toEqual({ width: 1, height: 1 });
    expect(dimensions()).toEqual([0, 0]);
    expect(pageView().hasUnsettledMemory()).toBe(false);
    const next = pageView().holdHeavy('next producer');
    expect(next).not.toBeNull();
    next?.();
    expect(usesAfterRelease(made)).toEqual([]);
  });
});

describe('composeDocumentSample without a sample: a page that cannot take the receipt', () => {
  it.each(FAILED)('%s: the failure stands and the refusal is reported once', (outcome) => {
    install();
    const { layers } = stack();
    arm('healthy', BOTH, outcome);
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const noReceipt = new Error('the page cannot take a receipt');
    vi.spyOn(pageView(), 'retire').mockImplementation(() => {
      throw noReceipt;
    });

    const { value, failure } = compose(layers);

    if (outcome === 'draw fails') expect(failure).toBe(primary);
    else expect([failure, value]).toEqual([null, null]);
    expect(report).toHaveBeenCalledWith('Unable to retire a temporary render surface', noReceipt);
    expect(report).toHaveBeenCalledTimes(1);
  });
});

describe('composeDocumentSample with a sample: the caller owns it', () => {
  it.each(['healthy', 'ignored', 'thrown', 'effective then thrown'] as const)(
    'hands the composite over untouched and owes nothing (reset %s)',
    (reset) => {
      install();
      const { layers } = stack();
      arm(reset, BOTH, 'returned');

      const { value, failure } = compose(layers);

      expect(failure).toBeNull();
      expect(value?.bitmap).toBe(composite);
      expect(tried).toEqual({ width: 0, height: 0 });
      expect([composite!.width, composite!.height]).toEqual([4, 3]);
      expect(pageView().hasUnsettledMemory()).toBe(false);
      expect(usesAfterRelease(made)).toEqual([]);
    }
  );
});
