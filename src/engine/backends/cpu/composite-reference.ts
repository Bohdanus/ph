/**
 * CPU references for the PH-08 prototype kernels (PEWORK-88, slice 2a): normal composition and
 * translation-only clone, each defined twice.
 *  - Monolithic: over the whole document at once. This is the independent definition.
 *  - Tiled: tile by tile through a store that can report a tile as not resident. This is the
 *    shape the GPU kernels follow, and it must equal the monolithic result exactly.
 *
 * Colour policy (PH-04, contracts/color.ts): samples are linear-light, PREMULTIPLIED RGBA
 * float32. RGB may be negative or exceed alpha (HDR, wide gamut); alpha must be finite in
 * [0, 1]. Normal ("over") with layer opacity `o` is
 *     out = src * o + dst * (1 - src.a * o)
 * on all four channels, bottom layer first, starting from transparent black.
 *
 * Tiles: the document is cut into `tileSize` squares from the top-left; the last row and column
 * may be partial and are stored at their real size. A store answers each tile with its pixels,
 * `'empty'` (known fully transparent, never allocated) or `'nonresident'` (has content that is
 * not loaded). A nonresident tile is NEVER read as transparent: an operation that needs one is
 * refused, naming the tile, so the caller can load it or abandon the preview.
 */

export type PremulImage = { width: number; height: number; pixels: Float32Array };

export type TileGrid = Readonly<{ width: number; height: number; tileSize: number }>;

export type TileContent = Float32Array | 'empty' | 'nonresident';

export type TileStore = (tx: number, ty: number) => TileContent;

export type TiledResult =
  | { status: 'done'; tiles: Map<string, Float32Array> }
  | { status: 'refused'; reason: 'nonresident'; tile: { tx: number; ty: number } };

export class CompositeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CompositeError';
  }
}

export function tileKey(tx: number, ty: number): string {
  return `${tx},${ty}`;
}

export function tilesAcross(grid: TileGrid): { x: number; y: number } {
  return { x: Math.ceil(grid.width / grid.tileSize), y: Math.ceil(grid.height / grid.tileSize) };
}

/** The real size of tile (tx, ty): `tileSize` except on the last row and column. */
export function tileExtent(grid: TileGrid, tx: number, ty: number): { w: number; h: number } {
  return {
    w: Math.min(grid.tileSize, grid.width - tx * grid.tileSize),
    h: Math.min(grid.tileSize, grid.height - ty * grid.tileSize),
  };
}

function checkSample(pixels: Float32Array, i: number, what: string): void {
  const a = pixels[i + 3];
  if (!Number.isFinite(pixels[i]) || !Number.isFinite(pixels[i + 1]) || !Number.isFinite(pixels[i + 2])) {
    throw new CompositeError(`${what}: non-finite RGB at sample ${i / 4}`);
  }
  if (!Number.isFinite(a) || a < 0 || a > 1)
    throw new CompositeError(`${what}: alpha outside [0, 1] at sample ${i / 4}`);
}

function checkOpacity(opacity: number): void {
  if (!Number.isFinite(opacity) || opacity < 0 || opacity > 1) throw new CompositeError('opacity must be in [0, 1]');
}

/** Converts straight alpha to premultiplied. Exact zero alpha gives RGB 0 under either policy. */
export function premultiply(straight: Float32Array): Float32Array {
  const out = new Float32Array(straight.length);
  for (let i = 0; i < straight.length; i += 4) {
    const a = straight[i + 3];
    out[i] = straight[i] * a;
    out[i + 1] = straight[i + 1] * a;
    out[i + 2] = straight[i + 2] * a;
    out[i + 3] = a;
  }
  return out;
}

/** One `over` step into `dst` at sample offset `di` from `src` at `si`. Shared by both shapes. */
function overInto(dst: Float32Array, di: number, src: Float32Array, si: number, opacity: number): void {
  const k = 1 - src[si + 3] * opacity;
  dst[di] = src[si] * opacity + dst[di] * k;
  dst[di + 1] = src[si + 1] * opacity + dst[di + 1] * k;
  dst[di + 2] = src[si + 2] * opacity + dst[di + 2] * k;
  dst[di + 3] = src[si + 3] * opacity + dst[di + 3] * k;
}

export type Layer = { image: PremulImage; opacity: number };

/** Monolithic normal composition of `layers`, bottom first, each the document's size. */
export function compositeNormal(width: number, height: number, layers: readonly Layer[]): PremulImage {
  const out = new Float32Array(width * height * 4);
  for (const [n, layer] of layers.entries()) {
    checkOpacity(layer.opacity);
    if (layer.image.width !== width || layer.image.height !== height) {
      throw new CompositeError(`layer ${n} is not the document's size`);
    }
    for (let i = 0; i < out.length; i += 4) {
      checkSample(layer.image.pixels, i, `layer ${n}`);
      overInto(out, i, layer.image.pixels, i, layer.opacity);
    }
  }
  for (let i = 0; i < out.length; i += 4) checkSample(out, i, 'result');
  return { width, height, pixels: out };
}

/**
 * Monolithic translation clone: out(x, y) = source(x - dx, y - dy) inside the document, and
 * transparent where that point falls outside the document. `dx` and `dy` are integers.
 */
export function translateClone(source: PremulImage, dx: number, dy: number): PremulImage {
  if (!Number.isSafeInteger(dx) || !Number.isSafeInteger(dy)) throw new CompositeError('offsets must be integers');
  const { width, height } = source;
  const out = new Float32Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const sy = y - dy;
    if (sy < 0 || sy >= height) continue;
    for (let x = 0; x < width; x++) {
      const sx = x - dx;
      if (sx < 0 || sx >= width) continue;
      const si = (sy * width + sx) * 4;
      checkSample(source.pixels, si, 'source');
      out.set(source.pixels.subarray(si, si + 4), (y * width + x) * 4);
    }
  }
  return { width, height, pixels: out };
}

/** Cuts a monolithic image into tiles of their real size. */
export function splitIntoTiles(image: PremulImage, tileSize: number): Map<string, Float32Array> {
  const grid = { width: image.width, height: image.height, tileSize };
  const across = tilesAcross(grid);
  const tiles = new Map<string, Float32Array>();
  for (let ty = 0; ty < across.y; ty++) {
    for (let tx = 0; tx < across.x; tx++) {
      const { w, h } = tileExtent(grid, tx, ty);
      const tile = new Float32Array(w * h * 4);
      for (let y = 0; y < h; y++) {
        const from = ((ty * tileSize + y) * image.width + tx * tileSize) * 4;
        tile.set(image.pixels.subarray(from, from + w * 4), y * w * 4);
      }
      tiles.set(tileKey(tx, ty), tile);
    }
  }
  return tiles;
}

/** Joins tiles back into one image. Missing tiles are an error, not transparency. */
export function assembleTiles(grid: TileGrid, tiles: ReadonlyMap<string, Float32Array>): PremulImage {
  const out = new Float32Array(grid.width * grid.height * 4);
  const across = tilesAcross(grid);
  for (let ty = 0; ty < across.y; ty++) {
    for (let tx = 0; tx < across.x; tx++) {
      const tile = tiles.get(tileKey(tx, ty));
      if (!tile) throw new CompositeError(`tile ${tileKey(tx, ty)} is missing`);
      const { w, h } = tileExtent(grid, tx, ty);
      for (let y = 0; y < h; y++) {
        out.set(
          tile.subarray(y * w * 4, (y + 1) * w * 4),
          ((ty * grid.tileSize + y) * grid.width + tx * grid.tileSize) * 4
        );
      }
    }
  }
  return { width: grid.width, height: grid.height, pixels: out };
}

function checkTile(grid: TileGrid, tx: number, ty: number, content: Float32Array): void {
  const { w, h } = tileExtent(grid, tx, ty);
  if (content.length !== w * h * 4) throw new CompositeError(`tile ${tileKey(tx, ty)} has the wrong size`);
}

/** Tiled normal composition. Every layer is a store over the same grid. */
export function compositeNormalTiled(
  grid: TileGrid,
  layers: readonly { store: TileStore; opacity: number }[]
): TiledResult {
  for (const layer of layers) checkOpacity(layer.opacity);
  const across = tilesAcross(grid);
  const tiles = new Map<string, Float32Array>();
  for (let ty = 0; ty < across.y; ty++) {
    for (let tx = 0; tx < across.x; tx++) {
      const { w, h } = tileExtent(grid, tx, ty);
      const out = new Float32Array(w * h * 4);
      for (const [n, layer] of layers.entries()) {
        // Opacity 0 leaves `out` unchanged (src * 0 + out * 1), so the layer's tiles are not
        // needed and a nonresident one must not refuse the composite.
        if (layer.opacity === 0) continue;
        const content = layer.store(tx, ty);
        if (content === 'nonresident') return { status: 'refused', reason: 'nonresident', tile: { tx, ty } };
        if (content === 'empty') {
          // Transparent source: out = 0 * o + out * (1 - 0) leaves out unchanged.
          continue;
        }
        checkTile(grid, tx, ty, content);
        for (let i = 0; i < out.length; i += 4) {
          checkSample(content, i, `layer ${n} tile ${tileKey(tx, ty)}`);
          overInto(out, i, content, i, layer.opacity);
        }
      }
      for (let i = 0; i < out.length; i += 4) checkSample(out, i, 'result');
      tiles.set(tileKey(tx, ty), out);
    }
  }
  return { status: 'done', tiles };
}

/**
 * Tiled translation clone. Each output texel reads the source texel `(x - dx, y - dy)`, which
 * may lie in any neighbouring tile, so one output tile reads up to four source tiles. Every
 * source tile an output tile needs is resolved before any of it is written; one nonresident
 * tile refuses the whole operation.
 */
export function translateCloneTiled(grid: TileGrid, source: TileStore, dx: number, dy: number): TiledResult {
  if (!Number.isSafeInteger(dx) || !Number.isSafeInteger(dy)) throw new CompositeError('offsets must be integers');
  const across = tilesAcross(grid);
  const ts = grid.tileSize;
  const cache = new Map<string, Float32Array | 'empty'>();
  const resolve = (tx: number, ty: number): Float32Array | 'empty' | { tx: number; ty: number } => {
    const key = tileKey(tx, ty);
    const cached = cache.get(key);
    if (cached) return cached;
    const content = source(tx, ty);
    if (content === 'nonresident') return { tx, ty };
    if (content !== 'empty') checkTile(grid, tx, ty, content);
    cache.set(key, content);
    return content;
  };
  const tiles = new Map<string, Float32Array>();
  for (let ty = 0; ty < across.y; ty++) {
    for (let tx = 0; tx < across.x; tx++) {
      const { w, h } = tileExtent(grid, tx, ty);
      // The source rectangle this tile reads, clamped to the document.
      const x0 = Math.max(0, tx * ts - dx);
      const y0 = Math.max(0, ty * ts - dy);
      const x1 = Math.min(grid.width, tx * ts + w - dx);
      const y1 = Math.min(grid.height, ty * ts + h - dy);
      if (x0 < x1 && y0 < y1) {
        for (let sty = Math.floor(y0 / ts); sty <= Math.floor((y1 - 1) / ts); sty++) {
          for (let stx = Math.floor(x0 / ts); stx <= Math.floor((x1 - 1) / ts); stx++) {
            const r = resolve(stx, sty);
            if (typeof r === 'object' && !(r instanceof Float32Array)) {
              return { status: 'refused', reason: 'nonresident', tile: r };
            }
          }
        }
      }
      const out = new Float32Array(w * h * 4);
      for (let y = 0; y < h; y++) {
        const sy = ty * ts + y - dy;
        if (sy < 0 || sy >= grid.height) continue;
        for (let x = 0; x < w; x++) {
          const sx = tx * ts + x - dx;
          if (sx < 0 || sx >= grid.width) continue;
          const stx = Math.floor(sx / ts);
          const sty = Math.floor(sy / ts);
          const content = cache.get(tileKey(stx, sty));
          if (content === undefined) throw new CompositeError('source tile was not resolved'); // unreachable
          if (content === 'empty') continue;
          const sw = tileExtent(grid, stx, sty).w;
          const si = ((sy - sty * ts) * sw + (sx - stx * ts)) * 4;
          checkSample(content, si, `source tile ${tileKey(stx, sty)}`);
          out.set(content.subarray(si, si + 4), (y * w + x) * 4);
        }
      }
      tiles.set(tileKey(tx, ty), out);
    }
  }
  return { status: 'done', tiles };
}
