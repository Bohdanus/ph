import { describe, expect, it } from 'vitest';

import type { SessionObservation } from '../../engine/workspace/session-identity.ts';
import { OPEN_DOCUMENT_ACTION, RENAME_LAYER_ACTION } from '../../util/constants.ts';
import {
  liveSession,
  planHistoryIntent,
  resolveHistoryIntent,
  sealHistoryIntent,
  type HistoryAsk,
  type HistoryIntent,
  type HistoryIntentView,
} from '../history-intent.ts';
import { createHistoryItem } from '../history-utils.ts';

const opening = (disabled = false) => ({
  ...createHistoryItem({ actionName: OPEN_DOCUMENT_ACTION, layerId: 'layer-1' }, 'open'),
  ...(disabled ? { disabled: true } : {}),
});
const row = (id: string, disabled = false) => ({
  ...createHistoryItem({ actionName: RENAME_LAYER_ACTION, layerId: 'layer-1', args: { name: id } }, id),
  ...(disabled ? { disabled: true } : {}),
});

const view = (overrides: Partial<HistoryIntentView> = {}): HistoryIntentView => ({
  documentId: 'doc-a',
  documentRevision: 4,
  branchRevision: 9,
  historyIndex: 3,
  history: [opening(), row('a'), row('b'), row('c')],
  ...overrides,
});

const observing = (overrides: Partial<SessionObservation> = {}): SessionObservation => ({
  sessionId: 'doc-a',
  revision: 4,
  branchRevision: 9,
  closed: false,
  active: true,
  activationEpoch: 7,
  ...overrides,
});

const sealed = (
  ask: HistoryAsk,
  state = view(),
  observation: SessionObservation | null = observing()
): HistoryIntent => {
  const result = sealHistoryIntent(ask, state, observation);
  if (!result.ok) throw new Error(`not sealed: ${result.reason}`);
  return result.intent;
};

const refusedWith = (reason: string) => ({ ok: false, reason });

/** A timeline with a hole in it, as a sparse array a malformed document could leave. */
const withHole = (rows: unknown[], at: number): HistoryIntentView['history'] => {
  const sparse = [...rows];
  delete sparse[at];
  return sparse as unknown as HistoryIntentView['history'];
};

describe('the live session the wiring judges by', () => {
  it('is the four primitives of an active, open, well-formed session, and nothing else', () => {
    expect(liveSession(observing())).toEqual({
      sessionId: 'doc-a',
      revision: 4,
      branchRevision: 9,
      activationEpoch: 7,
    });
    expect(liveSession(observing({ active: false })), 'a parked photo').toBeNull();
    expect(liveSession(observing({ closed: true })), 'a closed session').toBeNull();
    expect(liveSession(observing({ sessionId: '' })), 'no id').toBeNull();
    expect(liveSession(observing({ revision: -1 })), 'a revision that is not a count').toBeNull();
    expect(liveSession(null)).toBeNull();
    expect(liveSession(undefined)).toBeNull();
  });
});

describe('sealing the intent at the event', () => {
  it('is a frozen record of primitives made of the row, the lifetime and the activation, and nothing else', () => {
    const jump = sealed({ kind: 'jump', historyId: 'a' });
    const toggle = sealed({ kind: 'toggle', historyId: 'b' });

    expect(jump).toEqual({
      kind: 'jump',
      historyId: 'a',
      documentId: 'doc-a',
      documentRevision: 4,
      activationEpoch: 7,
      expectDisabled: null,
    });
    expect(toggle.expectDisabled, 'a toggle is a flip of what the row was at the event').toBe(false);
    for (const intent of [jump, toggle]) {
      expect(Object.isFrozen(intent)).toBe(true);
      expect(
        Object.values(intent).every((value) => ['string', 'number', 'boolean'].includes(typeof value) || value === null)
      ).toBe(true);
    }
  });

  it('keeps its own target when a later click changes the object the earlier one was read from', () => {
    // One mutable target, as a latest-click ref or a render closure would hold: the second press rewrites it while the first waits.
    const shared = { kind: 'jump', historyId: 'a' } as { kind: 'jump' | 'toggle'; historyId: string };
    const first = sealed(shared);
    shared.kind = 'toggle';
    shared.historyId = 'b';
    const second = sealed(shared);

    expect(first).toMatchObject({ kind: 'jump', historyId: 'a' });
    expect(second).toMatchObject({ kind: 'toggle', historyId: 'b' });
    expect(resolveHistoryIntent(first, view(), observing())).toEqual({
      ok: true,
      request: { kind: 'jump', historyId: 'a' },
    });
  });

  it('records the row as the event saw it, not as the state that is read later', () => {
    const state = view();
    const intent = sealed({ kind: 'toggle', historyId: 'b' }, state);

    (state as { history: unknown[] }).history = [];
    (state as { documentId: string }).documentId = 'doc-b';

    expect(intent).toMatchObject({ documentId: 'doc-a', expectDisabled: false });
  });

  it('refuses what is not an ask, and an ask whose fields throw, without throwing', () => {
    const hostile = {
      get kind(): 'jump' {
        throw new Error('no kind');
      },
      historyId: 'a',
    } as HistoryAsk;
    const bad = (ask: unknown) => sealHistoryIntent(ask as HistoryAsk, view(), observing());

    expect(bad(hostile)).toEqual(refusedWith('malformed'));
    expect(bad({ kind: 'redo', historyId: 'a' })).toEqual(refusedWith('malformed'));
    expect(bad({ kind: 'jump', historyId: '' })).toEqual(refusedWith('malformed'));
    expect(bad({ kind: 'jump', historyId: 7 })).toEqual(refusedWith('malformed'));
    expect(bad({ kind: 'jump', historyId: 'a', seenBranchRevision: -1 })).toEqual(refusedWith('malformed'));
    expect(bad({ kind: 'jump', historyId: 'a', seenBranchRevision: 1.5 })).toEqual(refusedWith('malformed'));
    expect(bad({ kind: 'toggle', historyId: 'a', seenDisabled: 'no' })).toEqual(refusedWith('malformed'));
  });

  it('refuses without a live photo: none, a closed one, or one that is not the active one', () => {
    const ask: HistoryAsk = { kind: 'jump', historyId: 'a' };

    expect(sealHistoryIntent(ask, view(), null)).toEqual(refusedWith('no-document'));
    expect(sealHistoryIntent(ask, view(), undefined as unknown as null)).toEqual(refusedWith('no-document'));
    expect(sealHistoryIntent(ask, view(), observing({ closed: true }))).toEqual(refusedWith('no-document'));
    expect(sealHistoryIntent(ask, view(), observing({ active: false }))).toEqual(refusedWith('no-document'));
  });

  it('refuses an observation that is not well formed, rather than matching on undefined or NaN', () => {
    const ask: HistoryAsk = { kind: 'jump', historyId: 'a' };
    const malformed = (overrides: Record<string, unknown>) =>
      sealHistoryIntent(ask, view(), { ...observing(), ...overrides } as SessionObservation);

    expect(malformed({ activationEpoch: undefined })).toEqual(refusedWith('no-document'));
    expect(malformed({ activationEpoch: Number.NaN })).toEqual(refusedWith('no-document'));
    expect(malformed({ sessionId: '' })).toEqual(refusedWith('no-document'));
    expect(malformed({ revision: -1 })).toEqual(refusedWith('no-document'));
    expect(malformed({ closed: undefined })).toEqual(refusedWith('no-document'));
    expect(malformed({ branchRevision: Number.NaN })).toEqual(refusedWith('no-document'));
  });

  it('refuses a state that is not the observed photo, moment or timeline', () => {
    const ask: HistoryAsk = { kind: 'jump', historyId: 'a' };

    expect(sealHistoryIntent(ask, view({ documentId: 'doc-b' }), observing())).toEqual(refusedWith('stale'));
    expect(sealHistoryIntent(ask, view({ documentRevision: 5 }), observing())).toEqual(refusedWith('stale'));
    expect(
      sealHistoryIntent(ask, view({ branchRevision: 10 }), observing()),
      'the rows and the observation were read at different moments'
    ).toEqual(refusedWith('stale'));
  });

  it('refuses an event made on a rendered panel of another photo, revision or activation, before anything is touched', () => {
    const rendered = {
      kind: 'jump',
      historyId: 'a',
      seenDocumentId: 'doc-a',
      seenDocumentRevision: 4,
      seenActivationEpoch: 7,
    } as const;

    expect(
      sealHistoryIntent(rendered, view(), observing()).ok,
      'the photo the panel was rendered for is the live one'
    ).toBe(true);
    expect(
      sealHistoryIntent(rendered, view({ documentId: 'doc-b' }), observing({ sessionId: 'doc-b' })),
      'a handler of photo A after B is live, with the same row ids'
    ).toEqual(refusedWith('stale'));
    expect(
      sealHistoryIntent(rendered, view({ documentRevision: 5 }), observing({ revision: 5 })),
      'a replaced document'
    ).toEqual(refusedWith('stale'));
    expect(
      sealHistoryIntent(rendered, view(), observing({ activationEpoch: 9 })),
      'A to B to A: the same ids, revision and rows in a later activation'
    ).toEqual(refusedWith('stale'));
    expect(sealHistoryIntent({ ...rendered, seenDocumentId: '' }, view(), observing())).toEqual(
      refusedWith('malformed')
    );
    expect(sealHistoryIntent({ ...rendered, seenDocumentRevision: -1 }, view(), observing())).toEqual(
      refusedWith('malformed')
    );
    expect(sealHistoryIntent({ ...rendered, seenActivationEpoch: Number.NaN }, view(), observing())).toEqual(
      refusedWith('malformed')
    );
  });

  it('judges by what it read once: a field that answers differently the second time is not read twice', () => {
    let reads = 0;
    const shifting = {
      ...observing(),
      get activationEpoch() {
        reads++;
        return reads === 1 ? 7 : 99;
      },
    } as SessionObservation;

    const sealedIntent = sealHistoryIntent({ kind: 'jump', historyId: 'a' }, view(), shifting);

    expect(reads, 'once').toBe(1);
    expect(sealedIntent.ok && sealedIntent.intent.activationEpoch).toBe(7);
    const throwing = {
      ...observing(),
      get revision(): number {
        throw new Error('no revision');
      },
    } as SessionObservation;
    expect(sealHistoryIntent({ kind: 'jump', historyId: 'a' }, view(), throwing)).toEqual(refusedWith('no-document'));
  });

  it('refuses a row that was picked on another branch of the timeline than the one there is now', () => {
    expect(sealHistoryIntent({ kind: 'jump', historyId: 'a', seenBranchRevision: 8 }, view(), observing())).toEqual(
      refusedWith('stale')
    );
    expect(sealHistoryIntent({ kind: 'jump', historyId: 'a', seenBranchRevision: 9 }, view(), observing()).ok).toBe(
      true
    );
  });

  it('refuses a toggle of a row that is not as the user saw it, and takes the state of the event when none was seen', () => {
    const state = view({ history: [opening(), row('a', true), row('b'), row('c')] });

    expect(sealHistoryIntent({ kind: 'toggle', historyId: 'a', seenDisabled: false }, state, observing())).toEqual(
      refusedWith('stale')
    );
    expect(sealed({ kind: 'toggle', historyId: 'a', seenDisabled: true }, state).expectDisabled).toBe(true);
    expect(sealed({ kind: 'toggle', historyId: 'a' }, state).expectDisabled, 'the row as the event found it').toBe(
      true
    );
    expect(
      sealed({ kind: 'jump', historyId: 'a', seenDisabled: false }, state).expectDisabled,
      'a jump pins nothing'
    ).toBeNull();
  });

  it('refuses before anything is touched what the timeline would not act on, or would throw on', () => {
    expect(sealHistoryIntent({ kind: 'jump', historyId: 'nope' }, view(), observing())).toEqual(refusedWith('missing'));
    expect(sealHistoryIntent({ kind: 'jump', historyId: 'c' }, view(), observing()), 'the cursor row').toEqual(
      refusedWith('unchanged')
    );
    expect(sealHistoryIntent({ kind: 'toggle', historyId: 'open' }, view(), observing()), 'the opening row').toEqual(
      refusedWith('protected')
    );
    expect(
      sealHistoryIntent(
        { kind: 'jump', historyId: 'open' },
        view({ history: [opening(true), row('a'), row('b'), row('c')] }),
        observing()
      ),
      'a switched-off opening row has nothing to show, whether or not it is the cursor'
    ).toEqual(refusedWith('protected'));
    expect(
      sealHistoryIntent(
        { kind: 'jump', historyId: 'open' },
        view({ historyIndex: 0, history: [opening(true), row('a')] }),
        observing()
      ),
      'protected comes before unchanged'
    ).toEqual(refusedWith('protected'));
    expect(
      sealHistoryIntent(
        { kind: 'jump', historyId: 'a' },
        view({ history: [opening(), row('a'), row('a')] }),
        observing()
      ),
      'an id that is two rows'
    ).toEqual(refusedWith('ambiguous'));
  });

  it('refuses a timeline with a hole or a row that is not one, wherever the target is', () => {
    const holed = view({ history: withHole([opening(), row('gone'), row('a'), row('b')], 1) });
    const idless = view({ history: [opening(), { actionName: RENAME_LAYER_ACTION }, row('a'), row('b')] as never });
    const nullRow = view({ history: [opening(), null, row('a'), row('b')] as never });
    const ask: HistoryAsk = { kind: 'jump', historyId: 'a' };

    expect(sealHistoryIntent(ask, holed, observing()), 'a target after a hole is not accepted').toEqual(
      refusedWith('malformed')
    );
    expect(sealHistoryIntent(ask, idless, observing())).toEqual(refusedWith('malformed'));
    expect(sealHistoryIntent(ask, nullRow, observing())).toEqual(refusedWith('malformed'));
  });

  it('accepts what the legacy navigation acted on: a toggle of any other row (also of the cursor row), a jump elsewhere, a switched-off opening row to toggle on', () => {
    expect(sealHistoryIntent({ kind: 'toggle', historyId: 'c' }, view(), observing()).ok).toBe(true);
    expect(sealHistoryIntent({ kind: 'toggle', historyId: 'a' }, view(), observing()).ok).toBe(true);
    expect(sealHistoryIntent({ kind: 'jump', historyId: 'open' }, view(), observing()).ok).toBe(true);
    expect(
      sealHistoryIntent(
        { kind: 'toggle', historyId: 'open' },
        view({ history: [opening(true), row('a'), row('b'), row('c')] }),
        observing()
      ).ok
    ).toBe(true);
  });
});

describe('resolving the intent against the accepted state the command reads', () => {
  // The cursor is on row `a` (index 1) when the event happens; `b` and `c` are the redo suffix.
  const atA = () => view({ historyIndex: 1 });
  // A Text flush at that non-tip cursor: the redo suffix is pruned, a row is appended, the cursor and the branch move.
  const flushed = (extra: Partial<HistoryIntentView> = {}) =>
    view({ branchRevision: 10, historyIndex: 2, history: [opening(), row('a'), row('text')], ...extra });
  const afterFlush = () => observing({ branchRevision: 10 });

  it('means the same request, with the original row, when nothing changed', () => {
    const intent = sealed({ kind: 'toggle', historyId: 'b' });

    expect(resolveHistoryIntent(intent, view(), observing())).toEqual({
      ok: true,
      request: { kind: 'toggle', historyId: 'b' },
    });
  });

  it('follows the row by its id across a flush that moved the cursor and the branch', () => {
    const intent = sealed({ kind: 'jump', historyId: 'open' }, atA());

    expect(resolveHistoryIntent(intent, flushed(), afterFlush())).toEqual({
      ok: true,
      request: { kind: 'jump', historyId: 'open' },
    });
  });

  it('finds a surviving row wherever it is now, and never takes the row that is where it was', () => {
    const intent = sealed({ kind: 'jump', historyId: 'a' });
    const moved = view({ historyIndex: 3, history: [opening(), row('z'), row('a'), row('text')] });

    expect(resolveHistoryIntent(intent, moved, observing())).toEqual({
      ok: true,
      request: { kind: 'jump', historyId: 'a' },
    });
    // The row at the old position is another row now, and the original one is gone: nothing is acted on instead of it.
    const pruned = sealed({ kind: 'toggle', historyId: 'b' }, atA());
    expect(resolveHistoryIntent(pruned, flushed(), afterFlush()), 'index 2 holds the new text row').toEqual(
      refusedWith('missing')
    );
  });

  it('refuses a jump to the row that is the cursor by the time it resolves', () => {
    const intent = sealed({ kind: 'jump', historyId: 'a' });
    const earlier = view({ historyIndex: 1 });

    expect(resolveHistoryIntent(intent, earlier, observing())).toEqual(refusedWith('unchanged'));
  });

  it('refuses another lifetime of the same photo: a replaced document, another id, or another activation', () => {
    const intent = sealed({ kind: 'jump', historyId: 'a' });

    expect(resolveHistoryIntent(intent, view({ documentRevision: 5 }), observing({ revision: 5 }))).toEqual(
      refusedWith('stale')
    );
    expect(resolveHistoryIntent(intent, view({ documentId: 'doc-b' }), observing({ sessionId: 'doc-b' }))).toEqual(
      refusedWith('stale')
    );
    expect(
      resolveHistoryIntent(intent, view(), observing({ activationEpoch: 8 })),
      'A to B to A is not the activation the event was made in, though the id, revision and rows are the same'
    ).toEqual(refusedWith('stale'));
  });

  it('refuses when only one of the observed session and the rows moved', () => {
    const intent = sealed({ kind: 'jump', historyId: 'a' });

    expect(
      resolveHistoryIntent(intent, view(), observing({ revision: 5 })),
      'the registry replaced the document'
    ).toEqual(refusedWith('stale'));
    expect(resolveHistoryIntent(intent, view(), observing({ sessionId: 'doc-b' })), 'another photo is live').toEqual(
      refusedWith('stale')
    );
    expect(resolveHistoryIntent(intent, view({ documentId: 'doc-b' }), observing())).toEqual(refusedWith('stale'));
    expect(
      resolveHistoryIntent(intent, view({ documentRevision: 5 }), observing()),
      'the rows are of another revision than the intent and the observation'
    ).toEqual(refusedWith('stale'));
    expect(
      resolveHistoryIntent(intent, view({ branchRevision: 11 }), observing()),
      'the rows and the observation were read at different moments'
    ).toEqual(refusedWith('stale'));
  });

  it('refuses a photo that is gone, not active, or observed in a form that is not one', () => {
    const intent = sealed({ kind: 'jump', historyId: 'a' });

    expect(resolveHistoryIntent(intent, view(), null)).toEqual(refusedWith('no-document'));
    expect(resolveHistoryIntent(intent, view(), undefined as unknown as null)).toEqual(refusedWith('no-document'));
    expect(resolveHistoryIntent(intent, view(), observing({ active: false }))).toEqual(refusedWith('no-document'));
    expect(resolveHistoryIntent(intent, view(), observing({ closed: true }))).toEqual(refusedWith('no-document'));
    expect(resolveHistoryIntent(intent, view(), observing({ activationEpoch: Number.NaN }))).toEqual(
      refusedWith('no-document')
    );
  });

  it('judges the row again: what became ambiguous, malformed or protected since the event is refused', () => {
    const toggle = sealed({ kind: 'toggle', historyId: 'b' });
    const toggleOpening = sealed(
      { kind: 'toggle', historyId: 'open' },
      view({ history: [opening(true), row('a'), row('b'), row('c')] })
    );
    const jumpOpening = sealed({ kind: 'jump', historyId: 'open' });

    expect(
      resolveHistoryIntent(toggle, view({ history: [opening(), row('a'), row('b'), row('b')] }), observing())
    ).toEqual(refusedWith('ambiguous'));
    expect(
      resolveHistoryIntent(toggle, view({ history: withHole([opening(), row('gone'), row('b')], 1) }), observing())
    ).toEqual(refusedWith('malformed'));
    expect(
      resolveHistoryIntent(
        toggleOpening,
        view({ history: [opening(false), row('a'), row('b'), row('c')] }),
        observing()
      ),
      'a switched-off opening row that is on again cannot be switched off'
    ).toEqual(refusedWith('protected'));
    expect(
      resolveHistoryIntent(jumpOpening, view({ history: [opening(true), row('a'), row('b'), row('c')] }), observing()),
      'an opening row that was switched off since has nothing to show'
    ).toEqual(refusedWith('protected'));
  });

  it('refuses a toggle whose row survived but was flipped by somebody else, rather than flipping it back', () => {
    const intent = sealed({ kind: 'toggle', historyId: 'b' });
    const flipped = view({ history: [opening(), row('a'), row('b', true), row('c')] });

    expect(resolveHistoryIntent(intent, flipped, observing())).toEqual(refusedWith('stale'));
    expect(
      resolveHistoryIntent(intent, view(), observing()).ok,
      'the row as it was seen is the row that is there, also when it is the cursor row'
    ).toBe(true);
    expect(
      resolveHistoryIntent(sealed({ kind: 'toggle', historyId: 'c' }), view(), observing()).ok,
      'a toggle of the cursor row is a request'
    ).toBe(true);
  });

  it('acts on a toggle whose row survived a flush unmodified, as the architect allows', () => {
    const intent = sealed({ kind: 'toggle', historyId: 'a' }, atA());

    expect(resolveHistoryIntent(intent, flushed(), afterFlush())).toEqual({
      ok: true,
      request: { kind: 'toggle', historyId: 'a' },
    });
  });

  it('is not an intent unless it is what the seal makes: a forged kind, a missing flip or a bad lifetime is malformed', () => {
    const intent = sealed({ kind: 'toggle', historyId: 'b' });
    const forged = (overrides: Record<string, unknown>) =>
      resolveHistoryIntent({ ...intent, ...overrides } as HistoryIntent, view(), observing());

    expect(forged({ kind: 'redo' })).toEqual(refusedWith('malformed'));
    expect(forged({ kind: 'redo', expectDisabled: null }), 'not read as a jump by default').toEqual(
      refusedWith('malformed')
    );
    expect(forged({ expectDisabled: null })).toEqual(refusedWith('malformed'));
    expect(forged({ kind: 'jump' }), 'a jump pins nothing').toEqual(refusedWith('malformed'));
    expect(forged({ historyId: '' })).toEqual(refusedWith('malformed'));
    expect(forged({ documentRevision: -1 })).toEqual(refusedWith('malformed'));
    expect(forged({ activationEpoch: undefined })).toEqual(refusedWith('malformed'));
    expect(resolveHistoryIntent(null as unknown as HistoryIntent, view(), observing())).toEqual(
      refusedWith('malformed')
    );
  });

  it('reads the intent once: the request is made of what was validated, and a getter that throws is malformed', () => {
    const intent = sealed({ kind: 'jump', historyId: 'a' });
    let reads = 0;
    const shifting = {
      ...intent,
      get historyId() {
        reads++;
        return reads === 1 ? 'a' : 'open';
      },
    } as HistoryIntent;

    const resolved = resolveHistoryIntent(shifting, view(), observing());

    expect(reads, 'once').toBe(1);
    expect(resolved).toEqual({ ok: true, request: { kind: 'jump', historyId: 'a' } });
    const throwing = {
      ...intent,
      get kind(): 'jump' {
        throw new Error('no kind');
      },
    } as HistoryIntent;
    expect(resolveHistoryIntent(throwing, view(), observing())).toEqual(refusedWith('malformed'));
  });

  it('makes a request of its own: frozen, and not the intent', () => {
    const intent = sealed({ kind: 'jump', historyId: 'a' });

    const resolved = resolveHistoryIntent(intent, view(), observing());

    expect(resolved.ok && Object.isFrozen(resolved.request)).toBe(true);
    expect(resolved.ok && (resolved.request as object)).not.toBe(intent);
    expect(resolved.ok && Object.keys(resolved.request).sort()).toEqual(['historyId', 'kind']);
  });
});

describe('the plan for the Store', () => {
  it('is the request against the five things of the accepted state that the caller read, the rows by reference', () => {
    const intent = sealed({ kind: 'jump', historyId: 'a' });
    const state = view();

    const plan = planHistoryIntent(intent, state, observing());

    expect(plan).toEqual({
      base: {
        documentId: 'doc-a',
        documentRevision: 4,
        branchRevision: 9,
        historyIndex: 3,
        history: state.history,
      },
      request: { kind: 'jump', historyId: 'a' },
    });
    expect(plan?.base.history, 'the accepted rows themselves, which is what the Store compares').toBe(state.history);
    expect(plan?.base, 'holds nothing else of what the caller read').not.toBe(state);
    expect(Object.keys(plan?.base ?? {}).sort()).toEqual([
      'branchRevision',
      'documentId',
      'documentRevision',
      'history',
      'historyIndex',
    ]);
  });

  it('cannot be changed once it is made, and does not follow a later change of the object that was read', () => {
    const intent = sealed({ kind: 'jump', historyId: 'a' });
    const state = view();
    const plan = planHistoryIntent(intent, state, observing());
    (state as { historyIndex: number }).historyIndex = 0;

    expect(plan?.base.historyIndex).toBe(3);
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan?.base)).toBe(true);
    expect(Object.isFrozen(plan?.request)).toBe(true);
  });

  it('is null when the intent does not stand, whatever the reason', () => {
    const intent = sealed({ kind: 'jump', historyId: 'a' });

    expect(planHistoryIntent(intent, view({ history: [opening()], historyIndex: 0 }), observing())).toBeNull();
    expect(planHistoryIntent(intent, view(), observing({ activationEpoch: 1 }))).toBeNull();
    expect(planHistoryIntent(intent, view(), null)).toBeNull();
  });
});
