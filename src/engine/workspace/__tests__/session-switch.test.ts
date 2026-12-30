import { describe, expect, it, vi } from 'vitest';
import {
  activateSession,
  closeSession,
  createSessionRegistry,
  getSession,
  openSession,
  parkActiveSession,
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
function harness(photos = 2, fromEmpty = false) {
  let registry: SessionRegistry<Doc> = createSessionRegistry<Doc>();
  const ids: string[] = [];
  for (let index = 0; index < photos; index++) {
    const opened = openSession(registry, { label: 'photo.jpg', data: { name: `photo-${index}` } });
    registry = opened.registry;
    ids.push(opened.id);
  }
  const published: { id: string; prepared: string }[] = [];
  const discarded: string[] = [];
  const signals: AbortSignal[] = [];
  const pending = new Map<string, ReturnType<typeof deferred<string>>>();
  const publish = vi.fn((prepared: string, target: { id: string }) => {
    published.push({ id: target.id, prepared });
  });
  const publishFromEmpty = vi.fn((prepared: string, target: { id: string }) => {
    published.push({ id: target.id, prepared });
  });
  const switcher = createSessionSwitcher<Doc, string>({
    ...(fromEmpty ? { publishFromEmpty } : {}),
    getRegistry: () => registry,
    setRegistry: (next) => {
      registry = next;
    },
    prepare: (target, signal) => {
      const gate = deferred<string>();
      pending.set(`${target.id}#${pending.size}`, gate);
      signals.push(signal);
      return gate.promise;
    },
    publish,
    discard: (prepared) => {
      discarded.push(prepared);
    },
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
    publishFromEmpty,
    discarded,
    signals,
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
  it.each([false, true])(
    'passes the exact caller owner through preparation and commit, including failure %s',
    async (fail) => {
      let registry = createSessionRegistry<Doc>();
      const a = openSession(registry, { label: 'a', data: { name: 'a' } });
      registry = a.registry;
      const b = openSession(registry, { label: 'b', data: { name: 'b' } });
      registry = b.registry;
      const before = registry;
      const order: string[] = [];
      const lease = Object.freeze({ release: vi.fn(() => order.push('release')) });
      const discard = vi.fn();
      const switcher = createSessionSwitcher<Doc, { canvas: string; owner: typeof lease }, typeof lease>({
        getRegistry: () => registry,
        setRegistry: (next) => {
          registry = next;
        },
        prepare: async (_target, _signal, publication) => {
          expect(publication).toBe(lease);
          order.push('prepare');
          return { canvas: 'canvas', owner: publication! };
        },
        preparePublication: (prepared) => {
          expect(prepared.owner).toBe(lease);
          expect(registry).toBe(before);
          expect(lease.release).not.toHaveBeenCalled();
          order.push('final-read');
          return prepared;
        },
        publish: (prepared) => {
          expect(prepared.owner).toBe(lease);
          expect(registry.activeId).toBe(b.id);
          expect(lease.release).not.toHaveBeenCalled();
          order.push('publish');
          if (fail) throw new Error('injected publication failure');
        },
        discard,
      });
      order.push('acquire');
      const result = await switcher.switchTo(b.id, lease).finally(lease.release);
      expect(result.ok).toBe(!fail);
      expect(registry.activeId).toBe(fail ? a.id : b.id);
      expect(order).toEqual(['acquire', 'prepare', 'final-read', 'publish', 'release']);
      expect(lease.release).toHaveBeenCalledOnce();
      expect(discard).toHaveBeenCalledTimes(fail ? 1 : 0);
    }
  );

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

    await expect(backToA).resolves.toEqual({ ok: false, reason: 'stale-active' });
    expect(h.published).toHaveLength(1);
    expect(h.discarded).toEqual(['A-canvas-stale']);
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
    expect(h.signals[0]!.aborted).toBe(true);
    expect(h.discarded).toEqual(['B-canvas']);
  });

  it('cancels a pending switch and discards a late preparation without publishing', async () => {
    const h = harness();
    const [a, b] = h.ids;
    const pending = h.switcher.switchTo(b);
    h.switcher.cancelPending();
    expect(h.signals[0]!.aborted).toBe(true);
    h.gateFor(b).resolve('late');
    await expect(pending).resolves.toEqual({ ok: false, reason: 'superseded' });
    expect(h.registry().activeId).toBe(a);
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.discarded).toEqual(['late']);
  });

  it('permits a later switch after cancellation and handles a rejected preparation', async () => {
    const h = harness();
    const [, b] = h.ids;
    const first = h.switcher.switchTo(b);
    h.switcher.cancelPending();
    h.switcher.cancelPending();
    h.gateFor(b).reject(new Error('aborted'));
    await expect(first).resolves.toEqual({ ok: false, reason: 'superseded' });
    const second = h.switcher.switchTo(b);
    h.gateFor(b, 1).resolve('fresh');
    await expect(second).resolves.toEqual({ ok: true });
    expect(h.published).toEqual([{ id: b, prepared: 'fresh' }]);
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
    // The older preparation was told to stop as soon as the newer request arrived, and its late result was released.
    expect(h.signals.map((signal) => signal.aborted)).toEqual([true, false]);
    expect(h.discarded).toEqual(['B-canvas-late']);
  });

  it('a superseded preparation that rejects reports superseded, not prepare-failed', async () => {
    const h = harness(3);
    const [, b, c] = h.ids;

    const first = h.switcher.switchTo(b);
    const second = h.switcher.switchTo(c);
    h.gateFor(b).reject(new Error('aborted'));
    h.gateFor(c).resolve('C-canvas');

    await expect(first).resolves.toEqual({ ok: false, reason: 'superseded' });
    await expect(second).resolves.toEqual({ ok: true });
  });

  it('an edit of the OUTGOING photo while B prepares does not cancel the switch', async () => {
    const h = harness();
    const [a, b] = h.ids;

    const result = h.switcher.switchTo(b);
    // The user keeps working on A while B decodes: A's revision and branch move, its activation does not.
    h.set(
      (updateSessionData(h.registry(), a, { data: { name: 'a-edited' } }) as { registry: SessionRegistry<Doc> })
        .registry
    );
    h.set(
      (
        updateSessionData(h.registry(), a, { data: { name: 'a-undone' }, branchChanged: true }) as {
          registry: SessionRegistry<Doc>;
        }
      ).registry
    );
    h.gateFor(b).resolve('B-canvas');

    await expect(result).resolves.toEqual({ ok: true });
    expect(h.registry().activeId).toBe(b);
    expect(h.published).toEqual([{ id: b, prepared: 'B-canvas' }]);
    // The outgoing record handed to publish is A as it is now, with its latest data.
    expect(h.publish).toHaveBeenCalledWith(
      'B-canvas',
      expect.objectContaining({ id: b }),
      expect.objectContaining({ id: a, data: { name: 'a-undone' } })
    );
    expect(h.discarded).toEqual([]);
  });

  it('with nothing active but the target open, the switch is refused as no-active-session', async () => {
    const h = harness();
    const [a, b] = h.ids;
    // The pure registry allows closing the active session; nothing is active until something is activated.
    h.set((closeSession(h.registry(), a) as { registry: SessionRegistry<Doc> }).registry);
    expect(h.registry().activeId).toBeNull();

    await expect(h.switcher.switchTo(b)).resolves.toEqual({ ok: false, reason: 'no-active-session' });
    expect(h.signals).toHaveLength(0);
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
    expect(h.discarded).toEqual(['B-canvas']);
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
    expect(h.discarded).toEqual(['B-canvas']);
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
    expect(h.discarded).toEqual([]);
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
    expect(h.discarded).toEqual(['B-canvas']);
  });

  it('a throwing publish also undoes a write it made back into the registry: the step is all or nothing', async () => {
    const h = harness();
    const [a, b] = h.ids;
    const before = h.registry();
    h.publish.mockImplementationOnce(() => {
      h.set(
        (updateSessionData(h.registry(), a, { data: { name: 'saved' } }) as { registry: SessionRegistry<Doc> }).registry
      );
      throw new Error('render rejected');
    });

    const result = h.switcher.switchTo(b);
    h.gateFor(b).resolve('B-canvas');

    await expect(result).resolves.toMatchObject({ ok: false, reason: 'publish-failed' });
    expect(h.registry()).toBe(before);
  });

  it('a setRegistry whose listener throws after writing is rolled back, and publish never runs', async () => {
    let registry: SessionRegistry<Doc> = createSessionRegistry<Doc>();
    const opened = [0, 1].map(() => {
      const next = openSession(registry, { label: 'photo.jpg', data: { name: 'x' } });
      registry = next.registry;
      return next.id;
    });
    const [a, b] = opened;
    const before = registry;
    const publish = vi.fn();
    const discard = vi.fn();
    const switcher = createSessionSwitcher<Doc, string>({
      getRegistry: () => registry,
      setRegistry: (next) => {
        registry = next;
        // A subscriber reacting to the activation throws after the write landed.
        if (next.activeId === b) throw new Error('listener failed');
      },
      prepare: async () => 'B-canvas',
      publish,
      discard,
    });

    await expect(switcher.switchTo(b)).resolves.toMatchObject({ ok: false, reason: 'publish-failed' });
    expect(registry).toBe(before);
    expect(registry.activeId).toBe(a);
    expect(publish).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledWith('B-canvas', expect.objectContaining({ id: b }));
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

describe('session switch from a workspace with nothing active (PEWORK-581)', () => {
  /** Photos 0..n open, the active one parked with nothing in its place. */
  function shell(photos = 2) {
    const h = harness(photos, true);
    const parked = parkActiveSession(h.registry(), h.ids[0], { name: 'photo-0' });
    if (!parked.ok) throw new Error('setup');
    h.set(parked.registry);
    return h;
  }

  it('activates the target and publishes it together, with no outgoing photo', async () => {
    const h = shell();
    const [, b] = h.ids;
    const before = h.registry();

    const result = h.switcher.switchTo(b);
    await flush();
    expect(h.registry()).toBe(before);
    h.gateFor(b).resolve('B-canvas');

    await expect(result).resolves.toEqual({ ok: true });
    expect(h.registry().activeId).toBe(b);
    expect(h.registry().activationEpoch).toBe(before.activationEpoch + 1);
    expect(h.publishFromEmpty).toHaveBeenCalledExactlyOnceWith('B-canvas', getSession(before, b));
    expect(h.publish).not.toHaveBeenCalled();
    expect(h.discarded).toEqual([]);
  });

  it('is not used while a photo is active: the ordinary publish gets the outgoing photo', async () => {
    const h = harness(2, true);
    const [, b] = h.ids;

    const result = h.switcher.switchTo(b);
    h.gateFor(b).resolve('B-canvas');

    await expect(result).resolves.toEqual({ ok: true });
    expect(h.publish).toHaveBeenCalledTimes(1);
    expect(h.publishFromEmpty).not.toHaveBeenCalled();
  });

  it('a throwing publish leaves nothing active, the registry as it was, and releases the preparation', async () => {
    const h = shell();
    const [, b] = h.ids;
    const before = h.registry();
    const error = new Error('store refused');
    h.publishFromEmpty.mockImplementationOnce(() => {
      throw error;
    });

    const result = h.switcher.switchTo(b);
    h.gateFor(b).resolve('B-canvas');

    await expect(result).resolves.toEqual({ ok: false, reason: 'publish-failed', error });
    expect(h.registry()).toBe(before);
    expect(h.discarded).toEqual(['B-canvas']);
  });

  it.each([
    ['another photo became active', (r: SessionRegistry<Doc>, c: string) => ({ ...r, activeId: c })],
    [
      'nothing is active again, but at a later epoch',
      (r: SessionRegistry<Doc>) => ({ ...r, activationEpoch: r.activationEpoch + 2 }),
    ],
  ])('while the target prepared, %s: the late result is stale-active', async (_name, move) => {
    const h = shell(3);
    const [, b, c] = h.ids;

    const result = h.switcher.switchTo(b);
    const moved = move(h.registry(), c);
    h.set(moved);
    h.gateFor(b).resolve('B-canvas');

    await expect(result).resolves.toEqual({ ok: false, reason: 'stale-active' });
    expect(h.registry()).toBe(moved);
    expect(h.publishFromEmpty).not.toHaveBeenCalled();
    expect(h.discarded).toEqual(['B-canvas']);
  });

  it('closing another parked photo while the target prepares does not cancel the switch', async () => {
    const h = shell(3);
    const [, b, c] = h.ids;

    const result = h.switcher.switchTo(b);
    h.set((closeSession(h.registry(), c) as { registry: SessionRegistry<Doc> }).registry);
    h.gateFor(b).resolve('B-canvas');

    await expect(result).resolves.toEqual({ ok: true });
    expect(h.registry().sessions.map((session) => session.id)).toEqual([h.ids[0], b]);
  });

  it('a target closed while it prepared is stale-target', async () => {
    const h = shell(3);
    const [, b] = h.ids;

    const result = h.switcher.switchTo(b);
    h.set((closeSession(h.registry(), b) as { registry: SessionRegistry<Doc> }).registry);
    h.gateFor(b).resolve('B-canvas');

    await expect(result).resolves.toEqual({ ok: false, reason: 'stale-target' });
    expect(h.registry().activeId).toBeNull();
  });
});
