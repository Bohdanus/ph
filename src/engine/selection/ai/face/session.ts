/**
 * PEWORK-1026: the Face Selection session as a pure reducer (ADR 0009, "Session").
 *
 *   idle --start--> consent-needed --model ready--> detecting --result--> previewing --apply--> applied
 *                        |  denied/cancelled -> denied        |  refused   -> refused (manual alternative)
 *                        |  unavailable      -> refused       |  mismatch  -> stale
 *   any live phase --cancel--> cancelled; --document-changed (different fingerprint)--> stale; --start--> a new request
 *
 * Guarantees, each pinned by a test:
 * - Only `apply` in `previewing`, with a preview chosen and the CURRENT fingerprint equal to the request's, emits a
 *   `commit` effect. The driver marks asynchronous work `committing` until it settles. A refused commit and an
 *   uncertain outcome are distinct, and neither automatically retries.
 * - A second `start` for the same document while consent or detection is pending changes nothing.
 * - Hover (`highlight`), a worker completion (`detection-result`) and a pick never commit.
 * - Every asynchronous answer carries the request token; an answer for any other token is ignored (state and effects
 *   unchanged), so a late result for request A cannot touch request B. A result whose fingerprint (the one the worker
 *   ran on, or the current one) differs from the request's makes the session `stale`.
 * - Cancel, stale, denied and refusals emit no new effects. A host commit already started may still complete.
 * - Undo, redo and replay are not session events. A committed command carries its mask, so replaying it never needs
 *   the detector or the model (`selectionFromCommand`).
 */
import type { PositionedRasterSelectionMask } from '../../../../contexts/general-types.ts';
import { isCanonicalRasterSelectionMask } from '../../../../util/selection-mask.ts';
import { selectFaceCandidates, type ManualReason } from './policy.ts';
import { rasterizeCoverage, thresholdCoverage, type DocumentAlpha } from './rasterize.ts';
import { validateDetectorOutput } from './validate.ts';
import { fingerprintsEqual } from './worker-protocol.ts';
import {
  MANUAL_ALTERNATIVE,
  type CoverageMask,
  type DetectorInputTransform,
  type DocumentFingerprint,
  type FaceRefusal,
  type ManualAlternative,
  type ModelAccessOutcome,
  type ValidatedFace,
} from './types.ts';

/** What the capture step knew about the raster the detector saw. */
export type FaceDetectionContext = Readonly<{ transform: DetectorInputTransform; alpha: DocumentAlpha }>;

/**
 * The single command Apply produces. `mask` is the existing persisted binary selection type (coverage >= 128);
 * `softMask` keeps the 8-bit coverage for the future soft-selection consumer (PH-19). Nothing else, ever.
 */
export type ReplaceSelectionCommand = Readonly<{
  kind: 'replace-selection';
  mask: PositionedRasterSelectionMask;
  softMask: CoverageMask;
}>;

export type FacePreview = Readonly<{
  face: ValidatedFace;
  softMask: CoverageMask;
  mask: PositionedRasterSelectionMask;
}>;

export type FaceRefusedReason =
  | ManualReason
  | 'invalid-output'
  | 'detector-failed'
  | 'model-unavailable'
  | 'empty-mask'
  | 'bad-capture'
  | 'commit-failed'
  | 'commit-uncertain';

export type FaceSessionPhase =
  | Readonly<{ status: 'idle' }>
  | Readonly<{ status: 'consent-needed'; token: number; fingerprint: DocumentFingerprint }>
  | Readonly<{ status: 'detecting'; token: number; fingerprint: DocumentFingerprint }>
  | Readonly<{
      status: 'previewing';
      token: number;
      fingerprint: DocumentFingerprint;
      /** One face (preview) or the ordered picker list. */
      candidates: readonly ValidatedFace[];
      /** Hovered candidate, for UI emphasis only. Never commits. */
      highlighted: number | null;
      /** The chosen candidate's masks; null in the picker until a pick. */
      preview: FacePreview | null;
      context: FaceDetectionContext;
    }>
  | Readonly<{ status: 'applied'; token: number; fingerprint: DocumentFingerprint }>
  | Readonly<{ status: 'committing'; token: number; fingerprint: DocumentFingerprint }>
  | Readonly<{ status: 'cancelled' }>
  | Readonly<{ status: 'stale' }>
  | Readonly<{ status: 'denied' }>
  | Readonly<{
      status: 'refused';
      reason: FaceRefusedReason;
      refusals: readonly FaceRefusal[];
      manualAlternative: ManualAlternative;
    }>;

export type FaceSessionState = Readonly<{ nextToken: number; phase: FaceSessionPhase }>;

export type FaceSessionEvent =
  | Readonly<{ type: 'start'; fingerprint: DocumentFingerprint }>
  | Readonly<{ type: 'model-access'; token: number; outcome: ModelAccessOutcome }>
  | Readonly<{
      type: 'detection-result';
      token: number;
      /** The fingerprint the worker echoed (what it actually ran on). */
      ranOn: DocumentFingerprint;
      /** The document's fingerprint when the answer arrived (null: unknown, treated as changed). */
      current: DocumentFingerprint | null;
      context: FaceDetectionContext;
      output: unknown;
    }>
  | Readonly<{ type: 'detection-failed'; token: number }>
  | Readonly<{ type: 'highlight'; index: number | null }>
  | Readonly<{ type: 'pick'; index: number }>
  | Readonly<{ type: 'apply'; current: DocumentFingerprint | null }>
  | Readonly<{ type: 'cancel' }>
  | Readonly<{ type: 'document-changed'; current: DocumentFingerprint | null }>
  | Readonly<{ type: 'commit-pending'; token: number }>
  | Readonly<{ type: 'commit-succeeded'; token: number }>
  | Readonly<{ type: 'commit-failed'; token: number }>
  | Readonly<{ type: 'commit-uncertain'; token: number }>;

export type FaceSessionEffect =
  | Readonly<{ kind: 'ensure-model'; token: number }>
  | Readonly<{ kind: 'detect'; token: number; fingerprint: DocumentFingerprint }>
  | Readonly<{ kind: 'commit'; command: ReplaceSelectionCommand }>;

export type FaceSessionStep = Readonly<{ state: FaceSessionState; effects: readonly FaceSessionEffect[] }>;

const NO_EFFECTS: readonly FaceSessionEffect[] = Object.freeze([]);

export function initialFaceSessionState(): FaceSessionState {
  return Object.freeze({ nextToken: 1, phase: Object.freeze({ status: 'idle' }) });
}

const isLive = (phase: FaceSessionPhase): boolean =>
  phase.status === 'consent-needed' ||
  phase.status === 'detecting' ||
  phase.status === 'previewing' ||
  phase.status === 'committing';

const step = (
  state: FaceSessionState,
  phase: FaceSessionPhase,
  effects: readonly FaceSessionEffect[] = NO_EFFECTS
): FaceSessionStep =>
  Object.freeze({ state: Object.freeze({ nextToken: state.nextToken, phase: Object.freeze(phase) }), effects });

const unchanged = (state: FaceSessionState): FaceSessionStep => Object.freeze({ state, effects: NO_EFFECTS });

/** An unknown current fingerprint (null) never matches. */
const sameDocument = (current: DocumentFingerprint | null, expected: DocumentFingerprint): boolean =>
  current !== null && fingerprintsEqual(current, expected);

const refused = (reason: FaceRefusedReason, refusals: readonly FaceRefusal[] = []): FaceSessionPhase => ({
  status: 'refused',
  reason,
  refusals: Object.freeze([...refusals]),
  manualAlternative: MANUAL_ALTERNATIVE,
});

/** Rasterize one candidate and threshold it. Null when nothing reaches the apply threshold. */
export function buildFacePreview(face: ValidatedFace, context: FaceDetectionContext): FacePreview | null {
  const { documentWidth, documentHeight } = context.transform;
  const softMask = rasterizeCoverage(face.oval, documentWidth, documentHeight, context.alpha);
  if (!softMask) return null;
  const mask = thresholdCoverage(softMask);
  if (!mask) return null;
  return Object.freeze({ face, softMask, mask });
}

function onResult(state: FaceSessionState, event: Extract<FaceSessionEvent, { type: 'detection-result' }>) {
  const phase = state.phase;
  if (phase.status !== 'detecting' || phase.token !== event.token) return unchanged(state);
  if (!fingerprintsEqual(event.ranOn, phase.fingerprint) || !sameDocument(event.current, phase.fingerprint)) {
    return step(state, { status: 'stale' });
  }
  const { transform, alpha } = event.context;
  if (
    alpha &&
    (alpha.width !== transform.documentWidth ||
      alpha.height !== transform.documentHeight ||
      !(alpha.data instanceof Uint8Array) ||
      alpha.data.length !== transform.documentWidth * transform.documentHeight)
  ) {
    return step(state, refused('bad-capture'));
  }
  const validated = validateDetectorOutput(event.output, transform);
  if (!validated.ok) return step(state, refused('invalid-output', validated.refusals));
  const { faces, unusable } = validated.value;
  const outcome = selectFaceCandidates(faces, transform.rasterWidth, transform.rasterHeight, unusable);
  if (outcome.kind === 'manual') return step(state, refused(outcome.reason));
  const base = { token: phase.token, fingerprint: phase.fingerprint, highlighted: null, context: event.context };
  if (outcome.kind === 'pick') {
    return step(state, { status: 'previewing', ...base, candidates: outcome.faces, preview: null });
  }
  const preview = buildFacePreview(outcome.face, event.context);
  if (!preview) return step(state, refused('empty-mask'));
  return step(state, { status: 'previewing', ...base, candidates: Object.freeze([outcome.face]), preview });
}

/** Advance the session by one event. Pure: same state and event, same step. */
export function reduceFaceSession(state: FaceSessionState, event: FaceSessionEvent): FaceSessionStep {
  const phase = state.phase;
  switch (event.type) {
    case 'start': {
      // A second start for the same document while consent or detection is pending is the same request: the
      // consent port is not asked twice.
      if (
        (phase.status === 'consent-needed' || phase.status === 'detecting') &&
        fingerprintsEqual(event.fingerprint, phase.fingerprint)
      ) {
        return unchanged(state);
      }
      const token = state.nextToken;
      const next = Object.freeze({ nextToken: token + 1, phase: state.phase });
      return step(next, { status: 'consent-needed', token, fingerprint: event.fingerprint }, [
        Object.freeze({ kind: 'ensure-model', token }),
      ]);
    }
    case 'model-access': {
      if (phase.status !== 'consent-needed' || phase.token !== event.token) return unchanged(state);
      if (event.outcome === 'ready') {
        return step(state, { status: 'detecting', token: phase.token, fingerprint: phase.fingerprint }, [
          Object.freeze({ kind: 'detect', token: phase.token, fingerprint: phase.fingerprint }),
        ]);
      }
      if (event.outcome === 'denied' || event.outcome === 'cancelled') return step(state, { status: 'denied' });
      return step(state, refused('model-unavailable'));
    }
    case 'detection-result':
      return onResult(state, event);
    case 'detection-failed':
      if (phase.status !== 'detecting' || phase.token !== event.token) return unchanged(state);
      return step(state, refused('detector-failed'));
    case 'highlight': {
      if (phase.status !== 'previewing') return unchanged(state);
      const index = event.index;
      const valid = index === null || (Number.isSafeInteger(index) && index >= 0 && index < phase.candidates.length);
      return valid ? step(state, { ...phase, highlighted: index }) : unchanged(state);
    }
    case 'pick': {
      if (phase.status !== 'previewing') return unchanged(state);
      const face = Number.isSafeInteger(event.index) ? phase.candidates[event.index] : undefined;
      if (!face) return unchanged(state);
      const preview = buildFacePreview(face, phase.context);
      if (preview) return step(state, { ...phase, preview });
      // Nothing of this candidate reaches the apply threshold: drop it and stay in the picker.
      const candidates = Object.freeze(phase.candidates.filter((candidate) => candidate !== face));
      if (candidates.length === 0) return step(state, refused('empty-mask'));
      return step(state, { ...phase, candidates, preview: null, highlighted: null });
    }
    case 'apply': {
      if (phase.status !== 'previewing' || !phase.preview) return unchanged(state);
      if (!sameDocument(event.current, phase.fingerprint)) return step(state, { status: 'stale' });
      const { softMask } = phase.preview;
      // The command owns its own coverage bytes: nothing the preview (or its overlay) does can change history.
      const command: ReplaceSelectionCommand = Object.freeze({
        kind: 'replace-selection',
        mask: phase.preview.mask,
        softMask: Object.freeze({ ...softMask, coverage: softMask.coverage.slice() }),
      });
      return step(state, { status: 'applied', token: phase.token, fingerprint: phase.fingerprint }, [
        Object.freeze({ kind: 'commit', command }),
      ]);
    }
    case 'cancel':
      return isLive(phase) ? step(state, { status: 'cancelled' }) : unchanged(state);
    case 'document-changed': {
      if (
        phase.status !== 'consent-needed' &&
        phase.status !== 'detecting' &&
        phase.status !== 'previewing' &&
        phase.status !== 'committing'
      ) {
        return unchanged(state);
      }
      return sameDocument(event.current, phase.fingerprint) ? unchanged(state) : step(state, { status: 'stale' });
    }
    case 'commit-pending':
      if (phase.status !== 'applied' || phase.token !== event.token) return unchanged(state);
      return step(state, { ...phase, status: 'committing' });
    case 'commit-succeeded':
      if (phase.status !== 'committing' || phase.token !== event.token) return unchanged(state);
      return step(state, { ...phase, status: 'applied' });
    case 'commit-failed':
    case 'commit-uncertain':
      if ((phase.status !== 'applied' && phase.status !== 'committing') || phase.token !== event.token)
        return unchanged(state);
      return step(state, refused(event.type));
  }
}

/**
 * Undo/redo/replay path: the selection a committed command stands for. It reads only the command, so history never
 * reaches the detector or the model. Null for a command whose mask is not canonical.
 */
export function selectionFromCommand(command: ReplaceSelectionCommand): PositionedRasterSelectionMask | null {
  const { mask } = command;
  const { x, y, width, height, data } = mask;
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x < 0 || y < 0) return null;
  return isCanonicalRasterSelectionMask({ width, height, data }) ? mask : null;
}
