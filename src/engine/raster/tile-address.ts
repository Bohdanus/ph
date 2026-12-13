/**
 * Tile addressing in document coordinates (PH-06, PEWORK-85).
 *
 * A raster's pixels are held in 256 x 256 logical tiles. Tile `(tx, ty)` covers document pixels
 * `[tx * 256, tx * 256 + 256) x [ty * 256, ty * 256 + 256)`, and the index is FLOOR-based, so a
 * layer positioned at a negative origin addresses the same tiles a positive one would: pixel -1 is
 * in tile -1, not tile 0. (Truncating division would put -1 and +1 in tile 0 and make tile 0 span
 * 511 pixels.) A raster's valid rectangle need not be tile aligned: the tiles on its edges are
 * PARTIAL, holding only the pixels inside it.
 *
 * Rectangles here are integers in half-open form: `x`, `y` and a positive `width` and `height`.
 */

export const TILE_SIZE = 256;

export type TileCoord = Readonly<{ tx: number; ty: number }>;

export type PixelRect = Readonly<{ x: number; y: number; width: number; height: number }>;

/** The largest coordinate magnitude accepted: far past any raster, small enough that sums stay exact. */
export const MAX_COORDINATE = 2 ** 30;

export class TileAddressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TileAddressError';
  }
}

export const assertPixelRect = (rect: PixelRect, label = 'rect'): void => {
  for (const key of ['x', 'y'] as const) {
    const value = rect[key];
    if (!Number.isInteger(value) || Math.abs(value) > MAX_COORDINATE) {
      throw new TileAddressError(`${label}.${key} must be an integer within +-${MAX_COORDINATE}`);
    }
  }
  for (const key of ['width', 'height'] as const) {
    const value = rect[key];
    if (!Number.isInteger(value) || value <= 0 || value > MAX_COORDINATE) {
      throw new TileAddressError(`${label}.${key} must be a positive integer up to ${MAX_COORDINATE}`);
    }
  }
};

/** The tile index that holds document coordinate `value`. */
export const tileIndexOf = (value: number): number => Math.floor(value / TILE_SIZE);

/** A stable string key for a tile, safe as a Map key and in a canonical ordering. */
export const tileKey = ({ tx, ty }: TileCoord): string => `${tx},${ty}`;

/** The full 256 x 256 rectangle of a tile, whether or not any raster reaches all of it. */
export const fullTileRect = ({ tx, ty }: TileCoord): PixelRect => ({
  x: tx * TILE_SIZE,
  y: ty * TILE_SIZE,
  width: TILE_SIZE,
  height: TILE_SIZE,
});

export const rectRight = (rect: PixelRect): number => rect.x + rect.width;
export const rectBottom = (rect: PixelRect): number => rect.y + rect.height;

/** The overlap of two rectangles, or `null` when they share no pixel. */
export const intersectRects = (a: PixelRect, b: PixelRect): PixelRect | null => {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(rectRight(a), rectRight(b));
  const bottom = Math.min(rectBottom(a), rectBottom(b));
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
};

export const rectContains = (outer: PixelRect, inner: PixelRect): boolean =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  rectRight(inner) <= rectRight(outer) &&
  rectBottom(inner) <= rectBottom(outer);

export const sameRect = (a: PixelRect, b: PixelRect): boolean =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/**
 * The pixels of tile `coord` that lie inside `valid`: the tile's whole rectangle for an interior
 * tile, a smaller one for an edge tile, `null` for a tile the raster does not touch.
 */
export const tileValidRect = (coord: TileCoord, valid: PixelRect): PixelRect | null =>
  intersectRects(fullTileRect(coord), valid);

/** `rect` grown by `halo` pixels on every side. */
export const growRect = (rect: PixelRect, halo: number): PixelRect => {
  if (!Number.isInteger(halo) || halo < 0 || halo > MAX_COORDINATE) {
    throw new TileAddressError('halo must be a non-negative integer');
  }
  return { x: rect.x - halo, y: rect.y - halo, width: rect.width + 2 * halo, height: rect.height + 2 * halo };
};

/** Every tile whose rectangle overlaps `rect`, in row-major order (top to bottom, left to right). */
export const tilesCovering = (rect: PixelRect): TileCoord[] => {
  assertPixelRect(rect);
  const first = { tx: tileIndexOf(rect.x), ty: tileIndexOf(rect.y) };
  const last = { tx: tileIndexOf(rectRight(rect) - 1), ty: tileIndexOf(rectBottom(rect) - 1) };
  const tiles: TileCoord[] = [];
  for (let ty = first.ty; ty <= last.ty; ty++) {
    for (let tx = first.tx; tx <= last.tx; tx++) tiles.push({ tx, ty });
  }
  return tiles;
};

/** Every tile that holds at least one pixel of `valid`. */
export const tilesOfRaster = (valid: PixelRect): TileCoord[] => tilesCovering(valid);
