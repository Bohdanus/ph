// PEWORK-1399: qualification fixtures for the Field Blur, Iris Blur and Tilt-Shift radius fields of the CPU reference
// (`src/util/blur-gallery.ts`, not wired into the app). They record what the reference does, including where that
// differs from what is published about Photoshop; `docs/BLUR-GALLERY.md` lists the gaps. None of this is a measurement
// of Photoshop.
import { describe, expect, it } from 'vitest';

import {
  blurWithRadiusField,
  fieldBlur,
  fieldBlurRadiusField,
  irisBlurRadiusField,
  tiltShift,
  type BlurImage,
  type FieldPin,
} from '../blur-gallery.ts';

type Rgba = readonly [number, number, number, number];

const RED: Rgba = [255, 0, 0, 255];
const BLUE: Rgba = [0, 0, 255, 255];
const HIDDEN_GREEN: Rgba = [0, 255, 0, 0];

function make(width: number, height: number, colourAt: (x: number, y: number) => Rgba): BlurImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(colourAt(x, y), (y * width + x) * 4);
  }
  return { width, height, data };
}

const pixel = (image: BlurImage, x: number, y: number) =>
  Array.from(image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 4));

const bytes = (image: BlurImage) => Array.from(image.data);

/** One row of the radius field. */
const row = (width: number, pins: readonly FieldPin[]) => Array.from(fieldBlurRadiusField(width, 1, { pins }));

describe('Field Blur: pins of radius 0 and 20 at opposite ends', () => {
  const pins = [
    { x: 0, y: 0, radius: 0 },
    { x: 40, y: 0, radius: 20 },
  ];

  it('follows an inverse-square curve between them, not a straight gradient', () => {
    const field = row(41, pins);

    expect([field[0], field[20], field[40]]).toEqual([0, 10, 20]);
    // A straight gradient would give 5 and 15 at the quarter points.
    expect(field[10]).toBeCloseTo(2, 5);
    expect(field[30]).toBeCloseTo(18, 5);
    // Only the first eight pixels are below 1 px, and so copied unblurred.
    expect(field.findIndex((radius) => radius >= 1)).toBe(8);
  });

  it('tends to the mean of the two far away from both, even straight below the radius 0 pin', () => {
    const field = fieldBlurRadiusField(41, 401, { pins });

    expect(field[400 * 41]).toBeGreaterThan(9.9);
    expect(field[400 * 41]).toBeLessThan(10);
  });
});

describe('Field Blur: unusual pin positions', () => {
  it('takes the first of two pins at one position there and their mean around it, so pin order matters', () => {
    const sharp = { x: 5, y: 0, radius: 0 };
    const blurred = { x: 5, y: 0, radius: 20 };

    expect(row(11, [sharp, blurred]).slice(4, 7)).toEqual([10, 0, 10]);
    expect(row(11, [blurred, sharp]).slice(4, 7)).toEqual([10, 20, 10]);
  });

  it('keeps pins outside the image in the interpolation', () => {
    const field = row(11, [
      { x: -10, y: 0, radius: 0 },
      { x: 20, y: 0, radius: 20 },
    ]);

    expect(field[0]).toBeCloseTo(4, 5);
    expect(field[10]).toBeCloseTo(16, 5);
  });
});

describe('a single white dot', () => {
  const dot = make(21, 21, (x, y) => (x === 10 && y === 10 ? [255, 255, 255, 255] : [0, 0, 0, 255]));

  it.each([
    [0, 1],
    [0.5, 1],
    [1, 5],
    [5, 81],
  ])('at radius %s covers %s pixels', (radius, covered) => {
    const out = fieldBlur(dot, { pins: [{ x: 0, y: 0, radius }] });

    expect(out.data.filter((value, index) => index % 4 === 0 && value > 0)).toHaveLength(covered);
    if (covered === 1) expect(bytes(out)).toEqual(bytes(dot));
  });
});

describe('Iris Blur: a rotated ellipse', () => {
  const field = (rx: number, ry: number, angleDeg: number) =>
    irisBlurRadiusField(33, 33, { cx: 16, cy: 16, rx, ry, angleDeg, radius: 8, feather: 0.5 });
  const largestDifference = (left: Float32Array, right: Float32Array) =>
    left.reduce((largest, value, index) => Math.max(largest, Math.abs(value - right[index]!)), 0);

  it('is the same after a half turn, and has its semi-axes swapped after a quarter turn', () => {
    expect(largestDifference(field(12, 4, 180), field(12, 4, 0))).toBeLessThan(1e-4);
    expect(largestDifference(field(12, 4, 90), field(4, 12, 0))).toBeLessThan(1e-4);
    expect(largestDifference(field(12, 4, 45), field(12, 4, 135))).toBeGreaterThan(4);
  });
});

describe('sharp against blurred, red and blue', () => {
  const split = make(24, 8, (x) => (x < 12 ? RED : BLUE));
  const radiusWhere = (blurred: (x: number) => boolean) =>
    Float32Array.from({ length: 24 * 8 }, (_, index) => (blurred(index % 24) ? 4 : 0));
  const redBlurred = radiusWhere((x) => x < 12);
  const blueBlurred = radiusWhere((x) => x >= 12);

  it('keeps a hard edge both ways round: neither side softens into the other', () => {
    expect(bytes(blurWithRadiusField(split, redBlurred))).toEqual(bytes(split));
    expect(bytes(blurWithRadiusField(split, blueBlurred))).toEqual(bytes(split));
  });

  it('still mixes where both sides have a radius of 1 px or more', () => {
    const out = blurWithRadiusField(
      split,
      Float32Array.from({ length: 24 * 8 }, (_, index) => (index % 24 < 12 ? 2 : 6))
    );

    expect(pixel(out, 11, 4)[2]).toBeGreaterThan(0);
    expect(pixel(out, 12, 4)[0]).toBeGreaterThan(0);
  });

  it('softens only the blurred side when the guard is turned off', () => {
    const out = blurWithRadiusField(split, redBlurred, { protectSharp: false });

    expect(pixel(out, 11, 4)[2]).toBeGreaterThan(0);
    expect(pixel(out, 12, 4)).toEqual(BLUE);
  });

  it('keeps a hard edge through Tilt-Shift when the subject fills the focus band, at any radius', () => {
    const band = make(9, 31, (_, y) => (Math.abs(y - 15) <= 3 ? RED : BLUE));

    const out = tiltShift(band, { cx: 4, cy: 15, focusHalfWidth: 3, radius: 20 });

    expect(bytes(out)).toEqual(bytes(band));
  });
});

describe('colour hidden under transparency', () => {
  it('is replaced only where an opaque pixel is in reach', () => {
    const image = make(4, 1, (x) => (x === 0 ? [0, 0, 0, 255] : HIDDEN_GREEN));

    const out = fieldBlur(image, { pins: [{ x: 0, y: 0, radius: 1 }] });

    expect(pixel(out, 0, 0)).toEqual([0, 0, 0, 128]);
    expect(pixel(out, 1, 0)).toEqual([0, 0, 0, 85]);
    expect(pixel(out, 2, 0)).toEqual(HIDDEN_GREEN);
    expect(pixel(out, 3, 0)).toEqual(HIDDEN_GREEN);
  });
});
