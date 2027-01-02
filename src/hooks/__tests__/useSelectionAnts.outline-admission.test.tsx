/**
 * PEWORK-2382: a committed raster outline is allocated only while the page admits it.
 *
 * Real `useSelectionMarchingAnts` on the app's real physical scope. Canvases are jsdom's with the
 * setup file's mock contexts, so this shows who allocates and when, not what is painted.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Selection } from '../../contexts/general-types.ts';
import type { DocumentFrame } from '../../contexts/document-frame.ts';
import { openPhysicalScope } from '../../contexts/open-physical-scope.ts';
import { createMockCanvasContext } from '../../test/setup.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { selectionOutlineCacheHoldings, useSelectionMarchingAnts } from '../useSelectionAnts.ts';

const FRAME: DocumentFrame = { x: 0, y: 0, width: 200, height: 120 };

// Each mask is its own size, so that no test meets another's cached outline.
let nextWidth = 20;

function rasterSelection(id: string): Selection & { rasterMask: NonNullable<Selection['rasterMask']> } {
  const width = (nextWidth += 1);
  const bits = new Uint8Array(width * 3).fill(1);
  const rasterMask = encodeRasterSelectionMask(bits, width, 3, { x: 0, y: 0, width, height: 3 })!;
  return {
    id,
    isActive: true,
    lifecycle: 'committed',
    geometry: 'polygon',
    sourceTool: 'magic-wand',
    pos: { x: 0, y: 0, width: rasterMask.width, height: rasterMask.height },
    points: [],
    rasterMask,
  } as Selection & { rasterMask: NonNullable<Selection['rasterMask']> };
}

const isCached = (selection: Selection) => selectionOutlineCacheHoldings().includes(selection.rasterMask!.data);

const createElement = document.createElement.bind(document);
let created: HTMLCanvasElement[] = [];
/** Set by a test to spoil one canvas as it is created. */
let spoil: ((canvas: HTMLCanvasElement) => void) | null = null;
let frames: FrameRequestCallback[] = [];

/** The canvases made for the outline of `selection`: its mask plus a one-pixel rim. */
const outlinesOf = (selection: Selection) =>
  created.filter((canvas) => canvas.width === selection.rasterMask!.width + 2 && canvas.height === 5);

beforeEach(() => {
  created = [];
  spoil = null;
  frames = [];
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
    const element = createElement(tag, options);
    if (element instanceof HTMLCanvasElement) {
      created.push(element);
      spoil?.(element);
    }
    return element;
  }) as typeof document.createElement);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('cancelAnimationFrame', () => {});
});

// The scope is the app's one: every case gives back what it takes.
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount(selections: Selection[]) {
  const canvas = createElement('canvas');
  canvas.width = FRAME.width;
  canvas.height = FRAME.height;
  const ctx = createMockCanvasContext();
  canvas.getContext = vi.fn(() => ctx) as unknown as HTMLCanvasElement['getContext'];
  const overlayRef = { current: canvas };
  const hook = renderHook(
    (props: { selections: Selection[] }) =>
      useSelectionMarchingAnts({ overlayRef, documentFrame: FRAME, selections: props.selections }),
    { initialProps: { selections } }
  );
  return { ...hook, ctx };
}

function paintOneFrame() {
  const pending = frames;
  frames = [];
  act(() => pending.forEach((callback) => callback(0)));
}

/** Runs `end`, then lets the queued wake run. */
const freed = async (end: () => void) => {
  await act(async () => {
    end();
  });
};

const owe = () => {
  let settle = false;
  openPhysicalScope().retire({}, () => settle);
  return () => {
    settle = true;
    openPhysicalScope().retryUnsettledMemory();
  };
};

const holders: [string, () => () => void][] = [
  [
    'a file being opened',
    () => {
      const token = Symbol('open');
      expect(openPhysicalScope().hold(token)).toBe(true);
      expect(openPhysicalScope().startDecoding(token, 'held.png')).toBe(true);
      // An Open's end is announced by its lane, as here.
      return () => {
        openPhysicalScope().release(token);
        openPhysicalScope().notifyIdle(token as unknown as object);
      };
    },
  ],
  [
    'a History command',
    () => {
      const result = openPhysicalScope().holdOperation('History');
      if (!('held' in result)) throw new Error(result.refused);
      return () => result.held.release();
    },
  ],
  [
    'heavy work',
    () => {
      const release = openPhysicalScope().holdHeavy('other heavy work')!;
      return () => release();
    },
  ],
  [
    'a topology command',
    () => {
      const owner = {};
      expect(openPhysicalScope().beginTopology(owner)).toBe(true);
      return () => openPhysicalScope().endTopology(owner);
    },
  ],
  ['a release callback', () => openPhysicalScope().beginRelease()],
  ['memory still owed', owe],
];

describe('a committed raster outline the page will not admit yet', () => {
  it.each(holders)('allocates nothing during %s, then exactly one', async (_label, hold) => {
    const selection = rasterSelection('held');
    const end = hold();

    const { ctx } = mount([selection]);
    paintOneFrame();

    expect(outlinesOf(selection)).toHaveLength(0);
    expect(isCached(selection)).toBe(false);
    expect(ctx.drawImage).not.toHaveBeenCalled();

    await freed(end);
    paintOneFrame();

    expect(outlinesOf(selection)).toHaveLength(1);
    expect(isCached(selection)).toBe(true);
    expect(vi.mocked(ctx.drawImage).mock.calls.at(-1)![0]).toBe(outlinesOf(selection)[0]);
    expect(openPhysicalScope().memoryUnconfirmed()).toBe(false);
  });

  it('still paints a cached outline while the page is busy, without a second canvas', async () => {
    const selection = rasterSelection('cached');
    mount([selection]).unmount();
    expect(outlinesOf(selection)).toHaveLength(1);
    const release = openPhysicalScope().holdHeavy('other heavy work')!;

    const { ctx } = mount([selection]);
    paintOneFrame();

    expect(outlinesOf(selection)).toHaveLength(1);
    expect(vi.mocked(ctx.drawImage).mock.calls.at(-1)![0]).toBe(outlinesOf(selection)[0]);
    release();
  });

  it('forgets the request when the hook unmounts', async () => {
    const selection = rasterSelection('unmounted');
    const release = openPhysicalScope().holdHeavy('other heavy work')!;
    mount([selection]).unmount();

    await freed(release);

    expect(outlinesOf(selection)).toHaveLength(0);
  });

  it('builds only for the selection that is current when the page is freed', async () => {
    const first = rasterSelection('first');
    const second = rasterSelection('second');
    const release = openPhysicalScope().holdHeavy('other heavy work')!;
    const { rerender } = mount([first]);
    rerender({ selections: [second] });

    await freed(release);

    expect(outlinesOf(first)).toHaveLength(0);
    expect(outlinesOf(second)).toHaveLength(1);
  });

  it('starts no second outline while the first one failed and its canvas cannot be reset', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = rasterSelection('fails');
    const second = rasterSelection('waits');
    let stuck = true;
    let spoiled = 0;
    spoil = (canvas) => {
      if (spoiled++ > 0) return;
      const size = { width: 0, height: 0 };
      for (const axis of ['width', 'height'] as const) {
        Object.defineProperty(canvas, axis, {
          get: () => size[axis],
          // A reset is a write of zero, which a stuck canvas ignores.
          set: (value: number) => {
            if (value !== 0 || !stuck) size[axis] = value;
          },
        });
      }
      canvas.getContext = (() => null) as HTMLCanvasElement['getContext'];
    };

    mount([first, second]);

    expect(outlinesOf(first)).toHaveLength(1);
    expect(outlinesOf(second)).toHaveLength(0);
    expect(openPhysicalScope().hasUnsettledMemory()).toBe(true);

    await freed(() => {
      stuck = false;
      openPhysicalScope().retryUnsettledMemory();
    });

    // The failed canvas is reset (no longer an outline's size); one fresh canvas each.
    expect(openPhysicalScope().hasUnsettledMemory()).toBe(false);
    expect(outlinesOf(first)).toHaveLength(1);
    expect(outlinesOf(second)).toHaveLength(1);
    expect(isCached(first)).toBe(true);
    expect(isCached(second)).toBe(true);
  });
});

// A cached outline is proof of a mask's payload only for a record the miss path would also accept.
describe('a record that is not a selection mask', () => {
  type Mask = NonNullable<Selection['rasterMask']>;
  const read = vi.fn((value: number) => value);
  const spoiled: [string, (mask: Mask) => Mask][] = [
    ['an extra field', (mask) => ({ ...mask, extra: true }) as Mask],
    ['another prototype', (mask) => Object.assign(Object.create({ other: true }), mask) as Mask],
    [
      'a width that is not listed',
      (mask) => Object.defineProperty({ height: mask.height, data: mask.data }, 'width', { value: mask.width }) as Mask,
    ],
    [
      'a width behind a getter',
      (mask) =>
        Object.defineProperty({ height: mask.height, data: mask.data }, 'width', {
          enumerable: true,
          get: () => read(mask.width),
        }) as Mask,
    ],
  ];

  it.each(spoiled)('paints nothing with %s, whether or not its payload is cached', (_label, spoilMask) => {
    const selection = rasterSelection('spoiled');
    const broken = { ...selection, rasterMask: spoilMask(selection.rasterMask) };
    read.mockClear();

    const cold = mount([broken]);
    paintOneFrame();
    expect(cold.ctx.drawImage).not.toHaveBeenCalled();
    cold.unmount();

    mount([selection]).unmount();
    expect(isCached(selection)).toBe(true);
    const warm = mount([broken]);
    paintOneFrame();

    expect(warm.ctx.drawImage).not.toHaveBeenCalled();
    expect(outlinesOf(selection)).toHaveLength(1);
    expect(read).not.toHaveBeenCalled();
  });
});
