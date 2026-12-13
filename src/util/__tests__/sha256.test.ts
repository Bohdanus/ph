import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { Sha256, sha256, toHex } from '../sha256.ts';

const reference = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const bytesOf = (length: number, seed = 1) => {
  const out = new Uint8Array(length);
  let x = seed;
  for (let i = 0; i < length; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
};

describe('sha256', () => {
  it('matches the FIPS 180-4 vectors', () => {
    expect(toHex(sha256(new Uint8Array()))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(toHex(sha256(new TextEncoder().encode('abc')))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
    expect(toHex(sha256(new TextEncoder().encode('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')))).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'
    );
  });

  it('matches node:crypto around every padding boundary and across block sizes', () => {
    for (const length of [0, 1, 54, 55, 56, 57, 63, 64, 65, 119, 120, 121, 127, 128, 129, 1000, 65536, 65537]) {
      const data = bytesOf(length, length + 3);
      expect(toHex(sha256(data)), `length ${length}`).toBe(reference(data));
    }
  });

  it('gives the same digest however the input is split into updates', () => {
    const data = bytesOf(1000, 9);
    for (const split of [1, 7, 63, 64, 65, 500]) {
      const hasher = new Sha256();
      for (let offset = 0; offset < data.length; offset += split) hasher.update(data.subarray(offset, offset + split));
      expect(toHex(hasher.digest()), `split ${split}`).toBe(reference(data));
    }
  });

  it('refuses reuse after the digest', () => {
    const hasher = new Sha256().update(new Uint8Array(1));
    hasher.digest();
    expect(() => hasher.update(new Uint8Array(1))).toThrow('update after digest');
    expect(() => hasher.digest()).toThrow('digest called twice');
  });
});
