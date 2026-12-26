import { describe, expect, it } from 'vitest';

import {
  getLayerPresentationCorners,
  getTransformFromHistoryArgs,
  IDENTITY_AFFINE_TRANSFORM,
  normalizeTransformHistoryArgs,
  TRANSFORM_REFERENCE_POINTS,
  transformToolArgsToAffine,
  type AffineTransform,
  type TransformReferencePoint,
} from '../affine-transform.ts';
import { createAffineLayerOperation } from '../layer-utils.ts';
import type { Layer } from '../layer-types.ts';
import type { TransformToolArgs } from '../../tools/transform.ts';
import { transform as transformProcessor } from '../../tools/transform.ts';

/** Twice as wide as it is tall and away from the frame origin, so no two reference points can be confused. */
const POS = { x: 30, y: 50, width: 80, height: 40 };

const args = (overrides: Partial<TransformToolArgs> = {}): TransformToolArgs => ({
  toolName: 'transform',
  rotate: 0,
  mirrorH: false,
  mirrorV: false,
  skewX: 0,
  skewY: 0,
  trapezoid: 0,
  resizeX: 100,
  resizeY: 100,
  ...overrides,
});

const layerWith = (...transforms: AffineTransform[]): Layer =>
  ({ pos: POS, operations: transforms.map((transform) => createAffineLayerOperation(transform)) }) as unknown as Layer;

/** Document-space corners after each edit in turn, in source order: TL, TR, BR, BL. */
function cornersAfter(...edits: TransformToolArgs[]): number[][] {
  const applied: AffineTransform[] = [];
  for (const edit of edits) {
    const presented = applied.reduce((total, next) => compose(next, total), IDENTITY_AFFINE_TRANSFORM);
    applied.push(transformToolArgsToAffine(edit, POS, presented)!);
  }
  return getLayerPresentationCorners(layerWith(...applied)).map(({ x, y }) => [round(x), round(y)]);
}

const compose = (left: AffineTransform, right: AffineTransform): AffineTransform => ({
  a: left.a * right.a + left.c * right.b,
  b: left.b * right.a + left.d * right.b,
  c: left.a * right.c + left.c * right.d,
  d: left.b * right.c + left.d * right.d,
  e: left.a * right.e + left.c * right.f + left.e,
  f: left.b * right.e + left.d * right.f + left.f,
});

const round = (value: number) => Math.round(value * 1e9) / 1e9 + 0;

const corners = (list: string) => list.split(' ').map((pair) => pair.split(',').map(Number));

const SCALE = { resizeX: 200, resizeY: 50 };
const COMBINED = { resizeX: 150, resizeY: 50, rotate: 90, skewX: 45 };

describe('Transform reference point: document-space corners', () => {
  it.each<[string, Partial<TransformToolArgs>, TransformReferencePoint, string]>([
    ['scale', SCALE, 'top-left', '30,50 190,50 190,70 30,70'],
    ['scale', SCALE, 'top', '-10,50 150,50 150,70 -10,70'],
    ['scale', SCALE, 'center', '-10,60 150,60 150,80 -10,80'],
    ['scale', SCALE, 'right', '-50,60 110,60 110,80 -50,80'],
    ['scale', SCALE, 'bottom-right', '-50,70 110,70 110,90 -50,90'],
    ['rotate', { rotate: 90 }, 'top-left', '30,50 30,130 -10,130 -10,50'],
    ['rotate', { rotate: 90 }, 'top-right', '110,-30 110,50 70,50 70,-30'],
    ['rotate', { rotate: 90 }, 'bottom-left', '70,90 70,170 30,170 30,90'],
    ['rotate', { rotate: 90 }, 'center', '90,30 90,110 50,110 50,30'],
    ['mirror', { mirrorH: true }, 'top-left', '30,50 -50,50 -50,90 30,90'],
    ['skew x', { skewX: 45 }, 'top-left', '30,50 110,50 150,90 70,90'],
    ['skew x', { skewX: 45 }, 'bottom', '-10,50 70,50 110,90 30,90'],
    ['skew y', { skewY: 45 }, 'left', '30,50 110,130 110,170 30,90'],
    ['skew y', { skewY: 45 }, 'right', '30,-30 110,50 110,90 30,10'],
    ['combined', COMBINED, 'bottom-right', '10,-30 130,90 110,90 -10,-30'],
    ['combined', COMBINED, 'top', '10,-10 130,110 110,110 -10,-10'],
  ])('%s about %s', (_name, edit, referencePoint, expected) => {
    expect(cornersAfter(args({ ...edit, referencePoint }))).toEqual(corners(expected));
  });

  // Rotated 90 about its centre, the layer presents the box (50,30)-(90,110) in the document.
  it.each<[TransformReferencePoint, string]>([
    ['top-left', '130,30 130,190 50,190 50,30'],
    ['bottom-right', '90,-50 90,110 10,110 10,-50'],
  ])('takes %s from what an earlier rotation shows on screen', (referencePoint, expected) => {
    const double = args({ resizeX: 200, resizeY: 200, referencePoint });
    expect(cornersAfter(args({ rotate: 90 }), double)).toEqual(corners(expected));
  });

  it('keeps every one of the nine points where it was', () => {
    TRANSFORM_REFERENCE_POINTS.forEach((referencePoint, index) => {
      const local = { x: (POS.width * (index % 3)) / 2, y: (POS.height * Math.floor(index / 3)) / 2 };
      const { a, b, c, d, e, f } = transformToolArgsToAffine(
        args({ resizeX: 137, resizeY: 61, rotate: 33, skewX: 12, skewY: -7, mirrorV: true, referencePoint }),
        POS
      )!;
      expect(a * local.x + c * local.y + e).toBeCloseTo(local.x, 9);
      expect(b * local.x + d * local.y + f).toBeCloseTo(local.y, 9);
    });
  });
});

describe('Transform reference point: the centre default', () => {
  const edit = { resizeX: 137, resizeY: 61, rotate: 33, skewX: 12, skewY: -7, mirrorH: true };

  it('gives the matrix the centre pivot always gave, bit for bit, whatever the layer already presents', () => {
    const today = transformToolArgsToAffine(args(edit), POS)!;
    const center = { x: POS.width / 2, y: POS.height / 2 };
    expect(today.e).toBe(center.x - today.a * center.x - today.c * center.y);
    expect(today.f).toBe(center.y - today.b * center.x - today.d * center.y);
    const elsewhere = { a: 2, b: 0, c: 0, d: 2, e: 5, f: 9 };
    expect(transformToolArgsToAffine(args(edit), POS, elsewhere)).toStrictEqual(today);
    expect(transformToolArgsToAffine(args({ ...edit, referencePoint: 'center' }), POS)).toStrictEqual(today);
  });

  it('retains only the matrix in history, with or without a reference point', () => {
    for (const referencePoint of [undefined, 'top-left'] as const) {
      const retained = normalizeTransformHistoryArgs(args({ ...edit, referencePoint }), POS)!;
      expect(Object.keys(retained)).toEqual(['toolName', 'transform']);
      const reloaded: unknown = JSON.parse(JSON.stringify(retained));
      expect(getTransformFromHistoryArgs(reloaded, POS)).toStrictEqual(
        transformToolArgsToAffine(args({ ...edit, referencePoint }), POS)
      );
    }
  });
});

describe('Transform reference point: values that are not one of the nine', () => {
  it.each(['centre', 'TOP', '', 0, 4, null, {}])('refuses %j in the matrix, history and raster paths', (value) => {
    const bad = args({ rotate: 10, referencePoint: value as TransformReferencePoint });
    expect(() => transformToolArgsToAffine(bad, POS)).toThrow('reference point');
    expect(() => getTransformFromHistoryArgs(bad, POS)).toThrow('reference point');
    expect(() => transformProcessor({ bitmap: {} as ImageBitmap, size: POS })(bad)).toThrow('reference point');
  });
});
