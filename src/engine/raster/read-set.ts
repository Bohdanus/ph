/**
 * Read sets (PH-06, PEWORK-85): everything an operation will sample from one revision, prepared
 * and pinned BEFORE the operation runs.
 *
 * `prepareReadSet` names the footprint (the rectangles an operation samples, each grown by the
 * halo its kernel or interpolation reaches), finds every tile that overlaps it, and pins the
 * content of each one that has any. A tile with no entry is logical zero and needs nothing. Tiles
 * whose bytes are not resident are restored first; if one cannot be (no backing, not enough
 * budget, corrupt, cancelled) the whole preparation fails, every pin it took is released, and the
 * operation never starts, so nothing is mutated on a half-prepared input.
 *
 * The set remembers which content each tile held when it was prepared, so retiring the map
 * afterwards does not break a read that has already started.
 *
 * `readRegion` then reads any pixel rectangle that lies in the prepared tiles, assembled across
 * tile borders, with zeros where the raster has no content. Reading a tile the footprint did not
 * cover is an error, not a silent zero, so an under-declared halo is caught the first time it is
 * used. Mip or multi-resolution sampling declares one rectangle per level it touches.
 *
 * `withReadSet` is the normal way in: it releases the pins on success, error and cancellation.
 */
import { type ContentId, RasterStoreError, bytesPerPixel } from './content';
import { type ReadLease, cleanUp, releaseEach } from './content-store';
import {
  type PixelRect,
  type TileCoord,
  assertPixelRect,
  growRect,
  intersectRects,
  tileKey,
  tileValidRect,
  tilesCovering,
} from './tile-address';
import type { TileMap } from './tile-map';

export type ReadFootprint = Readonly<{
  /** Document-coordinate rectangles the operation samples. */
  rects: readonly PixelRect[];
  /** Extra pixels sampled around every rectangle (kernel radius, interpolation reach). Default 0. */
  halo?: number;
}>;

export type PrepareOptions = Readonly<{ signal?: AbortSignal }>;

/** The tiles a footprint overlaps, in row-major order per rectangle, without repeats. */
export function footprintTiles(footprint: ReadFootprint): TileCoord[] {
  if (footprint.rects.length === 0)
    throw new RasterStoreError('invalid-meta', 'a footprint needs at least one rectangle');
  const halo = footprint.halo ?? 0;
  const seen = new Set<string>();
  const tiles: TileCoord[] = [];
  for (const rect of footprint.rects) {
    assertPixelRect(rect, 'footprint rect');
    for (const coord of tilesCovering(growRect(rect, halo))) {
      const key = tileKey(coord);
      if (seen.has(key)) continue;
      seen.add(key);
      tiles.push(coord);
    }
  }
  return tiles;
}

export class ReadSet {
  readonly map: TileMap;
  readonly owner: string;
  /** Tile key to the content it held when the set was prepared (null: logical zero). */
  readonly #tiles: ReadonlyMap<string, ContentId | null>;
  readonly #leases: ReadonlyMap<ContentId, ReadLease>;
  #released = false;

  constructor(
    map: TileMap,
    owner: string,
    tiles: ReadonlyMap<string, ContentId | null>,
    leases: ReadonlyMap<ContentId, ReadLease>
  ) {
    this.map = map;
    this.owner = owner;
    this.#tiles = tiles;
    this.#leases = leases;
  }

  get released(): boolean {
    return this.#released;
  }

  /** Tiles prepared: those with content and those that are logical zero. */
  get tileCount(): number {
    return this.#tiles.size;
  }

  /** Content pinned, once per distinct id. */
  get pinCount(): number {
    return this.#leases.size;
  }

  /**
   * The samples of `rect` as one tightly packed row-major array in the map's format: copied from
   * pinned content, zero outside the raster and for logical-zero tiles.
   */
  readRegion(rect: PixelRect): Uint8Array {
    if (this.#released) throw new RasterStoreError('released', 'the read set was released');
    assertPixelRect(rect, 'region');
    const bpp = bytesPerPixel(this.map.descriptor.format);
    const out = new Uint8Array(rect.width * rect.height * bpp);
    const copies = new Map<ContentId, Uint8Array>();
    for (const coord of tilesCovering(rect)) {
      const id = this.#tiles.get(tileKey(coord));
      if (id === undefined) {
        throw new RasterStoreError(
          'outside-footprint',
          `tile ${tileKey(coord)} was not part of the prepared footprint`
        );
      }
      const tile = tileValidRect(coord, this.map.descriptor.valid);
      if (tile === null) continue;
      if (id === null) continue;
      const overlap = intersectRects(tile, rect);
      if (overlap === null) continue;
      let source = copies.get(id);
      if (!source) {
        source = this.#leases.get(id)!.copy();
        copies.set(id, source);
      }
      const rowBytes = overlap.width * bpp;
      for (let y = overlap.y; y < overlap.y + overlap.height; y++) {
        const from = ((y - tile.y) * tile.width + (overlap.x - tile.x)) * bpp;
        const to = ((y - rect.y) * rect.width + (overlap.x - rect.x)) * bpp;
        out.set(source.subarray(from, from + rowBytes), to);
      }
    }
    return out;
  }

  /** Releases every pin. Idempotent. */
  release(): void {
    if (this.#released) return;
    this.#released = true;
    releaseEach(this.#leases.values(), (lease) => lease.release());
  }
}

/**
 * Pins everything `footprint` touches in `map`. The map's references are held for the whole
 * preparation, so retiring the map while tiles are still being restored cannot free them.
 */
export async function prepareReadSet(
  map: TileMap,
  footprint: ReadFootprint,
  owner: string,
  options: PrepareOptions = {}
): Promise<ReadSet> {
  const store = map.store;
  const coords = footprintTiles(footprint);
  const tiles = new Map<string, ContentId | null>();
  const ids = new Set<ContentId>();
  for (const coord of coords) {
    const id = map.idAt(coord); // throws if the map was retired
    tiles.set(tileKey(coord), id);
    if (id !== null) ids.add(id);
  }
  for (const id of ids) store.retain(id);
  const letGo = () => releaseEach(ids, (id) => store.release(id));
  const leases = new Map<ContentId, ReadLease>();
  let readSet: ReadSet;
  try {
    const settled = await Promise.allSettled(
      [...ids].map(async (id) => {
        const lease = await store.acquire(id, owner, options.signal);
        leases.set(id, lease);
      })
    );
    const failed = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) throw failed.reason;
    if (options.signal?.aborted) throw new RasterStoreError('aborted', 'the read set was cancelled');
    readSet = new ReadSet(map, owner, tiles, leases);
  } catch (error) {
    cleanUp(() => releaseEach(leases.values(), (lease) => lease.release()));
    cleanUp(letGo);
    throw error;
  }
  letGo(); // every id is pinned now, so this frees nothing
  return readSet;
}

/** Prepares a read set, runs `run` on it, and releases the pins however `run` ends. */
export async function withReadSet<T>(
  map: TileMap,
  footprint: ReadFootprint,
  owner: string,
  run: (readSet: ReadSet) => T | Promise<T>,
  options: PrepareOptions = {}
): Promise<T> {
  const readSet = await prepareReadSet(map, footprint, owner, options);
  let result: T;
  try {
    result = await run(readSet);
  } catch (error) {
    cleanUp(() => readSet.release());
    throw error;
  }
  readSet.release();
  return result;
}
