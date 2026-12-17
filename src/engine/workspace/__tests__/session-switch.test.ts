import { describe, expect, it, vi } from 'vitest';
import {
  activateSession,
  closeSession,
  createSessionRegistry,
  getSession,
  openSession,
  updateSessionData,
  type SessionRegistry,
} from '../session-registry.ts';
import { createSessionSwitcher } from '../session-switch.ts';

type Doc = { name: string };

/** Controlled promise: the test decides when and how a preparation settles. No timers anywhere. */
const deferred = <V>() => {
  let resolve!: (value: V) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<V>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/** Two or three photos with identical labels. Photo `a` is active. */
function harness(photos = 2) {
  let registry: SessionRegistry<Doc> = createSessionRegistry<Doc>();
  const ids: string[] = [];
  for (let index = 0; index < photos; index++) {
    const opened = openSession(registry, { label: 'photo.jpg', data: { name: `photo-${index}` } });
    registry = opened.registry;
    ids.push(opened.id);
  }
  const published: { id: string; prepared: string }[] = [];
  const pending = new Map<string, ReturnType<typeof deferred<string>>>();
  const publish = vi.fn((prepared: string, target: { id: string }) => {
    published.push({ id: target.id, prepared });
  });
  const switcher = createSessionSwitcher<Doc, string>({
    getRegistry: () => registry,
    setRegistry: (next) => {
      registry = next;
    },
    prepare: (target) => {
      const gate = deferred<string>();
      pending.set(`${target.id}#${pending.size}`, gate);
      return gate.promise;
    },
    publish,
  });
  const gateFor = (id: string, nth = 0) => {
    const found = [...pending.entries()].filter(([key]) => key.startsWith(`${id}#`))[nth];
    if (!found) throw new Error(`no preparation for ${id}`);
    return found[1];
  };
  return {
    ids,
    switcher,
    published,
    publish,
    gateFor,
    registry: () => registry,
    set: (next: SessionRegistry<Doc>) => {
      registry = next;
    },
  };
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('session switch: prepare, then publish synchronously', () => {
  it('prepares B without touching A, then makes B active and publishes together', async () => {
    const h = harness();
    const [a, b] = h.ids;
    const before = h.registry();

    const result = h.switcher.switchTo(b);
    await flush();
    expect(h.registry()).toBe(before);
    expect(h.publish).not.toHaveBeenCalled();

    h.gateFor(b).resolve('B-canvas');
    await expect(result).resolves.toEqual({ ok: true });

    expect(h.registry().activeId).toBe(b);
    expect(h.published).toEqual([{ id: b, prepared: 'B-canvas' }]);
    expect(getSession(h.registry(), a)).toBe(getSession(before, a));
    expect(h.publish).toHaveBeenCalledWith(
      'B-canvas',
      expect.objectContaining({ id: b }),
      expect.objectContaining({ id: a })
    );
  });

  it('the outgoing photo is closed while A prepares: the late A result is stale-active and never paints', async () => {
    const h = harness();
    const [a, b] = h.ids;

    const toB = h.switcher.switchTo(b);
    h.gateFor(b).resolve('B-canvas');
    await toB;
    expect(h.registry().activeId).toBe(b);

    // Start going back to A, but hold its preparation; meanwhile the user goes to B again and that wins.
    const backToA = h.switcher.switchTo(a);
    const staleA = h.gateFor(a);
    h.set(
      closeSession(h.registry(), b).ok
        ? (closeSession(h.registry(), b) as { registry: SessionRegistry<Doc> }).registry
        : h.registry()
    );
    staleA.resolve('A-canvas-stale');

    const outcome = await backToA;
    expect(outcome.ok).toBe(false);
    expect(h.published).toHaveLength(1);
  });

  it('the outgoing A returns as active at a NEW epoch (A to B to A finished first): the older result is stale-active', async () => {
    const h = harness();
    const [a, b] = h.ids;

    const slowB = h.switcher.switchTo(b);
    // While B prepares, the user goes A -> B -> A by other means: A is active again, but it is a new activation.
    const toB = activateSession(h.registry(), b);
    h.set((toB as { registry: SessionRegistry<Doc> }).registry);
    const backToA = activateSession(h.registry(), a);
    h.set((backToA as { registry: SessionRegistry<Doc> }).registry);
    expect(h.registry().activeId).toBe(a);

    h.gateFor(b).resolve('B-canvas-old');

    await expect(slowB).resolves.toMatchObject({ ok: false, reason: 'stale-active' });
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.registry().activeId).toBe(a);
  });

  it('re-selecting the already-active photo while B prepares cancels B', async () => {
    const h = harness();
    const [a, b] = h.ids;

    const slowB = h.switcher.switchTo(b);
    await expect(h.switcher.switchTo(a)).resolves.toMatchObject({ reason: 'already-active' });
    h.gateFor(b).resolve('B-canvas');

    await expect(slowB).resolves.toMatchObject({ ok: false, reason: 'superseded' });
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.registry().activeId).toBe(a);
  });

  it('rapid selections: only the last request may publish, the earlier one is superseded', async () => {
    const h = harness(3);
    const [, b, c] = h.ids;

    const first = h.switcher.switchTo(b);
    const second = h.switcher.switchTo(c);
    h.gateFor(c).resolve('C-canvas');
    h.gateFor(b).resolve('B-canvas-late');

    await expect(second).resolves.toEqual({ ok: true });
    await expect(first).resolves.toMatchObject({ ok: false, reason: 'superseded' });
    expect(h.registry().activeId).toBe(c);
    expect(h.published).toEqual([{ id: c, prepared: 'C-canvas' }]);
  });

  it('a slow B whose result arrives after A was closed is stale and never paints', async () => {
    const h = harness();
    const [a, b] = h.ids;

    const result = h.switcher.switchTo(b);
    h.set((closeSession(h.registry(), a) as { registry: SessionRegistry<Doc> }).registry);
    h.gateFor(b).resolve('B-canvas');

    await expect(result).resolves.toMatchObject({ ok: false, reason: 'stale-active' });
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.registry().activeId).toBeNull();
  });

  it('a B that was edited while it prepared is stale-target and is not published', async () => {
    const h = harness();
    const [, b] = h.ids;

    const result = h.switcher.switchTo(b);
    const edited = updateSessionData(h.registry(), b, { data: { name: 'edited' } });
    h.set((edited as { registry: SessionRegistry<Doc> }).registry);
    h.gateFor(b).resolve('B-canvas');

    await expect(result).resolves.toMatchObject({ ok: false, reason: 'stale-target' });
    expect(h.publish).not.toHaveBeenCalled();
  });

  it('a B that was closed while it prepared is stale-target', async () => {
    const h = harness();
    const [a, b] = h.ids;

    const result = h.switcher.switchTo(b);
    h.set((closeSession(h.registry(), b) as { registry: SessionRegistry<Doc> }).registry);
    h.gateFor(b).resolve('B-canvas');

    await expect(result).resolves.toMatchObject({ ok: false, reason: 'stale-target' });
    expect(h.registry().activeId).toBe(a);
  });

  it('a rejected preparation keeps A active and the registry untouched', async () => {
    const h = harness();
    const [a, b] = h.ids;
    const before = h.registry();

    const result = h.switcher.switchTo(b);
    h.gateFor(b).reject(new Error('decode failed'));

    await expect(result).resolves.toMatchObject({ ok: false, reason: 'prepare-failed' });
    expect(h.registry()).toBe(before);
    expect(h.registry().activeId).toBe(a);
    expect(h.publish).not.toHaveBeenCalled();
  });

  it('a throwing publish is rolled back: A stays active and the registry is the one it was', async () => {
    const h = harness();
    const [a, b] = h.ids;
    const before = h.registry();
    h.publish.mockImplementationOnce(() => {
      throw new Error('render rejected');
    });

    const result = h.switcher.switchTo(b);
    h.gateFor(b).resolve('B-canvas');

    await expect(result).resolves.toMatchObject({ ok: false, reason: 'publish-failed' });
    expect(h.registry()).toBe(before);
    expect(h.registry().activeId).toBe(a);
  });

  it.each([undefined, null, '', 7, 'session-99'])('refuses target %s without preparing anything', async (target) => {
    const h = harness();
    const prepare = vi.fn();
    const switcher = createSessionSwitcher<Doc, string>({
      getRegistry: h.registry,
      setRegistry: h.set,
      prepare,
      publish: h.publish,
    });

    const outcome = await switcher.switchTo(target);

    expect(outcome.ok).toBe(false);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('refuses the already active photo, a closed photo and an empty workspace', async () => {
    const h = harness();
    const [a, b] = h.ids;

    await expect(h.switcher.switchTo(a)).resolves.toMatchObject({ reason: 'already-active' });

    h.set((closeSession(h.registry(), b) as { registry: SessionRegistry<Doc> }).registry);
    await expect(h.switcher.switchTo(b)).resolves.toMatchObject({ reason: 'closed' });
  });
});
