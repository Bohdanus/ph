/**
 * PEWORK-158 (ADR 0010): the Select Background session machine with FAKE readiness and predictor ports.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as preprocessing from '../preprocess.ts';
import type { PredictorTensor } from '../preprocess.ts';
import {
  INITIAL_SNAPSHOT,
  createBackgroundSelectionSession,
  reduceSession,
  replayCommand,
  type Fingerprint,
  type ModelReadiness,
  type ReplaceSelectionCommand,
} from '../session.ts';
import { PREDICTOR_SIZE, U2NETP_CANDIDATE } from '../types.ts';

const S = PREDICTOR_SIZE;
const fp = (revision: number, layerId = 'layer-1', documentId = 'doc-1'): Fingerprint => ({
  documentId,
  layerId,
  revision,
});

const diskMap = (radius = 90, inside = 0.95, outside = 0.05) => {
  const data = new Float32Array(S * S);
  for (let y = 0; y < S; y += 1)
    for (let x = 0; x < S; x += 1) data[y * S + x] = (x - 160) ** 2 + (y - 160) ** 2 <= radius ** 2 ? inside : outside;
  return { kind: 'probabilities' as const, width: S, height: S, data };
};

const DOC = { width: 32, height: 24 };
const raster = () => ({ ...DOC, data: new Uint8Array(32 * 24 * 4).map((_, i) => (i * 7) % 256) });
const request = (revision = 1, extra: Record<string, unknown> = {}) => ({
  fingerprint: fp(revision),
  raster: raster(),
  docRect: DOC,
  ...extra,
});

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void };
const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/** A recording harness: every port call is logged; predictions are released by the test. */
function harness(
  readinessAnswers: ModelReadiness[] = ['ready'],
  onCommand: (command: ReplaceSelectionCommand) => void = () => undefined
) {
  const readinessCalls: string[] = [];
  const predictions: Deferred<unknown>[] = [];
  const signals: AbortSignal[] = [];
  const tensors: PredictorTensor[] = [];
  const commands: ReplaceSelectionCommand[] = [];
  const session = createBackgroundSelectionSession({
    readiness: {
      async ensureModelReady(req) {
        readinessCalls.push(`${req.model}:${req.consent}`);
        expect(req.purpose).toBe(U2NETP_CANDIDATE.purpose);
        return readinessAnswers.shift() ?? 'ready';
      },
    },
    predictor: {
      predict(tensor, signal) {
        tensors.push(tensor);
        signals.push(signal);
        const d = deferred<unknown>();
        predictions.push(d);
        return d.promise;
      },
    },
    onCommand: (command) => {
      onCommand(command);
      commands.push(command);
    },
  });
  return { session, readinessCalls, predictions, tensors, commands, signals };
}

const flush = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

describe('happy path: idle -> predicting -> previewing -> applied', () => {
  it('predicts once, previews the soft background, and Apply emits exactly one replace-selection command', async () => {
    const h = harness();
    expect(h.session.snapshot().state.status).toBe('idle');
    const started = h.session.start(request());
    await flush();
    expect(h.session.snapshot().state.status).toBe('predicting');
    expect(h.tensors).toHaveLength(1);
    expect(h.tensors[0]!.dims).toEqual([1, 3, 320, 320]);
    h.predictions[0]!.resolve(diskMap());
    await started;
    const state = h.session.snapshot().state;
    if (state.status !== 'previewing') throw new Error(state.status);
    expect(state.background.width).toBe(32);
    expect(state.background.data[0]).toBe(255); // corner: background
    expect(state.background.data[12 * 32 + 16]).toBe(0); // centre: subject

    h.session.apply(fp(1));
    h.session.apply(fp(1));
    expect(h.commands).toHaveLength(1);
    const command = h.commands[0]!;
    expect(command.kind).toBe('replace-selection');
    expect(command.source).toBe('select-background');
    expect(command.softMask).toBe(state.background);
    expect(command.mask.width).toBeGreaterThan(0);
    expect(h.session.snapshot().state.status).toBe('applied');
    expect(h.readinessCalls).toEqual(['u2netp:ask']);
  });

  it('applies the transparent-area rule from a copied document alpha (later caller mutation has no effect)', async () => {
    const h = harness();
    const alpha = new Uint8Array(32 * 24).fill(255);
    alpha[12 * 32 + 16] = 0;
    const started = h.session.start(request(1, { documentAlpha: alpha }));
    alpha.fill(0);
    await flush();
    h.predictions[0]!.resolve(diskMap());
    await started;
    const state = h.session.snapshot().state;
    if (state.status !== 'previewing') throw new Error(state.status);
    expect(state.background.data[12 * 32 + 16]).toBe(255);
    expect(state.background.data[12 * 32 + 15]).toBe(0);
  });

  it('undo, redo and replay re-use the command data and never reach the predictor', async () => {
    const h = harness();
    const started = h.session.start(request());
    await flush();
    h.predictions[0]!.resolve(diskMap());
    await started;
    h.session.apply(fp(1));
    const command = h.commands[0]!;
    const predictCalls = h.tensors.length;
    // A minimal fake history: entries hold the command; undo restores the previous selection, redo/replay re-apply.
    const applied: unknown[] = [];
    const history = [command];
    const replay = () => applied.push(replayCommand(history[0]!));
    applied.push(null); // undo -> previous (empty) selection
    replay(); // redo
    replay(); // replay from a saved history
    expect(h.tensors.length).toBe(predictCalls);
    expect(h.readinessCalls).toEqual(['u2netp:ask']);
    expect(applied[1]).toEqual({ mask: command.mask, softMask: command.softMask });
  });
});

describe('consent (PEWORK-1025 port)', () => {
  it('waits in consent-needed without predicting; grant asks the port again with consent granted', async () => {
    const h = harness(['consent-needed', 'ready']);
    await h.session.start(request());
    expect(h.session.snapshot().state.status).toBe('consent-needed');
    expect(h.tensors).toHaveLength(0);
    const granted = h.session.grantConsent();
    await flush();
    expect(h.readinessCalls).toEqual(['u2netp:ask', 'u2netp:granted']);
    expect(h.session.snapshot().state.status).toBe('predicting');
    h.predictions[0]!.resolve(diskMap());
    await granted;
    expect(h.session.snapshot().state.status).toBe('previewing');
  });

  it('decline -> denied, and the predictor is never called', async () => {
    const h = harness(['consent-needed']);
    await h.session.start(request());
    h.session.declineConsent();
    expect(h.session.snapshot().state.status).toBe('denied');
    expect(h.tensors).toHaveLength(0);
  });

  it('a port that says denied, or throws, never predicts', async () => {
    const h = harness(['denied']);
    await h.session.start(request());
    expect(h.session.snapshot().state.status).toBe('denied');
    const t = createBackgroundSelectionSession({
      readiness: {
        ensureModelReady: () => Promise.reject(new Error('offline')),
      },
      predictor: {
        predict: () => {
          throw new Error('must not be called');
        },
      },
      onCommand: () => undefined,
    });
    await t.start(request());
    expect(t.snapshot().state).toMatchObject({ status: 'no-result', refusal: { detail: 'readiness-failed' } });
  });
});

describe('stale guard: request tokens and the document/layer/revision fingerprint', () => {
  it('a document change while predicting makes the request stale, and its late result changes nothing', async () => {
    const h = harness();
    const a = h.session.start(request(1));
    await flush();
    h.session.documentChanged(fp(2));
    expect(h.session.snapshot().state.status).toBe('stale');
    h.predictions[0]!.resolve(diskMap());
    await a;
    expect(h.session.snapshot().state.status).toBe('stale');
    expect(h.commands).toHaveLength(0);
  });

  it('late A cannot affect current B (A resolves after B started, before and after B resolves)', async () => {
    for (const order of ['a-first', 'b-first'] as const) {
      const h = harness();
      const a = h.session.start(request(1));
      await flush();
      h.session.documentChanged(fp(2));
      const b = h.session.start(request(2));
      await flush();
      expect(h.session.snapshot().state).toMatchObject({ status: 'predicting', token: 2 });
      const [pa, pb] = h.predictions;
      if (order === 'a-first') {
        pa!.resolve(diskMap(40));
        await a;
        expect(h.session.snapshot().state).toMatchObject({ status: 'predicting', token: 2 });
        pb!.resolve(diskMap());
        await b;
      } else {
        pb!.resolve(diskMap());
        await b;
        pa!.resolve(diskMap(40));
        await a;
      }
      const state = h.session.snapshot().state;
      if (state.status !== 'previewing') throw new Error(state.status);
      expect(state.token).toBe(2);
      expect(state.fingerprint).toEqual(fp(2));
      expect(state.background.data[12 * 32 + 16]).toBe(0);
    }
  });

  it('a newer start supersedes an older one even without a document change', async () => {
    const h = harness();
    const a = h.session.start(request(1));
    await flush();
    const b = h.session.start(request(1));
    await flush();
    h.predictions[0]!.resolve(diskMap());
    await a;
    expect(h.session.snapshot().state).toMatchObject({ status: 'predicting', token: 2 });
    h.predictions[1]!.resolve(diskMap());
    await b;
    expect(h.session.snapshot().state).toMatchObject({ status: 'previewing', token: 2 });
  });

  it('a late readiness answer for A cannot begin A after B has begun', async () => {
    const answers: Deferred<ModelReadiness>[] = [];
    const predicted: Deferred<unknown>[] = [];
    const session = createBackgroundSelectionSession({
      readiness: {
        ensureModelReady() {
          const d = deferred<ModelReadiness>();
          answers.push(d);
          return d.promise;
        },
      },
      predictor: {
        predict() {
          const d = deferred<unknown>();
          predicted.push(d);
          return d.promise;
        },
      },
      onCommand: () => undefined,
    });
    const a = session.start(request(1));
    const b = session.start(request(1));
    answers[1]!.resolve('ready');
    await flush();
    answers[0]!.resolve('ready');
    await flush();
    expect(session.snapshot().state).toMatchObject({ status: 'predicting', token: 2 });
    expect(predicted).toHaveLength(1);
    predicted[0]!.resolve(diskMap());
    await Promise.all([a, b]);
    expect(session.snapshot().state).toMatchObject({ status: 'previewing', token: 2 });
  });

  it('Apply against a different layer or revision is stale and emits no command', async () => {
    for (const other of [fp(2), fp(1, 'layer-2'), fp(1, 'layer-1', 'doc-2')]) {
      const h = harness();
      const s = h.session.start(request(1));
      await flush();
      h.predictions[0]!.resolve(diskMap());
      await s;
      h.session.apply(other);
      expect(h.session.snapshot().state.status).toBe('stale');
      expect(h.commands).toHaveLength(0);
    }
  });

  it('cancel while predicting -> cancelled; the late result is ignored', async () => {
    const h = harness();
    const s = h.session.start(request());
    await flush();
    h.session.cancel();
    h.predictions[0]!.resolve(diskMap());
    await s;
    expect(h.session.snapshot().state.status).toBe('cancelled');
  });
});

describe('no-result and implausible: manual refinement, never an all-selected background', () => {
  const settle = async (output: unknown | Error, extra: Record<string, unknown> = {}) => {
    const h = harness();
    const s = h.session.start(request(1, extra));
    await flush();
    if (output instanceof Error) h.predictions[0]!.reject(output);
    else h.predictions[0]!.resolve(output);
    await s;
    return h.session.snapshot().state;
  };

  it('NaN output, constant output, logits and a thrown predictor all end in no-result', async () => {
    const nan = diskMap();
    nan.data[5] = Number.NaN;
    expect(await settle(nan)).toMatchObject({
      status: 'no-result',
      refusal: { code: 'no-result', detail: 'nonfinite', hint: 'manual-refinement' },
    });
    expect(await settle(diskMap(90, 0.4, 0.4))).toMatchObject({ status: 'no-result', refusal: { detail: 'constant' } });
    expect(await settle({ ...diskMap(), kind: 'logits' })).toMatchObject({
      status: 'no-result',
      refusal: { code: 'unsupported-output' },
    });
    expect(await settle(new Error('gpu lost'))).toMatchObject({
      status: 'no-result',
      refusal: { detail: 'predictor-failed', hint: 'manual-refinement' },
    });
  });

  it('an implausible mask is refused unless the caller opted in', async () => {
    expect(await settle(diskMap(200))).toMatchObject({
      status: 'no-result',
      refusal: { code: 'implausible', detail: 'above-max' },
    });
    expect((await settle(diskMap(200), { allowImplausible: true })).status).toBe('previewing');
  });

  it('a malformed request is refused before any port is called', async () => {
    const h = harness();
    expect(await h.session.start({ ...request(), docRect: { width: 31, height: 24 } })).toMatchObject({
      ok: false,
      refusal: { code: 'size-mismatch' },
    });
    expect(await h.session.start({ ...request(), fingerprint: { documentId: 'd' } as never })).toMatchObject({
      ok: false,
      refusal: { detail: 'fingerprint' },
    });
    expect(await h.session.start({ ...request(), documentAlpha: new Uint8Array(5) })).toMatchObject({
      ok: false,
      refusal: { detail: 'document-alpha' },
    });
    expect(h.readinessCalls).toHaveLength(0);
    expect(h.session.snapshot().state.status).toBe('idle');
  });
});

describe('reduceSession is pure and token-guarded', () => {
  it('ignores a begin whose token was already used, even after reset', () => {
    const first = reduceSession(INITIAL_SNAPSHOT, { type: 'begin', token: 1, fingerprint: fp(1), readiness: 'ready' });
    expect(first.effects).toEqual([{ kind: 'predict', token: 1 }]);
    const reset = reduceSession(first.snapshot, { type: 'reset' });
    expect(reset.snapshot.state.status).toBe('idle');
    const replayed = reduceSession(reset.snapshot, { type: 'begin', token: 1, fingerprint: fp(1), readiness: 'ready' });
    expect(replayed.snapshot).toBe(reset.snapshot);
    expect(replayed.effects).toEqual([]);
  });

  it('a begin for an older revision than the known document is stale immediately (no predict effect)', () => {
    const known = reduceSession(INITIAL_SNAPSHOT, { type: 'document-changed', fingerprint: fp(3) });
    const step = reduceSession(known.snapshot, { type: 'begin', token: 1, fingerprint: fp(2), readiness: 'ready' });
    expect(step.snapshot.state.status).toBe('stale');
    expect(step.effects).toEqual([]);
  });

  it('a settled event with a foreign token, or in a non-predicting state, is a no-op', () => {
    const begun = reduceSession(INITIAL_SNAPSHOT, {
      type: 'begin',
      token: 4,
      fingerprint: fp(1),
      readiness: 'ready',
    }).snapshot;
    const result = { ok: false as const, refusal: { code: 'no-result' as const, detail: 'x' } };
    expect(reduceSession(begun, { type: 'prediction-settled', token: 3, fingerprint: fp(1), result }).snapshot).toBe(
      begun
    );
    expect(
      reduceSession(INITIAL_SNAPSHOT, { type: 'prediction-settled', token: 4, fingerprint: fp(1), result }).snapshot
    ).toBe(INITIAL_SNAPSHOT);
    expect(reduceSession(begun, { type: 'apply', token: 4, fingerprint: fp(1) }).snapshot).toBe(begun);
  });
});

describe('review fixes: repeat requests, retention, consent races, hostile input, commit failure, abort', () => {
  const preview = async (h: ReturnType<typeof harness>, revision: number) => {
    const started = h.session.start(request(revision));
    await flush();
    h.predictions[h.predictions.length - 1]!.resolve(diskMap());
    await started;
    expect(h.session.snapshot().state.status).toBe('previewing');
  };

  it('start(rev 1) -> apply -> start(rev 2) works, and again after reset (Apply changes the revision)', async () => {
    const h = harness();
    await preview(h, 1);
    h.session.apply(fp(1));
    expect(h.session.snapshot().state.status).toBe('applied');
    await preview(h, 2);
    h.session.reset();
    await preview(h, 3);
    expect(h.session.snapshot().state).toMatchObject({ status: 'previewing', fingerprint: fp(3) });
  });

  it('a document change DURING the readiness wait still makes the begin stale', async () => {
    const answer = deferred<ModelReadiness>();
    let predicted = 0;
    const session = createBackgroundSelectionSession({
      readiness: { ensureModelReady: () => answer.promise },
      predictor: {
        predict: () => {
          predicted += 1;
          return Promise.resolve(diskMap());
        },
      },
      onCommand: () => undefined,
    });
    const started = session.start(request(1));
    session.documentChanged(fp(2));
    answer.resolve('ready');
    await started;
    expect(session.snapshot().state.status).toBe('stale');
    expect(predicted).toBe(0);
    expect(session.retainedRequests()).toBe(0);
  });

  it('retains at most the one live request, and none once it ends (denied, stale, previewing, declined)', async () => {
    const denied = harness(['denied']);
    await denied.session.start(request());
    expect(denied.session.retainedRequests()).toBe(0);

    const h = harness();
    const a = h.session.start(request(1));
    await flush();
    expect(h.session.retainedRequests()).toBe(1);
    const b = h.session.start(request(1));
    await flush();
    expect(h.session.retainedRequests()).toBe(1);
    h.predictions[1]!.resolve(diskMap());
    h.predictions[0]!.resolve(diskMap());
    await Promise.all([a, b]);
    expect(h.session.retainedRequests()).toBe(0);

    const stale = harness();
    const s = stale.session.start(request(1));
    await flush();
    stale.session.documentChanged(fp(9));
    expect(stale.session.retainedRequests()).toBe(0);
    stale.predictions[0]!.resolve(diskMap());
    await s;

    const consent = harness(['consent-needed']);
    await consent.session.start(request());
    expect(consent.session.retainedRequests()).toBe(1);
    consent.session.declineConsent();
    expect(consent.session.retainedRequests()).toBe(0);
  });

  it('two grantConsent calls in flight ask the port once', async () => {
    const h = harness(['consent-needed', 'ready']);
    await h.session.start(request());
    const g1 = h.session.grantConsent();
    const g2 = h.session.grantConsent();
    await flush();
    expect(h.readinessCalls).toEqual(['u2netp:ask', 'u2netp:granted']);
    h.predictions[0]!.resolve(diskMap());
    await Promise.all([g1, g2]);
    expect(h.session.snapshot().state.status).toBe('previewing');
  });

  it('documentChanged and apply ignore null, malformed and throwing fingerprints without throwing', async () => {
    const h = harness();
    await preview(h, 1);
    const throwing = Object.defineProperty({}, 'documentId', {
      get() {
        throw new Error('boom');
      },
    });
    for (const bad of [null, undefined, 7, { documentId: 'doc-1' }, throwing]) {
      expect(() => h.session.documentChanged(bad as never)).not.toThrow();
      expect(() => h.session.apply(bad as never)).not.toThrow();
    }
    expect(h.session.snapshot().state.status).toBe('previewing');
    expect(h.commands).toHaveLength(0);
  });

  it('a throwing command consumer leaves the request previewing so Apply can be retried', async () => {
    let failures = 1;
    const h = harness(['ready'], () => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('store busy');
      }
    });
    await preview(h, 1);
    h.session.apply(fp(1));
    expect(h.session.snapshot().state.status).toBe('previewing');
    expect(h.commands).toHaveLength(0);
    h.session.apply(fp(1));
    expect(h.session.snapshot().state.status).toBe('applied');
    expect(h.commands).toHaveLength(1);
  });

  it('cancel aborts the predictor signal and start resolves even if the predictor never settles', async () => {
    const h = harness();
    const started = h.session.start(request());
    await flush();
    expect(h.signals[0]!.aborted).toBe(false);
    h.session.cancel();
    expect(h.signals[0]!.aborted).toBe(true);
    await started;
    expect(h.session.snapshot().state.status).toBe('cancelled');
  });

  it('a superseded request has its signal aborted; the live one does not', async () => {
    const h = harness();
    const a = h.session.start(request(1));
    await flush();
    const b = h.session.start(request(1));
    await flush();
    expect(h.signals[0]!.aborted).toBe(true);
    expect(h.signals[1]!.aborted).toBe(false);
    h.predictions[1]!.resolve(diskMap());
    await Promise.all([a, b]);
    expect(h.session.snapshot().state).toMatchObject({ status: 'previewing', token: 2 });
  });

  it('cancel while waiting for readiness abandons the pending request', async () => {
    const answer = deferred<ModelReadiness>();
    let predicted = 0;
    const session = createBackgroundSelectionSession({
      readiness: { ensureModelReady: () => answer.promise },
      predictor: {
        predict: () => {
          predicted += 1;
          return Promise.resolve(diskMap());
        },
      },
      onCommand: () => undefined,
    });
    const started = session.start(request(1));
    session.cancel();
    answer.resolve('ready');
    await started;
    expect(predicted).toBe(0);
    expect(session.retainedRequests()).toBe(0);
  });

  it('replayCommand hands out a copy of the soft mask: writing into it cannot change the stored command', async () => {
    const h = harness();
    await preview(h, 1);
    h.session.apply(fp(1));
    const command = h.commands[0]!;
    const before = [...command.softMask.data];
    const replayed = replayCommand(command);
    replayed.softMask.data.fill(7);
    expect([...command.softMask.data]).toEqual(before);
    expect(replayCommand(command).softMask.data).not.toBe(command.softMask.data);
  });
});

describe('re-review fixes: no backwards fingerprint, signal only for pending work, request nonce, per-request consent', () => {
  it('start for an OLDER revision than the known document ends stale at once: no readiness, no predictor, no command', async () => {
    const h = harness();
    h.session.documentChanged(fp(2));
    await h.session.start(request(1));
    expect(h.session.snapshot().state.status).toBe('stale');
    expect(h.session.snapshot().document).toEqual(fp(2));
    expect(h.readinessCalls).toHaveLength(0);
    expect(h.tensors).toHaveLength(0);
    h.session.apply(fp(1));
    h.session.apply(fp(2));
    expect(h.commands).toHaveLength(0);
    expect(h.session.retainedRequests()).toBe(0);
  });

  it('start on another layer at an OLDER document revision is stale too: no ports, no command', async () => {
    const h = harness();
    h.session.documentChanged(fp(5, 'layer-2'));
    await h.session.start(request(4));
    expect(h.session.snapshot().state.status).toBe('stale');
    expect(h.session.snapshot().document).toEqual(fp(5, 'layer-2'));
    expect(h.readinessCalls).toHaveLength(0);
    expect(h.tensors).toHaveLength(0);
    h.session.apply(fp(4));
    h.session.apply(fp(5, 'layer-2'));
    expect(h.commands).toHaveLength(0);
  });

  it('request-asserted adopts null, another document, and same-document revisions >= the known one (any layer)', () => {
    const at = (doc: Fingerprint | null) => ({ ...INITIAL_SNAPSHOT, document: doc });
    const assert = (doc: Fingerprint | null, f: Fingerprint) =>
      reduceSession(at(doc), { type: 'request-asserted', fingerprint: f }).snapshot.document;
    expect(assert(null, fp(1))).toEqual(fp(1));
    expect(assert(fp(5), fp(5))).toEqual(fp(5));
    expect(assert(fp(5), fp(6))).toEqual(fp(6));
    expect(assert(fp(5), fp(4))).toEqual(fp(5));
    expect(assert(fp(5), fp(1, 'layer-2'))).toEqual(fp(5));
    expect(assert(fp(5), fp(5, 'layer-2'))).toEqual(fp(5, 'layer-2'));
    expect(assert(fp(5, 'layer-2'), fp(4, 'layer-1'))).toEqual(fp(5, 'layer-2'));
    expect(assert(fp(5), fp(1, 'layer-1', 'doc-2'))).toEqual(fp(1, 'layer-1', 'doc-2'));
  });

  it('a successful prediction does not abort its signal afterwards', async () => {
    const h = harness();
    const started = h.session.start(request(1));
    await flush();
    h.predictions[0]!.resolve(diskMap());
    await started;
    h.session.apply(fp(1));
    h.session.reset();
    expect(h.signals[0]!.aborted).toBe(false);
  });

  it('every command carries the request token; a retry after commit-failed carries the same one', async () => {
    let failures = 1;
    const seen: number[] = [];
    const h = harness(['ready'], (command) => {
      seen.push(command.requestToken);
      if (failures > 0) {
        failures -= 1;
        throw new Error('store busy');
      }
    });
    const started = h.session.start(request(1));
    await flush();
    h.predictions[0]!.resolve(diskMap());
    await started;
    h.session.apply(fp(1));
    h.session.apply(fp(1));
    expect(seen).toEqual([1, 1]);
    expect(h.commands[0]!.requestToken).toBe(1);
  });

  it('a grant still in flight for a cancelled request does not block the grant of a newer one', async () => {
    const calls: string[] = [];
    const answers: Deferred<ModelReadiness>[] = [];
    const session = createBackgroundSelectionSession({
      readiness: {
        ensureModelReady(req) {
          calls.push(req.consent);
          if (req.consent === 'ask') return Promise.resolve('consent-needed');
          const d = deferred<ModelReadiness>();
          answers.push(d);
          return d.promise;
        },
      },
      predictor: { predict: () => Promise.resolve(diskMap()) },
      onCommand: () => undefined,
    });
    await session.start(request(1));
    const grantA = session.grantConsent();
    session.cancel();
    await session.start(request(1));
    expect(session.snapshot().state).toMatchObject({ status: 'consent-needed', token: 2 });
    const grantB = session.grantConsent();
    expect(calls).toEqual(['ask', 'granted', 'ask', 'granted']);
    answers[1]!.resolve('ready');
    answers[0]!.resolve('ready');
    await Promise.all([grantA, grantB]);
    expect(session.snapshot().state).toMatchObject({ status: 'previewing', token: 2 });
  });
});

describe('raster preparation at the semantic readiness boundary', () => {
  const analysis = { x: 2, y: 3, width: 28, height: 16, orientation: 1 };

  const input = (revision = 1) =>
    request(revision, { analysis, documentAlpha: new Uint8Array(DOC.width * DOC.height).fill(255) });

  function meter() {
    const Original = globalThis.Uint8Array;
    const rasterBytes = DOC.width * DOC.height * 4;
    const alphaBytes = DOC.width * DOC.height;
    const cropBytes = analysis.width * analysis.height * 4;
    const allocations: number[] = [];
    vi.stubGlobal(
      'Uint8Array',
      new Proxy(Original, {
        construct(target, args, newTarget) {
          const supplied = args[0];
          const bytes =
            typeof supplied === 'number' ? supplied : supplied instanceof Original ? supplied.byteLength : 0;
          if (bytes === rasterBytes || bytes === alphaBytes || bytes === cropBytes) allocations.push(bytes);
          return Reflect.construct(target, args, newTarget);
        },
      })
    );
    return { allocations, preprocess: vi.spyOn(preprocessing, 'preprocessForForeground') };
  }

  function offlineSession(answer: () => Promise<ModelReadiness>) {
    const prediction = diskMap();
    const readiness = vi.fn(answer);
    const predict = vi.fn(async (_tensor: PredictorTensor) => prediction);
    const session = createBackgroundSelectionSession({
      readiness: { ensureModelReady: readiness },
      predictor: { predict },
      onCommand: vi.fn(),
    });
    return { session, readiness, predict };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    { label: 'malformed', width: 0, height: 12, refusal: 'malformed' },
    { label: 'over the document cap', width: 4097, height: 4096, refusal: 'too-large' },
  ])('refuses a $label shape before internal preparation or readiness even with a tiny crop', async (row) => {
    const docRect = { width: row.width, height: row.height };
    const pending = request(1, {
      docRect,
      raster: { ...docRect, data: new Uint8Array(4) },
      analysis: { x: 0, y: 0, width: 1, height: 1, orientation: 1 },
    });
    const h = offlineSession(async () => 'ready');
    const preparation = meter();

    expect(await h.session.start(pending)).toMatchObject({ ok: false, refusal: { code: row.refusal } });
    expect(preparation.allocations).toEqual([]);
    expect(preparation.preprocess).not.toHaveBeenCalled();
    expect(h.readiness).not.toHaveBeenCalled();
    expect(h.predict).not.toHaveBeenCalled();
  });

  // Convert these witnesses to ordinary tests when raster preparation moves behind admission.
  it.fails('checks a malformed crop before it copies the whole raster', async () => {
    const pending = request(1, { analysis: { ...analysis, x: DOC.width } });
    const h = offlineSession(async () => 'ready');
    const preparation = meter();

    expect(await h.session.start(pending)).toMatchObject({
      ok: false,
      refusal: { detail: 'analysis-region-outside-document' },
    });
    expect(h.readiness).not.toHaveBeenCalled();
    expect(h.predict).not.toHaveBeenCalled();
    expect(preparation.preprocess).not.toHaveBeenCalled();
    expect(preparation.allocations).toEqual([]);
  });

  it.fails.each([
    { label: 'denied', answer: 'denied', status: 'denied', cancel: false },
    { label: 'consent-needed', answer: 'consent-needed', status: 'consent-needed', cancel: false },
    { label: 'cancelled before readiness', answer: 'ready', status: 'idle', cancel: true },
  ] as const)('does not prepare a cold request that is $label', async (row) => {
    const pending = input();
    const gate = deferred<ModelReadiness>();
    const h = offlineSession(() => gate.promise);
    const preparation = meter();

    const started = h.session.start(pending);
    expect(h.readiness).toHaveBeenCalledOnce();
    const heldRequests = [...preparation.allocations];
    if (row.cancel) h.session.cancel();
    gate.resolve(row.answer);
    await started;

    expect(h.session.snapshot().state.status).toBe(row.status);
    expect(h.predict).not.toHaveBeenCalled();
    expect(heldRequests).toEqual([]);
    expect(preparation.allocations).toEqual([]);
    expect(preparation.preprocess).not.toHaveBeenCalled();
  });

  it.fails('rejects a known obsolete fingerprint before copying or checking readiness', async () => {
    const pending = input(1);
    const h = offlineSession(async () => 'ready');
    h.session.documentChanged(fp(2));
    const preparation = meter();

    await h.session.start(pending);

    expect(h.session.snapshot().state.status).toBe('stale');
    expect(h.readiness).not.toHaveBeenCalled();
    expect(h.predict).not.toHaveBeenCalled();
    expect(preparation.allocations).toEqual([]);
    expect(preparation.preprocess).not.toHaveBeenCalled();
  });

  it.fails('prepares only the current raster when a superseded request becomes ready late', async () => {
    const first = input(1);
    const second = input(2);
    const gates = [deferred<ModelReadiness>(), deferred<ModelReadiness>()];
    const answers = [...gates];
    const h = offlineSession(() => answers.shift()!.promise);
    const preparation = meter();

    const a = h.session.start(first);
    const b = h.session.start(second);
    const heldRequests = [...preparation.allocations];
    gates[1]!.resolve('ready');
    await b;
    gates[0]!.resolve('ready');
    await a;

    expect(h.session.snapshot().state).toMatchObject({ status: 'previewing', fingerprint: fp(2) });
    expect(h.predict).toHaveBeenCalledOnce();
    expect(heldRequests).toEqual([]);
    expect(preparation.preprocess).toHaveBeenCalledOnce();
  });

  it('prepares the accepted input once and returns the ordinary mask with fake readiness and prediction', async () => {
    const pending = input();
    const original = pending.raster.data.slice();
    const h = offlineSession(async () => 'ready');
    const preparation = meter();

    await h.session.start(pending);

    const state = h.session.snapshot().state;
    if (state.status !== 'previewing') throw new Error(state.status);
    expect(state.fingerprint).toEqual(fp(1));
    expect(state.background.data[0]).toBe(255);
    expect(state.background.data[12 * DOC.width + 16]).toBe(0);
    expect(preparation.preprocess).toHaveBeenCalledOnce();
    expect(h.predict).toHaveBeenCalledExactlyOnceWith(
      preparation.preprocess.mock.results[0]!.value,
      expect.any(AbortSignal)
    );
    expect(pending.raster.data).toEqual(original);
  });
});
