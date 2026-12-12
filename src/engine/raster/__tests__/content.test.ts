import { describe, expect, it } from 'vitest';

import { LINEAR_SRGB_WORKING } from '../../contracts/color';
import {
  CONTENT_HEADER_BYTES,
  DIGEST_BYTES,
  RasterStoreError,
  type RasterStoreErrorCode,
  bytesPerPixel,
  contentIdOf,
  decodeContentHeader,
  deserializeContent,
  encodeContentHeader,
  parseContentMeta,
  payloadLength,
  serializeContent,
  validatePayload,
} from '../content';
import { Sha256, toHex } from '../../../util/sha256';
import { COLOR, meta, randomPixels } from './helpers';

const codeOf = (fn: () => unknown): RasterStoreErrorCode | 'no-error' => {
  try {
    fn();
  } catch (error) {
    if (error instanceof RasterStoreError) return error.code;
    throw error;
  }
  return 'no-error';
};

const bytes = (n: number) => new Uint8Array(n).map((_, i) => i);

describe('canonical header and identity', () => {
  it('lays the header out byte for byte, little-endian, 21 bytes', () => {
    const header = encodeContentHeader(meta({ width: 2, height: 2 }), 16);
    // Computed independently (python struct) from the layout in the module comment.
    expect(toHex(header)).toBe('504854430100000002000200010000000110000000');
    expect(header.length).toBe(CONTENT_HEADER_BYTES);
  });

  it('pins a golden content id computed outside this code base', () => {
    expect(contentIdOf(meta({ width: 2, height: 2 }), bytes(16))).toBe(
      'sha256:91810070d1edbdfd6a11a80e7349eb2c5698a16620159feb9d3757177ff183c2'
    );
  });

  it('gives equal content one id and changes it for any difference in bytes, type, profile or size', () => {
    const base = meta({ width: 2, height: 2 });
    const payload = bytes(16);
    const id = contentIdOf(base, payload);
    expect(contentIdOf({ ...base }, payload.slice())).toBe(id);

    const flipped = payload.slice();
    flipped[15] ^= 1;
    const different = new Set([
      contentIdOf(base, flipped),
      contentIdOf({ ...base, semantic: 'mask' }, payload),
      // Same byte count as 2x2 rgba8 (16 bytes), different meaning.
      contentIdOf({ ...base, format: 'rgba16-unorm', width: 2, height: 1 }, payload),
      contentIdOf({ ...base, color: LINEAR_SRGB_WORKING }, payload),
      contentIdOf({ ...base, color: { ...COLOR, premultiplied: true } }, payload),
      contentIdOf({ ...base, color: { ...COLOR, primaries: 'ap1' } }, payload),
      contentIdOf({ ...base, color: { ...COLOR, zeroAlpha: 'preserve-rgb' } }, payload),
      // 2x2 and 4x1 hold the same 16 bytes but are different shapes.
      contentIdOf({ ...base, width: 4, height: 1 }, payload),
      id,
    ]);
    expect(different.size).toBe(9);
  });

  it('keeps rgba16-unorm and rgba16f apart even for identical bytes', () => {
    const payload = new Uint8Array(8);
    const a = contentIdOf(meta({ format: 'rgba16-unorm', width: 1, height: 1 }), payload);
    const b = contentIdOf(meta({ format: 'rgba16f', width: 1, height: 1 }), payload);
    expect(a).not.toBe(b);
  });

  it('knows the sample size of each format', () => {
    expect(['rgba8-unorm', 'rgba16-unorm', 'rgba16f', 'rgba32f'].map((f) => bytesPerPixel(f as never))).toEqual([
      4, 8, 8, 16,
    ]);
    expect(payloadLength(meta({ width: 3, height: 5, format: 'rgba32f' }))).toBe(240);
  });

  it('decodes what it encodes and refuses a header that lies about its payload', () => {
    const m = meta({ width: 3, height: 2, semantic: 'mask', format: 'rgba16f', color: LINEAR_SRGB_WORKING });
    const header = encodeContentHeader(m, payloadLength(m));
    expect(decodeContentHeader(header).meta).toEqual(m);
    const lying = header.slice();
    lying[17] += 1;
    expect(codeOf(() => decodeContentHeader(lying))).toBe('length');
    expect(codeOf(() => decodeContentHeader(header.subarray(0, 20)))).toBe('length');
  });
});

describe('parseContentMeta', () => {
  it('returns a frozen copy the caller can no longer change', () => {
    const input = { ...meta(), color: { ...COLOR } };
    const parsed = parseContentMeta(input);
    input.width = 99;
    (input.color as { transfer: string }).transfer = 'linear';
    expect(parsed.width).toBe(4);
    expect(parsed.color.transfer).toBe('srgb-encoded');
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.color)).toBe(true);
  });

  it.each([
    ['null', null],
    ['unknown semantic', { ...meta(), semantic: 'depth' }],
    ['unknown format', { ...meta(), format: 'rgb8' }],
    ['zero width', meta({ width: 0 })],
    ['over-wide tile', meta({ width: 257 })],
    ['fractional height', meta({ height: 1.5 })],
    ['NaN width', meta({ width: Number.NaN })],
    ['bad colour descriptor', { ...meta(), color: { version: 1 } }],
  ])('refuses %s', (_, value) => {
    expect(codeOf(() => parseContentMeta(value))).toBe('invalid-meta');
  });
});

describe('payload validation', () => {
  const f16 = (samples: number[]) => {
    const out = new Uint8Array(samples.length * 2);
    const view = new DataView(out.buffer);
    samples.forEach((s, i) => view.setUint16(i * 2, s, true));
    return out;
  };
  const f32 = (samples: number[]) => {
    const out = new Uint8Array(samples.length * 4);
    const view = new DataView(out.buffer);
    samples.forEach((s, i) => view.setFloat32(i * 4, s, true));
    return out;
  };
  const one = (format: 'rgba16f' | 'rgba32f') => meta({ format, width: 1, height: 1 });

  it('refuses a payload one byte long or short', () => {
    const m = meta();
    expect(codeOf(() => validatePayload(m, new Uint8Array(63)))).toBe('length');
    expect(codeOf(() => validatePayload(m, new Uint8Array(65)))).toBe('length');
    expect(codeOf(() => validatePayload(m, new Uint8Array(64)))).toBe('no-error');
  });

  it('accepts every UNORM code, including all-ones', () => {
    validatePayload(meta(), new Uint8Array(64).fill(255));
    validatePayload(meta({ format: 'rgba16-unorm' }), new Uint8Array(128).fill(255));
  });

  it('accepts HDR and negative RGB but only alpha within [0, 1], half precision', () => {
    // r = 2.0, g = -1.0, b = 65504 (largest half), a = 1.0
    validatePayload(one('rgba16f'), f16([0x4000, 0xbc00, 0x7bff, 0x3c00]));
    // alpha -0 is zero, accepted
    validatePayload(one('rgba16f'), f16([0, 0, 0, 0x8000]));
    expect(codeOf(() => validatePayload(one('rgba16f'), f16([0, 0, 0, 0x3c01])))).toBe('alpha-range');
    expect(codeOf(() => validatePayload(one('rgba16f'), f16([0, 0, 0, 0xbc00])))).toBe('alpha-range');
    expect(codeOf(() => validatePayload(one('rgba16f'), f16([0, 0, 0, 0x8001])))).toBe('alpha-range');
  });

  it('refuses NaN and infinity in any half-precision channel', () => {
    for (const bad of [0x7c00, 0xfc00, 0x7e00, 0x7fff]) {
      for (let channel = 0; channel < 4; channel++) {
        const samples = [0, 0, 0, 0];
        samples[channel] = bad;
        expect(codeOf(() => validatePayload(one('rgba16f'), f16(samples)))).toBe('non-finite');
      }
    }
  });

  it('applies the same rules to single precision', () => {
    validatePayload(one('rgba32f'), f32([-3, 4000, 1e30, 1]));
    validatePayload(one('rgba32f'), f32([0, 0, 0, -0]));
    for (const bad of [Number.NaN, Infinity, -Infinity]) {
      for (let channel = 0; channel < 4; channel++) {
        const samples = [0, 0, 0, 0];
        samples[channel] = bad;
        expect(codeOf(() => validatePayload(one('rgba32f'), f32(samples)))).toBe('non-finite');
      }
    }
    expect(codeOf(() => validatePayload(one('rgba32f'), f32([0, 0, 0, 1.0000001])))).toBe('alpha-range');
    expect(codeOf(() => validatePayload(one('rgba32f'), f32([0, 0, 0, -0.0000001])))).toBe('alpha-range');
  });

  it('finds a bad sample anywhere in a large tile', () => {
    const m = meta({ format: 'rgba32f', width: 16, height: 16 });
    const payload = randomPixels('rgba32f', 256, 5);
    validatePayload(m, payload);
    new DataView(payload.buffer).setFloat32(250 * 16 + 4, Number.NaN, true);
    expect(codeOf(() => validatePayload(m, payload))).toBe('non-finite');
  });
});

describe('serialization', () => {
  const formats = ['rgba8-unorm', 'rgba16-unorm', 'rgba16f', 'rgba32f'] as const;

  it.each(formats)('round-trips %s byte for byte and keeps its id', (format) => {
    const m = meta({ format, width: 5, height: 3, color: LINEAR_SRGB_WORKING, semantic: 'mask' });
    const payload = randomPixels(format, 15, 11);
    const bytesOut = serializeContent(m, payload);
    expect(bytesOut.length).toBe(CONTENT_HEADER_BYTES + payload.length + DIGEST_BYTES);
    const back = deserializeContent(bytesOut);
    expect(back.meta).toEqual(m);
    expect(back.payload).toEqual(payload);
    expect(back.id).toBe(contentIdOf(m, payload));
    expect(serializeContent(back.meta, back.payload)).toEqual(bytesOut);
  });

  it('ends in the digest that is the content id', () => {
    const m = meta({ width: 2, height: 2 });
    const out = serializeContent(m, bytes(16));
    expect(`sha256:${toHex(out.subarray(out.length - DIGEST_BYTES))}`).toBe(contentIdOf(m, bytes(16)));
  });

  it('refuses to serialize an invalid payload', () => {
    expect(codeOf(() => serializeContent(meta(), new Uint8Array(3)))).toBe('length');
    expect(
      codeOf(() => serializeContent(meta({ format: 'rgba32f', width: 1, height: 1 }), new Uint8Array(16).fill(255)))
    ).toBe('non-finite');
  });

  describe('refuses corrupt or mismatched input', () => {
    const m = meta({ width: 2, height: 2 });
    const good = () => serializeContent(m, bytes(16));
    const flip = (index: number) => {
      const out = good();
      out[index] ^= 0x01;
      return out;
    };

    it('a changed payload bit or digest bit is a checksum failure', () => {
      expect(codeOf(() => deserializeContent(flip(CONTENT_HEADER_BYTES + 3)))).toBe('checksum');
      expect(codeOf(() => deserializeContent(flip(good().length - 1)))).toBe('checksum');
      expect(codeOf(() => deserializeContent(flip(good().length - DIGEST_BYTES)))).toBe('checksum');
    });

    it('a changed header field the digest covers is a checksum failure', () => {
      expect(codeOf(() => deserializeContent(flip(15)))).toBe('checksum'); // premultiplied
      expect(codeOf(() => deserializeContent(flip(8)))).toBe('length'); // width 2 -> 3 contradicts the length
    });

    it('wrong length is refused', () => {
      const out = good();
      expect(codeOf(() => deserializeContent(out.subarray(0, out.length - 1)))).toBe('length');
      const longer = new Uint8Array(out.length + 1);
      longer.set(out);
      expect(codeOf(() => deserializeContent(longer))).toBe('length');
      expect(codeOf(() => deserializeContent(out.subarray(0, 10)))).toBe('length');
    });

    it('bad magic, unknown schema and unknown codes are refused', () => {
      expect(codeOf(() => deserializeContent(flip(0)))).toBe('invalid-meta');
      const schema = good();
      schema[4] = 2;
      expect(codeOf(() => deserializeContent(schema))).toBe('invalid-meta');
      for (const [offset, value] of [
        [6, 9],
        [7, 9],
        [13, 9],
        [14, 9],
        [16, 9],
        [15, 2],
      ] as const) {
        const out = good();
        out[offset] = value;
        expect(
          codeOf(() => deserializeContent(out)),
          `offset ${offset}`
        ).toBe('invalid-meta');
      }
    });

    it('a type, format, size or profile the caller did not expect is a mismatch', () => {
      const out = good();
      expect(codeOf(() => deserializeContent(out, { semantic: 'mask' }))).toBe('mismatch');
      expect(codeOf(() => deserializeContent(out, { format: 'rgba16f' }))).toBe('mismatch');
      expect(codeOf(() => deserializeContent(out, { width: 3 }))).toBe('mismatch');
      expect(codeOf(() => deserializeContent(out, { height: 3 }))).toBe('mismatch');
      expect(codeOf(() => deserializeContent(out, { color: LINEAR_SRGB_WORKING }))).toBe('mismatch');
      expect(codeOf(() => deserializeContent(out, { color: { ...COLOR, premultiplied: true } }))).toBe('mismatch');
      // The matching expectation is accepted.
      expect(
        codeOf(() =>
          deserializeContent(out, { semantic: 'color', format: 'rgba8-unorm', width: 2, height: 2, color: COLOR })
        )
      ).toBe('no-error');
    });

    it('a payload that passes the checksum but is invalid is still refused', () => {
      const bad = meta({ format: 'rgba32f', width: 1, height: 1 });
      const payload = new Uint8Array(16);
      new DataView(payload.buffer).setFloat32(0, Number.NaN, true);
      const header = encodeContentHeader(bad, 16);
      const out = new Uint8Array(CONTENT_HEADER_BYTES + 16 + DIGEST_BYTES);
      out.set(header, 0);
      out.set(payload, CONTENT_HEADER_BYTES);
      out.set(new Sha256().update(header).update(payload).digest(), CONTENT_HEADER_BYTES + 16);
      expect(codeOf(() => deserializeContent(out))).toBe('non-finite');
    });

    it('returns a payload copy that cannot reach the serialized bytes', () => {
      const out = good();
      const { payload } = deserializeContent(out);
      payload.fill(0);
      expect(deserializeContent(out).payload).toEqual(bytes(16));
    });
  });
});
