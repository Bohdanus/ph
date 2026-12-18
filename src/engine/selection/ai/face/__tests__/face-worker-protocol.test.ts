import { describe, expect, it } from 'vitest';
import type { FaceDetector } from '../types.ts';
import {
  FACE_WORKER_PROTOCOL,
  parseFaceWorkerRequest,
  parseFaceWorkerResponse,
  parseFingerprint,
  runFaceWorkerRequest,
} from '../worker-protocol.ts';
import { SCENES } from './face-fixtures.ts';

const fingerprint = { documentId: 'doc-1', layerId: 'layer-1', revision: 7 };
const request = () => ({
  type: 'face-detect',
  protocol: FACE_WORKER_PROTOCOL,
  token: 3,
  fingerprint: { ...fingerprint },
  raster: { width: 4, height: 2, data: new Uint8ClampedArray(4 * 2 * 4) },
  options: { maxFaces: 8 },
});

function recordingDetector(answer: () => Promise<unknown>) {
  const calls: unknown[] = [];
  const detector: FaceDetector = {
    detect(raster, options) {
      calls.push({ width: raster.width, height: raster.height, options });
      return answer();
    },
  };
  return { detector, calls };
}

describe('face worker protocol', () => {
  it('runs the detector once and echoes the token and fingerprint with the raw output', async () => {
    const output = SCENES.single();
    const { detector, calls } = recordingDetector(() => Promise.resolve(output));
    const response = await runFaceWorkerRequest(request(), detector);
    expect(calls).toEqual([{ width: 4, height: 2, options: { maxFaces: 8 } }]);
    expect(response).toEqual({
      type: 'face-detect-result',
      protocol: FACE_WORKER_PROTOCOL,
      token: 3,
      fingerprint,
      output,
    });
    // A fresh plain copy (structuredClone under jsdom yields another realm's Object.prototype; a real worker does not).
    expect(parseFaceWorkerResponse({ ...response, fingerprint: { ...fingerprint } })).toEqual(response);
  });

  it('answers bad-request without calling the detector for any malformed request', async () => {
    const bad: unknown[] = [
      null,
      { ...request(), extra: 1 },
      { ...request(), type: 'other' },
      { ...request(), protocol: 2 },
      { ...request(), token: 0 },
      { ...request(), token: 1.5 },
      { ...request(), fingerprint: { ...fingerprint, revision: -1 } },
      { ...request(), fingerprint: { ...fingerprint, documentId: '' } },
      { ...request(), fingerprint: { ...fingerprint, name: 'x' } },
      { ...request(), raster: { width: 4, height: 2, data: new Uint8ClampedArray(7) } },
      { ...request(), raster: { width: 4, height: 2, data: new Uint8Array(32) } },
      { ...request(), raster: { width: 5000, height: 5000, data: new Uint8ClampedArray(4) } },
      { ...request(), options: { maxFaces: 9 } },
      { ...request(), options: { maxFaces: 1, outputFaceBlendshapes: true } },
    ];
    for (const message of bad) {
      const { detector, calls } = recordingDetector(() => Promise.resolve([]));
      expect(await runFaceWorkerRequest(message, detector)).toEqual({
        type: 'face-detect-error',
        protocol: FACE_WORKER_PROTOCOL,
        token: null,
        fingerprint: null,
        code: 'bad-request',
      });
      expect(calls).toHaveLength(0);
    }
    expect(parseFaceWorkerRequest(request())).not.toBeNull();
  });

  it('answers detector-failed for a throwing or rejecting detector', async () => {
    const throwing: FaceDetector = {
      detect() {
        throw new Error('sync');
      },
    };
    const rejecting: FaceDetector = { detect: () => Promise.reject(new Error('async')) };
    for (const detector of [throwing, rejecting]) {
      expect(await runFaceWorkerRequest(request(), detector)).toEqual({
        type: 'face-detect-error',
        protocol: FACE_WORKER_PROTOCOL,
        token: 3,
        fingerprint,
        code: 'detector-failed',
      });
    }
  });

  it('parses responses with closed key lists', () => {
    const ok = { type: 'face-detect-result', protocol: 1, token: 2, fingerprint, output: [] };
    expect(parseFaceWorkerResponse(ok)).toEqual(ok);
    expect(parseFaceWorkerResponse({ ...ok, identity: 'x' })).toBeNull();
    expect(parseFaceWorkerResponse({ ...ok, token: -1 })).toBeNull();
    expect(parseFaceWorkerResponse({ ...ok, protocol: 2 })).toBeNull();
    const error = { type: 'face-detect-error', protocol: 1, token: null, fingerprint: null, code: 'bad-request' };
    expect(parseFaceWorkerResponse(error)).toEqual(error);
    expect(parseFaceWorkerResponse({ ...error, code: 'other' })).toBeNull();
    expect(parseFaceWorkerResponse({ ...error, fingerprint: { documentId: 'x' } })).toBeNull();
    expect(parseFingerprint(fingerprint)).toEqual(fingerprint);
    expect(Object.isFrozen(parseFingerprint(fingerprint))).toBe(true);
    expect(parseFingerprint({ ...fingerprint, documentId: 'x'.repeat(257) })).toBeNull();
    let reads = 0;
    const getter = Object.defineProperty({ layerId: 'l', revision: 1 }, 'documentId', {
      enumerable: true,
      get: () => {
        reads += 1;
        return 'd';
      },
    });
    expect(parseFingerprint(getter)).toBeNull();
    expect(reads).toBe(0);
  });
});
