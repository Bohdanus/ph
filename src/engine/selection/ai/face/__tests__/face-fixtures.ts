/**
 * SYNTHETIC TEST DATA for PEWORK-1026. Nothing here is a real photo, a real face or real model output: every "face" is
 * an ellipse sampled at 36 points placed at the FACEMESH_FACE_OVAL indices of an otherwise made-up 478-point mesh.
 */
import type { Point } from '../../../../../contexts/general-types.ts';
import { FACE_OVAL_INDICES } from '../face-oval.ts';
import { documentToRaster } from '../transform.ts';
import { FACE_MESH_LANDMARK_COUNT, type DetectorInputTransform, type ExifOrientation } from '../types.ts';

/** An ellipse; units are whatever the caller uses (normalized raster or document pixels). */
export type Ellipse = { cx: number; cy: number; rx: number; ry: number };

/** 36 points on the ellipse, starting at the top and walking towards +x (the published oval order's direction). */
export function ellipsePoints(e: Ellipse): Point[] {
  return Array.from({ length: 36 }, (_, k) => {
    const theta = -Math.PI / 2 + (2 * Math.PI * k) / 36;
    return { x: e.cx + e.rx * Math.cos(theta), y: e.cy + e.ry * Math.sin(theta) };
  });
}

export type RawLandmark = { x: number; y: number; z?: number };
export type RawCandidate = { landmarks: RawLandmark[]; confidence: number; box: Record<string, number> };

/** A synthetic 478-point mesh whose oval indices carry `oval` (normalized) and whose other points sit inside it. */
export function meshFromOval(oval: readonly Point[]): RawLandmark[] {
  const cx = oval.reduce((sum, p) => sum + p.x, 0) / oval.length;
  const cy = oval.reduce((sum, p) => sum + p.y, 0) / oval.length;
  const mesh: RawLandmark[] = Array.from({ length: FACE_MESH_LANDMARK_COUNT }, (_, i) => {
    const source = oval[i % oval.length]!;
    const t = 0.2 + 0.6 * (((i * 37) % 97) / 97); // deterministic, strictly inside
    return { x: cx + (source.x - cx) * t, y: cy + (source.y - cy) * t, z: 0 };
  });
  FACE_OVAL_INDICES.forEach((meshIndex, k) => {
    mesh[meshIndex] = { x: oval[k]!.x, y: oval[k]!.y, z: 0 };
  });
  return mesh;
}

function boxOf(points: readonly Point[]): Record<string, number> {
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** A synthetic candidate from a normalized ellipse. */
export function syntheticFace(e: Ellipse, confidence = 0.95): RawCandidate {
  const oval = ellipsePoints(e);
  return { landmarks: meshFromOval(oval), confidence, box: boxOf(oval) };
}

/**
 * A synthetic candidate for a face drawn in DOCUMENT pixels, as a detector would report it after seeing the raster
 * made by `transform` (the forward contract), normalized to the raster.
 */
export function syntheticFaceInDocument(e: Ellipse, transform: DetectorInputTransform, confidence = 0.95) {
  const docOval = ellipsePoints(e);
  const normalized = docOval.map((p) => {
    const r = documentToRaster(p, transform);
    return { x: r.x / transform.rasterWidth, y: r.y / transform.rasterHeight };
  });
  return { candidate: { landmarks: meshFromOval(normalized), confidence, box: boxOf(normalized) }, docOval };
}

export const identityTransform = (width: number, height: number): DetectorInputTransform => ({
  documentWidth: width,
  documentHeight: height,
  crop: { x: 0, y: 0, width, height },
  orientation: 1,
  rasterWidth: width,
  rasterHeight: height,
});

/** Labelled synthetic scenes, normalized to a square raster. */
export const SCENES = {
  single: () => [syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.28 })],
  twoApart: () => [
    syntheticFace({ cx: 0.25, cy: 0.5, rx: 0.12, ry: 0.16 }, 0.8),
    syntheticFace({ cx: 0.75, cy: 0.5, rx: 0.12, ry: 0.16 }, 0.9),
  ],
  overlapping: () => [
    syntheticFace({ cx: 0.45, cy: 0.5, rx: 0.15, ry: 0.2 }, 0.9),
    syntheticFace({ cx: 0.55, cy: 0.5, rx: 0.15, ry: 0.2 }, 0.9),
  ],
  /** A face 10 raster pixels wide on a 100-pixel raster: under the 20-pixel floor. */
  tiny: () => [syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.05, ry: 0.06 })],
  /** Occlusion in the PoC is reported by the detector as low confidence. */
  occluded: () => [syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.28 }, 0.3)],
  /** About a quarter of the oval inside the image: off-image. */
  mostlyOff: () => [syntheticFace({ cx: 1.05, cy: 1.05, rx: 0.2, ry: 0.2 })],
  /** Partly off the image but mostly inside: usable, clipped to the document. */
  partlyOff: () => [syntheticFace({ cx: 0.85, cy: 0.5, rx: 0.2, ry: 0.25 })],
  none: () => [],
} as const;

/** A seeded PRNG (mulberry32) for property tests. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Grid = { width: number; height: number; data: number[] };

const transpose = (g: Grid): Grid => {
  const data: number[] = new Array<number>(g.width * g.height);
  for (let y = 0; y < g.height; y += 1)
    for (let x = 0; x < g.width; x += 1) data[x * g.height + y] = g.data[y * g.width + x]!;
  return { width: g.height, height: g.width, data };
};
const flipH = (g: Grid): Grid => {
  const data = g.data.slice();
  for (let y = 0; y < g.height; y += 1)
    for (let x = 0; x < g.width; x += 1) data[y * g.width + x] = g.data[y * g.width + (g.width - 1 - x)]!;
  return { ...g, data };
};
const flipV = (g: Grid): Grid => {
  const data = g.data.slice();
  for (let y = 0; y < g.height; y += 1)
    for (let x = 0; x < g.width; x += 1) data[y * g.width + x] = g.data[(g.height - 1 - y) * g.width + x]!;
  return { ...g, data };
};

/**
 * INDEPENDENT pixel oracle for the input contract: crop a one-channel document grid, orient it by composing pixel
 * permutations (EXIF 2 = flipH, 3 = flipH+flipV, 4 = flipV, 5 = transpose, 6 = transpose+flipH,
 * 7 = transpose+flipH+flipV, 8 = transpose+flipV) and upscale by an integer factor (nearest).
 */
export function orientGrid(
  doc: Grid,
  crop: { x: number; y: number; width: number; height: number },
  orientation: ExifOrientation,
  scale: number
): Grid {
  let g: Grid = { width: crop.width, height: crop.height, data: [] };
  for (let y = 0; y < crop.height; y += 1)
    for (let x = 0; x < crop.width; x += 1) g.data.push(doc.data[(crop.y + y) * doc.width + crop.x + x]!);
  const steps: Record<ExifOrientation, ((grid: Grid) => Grid)[]> = {
    1: [],
    2: [flipH],
    3: [flipH, flipV],
    4: [flipV],
    5: [transpose],
    6: [transpose, flipH],
    7: [transpose, flipH, flipV],
    8: [transpose, flipV],
  };
  for (const op of steps[orientation]) g = op(g);
  const out: Grid = { width: g.width * scale, height: g.height * scale, data: [] };
  for (let y = 0; y < out.height; y += 1)
    for (let x = 0; x < out.width; x += 1)
      out.data.push(g.data[Math.floor(y / scale) * g.width + Math.floor(x / scale)]!);
  return out;
}
