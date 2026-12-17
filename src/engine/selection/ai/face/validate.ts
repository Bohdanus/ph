/**
 * PEWORK-1026: strict validation of untrusted detector output (ADR 0009, "Detector contract").
 *
 * `validateDetectorOutput` reads the raw output of a `FaceDetector` exactly once per property (through own data
 * property descriptors, so no getter runs and a throwing proxy is refused as `malformed`), never throws, never repairs
 * and never passes an unknown key through. A key outside the closed lists below (an embedding, a name, an age, a
 * blendshape, anything) refuses the WHOLE output as `unexpected-key`: a detector that emits it is misconfigured, and
 * dropping the key silently would hide that. The returned faces carry only the closed `ValidatedFace` keys.
 *
 * Phases: transform (`bad-transform`), then the cap (`too-many-faces`, checked on the length before any element is
 * read), then per face shape and numbers (`malformed`, `unexpected-key`, `wrong-landmark-count`, `nonfinite`,
 * `out-of-range`), then per face geometry of the 36-point oval (`degenerate-oval`, `self-intersecting-oval`). Every
 * face is checked and reported (one problem per face, its first).
 *
 * Schema problems (`malformed`, `unexpected-key`, `too-many-faces`, `wrong-landmark-count`, `nonfinite`) mean the
 * detector or adapter is broken: any one refuses the WHOLE output. Per-face problems of a well-formed face
 * (`out-of-range`, `degenerate-oval`, `self-intersecting-oval`) only make that face unusable: it is returned in
 * `unusable` (the policy excludes it as `unusable-outline`), never repaired, and the other faces stay usable.
 * Policy exclusions (tiny, low confidence, off-image, ambiguous) are decided in policy.ts.
 */
import type { Point } from '../../../../contexts/general-types.ts';
import { FACE_OVAL_INDICES } from './face-oval.ts';
import { boundsOf, clipPolygonToRect, isSimplePolygon, signedArea } from './geometry.ts';
import { checkDetectorInputTransform, rasterToDocument } from './transform.ts';
import {
  FACE_MESH_LANDMARK_COUNT,
  LANDMARK_MARGIN,
  MAX_FACES,
  MIN_OVAL_AREA_RASTER_PX2,
  type Box,
  type DetectorInputTransform,
  type FaceRefusal,
  type FaceRefusalCode,
  type FaceResult,
  type ValidatedFace,
} from './types.ts';

const CANDIDATE_KEYS = ['landmarks', 'confidence', 'box'] as const;
const POINT_REQUIRED = ['x', 'y'] as const;
const POINT_OPTIONAL = ['z'] as const;
const BOX_KEYS = ['x', 'y', 'width', 'height'] as const;

/** Internal control flow only: every `Refused` is caught inside `validateDetectorOutput`. */
class Refused {
  readonly code: FaceRefusalCode;
  readonly detail: string;
  constructor(code: FaceRefusalCode, detail: string) {
    this.code = code;
    this.detail = detail;
  }
}

const clip = (text: string): string => (text.length > 64 ? `${text.slice(0, 61)}...` : text);

function keyName(key: string | symbol): string {
  return typeof key === 'symbol' ? 'symbol' : clip(JSON.stringify(key));
}

/** Read one own data property, once. Accessors, missing keys and throwing proxies are refused. */
function readOwn(target: object, key: string | number, where: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Refused('malformed', `${where}: missing ${key}`);
  return descriptor.value;
}

function requirePlainObject(value: unknown, where: string): object {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Refused('malformed', `${where}: object`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Refused('malformed', `${where}: plain object`);
  return value;
}

/** Refuse any own key outside `required` + `optional`; refuse a missing required key. */
function requireKeys(target: object, required: readonly string[], optional: readonly string[], where: string): void {
  for (const key of Reflect.ownKeys(target)) {
    if (typeof key === 'symbol' || (!required.includes(key) && !optional.includes(key))) {
      throw new Refused('unexpected-key', `${where}: ${keyName(key)}`);
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(target, key)) throw new Refused('malformed', `${where}: missing ${key}`);
  }
}

/** An ordinary array with exactly its index keys and `length`; returns the length (read once). */
function requireArray(
  value: unknown,
  where: string,
  limit?: Readonly<{ cap: number } | { exact: number }>
): { array: object; length: number } {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
    throw new Refused('malformed', `${where}: array`);
  }
  const length = readOwn(value, 'length', where);
  if (typeof length !== 'number' || !Number.isSafeInteger(length)) throw new Refused('malformed', `${where}: length`);
  // Limits are checked on the length alone, before the keys of a huge array are enumerated.
  if (limit && 'cap' in limit && length > limit.cap) throw new Refused('too-many-faces', `${length} > ${limit.cap}`);
  if (limit && 'exact' in limit && length !== limit.exact) {
    throw new Refused('wrong-landmark-count', `${where}: ${length} != ${limit.exact}`);
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length !== length + 1) {
    const extra = keys.find((key) => key !== 'length' && !(typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key)));
    throw new Refused(extra === undefined ? 'malformed' : 'unexpected-key', `${where}: ${keyName(extra ?? 'hole')}`);
  }
  return { array: value, length };
}

function requireNumber(value: unknown, where: string): number {
  if (typeof value !== 'number') throw new Refused('malformed', `${where}: number`);
  if (!Number.isFinite(value)) throw new Refused('nonfinite', where);
  return value;
}

/**
 * A finite coordinate. Out of [-margin, 1 + margin] is a per-face problem: it is recorded in `outOfRange` and reading
 * continues, so a schema problem later in the same face (a NaN, an extra key) still refuses the whole output.
 */
function requireCoordinate(value: unknown, where: string, outOfRange: string[]): number {
  const number = requireNumber(value, where);
  if (number < -LANDMARK_MARGIN || number > 1 + LANDMARK_MARGIN) outOfRange.push(where);
  return number;
}

type RawFace = { landmarks: Point[]; confidence: number; box: Box };

function readFace(value: unknown, where: string): RawFace {
  const face = requirePlainObject(value, where);
  requireKeys(face, CANDIDATE_KEYS, [], where);
  const landmarksValue = readOwn(face, 'landmarks', where);
  const confidenceValue = readOwn(face, 'confidence', where);
  const boxValue = readOwn(face, 'box', where);

  const { array, length } = requireArray(landmarksValue, `${where}.landmarks`, { exact: FACE_MESH_LANDMARK_COUNT });
  const outOfRange: string[] = [];
  const landmarks: Point[] = [];
  for (let i = 0; i < length; i += 1) {
    const at = `${where}.landmarks[${i}]`;
    const point = requirePlainObject(readOwn(array, i, at), at);
    requireKeys(point, POINT_REQUIRED, POINT_OPTIONAL, at);
    const x = requireCoordinate(readOwn(point, 'x', at), `${at}.x`, outOfRange);
    const y = requireCoordinate(readOwn(point, 'y', at), `${at}.y`, outOfRange);
    // z (relative depth) is allowed and checked, then dropped: the oval is 2D.
    if (Object.hasOwn(point, 'z')) requireNumber(readOwn(point, 'z', at), `${at}.z`);
    landmarks.push({ x, y });
  }

  const confidence = requireNumber(confidenceValue, `${where}.confidence`);
  if (confidence < 0 || confidence > 1) outOfRange.push(`${where}.confidence`);

  const boxObject = requirePlainObject(boxValue, `${where}.box`);
  requireKeys(boxObject, BOX_KEYS, [], `${where}.box`);
  const box = {
    x: requireCoordinate(readOwn(boxObject, 'x', `${where}.box`), `${where}.box.x`, outOfRange),
    y: requireCoordinate(readOwn(boxObject, 'y', `${where}.box`), `${where}.box.y`, outOfRange),
    width: requireNumber(readOwn(boxObject, 'width', `${where}.box`), `${where}.box.width`),
    height: requireNumber(readOwn(boxObject, 'height', `${where}.box`), `${where}.box.height`),
  };
  const maxExtent = 1 + 2 * LANDMARK_MARGIN;
  if (!(box.width > 0) || !(box.height > 0) || box.width > maxExtent || box.height > maxExtent) {
    outOfRange.push(`${where}.box size`);
  }
  if (outOfRange.length > 0) throw new Refused('out-of-range', outOfRange[0]!);
  return { landmarks, confidence, box };
}

function freezePoint(point: Point): Readonly<Point> {
  return Object.freeze({ x: point.x, y: point.y });
}

function freezeBox(box: Box): Box {
  return Object.freeze({ x: box.x, y: box.y, width: box.width, height: box.height });
}

function buildFace(raw: RawFace, index: number, transform: DetectorInputTransform): ValidatedFace {
  const { rasterWidth, rasterHeight, documentWidth, documentHeight } = transform;
  const rasterOval = FACE_OVAL_INDICES.map((i) => {
    const point = raw.landmarks[i]!;
    return { x: point.x * rasterWidth, y: point.y * rasterHeight };
  });
  for (let i = 0; i < rasterOval.length; i += 1) {
    const a = rasterOval[i]!;
    const b = rasterOval[(i + 1) % rasterOval.length]!;
    if (a.x === b.x && a.y === b.y) throw new Refused('degenerate-oval', `face ${index}: repeated oval point ${i}`);
  }
  if (Math.abs(signedArea(rasterOval)) < MIN_OVAL_AREA_RASTER_PX2) {
    throw new Refused('degenerate-oval', `face ${index}: oval area`);
  }
  const oval = rasterOval.map((point) => rasterToDocument(point, transform));
  // The orientation map is affine and invertible, so simplicity is the same in either space; test where it is used.
  if (!isSimplePolygon(oval)) throw new Refused('self-intersecting-oval', `face ${index}`);

  const rasterBounds = boundsOf(rasterOval);
  const ovalArea = Math.abs(signedArea(oval));
  const visibleArea = Math.abs(signedArea(clipPolygonToRect(oval, 0, 0, documentWidth, documentHeight)));
  const boxCorners = [
    { x: raw.box.x, y: raw.box.y },
    { x: raw.box.x + raw.box.width, y: raw.box.y },
    { x: raw.box.x + raw.box.width, y: raw.box.y + raw.box.height },
    { x: raw.box.x, y: raw.box.y + raw.box.height },
  ].map((corner) => rasterToDocument({ x: corner.x * rasterWidth, y: corner.y * rasterHeight }, transform));

  return Object.freeze({
    index,
    oval: Object.freeze(oval.map(freezePoint)),
    confidence: raw.confidence,
    detectorBox: freezeBox(boundsOf(boxCorners)),
    ovalBounds: freezeBox(boundsOf(oval)),
    rasterMinSide: Math.min(rasterBounds.width, rasterBounds.height),
    visibleFraction: Math.min(1, Math.max(0, visibleArea / ovalArea)),
  });
}

const refusal = (code: FaceRefusalCode, faceIndex: number | null, detail: string): FaceRefusal =>
  Object.freeze({ code, faceIndex, detail });

/**
 * Per-face problems with an otherwise well-formed face: the face is reported as unusable (the policy excludes it as
 * `unusable-outline`) and the other faces stay usable. The outline is never repaired.
 */
const PER_FACE_CODES: ReadonlySet<FaceRefusalCode> = new Set([
  'out-of-range',
  'degenerate-oval',
  'self-intersecting-oval',
]);

/** Accepted faces plus the faces whose outline is unusable (with the reason, never repaired). */
export type ValidatedDetectorOutput = Readonly<{ faces: readonly ValidatedFace[]; unusable: readonly FaceRefusal[] }>;

/** Validate raw detector output against the raster transform it was produced under. Never throws. */
export function validateDetectorOutput(
  output: unknown,
  transform: DetectorInputTransform
): FaceResult<ValidatedDetectorOutput> {
  const transformProblem = checkDetectorInputTransform(transform);
  if (transformProblem !== null) {
    return Object.freeze({ ok: false, refusals: Object.freeze([refusal('bad-transform', null, transformProblem)]) });
  }

  let faces: { array: object; length: number };
  try {
    faces = requireArray(output, 'output', { cap: MAX_FACES });
  } catch (error) {
    const reason = error instanceof Refused ? error : new Refused('malformed', 'output unreadable');
    return Object.freeze({ ok: false, refusals: Object.freeze([refusal(reason.code, null, reason.detail)]) });
  }

  const refusals: FaceRefusal[] = [];
  const unusable: FaceRefusal[] = [];
  const accepted: ValidatedFace[] = [];
  for (let index = 0; index < faces.length; index += 1) {
    try {
      const raw = readFace(readOwn(faces.array, index, `face ${index}`), `face ${index}`);
      accepted.push(buildFace(raw, index, transform));
    } catch (error) {
      const reason = error instanceof Refused ? error : new Refused('malformed', `face ${index}: unreadable`);
      (PER_FACE_CODES.has(reason.code) ? unusable : refusals).push(refusal(reason.code, index, reason.detail));
    }
  }
  if (refusals.length > 0) return Object.freeze({ ok: false, refusals: Object.freeze(refusals) });
  return Object.freeze({
    ok: true,
    value: Object.freeze({ faces: Object.freeze(accepted), unusable: Object.freeze(unusable) }),
  });
}
