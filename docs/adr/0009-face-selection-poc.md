# ADR 0009: Face Selection proof of concept (local face-oval preview, undoable apply)

- Status: **Proposed.** Proof of concept; not wired into the app. Revised after the independent review (see
  [Decisions taken in review](#decisions-taken-in-review)).
- Date: 2026-12-17
- Card: PEWORK-1026 (PE1026). Depends on the download-consent gate PEWORK-1025 (built concurrently under
  `src/engine/ai-models/`; this slice consumes it only through an injected port).
- Baseline: `main` at `d30cf08f1`
- Code: `src/engine/selection/ai/face/` (pure core): `types.ts`, `face-oval.ts`, `transform.ts`, `geometry.ts`,
  `validate.ts`, `rasterize.ts`, `policy.ts`, `session.ts`, `session-driver.ts`, `worker-protocol.ts`, `index.ts`;
  tests in `__tests__/`, with synthetic fixtures (`face-fixtures.ts`) and an independent coverage oracle
  (`coverage-oracle.ts`).

## Decision

Face Selection outlines the **visible face oval** of a person in a still image, on the device, from facial landmarks,
and offers it as a selection preview the user must explicitly apply. It is **not** identity, face recognition,
attribute inference (age, gender, emotion, expression), camera capture, Face Retouch, matting or subject segmentation.
V1 selects the oval only: not hair, not the whole head, not ears or neck.

The slice is a provider-neutral, pure core: a detector port, strict validation of detector output, an exact
input-transform inverse, an analytic oval rasterizer, a candidate policy, a session reducer with request tokens and a
document fingerprint, and a worker message contract with an in-process runner. Everything is exercised with fake
detectors and synthetic fixtures. No model, runtime, network request or UI is part of it.

## Contract

### Model access (consent dependency)

- `FaceModelAccessPort.ensureModelReady({ modelKey: 'face-landmarker-candidate', purpose })` is injected. It belongs
  to PEWORK-1025, which shows the description, total size and Download/Cancel choice when the owner's small-download
  rule requires it. It resolves `ready | denied | cancelled | unavailable`. It also receives an `AbortSignal` that the
  session aborts as soon as it stops waiting for that request (cancel, a newer request, a changed document): the port
  should close the prompt it opened and must not start a download afterwards. A second `start` for the same document
  while consent or detection is pending is the same request: the port is asked once.
- **Key mapping (integration).** This slice passes only `modelKey: 'face-landmarker-candidate'`. PEWORK-1025's
  manifest uses the model family `face-landmarker`; the binding that wires this port maps the key to that family's
  candidate entry (float16/1). The key names a request, not a file; no size, digest or URL lives here.
- Face Selection never fetches. The source-boundary test scans every file under the directory (tests and fixtures
  included) and refuses `fetch(`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `sendBeacon`, `new Worker(`,
  `SharedWorker`, `importScripts`, dynamic `import(`, `require(`, `eval(`, `Function(` and string-built global access
  (`globalThis[...]`, `self[...]`, `window[...]`, `navigator[...]`); production files may import only their siblings,
  the selection types and `selection-mask.ts`.
- The purpose line is the owner's: "Finds facial landmarks to outline a face on this device." The candidate model
  (MediaPipe Face Landmarker float16/1, 3,758,596 bytes, SHA-256 `64184e22...0bc9ff`) is **candidate, not admitted**;
  its manifest lives with the consent slice, not here.

### Detector port and input contract

- `FaceDetector.detect(raster, { maxFaces })` resolves with **untrusted** raw output. The adapter runs local
  still-image inference and must not request blendshapes, transformation matrices or any per-face attribute.
- The raster is an upright RGBA `ImageData`-like value (`{ width, height, data: Uint8ClampedArray }`). It is made from
  the document by a `DetectorInputTransform`: integer `crop` rect of the document, then EXIF `orientation` 1..8 (the
  transform that displays the stored grid upright), then resize to `rasterWidth x rasterHeight`. The scale is derived
  from the sizes, never passed separately.
- `rasterToDocument` is the exact inverse (`transform.ts` lists the eight maps). Tests: hand-computed corners for each
  orientation; a 4,000-case property round trip (random documents up to 3,000 px, random crops, all 8 orientations,
  random non-uniform resize) within 1e-9 relative; and an independent pixel-permutation oracle (crop, then
  transpose/flip compositions per orientation, then 1x/2x nearest upscale) whose marked pixel maps back to its source
  pixel centre for every pixel, orientation and scale.

### Detector output (validate.ts)

- Raw shape: an array of at most `MAX_FACES = 8` objects with **exactly** `{ landmarks, confidence, box }`;
  `landmarks` is the 478-point MediaPipe mesh of `{ x, y }` or `{ x, y, z }` normalized to the raster; `confidence`
  in [0, 1]; `box` `{ x, y, width, height }` normalized.
- Read once, through own data property descriptors: no getter runs; a throwing proxy is `malformed`. Never throws.
  Both array limits (`MAX_FACES`, exactly 478 landmarks) are checked on the length alone, before any key is
  enumerated (a 3,000,000-entry landmark list is refused in well under 100 ms; test).
- **Schema problems refuse the whole output** (the adapter is broken): `malformed`, `unexpected-key`,
  `too-many-faces`, `wrong-landmark-count`, `nonfinite`, and `bad-transform` (checked first).
- **Per-face problems make only that face unusable** (returned in `unusable`, excluded by the policy as
  `unusable-outline`, never repaired; the other faces stay usable): `out-of-range` (coordinates outside [-0.5, 1.5],
  confidence outside [0, 1], box size not in (0, 2]), `degenerate-oval` (repeated consecutive oval point or area < 1
  detector px^2) and `self-intersecting-oval`. An out-of-range value does not stop the read, so a later schema
  problem in the same face still refuses the output.
- **No identity or attribute data.** Any key outside the closed lists (on the list, a face, a landmark or a box; e.g.
  `embedding`, `name`, `age`, `gender`, `emotion`, `blendshapes`, MediaPipe's `visibility`) refuses the output as
  `unexpected-key`: a detector that emits it is misconfigured and silently dropping it would hide that. The validated
  face has a closed key list pinned by a type test (`index, oval, confidence, detectorBox, ovalBounds, rasterMinSide,
visibleFraction`) and a runtime deep-key scan. `z` is accepted, checked and dropped.
- The oval is `FACEMESH_FACE_OVAL` from the MediaPipe face mesh, hard-coded as its published 36-point loop
  (`10, 338, ..., 109`; source: `mediapipe/python/solutions/face_mesh_connections.py`, the same loop as TF.js
  `silhouette`). A test checks every consecutive pair against the published edge list; `isFaceOvalIndexListValid`
  guards the table's structure.

### Candidate policy (policy.ts)

| Rule                      | Threshold (constant)                                                                         | Result                      |
| ------------------------- | -------------------------------------------------------------------------------------------- | --------------------------- |
| Unusable outline          | per-face validation problem (above)                                                          | excluded `unusable-outline` |
| Tiny                      | shorter side of the oval bounds < max(20 detector px, 4 % of the raster's shorter side)      | excluded `tiny`             |
| Off-image                 | < 50 % of the oval area inside the document                                                  | excluded `off-image`        |
| Low confidence / occluded | confidence < 0.5                                                                             | excluded `low-confidence`   |
| Overlap                   | IoU of document-space oval bounds >= 0.3 between two remaining faces: both faces of the pair | excluded `ambiguous`        |
| One usable face           |                                                                                              | `preview`                   |
| Several usable faces      | ordered by confidence desc, oval-bounds area desc, top asc, left asc, detector index asc     | `pick`                      |
| No usable face            | `no-face` if the detector reported none, else the most frequent exclusion                    | `manual`                    |

Ties for the most frequent exclusion are broken in the order ambiguous, low-confidence, off-image, unusable-outline,
tiny. Faces outside an ambiguous pair are still offered.

A `manual` outcome carries `manualAlternative: 'use-manual-selection-tools'` and changes nothing.

### Rasterization (rasterize.ts)

- Coverage of a pixel is the exact area of (oval polygon intersected with the pixel square). The polygon is clipped to
  the document rect, then each row accumulates signed trapezoid areas of the edges crossing it (font-rs scheme, one
  row of workspace), and a prefix sum yields coverage. No supersampling. 8-bit value = `round(coverage * 255)`.
- Output is bounded to the clipped polygon's integer bounds, inside the document, which is within
  `MAX_RASTER_SELECTION_PIXELS`.
- Oracle: a per-pixel clip-and-shoelace oracle (`coverage-oracle.ts`, shares no code) agrees within 1e-9 on 60 random
  ovals and star polygons including off-document parts. Hand fixtures: rectangle (1.25, 0.5)-(3.75, 2.5) on 5 x 3 gives
  0.375/0.5/0.75/1 (8-bit 96/128/191/255); triangles give 1, 0.5, 0.5, 0 and 7/8, 5/8, 3/8, 1/8 (223, 159, 96, 32).
- **Transparent areas:** where the document alpha is 0 the coverage is 0. Any non-zero alpha keeps geometric coverage
  (selection is geometry, not opacity, as in the other selection tools).
- **Which alpha plane:** the active layer's alpha (the layer named by `layerId` in the fingerprint), in document
  space. The detector raster is built from the same layer's pixels (its document-space crop, then orientation and
  resize); the capture port supplies both and the session refuses a mismatched alpha plane as `bad-capture`.
- **Apply threshold:** a pixel joins the binary selection when its 8-bit coverage is >= 128, encoded with the existing
  `encodeRasterSelectionMask` and positioned in document space (`PositionedRasterSelectionMask`). Because
  `round(0.5 x 255) = round(127.5) = 128`, this is exactly "fractional coverage >= 0.5".

### Session (session.ts, session-driver.ts)

`idle -> consent-needed -> detecting -> previewing -> applied`, with exits `denied`, `refused` (manual alternative),
`cancelled` and `stale`. A pure reducer emits effects (`ensure-model`, `detect`, `commit`); the driver executes them
through ports (`modelAccess`, `route`, `capture`, `currentFingerprint`, `commit`).

- Only `apply` in `previewing`, with a chosen preview and the current fingerprint equal to the request's, emits
  `commit`, exactly once. Hover (`highlight`), detection completion and pick never commit.
- If the host's `commit` port throws, nothing was recorded: the session moves from `applied` to `refused`
  (`commit-failed`) instead of claiming an apply; the user can start again.
- A pick whose mask is empty (nothing reaches the threshold, e.g. a fully transparent area) drops that candidate and
  stays in the picker; only when no candidate is left is the session refused (`empty-mask`).
- The command is exactly `{ kind: 'replace-selection', mask, softMask }`: the binary mask for today's selections and the
  8-bit coverage kept for the future soft-selection consumer (PH-19). The command owns a frozen copy of the coverage
  bytes, so the preview overlay cannot change it. The host records it as one history entry. **Until PH-19 lands the
  host must not keep `softMask` in history** (it can be up to 16 MB per entry); it records `mask` and drops `softMask`.
- Every async answer carries the request token; answers for another token are ignored (same state object). A result
  whose echoed or current fingerprint (`documentId`, `layerId`, `revision`) differs is `stale`.
- A capture whose alpha plane does not match the document (size, or not a `Uint8Array`) is refused as `bad-capture`.
- Every port may throw: model access becomes `unavailable`, a capture/route/fingerprint failure during detection becomes
  `detection-failed` (or `stale` when the current fingerprint cannot be read), a throwing `currentFingerprint` makes
  `apply` stale and `start` a no-op. Nothing escapes to the caller and the session never hangs in `detecting`.
- Cancel, stale, denied and refusals emit nothing: mask, pixels and history are untouched.
- Undo/redo/replay are not session events. `selectionFromCommand` reads only the command; a recording fake proves the
  model and detector are not called by undo, redo or replay.

### Worker route (worker-protocol.ts)

`FaceWorkerRequest { type: 'face-detect', protocol: 1, token, fingerprint, raster, options: { maxFaces } }` and
`FaceWorkerResponse` (`face-detect-result` with raw `output`, or `face-detect-error` with `bad-request` /
`detector-failed`), both parsed with closed key lists. `runFaceWorkerRequest(message, detector)` is the whole worker
body and never rejects; the session's tests route through it in process. No worker file is created.

## Adapter handoff (MediaPipe)

- MediaPipe's `NormalizedLandmark` carries `x, y, z` and may carry `visibility`/`presence`; the adapter must map each
  landmark to exactly `{ x, y }` or `{ x, y, z }`, or validation refuses the output (`unexpected-key`).
- The adapter must create the Face Landmarker with `outputFaceBlendshapes: false` and
  `outputFacialTransformationMatrixes: false`, `numFaces <= 8`, running mode IMAGE.
- **Confidence.** The Face Landmarker has no per-face score. The adapter reports, per face, the detector's own face
  score when it runs a separate face detector, otherwise the landmarker's face-presence score; if neither is available
  it must report 1 only for faces that passed the landmarker's `minFacePresenceConfidence`, and that choice must be
  measured on real photos before the 0.5 threshold is trusted.
- **Box.** The adapter reports the detector's face box when it has one, else the bounds of all 478 landmarks.

## What is NOT done (integration handoff)

- **Real model route:** no MediaPipe adapter, no WASM/runtime assets, no runtime licence review, no network trace of a
  first download, no real model URL. The aggregate first-use size (model + runtime files) is unknown, so under the
  owner's rule the first use must go through the full Download/Cancel prompt.
- **Real evidence:** no held-out real photo fixtures (with consent and licences), no accuracy numbers, no device
  latency or memory measurements, no check of MediaPipe's real output range off-image or its real confidence semantics
  (the Face Landmarker exposes presence/detection thresholds rather than a per-face score).
- **UI handoff note:** candidate indices are positions in the CURRENT `candidates` list of the `previewing` state; a
  pick whose mask is empty drops that candidate, so later indices shift. The UI must re-read the list from state after
  every event and never cache an index.
- **App wiring:** no UI (tool entry, preview overlay, picker, Apply/Cancel), no `StoreContext` or history-model wiring,
  no capture port (layer readback, EXIF-aware raster build), no worker file, no consent-port binding to PEWORK-1025.
- **Soft-mask storage:** `softMask` is carried in the command only; persisting it is PH-19/PEWORK-103.

## Decisions taken in review

1. **Unexpected detector keys are refused**, not dropped. The adapter is ours; an extra key means it asked for
   something (blendshapes, matrices, attributes) it must not.
2. **Bounds IoU is accepted for V1 ambiguity**, combined with excluding only the faces of an ambiguous pair. Known
   cost: two adjacent faces rolled towards each other can have overlapping bounds without overlapping ovals and are then
   falsely `ambiguous`; switch to mask (polygon) IoU if real photos show it.
3. **Low confidence is the only occlusion signal in V1.** Landmark-level visibility is added only if a real adapter
   provides a calibrated one, through a closed key list.
4. **Alpha rule accepted:** only alpha 0 clears coverage; the alpha plane is the active layer's (the fingerprint's
   `layerId`), and the detector raster is built from the same layer.
5. **Threshold 128** until PH-19 lands: exactly fractional coverage >= 0.5 (round(127.5) = 128).
6. **PEWORK-1025 owns the manifest**; this slice keeps only the inert key and the purpose line (see the key mapping
   above).

## Open questions

1. **Retry after `commit-failed`?** Recommended: no automatic retry; the user starts again, which reuses the ready model
   and costs one detection.
