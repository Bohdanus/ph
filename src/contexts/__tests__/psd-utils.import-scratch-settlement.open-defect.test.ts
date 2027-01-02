/**
 * PEWORK-2368: a failed `loadPsd` returns nothing, so the canvases it staged are its own to give back. It resets them
 * best effort and forgets a side that does not take, while the page goes on admitting heavy work. The `it.fails` cases
 * state the wanted behaviour and read only what the page and the canvases show; the ordinary cases hold both before and
 * after a fix, and carry the fixture's sanity checks, since an `it.fails` also passes on a broken setup.
 *
 * The codec is the real `ag-psd`, reading files its own writer made. Replaced: the canvas elements (pixel doubles), and
 * on the canvases of one import their resets and one drawing step. No native memory is measured.
 */
import { writePsd } from 'ag-psd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installPixelCanvasElement, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { loadPsd, type PsdDocument } from '../psd-utils.ts';

const SIZE = { width: 2, height: 2 };
const SIDES = ['width', 'height'] as const;
type Side = (typeof SIDES)[number];
type Reset = 'healthy' | 'thrown' | 'ignored' | 'effective then thrown';
type Refused = 'width' | 'height' | 'both';
type Failure = 'second layer draw' | 'second layer context' | 'composite draw';

const FAILURES: readonly Failure[] = ['second layer draw', 'second layer context', 'composite draw'];
const cases = (resets: readonly Reset[]) =>
  resets.flatMap((reset) =>
    (['width', 'height', 'both'] as const).flatMap((refused) =>
      FAILURES.map((failure) => [reset, refused, failure] as const)
    )
  );
const EVERY_RESET = cases(['healthy', 'thrown', 'ignored', 'effective then thrown']);
const CONFIRMED = cases(['healthy', 'effective then thrown']);
const UNCONFIRMED = cases(['thrown', 'ignored']);

const pixels = (first: number) => ({
  ...SIZE,
  data: new Uint8ClampedArray(Array.from({ length: 16 }, (_, index) => (index % 4 === 3 ? 255 : first + index))),
});
const LOWER = pixels(10);
const UPPER = pixels(100);
const COMPOSITE = pixels(50);

const layer = (name: string, imageData: ReturnType<typeof pixels>) => ({
  name,
  left: 0,
  top: 0,
  right: SIZE.width,
  bottom: SIZE.height,
  imageData,
});
const TWO_LAYERS = writePsd({ ...SIZE, children: [layer('Lower', LOWER), layer('Upper', UPPER)] });
/** Only an empty group and no leaf layer, so the import stages its one canvas for the flattened composite. */
const COMPOSITE_ONLY = writePsd({ ...SIZE, children: [{ name: 'empty group', children: [] }], imageData: COMPOSITE });

const fileOf = (failure: Failure) => (failure === 'composite draw' ? COMPOSITE_ONLY : TWO_LAYERS);
const canvasesOf = (failure: Failure) => (failure === 'composite draw' ? 1 : 2);

interface Staged {
  canvas: HTMLCanvasElement;
  /** How often each side was asked to reset. */
  resets: Record<Side, number>;
}

let healed: boolean;

/** One real import whose canvases refuse the armed side; `failure` also breaks its last canvas after it is sized. */
async function importWith(reset: Reset, refused: Refused, failure: Failure | null, buffer: ArrayBuffer) {
  const primary = new Error(String(failure));
  const staged: Staged[] = [];
  const createElement = document.createElement.bind(document) as (...input: unknown[]) => HTMLElement;
  const spy = vi.spyOn(document, 'createElement').mockImplementation(((...input: unknown[]) => {
    const element = createElement(...input);
    if (input[0] !== 'canvas') return element;
    const canvas = element as HTMLCanvasElement;
    const resets = { width: 0, height: 0 };
    const index = staged.push({ canvas, resets }) - 1;
    for (const side of SIDES) {
      const native = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, side)!;
      Object.defineProperty(canvas, side, {
        configurable: true,
        get: () => native.get!.call(canvas) as number,
        set: (value: number) => {
          if (value === 0) resets[side] += 1;
          if (value !== 0 || healed || reset === 'healthy' || (refused !== 'both' && refused !== side)) {
            native.set!.call(canvas, value);
            return;
          }
          if (reset === 'ignored') return;
          if (reset === 'effective then thrown') native.set!.call(canvas, value);
          throw new Error(`the ${side} cannot be reset`);
        },
      });
    }
    if (failure !== null && index === canvasesOf(failure) - 1) {
      const contextOf = canvas.getContext.bind(canvas);
      Object.defineProperty(canvas, 'getContext', {
        configurable: true,
        value: (id: '2d') => {
          if (failure === 'second layer context') return null;
          const context = contextOf(id)!;
          context.putImageData = () => {
            throw primary;
          };
          return context;
        },
      });
    }
    return canvas;
  }) as typeof document.createElement);
  let imported: PsdDocument | null = null;
  let error: unknown = null;
  try {
    imported = await loadPsd(buffer);
  } catch (thrown) {
    error = thrown;
  } finally {
    spy.mockRestore();
  }
  return { imported, error, primary, staged };
}

const fail = (reset: Reset, refused: Refused, failure: Failure) => importWith(reset, refused, failure, fileOf(failure));

const dimensions = (staged: readonly Staged[]) => staged.map(({ canvas }) => [canvas.width, canvas.height]);
const resetCounts = (staged: readonly Staged[]) => staged.map(({ resets }) => ({ ...resets }));
const empty = (staged: readonly Staged[]) => staged.map(() => [0, 0]);

const rastersOf = (imported: PsdDocument) =>
  Object.values(imported.layers).map((entry) => Array.from(readPixelSource(entry.bitmap)!.data));

/** A fresh import of the same file succeeds, with the file's own pixels on live canvases. */
async function expectFreshImport(failure: Failure) {
  const imported = await loadPsd(fileOf(failure));
  const expected = failure === 'composite draw' ? [COMPOSITE] : [LOWER, UPPER];
  expect(rastersOf(imported)).toEqual(expected.map(({ data }) => Array.from(data)));
}

/** The next Open, through the entry every opened file takes. */
const openNext = (failure: Failure) => loadDocumentFile(new File([fileOf(failure)], 'next.psd'));

beforeEach(async () => {
  installPixelCanvasElement();
  healed = false;
  // The codec keeps one canvas of its own, made on first use. It is made here, so that only the import's are tracked.
  await loadPsd(TWO_LAYERS);
});
afterEach(() => {
  // The scope reset keeps memory debts, as the page would. Each test pays its own, or the next one starts refused.
  healed = true;
  pageView().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
});

describe('loadPsd staging canvases: controls', () => {
  it.each(EVERY_RESET)(
    '%s reset of %s, %s: the import keeps its own error and asks both sides of each canvas once',
    async (reset, refused, failure) => {
      const { imported, error, primary, staged } = await fail(reset, refused, failure);

      expect(imported).toBeNull();
      if (failure === 'second layer context') {
        expect((error as Error).message).toBe('PSD requires a 2D canvas context');
      } else {
        expect(error).toBe(primary);
      }
      expect(resetCounts(staged)).toEqual(Array(canvasesOf(failure)).fill({ width: 1, height: 1 }));
    }
  );

  it.each(CONFIRMED)(
    '%s reset of %s, %s: every canvas is empty, nothing is owed and the next Open and import succeed',
    async (reset, refused, failure) => {
      const { staged } = await fail(reset, refused, failure);

      expect(dimensions(staged)).toEqual(empty(staged));
      expect(pageView().hasUnsettledMemory()).toBe(false);
      const release = pageView().holdHeavy('independent work');
      expect(release).not.toBeNull();
      release?.();

      pageView().retryUnsettledMemory();
      await expect(openNext(failure)).resolves.toMatchObject({ fileName: 'next.psd' });
      await expectFreshImport(failure);
      expect(resetCounts(staged)).toEqual(Array(canvasesOf(failure)).fill({ width: 1, height: 1 }));
    }
  );

  it.each(UNCONFIRMED)('%s reset of %s, %s: the refused sides keep their size', async (reset, refused, failure) => {
    const { staged } = await fail(reset, refused, failure);

    const left = [refused === 'height' ? 0 : SIZE.width, refused === 'width' ? 0 : SIZE.height];
    expect(dimensions(staged)).toEqual(Array(canvasesOf(failure)).fill(left));
  });

  it.each(
    (['healthy', 'thrown', 'ignored', 'effective then thrown'] as const).flatMap((reset) =>
      [TWO_LAYERS, COMPOSITE_ONLY].map(
        (file) => [reset, file === TWO_LAYERS ? 'two layers' : 'composite', file] as const
      )
    )
  )('%s reset, successful import of %s: the returned canvases stay live', async (reset, _name, file) => {
    const { imported, error, staged } = await importWith(reset, 'both', null, file);

    expect(error).toBeNull();
    const bitmaps = Object.values(imported!.layers).map((entry) => entry.bitmap);
    expect(bitmaps).toHaveLength(staged.length);
    staged.forEach(({ canvas }, index) => expect(bitmaps[index]).toBe(canvas));
    const expected = file === COMPOSITE_ONLY ? [COMPOSITE] : [LOWER, UPPER];
    expect(rastersOf(imported!)).toEqual(expected.map(({ data }) => Array.from(data)));
    expect(resetCounts(staged)).toEqual(staged.map(() => ({ width: 0, height: 0 })));
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });
});

// Open defect, PEWORK-2368.
describe('loadPsd staging canvases: a reset that does not happen', () => {
  it.fails.each(UNCONFIRMED)(
    '%s reset of %s, %s: the page still owes the pixels and refuses other heavy work',
    async (reset, refused, failure) => {
      await fail(reset, refused, failure);

      expect(pageView().hasUnsettledMemory()).toBe(true);
      expect(pageView().holdHeavy('independent work')).toBeNull();
    }
  );

  it.fails.each(UNCONFIRMED)(
    '%s reset of %s, %s: the next Open is refused before it makes a canvas',
    async (reset, refused, failure) => {
      await fail(reset, refused, failure);
      const createElement = vi.spyOn(document, 'createElement');

      await expect(openNext(failure)).rejects.toThrow('Physical memory retirement is unsettled');

      expect(createElement.mock.calls.filter(([tag]) => tag === 'canvas')).toEqual([]);
    }
  );

  it.fails.each(UNCONFIRMED)(
    '%s reset of %s, %s: once it can, a retry empties exactly those canvases and a fresh import succeeds',
    async (reset, refused, failure) => {
      const { staged } = await fail(reset, refused, failure);
      expect(pageView().retryUnsettledMemory()).toBe(true);

      healed = true;
      expect(pageView().retryUnsettledMemory()).toBe(false);

      expect(dimensions(staged)).toEqual(empty(staged));
      const settled = resetCounts(staged);
      pageView().retryUnsettledMemory();
      await expectFreshImport(failure);
      expect(resetCounts(staged)).toEqual(settled);
    }
  );
});
