/**
 * PEWORK-1672 / PEWORK-1911: what a History replay made and gives back (`releaseUnheld`) is retired through the page's receipt, not
 * by a reset that is forgotten with its owner. A reset that does not take stays owed to the page, which refuses heavy work until a
 * retry of the same canvas confirms it; a canvas that something holds, or that the replay did not make, is never reset.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockImageBitmap } from '../../__tests__/fixtures/canvas.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { keepForCache } from '../../util/release-canvas.ts';
import { NEW_LAYER_ACTION, OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { buildHistoryReplay } from '../history-replay-build.ts';
import type { HistoryItem } from '../history-types.ts';
import type { BlankLayerSource, LayersRecord } from '../layer-types.ts';
import { pageView } from '../open-physical-scope.ts';

/** The 4x3 canvases made since the last `arrange`, in order: a canvas whose reset can be made to fail, and that says how often it was tried. */
const made: Surface[] = [];
/** The index of the canvas a cache keeps handing out (the text raster cache does), if any. */
let cached: number | null = null;

class Surface {
  refusesReset = false;
  resets = 0;
  #width: number;
  #height: number;

  constructor(width: number, height: number) {
    this.#width = width;
    this.#height = height;
    if (width === 4 && height === 3) {
      if (cached === made.length) keepForCache(this);
      made.push(this);
    }
  }

  get width() {
    return this.#width;
  }
  set width(value: number) {
    this.#reset();
    this.#width = value;
  }
  get height() {
    return this.#height;
  }
  set height(value: number) {
    this.#reset();
    this.#height = value;
  }
  #reset() {
    this.resets += 1;
    if (this.refusesReset) throw new Error('reset refused');
  }

  getContext() {
    return { fillStyle: '', globalAlpha: 1, fillRect: () => undefined };
  }
}

const blank = (): BlankLayerSource => ({
  kind: 'blank',
  isBedrock: false,
  pos: { x: 5, y: 6, width: 4, height: 3 },
  color: '#336699',
  opacity: 1,
});

/** An opened document that borrows a bitmap, then two new blank layers; the replay runs to the last of them. */
function replayed() {
  made.length = 0;
  const size = { width: 100, height: 80 };
  const frame = { x: 0, y: 0, ...size };
  const borrowed = createMockImageBitmap(size.width, size.height);
  const opened = { ...createMockLayer({ id: 'opened', pos: frame, order: 0 }), bitmap: borrowed };
  const layers: LayersRecord = { opened };
  const history = [
    { id: 'open', actionName: OPEN_DOCUMENT_ACTION, layerId: 'opened', documentSource: { layers, size, frame } },
    ...[0, 1].map((index) => ({
      id: `new-${index}`,
      actionName: NEW_LAYER_ACTION,
      layerId: `blank-${index}`,
      layerSource: blank(),
    })),
  ] as HistoryItem[];
  const build = buildHistoryReplay({
    accepted: {
      history,
      totalSize: size,
      documentFrame: frame,
      documentResolution: null,
      deletedLayers: {},
      activeLayerId: 'opened',
    },
    entries: history,
    targetIndex: history.length - 1,
    switched: false,
    dpr: 1,
  });
  expect(made, 'the replay made a canvas for each blank layer').toHaveLength(2);
  return { build, borrowed, layers: build.updates.layers };
}

const sizes = () => made.map(({ width, height }) => [width, height]);

describe('the canvases a History replay gives back', () => {
  beforeEach(() => {
    cached = null;
    vi.stubGlobal('OffscreenCanvas', Surface);
  });
  afterEach(() => {
    // The global test reset keeps retirement receipts: settle a refused canvas here, or it holds the page for later cases.
    for (const canvas of made) canvas.refusesReset = false;
    pageView().retryUnsettledMemory();
    vi.unstubAllGlobals();
  });

  it('retires every canvas it made when none is held, owes nothing, and leaves the borrowed bitmap alone', () => {
    const { build, borrowed } = replayed();
    expect(sizes()).toEqual([
      [4, 3],
      [4, 3],
    ]);
    build.releaseUnheld([]);
    expect(sizes()).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect(pageView().hasUnsettledMemory()).toBe(false);
    expect([borrowed.width, borrowed.height]).toEqual([100, 80]);
    expect(borrowed.close).not.toHaveBeenCalled();
    // A canvas is given back once: a second give-back tries nothing.
    const tried = made.map(({ resets }) => resets);
    build.releaseUnheld([]);
    expect(made.map(({ resets }) => resets)).toEqual(tried);
  });

  it('keeps a canvas that a holder holds, and gives back the other', () => {
    const { build, layers } = replayed();
    build.releaseUnheld([layers['blank-0']!]);
    expect(made[0]!.resets, 'the held canvas was not touched').toBe(0);
    expect(sizes()).toEqual([
      [4, 3],
      [0, 0],
    ]);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it('owes a canvas whose reset does not take to the page until a retry of that same canvas does', () => {
    const { build } = replayed();
    made[0]!.refusesReset = true;
    build.releaseUnheld([]);
    expect(sizes(), 'the other canvas was given back, the refusing one is as it was').toEqual([
      [4, 3],
      [0, 0],
    ]);
    expect(pageView().hasUnsettledMemory(), 'it is owed').toBe(true);
    expect(pageView().holdHeavy('probe'), 'heavy work is refused while it is').toBeNull();

    made[0]!.refusesReset = false;
    const release = pageView().holdHeavy('probe');
    expect(release, 'the retry takes, and the page is free').not.toBeNull();
    release?.();
    expect(sizes()).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it('is not retried by the replay while the debt stands: only the page retries that canvas, and the debt ends with it', () => {
    const { build } = replayed();
    made[0]!.refusesReset = true;
    build.releaseUnheld([]);
    const owed = made[0]!.resets;
    build.releaseUnheld([]);
    expect(made[0]!.resets, 'the replay has forgotten it: only the page retries').toBe(owed);
    made[0]!.refusesReset = false;
    pageView().retryUnsettledMemory();
    expect(sizes()).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it('never tries a canvas a cache keeps handing out, owes nothing for it, and gives back the others', () => {
    cached = 0;
    const { build } = replayed();
    build.releaseUnheld([]);
    expect(made[0]!.resets, 'the cache canvas was not reset').toBe(0);
    expect(sizes()).toEqual([
      [4, 3],
      [0, 0],
    ]);
    expect(pageView().hasUnsettledMemory(), 'nothing is owed for a canvas no retry could ever empty').toBe(false);
    const release = pageView().holdHeavy('probe');
    expect(release, 'heavy work is not refused').not.toBeNull();
    release?.();
  });

  it('keeps a canvas a holder holds through its bitmap alone', () => {
    const { build, layers } = replayed();
    const held = layers['blank-0']!;
    build.releaseUnheld([{ ...held, tmpCanvas: null, bitmap: held.tmpCanvas as never }]);
    expect(made[0]!.resets).toBe(0);
    expect(sizes()).toEqual([
      [4, 3],
      [0, 0],
    ]);
  });
});
