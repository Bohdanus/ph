/** PEWORK-1025: AI model download consent (ADR 0008). Not wired into the app yet; see the ADR's handoff list. */
export * from './types.ts';
export { validateModelSet, assetManifest, setDigest, hasKnownSize, type ValidateOptions } from './validate.ts';
export { planFirstUse, needsConsentFor, consentCovers, consentKeyText, sameConsentKey } from './plan.ts';
export {
  ConsentLedger,
  memoryConsentStorage,
  CONSENT_STORAGE_PREFIX,
  type ConsentStorage,
  type ConsentRecord,
} from './ledger.ts';
export { formatDownloadSize, formatExactBytes } from './format-size.ts';
export {
  createAssetDownload,
  TRANSPORT_DEFAULTS,
  type ModelNetwork,
  type ModelStream,
  type ModelStoragePort,
  type TransportRequest,
  type IntegrityFault,
} from './vault-adapter.ts';
export {
  ModelConsentSession,
  FAILURE_MESSAGES,
  type FailureKind,
  type SessionEvent,
  type SessionPhase,
  type SessionPorts,
  type SessionView,
  type PumpResult,
} from './session.ts';
export { CANDIDATE_MODEL_SETS, FACE_LANDMARKER_CANDIDATE, U2NETP_CANDIDATE } from './candidates.ts';
