import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pullPushFill, recoverHighlightsCamera } from '../highlight-recovery.ts';

// Golden digests were generated from public main 42b85a48, before buffer reuse.
function samples() {
  let state = 123456789;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  return () => {
    const t = random();
    return t < 0.025 ? NaN : t < 0.05 ? Infinity : t < 0.075 ? -Infinity : t < 0.1 ? -0 : random() * 3 - 1;
  };
}
function add(hash: ReturnType<typeof createHash>, array: Float32Array) {
  hash.update(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
}
function bytes(array: Float32Array) {
  return new Uint8Array(array.buffer, array.byteOffset, array.byteLength).slice();
}

afterEach(() => vi.unstubAllGlobals());

describe('highlight recovery private buffer reuse', () => {
  it('matches predecessor bytes and preserves inputs across seeded and malformed fills', () => {
    const sample = samples();
    const hash = createHash('sha256');
    const check = (width: number, height: number, channels: number) => {
      const values = Float32Array.from({ length: width * height * channels }, sample);
      const confidence = Float32Array.from({ length: width * height }, sample);
      const valuesBefore = bytes(values);
      const confidenceBefore = bytes(confidence);
      const result = pullPushFill(values, confidence, width, height, channels);
      expect(result.buffer).not.toBe(values.buffer);
      expect(result.buffer).not.toBe(confidence.buffer);
      expect(bytes(values)).toEqual(valuesBefore);
      expect(bytes(confidence)).toEqual(confidenceBefore);
      add(hash, result);
    };
    for (let n = 0; n < 200; n++) check(1 + (n % 9), 1 + ((n * 7) % 8), 1 + (n % 5));
    for (const [w, h, c] of [
      [0, 2, 1],
      [2, 0, 1],
      [1.5, 2, 1],
      [2, 1.5, 2],
      [1, 1, 0],
    ])
      check(w, h, c);
    expect(hash.digest('hex')).toBe('35a13a61cc58aa7202654fae029a6de89bb0ab7f2fbed8deda421a8fc0be8f44');
    expect(Array.from(pullPushFill(new Float32Array([5, 7]), new Float32Array([0]), 1, 1, 2))).toEqual([0, 0]);
  });

  it('matches predecessor bytes for clipped and corrupt camera samples without touching sensor data', () => {
    const sample = samples();
    const hash = createHash('sha256');
    for (let n = 0; n < 200; n++) {
      const width = 1 + (n % 9);
      const height = 1 + ((n * 7) % 8);
      const data = Float32Array.from({ length: width * height * 3 }, sample);
      const before = bytes(data);
      const result = recoverHighlightsCamera(
        { width, height, data },
        { gains: [0.5 + (n % 3), 1, 1.7], strength: [0, 0.5, 1][n % 3] }
      );
      expect(result.camera.data.buffer).not.toBe(data.buffer);
      expect(bytes(data)).toEqual(before);
      add(hash, result.camera.data);
      add(hash, result.clipCount);
    }
    expect(hash.digest('hex')).toBe('936d921c9e79f81297add0aef9aba6e7008b2c2fa96fd800be0a6a6b9550ab60');
  });

  it('allocates one fine fill buffer and only the camera and clip-weight RGB buffers', () => {
    const values = new Float32Array(7 * 5 * 2).fill(0.5);
    const confidence = new Float32Array(7 * 5).fill(0.5);
    const sensor = new Float32Array(7 * 5 * 3).fill(0.95);
    const Native = Float32Array;
    const lengths: number[] = [];
    const tracked = new Proxy(Native, {
      construct(target, args, newTarget) {
        if (typeof args[0] === 'number') lengths.push(args[0]);
        return Reflect.construct(target, args, newTarget);
      },
    });
    vi.stubGlobal('Float32Array', tracked);
    pullPushFill(values, confidence, 7, 5, 2);
    expect(lengths.filter((length) => length === 70)).toHaveLength(1);
    lengths.length = 0;
    recoverHighlightsCamera({ width: 7, height: 5, data: sensor }, { gains: [2, 1, 1.7] });
    expect(lengths.filter((length) => length === 105)).toHaveLength(2);
  });
});
