import { describe, expect, it } from 'vitest';
import {
  TILE_BYTES,
  TILE_MODE_LZ4,
  TILE_MODE_RAW,
  TILE_MODE_ZERO,
  TILE_TEXELS,
  createTileCodecWorkspace,
  decodeTileInto,
  encodeTileInto,
  lz4CompressBlock,
  shuffleTile,
} from '../tile-codec.ts';

// Frozen predecessor algorithm: shuffle first, then delta each plane backwards.
function referenceEncode(tile: Uint8Array): { bytes: Uint8Array; planes: Uint8Array } {
  const ws = createTileCodecWorkspace();
  if (tile.every((byte) => byte === 0)) return { bytes: Uint8Array.of(TILE_MODE_ZERO), planes: ws.planes };
  shuffleTile(tile, ws.planes);
  for (let plane = 0; plane < 8; plane += 1) {
    const base = plane * TILE_TEXELS;
    for (let i = TILE_TEXELS - 1; i > 0; i -= 1) {
      ws.planes[base + i] = (ws.planes[base + i] - ws.planes[base + i - 1]) & 255;
    }
  }
  const length = lz4CompressBlock(ws.planes, ws.encoded.subarray(1));
  if (length < TILE_BYTES - 64) {
    ws.encoded[0] = TILE_MODE_LZ4;
    return { bytes: ws.encoded.slice(0, length + 1), planes: ws.planes };
  }
  ws.encoded[0] = TILE_MODE_RAW;
  ws.encoded.set(ws.planes, 1);
  return { bytes: ws.encoded.slice(0, TILE_BYTES + 1), planes: ws.planes };
}

describe('fused tile plane transforms', () => {
  it('matches predecessor bytes and restores the same workspace across varied bit patterns', () => {
    let state = 0x12345678;
    const random = new Uint8Array(TILE_BYTES + 2).subarray(1, TILE_BYTES + 1);
    for (let i = 0; i < random.length; i += 1) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      random[i] = state & 255;
    }
    const special = Uint8Array.from(
      { length: TILE_BYTES },
      (_, i) => [0x00, 0x80, 0x00, 0x7c, 0xff, 0x7d, 0x00, 0xfc][i % 8]
    );
    const ramp = Uint8Array.from({ length: TILE_BYTES }, (_, i) => (Math.floor(i / 8) >> 3) & 255);
    const ws = createTileCodecWorkspace();
    for (const tile of [new Uint8Array(TILE_BYTES), new Uint8Array(TILE_BYTES).fill(23), ramp, special, random]) {
      const before = tile.slice();
      const reference = referenceEncode(tile);
      const length = encodeTileInto(tile, ws);
      expect(ws.encoded.slice(0, length)).toEqual(reference.bytes);
      expect(tile).toEqual(before);
      if (reference.bytes[0] !== TILE_MODE_ZERO) expect(ws.planes).toEqual(reference.planes);
      const out = new Uint8Array(TILE_BYTES);
      decodeTileInto(reference.bytes, out, ws);
      expect(out).toEqual(tile);
      if (reference.bytes[0] !== TILE_MODE_ZERO) {
        const shuffled = new Uint8Array(TILE_BYTES);
        shuffleTile(tile, shuffled);
        expect(ws.planes).toEqual(shuffled);
      }
    }
  });

  it('keeps malformed-stream refusal and permits a fresh retry with the same workspace', () => {
    const ws = createTileCodecWorkspace();
    const out = new Uint8Array(TILE_BYTES);
    expect(() => decodeTileInto(Uint8Array.of(TILE_MODE_RAW, 1), out, ws)).toThrow();
    const tile = new Uint8Array(TILE_BYTES).fill(37);
    const length = encodeTileInto(tile, ws);
    decodeTileInto(ws.encoded.slice(0, length), out, ws);
    expect(out).toEqual(tile);
  });
});
