/**
 * PEWORK-1025: CANDIDATE model sets, recorded as inert data (ADR 0008). NOT ADMITTED. NOT DOWNLOADABLE.
 *
 * These are the two models the owner named for Face Selection (PEWORK-1026) and Background Selection (PEWORK-158).
 * They are here so the disclosure and the planner can be checked against real figures, and nothing more:
 *
 * - `status: 'candidate-not-admitted'`: `planFirstUse` blocks them with `not-admitted`, cached or not;
 * - every URL is a source-of-record string with `fetchable: false`, and no production host is allowlisted;
 * - the weights' bytes and SHA-256 are the owner's candidate figures (17 Dec 2026), not re-measured here;
 * - the runtime files are NOT chosen: they are listed with unknown size and digest on a reserved `.invalid` host, so
 *   the totals cannot be mistaken for the first-use download (weights alone are not the total);
 * - licenses were not reviewed in this slice (`reviewedOn` is empty), so `admission()` says needs-review as well.
 *
 * Validate with production options (no allowlist, no test fixtures); the result is `blocked`.
 */

const UNREVIEWED_RUNTIME_LICENSE = {
  spdx: 'unknown',
  commercialUse: 'unknown',
  weightsOrigin: '',
  trainingData: 'unknown',
  reviewedOn: '',
} as const;

/** MediaPipe Face Landmarker, float16 version 1 (the pinned `1`, never `latest`). Outlines a face; no identity. */
export const FACE_LANDMARKER_CANDIDATE = Object.freeze({
  schema: 1,
  family: 'face-landmarker',
  version: 'float16-1',
  status: 'candidate-not-admitted',
  displayName: 'Face Selection model',
  purpose: 'Finds facial landmarks to outline a face on this device.',
  provider: 'Google MediaPipe',
  backend: 'wasm-cpu',
  assets: Object.freeze([
    Object.freeze({
      id: 'face-landmarker-weights',
      role: 'weights',
      file: 'face_landmarker.task',
      version: '1',
      url: 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
      fetchable: false,
      bytes: 3_758_596,
      sha256: '64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff',
      license: Object.freeze({
        spdx: 'unknown',
        commercialUse: 'unknown',
        weightsOrigin: 'https://storage.googleapis.com/mediapipe-models/face_landmarker/',
        trainingData: 'unknown',
        reviewedOn: '',
      }),
    }),
    Object.freeze({
      id: 'mediapipe-vision-runtime',
      role: 'runtime',
      file: 'vision_wasm_internal.wasm',
      version: 'not-chosen',
      url: 'https://runtime-not-chosen.invalid/mediapipe-tasks-vision/not-chosen/vision_wasm_internal.wasm',
      fetchable: false,
      bytes: null,
      sha256: null,
      license: Object.freeze({ ...UNREVIEWED_RUNTIME_LICENSE }),
    }),
  ]),
});

/** U2-Netp (the small U-2-Net), ONNX. Background = 255 - foreground alpha; there is no separate background model. */
export const U2NETP_CANDIDATE = Object.freeze({
  schema: 1,
  family: 'u2netp',
  version: 'onnx-1',
  status: 'candidate-not-admitted',
  displayName: 'Background Selection model',
  purpose: 'Finds the main subject so the editor can select everything around it.',
  provider: 'U-2-Net authors',
  backend: 'wasm-cpu',
  assets: Object.freeze([
    Object.freeze({
      id: 'u2netp-weights',
      role: 'weights',
      file: 'u2netp.onnx',
      version: 'v0.0.0',
      // Source of record to be confirmed by the device-check card; the digest and size are the owner's figures.
      url: 'https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx',
      fetchable: false,
      bytes: 4_574_861,
      sha256: '309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8',
      license: Object.freeze({
        spdx: 'Apache-2.0',
        commercialUse: 'yes',
        weightsOrigin: 'https://github.com/xuebinqin/U-2-Net',
        trainingData: 'unknown',
        reviewedOn: '',
      }),
    }),
    Object.freeze({
      id: 'onnxruntime-web-runtime',
      role: 'runtime',
      file: 'ort-wasm-simd.wasm',
      version: 'not-chosen',
      url: 'https://runtime-not-chosen.invalid/onnxruntime-web/not-chosen/ort-wasm-simd.wasm',
      fetchable: false,
      bytes: null,
      sha256: null,
      license: Object.freeze({ ...UNREVIEWED_RUNTIME_LICENSE }),
    }),
  ]),
});

export const CANDIDATE_MODEL_SETS = Object.freeze([FACE_LANDMARKER_CANDIDATE, U2NETP_CANDIDATE]);
