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

    expect(store.close(a)).toBe(true);
    expect(store.getSnapshot().sessions.map((s) => s.id)).toEqual([b]);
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

  it('switchTo with nothing active is refused and never prepares or publishes', async () => {
    const h = make();
    const only = h.store.open({ label: 'a', data: { name: 'a' } });
    h.store.close(only);
    const other = h.store.open({ label: 'b', data: { name: 'b' } });
    h.store.close(other);

    await expect(h.store.switchTo(other)).resolves.toMatchObject({ ok: false });
    expect(h.publish).not.toHaveBeenCalled();
  });
});
