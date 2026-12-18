import { describe, expect, it } from 'vitest';
import type { Point } from '../../../../../contexts/general-types.ts';
import { FACE_OVAL_INDICES } from '../face-oval.ts';
import { boundsOf, boxIoU, isSimplePolygon, segmentsIntersect } from '../geometry.ts';
import { selectFaceCandidates } from '../policy.ts';
import { checkDetectorInputTransform, documentToRaster, normalizedToDocument } from '../transform.ts';
import { validateDetectorOutput, type ValidatedDetectorOutput } from '../validate.ts';
import type { DetectorInputTransform, ExifOrientation, FaceRefusalCode, FaceResult } from '../types.ts';
import { oracleCoverage } from './coverage-oracle.ts';
import { identityTransform, meshFromOval, prng, syntheticFace, syntheticFaceInDocument } from './face-fixtures.ts';

const T100 = identityTransform(100, 100);
const ORIENTATIONS: readonly ExifOrientation[] = [1, 2, 3, 4, 5, 6, 7, 8];
const make = () => syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 });

const codes = (result: FaceResult<unknown>): [FaceRefusalCode, number | null][] => {
  expect(result.ok).toBe(false);
  return result.ok ? [] : result.refusals.map((entry) => [entry.code, entry.faceIndex]);
};

const unusableCodes = (result: FaceResult<ValidatedDetectorOutput>): [FaceRefusalCode, number | null][] => {
  expect(result.ok).toBe(true);
  return result.ok ? result.value.unusable.map((entry) => [entry.code, entry.faceIndex]) : [];
};

/** An own data property, even for a name like `__proto__` (a literal would set the prototype instead). */
function withOwn(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

/** 36 points around the rectangle, nine per side, clockwise from the top-left corner: long axis-aligned runs. */
function rectangleOval(x0: number, y0: number, x1: number, y1: number): Point[] {
  const at = (i: number) => i / 9;
  return [
    ...Array.from({ length: 9 }, (_, i) => ({ x: x0 + (x1 - x0) * at(i), y: y0 })),
    ...Array.from({ length: 9 }, (_, i) => ({ x: x1, y: y0 + (y1 - y0) * at(i) })),
    ...Array.from({ length: 9 }, (_, i) => ({ x: x1 - (x1 - x0) * at(i), y: y1 })),
    ...Array.from({ length: 9 }, (_, i) => ({ x: x0, y: y1 - (y1 - y0) * at(i) })),
  ];
}

describe('detector output validation: values at the edges', () => {
  it('accepts a confidence of exactly 0 and exactly 1 (the adapter handoff reports 1 for a passed face)', () => {
    const zero = syntheticFace({ cx: 0.3, cy: 0.5, rx: 0.1, ry: 0.15 }, 0);
    const one = syntheticFace({ cx: 0.7, cy: 0.5, rx: 0.1, ry: 0.15 }, 1);
    const result = validateDetectorOutput([zero, one], T100);
    expect(result.ok && result.value.unusable).toEqual([]);
    expect(result.ok && result.value.faces.map((face) => face.confidence)).toEqual([0, 1]);
  });

  it('applies the box size limits to the height exactly as to the width', () => {
    const flat = make();
    flat.box.height = 0;
    const negative = make();
    negative.box.height = -0.1;
    const tall = make();
    tall.box.height = 2.0000001; // over 1 + 2 x margin
    const widest = make();
    widest.box = { x: -0.5, y: -0.5, width: 2, height: 2 }; // exactly the maximum extent
    const result = validateDetectorOutput([flat, negative, tall, widest], T100);
    expect(unusableCodes(result)).toEqual([
      ['out-of-range', 0],
      ['out-of-range', 1],
      ['out-of-range', 2],
    ]);
    expect(result.ok && result.value.faces.map((face) => face.index)).toEqual([3]);
  });

  it('never lets NaN, Infinity, negative or huge numbers reach the geometry', () => {
    const nanConfidence = make();
    nanConfidence.confidence = Number.NaN;
    const infiniteBox = make();
    infiniteBox.box.width = Infinity;
    const negativeInfinity = make();
    negativeInfinity.landmarks[FACE_OVAL_INDICES[5]!]!.x = -Infinity;
    expect(codes(validateDetectorOutput([nanConfidence, infiniteBox, negativeInfinity], T100))).toEqual([
      ['nonfinite', 0],
      ['nonfinite', 1],
      ['nonfinite', 2],
    ]);
    // Finite but absurd or negative: only that face is unusable, and nothing absurd leaves the validator.
    const huge = make();
    huge.landmarks[FACE_OVAL_INDICES[5]!]!.y = 1e308;
    const negative = make();
    negative.box.width = -0.2;
    const negativeConfidence = make();
    negativeConfidence.confidence = -0.01;
    const good = make();
    const result = validateDetectorOutput([huge, negative, negativeConfidence, good], T100);
    expect(unusableCodes(result)).toEqual([
      ['out-of-range', 0],
      ['out-of-range', 1],
      ['out-of-range', 2],
    ]);
    if (!result.ok) return;
    for (const face of result.value.faces) {
      for (const point of face.oval) expect(Number.isFinite(point.x) && Number.isFinite(point.y)).toBe(true);
      expect(Number.isFinite(face.visibleFraction) && Number.isFinite(face.rasterMinSide)).toBe(true);
    }
  });

  it('refuses every wrong landmark count from the length, and a landmark list that is not an array', () => {
    for (const length of [0, 1, 477, 479, 480, 956]) {
      const face = make();
      face.landmarks = Array.from({ length }, () => ({ x: 0.5, y: 0.5 }));
      expect(codes(validateDetectorOutput([face], T100)), `length ${length}`).toEqual([['wrong-landmark-count', 0]]);
    }
    const arrayLike = make() as unknown as Record<string, unknown>;
    arrayLike.landmarks = Object.assign({ length: 478 }, Object.fromEntries(make().landmarks.map((p, i) => [i, p])));
    expect(codes(validateDetectorOutput([arrayLike], T100))).toEqual([['malformed', 0]]);
  });

  it('marks two coincident, non-neighbouring oval points as a self-touching outline, never repaired', () => {
    const face = make();
    face.landmarks[FACE_OVAL_INDICES[20]!] = { ...face.landmarks[FACE_OVAL_INDICES[3]!]! };
    const result = validateDetectorOutput([face, make()], T100);
    expect(unusableCodes(result)).toEqual([['self-intersecting-oval', 0]]);
    expect(result.ok && result.value.faces.map((entry) => entry.index)).toEqual([1]);
  });

  it('accepts an oval made of axis-aligned runs: collinear points and shared x or y are not degenerate', () => {
    const oval = rectangleOval(0.3, 0.2, 0.7, 0.8);
    const face = { landmarks: meshFromOval(oval), confidence: 0.9, box: { x: 0.3, y: 0.2, width: 0.4, height: 0.6 } };
    const result = validateDetectorOutput([face], T100);
    expect(unusableCodes(result)).toEqual([]);
    expect(result.ok && result.value.faces).toHaveLength(1);
    if (!result.ok) return;
    expect(result.value.faces[0]!.ovalBounds.width).toBeCloseTo(40, 9);
    expect(result.value.faces[0]!.visibleFraction).toBe(1);
  });
});

describe('detector output validation: prototype-pollution keys and nested extra keys', () => {
  it('refuses __proto__, constructor and prototype as own keys at every level, and pollutes nothing', () => {
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const onFace = make();
      withOwn(onFace, key, { polluted: true });
      const onPoint = make();
      withOwn(onPoint.landmarks[7]!, key, { polluted: true });
      const onBox = make();
      withOwn(onBox.box, key, { polluted: true });
      const onLandmarks = make();
      withOwn(onLandmarks.landmarks, key, { polluted: true });
      const onList = [make()];
      withOwn(onList, key, { polluted: true });
      expect(codes(validateDetectorOutput([onFace], T100)), `${key} on a face`).toEqual([['unexpected-key', 0]]);
      expect(codes(validateDetectorOutput([onPoint], T100)), `${key} on a landmark`).toEqual([['unexpected-key', 0]]);
      expect(codes(validateDetectorOutput([onBox], T100)), `${key} on a box`).toEqual([['unexpected-key', 0]]);
      expect(codes(validateDetectorOutput([onLandmarks], T100)), `${key} on the landmark list`).toEqual([
        ['unexpected-key', 0],
      ]);
      expect(codes(validateDetectorOutput(onList, T100)), `${key} on the face list`).toEqual([
        ['unexpected-key', null],
      ]);
    }
    // The same through JSON, which creates a real own `__proto__` key.
    const parsed = JSON.parse(
      JSON.stringify(make()).replace('{"landmarks"', '{"__proto__":{"polluted":true},"landmarks"')
    );
    expect(codes(validateDetectorOutput([parsed], T100))).toEqual([['unexpected-key', 0]]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });

  it('refuses an array where an object is required, an Array subclass, and an index-like extra key', () => {
    expect(codes(validateDetectorOutput([[]], T100))).toEqual([['malformed', 0]]);
    const pointArray = make();
    (pointArray.landmarks as unknown[])[4] = [0.5, 0.5];
    expect(codes(validateDetectorOutput([pointArray], T100))).toEqual([['malformed', 0]]);
    class FaceList extends Array<unknown> {}
    expect(codes(validateDetectorOutput(FaceList.from([make()]), T100))).toEqual([['malformed', null]]);
    const leading = [make()];
    withOwn(leading, '01', 1); // looks like an index, is not one
    expect(codes(validateDetectorOutput(leading, T100))).toEqual([['unexpected-key', null]]);
  });

  it('refuses an attribute key on the landmark list itself and a non-numeric z', () => {
    const list = make();
    withOwn(list.landmarks, 'age', 33);
    expect(codes(validateDetectorOutput([list], T100))).toEqual([['unexpected-key', 0]]);
    const depth = make();
    (depth.landmarks[3] as Record<string, unknown>).z = '0.1';
    expect(codes(validateDetectorOutput([depth], T100))).toEqual([['malformed', 0]]);
  });
});

describe('visible fraction and the document rectangle', () => {
  it('measures the visible fraction against the document in every EXIF orientation (mirrored ones included)', () => {
    // The detector always walks the oval in the published (clockwise) order in ITS raster, so a mirrored
    // orientation hands the document a counter-clockwise oval: the fraction must not depend on the winding.
    for (const orientation of ORIENTATIONS) {
      const transform: DetectorInputTransform = {
        documentWidth: 400,
        documentHeight: 300,
        crop: { x: 40, y: 30, width: 300, height: 240 },
        orientation,
        rasterWidth: 192,
        rasterHeight: 256,
      };
      const candidate = syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.28 });
      const result = validateDetectorOutput([candidate], transform);
      expect(result.ok, `orientation ${orientation}`).toBe(true);
      if (!result.ok) continue;
      expect(result.value.faces[0]!.visibleFraction, `orientation ${orientation}`).toBeCloseTo(1, 9);
      expect(selectFaceCandidates(result.value.faces, 192, 256, result.value.unusable).kind).toBe('preview');
    }
  });

  it('keeps the visible fraction inside [0, 1] for ovals of every size and position in every orientation', () => {
    const random = prng(1026);
    for (let trial = 0; trial < 400; trial += 1) {
      const orientation = ORIENTATIONS[trial % 8]!;
      const transform: DetectorInputTransform = {
        documentWidth: 300,
        documentHeight: 200,
        crop: { x: 0, y: 0, width: 300, height: 200 },
        orientation,
        rasterWidth: 150,
        rasterHeight: 150,
      };
      const candidate = syntheticFace({
        cx: 0.2 + random() * 0.6,
        cy: 0.2 + random() * 0.6,
        rx: 0.05 + random() * 0.3,
        ry: 0.05 + random() * 0.3,
      });
      const result = validateDetectorOutput([candidate], transform);
      if (!result.ok) continue;
      for (const face of result.value.faces) {
        expect(face.visibleFraction).toBeGreaterThanOrEqual(0);
        expect(face.visibleFraction).toBeLessThanOrEqual(1);
      }
    }
  });

  it('clips to the document rectangle (not its transpose) on a non-square document', () => {
    const transform = identityTransform(200, 100);
    const { candidate, docOval } = syntheticFaceInDocument({ cx: 190, cy: 50, rx: 30, ry: 40 }, transform);
    const covered = oracleCoverage(docOval, 200, 100).reduce((sum, value) => sum + value, 0);
    let twice = 0;
    docOval.forEach((p, i) => {
      const q = docOval[(i + 1) % docOval.length]!;
      twice += p.x * q.y - q.x * p.y;
    });
    const result = validateDetectorOutput([candidate], transform);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const fraction = result.value.faces[0]!.visibleFraction;
    expect(fraction).toBeCloseTo(covered / (Math.abs(twice) / 2), 9);
    expect(fraction).toBeGreaterThan(0.5);
    expect(fraction).toBeLessThan(0.9);
  });

  it('measures against the document, not the crop: an oval spilling out of the crop is still fully visible', () => {
    const transform: DetectorInputTransform = {
      documentWidth: 400,
      documentHeight: 300,
      crop: { x: 100, y: 100, width: 100, height: 100 },
      orientation: 1,
      rasterWidth: 100,
      rasterHeight: 100,
    };
    const { candidate } = syntheticFaceInDocument({ cx: 200, cy: 150, rx: 40, ry: 50 }, transform);
    const result = validateDetectorOutput([candidate], transform);
    expect(result.ok && result.value.faces[0]!.visibleFraction).toBeCloseTo(1, 9);
  });

  it('maps the detector box to document space through crop, orientation and resize', () => {
    for (const orientation of ORIENTATIONS) {
      const transform: DetectorInputTransform = {
        documentWidth: 400,
        documentHeight: 300,
        crop: { x: 40, y: 30, width: 300, height: 240 },
        orientation,
        rasterWidth: 192,
        rasterHeight: 256,
      };
      const { candidate } = syntheticFaceInDocument({ cx: 190, cy: 150, rx: 60, ry: 80 }, transform);
      candidate.box = { x: 0.1, y: 0.05, width: 0.8, height: 0.9 }; // deliberately not the oval's bounds
      const { x, y, width, height } = candidate.box as Record<string, number>;
      const corners = [
        { x: x!, y: y! },
        { x: x! + width!, y: y! },
        { x: x! + width!, y: y! + height! },
        { x: x!, y: y! + height! },
      ].map((corner) => normalizedToDocument(corner, transform));
      const expected = boundsOf(corners);
      const result = validateDetectorOutput([candidate], transform);
      expect(result.ok, `orientation ${orientation}`).toBe(true);
      if (!result.ok) continue;
      const box = result.value.faces[0]!.detectorBox;
      expect(box.x, `o${orientation} x`).toBeCloseTo(expected.x, 9);
      expect(box.y, `o${orientation} y`).toBeCloseTo(expected.y, 9);
      expect(box.width, `o${orientation} w`).toBeCloseTo(expected.width, 9);
      expect(box.height, `o${orientation} h`).toBeCloseTo(expected.height, 9);
    }
  });
});

describe('transform check and geometry helpers: edges the existing tests do not reach', () => {
  const good: DetectorInputTransform = {
    documentWidth: 10,
    documentHeight: 10,
    crop: { x: 0, y: 0, width: 10, height: 10 },
    orientation: 1,
    rasterWidth: 10,
    rasterHeight: 10,
  };

  it('refuses a zero or over-budget height or raster, and a crop that leaves the document at the top or bottom', () => {
    const bad: DetectorInputTransform[] = [
      { ...good, documentHeight: 0 },
      { ...good, rasterWidth: 0 },
      { ...good, rasterHeight: 0 },
      { ...good, rasterWidth: 5000, rasterHeight: 5000 },
      { ...good, crop: { x: 0, y: -1, width: 5, height: 5 } },
      { ...good, crop: { x: 0, y: 5, width: 5, height: 6 } },
      { ...good, crop: { x: 0, y: 0, width: 5, height: 0 } },
      { ...good, crop: { x: 0.5, y: 0, width: 5, height: 5 } },
      { ...good, documentWidth: Number.NaN },
      { ...good, orientation: 1.5 as 1 },
    ];
    bad.forEach((transform, i) => expect(checkDetectorInputTransform(transform), `case ${i}`).not.toBeNull());
    expect(checkDetectorInputTransform({ ...good, crop: { x: 5, y: 5, width: 5, height: 5 } })).toBeNull();
  });

  it('maps normalized detector coordinates through the exact inverse of the forward contract', () => {
    for (const orientation of ORIENTATIONS) {
      const transform: DetectorInputTransform = {
        ...good,
        documentWidth: 400,
        documentHeight: 300,
        crop: { x: 40, y: 30, width: 300, height: 240 },
        orientation,
        rasterWidth: 192,
        rasterHeight: 256,
      };
      const normalized = { x: 0.25, y: 0.75 };
      const back = documentToRaster(normalizedToDocument(normalized, transform), transform);
      expect(back.x, `o${orientation}`).toBeCloseTo(normalized.x * 192, 9);
      expect(back.y, `o${orientation}`).toBeCloseTo(normalized.y * 256, 9);
    }
  });

  it('treats boxes that are apart in both axes as disjoint (IoU 0), not as overlapping', () => {
    const a = { x: 0, y: 0, width: 10, height: 10 };
    expect(boxIoU(a, { x: 20, y: 20, width: 10, height: 10 })).toBe(0);
    expect(boxIoU(a, { x: -20, y: 30, width: 10, height: 10 })).toBe(0);
    expect(boxIoU(a, { x: 0, y: 0, width: 10, height: 10 })).toBe(1);
    expect(boxIoU({ x: 0, y: 0, width: 0, height: 0 }, { x: 0, y: 0, width: 0, height: 0 })).toBe(0);
  });

  it('segmentsIntersect: crossing, touching and collinear cases, vertical runs included', () => {
    const p = (x: number, y: number): Point => ({ x, y });
    expect(segmentsIntersect(p(0, 0), p(4, 4), p(0, 4), p(4, 0))).toBe(true); // proper cross
    expect(segmentsIntersect(p(0, 0), p(4, 0), p(2, 0), p(2, 3))).toBe(true); // T junction
    expect(segmentsIntersect(p(0, 0), p(4, 0), p(4, 0), p(6, 3))).toBe(true); // shared end point
    expect(segmentsIntersect(p(0, 0), p(4, 0), p(2, 0), p(6, 0))).toBe(true); // collinear overlap
    expect(segmentsIntersect(p(0, 0), p(4, 0), p(4, 0), p(6, 0))).toBe(true); // collinear, touching
    expect(segmentsIntersect(p(0, 0), p(4, 0), p(5, 0), p(6, 0))).toBe(false); // collinear, apart
    expect(segmentsIntersect(p(3, 0), p(3, 4), p(3, 6), p(3, 9))).toBe(false); // collinear vertical, apart
    expect(segmentsIntersect(p(0, 0), p(4, 0), p(0, 1), p(4, 1))).toBe(false); // parallel
  });

  it('isSimplePolygon: rectangles with collinear runs are simple; touching, folded and crossing outlines are not', () => {
    const p = (x: number, y: number): Point => ({ x, y });
    expect(isSimplePolygon(rectangleOval(0, 0, 9, 9))).toBe(true);
    expect(isSimplePolygon([p(0, 0), p(4, 0), p(4, 4), p(0, 4)])).toBe(true);
    expect(isSimplePolygon([p(0, 0), p(4, 4), p(4, 0), p(0, 4)])).toBe(false); // bow tie
    expect(isSimplePolygon([p(0, 0), p(6, 0), p(6, 6), p(3, 0), p(0, 6)])).toBe(false); // vertex on an edge
    expect(isSimplePolygon([p(0, 0), p(6, 0), p(3, 0), p(3, 5)])).toBe(false); // spike folded back on itself
    expect(isSimplePolygon([p(0, 0), p(1, 1)])).toBe(false);
  });
});
