/**
 * PEWORK-1026: the face-detection worker message contract and its in-process runner (ADR 0009, "Worker route").
 *
 * Messages are pure, structured-clone-safe data. The main thread posts a `FaceWorkerRequest` (the raster's buffer can
 * be transferred); the worker answers with exactly one `FaceWorkerResponse` echoing the request token and document
 * fingerprint, so the session can drop a late answer. `runFaceWorkerRequest` is the whole worker body: a real worker
 * file only needs `onmessage = async (e) => postMessage(await runFaceWorkerRequest(e.data, detector))`. It is not
 * created in this slice; tests and the session run the same function in process.
 *
 * Both directions are parsed with closed key lists and own-data-property reads; nothing here throws.
 */
import { isRasterSelectionSizeWithinBudget } from '../../../../util/selection-mask.ts';
import {
  MAX_FACES,
  type DetectorRaster,
  type DocumentFingerprint,
  type FaceDetector,
  type FaceDetectorOptions,
} from './types.ts';

export const FACE_WORKER_PROTOCOL = 1;
const MAX_ID_LENGTH = 256;

export type FaceWorkerRequest = Readonly<{
  type: 'face-detect';
  protocol: typeof FACE_WORKER_PROTOCOL;
  token: number;
  fingerprint: DocumentFingerprint;
  raster: DetectorRaster;
  options: FaceDetectorOptions;
}>;

export type FaceWorkerErrorCode = 'bad-request' | 'detector-failed';

export type FaceWorkerResponse =
  | Readonly<{
      type: 'face-detect-result';
      protocol: typeof FACE_WORKER_PROTOCOL;
      token: number;
      fingerprint: DocumentFingerprint;
      /** Raw detector output, still untrusted: the session validates it. */
      output: unknown;
    }>
  | Readonly<{
      type: 'face-detect-error';
      protocol: typeof FACE_WORKER_PROTOCOL;
      token: number | null;
      fingerprint: DocumentFingerprint | null;
      code: FaceWorkerErrorCode;
    }>;

/** Read a plain object with exactly `keys` as own data properties, once each. Null on anything else. */
export function readExactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const own = Reflect.ownKeys(value);
    if (own.length !== keys.length || own.some((key) => typeof key !== 'string' || !keys.includes(key))) return null;
    const record: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) return null;
      record[key] = descriptor.value;
    }
    return record;
  } catch {
    return null;
  }
}

const isToken = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH;

/** Parse a fingerprint into a fresh frozen copy, or null. */
export function parseFingerprint(value: unknown): DocumentFingerprint | null {
  const record = readExactRecord(value, ['documentId', 'layerId', 'revision']);
  if (!record) return null;
  const { documentId, layerId, revision } = record;
  if (!isId(documentId) || !isId(layerId)) return null;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return null;
  return Object.freeze({ documentId, layerId, revision });
}

export const fingerprintsEqual = (a: DocumentFingerprint, b: DocumentFingerprint): boolean =>
  a.documentId === b.documentId && a.layerId === b.layerId && a.revision === b.revision;

export function parseDetectorRaster(value: unknown): DetectorRaster | null {
  const record = readExactRecord(value, ['width', 'height', 'data']);
  if (!record) return null;
  const { width, height, data } = record;
  if (typeof width !== 'number' || typeof height !== 'number' || width <= 0 || height <= 0) return null;
  if (!isRasterSelectionSizeWithinBudget(width, height)) return null;
  if (!(data instanceof Uint8ClampedArray) || data.length !== width * height * 4) return null;
  return Object.freeze({ width, height, data });
}

export function parseFaceWorkerRequest(value: unknown): FaceWorkerRequest | null {
  const record = readExactRecord(value, ['type', 'protocol', 'token', 'fingerprint', 'raster', 'options']);
  if (!record || record.type !== 'face-detect' || record.protocol !== FACE_WORKER_PROTOCOL) return null;
  if (!isToken(record.token)) return null;
  const fingerprint = parseFingerprint(record.fingerprint);
  const raster = parseDetectorRaster(record.raster);
  const options = readExactRecord(record.options, ['maxFaces']);
  if (!fingerprint || !raster || !options) return null;
  const { maxFaces } = options;
  if (typeof maxFaces !== 'number' || !Number.isSafeInteger(maxFaces) || maxFaces < 1 || maxFaces > MAX_FACES) {
    return null;
  }
  return Object.freeze({
    type: 'face-detect',
    protocol: FACE_WORKER_PROTOCOL,
    token: record.token,
    fingerprint,
    raster,
    options: Object.freeze({ maxFaces }),
  });
}

export function parseFaceWorkerResponse(value: unknown): FaceWorkerResponse | null {
  const result = readExactRecord(value, ['type', 'protocol', 'token', 'fingerprint', 'output']);
  if (result && result.type === 'face-detect-result' && result.protocol === FACE_WORKER_PROTOCOL) {
    const fingerprint = parseFingerprint(result.fingerprint);
    if (!isToken(result.token) || !fingerprint) return null;
    return Object.freeze({
      type: 'face-detect-result',
      protocol: FACE_WORKER_PROTOCOL,
      token: result.token,
      fingerprint,
      output: result.output,
    });
  }
  const error = readExactRecord(value, ['type', 'protocol', 'token', 'fingerprint', 'code']);
  if (error && error.type === 'face-detect-error' && error.protocol === FACE_WORKER_PROTOCOL) {
    const token = error.token === null ? null : isToken(error.token) ? error.token : undefined;
    const fingerprint = error.fingerprint === null ? null : parseFingerprint(error.fingerprint);
    if (token === undefined || (error.fingerprint !== null && !fingerprint)) return null;
    if (error.code !== 'bad-request' && error.code !== 'detector-failed') return null;
    return Object.freeze({
      type: 'face-detect-error',
      protocol: FACE_WORKER_PROTOCOL,
      token,
      fingerprint,
      code: error.code,
    });
  }
  return null;
}

/**
 * The worker body: parse the request, run the detector once, answer once. Never rejects: a malformed request is
 * `bad-request` (the detector is not called), a throwing or rejecting detector is `detector-failed`.
 */
export async function runFaceWorkerRequest(message: unknown, detector: FaceDetector): Promise<FaceWorkerResponse> {
  const request = parseFaceWorkerRequest(message);
  if (!request) {
    return Object.freeze({
      type: 'face-detect-error',
      protocol: FACE_WORKER_PROTOCOL,
      token: null,
      fingerprint: null,
      code: 'bad-request',
    });
  }
  try {
    const output: unknown = await detector.detect(request.raster, request.options);
    return Object.freeze({
      type: 'face-detect-result',
      protocol: FACE_WORKER_PROTOCOL,
      token: request.token,
      fingerprint: request.fingerprint,
      output,
    });
  } catch {
    return Object.freeze({
      type: 'face-detect-error',
      protocol: FACE_WORKER_PROTOCOL,
      token: request.token,
      fingerprint: request.fingerprint,
      code: 'detector-failed',
    });
  }
}
