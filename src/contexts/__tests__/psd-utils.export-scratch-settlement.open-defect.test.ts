/**
 * PEWORK-2277: `savePsd` stages a composite canvas and one canvas per layer, and resets them best effort after the
 * encoder returns. A side that will not reset keeps its pixels allocated, and nothing remembers them once the save ends.
 *
 * `it.fails` marks what the export does not do yet: it passes while the defect is there and fails once it is fixed,
 * when it becomes an ordinary test. The other tests are controls that must hold before and after the fix. The witnesses
 * read the page's public state only, so the fix may keep the debt however it likes.
 *
 * Replaced: the canvas elements' resets and, for one outcome, the encoder's answer. The encoder itself is the real one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installPixelCanvasElement, ownedBitmapFrom, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import type { LayersRecord } from '../layer-types.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { savePsd } from '../psd-utils.ts';

const encoder = vi.hoisted(() => ({ fault: null as Error | null }));
vi.mock('ag-psd', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ag-psd')>();
  return {
    ...actual,
    writePsd: (...input: Parameters<typeof actual.writePsd>) => {
      if (encoder.fault) throw encoder.fault;
      return actual.writePsd(...input);
    },
  };
});

const SIZE = { width: 4, height: 3 };
type Side = 'width' | 'height';
type Reset = 'healthy' | 'thrown' | 'ignored' | 'effective then thrown';
type Outcome = 'success' | 'second draw fails' | 'encoder fails' | 'second layer has no context';
const OUTCOMES: readonly Outcome[] = ['success', 'second draw fails', 'encoder fails', 'second layer has no context'];
const BOTH: readonly Side[] = ['width', 'height'];
const cases = (resets: readonly Reset[]) =>
  resets.flatMap((reset) => OUTCOMES.map((outcome) => [reset, outcome] as const));

const raster = (rgb: readonly [number, number, number]) => {
  const data = new Uint8ClampedArray(SIZE.width * SIZE.height * 4);
  for (let index = 0; index < data.length; index += 4) data.set([...rgb, 255], index);
  return ownedBitmapFrom({ data, ...SIZE, colorSpace: 'srgb' } as unknown as ImageData);
};

function twoLayers(): LayersRecord {
  const layer = (id: string, order: number, rgb: readonly [number, number, number], visible: boolean) =>
    createMockLayer({
      id,
      name: id,
      order,
      visible,
      isBedrock: order === 0,
      pos: { x: 0, y: 0, ...SIZE },
      tmpCanvas: null,
      bitmap: raster(rgb),
    });
  return { a: layer('a', 0, [200, 0, 0], true), b: layer('b', 1, [0, 0, 200], true) };
}

const borrowed = (layers: LayersRecord) =>
  Object.values(layers).map((layer) => {
    const pixels = readPixelSource(layer.bitmap)!;
    return [pixels.width, pixels.height, Array.from(pixels.data)];
  });

interface Armed {
  reset: Reset;
  sides: readonly Side[];
  outcome: Outcome;
}

/** Canvases the export made, in order: the composite first, then one per layer. */
let created: HTMLCanvasElement[];
let attempts: { width: number; height: number }[];
let healed: boolean;

/** Every canvas made from here on refuses its reset as armed, and the armed outcome is injected. */
function arm({ reset, sides, outcome }: Armed) {
  const primary = new Error(outcome);
  created = [];
  attempts = [];
  healed = false;
  encoder.fault = outcome === 'encoder fails' ? primary : null;
  const createElement = document.createElement.bind(document) as (...input: unknown[]) => HTMLElement;
  const spy = vi.spyOn(document, 'createElement').mockImplementation(((...input: unknown[]) => {
    const element = createElement(...input);
    if (input[0] !== 'canvas') return element;
    const canvas = element as HTMLCanvasElement;
    const index = created.push(canvas) - 1;
    const tried = { width: 0, height: 0 };
    attempts.push(tried);
    for (const side of BOTH) {
      const native = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, side)!;
      Object.defineProperty(canvas, side, {
        configurable: true,
        get: () => native.get!.call(canvas) as number,
        set: (value: number) => {
          if (value === 0) tried[side] += 1;
          if (value !== 0 || healed || reset === 'healthy' || !sides.includes(side)) {
            native.set!.call(canvas, value);
            return;
          }
          if (reset === 'ignored') return;
          if (reset === 'effective then thrown') native.set!.call(canvas, value);
          throw new Error(`the ${side} cannot be reset`);
        },
      });
    }
    const contextOf = canvas.getContext.bind(canvas);
    Object.defineProperty(canvas, 'getContext', {
      configurable: true,
      value: (id: '2d') => {
        if (outcome === 'second layer has no context' && index === 2) return null;
        const context = contextOf(id)!;
        if (outcome === 'second draw fails' && index === 0) {
          const draw = context.drawImage.bind(context) as (...rest: unknown[]) => void;
          let draws = 0;
          (context as unknown as { drawImage: (...rest: unknown[]) => void }).drawImage = (...rest) => {
            draws += 1;
            if (draws === 2) throw primary;
            draw(...rest);
          };
        }
        return context;
      },
    });
    return canvas;
  }) as typeof document.createElement);
  return { primary, spy };
}

const dimensions = () => created.map((canvas) => [canvas.width, canvas.height]);
const ALL_ZERO = () => created.map(() => [0, 0]);

/** One export with the fault armed: what it answered, and what it threw. */
async function exportWith(armed: Armed, layers: LayersRecord = twoLayers()) {
  const { primary, spy } = arm(armed);
  let bytes: Uint8Array | null = null;
  let failure: unknown = null;
  try {
    bytes = new Uint8Array(await savePsd(layers, SIZE));
  } catch (error) {
    failure = error;
  }
  spy.mockRestore();
  encoder.fault = null;
  return { bytes, failure, primary };
}

const HEALTHY: Armed = { reset: 'healthy', sides: BOTH, outcome: 'success' };

beforeEach(() => {
  installPixelCanvasElement();
});
afterEach(() => {
  encoder.fault = null;
  // The scope reset keeps memory debts, as the page would. Each test pays its own, or the next one starts refused.
  healed = true;
  pageView().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
});

describe('savePsd scratch canvases: controls', () => {
  it.each(cases(['healthy', 'thrown', 'ignored', 'effective then thrown']))(
    '%s reset, %s: the healthy bytes or the failure it had, and the borrowed rasters unchanged',
    async (reset, outcome) => {
      const reference = await exportWith(HEALTHY);
      const layers = twoLayers();
      const before = borrowed(layers);

      const result = await exportWith({ reset, sides: BOTH, outcome }, layers);

      if (outcome === 'success') {
        expect(result.failure).toBeNull();
        expect(result.bytes).toEqual(reference.bytes);
        // More than the 26 bytes of a PSD header, so that equality above is not between two stubs.
        expect(result.bytes!.length).toBeGreaterThan(26);
      } else {
        expect(result.bytes).toBeNull();
        if (outcome === 'second layer has no context') {
          expect((result.failure as Error).message).toBe('PSD requires a 2D canvas context');
        } else {
          expect(result.failure).toBe(result.primary);
        }
      }
      expect(created).toHaveLength(3);
      for (const tried of attempts) {
        expect(tried.width).toBeGreaterThan(0);
        expect(tried.height).toBeGreaterThan(0);
      }
      expect(borrowed(layers)).toEqual(before);
    }
  );

  it.each(cases(['healthy', 'effective then thrown']))(
    '%s reset, %s: every canvas ends empty and the page owes nothing',
    async (reset, outcome) => {
      await exportWith({ reset, sides: BOTH, outcome });

      expect(dimensions()).toEqual(ALL_ZERO());
      expect(pageView().hasUnsettledMemory()).toBe(false);
      const release = pageView().holdHeavy('independent work');
      expect(release).not.toBeNull();
      release?.();
    }
  );
});

describe('savePsd scratch canvases: a reset that does not happen', () => {
  it.fails.each(cases(['thrown', 'ignored']))(
    '(open defect) %s reset, %s: the page still owes the pixels after the save ends and refuses other heavy work',
    async (reset, outcome) => {
      await exportWith({ reset, sides: BOTH, outcome });
      expect(dimensions()).not.toEqual(ALL_ZERO());

      expect(pageView().hasUnsettledMemory()).toBe(true);
      expect(pageView().holdHeavy('independent work')).toBeNull();
    }
  );

  it.fails.each(cases(['thrown', 'ignored']))(
    '(open defect) %s reset, %s: once it can, a retry empties exactly those canvases',
    async (reset, outcome) => {
      await exportWith({ reset, sides: BOTH, outcome });

      healed = true;
      pageView().retryUnsettledMemory();

      expect(dimensions()).toEqual(ALL_ZERO());
      expect(pageView().hasUnsettledMemory()).toBe(false);
    }
  );

  it.fails.each([
    ['width', 'thrown'],
    ['width', 'ignored'],
    ['height', 'thrown'],
    ['height', 'ignored'],
  ] as const)('(open defect) only the %s is %s: the part-sized canvases are still owed', async (side, reset) => {
    await exportWith({ reset, sides: [side], outcome: 'success' });
    expect(dimensions()).not.toEqual(ALL_ZERO());

    expect(pageView().hasUnsettledMemory()).toBe(true);
  });
});
