import { describe, expect, it } from 'vitest';
import type { PositionedRasterSelectionMask } from '../../../../../contexts/general-types.ts';
import { thresholdCoverage } from '../rasterize.ts';
import {
  initialFaceSessionState,
  reduceFaceSession,
  selectionFromCommand,
  type FaceSessionEvent,
  type FaceSessionState,
  type ReplaceSelectionCommand,
} from '../session.ts';
import { createFaceSelectionSession, type FaceCapture } from '../session-driver.ts';
import {
  FACE_MODEL_KEY,
  FACE_MODEL_PURPOSE,
  MANUAL_ALTERNATIVE,
  type DocumentFingerprint,
  type FaceDetector,
  type ModelAccessOutcome,
} from '../types.ts';
import { runFaceWorkerRequest, type FaceWorkerRequest } from '../worker-protocol.ts';
import { identityTransform, SCENES, syntheticFace } from './face-fixtures.ts';

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

/** A recording fake world: model gate, detector, document and history, all in memory. */
function world() {
  let fingerprint: DocumentFingerprint = { documentId: 'doc-1', layerId: 'layer-1', revision: 1 };
  const modelCalls: unknown[] = [];
  const modelAnswers: Deferred<ModelAccessOutcome>[] = [];
  const detectorCalls: { width: number; maxFaces: number }[] = [];
  const detectorAnswers: Deferred<unknown>[] = [];
  const routeCalls: FaceWorkerRequest[] = [];
  const commits: ReplaceSelectionCommand[] = [];
  const modelSignals: (AbortSignal | undefined)[] = [];
  const faults = { fingerprint: false, commit: false };
  let captureOverride: ((fp: DocumentFingerprint) => FaceCapture | null) | null = null;

  const detector: FaceDetector = {
    detect(raster, options) {
      detectorCalls.push({ width: raster.width, maxFaces: options.maxFaces });
      const answer = deferred<unknown>();
      detectorAnswers.push(answer);
      return answer.promise;
    },
  };
  const session = createFaceSelectionSession({
    modelAccess: {
      ensureModelReady(request, signal) {
        modelCalls.push(request);
        modelSignals.push(signal);
        const answer = deferred<ModelAccessOutcome>();
        modelAnswers.push(answer);
        return answer.promise;
      },
    },
    route: (request) => {
      routeCalls.push(request);
      return runFaceWorkerRequest(request, detector);
    },
    capture: (fp) =>
      captureOverride
        ? captureOverride(fp)
        : {
            raster: { width: 100, height: 100, data: new Uint8ClampedArray(100 * 100 * 4) },
            context: { transform: identityTransform(100, 100), alpha: null },
          },
    currentFingerprint: () => {
      if (faults.fingerprint) throw new Error('document closed');
      return fingerprint;
    },
    commit: (command) => {
      if (faults.commit) throw new Error('history full');
      commits.push(command);
    },
  });
  return {
    session,
    modelCalls,
    modelAnswers,
    detectorCalls,
    detectorAnswers,
    routeCalls,
    commits,
    modelSignals,
    faults,
    bumpRevision: () => {
      fingerprint = { ...fingerprint, revision: fingerprint.revision + 1 };
    },
    setCapture: (fn: (fp: DocumentFingerprint) => FaceCapture | null) => {
      captureOverride = fn;
    },
    status: () => session.getState().phase.status,
  };
}

/** Drive a world to `previewing` (or wherever the output leads) through consent and one detection. */
async function detectWith(w: ReturnType<typeof world>, output: unknown) {
  w.session.start();
  w.modelAnswers.at(-1)!.resolve('ready');
  await flush();
  w.detectorAnswers.at(-1)!.resolve(output);
  await flush();
}

describe('face selection session: explicit apply', () => {
  it('consent, detection and preview never commit; one Apply commits exactly one command and nothing else', async () => {
    const w = world();
    w.session.start();
    expect(w.status()).toBe('consent-needed');
    expect(w.modelCalls).toEqual([{ modelKey: FACE_MODEL_KEY, purpose: FACE_MODEL_PURPOSE }]);
    expect(w.detectorCalls).toHaveLength(0); // nothing runs before the model gate answers
    w.modelAnswers[0]!.resolve('ready');
    await flush();
    expect(w.status()).toBe('detecting');
    expect(w.detectorCalls).toEqual([{ width: 100, maxFaces: 8 }]);
    w.detectorAnswers[0]!.resolve(SCENES.single());
    await flush();
    expect(w.status()).toBe('previewing');
    w.session.highlight(0); // hover
    w.session.highlight(null);
    expect(w.commits).toHaveLength(0);

    w.session.apply();
    expect(w.status()).toBe('applied');
    expect(w.commits).toHaveLength(1);
    const command = w.commits[0]!;
    expect(Object.keys(command).sort()).toEqual(['kind', 'mask', 'softMask']);
    expect(command.kind).toBe('replace-selection');
    expect(command.mask).toEqual(thresholdCoverage(command.softMask));
    // The oval of a 40 x 56 ellipse centred at (50, 50): mask within its bounds.
    expect(command.mask.x).toBeGreaterThanOrEqual(30);
    expect(command.mask.x + command.mask.width).toBeLessThanOrEqual(70);

    w.session.apply();
    w.session.highlight(0);
    w.session.pick(0);
    expect(w.commits).toHaveLength(1);
    expect(w.detectorCalls).toHaveLength(1);
  });

  it('the picker needs an explicit pick before Apply; hover does not pick', async () => {
    const w = world();
    await detectWith(w, SCENES.twoApart());
    const phase = w.session.getState().phase;
    expect(phase.status === 'previewing' && phase.candidates.map((c) => c.index)).toEqual([1, 0]);
    expect(phase.status === 'previewing' && phase.preview).toBeNull();
    w.session.highlight(1);
    w.session.apply();
    expect(w.commits).toHaveLength(0);
    w.session.pick(1); // candidates[1] = detector face 0, the left one
    w.session.apply();
    expect(w.commits).toHaveLength(1);
    expect(w.commits[0]!.mask.x + w.commits[0]!.mask.width).toBeLessThanOrEqual(50);
  });
});

describe('face selection session: nothing changes without Apply', () => {
  it('denied or cancelled consent never reaches the detector and commits nothing', async () => {
    for (const outcome of ['denied', 'cancelled'] as const) {
      const w = world();
      w.session.start();
      w.modelAnswers[0]!.resolve(outcome);
      await flush();
      expect(w.status()).toBe('denied');
      expect(w.routeCalls).toHaveLength(0);
      expect(w.detectorCalls).toHaveLength(0);
      expect(w.commits).toHaveLength(0);
    }
  });

  it('an unavailable, rejecting or nonsensical model gate refuses with the manual alternative', async () => {
    for (const settle of [
      (d: Deferred<ModelAccessOutcome>) => d.resolve('unavailable'),
      (d: Deferred<ModelAccessOutcome>) => d.reject(new Error('offline')),
      (d: Deferred<ModelAccessOutcome>) => d.resolve('yes' as ModelAccessOutcome),
    ]) {
      const w = world();
      w.session.start();
      settle(w.modelAnswers[0]!);
      await flush();
      expect(w.session.getState().phase).toEqual({
        status: 'refused',
        reason: 'model-unavailable',
        refusals: [],
        manualAlternative: MANUAL_ALTERNATIVE,
      });
      expect(w.detectorCalls).toHaveLength(0);
    }
  });

  it('cancel during consent or detection ignores the late answers', async () => {
    const w = world();
    w.session.start();
    w.session.cancel();
    w.modelAnswers[0]!.resolve('ready');
    await flush();
    expect(w.status()).toBe('cancelled');
    expect(w.detectorCalls).toHaveLength(0);

    w.session.start();
    w.modelAnswers[1]!.resolve('ready');
    await flush();
    w.session.cancel();
    w.detectorAnswers[0]!.resolve(SCENES.single());
    await flush();
    expect(w.status()).toBe('cancelled');
    w.session.apply();
    expect(w.commits).toHaveLength(0);
  });

  it('becomes stale when the document, layer or revision changes before the result or before Apply', async () => {
    const changed = world();
    changed.session.start();
    changed.modelAnswers[0]!.resolve('ready');
    await flush();
    changed.bumpRevision();
    changed.session.documentChanged();
    expect(changed.status()).toBe('stale');
    changed.detectorAnswers[0]!.resolve(SCENES.single());
    await flush();
    expect(changed.status()).toBe('stale');

    const silent = world(); // the revision moves but nobody tells the session: the result itself is checked
    silent.session.start();
    silent.modelAnswers[0]!.resolve('ready');
    await flush();
    silent.bumpRevision();
    silent.detectorAnswers[0]!.resolve(SCENES.single());
    await flush();
    expect(silent.status()).toBe('stale');

    const atApply = world();
    await detectWith(atApply, SCENES.single());
    expect(atApply.status()).toBe('previewing');
    atApply.bumpRevision();
    atApply.session.apply();
    expect(atApply.status()).toBe('stale');
    for (const w of [changed, silent, atApply]) expect(w.commits).toHaveLength(0);
  });

  it('a late result or late failure for request A never affects request B (either order)', async () => {
    for (const lateFailure of [false, true]) {
      for (const aFirst of [true, false]) {
        const label = `${lateFailure ? 'failure' : 'result'} ${aFirst ? 'before' : 'after'} B`;
        const w = world();
        w.session.start(); // A
        w.modelAnswers[0]!.resolve('ready');
        await flush();
        w.bumpRevision(); // the document moved on; the user starts again: B supersedes A while A is detecting
        w.session.start();
        w.modelAnswers[1]!.resolve('ready');
        await flush();
        expect(w.detectorCalls, label).toHaveLength(2);
        const settleA = () =>
          lateFailure
            ? w.detectorAnswers[0]!.reject(new Error('late A failure'))
            : w.detectorAnswers[0]!.resolve(SCENES.twoApart());
        if (aFirst) {
          settleA();
          await flush();
          expect(w.status(), label).toBe('detecting');
        }
        w.detectorAnswers[1]!.resolve(SCENES.single());
        await flush();
        const bPreview = w.session.getState();
        expect(bPreview.phase.status === 'previewing' && bPreview.phase.candidates, label).toHaveLength(1);
        if (!aFirst) {
          settleA();
          await flush();
          expect(w.session.getState(), label).toBe(bPreview);
        }
        w.session.apply();
        expect(w.commits, label).toHaveLength(1);
        expect(w.commits[0]!.mask.x, label).toBeGreaterThanOrEqual(30); // B's centred face, not A's left face
      }
    }
  });

  it('a late consent answer for A is ignored and aborted; a second start for the same document asks once', async () => {
    const consent = world();
    consent.session.start(); // A waits for consent
    consent.session.start(); // same document: the same request
    expect(consent.modelCalls).toHaveLength(1);
    expect(consent.modelSignals[0]!.aborted).toBe(false);
    consent.bumpRevision();
    consent.session.start(); // B, for the changed document
    expect(consent.modelCalls).toHaveLength(2);
    expect(consent.modelSignals[0]!.aborted).toBe(true); // A's prompt is told to close
    consent.modelAnswers[0]!.resolve('ready'); // late consent for A
    await flush();
    expect(consent.status()).toBe('consent-needed');
    expect(consent.detectorCalls).toHaveLength(0);
    consent.session.cancel();
    expect(consent.modelSignals[1]!.aborted).toBe(true); // cancelling closes B's prompt
    consent.modelAnswers[1]!.resolve('ready');
    await flush();
    expect(consent.status()).toBe('cancelled');
    expect(consent.detectorCalls).toHaveLength(0);

    const answered = world();
    answered.session.start();
    answered.modelAnswers[0]!.resolve('ready');
    await flush();
    expect(answered.modelSignals[0]!.aborted).toBe(false); // an answered prompt is not aborted afterwards
  });

  it('throwing ports never leave the session stuck, never escape, and never claim an apply that was not recorded', async () => {
    // The fingerprint port throws after the worker answered: detection fails cleanly instead of hanging.
    const lateFingerprint = world();
    lateFingerprint.session.start();
    lateFingerprint.modelAnswers[0]!.resolve('ready');
    await flush();
    lateFingerprint.faults.fingerprint = true;
    lateFingerprint.detectorAnswers[0]!.resolve(SCENES.single());
    await flush();
    expect(lateFingerprint.status()).toBe('stale');
    expect(() => lateFingerprint.session.apply()).not.toThrow();
    expect(() => lateFingerprint.session.documentChanged()).not.toThrow();
    expect(() => lateFingerprint.session.start()).not.toThrow();
    expect(lateFingerprint.modelCalls).toHaveLength(1);

    // A throwing host may already have mutated; report an uncertain outcome.
    const commit = world();
    await detectWith(commit, SCENES.single());
    commit.faults.commit = true;
    expect(() => commit.session.apply()).not.toThrow();
    expect(commit.session.getState().phase).toMatchObject({ status: 'refused', reason: 'commit-uncertain' });
    expect(commit.commits).toHaveLength(0);

    // A synchronously throwing consent port and a synchronously throwing detector.
    const throwingSession = createFaceSelectionSession({
      modelAccess: {
        ensureModelReady() {
          throw new Error('sync consent failure');
        },
      },
      route: () => Promise.reject(new Error('unreachable')),
      capture: () => null,
      currentFingerprint: () => ({ documentId: 'd', layerId: 'l', revision: 1 }),
      commit: () => undefined,
    });
    expect(() => throwingSession.start()).not.toThrow();
    await flush();
    expect(throwingSession.getState().phase).toMatchObject({ status: 'refused', reason: 'model-unavailable' });

    const syncDetector = createFaceSelectionSession({
      modelAccess: { ensureModelReady: () => Promise.resolve('ready') },
      route: (request) =>
        runFaceWorkerRequest(request, {
          detect() {
            throw new Error('sync detector failure');
          },
        }),
      capture: () => ({
        raster: { width: 100, height: 100, data: new Uint8ClampedArray(100 * 100 * 4) },
        context: { transform: identityTransform(100, 100), alpha: null },
      }),
      currentFingerprint: () => ({ documentId: 'd', layerId: 'l', revision: 1 }),
      commit: () => undefined,
    });
    syncDetector.start();
    await flush();
    await flush();
    expect(syncDetector.getState().phase).toMatchObject({ status: 'refused', reason: 'detector-failed' });

    const throwingRoute = createFaceSelectionSession({
      modelAccess: { ensureModelReady: () => Promise.resolve('ready') },
      route: () => {
        throw new Error('postMessage failed');
      },
      capture: () => ({
        raster: { width: 100, height: 100, data: new Uint8ClampedArray(100 * 100 * 4) },
        context: { transform: identityTransform(100, 100), alpha: null },
      }),
      currentFingerprint: () => ({ documentId: 'd', layerId: 'l', revision: 1 }),
      commit: () => undefined,
    });
    throwingRoute.start();
    await flush();
    await flush();
    expect(throwingRoute.getState().phase).toMatchObject({ status: 'refused', reason: 'detector-failed' });
  });

  it('refuses invalid output, detector failures, bad captures and manual-only outcomes without committing', async () => {
    const hostile = world();
    await detectWith(hostile, [{ ...syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 }), embedding: [0.3] }]);
    const phase = hostile.session.getState().phase;
    expect(phase.status === 'refused' && [phase.reason, phase.refusals.map((r) => r.code)]).toEqual([
      'invalid-output',
      ['unexpected-key'],
    ]);

    const failing = world();
    failing.session.start();
    failing.modelAnswers[0]!.resolve('ready');
    await flush();
    failing.detectorAnswers[0]!.reject(new Error('wasm trap'));
    await flush();
    expect(failing.session.getState().phase).toMatchObject({ status: 'refused', reason: 'detector-failed' });

    const noCapture = world();
    noCapture.setCapture(() => null);
    noCapture.session.start();
    noCapture.modelAnswers[0]!.resolve('ready');
    await flush();
    expect(noCapture.session.getState().phase).toMatchObject({ status: 'refused', reason: 'detector-failed' });
    expect(noCapture.detectorCalls).toHaveLength(0);

    // A capture port that answers without a context, or whose answer throws on read: a failed capture, not a hang.
    for (const answer of [
      () =>
        ({ raster: { width: 100, height: 100, data: new Uint8ClampedArray(100 * 100 * 4) } }) as unknown as FaceCapture,
      () =>
        Object.defineProperty({ context: { transform: identityTransform(100, 100), alpha: null } }, 'raster', {
          enumerable: true,
          get() {
            throw new Error('detached buffer');
          },
        }) as unknown as FaceCapture,
    ]) {
      const odd = world();
      odd.setCapture(answer);
      odd.session.start();
      odd.modelAnswers[0]!.resolve('ready');
      await flush();
      expect(odd.session.getState().phase).toMatchObject({ status: 'refused', reason: 'detector-failed' });
      expect(odd.detectorCalls).toHaveLength(0);
    }

    const mismatched = world();
    mismatched.setCapture(() => ({
      raster: { width: 50, height: 100, data: new Uint8ClampedArray(50 * 100 * 4) },
      context: { transform: identityTransform(100, 100), alpha: null },
    }));
    mismatched.session.start();
    mismatched.modelAnswers[0]!.resolve('ready');
    await flush();
    expect(mismatched.session.getState().phase).toMatchObject({ status: 'refused', reason: 'detector-failed' });
    expect(mismatched.detectorCalls).toHaveLength(0);

    const results = [];
    for (const scene of [SCENES.none(), SCENES.tiny(), SCENES.occluded(), SCENES.overlapping(), SCENES.mostlyOff()]) {
      const w = world();
      await detectWith(w, scene);
      results.push(w.session.getState().phase);
      w.session.apply();
      expect(w.commits).toHaveLength(0);
    }
    expect(results.map((p) => p.status === 'refused' && [p.reason, p.manualAlternative])).toEqual([
      ['no-face', MANUAL_ALTERNATIVE],
      ['tiny', MANUAL_ALTERNATIVE],
      ['low-confidence', MANUAL_ALTERNATIVE],
      ['ambiguous', MANUAL_ALTERNATIVE],
      ['off-image', MANUAL_ALTERNATIVE],
    ]);
    for (const w of [hostile, failing, noCapture, mismatched]) expect(w.commits).toHaveLength(0);
  });
});

describe('undo, redo and replay never reach the detector or the model', () => {
  it('replays the committed command from its own data', async () => {
    const w = world();
    await detectWith(w, SCENES.single());
    w.session.apply();
    expect(w.commits).toHaveLength(1);
    const calls = () => [w.modelCalls.length, w.routeCalls.length, w.detectorCalls.length];
    const before = calls();

    // A toy history: the selection is whatever the commands up to the cursor say.
    const history = { commands: [...w.commits], cursor: 1 };
    const selectionAt = (cursor: number): PositionedRasterSelectionMask | null =>
      cursor === 0 ? null : selectionFromCommand(history.commands[cursor - 1]!);
    const applied = selectionAt(1);
    expect(applied).toEqual(w.commits[0]!.mask);
    history.cursor = 0; // undo
    expect(selectionAt(history.cursor)).toBeNull();
    history.cursor = 1; // redo
    expect(selectionAt(history.cursor)).toEqual(applied);
    for (let i = 0; i < 3; i += 1) expect(selectionAt(1)).toEqual(applied); // replay
    expect(calls()).toEqual(before);
  });

  it('an undo while previewing makes the preview stale and starts nothing', async () => {
    const w = world();
    await detectWith(w, SCENES.single());
    const before = [w.modelCalls.length, w.detectorCalls.length];
    w.bumpRevision(); // the host's undo moved the revision
    w.session.documentChanged();
    expect(w.status()).toBe('stale');
    w.session.apply();
    expect([w.modelCalls.length, w.detectorCalls.length]).toEqual(before);
    expect(w.commits).toHaveLength(0);
  });

  it('refuses to replay a command whose mask is not canonical', () => {
    const bad = { kind: 'replace-selection', mask: { x: 0, y: 0, width: 2, height: 2, data: '!!!!' } };
    expect(selectionFromCommand(bad as unknown as ReplaceSelectionCommand)).toBeNull();
  });
});

describe('session reducer', () => {
  const fp: DocumentFingerprint = { documentId: 'd', layerId: 'l', revision: 3 };
  const context = { transform: identityTransform(100, 100), alpha: null };

  it('ignores every event that does not belong to the current phase and token (same state object, no effects)', () => {
    const idle = initialFaceSessionState();
    const stray: FaceSessionEvent[] = [
      { type: 'model-access', token: 1, outcome: 'ready' },
      { type: 'detection-result', token: 1, ranOn: fp, current: fp, context, output: SCENES.single() },
      { type: 'detection-failed', token: 1 },
      { type: 'highlight', index: 0 },
      { type: 'pick', index: 0 },
      { type: 'apply', current: fp },
      { type: 'cancel' },
      { type: 'document-changed', current: { ...fp, revision: 4 } },
    ];
    for (const event of stray) {
      const result = reduceFaceSession(idle, event);
      expect(result.state, event.type).toBe(idle);
      expect(result.effects).toEqual([]);
    }
    const started = reduceFaceSession(idle, { type: 'start', fingerprint: fp });
    expect(started.effects).toEqual([{ kind: 'ensure-model', token: 1 }]);
    const wrongToken = reduceFaceSession(started.state, { type: 'model-access', token: 2, outcome: 'ready' });
    expect(wrongToken.state).toBe(started.state);
    const sameDoc = reduceFaceSession(started.state, { type: 'document-changed', current: { ...fp } });
    expect(sameDoc.state).toBe(started.state);
  });

  it('is deterministic and checks both the echoed and the current fingerprint of a result', () => {
    const run = (ranOn: DocumentFingerprint, current: DocumentFingerprint): FaceSessionState => {
      let state = reduceFaceSession(initialFaceSessionState(), { type: 'start', fingerprint: fp }).state;
      state = reduceFaceSession(state, { type: 'model-access', token: 1, outcome: 'ready' }).state;
      return reduceFaceSession(state, {
        type: 'detection-result',
        token: 1,
        ranOn,
        current,
        context,
        output: SCENES.single(),
      }).state;
    };
    expect(run(fp, fp).phase.status).toBe('previewing');
    expect(run(fp, fp)).toEqual(run(fp, fp));
    expect(run({ ...fp, layerId: 'other' }, fp).phase.status).toBe('stale');
    expect(run(fp, { ...fp, documentId: 'other' }).phase.status).toBe('stale');
    expect(run(fp, { ...fp, revision: 2 }).phase.status).toBe('stale');
  });

  it('refuses a capture whose alpha plane does not match the document', () => {
    let state = reduceFaceSession(initialFaceSessionState(), { type: 'start', fingerprint: fp }).state;
    state = reduceFaceSession(state, { type: 'model-access', token: 1, outcome: 'ready' }).state;
    const result = reduceFaceSession(state, {
      type: 'detection-result',
      token: 1,
      ranOn: fp,
      current: fp,
      context: { ...context, alpha: { width: 100, height: 99, data: new Uint8Array(9900) } },
      output: SCENES.single(),
    });
    expect(result.state.phase).toMatchObject({ status: 'refused', reason: 'bad-capture' });
    expect(result.effects).toEqual([]);
    // The right size but not a Uint8Array (a plain array would let indexing read anything).
    const plain = reduceFaceSession(state, {
      type: 'detection-result',
      token: 1,
      ranOn: fp,
      current: fp,
      context: {
        ...context,
        alpha: { width: 100, height: 100, data: Array.from({ length: 10000 }, () => 0) as unknown as Uint8Array },
      },
      output: SCENES.single(),
    });
    expect(plain.state.phase).toMatchObject({ status: 'refused', reason: 'bad-capture' });
  });

  const detected = (output: unknown, alpha: Uint8Array | null = null): FaceSessionState => {
    let state = reduceFaceSession(initialFaceSessionState(), { type: 'start', fingerprint: fp }).state;
    state = reduceFaceSession(state, { type: 'model-access', token: 1, outcome: 'ready' }).state;
    return reduceFaceSession(state, {
      type: 'detection-result',
      token: 1,
      ranOn: fp,
      current: fp,
      context: { ...context, alpha: alpha && { width: 100, height: 100, data: alpha } },
      output,
    }).state;
  };

  it('drops a picked candidate whose mask is empty and stays in the picker', () => {
    // The left half of the document is fully transparent, so the left face has no coverage at all.
    const alpha = new Uint8Array(100 * 100).fill(255);
    for (let y = 0; y < 100; y += 1) for (let x = 0; x < 50; x += 1) alpha[y * 100 + x] = 0;
    let state = detected(SCENES.twoApart(), alpha);
    const phase = state.phase;
    if (phase.status !== 'previewing') throw new Error(phase.status);
    const leftIndex = phase.candidates.findIndex((c) => c.index === 0);
    const step = reduceFaceSession(state, { type: 'pick', index: leftIndex });
    expect(step.effects).toEqual([]);
    state = step.state;
    expect(state.phase).toMatchObject({ status: 'previewing', preview: null });
    expect(state.phase.status === 'previewing' && state.phase.candidates.map((c) => c.index)).toEqual([1]);
    state = reduceFaceSession(state, { type: 'pick', index: 0 }).state;
    expect(state.phase.status === 'previewing' && state.phase.preview?.face.index).toBe(1);
    // Every candidate empty: refused, still without effects.
    let allClear = detected(SCENES.twoApart(), new Uint8Array(100 * 100).fill(0));
    allClear = reduceFaceSession(allClear, { type: 'pick', index: 0 }).state;
    expect(allClear.phase.status).toBe('previewing');
    const last = reduceFaceSession(allClear, { type: 'pick', index: 0 });
    expect(last.state.phase).toMatchObject({ status: 'refused', reason: 'empty-mask' });
    expect(last.effects).toEqual([]);
  });

  it('gives the command its own copy of the coverage bytes, and refuses Apply without a known document', () => {
    const state = detected(SCENES.single());
    const phase = state.phase;
    if (phase.status !== 'previewing' || !phase.preview) throw new Error(phase.status);
    expect(reduceFaceSession(state, { type: 'apply', current: null }).state.phase.status).toBe('stale');
    const applied = reduceFaceSession(state, { type: 'apply', current: fp });
    const effect = applied.effects[0];
    if (!effect || effect.kind !== 'commit') throw new Error('no commit');
    const before = [...effect.command.softMask.coverage];
    expect(effect.command.softMask.coverage).not.toBe(phase.preview.softMask.coverage);
    phase.preview.softMask.coverage.fill(7); // the preview overlay scribbles on its own bytes
    expect([...effect.command.softMask.coverage]).toEqual(before);
    expect(Object.isFrozen(effect.command.softMask)).toBe(true);
    // Commit outcomes apply only to the matching pending request.
    expect(reduceFaceSession(applied.state, { type: 'commit-failed', token: 99 }).state).toBe(applied.state);
    expect(reduceFaceSession(applied.state, { type: 'commit-failed', token: 1 }).state.phase).toMatchObject({
      status: 'refused',
      reason: 'commit-failed',
    });
    expect(reduceFaceSession(applied.state, { type: 'commit-succeeded', token: 1 }).state.phase.status).toBe('applied');
  });

  // Paste into face-session.test.ts, inside describe('session reducer'), before 'applies the transparent-area rule to the preview mask'.
  it('ignores a commit outcome in every phase except the matching committing one (same state object)', () => {
    const previewing = detected(SCENES.single());
    const committing = reduceFaceSession(previewing, { type: 'apply', current: fp }).state;
    const applied = reduceFaceSession(committing, { type: 'commit-succeeded', token: 1 }).state;
    const failed = reduceFaceSession(committing, { type: 'commit-failed', token: 1 }).state;
    const cancelled = reduceFaceSession(committing, { type: 'cancel' }).state;
    const stale = reduceFaceSession(committing, {
      type: 'document-changed',
      current: { ...fp, revision: fp.revision + 1 },
    }).state;
    const consent = reduceFaceSession(initialFaceSessionState(), { type: 'start', fingerprint: fp }).state;
    const outcomes = ['commit-succeeded', 'commit-failed', 'commit-uncertain'] as const;
    for (const [name, state] of Object.entries({ previewing, applied, failed, cancelled, stale, consent })) {
      for (const type of outcomes)
        expect(reduceFaceSession(state, { type, token: 1 }).state, `${name} ${type}`).toBe(state);
    }
    // A different request's outcome never settles the pending one.
    for (const type of outcomes) expect(reduceFaceSession(committing, { type, token: 2 }).state, type).toBe(committing);
  });

  it('applies the transparent-area rule to the preview mask', () => {
    const alphaData = new Uint8Array(100 * 100).fill(255);
    for (let y = 0; y < 100; y += 1) for (let x = 0; x < 50; x += 1) alphaData[y * 100 + x] = 0;
    let state = reduceFaceSession(initialFaceSessionState(), { type: 'start', fingerprint: fp }).state;
    state = reduceFaceSession(state, { type: 'model-access', token: 1, outcome: 'ready' }).state;
    state = reduceFaceSession(state, {
      type: 'detection-result',
      token: 1,
      ranOn: fp,
      current: fp,
      context: { ...context, alpha: { width: 100, height: 100, data: alphaData } },
      output: SCENES.single(),
    }).state;
    const phase = state.phase;
    if (phase.status !== 'previewing' || !phase.preview) throw new Error(phase.status);
    const { softMask, mask } = phase.preview;
    for (let y = 0; y < softMask.height; y += 1) {
      for (let x = 0; x < softMask.width; x += 1) {
        if (softMask.x + x < 50) expect(softMask.coverage[y * softMask.width + x]).toBe(0);
      }
    }
    expect(mask.x).toBeGreaterThanOrEqual(50);
  });
});
