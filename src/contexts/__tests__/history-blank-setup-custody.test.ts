/**
 * PEWORK-2155: History replay makes a blank layer's canvas in `createLayerSource`, and the replay builder records it only once the
 * layer is returned. A throw, or a null context, between the two must not leave a live canvas that nobody can retire: it is given
 * back through the page's receipt before the setup error goes on, so a reset that does not take stays owed to the page. A caller's
 * own `blankCanvas` stays the caller's. The cases that hold either way carry the fixture's sanity checks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockImageBitmap } from '../../__tests__/fixtures/canvas.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { NEW_LAYER_ACTION, OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { buildHistoryReplay } from '../history-replay-build.ts';
import type { HistoryItem } from '../history-types.ts';
import type { BlankLayerSource, LayersRecord } from '../layer-types.ts';
import { createLayerSource } from '../layer-utils.ts';
import { pageView } from '../open-physical-scope.ts';

const MODES = ['nullContext', 'contextThrows', 'fillStyle', 'globalAlpha', 'fillRect'] as const;
type Mode = (typeof MODES)[number];
type Fault = { mode: Mode; nth: number; refusesReset?: boolean };

const refused = new Error('blank setup refused');
/** The 4x3 canvases made since the last `arm`, in order. */
const made: Surface[] = [];
let armed: Fault | null = null;

class Surface {
  fault: Mode | null = null;
  refusesReset = false;
  resets = 0;
  readonly ops: unknown[][] = [];
  #width: number;
  #height: number;

  constructor(width: number, height: number) {
    this.#width = width;
    this.#height = height;
    if (width !== 4 || height !== 3) return;
    if (armed?.nth === made.length) {
      this.fault = armed.mode;
      this.refusesReset = armed.refusesReset ?? false;
    }
    made.push(this);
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
    if (this.fault === 'contextThrows') throw refused;
    if (this.fault === 'nullContext') return null;
    const step = (name: string, ...args: unknown[]) => {
      if (this.fault === name) throw refused;
      this.ops.push([name, ...args]);
    };
    return {
      set fillStyle(value: string) {
        step('fillStyle', value);
      },
      set globalAlpha(value: number) {
        step('globalAlpha', value);
      },
      fillRect: (...args: number[]) => step('fillRect', ...args),
    };
  }
}

const blank = (opacity = 0.5): BlankLayerSource => ({
  kind: 'blank',
  isBedrock: false,
  pos: { x: 5, y: 6, width: 4, height: 3 },
  color: '#336699',
  opacity,
});

/** An opened document that borrows a bitmap, then `blanks` new blank layers; the replay runs to the last of them. */
function arrange(blanks: number, opacity?: number) {
  const size = { width: 100, height: 80 };
  const frame = { x: 0, y: 0, ...size };
  const borrowed = createMockImageBitmap(size.width, size.height);
  const opened = { ...createMockLayer({ id: 'opened', pos: frame, order: 0 }), bitmap: borrowed };
  const layers: LayersRecord = { opened };
  const history: readonly HistoryItem[] = [
    { id: 'open', actionName: OPEN_DOCUMENT_ACTION, layerId: 'opened', documentSource: { layers, size, frame } },
    ...Array.from({ length: blanks }, (_, index) => ({
      id: `new-${index}`,
      actionName: NEW_LAYER_ACTION,
      layerId: `blank-${index}`,
      layerSource: blank(opacity),
    })),
  ] as HistoryItem[];
  const run = () =>
    buildHistoryReplay({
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
  return { borrowed, opened, run };
}

function arm(fault: Fault | null = null) {
  made.length = 0;
  armed = fault;
}

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

function expectSetupError(error: unknown, mode: Mode) {
  if (mode === 'nullContext') expect(error).toEqual(new Error('Unable to initialize blank layer canvas'));
  else expect(error).toBe(refused);
}

describe('blank layer setup failure in History replay', () => {
  beforeEach(() => {
    arm();
    vi.stubGlobal('OffscreenCanvas', Surface);
  });
  afterEach(() => {
    // The global test reset keeps retirement receipts: settle a refused canvas here, or it holds the page for later cases.
    for (const canvas of made) canvas.refusesReset = false;
    pageView().retryUnsettledMemory();
    vi.unstubAllGlobals();
  });

  describe.each(MODES)('%s', (mode) => {
    it.each([0, 1])('keeps the error and the borrowed bitmap, and retires %i earlier blank(s)', (prefix) => {
      const { borrowed, opened, run } = arrange(prefix + 1);
      arm({ mode, nth: prefix });
      expectSetupError(thrownBy(run), mode);
      expect(made).toHaveLength(prefix + 1);
      expect(made[prefix]!.fault).toBe(mode);
      expect(made.slice(0, prefix).map(({ width, height }) => [width, height])).toEqual(
        Array.from({ length: prefix }, () => [0, 0])
      );
      expect(opened.bitmap).toBe(borrowed);
      expect([borrowed.width, borrowed.height]).toEqual([100, 80]);
      expect(borrowed.close).not.toHaveBeenCalled();
    });

    for (const prefix of [0, 1]) {
      it(`retires the unreturned canvas after ${prefix} successful blank(s)`, () => {
        const { run } = arrange(prefix + 1);
        arm({ mode, nth: prefix });
        thrownBy(run);
        expect([made[prefix]!.width, made[prefix]!.height]).toEqual([0, 0]);
      });
    }

    it('never resets a canvas the caller supplied', () => {
      const own = new Surface(4, 3);
      own.fault = mode;
      expectSetupError(
        thrownBy(() => createLayerSource({ layers: {}, source: blank(), blankCanvas: own as never })),
        mode
      );
      expect([own.resets, own.width, own.height]).toEqual([0, 4, 3]);
      expect(made).toEqual([own]);
    });
  });

  it('keeps the setup error when the failed canvas would refuse its reset', () => {
    const { run } = arrange(1);
    arm({ mode: 'fillRect', nth: 0, refusesReset: true });
    expect(thrownBy(run)).toBe(refused);
    expect(made).toHaveLength(1);
    expect(made[0]!.refusesReset).toBe(true);
  });

  it('owes a failed canvas that refuses its reset to the page until the reset takes', () => {
    const { run } = arrange(1);
    arm({ mode: 'fillRect', nth: 0, refusesReset: true });
    thrownBy(run);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(pageView().holdHeavy('probe')).toBeNull();
    made[0]!.refusesReset = false;
    const release = pageView().holdHeavy('probe');
    expect(release).not.toBeNull();
    release?.();
    expect([made[0]!.width, made[0]!.height]).toEqual([0, 0]);
  });

  it.each([0.5, 1])('gives a healthy blank at opacity %s its filled canvas, unreset', (opacity) => {
    const { run } = arrange(1, opacity);
    arm();
    const layer = run().updates.layers['blank-0']!;
    const [canvas] = made;
    expect(made).toHaveLength(1);
    expect(layer.tmpCanvas).toBe(canvas);
    expect(layer.bitmap).toBe(canvas);
    expect([canvas!.resets, canvas!.width, canvas!.height]).toEqual([0, 4, 3]);
    expect(canvas!.ops).toEqual([
      ['fillStyle', '#336699'],
      ...(opacity === 1 ? [] : [['globalAlpha', opacity]]),
      ['fillRect', 0, 0, 4, 3],
    ]);
  });
});
