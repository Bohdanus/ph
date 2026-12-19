import { describe, expect, it } from 'vitest';
import type { PositionedRasterSelectionMask } from '../../../../../contexts/general-types.ts';
import {
  initialFaceSessionState,
  reduceFaceSession,
  selectionFromCommand,
  type FaceSessionState,
  type ReplaceSelectionCommand,
} from '../session.ts';
import { createFaceSelectionSession, type FaceCommitResult } from '../session-driver.ts';
import { thresholdCoverage } from '../rasterize.ts';
import type { DocumentFingerprint, FaceDetector, ModelAccessOutcome } from '../types.ts';
import {
  FACE_WORKER_PROTOCOL,
  parseFaceWorkerRequest,
  parseFaceWorkerResponse,
  parseFingerprint,
  runFaceWorkerRequest,
  type FaceWorkerRequest,
} from '../worker-protocol.ts';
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

/** A recording fake world. `route` can rewrite the worker's answer; `onCommit` runs inside the commit port. */
function world(
  options: {
    route?: (request: FaceWorkerRequest, answer: unknown) => unknown;
    rasterHeight?: number;
    commit?: (command: ReplaceSelectionCommand) => void | FaceCommitResult | Promise<void | FaceCommitResult>;
  } = {}
) {
  let fingerprint: DocumentFingerprint = { documentId: 'doc-1', layerId: 'layer-1', revision: 1 };
  let fingerprintFails = false;
  const modelAnswers: Deferred<ModelAccessOutcome>[] = [];
  const detectorAnswers: Deferred<unknown>[] = [];
  const commits: ReplaceSelectionCommand[] = [];
  const hooks = {
    onCommit: (_command: ReplaceSelectionCommand): void => undefined,
    alpha: null as null | { width: number; height: number; data: Uint8Array },
  };
  const detector: FaceDetector = {
    detect() {
      const answer = deferred<unknown>();
      detectorAnswers.push(answer);
      return answer.promise;
    },
  };
  const session = createFaceSelectionSession({
    modelAccess: {
      ensureModelReady() {
        const answer = deferred<ModelAccessOutcome>();
        modelAnswers.push(answer);
        return answer.promise;
      },
    },
    route: async (request) => {
      const answer = await runFaceWorkerRequest(request, detector);
      return options.route ? options.route(request, answer) : answer;
    },
    capture: () => ({
      raster: {
        width: 100,
        height: options.rasterHeight ?? 100,
        data: new Uint8ClampedArray(100 * (options.rasterHeight ?? 100) * 4),
      },
      context: { transform: identityTransform(100, 100), alpha: hooks.alpha },
    }),
    currentFingerprint: () => {
      if (fingerprintFails) throw new Error('document closed');
      return fingerprint;
    },
    commit: (command) => {
      commits.push(command);
      hooks.onCommit(command);
      return options.commit?.(command);
    },
  });
  return {
    session,
    modelAnswers,
    detectorAnswers,
    commits,
    hooks,
    bumpRevision: () => {
      fingerprint = { ...fingerprint, revision: fingerprint.revision + 1 };
    },
    replaceDocument: () => {
      fingerprint = { ...fingerprint, documentId: 'doc-2' };
    },
    replaceLayer: () => {
      fingerprint = { ...fingerprint, layerId: 'layer-2' };
    },
    failFingerprint: (fails: boolean) => {
      fingerprintFails = fails;
    },
    status: () => session.getState().phase.status,
  };
}

async function detectWith(w: ReturnType<typeof world>, output: unknown) {
  w.session.start();
  w.modelAnswers.at(-1)!.resolve('ready');
  await flush();
  w.detectorAnswers.at(-1)!.resolve(output);
  await flush();
}

describe('face selection session: cancel, document changes and Apply ordering', () => {
  it('Cancel while previewing drops the preview: a later Apply commits nothing and the phase stays cancelled', async () => {
    const w = world();
    await detectWith(w, SCENES.single());
    expect(w.status()).toBe('previewing');
    w.session.cancel();
    expect(w.status()).toBe('cancelled');
    w.session.apply();
    w.session.pick(0);
    w.session.highlight(0);
    expect(w.status()).toBe('cancelled');
    expect(w.commits).toHaveLength(0);
  });

  it('a document change during consent makes the request stale, and the late consent never starts the detector', async () => {
    const w = world();
    w.session.start();
    w.bumpRevision();
    w.session.documentChanged();
    expect(w.status()).toBe('stale');
    w.modelAnswers[0]!.resolve('ready');
    await flush();
    expect(w.status()).toBe('stale');
    expect(w.detectorAnswers).toHaveLength(0);
  });

  it('stays applied when the host reacts to the commit by bumping the revision, notifying, or applying again', async () => {
    const w = world();
    await detectWith(w, SCENES.single());
    w.hooks.onCommit = () => {
      w.bumpRevision(); // a committed selection changes the document revision
      w.session.documentChanged();
      w.session.apply(); // a re-entrant second Apply
    };
    w.session.apply();
    expect(w.status()).toBe('applied');
    expect(w.commits).toHaveLength(1);
    w.bumpRevision();
    w.session.documentChanged();
    expect(w.status()).toBe('applied'); // a later edit is not a failed apply
    expect(w.commits).toHaveLength(1);
  });

  it('refuses a single face whose area is entirely transparent as empty-mask, and never previews it', async () => {
    const w = world();
    w.hooks.alpha = { width: 100, height: 100, data: new Uint8Array(100 * 100) }; // every pixel alpha 0
    await detectWith(w, SCENES.single());
    expect(w.session.getState().phase).toMatchObject({ status: 'refused', reason: 'empty-mask' });
    w.session.apply();
    expect(w.commits).toHaveLength(0);
  });

  it('starts a fresh request from previewing and from every settled phase, and the old preview cannot be applied', async () => {
    const w = world();
    await detectWith(w, SCENES.single());
    w.session.start(); // restart while previewing (same document)
    expect(w.status()).toBe('consent-needed');
    expect(w.modelAnswers).toHaveLength(2);
    w.session.apply();
    expect(w.commits).toHaveLength(0);
    w.modelAnswers[1]!.resolve('ready');
    await flush();
    w.detectorAnswers[1]!.resolve(SCENES.single());
    await flush();
    w.session.apply();
    expect(w.commits).toHaveLength(1);
    w.session.start(); // again after applied
    expect(w.status()).toBe('consent-needed');
    w.session.cancel();
    w.session.start(); // after cancelled
    expect(w.status()).toBe('consent-needed');
    expect(w.modelAnswers).toHaveLength(4);
    w.modelAnswers[3]!.resolve('denied');
    await flush();
    expect(w.status()).toBe('denied');
    w.session.start(); // after denied
    expect(w.status()).toBe('consent-needed');
    expect(w.modelAnswers).toHaveLength(5);
  });

  it('ignores a hover or a pick whose index is out of range, negative, fractional or NaN (same state object)', async () => {
    const w = world();
    await detectWith(w, SCENES.twoApart());
    const before = w.session.getState();
    for (const index of [-1, 2, 3, 1.5, Number.NaN, Infinity]) {
      w.session.highlight(index);
      w.session.pick(index);
      expect(w.session.getState(), `index ${index}`).toBe(before);
    }
  });
});

describe('worker answers that do not belong to the request', () => {
  it('treats an answer carrying another request id as a failed detection, never as a result', async () => {
    const w = world({ route: (request, answer) => ({ ...(answer as object), token: request.token + 1 }) });
    w.session.start();
    w.modelAnswers[0]!.resolve('ready');
    await flush();
    w.detectorAnswers[0]!.resolve(SCENES.single());
    await flush();
    expect(w.session.getState().phase).toMatchObject({ status: 'refused', reason: 'detector-failed' });
    w.session.apply();
    expect(w.commits).toHaveLength(0);
  });

  it('makes the request stale when the worker echoes a fingerprint other than the one it was asked about', async () => {
    const w = world({
      route: (request, answer) => ({
        ...(answer as object),
        fingerprint: { ...request.fingerprint, revision: request.fingerprint.revision + 1 },
      }),
    });
    w.session.start();
    w.modelAnswers[0]!.resolve('ready');
    await flush();
    w.detectorAnswers[0]!.resolve(SCENES.single());
    await flush();
    expect(w.status()).toBe('stale');
    expect(w.commits).toHaveLength(0);
  });

  it('refuses an answer with an extra key or a capture whose raster height disagrees, without a preview', async () => {
    const extra = world({ route: (_request, answer) => ({ ...(answer as object), age: 41 }) });
    extra.session.start();
    extra.modelAnswers[0]!.resolve('ready');
    await flush();
    extra.detectorAnswers[0]!.resolve(SCENES.single());
    await flush();
    expect(extra.session.getState().phase).toMatchObject({ status: 'refused', reason: 'detector-failed' });

    const short = world({ rasterHeight: 50 });
    short.session.start();
    short.modelAnswers[0]!.resolve('ready');
    await flush();
    expect(short.session.getState().phase).toMatchObject({ status: 'refused', reason: 'detector-failed' });
    expect(short.detectorAnswers).toHaveLength(0);
  });

  it('refuses thousands of faces, NaN and huge numbers from a misbehaving detector, quickly and without a commit', async () => {
    const thousands = world();
    const one = SCENES.single()[0];
    const output = Array.from({ length: 5000 }, () => one); // one shared face: cheap to build, 5000 entries long
    await detectWith(thousands, output); // no wall-clock bound: a hang would hit the test timeout, and a slow shard must not fail it
    const phase = thousands.session.getState().phase;
    expect(phase.status === 'refused' && [phase.reason, phase.refusals.map((r) => r.code)]).toEqual([
      'invalid-output',
      ['too-many-faces'],
    ]);

    const nan = world();
    const bad = syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 });
    bad.landmarks[10]!.x = Number.NaN;
    await detectWith(nan, [bad]);
    expect(nan.session.getState().phase).toMatchObject({ status: 'refused', reason: 'invalid-output' });

    const huge = world();
    const far = syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 });
    far.landmarks[10]!.x = 1e308;
    await detectWith(huge, [far]);
    expect(huge.session.getState().phase).toMatchObject({ status: 'refused', reason: 'unusable-outline' });
    for (const each of [thousands, nan, huge]) {
      each.session.apply();
      expect(each.commits).toHaveLength(0);
    }
  });
});

describe('what Apply emits and what the session keeps (no identity or attribute data)', () => {
  it('commits a frozen command with exactly kind, mask and softMask, each with its closed key list', async () => {
    const w = world();
    await detectWith(w, SCENES.single());
    w.session.apply();
    const command = w.commits[0]!;
    expect(Object.keys(command).sort()).toEqual(['kind', 'mask', 'softMask']);
    expect(Object.keys(command.mask).sort()).toEqual(['data', 'height', 'width', 'x', 'y']);
    expect(Object.keys(command.softMask).sort()).toEqual(['coverage', 'height', 'width', 'x', 'y']);
    expect(Object.isFrozen(command)).toBe(true);
    expect(Object.isFrozen(command.softMask)).toBe(true);
  });

  it('never keeps a value an output carried for an attribute key: the whole output is refused and the state is clean', async () => {
    const sentinel = 'SENTINEL-ATTRIBUTE-VALUE-4711';
    const w = world();
    const face = { ...syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 }), emotion: sentinel };
    await detectWith(w, [face]);
    expect(w.session.getState().phase).toMatchObject({ status: 'refused', reason: 'invalid-output' });
    expect(JSON.stringify(w.session.getState())).not.toContain(sentinel);
    const landmark = syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 });
    Object.assign(landmark.landmarks[3]!, { identity: sentinel });
    const w2 = world();
    await detectWith(w2, [landmark]);
    expect(JSON.stringify(w2.session.getState())).not.toContain(sentinel);
    expect(w.commits.length + w2.commits.length).toBe(0);
  });

  it('keeps no detector face data in the applied state or the command', async () => {
    const w = world();
    await detectWith(w, SCENES.single());
    w.session.apply();
    expect(Object.keys(w.session.getState().phase).sort()).toEqual(['fingerprint', 'status', 'token']);
    const text = JSON.stringify(w.commits[0]);
    for (const key of ['landmarks', 'oval', 'confidence', 'detectorBox', 'ovalBounds', 'face']) {
      expect(text, key).not.toContain(`"${key}"`);
    }
  });
});

describe('session state: closed key lists', () => {
  it('keeps only documented keys in the previewing, applied, refused and cancelled phases and in the preview', async () => {
    const w = world();
    await detectWith(w, SCENES.single());
    const previewing = w.session.getState().phase;
    if (previewing.status !== 'previewing' || !previewing.preview) throw new Error(previewing.status);
    expect(Object.keys(previewing).sort()).toEqual([
      'candidates',
      'context',
      'fingerprint',
      'highlighted',
      'preview',
      'status',
      'token',
    ]);
    expect(Object.keys(previewing.preview).sort()).toEqual(['face', 'mask', 'softMask']);
    expect(Object.keys(previewing.context).sort()).toEqual(['alpha', 'transform']);
    w.session.apply();
    expect(Object.keys(w.session.getState().phase).sort()).toEqual(['fingerprint', 'status', 'token']);

    const refused = world();
    await detectWith(refused, [{ ...syntheticFace({ cx: 0.5, cy: 0.5, rx: 0.2, ry: 0.2 }), age: 30 }]);
    expect(Object.keys(refused.session.getState().phase).sort()).toEqual([
      'manualAlternative',
      'reason',
      'refusals',
      'status',
    ]);
    const cancelled = world();
    cancelled.session.start();
    cancelled.session.cancel();
    expect(Object.keys(cancelled.session.getState().phase)).toEqual(['status']);
  });
});

describe('reducer: capture and replay edges', () => {
  const fp: DocumentFingerprint = { documentId: 'd', layerId: 'l', revision: 3 };
  const context = { transform: identityTransform(100, 100), alpha: null };

  it('refuses an alpha plane with the right sizes but the wrong byte length as bad-capture', () => {
    let state: FaceSessionState = reduceFaceSession(initialFaceSessionState(), {
      type: 'start',
      fingerprint: fp,
    }).state;
    state = reduceFaceSession(state, { type: 'model-access', token: 1, outcome: 'ready' }).state;
    const result = reduceFaceSession(state, {
      type: 'detection-result',
      token: 1,
      ranOn: fp,
      current: fp,
      context: { ...context, alpha: { width: 100, height: 100, data: new Uint8Array(5000) } },
      output: SCENES.single(),
    });
    expect(result.state.phase).toMatchObject({ status: 'refused', reason: 'bad-capture' });
  });

  it('refuses to replay a command whose origin is negative or fractional', () => {
    const mask = thresholdCoverage({ x: 5, y: 6, width: 1, height: 1, coverage: Uint8Array.from([255]) })!;
    const command = (x: number, y: number) =>
      ({
        kind: 'replace-selection',
        mask: { ...mask, x, y } as PositionedRasterSelectionMask,
      }) as unknown as ReplaceSelectionCommand;
    expect(selectionFromCommand(command(0, 0))).not.toBeNull();
    expect(selectionFromCommand(command(-1, 0))).toBeNull();
    expect(selectionFromCommand(command(0, -1))).toBeNull();
    expect(selectionFromCommand(command(0.5, 0))).toBeNull();
  });
});

describe('worker protocol: values at the edges of each field', () => {
  const fingerprint = { documentId: 'doc-1', layerId: 'layer-1', revision: 0 };
  const request = () => ({
    type: 'face-detect',
    protocol: FACE_WORKER_PROTOCOL,
    token: 1,
    fingerprint: { ...fingerprint },
    raster: { width: 4, height: 2, data: new Uint8ClampedArray(4 * 2 * 4) },
    options: { maxFaces: 8 },
  });

  it('accepts revision 0 and a 256-character id, and refuses a fractional, NaN or unsafe revision and a 257-character id', () => {
    expect(parseFingerprint(fingerprint)).toEqual(fingerprint);
    expect(parseFingerprint({ ...fingerprint, documentId: 'x'.repeat(256) })).not.toBeNull();
    expect(parseFingerprint({ ...fingerprint, documentId: 'x'.repeat(257) })).toBeNull();
    for (const revision of [1.5, Number.NaN, 2 ** 53, Infinity, -1]) {
      expect(parseFingerprint({ ...fingerprint, revision }), `revision ${revision}`).toBeNull();
    }
  });

  it('refuses a zero-size raster, a raster with too many bytes, and a maxFaces of 0', () => {
    expect(parseFaceWorkerRequest(request())).not.toBeNull();
    expect(
      parseFaceWorkerRequest({ ...request(), raster: { width: 0, height: 0, data: new Uint8ClampedArray(0) } })
    ).toBeNull();
    expect(
      parseFaceWorkerRequest({ ...request(), raster: { width: 4, height: 2, data: new Uint8ClampedArray(33) } })
    ).toBeNull();
    expect(parseFaceWorkerRequest({ ...request(), options: { maxFaces: 0 } })).toBeNull();
  });

  it('refuses an error response with an invalid token', () => {
    const error = { type: 'face-detect-error', protocol: 1, token: null, fingerprint: null, code: 'detector-failed' };
    expect(parseFaceWorkerResponse(error)).not.toBeNull();
    for (const token of [-1, 0, 1.5, 'x', Number.NaN]) {
      expect(parseFaceWorkerResponse({ ...error, token }), `token ${String(token)}`).toBeNull();
    }
  });
});

describe('asynchronous face selection commits', () => {
  it('waits for the host, ignores repeated Apply, and accepts an explicit success', async () => {
    const commit = deferred<FaceCommitResult>();
    const w = world({ commit: () => commit.promise });
    await detectWith(w, SCENES.single());
    w.session.apply();
    expect(w.status()).toBe('committing');
    w.session.apply();
    expect(w.commits).toHaveLength(1);
    commit.resolve({ kind: 'committed' });
    await flush();
    expect(w.status()).toBe('applied');
  });

  it('distinguishes an explicit refusal from an uncertain rejection or throw', async () => {
    for (const [commit, reason] of [
      [() => ({ kind: 'refused' as const }), 'commit-failed'],
      [() => Promise.resolve({ kind: 'refused' as const }), 'commit-failed'],
      [() => Promise.reject(new Error('unknown outcome')), 'commit-uncertain'],
      [
        () => {
          throw new Error('unknown outcome');
        },
        'commit-uncertain',
      ],
    ] as const) {
      const w = world({ commit });
      await detectWith(w, SCENES.single());
      w.session.apply();
      await flush();
      expect(w.session.getState().phase).toMatchObject({ status: 'refused', reason });
      expect(w.commits).toHaveLength(1);
    }
  });

  it('ignores a late result after cancellation, document replacement or a new request', async () => {
    for (const interrupt of ['cancel', 'document', 'restart'] as const) {
      const commit = deferred<FaceCommitResult>();
      const w = world({ commit: () => commit.promise });
      await detectWith(w, SCENES.single());
      w.session.apply();
      if (interrupt === 'cancel') w.session.cancel();
      if (interrupt === 'document') {
        w.bumpRevision();
        w.session.documentChanged();
      }
      if (interrupt === 'restart') w.session.start();
      const phase = w.session.getState().phase;
      expect(phase.status).toBe(
        interrupt === 'cancel' ? 'cancelled' : interrupt === 'document' ? 'stale' : 'consent-needed'
      );
      commit.reject(new Error('late failure'));
      await flush();
      expect(w.session.getState().phase).toBe(phase);
      expect(w.commits).toHaveLength(1);
    }
  });

  it('treats malformed host results as uncertain, including unreadable result properties', async () => {
    for (const answer of [
      null,
      { kind: 'unexpected' },
      {
        get kind() {
          throw new Error('unreadable');
        },
      },
    ]) {
      const w = world({ commit: () => Promise.resolve(answer as FaceCommitResult) });
      await detectWith(w, SCENES.single());
      w.session.apply();
      await flush();
      expect(w.session.getState().phase).toMatchObject({ status: 'refused', reason: 'commit-uncertain' });
    }
  });

  it('invalidates a different document during a synchronous host callback', async () => {
    const w = world();
    await detectWith(w, SCENES.single());
    w.hooks.onCommit = () => {
      w.replaceDocument();
      w.session.documentChanged();
    };
    w.session.apply();
    expect(w.status()).toBe('stale');
    expect(w.commits).toHaveLength(1);
  });
});

// Paste into src/engine/selection/ai/face/__tests__/face-review-session.test.ts.
// 1) In world(): add `let fingerprintFails = false;` next to `let fingerprint`, replace
//      currentFingerprint: () => fingerprint,
//    with
//      currentFingerprint: () => {
//        if (fingerprintFails) throw new Error('document closed');
//        return fingerprint;
//      },
//    and add to the returned object:
//      replaceLayer: () => {
//        fingerprint = { ...fingerprint, layerId: 'layer-2' };
//      },
//      failFingerprint: (fails: boolean) => {
//        fingerprintFails = fails;
//      },
// 2) Append this block.
describe('asynchronous face selection commits: review additions (PEWORK-1056)', () => {
  it.each(['committed', 'refused', 'rejected'] as const)(
    'an older request’s late %s answer cannot settle a newer request’s pending commit',
    async (late) => {
      const first = deferred<FaceCommitResult>();
      const second = deferred<FaceCommitResult>();
      const pending = [first, second];
      const w = world({ commit: () => pending.shift()!.promise });
      await detectWith(w, SCENES.single());
      w.session.apply(); // request 1: host commit pending
      await detectWith(w, SCENES.single()); // a new request (same document) while that commit is still pending
      w.session.apply(); // request 2: host commit pending
      expect(w.status()).toBe('committing');
      expect(w.commits).toHaveLength(2);
      const stillCommitting = w.session.getState();
      if (late === 'rejected') first.reject(new Error('late'));
      else first.resolve({ kind: late });
      await flush();
      expect(w.session.getState()).toBe(stillCommitting);
      second.resolve({ kind: 'committed' });
      await flush();
      expect(w.status()).toBe('applied');
      expect(w.commits).toHaveLength(2);
    }
  );

  it('invalidates a replaced layer during a synchronous host callback', async () => {
    const w = world();
    await detectWith(w, SCENES.single());
    w.hooks.onCommit = () => {
      w.replaceLayer();
      w.session.documentChanged();
    };
    w.session.apply();
    expect(w.status()).toBe('stale');
    expect(w.commits).toHaveLength(1);
  });

  it('treats an unreadable document fingerprint inside the host callback as a change, without throwing into the host', async () => {
    const w = world();
    await detectWith(w, SCENES.single());
    let thrownIntoHost: unknown = null;
    w.hooks.onCommit = () => {
      w.failFingerprint(true);
      try {
        w.session.documentChanged();
      } catch (error) {
        thrownIntoHost = error;
      }
      w.failFingerprint(false);
    };
    w.session.apply();
    expect(thrownIntoHost).toBeNull();
    expect(w.status()).toBe('stale');
    expect(w.commits).toHaveLength(1);
  });

  it('a request started inside the host callback is still invalidated by a later revision change', async () => {
    const w = world();
    await detectWith(w, SCENES.single());
    w.hooks.onCommit = () => {
      w.session.cancel();
      w.session.start(); // a new request, recorded against revision 1
      w.bumpRevision();
      w.session.documentChanged(); // not the committing request any more: this is an ordinary invalidation
    };
    w.session.apply();
    expect(w.status()).toBe('stale');
  });

  it('follows a host that returns a thenable which is not a Promise: resolve, reject and a throwing then', async () => {
    const cases: [() => unknown, string][] = [
      [() => ({ then: (ok: (value: unknown) => void) => ok({ kind: 'committed' }) }), 'applied'],
      [() => ({ then: (ok: (value: unknown) => void) => ok({ kind: 'refused' }) }), 'commit-failed'],
      [
        () => ({ then: (_ok: unknown, bad: (error: unknown) => void) => bad(new Error('rejected')) }),
        'commit-uncertain',
      ],
      [
        () => ({
          then: () => {
            throw new Error('then threw');
          },
        }),
        'commit-uncertain',
      ],
    ];
    for (const [commit, expected] of cases) {
      const w = world({ commit: commit as never });
      await detectWith(w, SCENES.single());
      expect(() => w.session.apply()).not.toThrow();
      await flush();
      const phase = w.session.getState().phase;
      expect(phase.status === 'refused' ? phase.reason : phase.status).toBe(expected);
      expect(w.commits).toHaveLength(1);
    }
  });

  it('settles a thenable only once even if it answers twice', async () => {
    const w = world({
      commit: (() => ({
        then: (ok: (value: unknown) => void, bad: (error: unknown) => void) => {
          ok({ kind: 'committed' });
          bad(new Error('too late'));
        },
      })) as never,
    });
    await detectWith(w, SCENES.single());
    w.session.apply();
    await flush();
    expect(w.status()).toBe('applied');
  });
  it('settles a thenable like a promise (asynchronously) and treats a non-callable then as a plain result', async () => {
    const eager = world({
      commit: (() => ({ then: (ok: (value: unknown) => void) => ok({ kind: 'committed' }) })) as never,
    });
    await detectWith(eager, SCENES.single());
    eager.session.apply();
    expect(eager.status()).toBe('committing'); // a thenable never settles inside apply()
    await flush();
    expect(eager.status()).toBe('applied');

    const odd = world({ commit: (() => ({ kind: 'committed', then: 5 })) as never });
    await detectWith(odd, SCENES.single());
    odd.session.apply();
    await flush();
    expect(odd.status()).toBe('applied');
  });

  it('treats a function-valued host result as malformed even when it carries kind: committed', async () => {
    const w = world({ commit: (() => Object.assign(() => undefined, { kind: 'committed' })) as never });
    await detectWith(w, SCENES.single());
    w.session.apply();
    await flush();
    expect(w.session.getState().phase).toMatchObject({ status: 'refused', reason: 'commit-uncertain' });
  });
});
