/**
 * PEWORK-1026: Face Selection proof of concept, shared types and documented constants (ADR 0009).
 *
 * Face Selection outlines the visible face OVAL of a person in a still image from facial landmarks, on this device.
 * It is not identity, face recognition, attribute inference (age, gender, emotion, expression), camera capture, Face
 * Retouch, matting or subject segmentation. Nothing in these types can carry an embedding, a name or an attribute:
 * every record below is built from a closed key list (see `validate.ts`), and a detector that emits any other key is
 * refused as a whole.
 *
 * Coordinates. Document space is the document's pixel grid, origin top-left, y down, pixel (i, j) covering the unit
 * square [i, i + 1] x [j, j + 1]. Detector space is the upright raster the detector saw; MediaPipe-style landmarks are
 * normalized to it (x * rasterWidth, y * rasterHeight are detector pixel-edge coordinates). `transform.ts` maps between
 * the two exactly.
 */
import type { Point } from '../../../../contexts/general-types.ts';

/** Landmarks per face in the MediaPipe Face Landmarker mesh (468 face points + 10 iris points). */
export const FACE_MESH_LANDMARK_COUNT = 478;
/** Hard cap on faces in one detector output; the detector is asked for at most this many. More is refused. */
export const MAX_FACES = 8;
/**
 * Normalized landmark coordinates may lie this far outside [0, 1] (a face partly off the image is extrapolated by
 * MediaPipe). Beyond [-margin, 1 + margin] the output is refused as `out-of-range`.
 */
export const LANDMARK_MARGIN = 0.5;
/** Below this confidence a face is excluded as `low-confidence` (the PoC's stand-in for occlusion). */
export const MIN_CONFIDENCE = 0.5;
/** A face whose oval bounds have a shorter side under this many DETECTOR pixels is `tiny`. */
export const MIN_FACE_RASTER_PX = 20;
/** ...or under this fraction of the detector raster's shorter side. The larger of the two limits applies. */
export const MIN_FACE_FRACTION = 0.04;
/** A face with less than this fraction of its oval area inside the document is excluded as `off-image`. */
export const MIN_VISIBLE_FRACTION = 0.5;
/** Two usable faces whose document-space oval bounds overlap with IoU >= this value are `ambiguous`. */
export const AMBIGUOUS_IOU = 0.3;
/** Apply threshold: a pixel joins the binary selection when its 8-bit coverage is >= this value (i.e. >= ~50 %). */
export const APPLY_COVERAGE_THRESHOLD = 128;
/** An oval with absolute area below this many DETECTOR square pixels is `degenerate-oval`. */
export const MIN_OVAL_AREA_RASTER_PX2 = 1;

/** The only suggestion a manual result carries: use the manual selection tools. */
export const MANUAL_ALTERNATIVE = 'use-manual-selection-tools';
export type ManualAlternative = typeof MANUAL_ALTERNATIVE;

/** Inert key the model-access port receives; manifest data (size, digest) belongs to the consent slice. */
export const FACE_MODEL_KEY = 'face-landmarker-candidate';
/** The purpose line the owner fixed for the consent prompt. */
export const FACE_MODEL_PURPOSE = 'Finds facial landmarks to outline a face on this device.';

/** An axis-aligned rectangle in some coordinate space (x, y = top-left). */
export type Box = Readonly<{ x: number; y: number; width: number; height: number }>;

/**
 * The upright RGBA raster a detector sees (ImageData-like, row-major, 4 bytes per pixel, unpremultiplied).
 * It is produced from a document region by `DetectorInputTransform` (crop, then EXIF orientation, then resize).
 */
export type DetectorRaster = Readonly<{ width: number; height: number; data: Uint8ClampedArray }>;

/** EXIF orientation tag values. 1 = upright; see `transform.ts` for the exact maps. */
export type ExifOrientation = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

/**
 * How the detector raster was made from the document: the integer `crop` rectangle of the document (in document
 * pixels) is re-oriented by `orientation` (the EXIF meaning: the transform that makes the stored grid upright) and then
 * resized to `rasterWidth` x `rasterHeight`. The scale is derived, never free, so it cannot disagree with the sizes.
 */
export type DetectorInputTransform = Readonly<{
  documentWidth: number;
  documentHeight: number;
  crop: Box;
  orientation: ExifOrientation;
  rasterWidth: number;
  rasterHeight: number;
}>;

/** Options passed to a detector. */
export type FaceDetectorOptions = Readonly<{ maxFaces: number }>;

/**
 * The provider-neutral detector port. An adapter (MediaPipe Face Landmarker later; fakes in tests) runs local
 * still-image inference and resolves with its raw output, which is untrusted: `validateDetectorOutput` decides what
 * it means. The adapter must not request blendshapes, transformation matrices or any per-face attribute.
 *
 * Expected raw shape: an array of at most `maxFaces` objects with EXACTLY the keys
 * `{ landmarks, confidence, box }`: `landmarks` is an array of `FACE_MESH_LANDMARK_COUNT` points `{ x, y }` or
 * `{ x, y, z }` normalized to the raster; `confidence` is in [0, 1]; `box` is `{ x, y, width, height }` normalized.
 */
export interface FaceDetector {
  detect(raster: DetectorRaster, options: FaceDetectorOptions): Promise<unknown>;
}

/** What the model-access port (owned by the consent slice, PEWORK-1025) can answer. */
export type ModelAccessOutcome = 'ready' | 'denied' | 'cancelled' | 'unavailable';

/**
 * Injected model-access port. It shows the consent prompt when one is required and resolves when the model is ready
 * or will not be. Face Selection never fetches anything itself; with this port unresolved, nothing downloads.
 * `signal` aborts when the session no longer wants the answer (cancelled, superseded, stale): the port should close
 * the prompt it opened and must not start a download after it. A late answer is ignored by the session anyway.
 */
export interface FaceModelAccessPort {
  ensureModelReady(
    request: Readonly<{ modelKey: typeof FACE_MODEL_KEY; purpose: string }>,
    signal?: AbortSignal
  ): Promise<ModelAccessOutcome>;
}

/** Identifies what a detection is about. Any change makes an outstanding request or preview stale. */
export type DocumentFingerprint = Readonly<{ documentId: string; layerId: string; revision: number }>;

/**
 * A detector face after validation, in DOCUMENT space. Closed key list: nothing else, ever (see the type test).
 * `oval` is the 36-point FACEMESH_FACE_OVAL polygon in published order.
 */
export type ValidatedFace = Readonly<{
  /** Position in the detector output, for diagnostics and deterministic tie-breaking. */
  index: number;
  oval: readonly Readonly<Point>[];
  confidence: number;
  /** The detector's own box, mapped into document space (its four corners' bounds). */
  detectorBox: Box;
  /** Document-space bounds of `oval`. */
  ovalBounds: Box;
  /** Shorter side of the oval bounds, in detector pixels (the tiny rule's measure). */
  rasterMinSide: number;
  /** Fraction of the oval's area inside the document rect, in [0, 1]. */
  visibleFraction: number;
}>;

export type FaceRefusalCode =
  | 'malformed'
  | 'unexpected-key'
  | 'too-many-faces'
  | 'wrong-landmark-count'
  | 'nonfinite'
  | 'out-of-range'
  | 'degenerate-oval'
  | 'self-intersecting-oval'
  | 'bad-transform';

export type FaceRefusal = Readonly<{
  code: FaceRefusalCode;
  /** The detector-output face the refusal names, when there is one. */
  faceIndex: number | null;
  /** Human-readable detail for logs. Never parsed. */
  detail: string;
}>;

export type FaceResult<T> =
  Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; refusals: readonly FaceRefusal[] }>;

/** An 8-bit coverage mask positioned in document space (0 = outside, 255 = fully inside; fractions preserved). */
export type CoverageMask = Readonly<{ x: number; y: number; width: number; height: number; coverage: Uint8Array }>;
