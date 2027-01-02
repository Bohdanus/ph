import { describe, expect, it, vi } from 'vitest';
import {
  blurWithRadiusField,
  fieldBlur,
  fieldBlurRadiusField,
  irisBlur,
  irisBlurRadiusField,
  tiltShift,
  tiltShiftRadiusField,
} from '../blur-gallery.ts';

describe('owned radius fields', () => {
  const image = {
    width: 3,
    height: 2,
    data: new Uint8ClampedArray([255, 0, 0, 255, 42, 17, 91, 0, 0, 0, 255, 128, 9, 8, 7, 0, 40, 50, 60, 200, 1, 2, 3, 255]),
  };
  const options = { protectSharp: true, colorSpace: 'srgb' as const };

  it('keeps the existing gather result for all three generated fields, including non-finite intermediate radii', () => {
    const field = { power: 1e308, pins: [{ x: 1e308, y: 1e308, radius: 3 }] };
    const iris = { cx: 1, cy: 1, rx: 2, ry: 1, radius: 3, angleDeg: 31 };
    const tilt = { cx: 1, cy: 1, focusHalfWidth: 0.1, radius: 3, angleDeg: 45 };
    expect(fieldBlur(image, field, options)).toEqual(blurWithRadiusField(image, fieldBlurRadiusField(3, 2, field), options));
    expect(irisBlur(image, iris, options)).toEqual(blurWithRadiusField(image, irisBlurRadiusField(3, 2, iris), options));
    expect(tiltShift(image, tilt, options)).toEqual(blurWithRadiusField(image, tiltShiftRadiusField(3, 2, tilt), options));
  });

  it('copies a public caller field before reading options, without modifying that field itself', () => {
    const field = new Float32Array([0, 1, 2, 3, NaN, -0]);
    const original = field.slice();
    const expected = blurWithRadiusField(image, original, { protectSharp: true });
    const result = blurWithRadiusField(image, field, {
      get protectSharp() {
        field.fill(0);
        return true;
      },
    });
    expect(result).toEqual(expected);
    field.set(original);
    blurWithRadiusField(image, field);
    expect(field).toEqual(original);
  });

  it('allocates one radius plane for each private wrapper and one copy for a public field', () => {
    const Base = globalThis.Float32Array;
    let allocations = 0;
    vi.stubGlobal('Float32Array', class extends Base {
      constructor(length: number) {
        super(length);
        allocations++;
      }
    });
    try {
      for (const run of [
        () => fieldBlur(image, { pins: [] }),
        () => irisBlur(image, { cx: 1, cy: 1, rx: 1, ry: 1, radius: 1 }),
        () => tiltShift(image, { cx: 1, cy: 1, focusHalfWidth: 1, radius: 1 }),
        () => blurWithRadiusField(image, new Base(6)),
      ]) {
        allocations = 0;
        run();
        expect(allocations).toBe(1);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
