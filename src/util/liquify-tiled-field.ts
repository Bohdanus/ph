// Imported from the reviewed-not-approved Drive candidate PEWORK-52 v5 (Drive id 1nkTFSZxtURNcW3rukKPKPRc_vLVV5SkF);
// not yet independently reviewed; coordinate convention differs from liquify-field.ts (lattice vs pixel-centre).
/**
 * Sparse backward displacement field for Liquify (CPU reference).
 *
 * The field stores `U(x) = x_src - x` in Float32 document-pixel offsets, so the rendered
 * image is always one resample of the untouched source: `I_out(x) = I_src(x + U(x))`.
 * Coordinates are pixel-index space: integer `(i, j)` is the lattice site of pixel `(i, j)`.
 * Storage is `256 x 256` tiles of interleaved `(ux, uy)` that exist only where a write made
 * a non-zero value; an absent tile reads as exactly zero. Negative indices work.
 * The number of tiles and the coordinates are bounded (`LIQUIFY_MAX_TILES`, `LIQUIFY_MAX_COORDINATE`).
 */

export const LIQUIFY_TILE_SIZE = 256;

/** Reconstruct snaps displacements smaller than this to exactly zero; about 0.002 px. */
export const LIQUIFY_SNAP_EPSILON = 1 / 512;

const TILE_AREA = LIQUIFY_TILE_SIZE * LIQUIFY_TILE_SIZE;

/**
 * Most tiles one field or mask may hold: 160 MiB of displacement (512 KiB a tile), 20 MiB of mask. It is the largest
 * count of tiles a canvas inside the dense cap (`MAX_LIQUIFY_FIELD_PIXELS`, 256 full tiles) can touch with sides up to
 * 16384 px, partly covered edge tiles included, so the sparse field is not a way around that cap.
 */
export const LIQUIFY_MAX_TILES = 320;

/**
 * Largest absolute pixel coordinate a tile, window or dab may reach (`2^24`, the longest side the dense cap allows).
 * Far beyond it (`2^53`) `x + 1 === x`, and a loop over tiles or pixels would never end.
 */
export const LIQUIFY_MAX_COORDINATE = 2 ** 24;

export type LiquifyBudgetResource = 'tiles' | 'scratch' | 'work' | 'geometry';

/** A request over one of the Liquify limits. It is thrown before anything is allocated or written. */
export class LiquifyBudgetError extends RangeError {
  readonly resource: LiquifyBudgetResource;
  readonly requested: number;
  readonly limit: number;

  constructor(resource: LiquifyBudgetResource, requested: number, limit: number) {
    super(`Liquify ${resource} request of ${requested} exceeds the limit of ${limit}`);
    this.name = 'LiquifyBudgetError';
    this.resource = resource;
    this.requested = requested;
    this.limit = limit;
  }
}

/** Throws `LiquifyBudgetError` unless `requested <= limit`; a NaN on either side is refused. */
export function assertLiquifyBudget(resource: LiquifyBudgetResource, requested: number, limit: number): void {
  if (!(requested <= limit)) throw new LiquifyBudgetError(resource, requested, limit);
}

/** Limits given by a caller only ever lower the built-in ones. */
export type LiquifyTileLimits = { maxTiles?: number };

function assertTilePosition(tileX: number, tileY: number): void {
  // Both ends of the tile: the last one above the limit starts on it and runs past it.
  const last = LIQUIFY_TILE_SIZE - 1;
  const reach = Math.max(
    ...[tileX, tileY].flatMap((tile) => [Math.abs(tile * LIQUIFY_TILE_SIZE), Math.abs(tile * LIQUIFY_TILE_SIZE + last)])
  );
  assertLiquifyBudget('geometry', reach, LIQUIFY_MAX_COORDINATE);
}

function assertWindowPosition(x0: number, y0: number, width: number, height: number): void {
  const reach = Math.max(Math.abs(x0), Math.abs(y0), Math.abs(x0 + width), Math.abs(y0 + height));
  assertLiquifyBudget('geometry', reach, LIQUIFY_MAX_COORDINATE);
}

export type TileKey = `${number},${number}`;

export function liquifyTileKey(tileX: number, tileY: number): TileKey {
  return `${tileX},${tileY}`;
}

function parseTileKey(key: string): { tileX: number; tileY: number } {
  const comma = key.indexOf(',');
  return { tileX: Number(key.slice(0, comma)), tileY: Number(key.slice(comma + 1)) };
}

function floorDiv(value: number): number {
  return Math.floor(value / LIQUIFY_TILE_SIZE);
}

function localIndex(ix: number, iy: number, tileX: number, tileY: number): number {
  return ((iy - tileY * LIQUIFY_TILE_SIZE) * LIQUIFY_TILE_SIZE + (ix - tileX * LIQUIFY_TILE_SIZE)) * 2;
}

function isAllZero(data: Float32Array): boolean {
  for (let i = 0; i < data.length; i++) if (data[i] !== 0) return false;
  return true;
}

/** Catmull-Rom weights for the four taps around a fractional position `t` in `[0, 1)`. */
function catmullRomWeights(t: number, out: Float64Array): void {
  const t2 = t * t;
  const t3 = t2 * t;
  out[0] = -0.5 * t3 + t2 - 0.5 * t;
  out[1] = 1.5 * t3 - 2.5 * t2 + 1;
  out[2] = -1.5 * t3 + 2 * t2 + 0.5 * t;
  out[3] = 0.5 * t3 - 0.5 * t2;
}

export class SparseDisplacementField {
  /** Most tiles this field may hold; a write that needs more throws `LiquifyBudgetError` and changes nothing. */
  readonly maxTiles: number;
  private readonly tiles = new Map<TileKey, Float32Array>();
  private readonly weightsX = new Float64Array(4);
  private readonly weightsY = new Float64Array(4);

  constructor(limits: LiquifyTileLimits = {}) {
    this.maxTiles = Math.min(LIQUIFY_MAX_TILES, limits.maxTiles ?? LIQUIFY_MAX_TILES);
  }

  hasTile(tileX: number, tileY: number): boolean {
    return this.tiles.has(liquifyTileKey(tileX, tileY));
  }

  get tileCount(): number {
    return this.tiles.size;
  }

  /** Reads the displacement at an integer lattice site into `out`; absent tiles read as zero. */
  getInto(ix: number, iy: number, out: Float64Array | number[]): void {
    const tileX = floorDiv(ix);
    const tileY = floorDiv(iy);
    const tile = this.tiles.get(liquifyTileKey(tileX, tileY));
    if (!tile) {
      out[0] = 0;
      out[1] = 0;
      return;
    }
    const index = localIndex(ix, iy, tileX, tileY);
    out[0] = tile[index];
    out[1] = tile[index + 1];
  }

  /** Writes one lattice site. A zero write never allocates a tile. */
  set(ix: number, iy: number, ux: number, uy: number): void {
    const tileX = floorDiv(ix);
    const tileY = floorDiv(iy);
    const key = liquifyTileKey(tileX, tileY);
    let tile = this.tiles.get(key);
    if (!tile) {
      if (ux === 0 && uy === 0) return;
      assertTilePosition(tileX, tileY);
      assertLiquifyBudget('tiles', this.tiles.size + 1, this.maxTiles);
      tile = new Float32Array(TILE_AREA * 2);
      this.tiles.set(key, tile);
    }
    const index = localIndex(ix, iy, tileX, tileY);
    tile[index] = ux;
    tile[index + 1] = uy;
  }

  /** Bilinear sample at a fractional position (the live-preview interpolation). */
  sampleBilinear(x: number, y: number, out: Float64Array | number[]): void {
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const a = [0, 0];
    const b = [0, 0];
    const c = [0, 0];
    const d = [0, 0];
    this.getInto(x0, y0, a);
    this.getInto(x0 + 1, y0, b);
    this.getInto(x0, y0 + 1, c);
    this.getInto(x0 + 1, y0 + 1, d);
    out[0] = (a[0] * (1 - fx) + b[0] * fx) * (1 - fy) + (c[0] * (1 - fx) + d[0] * fx) * fy;
    out[1] = (a[1] * (1 - fx) + b[1] * fx) * (1 - fy) + (c[1] * (1 - fx) + d[1] * fx) * fy;
  }

  /** Catmull-Rom bicubic sample; exact at lattice sites (the advection interpolation). */
  sampleBicubic(x: number, y: number, out: Float64Array | number[]): void {
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    catmullRomWeights(x - x0, this.weightsX);
    catmullRomWeights(y - y0, this.weightsY);
    const tap = [0, 0];
    let sumX = 0;
    let sumY = 0;
    for (let j = 0; j < 4; j++) {
      for (let i = 0; i < 4; i++) {
        this.getInto(x0 - 1 + i, y0 - 1 + j, tap);
        const weight = this.weightsX[i] * this.weightsY[j];
        sumX += tap[0] * weight;
        sumY += tap[1] * weight;
      }
    }
    out[0] = sumX;
    out[1] = sumY;
  }

  /**
   * Copies the rectangle `[x0, x0 + width) x [y0, y0 + height)` into a new interleaved
   * Float32Array of `(ux, uy)`. Absent tiles contribute zeros. A window larger than the whole tile
   * budget throws `LiquifyBudgetError` before it is allocated.
   */
  readWindow(x0: number, y0: number, width: number, height: number): Float32Array {
    assertWindowPosition(x0, y0, width, height);
    assertLiquifyBudget('scratch', width * height, LIQUIFY_MAX_TILES * TILE_AREA);
    const window = new Float32Array(width * height * 2);
    const x1 = x0 + width - 1;
    const y1 = y0 + height - 1;
    for (let tileY = floorDiv(y0); tileY <= floorDiv(y1); tileY++) {
      for (let tileX = floorDiv(x0); tileX <= floorDiv(x1); tileX++) {
        const tile = this.tiles.get(liquifyTileKey(tileX, tileY));
        if (!tile) continue;
        const rowStart = Math.max(y0, tileY * LIQUIFY_TILE_SIZE);
        const rowEnd = Math.min(y1, (tileY + 1) * LIQUIFY_TILE_SIZE - 1);
        const colStart = Math.max(x0, tileX * LIQUIFY_TILE_SIZE);
        const colEnd = Math.min(x1, (tileX + 1) * LIQUIFY_TILE_SIZE - 1);
        for (let iy = rowStart; iy <= rowEnd; iy++) {
          const source = localIndex(colStart, iy, tileX, tileY);
          const target = ((iy - y0) * width + (colStart - x0)) * 2;
          const length = (colEnd - colStart + 1) * 2;
          window.set(tile.subarray(source, source + length), target);
        }
      }
    }
    return window;
  }

  /**
   * Writes back the sub-rectangle `[x0, x0 + width) x [y0, y0 + height)` of an interleaved
   * window whose own origin is `(windowX0, windowY0)` and row stride is `windowWidth`.
   * Tiles that would stay all zero are never allocated; tiles left all zero are freed.
   * Atomic: if the new tiles do not fit in `maxTiles` nothing is written.
   */
  writeWindow(
    window: Float32Array,
    windowX0: number,
    windowY0: number,
    windowWidth: number,
    x0: number,
    y0: number,
    width: number,
    height: number
  ): void {
    assertWindowPosition(x0, y0, width, height);
    const x1 = x0 + width - 1;
    const y1 = y0 + height - 1;
    const holdsData = (rowStart: number, rowEnd: number, colStart: number, colEnd: number): boolean => {
      for (let iy = rowStart; iy <= rowEnd; iy++) {
        const base = ((iy - windowY0) * windowWidth + (colStart - windowX0)) * 2;
        for (let k = 0; k < (colEnd - colStart + 1) * 2; k++) if (window[base + k] !== 0) return true;
      }
      return false;
    };
    const added = new Set<TileKey>();
    for (let tileY = floorDiv(y0); tileY <= floorDiv(y1); tileY++) {
      for (let tileX = floorDiv(x0); tileX <= floorDiv(x1); tileX++) {
        const key = liquifyTileKey(tileX, tileY);
        if (this.tiles.has(key)) continue;
        const rowStart = Math.max(y0, tileY * LIQUIFY_TILE_SIZE);
        const rowEnd = Math.min(y1, (tileY + 1) * LIQUIFY_TILE_SIZE - 1);
        const colStart = Math.max(x0, tileX * LIQUIFY_TILE_SIZE);
        const colEnd = Math.min(x1, (tileX + 1) * LIQUIFY_TILE_SIZE - 1);
        if (!holdsData(rowStart, rowEnd, colStart, colEnd)) continue;
        added.add(key);
        assertLiquifyBudget('tiles', this.tiles.size + added.size, this.maxTiles);
      }
    }
    for (let tileY = floorDiv(y0); tileY <= floorDiv(y1); tileY++) {
      for (let tileX = floorDiv(x0); tileX <= floorDiv(x1); tileX++) {
        const key = liquifyTileKey(tileX, tileY);
        const rowStart = Math.max(y0, tileY * LIQUIFY_TILE_SIZE);
        const rowEnd = Math.min(y1, (tileY + 1) * LIQUIFY_TILE_SIZE - 1);
        const colStart = Math.max(x0, tileX * LIQUIFY_TILE_SIZE);
        const colEnd = Math.min(x1, (tileX + 1) * LIQUIFY_TILE_SIZE - 1);
        let tile = this.tiles.get(key);
        if (!tile) {
          if (!added.has(key)) continue;
          tile = new Float32Array(TILE_AREA * 2);
          this.tiles.set(key, tile);
        }
        for (let iy = rowStart; iy <= rowEnd; iy++) {
          const source = ((iy - windowY0) * windowWidth + (colStart - windowX0)) * 2;
          const target = localIndex(colStart, iy, tileX, tileY);
          tile.set(window.subarray(source, source + (colEnd - colStart + 1) * 2), target);
        }
        if (isAllZero(tile)) this.tiles.delete(key);
      }
    }
  }

  /** Frees every tile that is entirely zero. Returns how many were freed. */
  compact(): number {
    let freed = 0;
    for (const [key, tile] of this.tiles) {
      if (isAllZero(tile)) {
        this.tiles.delete(key);
        freed++;
      }
    }
    return freed;
  }

  /** Largest displacement magnitude anywhere in the field. */
  maxMagnitude(): number {
    let max = 0;
    for (const tile of this.tiles.values()) {
      for (let i = 0; i < tile.length; i += 2) {
        max = Math.max(max, Math.hypot(tile[i], tile[i + 1]));
      }
    }
    return max;
  }

  /** Tile coordinates that currently hold data, for the host's commit pass. */
  tileCoordinates(): Array<{ tileX: number; tileY: number }> {
    return Array.from(this.tiles.keys(), parseTileKey);
  }

  /** Copies of all tiles keyed `"tx,ty"`, for non-destructive re-editing. */
  exportTiles(): Map<string, Float32Array> {
    const copy = new Map<string, Float32Array>();
    for (const [key, tile] of this.tiles) copy.set(key, tile.slice());
    return copy;
  }

  /**
   * Replaces the field with copies of `tiles`; all-zero tiles are dropped. Atomic: if any tile is
   * malformed, or the tiles do not fit in `maxTiles`, the field is left exactly as it was.
   */
  importTiles(tiles: ReadonlyMap<string, Float32Array>): void {
    const next = new Map<TileKey, Float32Array>();
    for (const [key, tile] of tiles) {
      if (tile.length !== TILE_AREA * 2) {
        throw new RangeError(`Displacement tile ${key} must hold ${TILE_AREA * 2} floats`);
      }
      const { tileX, tileY } = parseTileKey(key);
      if (!Number.isInteger(tileX) || !Number.isInteger(tileY)) {
        throw new RangeError(`Displacement tile key ${key} must be "tx,ty" integers`);
      }
      assertTilePosition(tileX, tileY);
      for (let i = 0; i < tile.length; i++) {
        if (!Number.isFinite(tile[i])) {
          throw new RangeError(`Displacement tile ${key} holds a non-finite value`);
        }
      }
      if (isAllZero(tile)) continue;
      const target = liquifyTileKey(tileX, tileY);
      if (!next.has(target)) assertLiquifyBudget('tiles', next.size + 1, this.maxTiles);
      next.set(target, tile.slice());
    }
    this.tiles.clear();
    for (const [key, tile] of next) this.tiles.set(key, tile);
  }
}

/**
 * Sparse protective mask `F` in `[0, 1]` stored as 8-bit tiles. `F = 1` locks the field, `F = 0`
 * leaves it free. Values are quantized to 1/255; updates snap to exactly 0 and 1 at the ends so a
 * fully frozen pixel is locked bit-exactly.
 */
export class FreezeMask {
  /** Most tiles this mask may hold; see `SparseDisplacementField.maxTiles`. */
  readonly maxTiles: number;
  private readonly tiles = new Map<TileKey, { data: Uint8Array; nonZero: number }>();

  constructor(limits: LiquifyTileLimits = {}) {
    this.maxTiles = Math.min(LIQUIFY_MAX_TILES, limits.maxTiles ?? LIQUIFY_MAX_TILES);
  }

  hasTile(tileX: number, tileY: number): boolean {
    return this.tiles.has(liquifyTileKey(tileX, tileY));
  }

  get tileCount(): number {
    return this.tiles.size;
  }

  get(ix: number, iy: number): number {
    const tileX = floorDiv(ix);
    const tileY = floorDiv(iy);
    const tile = this.tiles.get(liquifyTileKey(tileX, tileY));
    if (!tile) return 0;
    const index = (iy - tileY * LIQUIFY_TILE_SIZE) * LIQUIFY_TILE_SIZE + (ix - tileX * LIQUIFY_TILE_SIZE);
    return tile.data[index] / 255;
  }

  /** Moves one pixel toward frozen (`amount > 0`) or thawed (`amount < 0`) by `|amount|`. */
  adjust(ix: number, iy: number, amount: number): void {
    if (amount === 0) return;
    const tileX = floorDiv(ix);
    const tileY = floorDiv(iy);
    const key = liquifyTileKey(tileX, tileY);
    let tile = this.tiles.get(key);
    if (!tile) {
      if (amount < 0) return;
      assertTilePosition(tileX, tileY);
      assertLiquifyBudget('tiles', this.tiles.size + 1, this.maxTiles);
      tile = { data: new Uint8Array(TILE_AREA), nonZero: 0 };
      this.tiles.set(key, tile);
    }
    const index = (iy - tileY * LIQUIFY_TILE_SIZE) * LIQUIFY_TILE_SIZE + (ix - tileX * LIQUIFY_TILE_SIZE);
    const current = tile.data[index];
    let next: number;
    if (amount > 0) next = Math.round(current + (255 - current) * Math.min(1, amount));
    else next = Math.round(current - current * Math.min(1, -amount));
    if (next >= 254) next = 255;
    if (next <= 1) next = 0;
    if (current === 0 && next !== 0) tile.nonZero++;
    else if (current !== 0 && next === 0) tile.nonZero--;
    tile.data[index] = next;
    if (tile.nonZero === 0) this.tiles.delete(key);
  }
}
