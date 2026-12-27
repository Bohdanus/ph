import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  copySelectionToCanvas,
  createCommittedPolygonSelectionFromContours,
  createCommittedRasterSelection,
  createCommittedRectangleSelection,
  selectionCopySize,
} from '../selection.ts';
import { encodeRasterSelectionMask } from '../selection-mask.ts';
import type { Point, Selection } from '../../contexts/general-types.ts';
import { installPixelCanvasElement, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';

/**
 * A Copy that asks the ledger for nothing, because the snapshot it would make has no size, stops there: it does not take
 * the snapshot. That is only safe if a selection with no size really copies nothing, so this sweeps rectangles, polygons,
 * several contours and packed masks over and around a small document, with degenerate and clipped shapes and every
 * feather radius the copy distinguishes, and holds the two answers together: no size exactly when no snapshot.
 * `COPY_SIZE_SWEEP=40000` raises the number of selections.
 */

const DOC = { width: 40, height: 30 };
const SELECTIONS = Number(process.env.COPY_SIZE_SWEEP ?? 1500);

const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Kind = 'rectangle' | 'polygon' | 'contours' | 'collinear' | 'raster';
const KINDS: readonly Kind[] = ['rectangle', 'polygon', 'contours', 'collinear', 'raster'];

function selectionOf(seed: number, kind: Kind): Selection | null {
  const rand = mulberry32(seed * 31 + 7);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  const coordinate = (limit: number) =>
    pick([
      -50,
      -5,
      -1,
      -0.5,
      0,
      0.25,
      0.5,
      1,
      3,
      limit - 1,
      limit - 0.5,
      limit,
      limit + 0.5,
      limit + 3,
      limit + 50,
      Math.round((rand() * (limit + 20) - 10) * 4) / 4,
      rand() * limit * 1.5 - 5,
    ]);
  const feather = pick([undefined, 0, -1, 0.3, 1, 2.5, 6, 40]);
  const metadata = (
    feather === undefined ? {} : { featherRadius: feather, antiAlias: rand() < 0.5 }
  ) as Selection['metadata'];
  const point = (): Point => ({ x: coordinate(DOC.width), y: coordinate(DOC.height) });
  const sourceTool = pick([
    'magic-wand',
    'quick-selection',
    'polygonal-lasso',
    'freehand-lasso',
    'feather-magnetic-lasso',
  ] as const);
  if (kind === 'rectangle') {
    // Made inside the document and moved: a rectangle is clipped to the document when it is made.
    const inside = createCommittedRectangleSelection({
      id: 's',
      rect: { x1: 0, y1: 0, x2: 2, y2: 2 },
      imageSize: DOC,
      metadata,
    });
    return (
      inside && {
        ...inside,
        pos: {
          x: coordinate(DOC.width),
          y: coordinate(DOC.height),
          width: pick([0, 0.5, 1, 2, 7, 30, 60]),
          height: pick([0, 1, 3, 12, 50]),
        },
      }
    );
  }
  if (kind === 'polygon' || kind === 'contours') {
    const count = kind === 'contours' ? 1 + Math.floor(rand() * 3) : 1;
    const points = Array.from({ length: count }, () => Array.from({ length: pick([1, 2, 3, 3, 4, 6]) }, point));
    return createCommittedPolygonSelectionFromContours({ id: 's', points, sourceTool, metadata });
  }
  if (kind === 'collinear') {
    const start = point();
    const step = pick([
      { x: 1, y: 0 },
      { x: 0, y: 1 },
      { x: 0, y: 0 },
      { x: 2, y: 2 },
    ]);
    const points = [[0, 1, 2].map((i) => ({ x: start.x + i * step.x, y: start.y + i * step.y }))];
    return createCommittedPolygonSelectionFromContours({ id: 's', points, sourceTool, metadata });
  }
  const w = 1 + Math.floor(rand() * 12);
  const h = 1 + Math.floor(rand() * 10);
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < mask.length; i++) mask[i] = rand() < 0.5 ? 1 : 0;
  mask[0] = 1;
  const rasterMask = encodeRasterSelectionMask(mask, w, h, { x: 0, y: 0, width: w, height: h });
  if (!rasterMask) return null;
  const made = createCommittedRasterSelection({
    id: 's',
    pos: { x: 0, y: 0, width: w, height: h },
    rasterMask,
    sourceTool: 'magic-wand',
    metadata,
  });
  // Moved over and around the document, as the mask is when the selection is.
  return (
    made && {
      ...made,
      pos: {
        x: pick([-50, -12, -3, -0.5, 0, 2, 30, 39, 40, 45, 100]),
        y: pick([-40, -9, -1, 0, 4, 29, 30, 33, 100]),
        width: w,
        height: h,
      },
    }
  );
}

const reached = { empty: 0, copied: 0 };

describe('a selection with no copy size copies nothing, and one with a size copies something', () => {
  it.each(KINDS)('%s', (kind) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const source = document.createElement('canvas');
    source.width = DOC.width;
    source.height = DOC.height;
    const disagreements: string[] = [];
    const each = Math.ceil(SELECTIONS / KINDS.length);
    for (let seed = 1; seed <= each; seed++) {
      const selection = selectionOf(seed + KINDS.indexOf(kind) * 100_003, kind);
      if (!selection) continue;
      const size = selectionCopySize(selection, DOC);
      const snapshot = copySelectionToCanvas(source, selection, DOC, { x: 1, y: 1 });
      if (!size) reached.empty++;
      else reached.copied++;
      if (Boolean(size) !== Boolean(snapshot))
        disagreements.push(`seed ${seed}: size ${JSON.stringify(size)}, snapshot ${snapshot ? 'made' : 'none'}`);
      if (size && snapshot) expect(snapshot.bitmap.width * snapshot.bitmap.height).toBe(size.width * size.height);
    }
    expect(disagreements.slice(0, 3)).toEqual([]);
  });
});

describe('what the sweep reached', () => {
  it('has selections on both sides of the comparison, so that a pass says something', () => {
    expect(reached.empty).toBeGreaterThan(SELECTIONS / 20);
    expect(reached.copied).toBeGreaterThan(SELECTIONS / 20);
  });
});
