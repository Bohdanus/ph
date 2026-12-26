import { describe, expect, it } from 'vitest';
import { checkDataToken, checkPresentationToken } from '../session-identity.ts';
import {
  activateSession,
  closeSession,
  createSessionRegistry,
  dataTokenFor,
  getSession,
  observeSession,
  openSession,
  parkActiveSession,
  presentationTokenFor,
  updateSessionData,
  type SessionRegistry,
} from '../session-registry.ts';

type Doc = { rows: { id: string; layerIds: string[] }[]; pixels: string };

const doc = (pixels: string): Doc => ({ rows: [{ id: 'row-1', layerIds: ['layer-1'] }], pixels });

/** Two photos that collide on every name a basename-keyed or layer-keyed store would use. */
const twoPhotos = () => {
  const a = openSession(createSessionRegistry<Doc>(), { label: 'photo.jpg', data: doc('A') });
  const b = openSession(a.registry, { label: 'photo.jpg', data: doc('B') });
  return { registry: b.registry, a: a.id, b: b.id };
};

const mustOk = <T>(result: { ok: boolean; registry: SessionRegistry<T> }): SessionRegistry<T> => {
  expect(result.ok).toBe(true);
  return result.registry;
};

describe('session registry: identity and partition', () => {
  it('mints distinct ids for sessions that share a label, row ids and layer ids', () => {
    const { registry, a, b } = twoPhotos();

    expect(a).not.toBe(b);
    expect(registry.sessions.map((session) => session.label)).toEqual(['photo.jpg', 'photo.jpg']);
    expect(getSession(registry, a)?.data.pixels).toBe('A');
    expect(getSession(registry, b)?.data.pixels).toBe('B');
  });

  it('never mints the same id in two registries, so a token kept from an older registry is a stranger to a new one', () => {
    const first = openSession(createSessionRegistry<Doc>(), { label: 'photo.jpg', data: doc('A') });
    const second = openSession(createSessionRegistry<Doc>(), { label: 'photo.jpg', data: doc('A') });
    const token = dataTokenFor(first.registry, first.id)!;

    expect(second.id).not.toBe(first.id);
    expect(observeSession(second.registry, first.id)).toBeNull();
    expect(checkDataToken(token, observeSession(second.registry, first.id))).toEqual({
      ok: false,
      reason: 'missing-target',
    });
  });

  it('updates one session without touching the other, which stays the same object', () => {
    const { registry, a, b } = twoPhotos();
    const before = getSession(registry, b);

    const next = mustOk(updateSessionData(registry, a, { data: doc('A2') }));

    expect(getSession(next, a)?.data.pixels).toBe('A2');
    expect(getSession(next, a)?.revision).toBe(1);
    expect(getSession(next, b)).toBe(before);
  });

  it('refreshes display text only when an update supplies a new label', () => {
    const { registry, a } = twoPhotos();
    const next = mustOk(updateSessionData(registry, a, { data: doc('A2'), label: 'renamed.png' }));

    expect(getSession(next, a)).toMatchObject({ label: 'renamed.png', revision: 1 });
    const unchanged = mustOk(updateSessionData(next, a, { data: doc('A3') }));
    expect(getSession(unchanged, a)).toMatchObject({ label: 'renamed.png', revision: 2 });
  });

  it('keeps one authoritative record per id: updating replaces the payload, it does not add a second', () => {
    const { registry, a } = twoPhotos();
    const next = mustOk(updateSessionData(registry, a, { data: doc('A2') }));

    expect(next.sessions.filter((session) => session.id === a)).toHaveLength(1);
    expect(next.sessions).toHaveLength(2);
  });

  it('advances the branch revision only when the branch changed', () => {
    const { registry, a } = twoPhotos();

    const edited = mustOk(updateSessionData(registry, a, { data: doc('x') }));
    expect(getSession(edited, a)).toMatchObject({ revision: 1, branchRevision: 0 });

    const branched = mustOk(updateSessionData(edited, a, { data: doc('y'), branchChanged: true }));
    expect(getSession(branched, a)).toMatchObject({ revision: 2, branchRevision: 1 });
  });

  it('never mutates the registry it was given', () => {
    const { registry, a } = twoPhotos();
    const snapshot = JSON.stringify(registry);

    updateSessionData(registry, a, { data: doc('z') });
    closeSession(registry, a);
    activateSession(registry, a);
    openSession(registry, { label: 'c', data: doc('C') });

    expect(JSON.stringify(registry)).toBe(snapshot);
    expect(Object.isFrozen(registry)).toBe(true);
    expect(Object.isFrozen(registry.sessions)).toBe(true);
  });
});

describe('session registry: targets are explicit', () => {
  it.each([undefined, null, '', 7, {}, 'session-99'])(
    'refuses target %s instead of using the active session',
    (target) => {
      const { registry } = twoPhotos();

      const update = updateSessionData(registry, target, { data: doc('nope') });
      const close = closeSession(registry, target);
      const activate = activateSession(registry, target);

      for (const result of [update, close, activate]) {
        expect(result.ok).toBe(false);
        expect(result.registry).toBe(registry);
      }
      expect(update.ok === false && update.reason).toBe(
        target === 'session-99' ? 'missing-target' : 'malformed-target'
      );
      expect(getSession(registry, target)).toBeNull();
    }
  );

  it('reports a closed id as closed, not as missing', () => {
    const { registry, a } = twoPhotos();
    const closed = mustOk(closeSession(registry, a));

    const again = closeSession(closed, a);
    const update = updateSessionData(closed, a, { data: doc('late') });

    expect(again.ok === false && again.reason).toBe('closed');
    expect(update.ok === false && update.reason).toBe('closed');
  });
});

describe('session registry: activation', () => {
  it('activates the first session of an empty workspace and leaves it alone when more are opened', () => {
    const { registry, a } = twoPhotos();

    expect(registry.activeId).toBe(a);
    expect(registry.activationEpoch).toBe(1);
  });

  it('switches explicitly, advancing the epoch only on a real change', () => {
    const { registry, a, b } = twoPhotos();

    const same = mustOk(activateSession(registry, a));
    expect(same).toBe(registry);

    const switched = mustOk(activateSession(registry, b));
    expect(switched.activeId).toBe(b);
    expect(switched.activationEpoch).toBe(2);
  });

  it('leaves nothing active after closing the active session, and does not pick a survivor', () => {
    const { registry, a, b } = twoPhotos();

    const closed = mustOk(closeSession(registry, a));

    expect(closed.activeId).toBeNull();
    expect(closed.activationEpoch).toBe(2);
    expect(closed.sessions.map((session) => session.id)).toEqual([b]);
    expect(getSession(closed, b)?.data.pixels).toBe('B');
  });

  it('closing an inactive session changes neither the active id nor the epoch', () => {
    const { registry, a, b } = twoPhotos();

    const closed = mustOk(closeSession(registry, b));

    expect(closed.activeId).toBe(a);
    expect(closed.activationEpoch).toBe(registry.activationEpoch);
    expect(getSession(closed, a)).toBe(getSession(registry, a));
  });

  it('never reissues a closed id, even when the workspace becomes empty', () => {
    const { registry, a, b } = twoPhotos();
    const empty = mustOk(closeSession(mustOk(closeSession(registry, a)), b));

    const reopened = openSession(empty, { label: 'photo.jpg', data: doc('C') });

    expect([a, b]).not.toContain(reopened.id);
    expect(reopened.registry.activeId).toBe(reopened.id);
  });
});

describe('session registry with the identity tokens', () => {
  it('a data token survives A to B to A but is refused after A is edited', () => {
    const { registry, a, b } = twoPhotos();
    const token = dataTokenFor(registry, a)!;

    const roundTrip = mustOk(activateSession(mustOk(activateSession(registry, b)), a));
    expect(checkDataToken(token, observeSession(roundTrip, a))).toEqual({ ok: true });

    const edited = mustOk(updateSessionData(roundTrip, a, { data: doc('A2') }));
    expect(checkDataToken(token, observeSession(edited, a))).toEqual({ ok: false, reason: 'revision-changed' });
  });

  it('a presentation token is refused after A to B to A even though A never changed', () => {
    const { registry, a, b } = twoPhotos();
    const token = presentationTokenFor(registry, a)!;
    expect(checkPresentationToken(token, observeSession(registry, a))).toEqual({ ok: true });

    const roundTrip = mustOk(activateSession(mustOk(activateSession(registry, b)), a));

    expect(checkPresentationToken(token, observeSession(roundTrip, a))).toEqual({
      ok: false,
      reason: 'activation-changed',
    });
  });

  it('a token for A is refused as closed after A closes, and is not mistaken for B', () => {
    const { registry, a, b } = twoPhotos();
    const token = dataTokenFor(registry, a)!;
    const closed = mustOk(closeSession(registry, a));

    expect(checkDataToken(token, observeSession(closed, a))).toEqual({ ok: false, reason: 'closed' });
    expect(checkDataToken(token, observeSession(closed, b))).toEqual({ ok: false, reason: 'other-session' });
  });

  it('a token for a session that never existed is refused as missing', () => {
    const { registry, a } = twoPhotos();
    const token = dataTokenFor(registry, a)!;

    expect(observeSession(registry, 'session-99')).toBeNull();
    expect(checkDataToken(token, observeSession(registry, 'session-99'))).toEqual({
      ok: false,
      reason: 'missing-target',
    });
  });

  it('gives no token for a closed or unknown target', () => {
    const { registry, a } = twoPhotos();
    const closed = mustOk(closeSession(registry, a));

    expect(dataTokenFor(closed, a)).toBeNull();
    expect(presentationTokenFor(closed, a)).toBeNull();
    expect(dataTokenFor(registry, undefined)).toBeNull();
  });

  it('a presentation token for the inactive photo is refused as not active', () => {
    const { registry, b } = twoPhotos();
    const token = presentationTokenFor(registry, b)!;

    expect(checkPresentationToken(token, observeSession(registry, b))).toEqual({ ok: false, reason: 'not-active' });
  });
});

describe('session registry: parking the active session with nothing taking its place (PEWORK-581)', () => {
  it('saves the slice, leaves nothing active and advances the epoch once; the survivor is the same object', () => {
    const { registry, a, b } = twoPhotos();
    const survivor = getSession(registry, b);

    const parked = mustOk(parkActiveSession(registry, a, doc('A-parked')));

    expect(parked.activeId).toBeNull();
    expect(parked.activationEpoch).toBe(registry.activationEpoch + 1);
    expect(parked.sessions.map((session) => session.id)).toEqual([a, b]);
    expect(getSession(parked, a)?.data.pixels).toBe('A-parked');
    expect(getSession(parked, a)?.revision).toBe(getSession(registry, a)!.revision + 1);
    expect(getSession(parked, b)).toBe(survivor);
    expect(parked.closedIds).toEqual([]);
  });

  it('refuses a session that is not the active one, naming why, and changes nothing', () => {
    const { registry, a, b } = twoPhotos();
    const closed = mustOk(closeSession(registry, b));

    expect(parkActiveSession(registry, b, doc('X'))).toEqual({ ok: false, reason: 'not-active', registry });
    expect(parkActiveSession(closed, b, doc('X'))).toEqual({ ok: false, reason: 'closed', registry: closed });
    expect(parkActiveSession(registry, 'session-99', doc('X'))).toMatchObject({ reason: 'missing-target' });
    expect(parkActiveSession(registry, undefined, doc('X'))).toMatchObject({ reason: 'malformed-target' });
    const shell = mustOk(parkActiveSession(registry, a, doc('A')));
    expect(parkActiveSession(shell, a, doc('X'))).toEqual({ ok: false, reason: 'not-active', registry: shell });
  });
});
