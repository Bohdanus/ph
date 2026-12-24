/**
 * Tile map revisions (PH-06, PEWORK-85): which content each tile of a raster holds.
 *
 * A `TileMap` is an immutable revision. It says, for one raster (its valid rectangle in document
 * coordinates, possibly at a negative origin), which `ContentId` sits at each tile. A tile with no
 * entry is LOGICAL ZERO: it reads as all-zero samples and costs no memory. That is a different
 * thing from an entry whose bytes are not resident, which the store restores or refuses.
 *
 * Editing never changes a revision. `beginEdit` opens a `TileEdit` (the write lease); `commit`
 * returns a NEW revision that shares every unchanged tile's content with its parent, and the
 * parent's bytes stay exactly as they were. Each revision holds one store reference per entry;
 * `retire` gives them back, and content nobody references is freed.
 *
 * An edit is atomic. Its writes are staged in the store, and nothing is published until `commit`.
 * Any refused write (bad size, outside the raster, over budget) aborts the whole edit and releases
 * everything it staged, so a failure never leaves a partial revision or a stray reference.
 *
 * This is harness-local state beneath history. A revision id here is not an undo step.
 */
import type { ColorDescriptor } from '../contracts/color';
import type { RasterStorageFormat } from '../contracts/raster';
import {
  type ContentId,
  type ContentSemantic,
  RasterStoreError,
  type TileContentMeta,
  parseContentMeta,
} from './content';
import { type ContentStore, cleanUp, releaseEach } from './content-store';
import { type PixelRect, type TileCoord, assertPixelRect, tileKey, tileValidRect, tilesOfRaster } from './tile-address';

export type TileMapDescriptor = Readonly<{
  /** The raster's valid rectangle in document coordinates. */
  valid: PixelRect;
  semantic: ContentSemantic;
  format: RasterStorageFormat;
  color: ColorDescriptor;
}>;

type Entry = Readonly<{ coord: TileCoord; id: ContentId }>;

const CREATE = Symbol('TileMap.create');
let nextRevision = 1;

export class TileMap {
  readonly revision: number;
  readonly parentRevision: number | null;
  readonly descriptor: TileMapDescriptor;
  readonly #store: ContentStore;
  readonly #entries: ReadonlyMap<string, Entry>;
  #retired = false;

  constructor(
    token: typeof CREATE,
    store: ContentStore,
    descriptor: TileMapDescriptor,
    entries: ReadonlyMap<string, Entry>,
    parentRevision: number | null
  ) {
    if (token !== CREATE) throw new RasterStoreError('invalid-meta', 'use createTileMap or TileEdit.commit');
    this.#store = store;
    this.descriptor = descriptor;
    this.#entries = entries;
    this.parentRevision = parentRevision;
    this.revision = nextRevision++;
  }

  get store(): ContentStore {
    return this.#store;
  }

  get retired(): boolean {
    return this.#retired;
  }

  /** Tiles with content. Logical-zero tiles are not counted. */
  get size(): number {
    return this.#entries.size;
  }

  /** The tiles that make up the raster, with or without content. */
  tileCoords(): TileCoord[] {
    return tilesOfRaster(this.descriptor.valid);
  }

  /** The content at `coord`, or null for logical zero (including any tile outside the raster). */
  idAt(coord: TileCoord): ContentId | null {
    this.#assertLive();
    return this.#entries.get(tileKey(coord))?.id ?? null;
  }

  /** The tile's own meta: the map's type and profile with the tile's valid size. Null outside the raster. */
  metaAt(coord: TileCoord): TileContentMeta | null {
    const rect = tileValidRect(coord, this.descriptor.valid);
    if (rect === null) return null;
    const { semantic, format, color } = this.descriptor;
    return { semantic, format, color, width: rect.width, height: rect.height };
  }

  entries(): Entry[] {
    this.#assertLive();
    return [...this.#entries.values()];
  }

  beginEdit(owner = 'edit'): TileEdit {
    this.#assertLive();
    return new TileEdit(this, owner);
  }

  /** Gives back this revision's references. Idempotent. Reading its entries afterwards is refused. */
  retire(): void {
    if (this.#retired) return;
    this.#retired = true;
    releaseEach(this.#entries.values(), (entry) => this.#store.release(entry.id));
  }

  #assertLive(): void {
    if (this.#retired) throw new RasterStoreError('retired', `tile map revision ${this.revision} was retired`);
  }
}

/** An empty revision: every tile is logical zero. */
export function createTileMap(store: ContentStore, descriptor: TileMapDescriptor): TileMap {
  assertPixelRect(descriptor.valid, 'valid');
  // Validates the type, format and profile with the same checks every tile write will apply.
  const probe = parseContentMeta({
    semantic: descriptor.semantic,
    format: descriptor.format,
    color: descriptor.color,
    width: 1,
    height: 1,
  });
  const frozen: TileMapDescriptor = Object.freeze({
    valid: Object.freeze({ ...descriptor.valid }),
    semantic: probe.semantic,
    format: probe.format,
    color: probe.color,
  });
  return new TileMap(CREATE, store, frozen, new Map(), null);
}

type Staged = { coord: TileCoord; id: ContentId | null };

export class TileEdit {
  readonly base: TileMap;
  readonly owner: string;
  readonly #staged = new Map<string, Staged>();
  #state: 'open' | 'committed' | 'aborted' = 'open';

  constructor(base: TileMap, owner: string) {
    this.base = base;
    this.owner = owner;
    base.store.adjustOpenEdits(1);
  }

  get state(): 'open' | 'committed' | 'aborted' {
    return this.#state;
  }

  /** Stages new content for a tile. `bytes` must be exactly the tile's valid size in the map's format. */
  writeTile(coord: TileCoord, bytes: Uint8Array): void {
    const meta = this.#meta(coord);
    try {
      this.#stage(coord, this.base.store.put(meta, bytes));
    } catch (error) {
      cleanUp(() => this.abort());
      throw error;
    }
  }

  /** Stages the tile as logical zero. */
  clearTile(coord: TileCoord): void {
    this.#meta(coord);
    this.#stage(coord, null);
  }

  /** Publishes the staged writes as a new revision. The base must still be live. */
  commit(): TileMap {
    this.#assertOpen();
    if (this.base.retired) {
      cleanUp(() => this.abort());
      throw new RasterStoreError('stale-base', `base revision ${this.base.revision} was retired during the edit`);
    }
    const entries = new Map<string, Entry>();
    for (const entry of this.base.entries()) {
      this.base.store.retain(entry.id);
      entries.set(tileKey(entry.coord), entry);
    }
    for (const [key, staged] of this.#staged) {
      const carried = entries.get(key);
      if (carried) {
        this.base.store.release(carried.id);
        entries.delete(key);
      }
      // A staged id already carries the reference `put` gave; the new revision takes it over.
      if (staged.id !== null) entries.set(key, { coord: staged.coord, id: staged.id });
    }
    this.#staged.clear();
    this.#state = 'committed';
    this.base.store.adjustOpenEdits(-1);
    return new TileMap(CREATE, this.base.store, this.base.descriptor, entries, this.base.revision);
  }

  /** Releases everything staged. Idempotent; a committed edit is left as it is. */
  abort(): void {
    if (this.#state !== 'open') return;
    const staged = [...this.#staged.values()];
    this.#staged.clear();
    this.#state = 'aborted';
    this.base.store.adjustOpenEdits(-1);
    releaseEach(staged, ({ id }) => {
      if (id !== null) this.base.store.release(id);
    });
  }

  #meta(coord: TileCoord): TileContentMeta {
    this.#assertOpen();
    const meta = this.base.metaAt(coord);
    if (meta === null) {
      cleanUp(() => this.abort());
      throw new RasterStoreError('outside-raster', `tile ${tileKey(coord)} holds no pixel of this raster`);
    }
    return meta;
  }

  /**
   * Stages `id` for the tile and gives back what it replaces. The new entry is recorded first, so a
   * release that throws cannot be repeated, and cannot lose the reference `id` carries.
   */
  #stage(coord: TileCoord, id: ContentId | null): void {
    const key = tileKey(coord);
    const previous = this.#staged.get(key);
    this.#staged.delete(key);
    this.#staged.set(key, { coord, id });
    if (previous?.id) this.base.store.release(previous.id);
  }

  #assertOpen(): void {
    if (this.#state !== 'open') throw new RasterStoreError('closed', `edit is ${this.#state}`);
  }
}
