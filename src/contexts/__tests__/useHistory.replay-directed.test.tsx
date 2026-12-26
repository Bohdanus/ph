/**
 * Directed cases for PEWORK-1308 that the card's own tests leave out, each run through the real hooks and compared with a
 * straight session (see the harness): the sequence from the report at every display density; a layer placed from an image
 * (which has a raster in `bitmap` only); tool-made layers at a density through a rotated crop with undo and redo around
 * it; a layer removed and brought back by undo; a live layer with a cache crossing two document crops; and, for the
 * durable replay, a move made after Delete Cropped followed by every kind of raster edit that grows or paints, a layer
 * that grew and was then trimmed, a layer moved between two raster edits, and where the composite paints a layer that
 * has only affine operations (with moves, crops and switched-off moves around them).
 *
 * Lives under src/, so no meta-test registration is needed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as P from './pixel-history.harness.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

beforeEach(() => {
  P.installCanvasGlobals();
  P.installPaintStubs();
});
afterEach(() => {
  P.releaseAll();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const DENSITIES = [1, 1.25, 1.5, 2, 3];
const BASE = { x: 10, y: 8, w: 6, h: 5 };
const doing = (spec: P.Spec): P.Action => ({ a: 'do', spec });
const UNDO: P.Action = { a: 'undo' };
const REDO: P.Action = { a: 'redo' };

/** Whether the raster holds a pixel the stroke stub wrote with `value`. */
const holdsStroke = (raster: unknown, value: number) => {
  const bytes = P.bytesOf(raster);
  for (let i = 0; i < bytes.length; i += 4)
    if (bytes[i] === value && bytes[i + 1] === 1 && bytes[i + 2] === 2 && bytes[i + 3] === 255) return true;
  return false;
};

describe('a stroke made before a grow is still there after undo and a second grow', () => {
  const GROWS = [
    { x: 8, y: 6, w: 12, h: 9 },
    { x: 10, y: 8, w: 6, h: 5 },
    { x: 4, y: 4, w: 30, h: 30 },
    { x: 11.5, y: 9.25, w: 9, h: 7 },
  ];
  it.each(DENSITIES)('at density %s', async (density) => {
    for (const grow of GROWS) {
      const session = P.open('stroke-grow', { density, base: BASE });
      const { hook } = session;
      const stroke = doing({ k: 'paint', tool: 'brush', value: 211, index: 3 });
      const expectStroke = (when: string) => {
        const layer = hook.result.current.store.layers.raster!;
        expect(holdsStroke(P.shownRaster(layer), 211), `${JSON.stringify(grow)} ${when}: shown`).toBe(true);
        expect(holdsStroke(layer.bitmap, 211), `${JSON.stringify(grow)} ${when}: kept`).toBe(true);
      };
      await P.exec(session, stroke);
      await P.exec(session, doing({ k: 'resize', ...grow }));
      await P.exec(session, UNDO);
      expectStroke('after undo');
      await P.exec(session, doing({ k: 'resize', ...grow }));
      expectStroke('after the second grow');
      await P.exec(session, UNDO);
      await P.exec(session, REDO);
      expectStroke('after undo and redo');
      P.release(hook);
    }
  });
});

describe('a layer placed from an image', () => {
  it('keeps its pixels through undo, redo, a jump and a move', async () => {
    const session = P.open('image-layer', { density: 1, base: BASE });
    const { hook } = session;
    const imagePixel = (layer: ReturnType<typeof P.topLayer>) =>
      Array.from(P.bytesOf(P.shownRaster(layer)).subarray(0, 4));
    await P.exec(session, doing({ k: 'newImage', x: 4, y: 4, w: 8, h: 6 }));
    await P.exec(session, doing({ k: 'move', x: 20, y: 22 }));
    expect(imagePixel(P.topLayer(hook))).toEqual([200, 60, 70, 255]);
    for (const step of [UNDO, REDO, { a: 'jump', n: 1 } as P.Action, { a: 'jump', n: 2 } as P.Action]) {
      await P.exec(session, step);
      const layer = P.topLayer(hook);
      expect(layer.bitmap, JSON.stringify(step)).not.toBeNull();
      expect(imagePixel(layer), JSON.stringify(step)).toEqual([200, 60, 70, 255]);
    }
    expect(P.topLayer(hook).pos).toMatchObject({ x: 20, y: 22, width: 8, height: 6 });
  });

  it('agrees with a straight session after a stroke, undo and redo', async () => {
    const actions = [
      doing({ k: 'newImage', x: 4, y: 4, w: 8, h: 6 }),
      doing({ k: 'paint', tool: 'brush', value: 180, index: 9 }),
      UNDO,
      REDO,
      doing({ k: 'grow', left: 2, top: 1, right: 3, bottom: 2 }),
    ];
    expect(await P.disagreement({ density: 1, base: BASE }, actions, true)).toBeNull();
  });
});

describe('a tool-made layer at a display density', () => {
  it.each(DENSITIES)('keeps its raster through a crop and undo and redo, at density %s', async (density) => {
    const draw = doing({ k: 'newDraw', x: 10, y: 12, w: 8, h: 4 });
    const stroke = doing({ k: 'paint', tool: 'brush', value: 150, index: 5 });
    for (const angle of density === 2 ? [17, 90] : [17]) {
      const crop = doing({ k: 'crop', angle, inset: 0 });
      for (const [name, actions] of [
        ['undo and redo before the stroke', [draw, UNDO, REDO, stroke, crop]],
        ['undo and redo after the crop', [draw, stroke, crop, UNDO, REDO]],
      ] as const)
        expect(await P.disagreement({ density, base: BASE }, [...actions]), `angle ${angle}, ${name}`).toBeNull();
    }
  });

  it('is made at the density of the display and keeps that size through navigation', async () => {
    for (const density of DENSITIES) {
      const session = P.open('density', { density, base: BASE });
      await P.exec(session, doing({ k: 'newDraw', x: 10, y: 12, w: 8, h: 4 }));
      const size = () => {
        const raster = P.shownRaster(P.topLayer(session.hook));
        return `${raster.width}x${raster.height}`;
      };
      const made = size();
      expect(made).toBe(`${Math.round(8 * density)}x${Math.round(4 * density)}`);
      await P.exec(session, doing({ k: 'paint', tool: 'brush', value: 140, index: 9 }));
      for (const step of [UNDO, REDO, { a: 'jump', n: 1 } as P.Action, { a: 'jump', n: 2 } as P.Action]) {
        await P.exec(session, step);
        expect(size(), `${density} ${JSON.stringify(step)}`).toBe(made);
      }
      P.release(session.hook);
    }
  });
});

describe('a live layer that has a cache shows each document crop once', () => {
  it('transforms the cache by every crop, keeping the bounds that say where it sits', async () => {
    const session = P.open('live-cache', { density: 1, base: BASE });
    await P.exec(session, doing({ k: 'grow', left: 3, top: 2, right: 4, bottom: 5 }));
    const grown = P.topLayer(session.hook);
    expect(grown.tmpCanvas).not.toBeNull();
    expect(grown.presentationBounds).not.toBeNull();
    let previous = grown;
    for (const spec of [
      { k: 'crop', angle: 17, inset: 2 },
      { k: 'crop', angle: 90, inset: 1 },
    ] as P.Spec[]) {
      await P.exec(session, doing(spec));
      const layer = P.topLayer(session.hook);
      expect(layer.operations).toHaveLength(previous.operations.length + 1);
      expect(layer.presentationBounds, 'the cache still carries the place it was drawn at').not.toBeNull();
      expect(layer.tmpCanvas, 'a new cache, drawn with this crop').not.toBe(previous.tmpCanvas);
      expect(Math.abs(layer.tmpCanvas!.width - layer.presentationBounds!.width)).toBeLessThan(1.5);
      expect(Math.abs(layer.tmpCanvas!.height - layer.presentationBounds!.height)).toBeLessThan(1.5);
      previous = layer;
    }
  });
});

describe('a document crop right after an edit, before the raster is promoted', () => {
  afterEach(() => P.setSettling(true));
  it.each(['newBlank', 'newDraw'] as const)(
    'leaves the raw raster of a new %s layer to the renderer, with its flip',
    async (made) => {
      P.setSettling(false);
      const session = P.open('unpromoted', { density: 1, base: BASE });
      await P.exec(session, doing({ k: made, x: 12, y: 10, w: 7, h: 6 }));
      await P.exec(session, doing({ k: 'flip' }));
      const before = P.topLayer(session.hook);
      expect(before.operations.some(({ enabled }) => enabled)).toBe(true);
      await P.exec(session, doing({ k: 'crop', angle: 17, inset: 0 }));
      const after = P.topLayer(session.hook);
      expect(after.operations).toHaveLength(before.operations.length + 1);
      expect(after.presentationBounds).toBeNull();
      expect(after.tmpCanvas).toBe(before.tmpCanvas);
    }
  );
});

describe('a layer removed and brought back by undo', () => {
  it.each(['newDraw', 'newBlank', 'newImage'] as const)('keeps the strokes of a %s layer', async (made) => {
    for (const density of made === 'newDraw' ? [2] : [1])
      for (const after of ['none', 'move', 'grow'] as const) {
        const later: P.Action[] =
          after === 'move'
            ? [doing({ k: 'move', x: 20, y: 20 })]
            : after === 'grow'
              ? [doing({ k: 'grow', left: 3, top: 2, right: 4, bottom: 1 })]
              : [];
        const actions = [
          doing({ k: made, x: 12, y: 10, w: 7, h: 6 }),
          doing({ k: 'paint', tool: 'brush', value: 190, index: 6 }),
          doing({ k: 'remove' }),
          UNDO,
          ...later,
          UNDO,
          REDO,
        ];
        expect(await P.disagreement({ density, base: BASE }, actions, true), `${density} ${after}`).toBeNull();
      }
  });
});

describe('durable replay: a move made after Delete Cropped, before the first raster edit', () => {
  const FRAME_BASE = { x: 4, y: 4, w: 12, h: 9 };
  const PLACES = [
    { x: 12.5, y: 9.25 },
    { x: -5, y: -3 },
    { x: 30, y: 30 },
  ];
  const EDITS: Record<string, P.Spec[]> = {
    'a smudge to the left': [{ k: 'smudge', side: 'left' }],
    'a smudge upward': [{ k: 'smudge', side: 'top' }],
    'moving selected pixels': [
      { k: 'select', id: 'selection-1', fx1: 0.2, fy1: 0.2, fx2: 0.7, fy2: 0.7, feather: 0 },
      { k: 'selmove', dx: -3, dy: 2 },
    ],
    'moving feathered selected pixels': [
      { k: 'select', id: 'selection-1', fx1: 0.2, fy1: 0.2, fx2: 0.7, fy2: 0.7, feather: 2 },
      { k: 'selmove', dx: 3, dy: -2 },
    ],
    'a stroke': [{ k: 'paint', tool: 'brush', value: 170, index: 7 }],
  };
  it.each(Object.keys(EDITS))('puts the layer where it was moved, then %s', async (name) => {
    for (const inset of [6])
      for (const place of PLACES)
        for (const around of [[], [UNDO, REDO]]) {
          const session = P.open('trim-move-edit', { density: 1, base: FRAME_BASE });
          for (const action of [
            doing({ k: 'deleteCropped', inset }),
            doing({ k: 'move', ...place }),
            ...EDITS[name]!.map(doing),
            ...around,
          ])
            await P.exec(session, action);
          const diff = await P.durableDifference(session.hook, 'trim-move-edit-durable');
          expect(
            diff,
            `inset ${inset}, place ${JSON.stringify(place)}, ${around.length ? 'undo and redo' : 'straight'}`
          ).toEqual([]);
          P.release(session.hook);
        }
  });
});

describe('durable replay: a layer that grew, then was trimmed', () => {
  const FRAME_BASE = { x: 4, y: 4, w: 12, h: 9 };
  const GROWTHS: Record<string, P.Spec> = {
    'a smudge to the left': { k: 'smudge', side: 'left' },
    'a smudge upward': { k: 'smudge', side: 'top' },
    'a resize': { k: 'grow', left: 3, top: 2, right: 4, bottom: 5 },
  };
  it.each(Object.keys(GROWTHS))('after %s, Delete Cropped, then a stroke and a move', async (name) => {
    const session = P.open('grown-trim', { density: 1, base: FRAME_BASE });
    for (const spec of [
      GROWTHS[name]!,
      { k: 'deleteCropped', inset: 6 },
      { k: 'paint', tool: 'brush', value: 140, index: 12 },
      { k: 'move', x: 24.5, y: 11 },
    ] as P.Spec[]) {
      await P.exec(session, doing(spec));
      expect(await P.durableDifference(session.hook, 'grown-trim-durable'), JSON.stringify(spec)).toEqual([]);
    }
  });
});

describe('durable replay: a layer moved between raster edits', () => {
  it('has the place and pixels of the live layer after every step', async () => {
    const steps: P.Spec[] = [
      { k: 'paint', tool: 'brush', value: 120, index: 4 },
      { k: 'move', x: 22.5, y: 18.25 },
      { k: 'smudge', side: 'left' },
      { k: 'move', x: 3, y: 31 },
      { k: 'grow', left: 2, top: 3, right: 1, bottom: 4 },
      { k: 'paint', tool: 'eraser', value: 90, index: 11 },
      { k: 'move', x: 14.25, y: 6 },
      { k: 'flip' },
    ];
    const session = P.open('moves-between', { density: 1, base: { x: 15, y: 15, w: 8, h: 6 } });
    for (const [i, spec] of steps.entries()) {
      await P.exec(session, doing(spec));
      expect(await P.durableDifference(session.hook, `moves-between-${i}`), `after ${JSON.stringify(spec)}`).toEqual(
        []
      );
    }
    // Back through every earlier state: the durable replay of what is still in force must equal the live layer.
    for (let to = steps.length - 1; to >= 0; to--) {
      await P.exec(session, { a: 'jump', n: to });
      expect(await P.durableDifference(session.hook, `moves-between-back-${to}`), `at entry ${to}`).toEqual([]);
    }
  });

  it('follows a move switched off before a raster edit that does not depend on where it was', async () => {
    const session = P.open('moves-off', { density: 1, base: { x: 15, y: 15, w: 8, h: 6 } });
    for (const spec of [
      { k: 'move', x: 30, y: 25.5 },
      { k: 'paint', tool: 'brush', value: 130, index: 7 },
      { k: 'move', x: 12, y: 40 },
      { k: 'paint', tool: 'brush', value: 131, index: 9 },
    ] as P.Spec[])
      await P.exec(session, doing(spec));
    const history = session.hook.result.current.store.history;
    await P.toggle(session.hook, history[1]!.id);
    expect(await P.durableDifference(session.hook, 'moves-off-first')).toEqual([]);
    await P.toggle(session.hook, history[3]!.id);
    expect(await P.durableDifference(session.hook, 'moves-off-second')).toEqual([]);
    expect(session.hook.result.current.store.layers.raster!.pos).toMatchObject({ x: 15, y: 15 });
  });
});

describe('durable composite: a layer with only affine operations is painted where the live layer is', () => {
  // A rotated rectangle's corners can miss every pixel centre, so its painted box may fall a pixel or two short.
  const near = (a: number, b: number) => Math.abs(a - b) <= 2;
  const CASES: Record<string, P.Spec[]> = {
    'a move, a flip and a move': [{ k: 'move', x: 20, y: 22 }, { k: 'flip' }, { k: 'move', x: 5.5, y: 30 }],
    'a flip and a move': [{ k: 'flip' }, { k: 'move', x: 30.25, y: 10 }],
    'a move, a rotated crop': [
      { k: 'move', x: 14, y: 12.5 },
      { k: 'crop', angle: 90, inset: 3 },
    ],
    'a rotated crop, a move': [
      { k: 'crop', angle: 17, inset: 2 },
      { k: 'move', x: 9, y: 20.5 },
    ],
    'a move, a rotated crop, a move': [
      { k: 'move', x: 18, y: 14 },
      { k: 'crop', angle: 180, inset: 4 },
      { k: 'move', x: 3.5, y: 26 },
    ],
    'a rotated crop, a move, a right-angle crop': [
      { k: 'crop', angle: 17, inset: 2 },
      { k: 'move', x: 9, y: 20.5 },
      { k: 'crop', angle: 90, inset: 1 },
    ],
    'a move, a crop, a move, a crop, a move': [
      { k: 'move', x: 11.5, y: 9 },
      { k: 'crop', angle: 90, inset: 0 },
      { k: 'move', x: 25, y: 5.25 },
      { k: 'crop', angle: 180, inset: 1 },
      { k: 'move', x: 2.5, y: 14 },
    ],
    'a move, a crop, a move, a flip': [
      { k: 'move', x: 11.5, y: 9 },
      { k: 'crop', angle: 17, inset: 0 },
      { k: 'move', x: 25, y: 5.25 },
      { k: 'flip' },
    ],
  };
  // From a raster edit on a layer has a place of its own beside its operations; Delete Cropped and Image Size then give
  // the layer a new source whose place is the one it had, and what comes after is drawn straight from that source.
  const EDITED: Record<string, P.Spec[]> = {
    'a stroke, Delete Cropped, a move and a flip': [
      { k: 'paint', tool: 'brush', value: 120, index: 6 },
      { k: 'deleteCropped', inset: 2 },
      { k: 'move', x: 21.5, y: 17 },
      { k: 'flip' },
    ],
    'a stroke, Delete Cropped and a rotated crop': [
      { k: 'paint', tool: 'brush', value: 120, index: 6 },
      { k: 'deleteCropped', inset: 2 },
      { k: 'crop', angle: 90, inset: 2 },
    ],
    'a smudge, a move, Delete Cropped, a move and a rotated crop': [
      { k: 'smudge', side: 'left' },
      { k: 'move', x: 14, y: 12.5 },
      { k: 'deleteCropped', inset: 2 },
      { k: 'move', x: 9, y: 7.25 },
      { k: 'crop', angle: 90, inset: 3 },
    ],
    'a stroke, Image Size, a move and a flip': [
      { k: 'paint', tool: 'brush', value: 120, index: 6 },
      { k: 'imageSize', w: 40, h: 44 },
      { k: 'move', x: 5.5, y: 12 },
      { k: 'flip' },
    ],
  };
  it.each(Object.keys(EDITED))('after %s', async (name) => {
    const session = P.open('composite-edited', { density: 1, base: { x: 4, y: 4, w: 12, h: 9 } });
    for (const spec of EDITED[name]!) await P.exec(session, doing(spec));
    const { painted, live } = await P.compositeBoxes(session.hook, 'composite-edited-durable');
    const [want] = live;
    expect(painted, 'something is painted').not.toBeNull();
    for (const edge of ['x', 'y', 'width', 'height'] as const)
      expect(near(painted![edge], want![edge]), `${edge}: painted ${painted![edge]}, live layer ${want![edge]}`).toBe(
        true
      );
  });

  it.each(Object.keys(CASES))('after %s', async (name) => {
    const session = P.open('composite', { density: 1, base: BASE });
    for (const spec of CASES[name]!) await P.exec(session, doing(spec));
    const { painted, live } = await P.compositeBoxes(session.hook, 'composite-durable');
    const [want] = live;
    expect(painted, 'something is painted').not.toBeNull();
    for (const edge of ['x', 'y', 'width', 'height'] as const)
      expect(near(painted![edge], want![edge]), `${edge}: painted ${painted![edge]}, live layer ${want![edge]}`).toBe(
        true
      );
  });

  // A crop is recorded against the place the layer had then; switching an earlier move off puts the layer somewhere else,
  // and the crop has to be read against that place. A layer that has a place of its own (after Delete Cropped or Image
  // Size) is where this matters.
  const SWITCHED_OFF: Record<string, { specs: P.Spec[]; off: number }> = {
    'Delete Cropped, a move, a rotated crop, the move off': {
      specs: [
        { k: 'paint', tool: 'brush', value: 120, index: 6 },
        { k: 'deleteCropped', inset: 2 },
        { k: 'move', x: 21.5, y: 17 },
        { k: 'crop', angle: 90, inset: 3 },
      ],
      off: 2,
    },
    'Delete Cropped, a move, a crop, a move, the first move off': {
      specs: [
        { k: 'paint', tool: 'brush', value: 120, index: 6 },
        { k: 'deleteCropped', inset: 2 },
        { k: 'move', x: 11.5, y: 9 },
        { k: 'crop', angle: 90, inset: 0 },
        { k: 'move', x: 6, y: 4.25 },
      ],
      off: 2,
    },
    'Image Size, a move, a flip, a move, the second move off': {
      specs: [
        { k: 'paint', tool: 'brush', value: 120, index: 6 },
        { k: 'imageSize', w: 40, h: 44 },
        { k: 'move', x: 5.5, y: 12 },
        { k: 'flip' },
        { k: 'move', x: 30, y: 3.5 },
      ],
      off: 4,
    },
  };
  it.each(Object.keys(SWITCHED_OFF))('after %s', async (name) => {
    const { specs, off } = SWITCHED_OFF[name]!;
    const session = P.open('composite-off', { density: 1, base: { x: 4, y: 4, w: 12, h: 9 } });
    for (const spec of specs) await P.exec(session, doing(spec));
    await P.toggle(session.hook, session.hook.result.current.store.history[off + 1]!.id);
    const { painted, live } = await P.compositeBoxes(session.hook, 'composite-off-durable');
    const [want] = live;
    expect(painted, 'something is painted').not.toBeNull();
    for (const edge of ['x', 'y', 'width', 'height'] as const)
      expect(near(painted![edge], want![edge]), `${edge}: painted ${painted![edge]}, live layer ${want![edge]}`).toBe(
        true
      );
  });
});
