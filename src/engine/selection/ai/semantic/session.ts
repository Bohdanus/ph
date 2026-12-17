/**
 * PEWORK-158 (ADR 0010): the Select Background session state machine and its driver over injected ports.
 *
 *   idle -> consent-needed | predicting | denied | stale | no-result        (begin)
 *   consent-needed -> predicting | denied                                    (consent-resolved)
 *   predicting -> previewing | no-result | stale                             (prediction-settled)
 *   previewing -> applied | stale | no-result                                (apply)
 *   applied -> previewing                                                    (commit-failed: Apply can be retried)
 *   consent-needed | predicting | previewing -> cancelled                    (cancel)
 *   consent-needed | predicting | previewing -> stale                        (document-changed)
 *   any -> idle (reset); any -> a new request (begin with a fresh token)
 *
 * Only explicit events move the machine. Every request carries a token and the document/layer/revision fingerprint it
 * was made for; an event whose token is not the current one is ignored (a late result of request A can never touch
 * request B), and a fingerprint that no longer matches the document makes the request `stale`.
 *
 * Apply emits exactly ONE command `{ kind: 'replace-selection', mask, softMask }`: the binary mask (explicit lossy
 * threshold) and the soft background coverage. The command is self-contained data, so Undo, Redo and history replay
 * re-apply it without ever reaching the predictor (`replayCommand`, which hands out a copy of the soft mask).
 *
 * The driver starts every request by recording its fingerprint as the current document (the caller asserts the request
 * is for the document as it is now), so a later Select Background after Apply or `reset` works, while a document
 * change during the readiness wait still makes the begin `stale`. It keeps at most one prepared request (the active
 * one, or the newest one still waiting to begin), aborts the predictor signal of every other one, and never lets two
 * consent grants run at once.
 *
 * The consent gate is PEWORK-1025's: this module only calls the injected `ensureModelReady` port. The predictor is an
 * injected port too; only fakes exist. Nothing here fetches, loads or runs a model.
 */
import type { PositionedRasterSelectionMask } from '../../../../contexts/general-types.ts';
import { selectBackground, toBinarySelection } from './background.ts';
import { typedArrayKind, typedArrayLengthOf } from './foreground.ts';
import {
  orientRaster,
  validateAnalysisRegion,
  validateDocumentRect,
  validateRgbaRaster,
  type AnalysisRegion,
} from './geometry.ts';
import { foregroundFromPrediction } from './postprocess.ts';
import { preprocessForForeground, type PredictorTensor } from './preprocess.ts';
import {
  DEFAULT_BINARY_THRESHOLD,
  MANUAL_REFINEMENT_HINT,
  U2NETP_CANDIDATE,
  refuse,
  type BackgroundCoverage,
  type DocumentRect,
  type SemanticRefusal,
  type SemanticResult,
} from './types.ts';

/** Identifies the document state a request was made for. */
export type Fingerprint = Readonly<{ documentId: string; layerId: string; revision: number }>;

export const sameFingerprint = (a: Fingerprint, b: Fingerprint): boolean =>
  a.documentId === b.documentId && a.layerId === b.layerId && a.revision === b.revision;

export type ModelReadiness = 'ready' | 'consent-needed' | 'denied';

/** PEWORK-1025 seam: the consent/download gate. `consent: 'granted'` is only sent after the user chose Download. */
export type ModelReadinessPort = Readonly<{
  ensureModelReady(
    request: Readonly<{ model: string; purpose: string; consent: 'ask' | 'granted' }>
  ): Promise<ModelReadiness>;
}>;

/**
 * The foreground predictor. Its output is validated (`postprocess.ts`); anything but probabilities is refused. The
 * signal is aborted when the request is cancelled, superseded, stale or reset; the session stops waiting at once.
 */
export type ForegroundPredictorPort = Readonly<{
  predict(tensor: PredictorTensor, signal: AbortSignal): Promise<unknown>;
}>;

export type ReplaceSelectionCommand = Readonly<{
  kind: 'replace-selection';
  source: 'select-background';
  /**
   * The request's token, a nonce unique within the session. A retry after `commit-failed` emits a command with the
   * same `requestToken`; consumers must apply it atomically and idempotently on this value.
   */
  requestToken: number;
  fingerprint: Fingerprint;
  mask: PositionedRasterSelectionMask;
  softMask: BackgroundCoverage;
}>;

export type SessionState =
  | Readonly<{ status: 'idle' }>
  | Readonly<{ status: 'consent-needed' | 'predicting'; token: number; fingerprint: Fingerprint }>
  | Readonly<{ status: 'previewing'; token: number; fingerprint: Fingerprint; background: BackgroundCoverage }>
  | Readonly<{ status: 'applied'; token: number; fingerprint: Fingerprint; command: ReplaceSelectionCommand }>
  | Readonly<{ status: 'cancelled' | 'stale' | 'denied'; token: number }>
  | Readonly<{ status: 'no-result'; token: number; refusal: SemanticRefusal }>;

/**
 * The machine's whole state: the request phase, the latest document fingerprint it was told about, and the highest
 * token it has ever begun (a token is used at most once, even across `reset`).
 */
export type SessionSnapshot = Readonly<{ state: SessionState; document: Fingerprint | null; highestToken: number }>;

export type SessionEvent =
  | Readonly<{ type: 'begin'; token: number; fingerprint: Fingerprint; readiness: ModelReadiness | 'failed' }>
  | Readonly<{ type: 'consent-resolved'; token: number; readiness: ModelReadiness | 'failed' }>
  | Readonly<{
      type: 'prediction-settled';
      token: number;
      fingerprint: Fingerprint;
      result: SemanticResult<BackgroundCoverage>;
    }>
  | Readonly<{ type: 'document-changed'; fingerprint: Fingerprint }>
  /**
   * A new request asserts the document it was made for. Adopted (like `document-changed`) only when no document is
   * known, the document differs (different documents cannot be ordered), or it is the same document at a revision >=
   * the known one, WHATEVER the layer: the revision is document-global and only increases. An older revision is NOT
   * adopted, so the fingerprint never goes backwards and that request begins `stale`. Undo moves the document through
   * `document-changed`, which adopts unconditionally.
   */
  | Readonly<{ type: 'request-asserted'; fingerprint: Fingerprint }>
  | Readonly<{ type: 'apply'; token: number; fingerprint: Fingerprint; threshold?: number }>
  | Readonly<{ type: 'cancel'; token: number }>
  /** The command consumer threw: the selection was not replaced, so the request returns to previewing. */
  | Readonly<{ type: 'commit-failed'; token: number }>
  | Readonly<{ type: 'reset' }>;

export type SessionEffect =
  | Readonly<{ kind: 'predict'; token: number }>
  | Readonly<{ kind: 'command'; token: number; command: ReplaceSelectionCommand }>;

export const INITIAL_SNAPSHOT: SessionSnapshot = Object.freeze({
  state: Object.freeze({ status: 'idle' as const }),
  document: null,
  highestToken: 0,
});

type Step = Readonly<{ snapshot: SessionSnapshot; effects: readonly SessionEffect[] }>;

const ACTIVE = new Set(['consent-needed', 'predicting', 'previewing']);
const tokenOf = (state: SessionState): number | null => (state.status === 'idle' ? null : state.token);
const noResult = (token: number, refusal: SemanticRefusal): SessionState =>
  Object.freeze({ status: 'no-result' as const, token, refusal });

/** The pure transition function. Unknown or mismatched events return the snapshot unchanged and no effects. */
export function reduceSession(snapshot: SessionSnapshot, event: SessionEvent): Step {
  const { state, document, highestToken } = snapshot;
  const same: Step = { snapshot, effects: [] };
  const next = (
    s: SessionState,
    effects: readonly SessionEffect[] = [],
    doc: Fingerprint | null = document,
    highest: number = highestToken
  ): Step => ({ snapshot: Object.freeze({ state: s, document: doc, highestToken: highest }), effects });

  switch (event.type) {
    case 'begin': {
      const { token, fingerprint, readiness } = event;
      if (!Number.isSafeInteger(token) || token <= highestToken) return same;
      if (document !== null && !sameFingerprint(document, fingerprint)) {
        return next(Object.freeze({ status: 'stale' as const, token }), [], document, token);
      }
      const doc = fingerprint;
      if (readiness === 'ready') {
        const predicting = Object.freeze({ status: 'predicting' as const, token, fingerprint });
        return next(predicting, [{ kind: 'predict', token }], doc, token);
      }
      if (readiness === 'consent-needed') {
        return next(Object.freeze({ status: 'consent-needed' as const, token, fingerprint }), [], doc, token);
      }
      if (readiness === 'denied') return next(Object.freeze({ status: 'denied' as const, token }), [], doc, token);
      const failed = refuse('no-result', 'readiness-failed', MANUAL_REFINEMENT_HINT).refusal;
      return next(noResult(token, failed), [], doc, token);
    }
    case 'consent-resolved': {
      if (state.status !== 'consent-needed' || state.token !== event.token) return same;
      if (event.readiness === 'ready') {
        return next(
          Object.freeze({ status: 'predicting' as const, token: state.token, fingerprint: state.fingerprint }),
          [{ kind: 'predict', token: state.token }]
        );
      }
      if (event.readiness === 'failed') {
        return next(noResult(state.token, refuse('no-result', 'readiness-failed', MANUAL_REFINEMENT_HINT).refusal));
      }
      return next(Object.freeze({ status: 'denied' as const, token: state.token }));
    }
    case 'prediction-settled': {
      if (state.status !== 'predicting' || state.token !== event.token) return same;
      if (
        !sameFingerprint(state.fingerprint, event.fingerprint) ||
        (document && !sameFingerprint(document, event.fingerprint))
      ) {
        return next(Object.freeze({ status: 'stale' as const, token: state.token }));
      }
      if (!event.result.ok) return next(noResult(state.token, event.result.refusal));
      return next(
        Object.freeze({
          status: 'previewing' as const,
          token: state.token,
          fingerprint: state.fingerprint,
          background: event.result.value,
        })
      );
    }
    case 'request-asserted': {
      const f = event.fingerprint;
      const adopt = document === null || document.documentId !== f.documentId || f.revision >= document.revision;
      return adopt ? reduceSession(snapshot, { type: 'document-changed', fingerprint: f }) : same;
    }
    case 'document-changed': {
      const changed = document === null || !sameFingerprint(document, event.fingerprint);
      if (!changed) return same;
      if (ACTIVE.has(state.status) && state.status !== 'idle') {
        const active = state as Readonly<{ token: number; fingerprint: Fingerprint }>;
        if (!sameFingerprint(active.fingerprint, event.fingerprint)) {
          return next(Object.freeze({ status: 'stale' as const, token: active.token }), [], event.fingerprint);
        }
      }
      return next(state, [], event.fingerprint);
    }
    case 'apply': {
      if (state.status !== 'previewing' || state.token !== event.token) return same;
      if (
        !sameFingerprint(state.fingerprint, event.fingerprint) ||
        (document && !sameFingerprint(document, event.fingerprint))
      ) {
        return next(Object.freeze({ status: 'stale' as const, token: state.token }));
      }
      const binary = toBinarySelection(state.background, event.threshold ?? DEFAULT_BINARY_THRESHOLD);
      if (!binary.ok) {
        return next(noResult(state.token, { ...binary.refusal, hint: MANUAL_REFINEMENT_HINT }));
      }
      const command: ReplaceSelectionCommand = Object.freeze({
        kind: 'replace-selection' as const,
        source: 'select-background' as const,
        requestToken: state.token,
        fingerprint: state.fingerprint,
        mask: binary.value,
        softMask: state.background,
      });
      return next(
        Object.freeze({ status: 'applied' as const, token: state.token, fingerprint: state.fingerprint, command }),
        [{ kind: 'command', token: state.token, command }]
      );
    }
    case 'commit-failed': {
      if (state.status !== 'applied' || state.token !== event.token) return same;
      return next(
        Object.freeze({
          status: 'previewing' as const,
          token: state.token,
          fingerprint: state.fingerprint,
          background: state.command.softMask,
        })
      );
    }
    case 'cancel': {
      if (!ACTIVE.has(state.status) || tokenOf(state) !== event.token) return same;
      return next(Object.freeze({ status: 'cancelled' as const, token: event.token }));
    }
    case 'reset':
      return next(INITIAL_SNAPSHOT.state);
  }
}

/**
 * What Undo/Redo/replay hand back to the selection layer: the stored data, never a new prediction. The soft mask is a
 * fresh copy, so a consumer that writes into it cannot change the stored command (typed arrays cannot be frozen).
 */
export function replayCommand(command: ReplaceSelectionCommand): Readonly<{
  mask: PositionedRasterSelectionMask;
  softMask: BackgroundCoverage;
}> {
  const { softMask } = command;
  return Object.freeze({
    mask: command.mask,
    softMask: Object.freeze({ ...softMask, data: new Uint8Array(softMask.data) }),
  });
}

export type StartRequest = Readonly<{
  fingerprint: Fingerprint;
  /** The stored document raster (straight RGBA) the analysis region is cut from. */
  raster: unknown;
  docRect: unknown;
  /** Crop and EXIF orientation; omitted means the whole document, orientation 1. */
  analysis?: unknown;
  documentAlpha?: Uint8Array;
  allowImplausible?: boolean;
}>;

export type SessionPorts = Readonly<{
  readiness: ModelReadinessPort;
  predictor: ForegroundPredictorPort;
  onCommand(command: ReplaceSelectionCommand): void;
}>;

export type BackgroundSelectionSession = Readonly<{
  snapshot(): SessionSnapshot;
  /** Validates the request, asks the readiness port, then begins. Resolves when the request has settled or moved on. */
  start(request: StartRequest): Promise<SemanticResult<number>>;
  grantConsent(): Promise<void>;
  declineConsent(): void;
  /** An invalid or hostile fingerprint is ignored (never throws). */
  documentChanged(fingerprint: Fingerprint): void;
  /** An invalid or hostile fingerprint is ignored (never throws). */
  apply(fingerprint: Fingerprint, threshold?: number): void;
  /** Cancels the active request, or abandons one still waiting for readiness; aborts its predictor signal. */
  cancel(): void;
  reset(): void;
  /** Diagnostic: how many prepared requests (tensor plus document alpha) the session still holds; at most 1. */
  retainedRequests(): number;
}>;

type PreparedRequest = Readonly<{
  fingerprint: Fingerprint;
  tensor: PredictorTensor;
  region: AnalysisRegion;
  docRect: DocumentRect;
  documentAlpha?: Uint8Array;
  allowImplausible: boolean;
}>;

/** Read a fingerprint once into a fresh frozen copy, or null. May throw on hostile getters (callers catch). */
const readFingerprint = (v: unknown): Fingerprint | null => {
  if (typeof v !== 'object' || v === null) return null;
  const { documentId, layerId, revision } = v as Record<string, unknown>;
  if (typeof documentId !== 'string' || typeof layerId !== 'string') return null;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision)) return null;
  return Object.freeze({ documentId, layerId, revision });
};

const safeFingerprint = (v: unknown): Fingerprint | null => {
  try {
    return readFingerprint(v);
  } catch {
    return null;
  }
};

function prepare(input: StartRequest): SemanticResult<PreparedRequest> {
  let request: StartRequest;
  try {
    // Read-once: every caller-supplied field is read exactly once, here.
    const { fingerprint, raster, docRect, analysis, documentAlpha, allowImplausible } = input;
    const copy = readFingerprint(fingerprint);
    if (!copy) return refuse('malformed', 'fingerprint');
    request = {
      fingerprint: copy,
      raster,
      docRect,
      analysis,
      documentAlpha,
      allowImplausible,
    };
  } catch {
    return refuse('malformed', 'request');
  }
  const doc = validateDocumentRect(request.docRect);
  if (!doc.ok) return doc;
  const raster = validateRgbaRaster(request.raster);
  if (!raster.ok) return raster;
  if (raster.value.width !== doc.value.width || raster.value.height !== doc.value.height) {
    return refuse('size-mismatch', 'raster-document');
  }
  const region = validateAnalysisRegion(request.analysis, doc.value);
  if (!region.ok) return region;
  let documentAlpha: Uint8Array | undefined;
  if (request.documentAlpha !== undefined) {
    const alpha: unknown = request.documentAlpha;
    if (typedArrayKind(alpha) !== 'Uint8Array' || typedArrayLengthOf(alpha) !== doc.value.width * doc.value.height) {
      return refuse('malformed', 'document-alpha');
    }
    documentAlpha = new Uint8Array(alpha as Uint8Array);
  }
  const tensor = preprocessForForeground(orientRaster(raster.value, region.value));
  return {
    ok: true,
    value: Object.freeze({
      fingerprint: request.fingerprint,
      tensor,
      region: region.value,
      docRect: doc.value,
      documentAlpha,
      allowImplausible: request.allowImplausible === true,
    }),
  };
}

const ABORTED: unique symbol = Symbol('aborted');

/** Wire the pure machine to the injected ports. Only fakes are passed in this slice. */
export function createBackgroundSelectionSession(ports: SessionPorts): BackgroundSelectionSession {
  let snapshot: SessionSnapshot = INITIAL_SNAPSHOT;
  let lastToken = 0;
  /** The token whose consent grant is in flight, if any (a grant for another request is not blocked). */
  let grantingToken: number | null = null;
  const prepared = new Map<number, PreparedRequest>();
  const controllers = new Map<number, AbortController>();
  const purpose = U2NETP_CANDIDATE.purpose;
  const model = U2NETP_CANDIDATE.family;

  /** Keep only the request that can still predict: the active one, or the newest one still waiting to begin. */
  const prune = () => {
    const state = snapshot.state;
    const keep = new Set<number>();
    if (state.status === 'predicting' || state.status === 'consent-needed') keep.add(state.token);
    if (lastToken > snapshot.highestToken) keep.add(lastToken);
    for (const token of [...prepared.keys()]) if (!keep.has(token)) prepared.delete(token);
    for (const [token, controller] of [...controllers]) {
      if (!keep.has(token)) {
        controllers.delete(token);
        controller.abort();
      }
    }
  };

  /** A request still waiting for readiness is abandoned by moving `lastToken` past it (it will not begin). */
  const abandonPending = () => {
    if (lastToken > snapshot.highestToken) lastToken += 1;
  };

  const dispatch = (event: SessionEvent): Promise<void> => {
    const step = reduceSession(snapshot, event);
    snapshot = step.snapshot;
    const pending: Promise<void>[] = [];
    for (const effect of step.effects) {
      if (effect.kind === 'command') {
        try {
          ports.onCommand(effect.command);
        } catch {
          snapshot = reduceSession(snapshot, { type: 'commit-failed', token: effect.token }).snapshot;
        }
      } else {
        pending.push(runPrediction(effect.token));
      }
    }
    prune();
    return Promise.all(pending).then(() => undefined);
  };

  const runPrediction = async (token: number): Promise<void> => {
    const request = prepared.get(token);
    if (!request) return;
    const controller = new AbortController();
    controllers.set(token, controller);
    const aborted = new Promise<typeof ABORTED>((resolve) => {
      controller.signal.addEventListener('abort', () => resolve(ABORTED), { once: true });
    });
    let result: SemanticResult<BackgroundCoverage>;
    try {
      let output: unknown;
      try {
        output = await Promise.race([ports.predictor.predict(request.tensor, controller.signal), aborted]);
      } finally {
        // Only still-pending work is ever aborted: a settled prediction's signal must not fire afterwards.
        if (controllers.get(token) === controller) controllers.delete(token);
      }
      if (output === ABORTED) return;
      const foreground = foregroundFromPrediction(output, request.region, {
        allowImplausible: request.allowImplausible,
      });
      result = foreground.ok
        ? selectBackground(
            foreground.value,
            request.docRect,
            request.documentAlpha ? { documentAlpha: request.documentAlpha } : {}
          )
        : foreground;
    } catch {
      result = refuse('no-result', 'predictor-failed', MANUAL_REFINEMENT_HINT);
    }
    await dispatch({ type: 'prediction-settled', token, fingerprint: request.fingerprint, result });
  };

  const currentToken = (): number | null => tokenOf(snapshot.state);

  return Object.freeze({
    snapshot: () => snapshot,
    retainedRequests: () => prepared.size,
    async start(request: StartRequest): Promise<SemanticResult<number>> {
      const ready = prepare(request);
      if (!ready.ok) return ready;
      lastToken += 1;
      const token = lastToken;
      prepared.set(token, ready.value);
      // The request asserts the document it was made for: record it before waiting, so a change that arrives DURING
      // the readiness wait still makes the begin stale, and a new request after Apply or reset is not. A request for
      // an older revision than the known document is not adopted: it begins at once and ends `stale`.
      void dispatch({ type: 'request-asserted', fingerprint: ready.value.fingerprint });
      const known = snapshot.document;
      if (!known || !sameFingerprint(known, ready.value.fingerprint)) {
        await dispatch({ type: 'begin', token, fingerprint: ready.value.fingerprint, readiness: 'failed' });
        return { ok: true, value: token };
      }
      let readiness: ModelReadiness | 'failed';
      try {
        readiness = await ports.readiness.ensureModelReady({ model, purpose, consent: 'ask' });
      } catch {
        readiness = 'failed';
      }
      if (token !== lastToken) {
        prune();
        return { ok: true, value: token };
      }
      await dispatch({ type: 'begin', token, fingerprint: ready.value.fingerprint, readiness });
      return { ok: true, value: token };
    },
    async grantConsent(): Promise<void> {
      const state = snapshot.state;
      if (state.status !== 'consent-needed' || grantingToken === state.token) return;
      grantingToken = state.token;
      let readiness: ModelReadiness | 'failed';
      try {
        readiness = await ports.readiness.ensureModelReady({ model, purpose, consent: 'granted' });
      } catch {
        readiness = 'failed';
      } finally {
        if (grantingToken === state.token) grantingToken = null;
      }
      await dispatch({
        type: 'consent-resolved',
        token: state.token,
        readiness: readiness === 'consent-needed' ? 'denied' : readiness,
      });
    },
    declineConsent(): void {
      const token = currentToken();
      if (token !== null) void dispatch({ type: 'consent-resolved', token, readiness: 'denied' });
    },
    documentChanged(fingerprint: Fingerprint): void {
      const copy = safeFingerprint(fingerprint);
      if (copy) void dispatch({ type: 'document-changed', fingerprint: copy });
    },
    apply(fingerprint: Fingerprint, threshold?: number): void {
      const copy = safeFingerprint(fingerprint);
      const token = currentToken();
      if (copy && token !== null) void dispatch({ type: 'apply', token, fingerprint: copy, threshold });
    },
    cancel(): void {
      abandonPending();
      const token = currentToken();
      if (token !== null) void dispatch({ type: 'cancel', token });
      else prune();
    },
    reset(): void {
      abandonPending();
      void dispatch({ type: 'reset' });
    },
  });
}
