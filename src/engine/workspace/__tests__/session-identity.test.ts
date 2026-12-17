import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  captureDataToken,
  checkDataToken,
  checkPresentationToken,
  capturePresentationToken,
  publishIfCurrent,
  type DataToken,
  type PresentationToken,
  type SessionObservation,
} from '../session-identity.ts';

/** A tiny provider, owned by the test: it alone mints ids, bumps revisions and the activation epoch. */
class Provider {
  epoch = 0;
  activeId: string | null = null;
  private readonly sessions = new Map<string, { revision: number; branch: number; closed: boolean }>();
  open(id: string) {
    this.sessions.set(id, { revision: 0, branch: 0, closed: false });
  }
  activate(id: string) {
    if (this.activeId === id) return;
    this.activeId = id;
    this.epoch += 1;
  }
  edit(id: string) {
    this.sessions.get(id)!.revision += 1;
  }
  cutBranch(id: string) {
    const s = this.sessions.get(id)!;
    s.revision += 1;
    s.branch += 1;
  }
  close(id: string) {
    this.sessions.get(id)!.closed = true;
    if (this.activeId === id) this.activeId = null; // closing activates nothing and does not bump the epoch
  }
  observe(id: string): SessionObservation | undefined {
    const s = this.sessions.get(id);
    if (!s) return undefined;
    return {
      sessionId: id,
      revision: s.revision,
      branchRevision: s.branch,
      closed: s.closed,
      active: this.activeId === id,
      activationEpoch: this.epoch,
    };
  }
  data(id: string): DataToken {
    const o = this.observe(id)!;
    return captureDataToken(o);
  }
  presentation(id: string): PresentationToken {
    const o = this.observe(id)!;
    return capturePresentationToken(o);
  }
}

const twoSessions = () => {
  const p = new Provider();
  p.open('A');
  p.open('B');
  p.activate('A');
  return p;
};

describe('A -> B -> A', () => {
  it('refuses a presentation token begun in A after the round trip though A never changed; a data token survives', () => {
    const p = twoSessions();
    const presentation = p.presentation('A');
    const data = p.data('A');
    p.activate('B');
    p.activate('A');
    expect(p.observe('A')).toMatchObject({ revision: 0, branchRevision: 0, active: true }); // nothing about A moved
    expect(checkPresentationToken(presentation, p.observe('A'))).toEqual({ ok: false, reason: 'activation-changed' });
    expect(checkDataToken(data, p.observe('A'))).toEqual({ ok: true });
  });

  it('a fresh token after the round trip is accepted, and goes stale on the next activation', () => {
    const p = twoSessions();
    p.activate('B');
    p.activate('A');
    const fresh = p.presentation('A');
    expect(checkPresentationToken(fresh, p.observe('A'))).toEqual({ ok: true });
    p.activate('B');
    expect(checkPresentationToken(fresh, p.observe('A'))).toEqual({ ok: false, reason: 'not-active' });
  });

  it('while A is inactive, its presentation token is refused as not-active, its data token still good', () => {
    const p = twoSessions();
    const presentation = p.presentation('A');
    const data = p.data('A');
    p.activate('B');
    expect(checkPresentationToken(presentation, p.observe('A'))).toEqual({ ok: false, reason: 'not-active' });
    expect(checkDataToken(data, p.observe('A'))).toEqual({ ok: true });
  });

  it('a token for A is never accepted against B, even when B has the same revisions, and B is not touched by A', () => {
    const p = twoSessions();
    const data = p.data('A');
    expect(p.observe('A')).toMatchObject({ revision: 0, branchRevision: 0 });
    expect(p.observe('B')).toMatchObject({ revision: 0, branchRevision: 0 });
    expect(checkDataToken(data, p.observe('B'))).toEqual({ ok: false, reason: 'other-session' });
    p.activate('B');
    expect(
      checkPresentationToken(
        capturePresentationToken({ sessionId: 'A', revision: 0, branchRevision: 0, activationEpoch: p.epoch }),
        p.observe('B')
      )
    ).toEqual({ ok: false, reason: 'other-session' });
  });
});

describe('what makes each kind stale', () => {
  it('an edit stales both kinds: the revision moved', () => {
    const p = twoSessions();
    const presentation = p.presentation('A');
    const data = p.data('A');
    p.edit('A');
    expect(checkDataToken(data, p.observe('A'))).toEqual({ ok: false, reason: 'revision-changed' });
    expect(checkPresentationToken(presentation, p.observe('A'))).toEqual({ ok: false, reason: 'revision-changed' });
  });

  it('a branch cut with the same revision count is still caught by the branch revision', () => {
    const observation = (branch: number): SessionObservation => ({
      sessionId: 'A',
      revision: 5,
      branchRevision: branch,
      closed: false,
      active: true,
      activationEpoch: 1,
    });
    const data = captureDataToken(observation(0));
    expect(checkDataToken(data, observation(1))).toEqual({ ok: false, reason: 'branch-changed' });
    expect(checkDataToken(data, observation(0))).toEqual({ ok: true });
  });

  it('a closed session refuses every token, forever, with no epoch change needed', () => {
    const p = twoSessions();
    const presentation = p.presentation('A');
    const data = p.data('A');
    const epoch = p.epoch;
    p.close('A');
    expect(p.epoch).toBe(epoch);
    expect(checkDataToken(data, p.observe('A'))).toEqual({ ok: false, reason: 'closed' });
    expect(checkPresentationToken(presentation, p.observe('A'))).toEqual({ ok: false, reason: 'closed' });
    p.activate('B');
    p.activate('B');
    expect(checkDataToken(data, p.observe('A'))).toEqual({ ok: false, reason: 'closed' });
  });

  it('a missing target (undefined or null) is refused, never accepted', () => {
    const data = captureDataToken({ sessionId: 'gone', revision: 0, branchRevision: 0 });
    const presentation = capturePresentationToken({
      sessionId: 'gone',
      revision: 0,
      branchRevision: 0,
      activationEpoch: 0,
    });
    for (const missing of [undefined, null]) {
      expect(checkDataToken(data, missing)).toEqual({ ok: false, reason: 'missing-target' });
      expect(checkPresentationToken(presentation, missing)).toEqual({ ok: false, reason: 'missing-target' });
    }
  });

  it('the same file name, layer ids and row ids in two sessions change nothing: identity is the lifetime id alone', () => {
    // Nothing in the token or the observation mentions a file name, layer or row, so reusing them cannot collide.
    const keys = Object.keys(captureDataToken({ sessionId: 'x', revision: 0, branchRevision: 0 })).sort();
    expect(keys).toEqual(['branchRevision', 'kind', 'revision', 'sessionId']);
    expect(
      Object.keys(
        capturePresentationToken({ sessionId: 'x', revision: 0, branchRevision: 0, activationEpoch: 0 })
      ).sort()
    ).toEqual(['activationEpoch', 'branchRevision', 'kind', 'revision', 'sessionId']);
  });
});

describe('capture validation and immutability', () => {
  it('refuses a malformed id or number at capture', () => {
    for (const sessionId of ['', undefined, null, 5, {}] as unknown[]) {
      expect(
        () => captureDataToken({ sessionId: sessionId as string, revision: 0, branchRevision: 0 }),
        String(sessionId)
      ).toThrow(TypeError);
    }
    for (const bad of [-1, 1.5, NaN, Infinity, 2 ** 53, '1' as unknown as number, undefined as unknown as number]) {
      expect(
        () => captureDataToken({ sessionId: 'a', revision: bad, branchRevision: 0 }),
        `revision ${String(bad)}`
      ).toThrow(RangeError);
      expect(
        () => captureDataToken({ sessionId: 'a', revision: 0, branchRevision: bad }),
        `branch ${String(bad)}`
      ).toThrow(RangeError);
      expect(
        () => capturePresentationToken({ sessionId: 'a', revision: 0, branchRevision: 0, activationEpoch: bad }),
        `epoch ${String(bad)}`
      ).toThrow(RangeError);
    }
    expect(captureDataToken({ sessionId: 'a', revision: Number.MAX_SAFE_INTEGER, branchRevision: 0 }).revision).toBe(
      Number.MAX_SAFE_INTEGER
    );
  });

  it('captures primitive values, not the caller object: later mutation of the source or the token changes nothing', () => {
    const source = { sessionId: 'A', revision: 3, branchRevision: 1, closed: false, active: true, activationEpoch: 2 };
    const token = capturePresentationToken(source);
    source.revision = 99;
    source.sessionId = 'Z';
    expect(token).toEqual({ kind: 'presentation', sessionId: 'A', revision: 3, branchRevision: 1, activationEpoch: 2 });
    expect(Object.isFrozen(token)).toBe(true);
    expect(() => {
      (token as { revision: number }).revision = 4;
    }).toThrow(TypeError);
    expect(token.revision).toBe(3);
    const data = captureDataToken(source);
    expect(Object.isFrozen(data)).toBe(true);
    expect(() => {
      (data as { sessionId: string }).sessionId = 'Q';
    }).toThrow(TypeError);
    expect(data.sessionId).toBe('Z');
  });

  it('fails closed on forged or corrupt tokens and observations: a refusal, never a throw, never a match', () => {
    const good = captureDataToken({ sessionId: 'A', revision: 1, branchRevision: 1 });
    const obs: SessionObservation = {
      sessionId: 'A',
      revision: 1,
      branchRevision: 1,
      closed: false,
      active: true,
      activationEpoch: 0,
    };
    const forgedTokens: unknown[] = [
      null,
      undefined,
      5,
      'data',
      [],
      {},
      { kind: 'data' },
      { ...good, revision: NaN },
      { ...good, sessionId: '' },
      { ...good, branchRevision: -1 },
      { ...good, kind: 'other' },
      // Fields inherited from a prototype are not own fields of an issued token.
      Object.create({ ...good }),
    ];
    for (const token of forgedTokens) {
      const result = checkDataToken(token as DataToken, obs);
      expect(result.ok, JSON.stringify(token)).toBe(false);
    }
    // A token that is not a data token at all is `malformed`, not a revision or session mismatch, and a kind-less
    // token with every other field right must not be accepted.
    for (const token of [
      ...forgedTokens,
      { sessionId: 'A', revision: 1, branchRevision: 1 },
      { ...good, revision: '1' },
      { ...good, branchRevision: '1' },
      { ...good, sessionId: 5 },
    ]) {
      expect(checkDataToken(token as DataToken, obs), JSON.stringify(token)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
    const forgedObservations: unknown[] = [
      {},
      'A',
      5,
      { ...obs, revision: NaN },
      { ...obs, sessionId: 5 },
      { ...obs, closed: 'no' },
      { ...obs, active: undefined },
      { ...obs, activationEpoch: -1 },
      { ...obs, branchRevision: NaN },
      { ...obs, branchRevision: -1 },
      { ...obs, branchRevision: 1.5 },
      { ...obs, branchRevision: '1' },
      { ...obs, sessionId: '' },
    ];
    for (const observation of forgedObservations) {
      expect(checkDataToken(good, observation as SessionObservation), JSON.stringify(observation)).toEqual({
        ok: false,
        reason: 'malformed',
      });
    }
    // NaN equals nothing, itself included: a corrupt pair must not match through ===.
    expect(checkDataToken({ ...good, revision: NaN }, { ...obs, revision: NaN }).ok).toBe(false);
  });

  it('fails closed on forged presentation tokens too: always `malformed`, never a throw, never a match', () => {
    const good = capturePresentationToken({ sessionId: 'A', revision: 1, branchRevision: 1, activationEpoch: 3 });
    const obs: SessionObservation = {
      sessionId: 'A',
      revision: 1,
      branchRevision: 1,
      closed: false,
      active: true,
      activationEpoch: 3,
    };
    expect(checkPresentationToken(good, obs)).toEqual({ ok: true });
    const forgedTokens: unknown[] = [
      null,
      undefined,
      5,
      'presentation',
      [],
      {},
      { kind: 'presentation' },
      // Every other field is right, only the kind is missing or unknown: it must not be accepted.
      { sessionId: 'A', revision: 1, branchRevision: 1, activationEpoch: 3 },
      { ...good, kind: 'other' },
      { ...good, kind: undefined },
      { ...good, kind: 5 },
      { ...good, revision: NaN },
      { ...good, revision: '1' },
      { ...good, revision: 1.5 },
      { ...good, sessionId: '' },
      { ...good, sessionId: 5 },
      { ...good, branchRevision: -1 },
      { ...good, branchRevision: '1' },
      { ...good, activationEpoch: -1 },
      { ...good, activationEpoch: '3' },
      { ...good, activationEpoch: undefined },
    ];
    for (const token of forgedTokens) {
      expect(checkPresentationToken(token as PresentationToken, obs), JSON.stringify(token)).toEqual({
        ok: false,
        reason: 'malformed',
      });
      let published = 0;
      expect(publishIfCurrent(token as PresentationToken, obs, () => (published += 1))).toEqual({
        ok: false,
        reason: 'malformed',
      });
      expect(published).toBe(0);
    }
    // The same forged inputs against a missing or corrupt observation are still refusals.
    for (const observation of [null, undefined, {}, { ...obs, branchRevision: NaN }]) {
      for (const token of forgedTokens) {
        expect(checkPresentationToken(token as PresentationToken, observation as SessionObservation).ok).toBe(false);
      }
    }
    // A DATA token fed to the presentation check is the one `wrong-kind`, and only a real data token is.
    expect(checkPresentationToken(captureDataToken(obs) as unknown as PresentationToken, obs)).toEqual({
      ok: false,
      reason: 'wrong-kind',
    });
  });
});

describe('a refusal names the first thing that is wrong', () => {
  const token = capturePresentationToken({ sessionId: 'A', revision: 1, branchRevision: 1, activationEpoch: 3 });
  const current: SessionObservation = {
    sessionId: 'A',
    revision: 1,
    branchRevision: 1,
    closed: false,
    active: true,
    activationEpoch: 3,
  };

  it.each([
    [
      'a closed observation of ANOTHER session is closed, not other-session',
      { closed: true, sessionId: 'B' },
      'closed',
    ],
    ['closed beats a moved revision', { closed: true, revision: 2 }, 'closed'],
    ['another session beats a moved revision', { sessionId: 'B', revision: 2 }, 'other-session'],
    ['another session beats a moved branch', { sessionId: 'B', branchRevision: 2 }, 'other-session'],
    ['a moved revision beats a moved branch', { revision: 2, branchRevision: 2 }, 'revision-changed'],
    ['a stale revision beats not-active', { revision: 2, active: false }, 'revision-changed'],
    ['a moved branch beats not-active', { branchRevision: 2, active: false }, 'branch-changed'],
    ['a closed session beats not-active', { closed: true, active: false }, 'closed'],
    ['not-active beats a changed activation epoch', { active: false, activationEpoch: 4 }, 'not-active'],
    ['a changed activation epoch alone', { activationEpoch: 4 }, 'activation-changed'],
  ] as const)('%s', (_name, change, reason) => {
    const observation = { ...current, ...change };
    expect(checkPresentationToken(token, observation)).toEqual({ ok: false, reason });
    // The data check knows the same order for the fields it reads, and ignores activation altogether.
    const data = captureDataToken(token);
    const dataReason = reason === 'not-active' || reason === 'activation-changed' ? undefined : reason;
    expect(checkDataToken(data, observation)).toEqual(dataReason ? { ok: false, reason: dataReason } : { ok: true });
  });
});

describe('hostile objects are read once', () => {
  const token = capturePresentationToken({ sessionId: 'A', revision: 1, branchRevision: 0, activationEpoch: 5 });

  it('an observation whose getters change on every read is judged on one set of values, never mixed', () => {
    let reads = 0;
    const flipping = {
      get sessionId() {
        reads += 1;
        return reads === 1 ? 'A' : 'B';
      },
      revision: 1,
      branchRevision: 0,
      closed: false,
      active: true,
      activationEpoch: 5,
    };
    // One read of sessionId: 'A', so the token matches. A second read would have refused it as other-session.
    expect(checkPresentationToken(token, flipping)).toEqual({ ok: true });
    expect(reads).toBe(1);

    let activeReads = 0;
    const flippingActive = {
      sessionId: 'A',
      revision: 1,
      branchRevision: 0,
      closed: false,
      activationEpoch: 5,
      get active() {
        activeReads += 1;
        return activeReads === 1;
      },
    };
    expect(checkPresentationToken(token, flippingActive)).toEqual({ ok: true });
    expect(activeReads).toBe(1);
  });

  it('a getter or proxy that throws is a refusal, not a throw', () => {
    const throwing = {
      get sessionId(): string {
        throw new Error('boom');
      },
      revision: 1,
      branchRevision: 0,
      closed: false,
      active: true,
      activationEpoch: 5,
    };
    expect(checkPresentationToken(token, throwing)).toEqual({ ok: false, reason: 'malformed' });
    const proxy = new Proxy(
      {},
      {
        get: () => {
          throw new Error('trap');
        },
      }
    );
    expect(
      checkDataToken(
        captureDataToken({ sessionId: 'A', revision: 1, branchRevision: 0 }),
        proxy as unknown as SessionObservation
      )
    ).toEqual({ ok: false, reason: 'malformed' });
    expect(checkDataToken(proxy as unknown as DataToken, null)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('a forged token with a flipping getter is read once too', () => {
    let reads = 0;
    const forged = {
      kind: 'data',
      get sessionId() {
        reads += 1;
        return reads === 1 ? 'A' : '';
      },
      revision: 1,
      branchRevision: 0,
    };
    const observation: SessionObservation = {
      sessionId: 'A',
      revision: 1,
      branchRevision: 0,
      closed: false,
      active: false,
      activationEpoch: 0,
    };
    expect(checkDataToken(forged as unknown as DataToken, observation)).toEqual({ ok: true });
    expect(reads).toBe(1);
  });
});

describe('kinds are not interchangeable', () => {
  const data = captureDataToken({ sessionId: 'A', revision: 0, branchRevision: 0 });
  const presentation = capturePresentationToken({ sessionId: 'A', revision: 0, branchRevision: 0, activationEpoch: 0 });
  const observation: SessionObservation = {
    sessionId: 'A',
    revision: 0,
    branchRevision: 0,
    closed: false,
    active: true,
    activationEpoch: 0,
  };

  it('a data token is refused wrong-kind by the presentation check and the other way round, at run time', () => {
    expect(checkPresentationToken(data as unknown as PresentationToken, observation)).toEqual({
      ok: false,
      reason: 'wrong-kind',
    });
    expect(checkDataToken(presentation as unknown as DataToken, observation)).toEqual({
      ok: false,
      reason: 'wrong-kind',
    });
    expect(checkDataToken(data, observation)).toEqual({ ok: true });
    expect(checkPresentationToken(presentation, observation)).toEqual({ ok: true });
  });

  it('type level: a data token cannot be passed where a presentation token is required, nor a missing token or target', () => {
    let published = 0;
    // @ts-expect-error a data-only token must not be accepted by a presentation callback
    expect(publishIfCurrent(data, observation, () => (published += 1))).toEqual({ ok: false, reason: 'wrong-kind' });
    expect(published).toBe(0);
    // @ts-expect-error a data token has no activationEpoch, so it is not a PresentationToken
    const asPresentation: PresentationToken = data;
    expect(asPresentation).toBe(data);
    // @ts-expect-error a missing token is not a token
    expect(checkDataToken(undefined, observation).ok).toBe(false);
    // @ts-expect-error the target observation is a required argument: the active document is never resolved implicitly
    expect(() => checkDataToken(data)).not.toThrow();
  });

  it('publishIfCurrent runs the callback only for a current presentation token', () => {
    let runs = 0;
    const publish = () => (runs += 1);
    expect(publishIfCurrent(presentation, observation, publish)).toEqual({ ok: true, value: 1 });
    expect(publishIfCurrent(presentation, { ...observation, activationEpoch: 1 }, publish)).toEqual({
      ok: false,
      reason: 'activation-changed',
    });
    expect(publishIfCurrent(presentation, { ...observation, active: false }, publish)).toEqual({
      ok: false,
      reason: 'not-active',
    });
    expect(publishIfCurrent(presentation, null, publish)).toEqual({ ok: false, reason: 'missing-target' });
    expect(runs).toBe(1);
  });
});

describe('exhaustive small domain against an independent oracle', () => {
  /** The rule written a different way: a list of field conditions, no early returns. */
  const oracleData = (t: DataToken, o: SessionObservation | undefined): boolean =>
    o !== undefined &&
    !o.closed &&
    o.sessionId === t.sessionId &&
    o.revision === t.revision &&
    o.branchRevision === t.branchRevision;
  const oraclePresentation = (t: PresentationToken, o: SessionObservation | undefined): boolean =>
    oracleData(t as unknown as DataToken, o) && o!.active && o!.activationEpoch === t.activationEpoch;

  it('agrees on every combination of ids, revisions, branches, epochs, active and closed (6,960 pairs)', () => {
    const ids = ['A', 'B'];
    const n3 = [0, 1, 2];
    const n2 = [0, 1];
    const observations: Array<SessionObservation | undefined> = [undefined];
    for (const sessionId of ids)
      for (const revision of n3)
        for (const branchRevision of n2)
          for (const activationEpoch of n3)
            for (const closed of [false, true])
              for (const active of [false, true])
                observations.push({ sessionId, revision, branchRevision, closed, active, activationEpoch });
    let checked = 0;
    for (const sessionId of ids)
      for (const revision of n3)
        for (const branchRevision of n2) {
          const data = captureDataToken({ sessionId, revision, branchRevision });
          for (const o of observations) {
            expect(checkDataToken(data, o).ok, JSON.stringify([data, o])).toBe(oracleData(data, o));
            checked += 1;
          }
          for (const activationEpoch of n3) {
            const presentation = capturePresentationToken({ sessionId, revision, branchRevision, activationEpoch });
            for (const o of observations) {
              expect(checkPresentationToken(presentation, o).ok, JSON.stringify([presentation, o])).toBe(
                oraclePresentation(presentation, o)
              );
              checked += 1;
            }
          }
        }
    // 2 ids x 3 revisions x 2 branches = 12 data tokens and 36 presentation tokens, against 144 observations and
    // `undefined`: the count moves if the domain shrinks, and so does the title.
    expect(observations).toHaveLength(145);
    expect(checked).toBe((12 + 36) * 145);
    expect(checked).toBe(6960);
  });
});

describe('purity', () => {
  const source = readFileSync('src/engine/workspace/session-identity.ts', 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');

  it('has no import, no module-level mutable state, no global lookup, no id or time generator', () => {
    expect(source).not.toMatch(/^\s*import\s/m);
    expect(source).not.toMatch(/^\s*(let|var)\s/m);
    expect(source).not.toMatch(
      /\b(window|document|localStorage|globalThis|React|crypto|performance|Date|Math\.random|randomUUID)\b/
    );
  });
});
