import { describe, expect, expectTypeOf, it } from 'vitest';
import { FACE_OVAL_INDICES } from '../face-oval.ts';
import { validateDetectorOutput, type ValidatedDetectorOutput } from '../validate.ts';
import {
  MAX_FACES,
  type DetectorInputTransform,
  type FaceRefusalCode,
  type FaceResult,
  type ValidatedFace,
} from '../types.ts';
import { ellipsePoints, identityTransform, SCENES, syntheticFace, syntheticFaceInDocument } from './face-fixtures.ts';

const T100 = identityTransform(100, 100);

const codes = (result: FaceResult<unknown>): [FaceRefusalCode, number | null][] => {
  expect(result.ok).toBe(false);
  return result.ok ? [] : result.refusals.map((entry) => [entry.code, entry.faceIndex]);
};

const unusableCodes = (result: FaceResult<ValidatedDetectorOutput>): [FaceRefusalCode, number | null][] => {
  expect(result.ok).toBe(true);
  return result.ok ? result.value.unusable.map((entry) => [entry.code, entry.faceIndex]) : [];
};

/** A face whose landmark list has 3,000,000 entries. */
function make3e6() {
  const face = syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 });
  const landmarks = new Array<(typeof face.landmarks)[number]>(3_000_000).fill({ x: 0.5, y: 0.5 });
  return { ...face, landmarks };
}

const VALIDATED_KEYS = ['confidence', 'detectorBox', 'index', 'oval', 'ovalBounds', 'rasterMinSide', 'visibleFraction'];
const IDENTITY_OR_ATTRIBUTE_KEYS = [
  'embedding',
  'descriptor',
  'identity',
  'name',
  'personId',
  'age',
  'gender',
  'emotion',
  'expression',
  'blendshapes',
  'faceBlendshapes',
  'facialTransformationMatrixes',
];

function allKeys(value: unknown, into = new Set<string>()): Set<string> {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      into.add(key);
      allKeys((value as Record<string, unknown>)[key], into);
    }
  }
  return into;
}

describe('detector output validation: accepted output', () => {
  it('returns frozen faces with exactly the closed key list and the oval in published order', () => {
    const result = validateDetectorOutput(SCENES.single(), T100);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.faces).toHaveLength(1);
    expect(result.value.unusable).toEqual([]);
    const face = result.value.faces[0]!;
    expect(Object.keys(face).sort()).toEqual(VALIDATED_KEYS);
    expect(Object.isFrozen(result.value)).toBe(true);
    expect(Object.isFrozen(result.value.faces)).toBe(true);
    expect(Object.isFrozen(face)).toBe(true);
    expect(Object.isFrozen(face.oval)).toBe(true);
    const expected = ellipsePoints({ cx: 50, cy: 50, rx: 20, ry: 28 });
    face.oval.forEach((p, k) => {
      expect(p.x).toBeCloseTo(expected[k]!.x, 9);
      expect(p.y).toBeCloseTo(expected[k]!.y, 9);
    });
    expect(face.ovalBounds.width).toBeCloseTo(40, 9);
    expect(face.ovalBounds.height).toBeCloseTo(56, 9);
    expect(face.rasterMinSide).toBeCloseTo(40, 9);
    expect(face.visibleFraction).toBe(1);
    expect(face.confidence).toBe(0.95);
  });

  it('pins the validated face type to its closed key list (no identity or attribute field can be added silently)', () => {
    expectTypeOf<keyof ValidatedFace>().toEqualTypeOf<
      'index' | 'oval' | 'confidence' | 'detectorBox' | 'ovalBounds' | 'rasterMinSide' | 'visibleFraction'
    >();
  });

  it('accepts an empty output, a cap-sized output, and z coordinates (dropped)', () => {
    expect(validateDetectorOutput([], T100)).toEqual({ ok: true, value: { faces: [], unusable: [] } });
    const eight = Array.from({ length: MAX_FACES }, (_, i) =>
      syntheticFace({ cx: 0.06 + i * 0.12, cy: 0.5, rx: 0.05, ry: 0.07 })
    );
    const result = validateDetectorOutput(eight, T100);
    expect(result.ok).toBe(true);
    if (result.ok) expect(allKeys(result.value).has('z')).toBe(false);
  });

  it('maps landmarks back through crop, EXIF orientation and resize exactly', () => {
    for (const orientation of [1, 2, 3, 4, 5, 6, 7, 8] as const) {
      const transform: DetectorInputTransform = {
        documentWidth: 400,
        documentHeight: 300,
        crop: { x: 40, y: 30, width: 300, height: 240 },
        orientation,
        rasterWidth: 192,
        rasterHeight: 256,
      };
      const docEllipse = { cx: 190, cy: 150, rx: 60, ry: 80 };
      const { candidate, docOval } = syntheticFaceInDocument(docEllipse, transform);
      const result = validateDetectorOutput([candidate], transform);
      expect(result.ok, `orientation ${orientation}`).toBe(true);
      if (!result.ok) continue;
      result.value.faces[0]!.oval.forEach((p, k) => {
        expect(p.x).toBeCloseTo(docOval[k]!.x, 9);
        expect(p.y).toBeCloseTo(docOval[k]!.y, 9);
      });
    }
  });
});

describe('detector output validation: refusals', () => {
  it('refuses identity, attribute or any other extra key on a face, a landmark, a box or the list', () => {
    for (const key of IDENTITY_OR_ATTRIBUTE_KEYS) {
      const face = { ...syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 }), [key]: key === 'age' ? 33 : [0.1] };
      expect(codes(validateDetectorOutput([face], T100)), key).toEqual([['unexpected-key', 0]]);
    }
    const landmark = syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 });
    (landmark.landmarks[5] as Record<string, unknown>).visibility = 1;
    expect(codes(validateDetectorOutput([landmark], T100))).toEqual([['unexpected-key', 0]]);
    const box = syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 });
    box.box.label = 1;
    expect(codes(validateDetectorOutput([box], T100))).toEqual([['unexpected-key', 0]]);
    const list = Object.assign(SCENES.single(), { embeddings: [[0.1]] });
    expect(codes(validateDetectorOutput(list, T100))).toEqual([['unexpected-key', null]]);
    const symbol = { ...syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 }), [Symbol('id')]: 1 };
    expect(codes(validateDetectorOutput([symbol], T100))).toEqual([['unexpected-key', 0]]);
  });

  it('never runs a getter and refuses a throwing proxy, without throwing', () => {
    let reads = 0;
    const face = syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 });
    Object.defineProperty(face, 'confidence', {
      enumerable: true,
      get() {
        reads += 1;
        return 0.9;
      },
    });
    expect(codes(validateDetectorOutput([face], T100))).toEqual([['malformed', 0]]);
    expect(reads).toBe(0);
    const hostile = new Proxy([], {
      getOwnPropertyDescriptor() {
        throw new Error('hostile');
      },
    });
    expect(codes(validateDetectorOutput(hostile, T100))).toEqual([['malformed', null]]);
    expect(codes(validateDetectorOutput(null, T100))).toEqual([['malformed', null]]);
    expect(codes(validateDetectorOutput({ faces: [] }, T100))).toEqual([['malformed', null]]);
    expect(codes(validateDetectorOutput([null], T100))).toEqual([['malformed', 0]]);
    expect(codes(validateDetectorOutput([Object.create({ landmarks: [] })], T100))).toEqual([['malformed', 0]]);
    // A class instance with exactly the right own keys is still not a plain data object.
    class FaceRecord {
      landmarks: unknown;
      confidence: unknown;
      box: unknown;
      constructor(raw: Record<string, unknown>) {
        this.landmarks = raw.landmarks;
        this.confidence = raw.confidence;
        this.box = raw.box;
      }
    }
    const instance = new FaceRecord(syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 }));
    expect(codes(validateDetectorOutput([instance], T100))).toEqual([['malformed', 0]]);
  });

  it('refuses the whole output for schema problems: landmark count, non-finite or non-numeric values', () => {
    const make = () => syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 });
    const short = make();
    short.landmarks = short.landmarks.slice(0, 468);
    const nan = make();
    nan.landmarks[3]!.x = Number.NaN;
    const inf = make();
    inf.landmarks[3]!.y = Infinity;
    const text = make();
    (text.landmarks[3] as Record<string, unknown>).x = '0.5';
    const badZ = make();
    badZ.landmarks[3]!.z = Number.NaN;
    const farThenNaN = make(); // an out-of-range value does not hide a later schema problem
    farThenNaN.landmarks[3]!.x = 1.6;
    farThenNaN.landmarks[9]!.y = Number.NaN;
    const good = make();
    const sparse = make();
    sparse.landmarks = new Array<(typeof sparse.landmarks)[number]>(478);
    expect(codes(validateDetectorOutput([short, nan, inf, text, badZ, farThenNaN, good], T100))).toEqual([
      ['wrong-landmark-count', 0],
      ['nonfinite', 1],
      ['nonfinite', 2],
      ['malformed', 3],
      ['nonfinite', 4],
      ['nonfinite', 5],
    ]);
    expect(codes(validateDetectorOutput([sparse], T100))).toEqual([['malformed', 0]]);
  });

  it('checks the landmark count from the length alone, before enumerating a huge array', () => {
    const huge = make3e6();
    const started = performance.now();
    expect(codes(validateDetectorOutput([huge], T100))).toEqual([['wrong-landmark-count', 0]]);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('marks a face with out-of-range values unusable and keeps the other faces', () => {
    const make = () => syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 });
    const far = make();
    far.landmarks[3]!.x = 1.5000001;
    const edge = make();
    edge.landmarks[3]!.x = 1.5; // inside the margin: accepted (not an oval index)
    const confidence = make();
    confidence.confidence = 1.01;
    const flatBox = make();
    flatBox.box.width = 0;
    const wideBox = make();
    wideBox.box.width = 2.0000001; // over the maximum extent 1 + 2 x margin
    const widestBox = make();
    widestBox.box = { x: -0.5, y: -0.5, width: 2, height: 2 }; // exactly the maximum extent: accepted
    const result = validateDetectorOutput([far, edge, confidence, flatBox, wideBox, widestBox], T100);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.faces.map((face) => face.index)).toEqual([1, 5]);
    expect(unusableCodes(result)).toEqual([
      ['out-of-range', 0],
      ['out-of-range', 2],
      ['out-of-range', 3],
      ['out-of-range', 4],
    ]);
  });

  it('refuses more than MAX_FACES faces from the length alone, even for a huge sparse array', () => {
    const nine = Array.from({ length: MAX_FACES + 1 }, () => syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.1, ry: 0.1 }));
    expect(codes(validateDetectorOutput(nine, T100))).toEqual([['too-many-faces', null]]);
    const huge: unknown[] = [];
    huge.length = 1e9;
    expect(codes(validateDetectorOutput(huge, T100))).toEqual([['too-many-faces', null]]);
  });

  it('marks degenerate and self-intersecting ovals unusable, never repairs them, and keeps good faces', () => {
    const collapsed = syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 });
    for (const i of FACE_OVAL_INDICES) collapsed.landmarks[i] = { x: 0.5, y: 0.5, z: 0 };
    const repeated = syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 });
    repeated.landmarks[FACE_OVAL_INDICES[4]!] = { ...repeated.landmarks[FACE_OVAL_INDICES[3]!]! };
    const flat = syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.0001 }); // area (0.63) under 1 raster px^2 on 100 x 100
    const bowTie = syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 });
    const a = FACE_OVAL_INDICES[2]!;
    const b = FACE_OVAL_INDICES[20]!;
    [bowTie.landmarks[a], bowTie.landmarks[b]] = [bowTie.landmarks[b]!, bowTie.landmarks[a]!];
    const good = syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 });
    const result = validateDetectorOutput([collapsed, repeated, flat, bowTie, good], T100);
    expect(unusableCodes(result)).toEqual([
      ['degenerate-oval', 0],
      ['degenerate-oval', 1],
      ['degenerate-oval', 2],
      ['self-intersecting-oval', 3],
    ]);
    expect(result.ok && result.value.faces.map((face) => face.index)).toEqual([4]);
  });

  it('refuses a bad transform before reading the output', () => {
    expect(codes(validateDetectorOutput(SCENES.single(), { ...T100, orientation: 9 as 1 }))).toEqual([
      ['bad-transform', null],
    ]);
  });

  it('never emits an identity or attribute key anywhere in an accepted result', () => {
    const result = validateDetectorOutput([...SCENES.twoApart(), ...SCENES.partlyOff()], T100);
    expect(result.ok).toBe(true);
    const keys = allKeys(result);
    for (const key of IDENTITY_OR_ATTRIBUTE_KEYS) expect(keys.has(key)).toBe(false);
    expect([...keys].sort()).toEqual(
      ['ok', 'value', 'faces', 'unusable', ...VALIDATED_KEYS, 'x', 'y', 'width', 'height', '0', '1', '2']
        .concat(Array.from({ length: 36 }, (_, i) => String(i)))
        .filter((key, i, all) => all.indexOf(key) === i)
        .sort()
    );
  });
});
