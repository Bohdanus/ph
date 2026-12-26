import { describe, expect, it, vi } from 'vitest';
import { createWorkspaceStore } from '../workspace-store.ts';

type Doc = { name: string };

function make() {
  const published: string[] = [];
  let release: ((value: string) => void) | null = null;
  const publish = vi.fn((prepared: string, target: { id: string }) => {
    published.push(`${target.id}:${prepared}`);
  });
  const store = createWorkspaceStore<Doc, string>({
    prepare: () =>
      new Promise<string>((resolve) => {
        release = resolve;
      }),
    publish,
  });
  return { store, publish, published, release: (value: string) => release!(value) };
}

describe('workspace store: the single owner of the session registry', () => {
  it('forwards cancellation of a pending switch without changing the active session', async () => {
    const h = make();
    const a = h.store.open({ label: 'a', data: { name: 'a' } });
    const b = h.store.open({ label: 'b', data: { name: 'b' } });
    const pending = h.store.switchTo(b);
    h.store.cancelPendingSwitch();
    h.release('late');
    await expect(pending).resolves.toEqual({ ok: false, reason: 'superseded' });
    expect(h.store.getSnapshot().activeId).toBe(a);
    expect(h.publish).not.toHaveBeenCalled();
  });

  it('open registers a session and notifies subscribers once with a new snapshot', () => {
    const { store } = make();
    const listener = vi.fn();
    store.subscribe(listener);
    const before = store.getSnapshot();

    const id = store.open({ label: 'photo.jpg', data: { name: 'a' } });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()).not.toBe(before);
    expect(store.getSnapshot().sessions.map((s) => s.id)).toEqual([id]);
  });

  it('an unsubscribed listener is not called, and a listener may unsubscribe while being notified', () => {
    const { store } = make();
    const first = vi.fn();
    const off = store.subscribe(first);
    off();
    let secondCalls = 0;
    const offSecond = store.subscribe(() => {
      secondCalls++;
      offSecond();
    });
    const third = vi.fn();
    store.subscribe(third);

    store.open({ label: 'a', data: { name: 'a' } });
    store.open({ label: 'b', data: { name: 'b' } });

    expect(first).not.toHaveBeenCalled();
    expect(secondCalls).toBe(1);
    expect(third).toHaveBeenCalledTimes(2);
  });

  it('a refused write (unknown or closed target) changes nothing and notifies nobody', () => {
    const { store } = make();
    const id = store.open({ label: 'a', data: { name: 'a' } });
    expect(store.close(id)).toBe(true);
    const listener = vi.fn();
    store.subscribe(listener);
    const snapshot = store.getSnapshot();

    expect(store.close(id)).toBe(false);
    expect(store.update(id, { data: { name: 'x' } })).toBe(false);
    expect(store.close('session-99')).toBe(false);
    expect(store.close(undefined)).toBe(false);

    expect(store.getSnapshot()).toBe(snapshot);
    expect(listener).not.toHaveBeenCalled();
  });

  it('update advances only that session, and close removes only that session', () => {
    const { store } = make();
    const a = store.open({ label: 'photo.jpg', data: { name: 'a' } });
    const b = store.open({ label: 'photo.jpg', data: { name: 'b' } });
    const bBefore = store.getSnapshot().sessions.find((s) => s.id === b);

    expect(store.update(a, { data: { name: 'a2' } })).toBe(true);
    expect(store.getSnapshot().sessions.find((s) => s.id === b)).toBe(bBefore);
    const aAfter = store.getSnapshot().sessions.find((s) => s.id === a);

    expect(store.close(b)).toBe(true);
    expect(store.getSnapshot().sessions.map((s) => s.id)).toEqual([a]);
    expect(store.getSnapshot().sessions[0]).toBe(aAfter);
  });

  it('refuses to close the ACTIVE session while another is open, so a survivor can always be switched to', async () => {
    const h = make();
    const a = h.store.open({ label: 'a', data: { name: 'a' } });
    const b = h.store.open({ label: 'b', data: { name: 'b' } });
    const listener = vi.fn();
    h.store.subscribe(listener);
    const before = h.store.getSnapshot();

    expect(h.store.close(a)).toBe(false);
    expect(h.store.getSnapshot()).toBe(before);
    expect(listener).not.toHaveBeenCalled();

    // The survivor is still reachable: switch first, then the old active one is a parked session and may close.
    const pending = h.store.switchTo(b);
    h.release('canvas');
    await expect(pending).resolves.toEqual({ ok: true });
    expect(h.store.close(a)).toBe(true);
    expect(h.store.getSnapshot().activeId).toBe(b);

    // The last session, active or not, may close: the workspace is empty.
    expect(h.store.close(b)).toBe(true);
    expect(h.store.getSnapshot()).toMatchObject({ sessions: [], activeId: null });
  });

  it('a publish that writes back into the store notifies ONCE, after both writes, and keeps its write', async () => {
    const seen: (string | null)[] = [];
    let a = '';
    const store = createWorkspaceStore<Doc, string>({
      prepare: async () => 'canvas',
      publish: (_prepared, _target, outgoing) => {
        // Reentrant: the outgoing photo saves its latest state while the switch is being committed.
        store.update(outgoing.id, { data: { name: 'a-saved' } });
      },
    });
    a = store.open({ label: 'a', data: { name: 'a' } });
    const b = store.open({ label: 'b', data: { name: 'b' } });
    store.subscribe(() => {
      const snapshot = store.getSnapshot();
      seen.push(`${snapshot.activeId}:${snapshot.sessions.find((s) => s.id === a)?.data.name}`);
    });

    await expect(store.switchTo(b)).resolves.toEqual({ ok: true });

    expect(seen).toEqual([`${b}:a-saved`]);
    expect(store.getSnapshot().activeId).toBe(b);
  });

  it('a throwing publish restores the registry, and listeners hear once, of the restored registry', async () => {
    const store = createWorkspaceStore<Doc, string>({
      prepare: async () => 'canvas',
      publish: (_prepared, _target, outgoing) => {
        store.update(outgoing.id, { data: { name: 'a-saved' } });
        throw new Error('render rejected');
      },
    });
    store.open({ label: 'a', data: { name: 'a' } });
    const b = store.open({ label: 'b', data: { name: 'b' } });
    const seen: unknown[] = [];
    store.subscribe(() => seen.push(store.getSnapshot()));
    const before = store.getSnapshot();

    await expect(store.switchTo(b)).resolves.toMatchObject({ ok: false, reason: 'publish-failed' });

    expect(store.getSnapshot()).toBe(before);
    // A reader that peeked at the intermediate snapshot during publish is told to read again, and reads `before`.
    expect(seen).toEqual([before]);
    expect(seen[0]).toBe(before);
  });

  it.each([
    ['a promise', () => Promise.resolve()],
    ['a hand-written thenable', () => ({ then: () => {} })],
  ])('a step that returns %s is rolled back with a TypeError', (_name, tail) => {
    const { store } = make();
    const a = store.open({ label: 'a', data: { name: 'a' } });
    const before = store.getSnapshot();
    const seen: unknown[] = [];
    store.subscribe(() => seen.push(store.getSnapshot()));

    expect(() =>
      store.commit((() => {
        store.update(a, { data: { name: 'written' } });
        return tail();
      }) as () => void)
    ).toThrow(TypeError);
    expect(store.getSnapshot()).toBe(before);
    expect(seen).toEqual([before]);
  });

  it('a step that returns a plain value is not mistaken for a promise', () => {
    const { store } = make();
    const a = store.open({ label: 'a', data: { name: 'a' } });

    store.commit((() => {
      store.update(a, { data: { name: 'written' } });
      return { then: 'not callable' };
    }) as () => void);
    expect(store.getSnapshot().sessions[0]!.data.name).toBe('written');
  });

  it('a step that throws before writing anything notifies nobody', () => {
    const { store } = make();
    store.open({ label: 'a', data: { name: 'a' } });
    const listener = vi.fn();
    store.subscribe(listener);

    expect(() =>
      store.commit(() => {
        throw new Error('nothing written');
      })
    ).toThrow('nothing written');
    expect(listener).not.toHaveBeenCalled();
  });

  it('nested steps: an inner throw caught by the outer step undoes only the inner writes, and listeners hear once', () => {
    const { store } = make();
    const a = store.open({ label: 'a', data: { name: 'a' } });
    const listener = vi.fn();
    store.subscribe(listener);

    store.commit(() => {
      store.update(a, { data: { name: 'outer-1' } });
      try {
        store.commit(() => {
          store.update(a, { data: { name: 'inner' } });
          throw new Error('inner failed');
        });
      } catch {
        // The outer step carries on.
      }
      expect(store.getSnapshot().sessions[0]!.data.name).toBe('outer-1');
      expect(listener).not.toHaveBeenCalled();
      store.update(a, { data: { name: 'outer-2' } });
    });

    expect(store.getSnapshot().sessions[0]!.data.name).toBe('outer-2');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('an onListenerError that throws never turns a successful switch into a failure, and is reported asynchronously', async () => {
    const discard = vi.fn();
    const handlerError = new Error('handler failed');
    const store = createWorkspaceStore<Doc, string>({
      prepare: async () => 'canvas',
      publish: () => {},
      discard,
      onListenerError: (error) => {
        throw error === handlerError ? error : handlerError;
      },
    });
    store.subscribe(() => {
      throw new Error('listener failed');
    });
    const queued: (() => void)[] = [];
    const spy = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((task) => {
      queued.push(task);
    });
    let outcome: unknown;
    let b: string | undefined;
    try {
      // Plain writers do not throw either.
      expect(() => store.open({ label: 'a', data: { name: 'a' } })).not.toThrow();
      b = store.open({ label: 'b', data: { name: 'b' } });
      outcome = await store.switchTo(b);
    } finally {
      spy.mockRestore();
    }

    expect(outcome).toEqual({ ok: true });
    expect(store.getSnapshot().activeId).toBe(b);
    expect(discard).not.toHaveBeenCalled();
    expect(queued).toHaveLength(3);
    for (const task of queued) expect(task).toThrow(handlerError);
  });

  it('a throwing listener does not stop later listeners nor fail the write; its error is reported', async () => {
    const errors: unknown[] = [];
    const store = createWorkspaceStore<Doc, string>({
      prepare: async () => 'canvas',
      publish: () => {},
      onListenerError: (error) => errors.push(error),
    });
    const boom = new Error('listener failed');
    store.subscribe(() => {
      throw boom;
    });
    const later = vi.fn();
    store.subscribe(later);

    const a = store.open({ label: 'a', data: { name: 'a' } });
    const b = store.open({ label: 'b', data: { name: 'b' } });
    await expect(store.switchTo(b)).resolves.toEqual({ ok: true });

    expect(store.getSnapshot().sessions.map((s) => s.id)).toEqual([a, b]);
    expect(store.getSnapshot().activeId).toBe(b);
    expect(later).toHaveBeenCalledTimes(3);
    expect(errors).toEqual([boom, boom, boom]);
  });

  it('by default a listener error is rethrown asynchronously, after every listener ran', async () => {
    const store = createWorkspaceStore<Doc, string>({ prepare: async () => 'canvas', publish: () => {} });
    const boom = new Error('listener failed');
    store.subscribe(() => {
      throw boom;
    });
    const later = vi.fn();
    store.subscribe(later);
    const queued: (() => void)[] = [];
    const spy = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((task) => {
      queued.push(task);
    });
    try {
      expect(() => store.open({ label: 'a', data: { name: 'a' } })).not.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(later).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().sessions).toHaveLength(1);
    expect(queued).toHaveLength(1);
    expect(() => queued[0]!()).toThrow(boom);
  });

  it('passes discard through: a superseded preparation is released', async () => {
    const discard = vi.fn();
    const gates: ((value: string) => void)[] = [];
    const store = createWorkspaceStore<Doc, string>({
      prepare: () =>
        new Promise<string>((resolve) => {
          gates.push(resolve);
        }),
      publish: () => {},
      discard,
    });
    store.open({ label: 'a', data: { name: 'a' } });
    const b = store.open({ label: 'b', data: { name: 'b' } });
    const c = store.open({ label: 'c', data: { name: 'c' } });

    const first = store.switchTo(b);
    const second = store.switchTo(c);
    gates[0]!('B');
    gates[1]!('C');

    await expect(first).resolves.toEqual({ ok: false, reason: 'superseded' });
    await expect(second).resolves.toEqual({ ok: true });
    expect(discard).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledWith('B', expect.objectContaining({ id: b }));
  });

  it('switchTo goes through the switcher: the snapshot changes only at publication, with one notification', async () => {
    const h = make();
    const a = h.store.open({ label: 'photo.jpg', data: { name: 'a' } });
    const b = h.store.open({ label: 'photo.jpg', data: { name: 'b' } });
    // The first session opened is the active one.
    expect(h.store.getSnapshot().activeId).toBe(a);
    const listener = vi.fn();
    h.store.subscribe(listener);
    const target = b;
    const before = h.store.getSnapshot();

    const pending = h.store.switchTo(target);
    expect(h.store.getSnapshot()).toBe(before);
    expect(listener).not.toHaveBeenCalled();
    h.release('canvas');

    await expect(pending).resolves.toEqual({ ok: true });
    expect(h.store.getSnapshot().activeId).toBe(target);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(h.published).toEqual([`${target}:canvas`]);
  });

  it('switchTo a closed session of an emptied workspace is refused as closed and never publishes', async () => {
    const h = make();
    const only = h.store.open({ label: 'a', data: { name: 'a' } });
    h.store.close(only);
    const other = h.store.open({ label: 'b', data: { name: 'b' } });
    h.store.close(other);

    await expect(h.store.switchTo(other)).resolves.toEqual({ ok: false, reason: 'closed' });
    expect(h.publish).not.toHaveBeenCalled();
  });

  it('switchTo in an empty workspace is refused as missing-target (no session, hence nothing to be active)', async () => {
    const h = make();

    await expect(h.store.switchTo('session-1')).resolves.toEqual({ ok: false, reason: 'missing-target' });
    expect(h.publish).not.toHaveBeenCalled();
  });
});

describe('workspace store: parking the active session with nothing taking its place (PEWORK-581)', () => {
  function shellStore() {
    const publishFromEmpty = vi.fn();
    const store = createWorkspaceStore<Doc, string>({
      prepare: async (target) => `${target.data.name}-canvas`,
      publish: vi.fn(),
      publishFromEmpty,
    });
    const a = store.open({ label: 'a', data: { name: 'a' } });
    const b = store.open({ label: 'b', data: { name: 'b' } });
    return { store, publishFromEmpty, a, b };
  }

  it('parks the active session in one notified write, and a survivor can be activated from there', async () => {
    const { store, publishFromEmpty, a, b } = shellStore();
    const seen: (string | null)[] = [];
    store.subscribe(() => seen.push(store.getSnapshot().activeId));

    expect(store.parkActive(a, { name: 'a-left' })).toBe(true);
    expect(seen).toEqual([null]);
    expect(store.getSnapshot().sessions.map((s) => s.data.name)).toEqual(['a-left', 'b']);

    await expect(store.switchTo(b)).resolves.toEqual({ ok: true });
    expect(publishFromEmpty).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().activeId).toBe(b);
  });

  it('a step that throws after parking restores the active session', () => {
    const { store, a } = shellStore();
    const before = store.getSnapshot();

    expect(() =>
      store.commit(() => {
        store.parkActive(a, { name: 'a-left' });
        throw new Error('the store refused');
      })
    ).toThrow('the store refused');

    expect(store.getSnapshot()).toBe(before);
  });

  it('refuses a session that is not active, and the only open session', () => {
    const { store, a, b } = shellStore();
    expect(store.parkActive(b, { name: 'x' })).toBe(false);
    store.close(b);
    const alone = store.getSnapshot();

    expect(store.parkActive(a, { name: 'x' })).toBe(false);

    expect(store.getSnapshot()).toBe(alone);
  });

  it('with nothing active, any parked session can be closed, down to an empty workspace', () => {
    const { store, a, b } = shellStore();
    store.parkActive(a, { name: 'a' });

    expect(store.close(a)).toBe(true);
    expect(store.close(b)).toBe(true);

    expect(store.getSnapshot()).toMatchObject({ sessions: [], activeId: null });
  });
});
