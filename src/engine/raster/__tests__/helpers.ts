import { LEGACY_CANVAS_COLOR } from '../../contracts/color';
import type { RasterStorageFormat } from '../../contracts/raster';
import { bytesPerPixel, type ContentId, type ContentSemantic, type TileContentMeta } from '../content';
import type { ContentBacking } from '../content-store';
import { type PixelRect, tileValidRect, tilesOfRaster } from '../tile-address';
import { type TileMap, type TileMapDescriptor } from '../tile-map';

export const COLOR = LEGACY_CANVAS_COLOR;

export const meta = (over: Partial<TileContentMeta> = {}): TileContentMeta => ({
  semantic: 'color',
  format: 'rgba8-unorm',
  color: COLOR,
  width: 4,
  height: 4,
  ...over,
});

export const descriptor = (valid: PixelRect, over: Partial<TileMapDescriptor> = {}): TileMapDescriptor => ({
  valid,
  semantic: 'color' as ContentSemantic,
  format: 'rgba8-unorm' as RasterStorageFormat,
  color: COLOR,
  ...over,
});

/** A small deterministic generator (numerical-recipes LCG) so failures replay. */
export const rng = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
};

/** Half-precision bit patterns that are finite: 0, 0.5, 1, 2, -1, -0.5. */
const HALF_ANY = [0x0000, 0x3800, 0x3c00, 0x4000, 0xbc00, 0xb800];
/** Half-precision alpha values within [0, 1]: 0, 0.5, 1. */
const HALF_ALPHA = [0x0000, 0x3800, 0x3c00];

/** `pixels` valid random pixels in `format`, from `seed`. Alpha stays in [0, 1]; RGB may be HDR. */
export function randomPixels(format: RasterStorageFormat, pixels: number, seed: number): Uint8Array {
  const next = rng(seed);
  const out = new Uint8Array(pixels * bytesPerPixel(format));
  const view = new DataView(out.buffer);
  for (let p = 0; p < pixels; p++) {
    for (let c = 0; c < 4; c++) {
      const alpha = c === 3;
      if (format === 'rgba8-unorm') out[p * 4 + c] = Math.floor(next() * 256);
      else if (format === 'rgba16-unorm') view.setUint16((p * 4 + c) * 2, Math.floor(next() * 65536), true);
      else if (format === 'rgba16f') {
        const table = alpha ? HALF_ALPHA : HALF_ANY;
        view.setUint16((p * 4 + c) * 2, table[Math.floor(next() * table.length)], true);
      } else view.setFloat32((p * 4 + c) * 4, alpha ? next() : next() * 4 - 2, true);
    }
  }
  return out;
}

/** An in-memory `ContentBacking` that counts loads and can be told to fail or corrupt. */
export class MemoryBacking implements ContentBacking {
  readonly saved = new Map<ContentId, Uint8Array>();
  loads = 0;
  deletes = 0;
  failLoads: Error | null = null;
  failIds = new Set<ContentId>();
  failSaveIds = new Set<ContentId>();
  corruptLoads = false;
  gate: Promise<void> | null = null;
  has(id: ContentId): boolean {
    return this.saved.has(id);
  }
  save(id: ContentId, payload: Uint8Array): void {
    if (this.failSaveIds.has(id)) throw new Error('disk full');
    this.saved.set(id, payload.slice());
  }
  async load(id: ContentId): Promise<Uint8Array> {
    this.loads++;
    if (this.gate) await this.gate;
    if (this.failLoads) throw this.failLoads;
    if (this.failIds.has(id)) throw new Error('this one is gone');
    const bytes = this.saved.get(id);
    if (!bytes) throw new Error('missing');
    const copy = bytes.slice();
    if (this.corruptLoads) copy[0] ^= 1;
    return copy;
  }
  delete(id: ContentId): void {
    this.deletes++;
    this.saved.delete(id);
  }
}

/** A promise you resolve by hand, to hold a backing load open. */
export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** The reference: an untiled array covering `valid`, and a crop of it with zeros outside. */
export function cropUntiled(data: Uint8Array, valid: PixelRect, rect: PixelRect, bpp: number): Uint8Array {
  const out = new Uint8Array(rect.width * rect.height * bpp);
  for (let y = 0; y < rect.height; y++) {
    for (let x = 0; x < rect.width; x++) {
      const dx = rect.x + x - valid.x;
      const dy = rect.y + y - valid.y;
      if (dx < 0 || dy < 0 || dx >= valid.width || dy >= valid.height) continue;
      const from = (dy * valid.width + dx) * bpp;
      out.set(data.subarray(from, from + bpp), (y * rect.width + x) * bpp);
    }
  }
  return out;
}

/** Fills `map` from an untiled array covering its valid rectangle, one committed edit. */
export function importUntiled(map: TileMap, data: Uint8Array): TileMap {
  const { valid, format } = map.descriptor;
  const bpp = bytesPerPixel(format);
  const edit = map.beginEdit('import');
  for (const coord of tilesOfRaster(valid)) {
    const rect = tileValidRect(coord, valid)!;
    edit.writeTile(coord, cropUntiled(data, valid, rect, bpp));
  }
  return edit.commit();
}

/** Index of the first byte where `a` and `b` differ, or -1 when they are equal. Fast on large arrays. */
export function firstDifference(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== b.length) return Math.min(a.length, b.length);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return i;
  return -1;
}
