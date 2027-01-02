import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fastLocalLaplacian, type LocalLaplacianOptions } from '../local-laplacian.ts';

// Expected bytes come from the original implementation at public main 42b85a48.
function bytes(array: Float32Array): Uint8Array {
  return new Uint8Array(array.buffer, array.byteOffset, array.byteLength).slice();
}

afterEach(() => vi.unstubAllGlobals());

describe('streamed Local Laplacian anchors', () => {
  it('matches predecessor bytes on seeded geometry, strength, range and non-finite inputs', () => {
    let state = 982174;
    const random = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    const hash = createHash('sha256');
    for (let n = 0; n < 200; n++) {
      const width = 1 + (n % 9);
      const height = 1 + ((n * 7) % 8);
      const input = Float32Array.from({ length: width * height }, () => {
        const x = random();
        return x < 0.02 ? NaN : x < 0.04 ? Infinity : x < 0.06 ? -Infinity : x < 0.08 ? -0 : random() * 2 - 0.5;
      });
      const original = bytes(input);
      const options: LocalLaplacianOptions = {
        levels: 2 + (n % 6),
        anchors: 2 + (n % 9),
        textureStrength: [-1, 0, 0.4, 1][n % 4],
        clarityStrength: [1, -0.5, 0][n % 3],
        remap: n % 2 ? 'gaussian' : 'compact',
        ...(n % 3 === 0 ? { anchorRange: [-0.5, 1.5] } : {}),
      };
      const output = fastLocalLaplacian(input, width, height, options);
      expect(output.buffer).not.toBe(input.buffer);
      expect(bytes(input)).toEqual(original);
      hash.update(bytes(output));
    }
    expect(hash.digest('hex')).toBe('2b3ea538df02d14972db5e74a970d55918b051d0483ac00b20641278a6fcbfc8');
  });

  it.each([
    [2, '808b8dbbe281803f3de1873e0c413b3fc493ff3e1baeff3e'],
    [7, '809d8d3b2513803f5bc86c3e38bd403f874d003fa057003f'],
  ])('preserves both range endpoints with %i anchors', (anchors, expected) => {
    const input = new Float32Array([0, 1, 0.25, 0.75, 0.5, 0.5]);
    const out = fastLocalLaplacian(input, 3, 2, {
      anchors,
      anchorRange: [0, 1],
      textureStrength: 1,
      clarityStrength: -0.5,
    });
    expect(Buffer.from(bytes(out)).toString('hex')).toBe(expected);
  });

  it('retains the predecessor TypeError for an unaddressable anchor range', () => {
    const input = new Float32Array([0.1, 0.9]);
    expect(() => fastLocalLaplacian(input, 2, 1, { textureStrength: 1, anchorRange: [NaN, 1] })).toThrow(TypeError);
    expect(() => fastLocalLaplacian(input, 2, 1, { textureStrength: 1, anchors: NaN })).toThrow(TypeError);
  });

  it('reduces actual numeric Float32 allocations on a bounded default-anchor fixture', () => {
    const Native = Float32Array;
    const input = Native.from({ length: 32 * 24 }, (_, i) => (i % 53) / 53);
    let allocatedBytes = 0;
    const tracked = new Proxy(Native, {
      construct(target, args, newTarget) {
        if (typeof args[0] === 'number') allocatedBytes += args[0] * Native.BYTES_PER_ELEMENT;
        return Reflect.construct(target, args, newTarget);
      },
    });
    vi.stubGlobal('Float32Array', tracked);
    fastLocalLaplacian(input, 32, 24, { textureStrength: 1, clarityStrength: 1 });
    expect(allocatedBytes).toBe(77760); // predecessor: 118080 bytes, same fixture
  });
});
