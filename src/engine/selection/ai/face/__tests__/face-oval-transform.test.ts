import { describe, expect, it } from 'vitest';
import { FACE_OVAL_INDICES, FACE_OVAL_POINT_COUNT, isFaceOvalIndexListValid } from '../face-oval.ts';
import {
  checkDetectorInputTransform,
  documentToRaster,
  orientPoint,
  rasterToDocument,
  unorientPoint,
} from '../transform.ts';
import type { DetectorInputTransform, ExifOrientation } from '../types.ts';
import { orientGrid, prng } from './face-fixtures.ts';

/**
 * The published MediaPipe FACEMESH_FACE_OVAL connections (face_mesh_connections.py), copied as pairs, independent of
 * the ordered constant under test.
 */
const PUBLISHED_FACE_OVAL_EDGES: readonly (readonly [number, number])[] = [
  [10, 338],
  [338, 297],
  [297, 332],
  [332, 284],
  [284, 251],
  [251, 389],
  [389, 356],
  [356, 454],
  [454, 323],
  [323, 361],
  [361, 288],
  [288, 397],
  [397, 365],
  [365, 379],
  [379, 378],
  [378, 400],
  [400, 377],
  [377, 152],
  [152, 148],
  [148, 176],
  [176, 149],
  [149, 150],
  [150, 136],
  [136, 172],
  [172, 58],
  [58, 132],
  [132, 93],
  [93, 234],
  [234, 127],
  [127, 162],
  [162, 21],
  [21, 54],
  [54, 103],
  [103, 67],
  [67, 109],
  [109, 10],
];

const ORIENTATIONS: readonly ExifOrientation[] = [1, 2, 3, 4, 5, 6, 7, 8];

describe('face oval indices', () => {
  it('walks the published 36-edge loop exactly once', () => {
    expect(FACE_OVAL_INDICES).toHaveLength(FACE_OVAL_POINT_COUNT);
    expect(isFaceOvalIndexListValid(FACE_OVAL_INDICES)).toBe(true);
    const published = new Set(PUBLISHED_FACE_OVAL_EDGES.map(([a, b]) => `${Math.min(a, b)}-${Math.max(a, b)}`));
    expect(published.size).toBe(36);
    const walked = new Set<string>();
    for (let i = 0; i < FACE_OVAL_INDICES.length; i += 1) {
      const a = FACE_OVAL_INDICES[i]!;
      const b = FACE_OVAL_INDICES[(i + 1) % FACE_OVAL_INDICES.length]!;
      const key = `${Math.min(a, b)}-${Math.max(a, b)}`;
      expect(published.has(key), `edge ${key}`).toBe(true);
      walked.add(key);
    }
    expect(walked).toEqual(published);
    expect(FACE_OVAL_INDICES[0]).toBe(10); // forehead top
    expect(FACE_OVAL_INDICES[18]).toBe(152); // chin, half-way round
    expect(Object.isFrozen(FACE_OVAL_INDICES)).toBe(true);
  });

  it('rejects corrupted index tables', () => {
    expect(isFaceOvalIndexListValid(FACE_OVAL_INDICES.slice(1))).toBe(false);
    expect(isFaceOvalIndexListValid([...FACE_OVAL_INDICES.slice(1), 338])).toBe(false);
    expect(isFaceOvalIndexListValid([...FACE_OVAL_INDICES.slice(1), 478])).toBe(false);
    expect(isFaceOvalIndexListValid([...FACE_OVAL_INDICES.slice(1), 1.5])).toBe(false);
    expect(isFaceOvalIndexListValid([...FACE_OVAL_INDICES.slice(1), -1])).toBe(false);
  });
});

describe('detector input transform', () => {
  it('maps the corners of a 4 x 2 crop as hand-computed for every orientation', () => {
    // local (0, 0) and (1, 0) (a point on the top edge) for w = 4, h = 2.
    const expected: Record<ExifOrientation, [[number, number], [number, number]]> = {
      1: [
        [0, 0],
        [1, 0],
      ],
      2: [
        [4, 0],
        [3, 0],
      ],
      3: [
        [4, 2],
        [3, 2],
      ],
      4: [
        [0, 2],
        [1, 2],
      ],
      5: [
        [0, 0],
        [0, 1],
      ],
      6: [
        [2, 0],
        [2, 1],
      ],
      7: [
        [2, 4],
        [2, 3],
      ],
      8: [
        [0, 4],
        [0, 3],
      ],
    };
    for (const o of ORIENTATIONS) {
      const [a, b] = expected[o];
      expect(orientPoint({ x: 0, y: 0 }, 4, 2, o), `o${o} origin`).toEqual({ x: a[0], y: a[1] });
      expect(orientPoint({ x: 1, y: 0 }, 4, 2, o), `o${o} top edge`).toEqual({ x: b[0], y: b[1] });
      expect(unorientPoint({ x: a[0], y: a[1] }, 4, 2, o)).toEqual({ x: 0, y: 0 });
      expect(unorientPoint({ x: b[0], y: b[1] }, 4, 2, o)).toEqual({ x: 1, y: 0 });
    }
  });

  it('round-trips document -> raster -> document (property, 8 orientations x random crops and scales)', () => {
    const random = prng(1026);
    for (let trial = 0; trial < 4000; trial += 1) {
      const documentWidth = 1 + Math.floor(random() * 3000);
      const documentHeight = 1 + Math.floor(random() * 3000);
      const cx = Math.floor(random() * documentWidth);
      const cy = Math.floor(random() * documentHeight);
      const crop = {
        x: cx,
        y: cy,
        width: 1 + Math.floor(random() * (documentWidth - cx)),
        height: 1 + Math.floor(random() * (documentHeight - cy)),
      };
      const transform: DetectorInputTransform = {
        documentWidth,
        documentHeight,
        crop,
        orientation: ORIENTATIONS[trial % 8]!,
        rasterWidth: 1 + Math.floor(random() * 1024),
        rasterHeight: 1 + Math.floor(random() * 1024),
      };
      expect(checkDetectorInputTransform(transform)).toBeNull();
      const p = { x: crop.x + random() * crop.width, y: crop.y + random() * crop.height };
      const back = rasterToDocument(documentToRaster(p, transform), transform);
      expect(Math.abs(back.x - p.x)).toBeLessThan(1e-9 * Math.max(1, documentWidth));
      expect(Math.abs(back.y - p.y)).toBeLessThan(1e-9 * Math.max(1, documentHeight));
      const r = { x: random() * transform.rasterWidth, y: random() * transform.rasterHeight };
      const again = documentToRaster(rasterToDocument(r, transform), transform);
      expect(Math.abs(again.x - r.x)).toBeLessThan(1e-9 * transform.rasterWidth);
      expect(Math.abs(again.y - r.y)).toBeLessThan(1e-9 * transform.rasterHeight);
    }
  });

  it('agrees with an independent pixel-permutation oracle for every orientation, crop and 1x/2x scale', () => {
    const doc = { width: 7, height: 5, data: Array.from({ length: 35 }, () => 0) };
    const crop = { x: 1, y: 1, width: 5, height: 3 };
    for (const orientation of ORIENTATIONS) {
      for (const scale of [1, 2]) {
        for (let py = crop.y; py < crop.y + crop.height; py += 1) {
          for (let px = crop.x; px < crop.x + crop.width; px += 1) {
            const marked = { ...doc, data: doc.data.map((_, i) => (i === py * doc.width + px ? 1 : 0)) };
            const grid = orientGrid(marked, crop, orientation, scale);
            const hit = grid.data.indexOf(1);
            const rx = hit % grid.width;
            const ry = Math.floor(hit / grid.width);
            const transform: DetectorInputTransform = {
              documentWidth: doc.width,
              documentHeight: doc.height,
              crop,
              orientation,
              rasterWidth: grid.width,
              rasterHeight: grid.height,
            };
            // The marked block's centre in the raster maps back to the marked pixel's centre in the document.
            const centre = rasterToDocument({ x: rx + scale / 2, y: ry + scale / 2 }, transform);
            expect(centre.x, `o${orientation} s${scale} (${px},${py})`).toBeCloseTo(px + 0.5, 12);
            expect(centre.y, `o${orientation} s${scale} (${px},${py})`).toBeCloseTo(py + 0.5, 12);
          }
        }
      }
    }
  });

  it('refuses malformed transforms without throwing', () => {
    const good: DetectorInputTransform = {
      documentWidth: 10,
      documentHeight: 10,
      crop: { x: 0, y: 0, width: 10, height: 10 },
      orientation: 1,
      rasterWidth: 10,
      rasterHeight: 10,
    };
    expect(checkDetectorInputTransform(good)).toBeNull();
    const bad: unknown[] = [
      { ...good, documentWidth: 0 },
      { ...good, documentWidth: 5000, documentHeight: 5000 },
      { ...good, rasterWidth: 1.5 },
      { ...good, orientation: 9 },
      { ...good, orientation: 0 },
      { ...good, crop: { x: 1, y: 0, width: 10, height: 10 } },
      { ...good, crop: { x: -1, y: 0, width: 5, height: 5 } },
      { ...good, crop: null },
      { ...good, crop: { x: 0, y: 0, width: 0, height: 5 } },
    ];
    for (const transform of bad)
      expect(checkDetectorInputTransform(transform as DetectorInputTransform)).not.toBeNull();
    const hostile = new Proxy(good, {
      get() {
        throw new Error('hostile');
      },
    });
    expect(checkDetectorInputTransform(hostile)).toBe('unreadable');
  });
});
