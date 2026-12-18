/**
 * PEWORK-1026: a thin asynchronous driver around the pure session reducer. It owns no policy: it executes the
 * reducer's effects through injected ports and feeds every answer back as an event carrying the request token.
 *
 * Ports (all injected; nothing here fetches, decodes or touches the DOM):
 * - `modelAccess.ensureModelReady`: the consent slice's gate (PEWORK-1025). Face Selection never downloads itself.
 *   The driver passes an AbortSignal and aborts it as soon as the session leaves `consent-needed` for that request.
 * - `route`: delivers a `FaceWorkerRequest` to a worker and resolves with its raw answer (in tests: the in-process
 *   `runFaceWorkerRequest` over a fake detector).
 * - `capture`: makes the upright detector raster and its transform for a fingerprint, or null.
 * - `currentFingerprint`: the document/layer/revision now.
 * - `commit`: receives the one `ReplaceSelectionCommand` of an explicit Apply; the host records it in history.
 *
 * Every port may throw or reject. A throwing port never leaves the session stuck and never escapes to the caller:
 * model access becomes `unavailable`, capture/route/fingerprint failures during detection become `detection-failed`,
 * an unreadable fingerprint elsewhere is treated as a changed document (`stale`; `start` does nothing), and a throwing
 * or rejected commit has an uncertain outcome. An explicit refusal guarantees no mutation.
 */
import {
  initialFaceSessionState,
  reduceFaceSession,
  type FaceDetectionContext,
  type FaceSessionEffect,
  type FaceSessionEvent,
  type FaceSessionState,
  type ReplaceSelectionCommand,
} from './session.ts';
import {
  FACE_MODEL_KEY,
  FACE_MODEL_PURPOSE,
  MAX_FACES,
  type DetectorRaster,
  type DocumentFingerprint,
  type FaceModelAccessPort,
  type ModelAccessOutcome,
} from './types.ts';
import { FACE_WORKER_PROTOCOL, parseFaceWorkerResponse, type FaceWorkerRequest } from './worker-protocol.ts';

export type FaceCapture = Readonly<{ raster: DetectorRaster; context: FaceDetectionContext }>;

export type FaceSessionPorts = Readonly<{
  modelAccess: FaceModelAccessPort;
  route: (request: FaceWorkerRequest) => Promise<unknown>;
  capture: (fingerprint: DocumentFingerprint) => FaceCapture | null;
  currentFingerprint: () => DocumentFingerprint;
  /** A refused result guarantees no mutation. Throws and rejected promises have an uncertain outcome. */
  commit: (command: ReplaceSelectionCommand) => void | FaceCommitResult | Promise<void | FaceCommitResult>;
}>;

export type FaceCommitResult = Readonly<{ kind: 'committed' }> | Readonly<{ kind: 'refused' }>;

export type FaceSelectionSession = Readonly<{
  start(): void;
  highlight(index: number | null): void;
  pick(index: number): void;
  apply(): void;
  cancel(): void;
  documentChanged(): void;
  getState(): FaceSessionState;
}>;

const OUTCOMES: readonly ModelAccessOutcome[] = ['ready', 'denied', 'cancelled', 'unavailable'];

export function createFaceSelectionSession(ports: FaceSessionPorts): FaceSelectionSession {
  let state = initialFaceSessionState();
  // A synchronous host can notify its own revision change while recording the command.
  let invokingCommit = false;
  const settleCommit = (answer: unknown, token: number): void => {
    let outcome: 'commit-succeeded' | 'commit-failed' | 'commit-uncertain' = 'commit-uncertain';
    try {
      if (
        answer === undefined ||
        (answer !== null && typeof answer === 'object' && 'kind' in answer && answer.kind === 'committed')
      ) {
        outcome = 'commit-succeeded';
      } else if (answer !== null && typeof answer === 'object' && 'kind' in answer && answer.kind === 'refused') {
        outcome = 'commit-failed';
      }
    } catch {
      // An unreadable host result cannot establish whether the command was recorded.
    }
    dispatch({ type: outcome, token });
  };
  /** Open consent requests by token; aborted once the session stops waiting for that token. */
  const consent = new Map<number, AbortController>();

  const readCurrent = (): DocumentFingerprint | null => {
    try {
      return ports.currentFingerprint();
    } catch {
      return null;
    }
  };

  const dispatch = (event: FaceSessionEvent): void => {
    const next = reduceFaceSession(state, event);
    state = next.state;
    const phase = state.phase;
    for (const [token, controller] of consent) {
      if (phase.status !== 'consent-needed' || phase.token !== token) {
        consent.delete(token);
        controller.abort();
      }
    }
    for (const effect of next.effects) execute(effect);
  };

  const ensureModel = async (token: number): Promise<void> => {
    const controller = new AbortController();
    consent.set(token, controller);
    let outcome: ModelAccessOutcome = 'unavailable';
    try {
      const answer: unknown = await ports.modelAccess.ensureModelReady(
        { modelKey: FACE_MODEL_KEY, purpose: FACE_MODEL_PURPOSE },
        controller.signal
      );
      if (OUTCOMES.includes(answer as ModelAccessOutcome)) outcome = answer as ModelAccessOutcome;
    } catch {
      outcome = 'unavailable';
    }
    consent.delete(token); // answered: nothing left to abort
    dispatch({ type: 'model-access', token, outcome });
  };

  const detect = async (token: number, fingerprint: DocumentFingerprint): Promise<void> => {
    // Every read of the port's answer happens inside the try: a missing field or a throwing getter is a failed
    // capture, never an exception that leaves the session in `detecting`.
    let captured: FaceCapture | null;
    try {
      const answer = ports.capture(fingerprint);
      const transform = answer?.context.transform;
      captured =
        answer &&
        transform &&
        answer.raster.width === transform.rasterWidth &&
        answer.raster.height === transform.rasterHeight
          ? answer
          : null;
    } catch {
      captured = null;
    }
    if (!captured) {
      dispatch({ type: 'detection-failed', token });
      return;
    }
    const request: FaceWorkerRequest = {
      type: 'face-detect',
      protocol: FACE_WORKER_PROTOCOL,
      token,
      fingerprint,
      raster: captured.raster,
      options: { maxFaces: MAX_FACES },
    };
    let answer: unknown;
    try {
      answer = await ports.route(request);
    } catch {
      answer = null;
    }
    const response = parseFaceWorkerResponse(answer);
    if (!response || response.type === 'face-detect-error' || response.token !== token) {
      dispatch({ type: 'detection-failed', token });
      return;
    }
    dispatch({
      type: 'detection-result',
      token,
      ranOn: response.fingerprint,
      current: readCurrent(),
      context: captured.context,
      output: response.output,
    });
  };

  function execute(effect: FaceSessionEffect): void {
    switch (effect.kind) {
      case 'ensure-model':
        void ensureModel(effect.token);
        return;
      case 'detect':
        void detect(effect.token, effect.fingerprint);
        return;
      case 'commit': {
        const { token } = effect;
        try {
          invokingCommit = true;
          let result: ReturnType<FaceSessionPorts['commit']>;
          try {
            result = ports.commit(effect.command);
          } finally {
            invokingCommit = false;
          }
          if (result && 'then' in result) {
            void Promise.resolve(result).then(
              (answer) => settleCommit(answer, token),
              () => dispatch({ type: 'commit-uncertain', token })
            );
          } else {
            settleCommit(result, token);
          }
        } catch {
          dispatch({ type: 'commit-uncertain', token });
        }
        return;
      }
    }
  }

  return Object.freeze({
    start: () => {
      const fingerprint = readCurrent();
      if (fingerprint) dispatch({ type: 'start', fingerprint });
    },
    highlight: (index: number | null) => dispatch({ type: 'highlight', index }),
    pick: (index: number) => dispatch({ type: 'pick', index }),
    apply: () => dispatch({ type: 'apply', current: readCurrent() }),
    cancel: () => dispatch({ type: 'cancel' }),
    documentChanged: () => {
      const current = readCurrent();
      const phase = state.phase;
      // The host may synchronously notify the revision it just changed. A different
      // document or layer still invalidates the pending request.
      if (
        invokingCommit &&
        phase.status === 'committing' &&
        current &&
        current.documentId === phase.fingerprint.documentId &&
        current.layerId === phase.fingerprint.layerId
      )
        return;
      dispatch({ type: 'document-changed', current });
    },
    getState: () => state,
  });
}
