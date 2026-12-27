/**
 * Builders and the flat reference oracle for the topology tests.
 *
 * `flatOracle` is an independent restatement of today's flat draw rule (durable-compositor.ts `orderedLayers`, and
 * layer-renderer.ts `drawLayerSource`) on CPU surfaces: layers sorted by `order` (stable), hidden ones skipped, each
 * raster drawn into its draw bounds (`presentationBounds` when set, else `pos`) with `source-over` and
 * `globalAlpha = opacity * fillOpacity`. It models only the 1:1 case (bounds size = raster size, integer bounds) and
 * throws otherwise, because it does not restate canvas resampling. It shares no code with `evaluate.ts`; parity with
 * it is asserted with tolerance 0 (exact `Float32` equality). It is NOT the canvas renderer (8-bit, drawImage).
 */
import type { ContentRaster, MaskRaster } from '../evaluate.ts';
import type { FlatLayerLike } from '../migrate.ts';

type Rgba = readonly [number, number, number, number];

export type RawNode = Record<string, unknown>;

export const leaf = (id: string, overrides: RawNode = {}): RawNode => ({
  id,
  kind: 'leaf',
  parentId: null,
  order: 0,
  visible: true,
  opacity: 1,
  fill: 1,
  blendMode: 'source-over',
  offset: { x: 0, y: 0 },
  mask: null,
  content: { contentId: id, revision: 1, width: 1, height: 1 },
  ...overrides,
});

export const group = (id: string, overrides: RawNode = {}): RawNode => ({
  id,
  kind: 'group',
  parentId: null,
  order: 0,
  visible: true,
  opacity: 1,
  fill: 1,
  blendMode: 'source-over',
  offset: { x: 0, y: 0 },
  mask: null,
  isolation: 'isolated',
  ...overrides,
});

export const doc = (nodes: readonly RawNode[]) => ({ version: 1, nodes });

/** Thrown values that cannot be turned into text: `String(value)` on them throws. */
export const UNPRINTABLE_THROWN: readonly (readonly [string, () => unknown])[] = [
  [
    'an object whose Symbol.toPrimitive throws',
    () => ({
      [Symbol.toPrimitive]() {
        throw new Error('toPrimitive trap');
      },
    }),
  ],
  ['an object with no prototype', () => Object.create(null)],
  [
    'a revoked proxy',
    () => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      return proxy;
    },
  ],
];

/** A premultiplied raster filled with one straight-alpha colour. */
export function solid(width: number, height: number, [r, g, b, a]: Rgba, revision = 1): ContentRaster {
  const pixels = new Float32Array(width * height * 4);
  for (let index = 0; index < pixels.length; index += 4) {
    pixels[index] = r * a;
    pixels[index + 1] = g * a;
    pixels[index + 2] = b * a;
    pixels[index + 3] = a;
  }
  return Object.freeze({ revision, width, height, pixels });
}

/** A mask raster from rows of coverage values. */
export function maskOf(rows: readonly (readonly number[])[], revision = 1): MaskRaster {
  const height = rows.length;
  const width = rows[0].length;
  return Object.freeze({ revision, width, height, coverage: Float32Array.from(rows.flat()) });
}

/** One pixel of a premultiplied surface, as plain numbers. */
export function pixelAt(pixels: Float32Array, frameWidth: number, x: number, y: number): number[] {
  const index = (y * frameWidth + x) * 4;
  return Array.from(pixels.subarray(index, index + 4));
}

/** The expected premultiplied value of a straight colour, rounded through Float32 like the surfaces. */
export const premul = ([r, g, b, a]: Rgba, k = 1): number[] =>
  [r * a * k, g * a * k, b * a * k, a * k].map((value) => Math.fround(value));

/** A small seeded PRNG (mulberry32) so fixtures are deterministic. */
export function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A raster of random premultiplied pixels. */
export function noise(width: number, height: number, random: () => number, revision = 1): ContentRaster {
  const pixels = new Float32Array(width * height * 4);
  for (let index = 0; index < pixels.length; index += 4) {
    const alpha = Math.fround(random());
    pixels[index + 3] = alpha;
    for (let channel = 0; channel < 3; channel += 1) pixels[index + channel] = Math.fround(random() * alpha);
    for (let channel = 0; channel < 3; channel += 1) {
      if (pixels[index + channel] > alpha) pixels[index + channel] = alpha;
    }
  }
  return Object.freeze({ revision, width, height, pixels });
}

/** Today's flat compositing, restated on CPU surfaces (see the file comment). */
export function flatOracle(
  layers: Readonly<Record<string, FlatLayerLike>>,
  rasters: Readonly<Record<string, ContentRaster>>,
  frame: { x: number; y: number; width: number; height: number }
): Float32Array {
  const out = new Float32Array(frame.width * frame.height * 4);
  const ordered = Object.values(layers).sort((left, right) => left.order - right.order);
  for (const layer of ordered) {
    if (!layer.visible) continue;
    const raster = rasters[layer.id];
    const bounds = layer.presentationBounds ?? layer.pos;
    if (bounds.width !== raster.width || bounds.height !== raster.height || !Number.isInteger(bounds.x + bounds.y)) {
      throw new Error(`flat oracle models only 1:1 integer placement (layer ${layer.id})`);
    }
    const globalAlpha = layer.opacity * (layer.fillOpacity ?? 1);
    for (let y = 0; y < raster.height; y += 1) {
      for (let x = 0; x < raster.width; x += 1) {
        const docX = bounds.x + x;
        const docY = bounds.y + y;
        if (docX < frame.x || docY < frame.y || docX >= frame.x + frame.width || docY >= frame.y + frame.height)
          continue;
        const s = (y * raster.width + x) * 4;
        const d = ((docY - frame.y) * frame.width + (docX - frame.x)) * 4;
        const keep = 1 - raster.pixels[s + 3] * globalAlpha;
        for (let channel = 0; channel < 4; channel += 1) {
          out[d + channel] = raster.pixels[s + channel] * globalAlpha + out[d + channel] * keep;
        }
      }
    }
  }
  return out;
}
