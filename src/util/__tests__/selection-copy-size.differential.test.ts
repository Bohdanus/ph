/**
 * Review addition for `selectionCopySize` (PEWORK-1443).
 *
 * Goes in src/util/__tests__/ beside selection.test.ts. No registration is needed: it is under src/.
 *
 * Layer via Copy asks the ledger for the size of the copy BEFORE it discards a draft and makes the copy, so the answer is
 * only worth anything if it is the size the copy will have, for every selection the copy can be made from. selection.test.ts
 * checks thirteen hand-picked selections. This checks a few hundred seeded ones against `copySelectionToCanvas` itself:
 * rectangles, every lasso tool, a magic wand with several contours, a raster mask, feathered or not, anti-aliased or not,
 * with fractional corners, outside the image, shifted as a cropped document shifts them, and sampled from a canvas of
 * another scale. The size must be the copy's size or null exactly when nothing is copied, and asking must never throw
 * where the copy does not.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PathPixelCanvas, stubPathPixelCanvas } from '@/__tests__/fixtures/pathPixelCanvas.ts';
import type { Selection } from '../../contexts/general-types.ts';
import {
  copySelectionToCanvas,
  createCommittedPolygonSelection,
  createCommittedPolygonSelectionFromContours,
  createCommittedRectangleSelection,
  selectionCopySize,
} from '../selection.ts';
import { encodeRasterSelectionMask } from '../selection-mask.ts';

const seeded = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const TOOLS = ['polygonal-lasso', 'freehand-lasso', 'feather-magnetic-lasso', 'magic-wand', 'quick-selection'] as const;

describe('selectionCopySize against the copy itself', () => {
  beforeEach(() => {
    stubPathPixelCanvas();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['rect', 'polygon', 'compound', 'raster'] as const)(
    'is the size of the copy of a random %s selection',
    (kind) => {
      const next = seeded({ rect: 11, polygon: 22, compound: 33, raster: 44 }[kind]);
      const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)] as T;
      const between = (low: number, high: number) => low + next() * (high - low);
      const coordinate = () => (next() < 0.5 ? Math.round(between(-4, 22)) : between(-4, 22));
      let measured = 0;
      let copiedNothing = 0;
      for (let round = 0; round < 250; round += 1) {
        const imageSize = { width: Math.round(between(4, 24)), height: Math.round(between(4, 24)) };
        const metadata =
          next() < 0.5
            ? undefined
            : ({
                featherRadius: pick([0, 0, 0.5, 1, 2, 3, 8, Number.NaN, Infinity, -2]),
                antiAlias: pick([true, false, undefined]),
              } as Selection['metadata']);
        let selection: Selection | null = null;
        if (kind === 'rect') {
          selection = createCommittedRectangleSelection({
            id: 's',
            rect: { x1: coordinate(), y1: coordinate(), x2: coordinate(), y2: coordinate() },
            imageSize,
            metadata,
          });
          if (selection && next() < 0.3) {
            const { pos } = selection;
            selection = {
              ...selection,
              pos: {
                x: pos.x + between(-1, 1),
                y: pos.y + between(-1, 1),
                width: Math.max(0, pos.width + between(-1, 1)),
                height: Math.max(0, pos.height + between(-1, 1)),
              },
            };
          }
        } else if (kind === 'polygon') {
          selection = createCommittedPolygonSelection({
            id: 's',
            sourceTool: pick(TOOLS),
            metadata,
            points: Array.from({ length: Math.round(between(2, 7)) }, () => ({ x: coordinate(), y: coordinate() })),
          });
        } else if (kind === 'compound') {
          selection = createCommittedPolygonSelectionFromContours({
            id: 's',
            sourceTool: pick(TOOLS),
            metadata,
            points: Array.from({ length: Math.round(between(1, 3)) }, () =>
              Array.from({ length: Math.round(between(2, 6)) }, () => ({ x: coordinate(), y: coordinate() }))
            ),
          });
        } else {
          const width = Math.round(between(1, 8));
          const height = Math.round(between(1, 8));
          const mask = encodeRasterSelectionMask(new Uint8Array(width * height).fill(1), width, height, {
            x: 0,
            y: 0,
            width,
            height,
          });
          if (mask) {
            selection = {
              id: 's',
              isActive: true,
              lifecycle: 'committed',
              geometry: 'polygon',
              sourceTool: 'magic-wand',
              points: [],
              rasterMask: mask,
              pos: { x: coordinate(), y: coordinate(), width, height },
              metadata,
            } as Selection;
          }
        }
        if (!selection) continue;
        // A cropped document hands the copy a selection shifted by the frame's origin.
        if (next() < 0.5) {
          selection = {
            ...selection,
            pos: {
              ...selection.pos,
              x: selection.pos.x - Math.round(between(0, 5)),
              y: selection.pos.y - Math.round(between(0, 5)),
            },
          };
        }
        const scale = pick([1, 1, 2, 1.5, 0.5]);
        const copy = copySelectionToCanvas(
          new PathPixelCanvas(24, 24) as unknown as OffscreenCanvas,
          selection,
          imageSize,
          {
            x: scale,
            y: scale,
          }
        );
        const expected = copy ? { width: copy.bitmap.width, height: copy.bitmap.height } : null;
        expect(
          selectionCopySize(selection, imageSize),
          `${kind}, round ${round}, ${JSON.stringify(selection.pos)}`
        ).toEqual(expected);
        measured += 1;
        if (!expected) copiedNothing += 1;
      }
      // Both answers were exercised, so a size that is always null or always present would not pass.
      expect(measured).toBeGreaterThan(100);
      expect(copiedNothing).toBeGreaterThan(0);
      expect(copiedNothing).toBeLessThan(measured);
    }
  );

  it('measures nothing for a contour of two points, however far apart they are', () => {
    const lasso: Selection = {
      id: 's',
      isActive: true,
      lifecycle: 'committed',
      geometry: 'polygon',
      sourceTool: 'freehand-lasso',
      points: [
        [
          { x: 0, y: 0 },
          { x: 5, y: 4 },
        ],
      ],
      pos: { x: 0, y: 0, width: 5, height: 4 },
    };
    const imageSize = { width: 16, height: 16 };
    const copy = copySelectionToCanvas(new PathPixelCanvas(16, 16) as unknown as OffscreenCanvas, lasso, imageSize);
    expect(selectionCopySize(lasso, imageSize)).toEqual(
      copy && { width: copy.bitmap.width, height: copy.bitmap.height }
    );
    expect(
      selectionCopySize(
        {
          ...lasso,
          points: [
            lasso.points[0]!,
            [
              { x: 8, y: 8 },
              { x: 11, y: 8 },
              { x: 11, y: 11 },
            ],
          ],
        },
        imageSize
      )
    ).toEqual({ width: 3, height: 3 });
  });
});
