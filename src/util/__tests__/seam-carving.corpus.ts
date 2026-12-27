/** PEWORK-1380. Synthetic 32 × 16 inputs shared by the CPU tests and the native capture kit. */
import { carveSeams, skinProtectWeight, type SeamImage, type SeamOptions } from '../seam-carving.ts';

type Pixel = readonly [number, number, number, number];
const grey: Pixel = [96, 96, 96, 255];
const black: Pixel = [0, 0, 0, 255];
const white: Pixel = [255, 255, 255, 255];
export const subject: Pixel = [0, 255, 0, 255];
export const line: Pixel = [255, 255, 0, 255];
export const warm: Pixel = [200, 150, 120, 255];

function raster(color: (x: number, y: number) => Pixel): SeamImage {
  const data = new Uint8Array(32 * 16 * 4);
  for (let i = 0; i < 32 * 16; i++) data.set(color(i % 32, Math.floor(i / 32)), i * 4);
  return { width: 32, height: 16, data };
}

function mask(weight: (x: number, y: number) => number) {
  return Uint8Array.from({ length: 32 * 16 }, (_, i) => weight(i % 32, Math.floor(i / 32)));
}

const island = (x: number, y: number) => x >= 2 && x < 8 && y >= 4 && y < 12;
const markers = raster((x, y) => {
  if (x === 0 && y < 5) return [255, 0, 0, 255];
  if (x === 31 && y >= 9) return [0, 0, 255, 255];
  if (x === 14) return line;
  return island(x, y) ? subject : grey;
});

// The flat path has one mask sample. The other crosses a black/white edge on every row.
const contrast = raster((x) => {
  if (x === 1) return subject;
  if (x === 18) return line;
  return x === 17 ? black : x === 19 ? white : grey;
});
function corridor(level: number) {
  return mask((x, y) => {
    if (x === 1) return y === 7 ? level : 0;
    return x === 18 ? 0 : 255;
  });
}

// Identical pigment, different context: a schematic face and two plain swatches. The one-pixel gap at x=6 reveals axis order.
const portrait = raster((x, y) => {
  if (x >= 7 && x < 12 && y < 6) return warm;
  if (x >= 6) return grey;
  if (y === 2 && (x === 1 || x === 4)) return black;
  if (y === 4 && x >= 2 && x <= 3) return black;
  return y < 6 || y >= 10 ? warm : grey;
});

function hidden(rgb: number) {
  return raster((x) => {
    if (x === 1 || x === 3) return [rgb, 0, 255 - rgb, 0];
    if (x === 2) return [0, 255, 0, 128];
    return grey;
  });
}

// At x=2 the neighbors are transparent and opaque blue. Premultiplication makes
// that join cost 510 per row (in units of 255), regardless of the hidden red/blue.
// At x=18 the 432-unit black/grey join wins. Straight RGB would favor x=2 for blue.
function interior(rgb: number) {
  const source = raster((x) => {
    if (x === 1) return [rgb, 0, 255 - rgb, 0];
    if (x === 2) return subject;
    if (x === 3) return [0, 0, 255, 255];
    if (x === 17) return black;
    if (x === 18) return line;
    if (x === 19) return [144, 144, 144, 255];
    return grey;
  });
  const protect = mask((x) => (x === 2 || x === 18 ? 0 : 255));
  return { count: 1, source, options: { protect } };
}

type Fixture = { count: number; source: SeamImage; options: SeamOptions };
export const corpus = {
  bare: { count: 8, source: markers, options: {} },
  island: { count: 8, source: markers, options: { protect: mask((x, y) => (island(x, y) ? 255 : 0)) } },
  barrier: { count: 8, source: markers, options: { protect: mask((_, y) => (y === 7 ? 255 : 0)) } },
  free: { count: 1, source: contrast, options: { protect: corridor(0) } },
  soft: { count: 1, source: contrast, options: { protect: corridor(64) } },
  below: { count: 1, source: contrast, options: { protect: corridor(95) } },
  above: { count: 1, source: contrast, options: { protect: corridor(96) } },
  hard: { count: 1, source: contrast, options: { protect: corridor(255) } },
  face: { count: 8, source: portrait, options: {} },
  skin: { count: 8, source: portrait, options: { protectWeight: skinProtectWeight } },
  blue: { count: 1, source: hidden(0), options: {} },
  innerBlue: interior(0),
  innerRed: interior(255),
  red: { count: 1, source: hidden(255), options: {} },
} satisfies Record<string, Fixture>;

export function scaleBothWays() {
  const { source, options } = corpus.skin;
  const narrow = (image: SeamImage) => carveSeams(image, 8, options).image;
  const shorten = (image: SeamImage) => carveSeams(image, 4, { ...options, axis: 'horizontal' }).image;
  return { widthFirst: shorten(narrow(source)), heightFirst: narrow(shorten(source)) };
}
