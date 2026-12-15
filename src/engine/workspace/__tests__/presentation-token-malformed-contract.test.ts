import { describe, expect, it } from 'vitest';

import {
  captureDataToken,
  capturePresentationToken,
  checkDataToken,
  checkPresentationToken,
  publishIfCurrent,
  type DataToken,
  type PresentationToken,
  type SessionObservation,
  type StaleReason,
} from '../session-identity.ts';

/**
 * PEWORK-407: the fail-closed contract of the PRESENTATION token check for malformed and forged input.
 *
 * Two deliberate mutations of `checkPresentationToken` survived every earlier test: removing the malformed
 * early return, and accepting an unknown or missing `kind`. The earlier tests exercise forged DATA tokens and
 * forged observations; this file pins the presentation side through the public API only (no store, worker or
 * activation policy), against an expected table written here from the documented contract, not computed by a
 * copy of the checker.
 *
 * Contract used (module header and `publishIfCurrent` doc): a token or observation that is not well formed is a
 * refusal `malformed`, never a throw and never a match; a data-kind token given to a presentation check is
 * `wrong-kind`; no observation at all is `missing-target`; a refusal never runs the publish callback and a valid
 * current token runs it exactly once.
 */

const VALID_TOKEN = capturePresentationToken({ sessionId: 'A', revision: 3, branchRevision: 1, activationEpoch: 7 });
const CURRENT: SessionObservation = {
  sessionId: 'A',
  revision: 3,
  branchRevision: 1,
  closed: false,
  active: true,
  activationEpoch: 7,
};

const asToken = (value: unknown) => value as PresentationToken;
const asObservation = (value: unknown) => value as SessionObservation;

/** Run the check and the publish gate on the same input; neither may throw, and a refusal never publishes. */
function judge(token: unknown, observation: unknown) {
  let published = 0;
  const check = checkPresentationToken(asToken(token), asObservation(observation));
  const gate = publishIfCurrent(asToken(token), asObservation(observation), () => (published += 1));
  return { check, gate, published };
}

function expectRefusal(token: unknown, observation: unknown, reason: StaleReason, label: string) {
  const { check, gate, published } = judge(token, observation);
  expect(check, label).toEqual({ ok: false, reason });
  expect(gate, label).toEqual({ ok: false, reason });
  expect(published, `${label}: the publish callback must not run on a refusal`).toBe(0);
}

/** For input where the module documents a refusal but not which of several reasons names it first. */
function expectRefusalOneOf(token: unknown, observation: unknown, reasons: StaleReason[], label: string) {
  const { check, gate, published } = judge(token, observation);
  expect(check.ok, label).toBe(false);
  expect(reasons, label).toContain((check as { reason: StaleReason }).reason);
  expect(gate, label).toEqual(check);
  expect(published, `${label}: the publish callback must not run on a refusal`).toBe(0);
}

describe('positive control', () => {
  it('accepts the current token, runs the callback exactly once and returns its value', () => {
    const { check, gate, published } = judge(VALID_TOKEN, CURRENT);
    expect(check).toEqual({ ok: true });
    expect(gate).toEqual({ ok: true, value: 1 });
    expect(published).toBe(1);
    expect(checkPresentationToken(VALID_TOKEN, CURRENT)).toEqual({ ok: true });
  });
});

describe('a token that is not an object, or has no usable kind, is malformed', () => {
  const notObjects: [string, unknown][] = [
    ['null', null],
    ['undefined', undefined],
    ['a number', 7],
    ['a string', 'presentation'],
    ['a boolean', true],
    ['a bigint', 7n],
    ['a symbol', Symbol('presentation')],
    ['a function', () => VALID_TOKEN],
    ['a function that carries every valid field', Object.assign(() => VALID_TOKEN, { ...VALID_TOKEN })],
  ];
  it.each(notObjects)('%s', (name, value) => {
    expectRefusal(value, CURRENT, 'malformed', name);
  });

  const badKinds: [string, unknown][] = [
    ['an array', []],
    ['an object with no kind at all', { sessionId: 'A', revision: 3, branchRevision: 1, activationEpoch: 7 }],
    ['an empty object', {}],
    ['an unknown kind with every identity field matching', { ...VALID_TOKEN, kind: 'preview' }],
    ['a kind differing only in case', { ...VALID_TOKEN, kind: 'Presentation' }],
    ['a kind with a suffix', { ...VALID_TOKEN, kind: 'presentationX' }],
    ['a kind with trailing whitespace', { ...VALID_TOKEN, kind: 'presentation ' }],
    ['a kind with leading whitespace', { ...VALID_TOKEN, kind: ' presentation' }],
    ['an empty kind', { ...VALID_TOKEN, kind: '' }],
    ['a null kind', { ...VALID_TOKEN, kind: null }],
    ['a numeric kind', { ...VALID_TOKEN, kind: 7 }],
    ['an array kind that stringifies to the right word', { ...VALID_TOKEN, kind: ['presentation'] }],
    ['an object kind', { ...VALID_TOKEN, kind: { toString: () => 'presentation' } }],
  ];
  it.each(badKinds)('%s', (name, value) => {
    expectRefusal(value, CURRENT, 'malformed', name);
  });
});

describe('a data-kind token is the wrong kind, not malformed', () => {
  it('a data token, even with every identity field and an activation epoch, is the wrong kind', () => {
    expectRefusal({ ...VALID_TOKEN, kind: 'data' }, CURRENT, 'wrong-kind', 'data-kind with presentation fields');
    expectRefusal(
      captureDataToken({ sessionId: 'A', revision: 3, branchRevision: 1 }),
      CURRENT,
      'wrong-kind',
      'a real data token'
    );
    // And the other way round: a presentation token handed to the data check is the wrong kind too.
    expect(checkDataToken(VALID_TOKEN as unknown as DataToken, CURRENT)).toEqual({ ok: false, reason: 'wrong-kind' });
  });
});

describe('a presentation token with a malformed field is malformed', () => {
  const badIds: [string, unknown][] = [
    ['an empty session id', ''],
    ['a numeric session id', 5],
    ['a null session id', null],
    ['a missing session id', undefined],
    ['an object session id', { toString: () => 'A' }],
  ];
  const badCounts: [string, unknown][] = [
    ['negative', -1],
    ['fractional', 1.5],
    ['NaN', Number.NaN],
    ['infinite', Number.POSITIVE_INFINITY],
    ['beyond the safe integers', 2 ** 53],
    ['a numeric string', '3'],
    ['null', null],
    ['missing', undefined],
  ];

  it.each(badIds)('sessionId: %s', (name, value) => {
    expectRefusal({ ...VALID_TOKEN, sessionId: value }, CURRENT, 'malformed', `sessionId ${name}`);
  });
  for (const field of ['revision', 'branchRevision', 'activationEpoch'] as const) {
    it.each(badCounts)(`${field}: %s`, (name, value) => {
      expectRefusal({ ...VALID_TOKEN, [field]: value }, CURRENT, 'malformed', `${field} ${name}`);
    });
  }
});

describe('a malformed observation is malformed, and no observation is a missing target', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
  ])('%s', (name, value) => {
    expectRefusal(VALID_TOKEN, value, 'missing-target', name);
  });

  const notObservations: [string, unknown][] = [
    ['an empty object', {}],
    ['an array', []],
    ['a string', 'A'],
    ['a number', 5],
    ['a boolean', true],
    ['a function', () => CURRENT],
    ['a function that carries every valid field', Object.assign(() => CURRENT, { ...CURRENT })],
  ];
  it.each(notObservations)('not an observation: %s', (name, value) => {
    expectRefusal(VALID_TOKEN, value, 'malformed', name);
  });

  const badIds: unknown[] = ['', 5, null, undefined, {}];
  const badCounts: unknown[] = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, '3', null, undefined];
  const badFlags: unknown[] = ['no', 'true', 0, 1, null, undefined];
  const cases: [string, Record<string, unknown>][] = [
    ...badIds.map((v): [string, Record<string, unknown>] => [`sessionId ${String(v)}`, { sessionId: v }]),
    ...(['revision', 'branchRevision', 'activationEpoch'] as const).flatMap((field) =>
      badCounts.map((v): [string, Record<string, unknown>] => [`${field} ${String(v)}`, { [field]: v }])
    ),
    ...(['closed', 'active'] as const).flatMap((field) =>
      badFlags.map((v): [string, Record<string, unknown>] => [`${field} ${String(v)}`, { [field]: v }])
    ),
  ];

  it('refuses every malformed observation field, derived as 5 + 3 x 8 + 2 x 6 = 41 cases', () => {
    expect(cases).toHaveLength(5 + 3 * 8 + 2 * 6);
    for (const [name, patch] of cases) {
      expectRefusal(VALID_TOKEN, { ...CURRENT, ...patch }, 'malformed', `observation ${name}`);
    }
  });
});

describe('hostile objects are a refusal, not a throw', () => {
  const fields = ['kind', 'sessionId', 'revision', 'branchRevision', 'activationEpoch'] as const;

  it.each(fields)('a token whose %s getter throws', (field) => {
    const hostile = { ...VALID_TOKEN };
    Object.defineProperty(hostile, field, {
      enumerable: true,
      get() {
        throw new Error(`boom ${field}`);
      },
    });
    expectRefusal(hostile, CURRENT, 'malformed', `token getter ${field}`);
  });

  it.each(['sessionId', 'revision', 'branchRevision', 'activationEpoch', 'closed', 'active'] as const)(
    'an observation whose %s getter throws',
    (field) => {
      const hostile = { ...CURRENT };
      Object.defineProperty(hostile, field, {
        enumerable: true,
        get() {
          throw new Error(`boom ${field}`);
        },
      });
      expectRefusal(VALID_TOKEN, hostile, 'malformed', `observation getter ${field}`);
    }
  );

  it('a revoked proxy as the token, and as the observation', () => {
    const revokedToken = Proxy.revocable({ ...VALID_TOKEN }, {});
    revokedToken.revoke();
    expectRefusal(revokedToken.proxy, CURRENT, 'malformed', 'revoked proxy token');

    const revokedObservation = Proxy.revocable({ ...CURRENT }, {});
    revokedObservation.revoke();
    expectRefusal(VALID_TOKEN, revokedObservation.proxy, 'malformed', 'revoked proxy observation');
  });

  it('a proxy whose get trap throws', () => {
    const trap = {
      get() {
        throw new Error('trap');
      },
    };
    expectRefusal(new Proxy({}, trap), CURRENT, 'malformed', 'throwing proxy token');
    expectRefusal(VALID_TOKEN, new Proxy({}, trap), 'malformed', 'throwing proxy observation');
  });
});

describe('what a presentation token adds to the data identity', () => {
  it('A to B to A keeps the data identity but refuses the old presentation token at activation', () => {
    const dataToken = captureDataToken({ sessionId: 'A', revision: 3, branchRevision: 1 });
    // A is active at epoch 7 (the token's epoch); B is activated (epoch 8); A is activated again (epoch 9).
    const afterRoundTrip: SessionObservation = { ...CURRENT, activationEpoch: 9 };

    expect(checkDataToken(dataToken, afterRoundTrip)).toEqual({ ok: true });
    expectRefusal(VALID_TOKEN, afterRoundTrip, 'activation-changed', 'old token after A to B to A');
    // A fresh token taken after the round trip is good again.
    const fresh = capturePresentationToken({ sessionId: 'A', revision: 3, branchRevision: 1, activationEpoch: 9 });
    expect(judge(fresh, afterRoundTrip).published).toBe(1);
  });

  it('refuses a session that is not the active one, even at the same epoch', () => {
    expectRefusal(VALID_TOKEN, { ...CURRENT, active: false }, 'not-active', 'inactive session');
  });

  it('refuses a revision change and a branch change separately, each with its own reason', () => {
    expectRefusal(VALID_TOKEN, { ...CURRENT, revision: 4 }, 'revision-changed', 'revision changed');
    expectRefusal(VALID_TOKEN, { ...CURRENT, branchRevision: 2 }, 'branch-changed', 'branch changed');
    // A lower value is as stale as a higher one: the check compares for equality, not for an order.
    expectRefusal(VALID_TOKEN, { ...CURRENT, revision: 2 }, 'revision-changed', 'revision went back');
    expectRefusal(VALID_TOKEN, { ...CURRENT, branchRevision: 0 }, 'branch-changed', 'branch went back');
    expectRefusal(VALID_TOKEN, { ...CURRENT, activationEpoch: 6 }, 'activation-changed', 'epoch went back');
    // Which of two simultaneous changes is named first is the module's fixed order, not a rule callers may rely on.
    expectRefusalOneOf(
      VALID_TOKEN,
      { ...CURRENT, revision: 4, branchRevision: 2 },
      ['revision-changed', 'branch-changed'],
      'both changed'
    );
    expectRefusal(VALID_TOKEN, { ...CURRENT, sessionId: 'B' }, 'other-session', 'another session');
    expectRefusal(VALID_TOKEN, { ...CURRENT, closed: true }, 'closed', 'closed session');
  });
});

describe('exhaustive grid of token shapes', () => {
  // Every candidate carries its own label, so the expected verdict is a lookup on labels, not a copy of the checker.
  type Candidate = Readonly<{ value: unknown; valid: boolean }>;
  const KINDS: Candidate[] = [
    { value: 'presentation', valid: true },
    { value: 'data', valid: false },
    { value: 'preview', valid: false },
    { value: 'Presentation', valid: false },
    { value: 'presentationX', valid: false },
    { value: 'presentation ', valid: false },
    { value: '', valid: false },
    { value: null, valid: false },
    { value: 7, valid: false },
    { value: undefined, valid: false },
  ];
  const IDS: Candidate[] = [
    { value: 'A', valid: true },
    { value: '', valid: false },
    { value: 5, valid: false },
    { value: null, valid: false },
    { value: undefined, valid: false },
  ];
  const revisions: Candidate[] = [
    { value: 3, valid: true },
    { value: -1, valid: false },
    { value: 1.5, valid: false },
    { value: Number.NaN, valid: false },
    { value: '3', valid: false },
    { value: undefined, valid: false },
  ];
  const branches: Candidate[] = revisions.map((c) => (c.valid ? { value: 1, valid: true } : c));
  const epochs: Candidate[] = revisions.map((c) => (c.valid ? { value: 7, valid: true } : c));

  /** `JSON.stringify` prints NaN as null and drops undefined: a refusal message must show the real cell. */
  const show = (value: unknown) =>
    JSON.stringify(value, (_key, v) =>
      typeof v === 'number' && Number.isNaN(v) ? 'NaN' : v === undefined ? 'undefined' : v
    );

  it('refuses every malformed shape and accepts only the one well formed cell', () => {
    // 10 kinds x 5 session ids x 6 revisions x 6 branch revisions x 6 epochs = 10,800 cases.
    const expectedCases = 10 * 5 * 6 * 6 * 6;
    expect(KINDS.length * IDS.length * revisions.length * branches.length * epochs.length).toBe(expectedCases);
    expect(expectedCases).toBe(10800);
    let cases = 0;
    let accepted = 0;
    const failures: string[] = [];

    for (const kind of KINDS) {
      for (const id of IDS) {
        for (const revision of revisions) {
          for (const branch of branches) {
            for (const epoch of epochs) {
              cases += 1;
              const token = {
                kind: kind.value,
                sessionId: id.value,
                revision: revision.value,
                branchRevision: branch.value,
                activationEpoch: epoch.value,
              };
              const fieldsValid = id.valid && revision.valid && branch.valid && epoch.valid;
              const allValid = kind.valid && fieldsValid;
              // Documented: a well formed data token handed here is `wrong-kind`; any other refused input is
              // `malformed`. A data-kind token whose fields are ALSO corrupt may be named either way.
              const allowed: StaleReason[] = allValid
                ? []
                : kind.value === 'data'
                  ? fieldsValid
                    ? ['wrong-kind']
                    : ['wrong-kind', 'malformed']
                  : ['malformed'];
              let verdict: ReturnType<typeof checkPresentationToken>;
              let published = 0;
              try {
                verdict = checkPresentationToken(asToken(token), CURRENT);
                const gate = publishIfCurrent(asToken(token), CURRENT, () => (published += 1));
                if (gate.ok !== allValid) failures.push(`gate ${show(token)} gave ${show(gate)}`);
              } catch (error) {
                failures.push(`threw for ${show(token)}: ${String(error)}`);
                continue;
              }
              if (published !== (allValid ? 1 : 0)) failures.push(`callback ran ${published}x for ${show(token)}`);
              if (verdict.ok) accepted += 1;
              if (verdict.ok !== allValid || (!verdict.ok && !allowed.includes(verdict.reason))) {
                failures.push(
                  `${show(token)} gave ${show(verdict)}, expected ${allValid ? 'ok' : allowed.join(' or ')}`
                );
              }
            }
          }
        }
      }
    }

    expect(cases).toBe(expectedCases);
    // Counted from what the checker actually accepted, not from the labels.
    expect(accepted).toBe(1);
    expect(failures.slice(0, 5)).toEqual([]);
  });
});
