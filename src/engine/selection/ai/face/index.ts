/**
 * PEWORK-1026 Face Selection proof of concept (ADR 0009). Pure core, not wired into the app.
 */
export * from './types.ts';
export { FACE_OVAL_INDICES, FACE_OVAL_POINT_COUNT, isFaceOvalIndexListValid } from './face-oval.ts';
export {
  checkDetectorInputTransform,
  documentToRaster,
  normalizedToDocument,
  orientPoint,
  rasterToDocument,
  unorientPoint,
} from './transform.ts';
export { validateDetectorOutput, type ValidatedDetectorOutput } from './validate.ts';
export {
  polygonCoverageFloat,
  quantizeCoverage,
  rasterizeCoverage,
  thresholdCoverage,
  type DocumentAlpha,
} from './rasterize.ts';
export {
  compareCandidates,
  isAmbiguousPair,
  selectFaceCandidates,
  type Exclusion,
  type ExclusionReason,
  type FaceSelectionOutcome,
  type ManualReason,
} from './policy.ts';
export * from './session.ts';
export * from './session-driver.ts';
export * from './worker-protocol.ts';
