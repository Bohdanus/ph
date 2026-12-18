/**
 * PEWORK-158 (ADR 0010): Select Background proof of concept. Pure modules only; nothing here is wired into the app.
 */
export * from './types.ts';
export { assessPlausibility, validateForegroundCoverage } from './foreground.ts';
export {
  orientRaster,
  storedToUpright,
  uprightSize,
  uprightToStored,
  validateAnalysisRegion,
  validateDocumentRect,
  validateRgbaRaster,
  type AnalysisRegion,
  type ExifOrientation,
} from './geometry.ts';
export { preprocessForForeground, type PredictorTensor } from './preprocess.ts';
export {
  foregroundFromPrediction,
  mapToDocument,
  normalisePredictorOutput,
  type PredictorOutput,
} from './postprocess.ts';
export { invertCoverage, selectBackground, toBinarySelection, type SelectBackgroundOptions } from './background.ts';
export {
  createBackgroundSelectionSession,
  reduceSession,
  replayCommand,
  type BackgroundSelectionSession,
  type Fingerprint,
  type ForegroundPredictorPort,
  type ModelReadinessPort,
  type ReplaceSelectionCommand,
  type SessionSnapshot,
  type SessionState,
} from './session.ts';
