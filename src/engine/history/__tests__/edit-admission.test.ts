/**
 * PH-03 (PEWORK-84): the pending-edit state machine. Every interleaving here is driven by a
 * controllable deferred or an explicit identity change, never by a timer.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  EditAdmission,
  sameEditIdentity,
  type EditAbortReason,
  type EditAdmissionHost,
  type EditIdentity,
  type EditOutcome,
} from '../edit-admission.ts';

const baseIdentity: EditIdentity = {
  documentId: 'doc-1',
  documentRevision: 1,
  branchRevision: 1,
  historyIndex: 4,
  layerId: 'layer-a',
  layerRevision: 7,
  selectionRevision: 2,
  algorithmVersion: 2,
};

const makeHost = (overrides: Partial<EditAdmissionHost> = {}) => {
  const live = { value: baseIdentity };
  const host: EditAdmissionHost = { readIdentity: () => live.value, ...overrides };
  return { host, live, change: (patch: Partial<EditIdentity>) => (live.value = { ...live.value, ...patch }) };
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/** A consumer: the callbacks and counters a real tool would own. */
const makeConsumer = () => {
  const log = { previews: 0, appends: 0, aborts: [] as EditAbortReason[], settled: [] as EditOutcome[] };
  return {
    log,
    callbacks: {
      onAbort: (reason: EditAbortReason) => void log.aborts.push(reason),
      onSettled: (outcome: EditOutcome) => void log.settled.push(outcome),
    },
    publish: () => void log.previews++,
    append: () => void log.appends++,
  };
};

describe('sameEditIdentity', () => {
  it('is equal for equal fields and unequal when any one field differs', () => {
    expect(sameEditIdentity(baseIdentity, { ...baseIdentity })).toBe(true);
    const changes: Partial<EditIdentity>[] = [
      { documentId: 'doc-2' },
      { documentRevision: 2 },
      { branchRevision: 2 },
      { historyIndex: 3 },
      { layerId: 'layer-b' },
      { layerRevision: 8 },
      { selectionRevision: 3 },
      { algorithmVersion: 3 },
      { sourceRevision: 'composite-9' },
    ];
    for (const change of changes) expect(sameEditIdentity(baseIdentity, { ...baseIdentity, ...change })).toBe(false);
  });

  it('treats NaN as equal to itself, so a NaN revision is not stale on its own', () => {
    const a = { ...baseIdentity, layerRevision: Number.NaN };
    expect(sameEditIdentity(a, { ...a })).toBe(true);
  });
});

describe('EditAdmission: preview and commit', () => {
  it('publishes previews while current, then appends exactly once and reports memory durability', async () => {
    const { host } = makeHost();
    const consumer = makeConsumer();
    const operation = new EditAdmission(host).begin(consumer.callbacks)!;

    expect(operation.state()).toBe('preview');
    expect(operation.preview(consumer.publish)).toBe(true);
    expect(operation.preview(consumer.publish)).toBe(true);
    expect(operation.prepare()).toBe(true);
    expect(operation.state()).toBe('prepared');

    const outcome = await operation.commit(consumer.append);
    expect(outcome).toEqual({ status: 'committed', operationId: operation.id, durability: 'memory' });
    expect(consumer.log).toMatchObject({ previews: 2, appends: 1, aborts: [] });
    expect(consumer.log.settled).toEqual([outcome]);
    expect(operation.state()).toBe('committed');
  });

  it('a recoverable acknowledgment is reported as recoverable, never as saved', async () => {
    const { host } = makeHost();
    const consumer = makeConsumer();
    const operation = new EditAdmission(host).begin(consumer.callbacks)!;
    operation.prepare();

    const outcome = await operation.commit(consumer.append, { acknowledge: async () => true });
    expect(outcome).toEqual({ status: 'committed', operationId: operation.id, durability: 'recoverable' });
    expect(Object.keys(outcome)).not.toContain('saved');
  });

  it('commit is idempotent: a duplicate reply, before or after settlement, appends nothing more', async () => {
    const { host } = makeHost();
    const consumer = makeConsumer();
    const operation = new EditAdmission(host).begin(consumer.callbacks)!;
    operation.prepare();

    const first = operation.commit(consumer.append);
    const duplicateBefore = operation.commit(consumer.append);
    const settled = await first;
    const duplicateAfter = await operation.commit(consumer.append);

    expect(await duplicateBefore).toBe(settled);
    expect(duplicateAfter).toBe(settled);
    expect(consumer.log.appends).toBe(1);
    expect(consumer.log.settled).toHaveLength(1);
  });

  it('a late preview or prepare after the commit changes nothing', async () => {
    const { host } = makeHost();
    const consumer = makeConsumer();
    const operation = new EditAdmission(host).begin(consumer.callbacks)!;
    operation.prepare();
    await operation.commit(consumer.append);

    expect(operation.preview(consumer.publish)).toBe(false);
    expect(operation.prepare()).toBe(false);
    expect(consumer.log.previews).toBe(0);
  });

  it('commit before prepare aborts as failed and appends nothing', async () => {
    const { host } = makeHost();
    const consumer = makeConsumer();
    const operation = new EditAdmission(host).begin(consumer.callbacks)!;

    const outcome = await operation.commit(consumer.append);
    expect(outcome).toMatchObject({ status: 'aborted', reason: 'failed' });
    expect(consumer.log.appends).toBe(0);
    expect(consumer.log.aborts).toEqual(['failed']);
  });
});

describe('EditAdmission: staleness is rechecked before every publication', () => {
  const staleChanges: [string, Partial<EditIdentity>][] = [
    ['an undo or a new history entry', { historyIndex: 3 }],
    ['a document swap', { documentId: 'doc-2' }],
    ['a document revision', { documentRevision: 2 }],
    ['a branch revision', { branchRevision: 2 }],
    ['another layer becoming the target', { layerId: 'layer-b' }],
    ['a layer edit or lock change', { layerRevision: 8 }],
    ['a selection edit', { selectionRevision: 3 }],
    ['a different algorithm version', { algorithmVersion: 3 }],
    ['a different source composite', { sourceRevision: 'composite-2' }],
  ];

  it.each(staleChanges)('%s makes the next preview abort it: nothing published, rolled back once', (_, patch) => {
    const { host, change } = makeHost();
    const consumer = makeConsumer();
    const admission = new EditAdmission(host);
    const operation = admission.begin(consumer.callbacks)!;
    expect(operation.preview(consumer.publish)).toBe(true);

    change(patch);
    expect(operation.preview(consumer.publish)).toBe(false);
    expect(consumer.log.previews).toBe(1);
    expect(consumer.log.aborts).toEqual(['stale']);
    expect(operation.state()).toBe('aborted');
    expect(admission.pendingCount).toBe(0);
  });

  it.each(staleChanges)('%s between prepare and commit appends nothing', async (_, patch) => {
    const { host, change } = makeHost();
    const consumer = makeConsumer();
    const operation = new EditAdmission(host).begin(consumer.callbacks)!;
    operation.prepare();

    change(patch);
    const outcome = await operation.commit(consumer.append);
    expect(outcome).toMatchObject({ status: 'aborted', reason: 'stale' });
    expect(consumer.log.appends).toBe(0);
  });

  it('a change while the acknowledgment is pending is caught at the final recheck', async () => {
    const { host, change } = makeHost();
    const consumer = makeConsumer();
    const ack = deferred<boolean>();
    const operation = new EditAdmission(host).begin(consumer.callbacks)!;
    operation.prepare();

    const committing = operation.commit(consumer.append, { acknowledge: () => ack.promise });
    expect(operation.state()).toBe('acknowledging');
    change({ selectionRevision: 99 });
    ack.resolve(true);

    expect(await committing).toMatchObject({ status: 'aborted', reason: 'stale' });
    expect(consumer.log.appends).toBe(0);
  });

  it('a host that cannot report an identity makes the operation stale, not a crash', async () => {
    let broken = false;
    const consumer = makeConsumer();
    const operation = new EditAdmission({
      readIdentity: () => {
        if (broken) throw new Error('store unmounted');
        return baseIdentity;
      },
    }).begin(consumer.callbacks)!;
    operation.prepare();

    broken = true;
    expect(operation.isCurrent()).toBe(false);
    expect(await operation.commit(consumer.append)).toMatchObject({ status: 'aborted', reason: 'stale' });
    expect(consumer.log.appends).toBe(0);
  });

  it('begin returns null when the host cannot report an identity', () => {
    const admission = new EditAdmission({
      readIdentity: () => {
        throw new Error('no store');
      },
    });
    expect(admission.begin()).toBeNull();
    expect(admission.pendingCount).toBe(0);
  });

  it('a host refusal (a locked layer) aborts at the preview and at the commit, with its reason', async () => {
    const refusal = { value: null as EditAbortReason | null };
    const { host } = makeHost({ refusal: () => refusal.value });
    const first = makeConsumer();
    const admission = new EditAdmission(host);

    const previewing = admission.begin(first.callbacks)!;
    refusal.value = 'refused';
    expect(previewing.preview(first.publish)).toBe(false);
    expect(first.log.aborts).toEqual(['refused']);

    refusal.value = null;
    const second = makeConsumer();
    const committing = admission.begin(second.callbacks)!;
    committing.prepare();
    refusal.value = 'refused';
    expect(await committing.commit(second.append)).toMatchObject({ status: 'aborted', reason: 'refused' });
    expect(second.log.appends).toBe(0);
  });
});

describe('EditAdmission: acknowledgment', () => {
  it('an abort while the acknowledgment is pending wins, and a late `true` appends nothing', async () => {
    const { host } = makeHost();
    const consumer = makeConsumer();
    const ack = deferred<boolean>();
    const operation = new EditAdmission(host).begin(consumer.callbacks)!;
    operation.prepare();

    const committing = operation.commit(consumer.append, { acknowledge: () => ack.promise });
    expect(operation.abort('cancelled')).toBe(true);
    ack.resolve(true);

    expect(await committing).toMatchObject({ status: 'aborted', reason: 'cancelled' });
    expect(consumer.log.appends).toBe(0);
    expect(consumer.log.aborts).toEqual(['cancelled']);
    expect(consumer.log.settled).toHaveLength(1);
  });

  it.each([
    ['says it is not recoverable', () => Promise.resolve(false)],
    ['rejects', () => Promise.reject(new Error('quota'))],
    [
      'throws synchronously',
      () => {
        throw new Error('no storage');
      },
    ],
    ['answers something that is not true', () => 'yes' as unknown as boolean],
  ])('an acknowledgment that %s aborts as unrecoverable and appends nothing', async (_, acknowledge) => {
    const { host } = makeHost();
    const consumer = makeConsumer();
    const operation = new EditAdmission(host).begin(consumer.callbacks)!;
    operation.prepare();

    const outcome = await operation.commit(consumer.append, { acknowledge });
    expect(outcome).toMatchObject({ status: 'aborted', reason: 'unrecoverable' });
    expect(consumer.log.appends).toBe(0);
  });

  it('a duplicate commit while acknowledging does not start a second acknowledgment', async () => {
    const { host } = makeHost();
    const consumer = makeConsumer();
    const acknowledge = vi.fn(() => Promise.resolve(true));
    const operation = new EditAdmission(host).begin(consumer.callbacks)!;
    operation.prepare();

    const first = operation.commit(consumer.append, { acknowledge });
    const second = operation.commit(consumer.append, { acknowledge });
    await Promise.all([first, second]);
    expect(acknowledge).toHaveBeenCalledTimes(1);
    expect(consumer.log.appends).toBe(1);
  });
});

describe('EditAdmission: the append boundary', () => {
  it('an append that throws aborts as failed, once, with the error, and is not retried', async () => {
    const { host } = makeHost();
    const consumer = makeConsumer();
    const boom = new Error('dispatch failed');
    const operation = new EditAdmission(host).begin(consumer.callbacks)!;
    operation.prepare();

    const outcome = await operation.commit(() => {
      consumer.log.appends++;
      throw boom;
    });
    expect(outcome).toEqual({ status: 'aborted', operationId: operation.id, reason: 'failed', error: boom });
    expect(await operation.commit(consumer.append)).toBe(outcome);
    expect(consumer.log.appends).toBe(1);
    expect(consumer.log.aborts).toEqual(['failed']);
  });

  it('an abort that re-enters from inside the append is refused: the append completes', async () => {
    const { host } = makeHost();
    const consumer = makeConsumer();
    const operation = new EditAdmission(host).begin(consumer.callbacks)!;
    operation.prepare();
    let reentered: boolean | null = null;

    const outcome = await operation.commit(() => {
      reentered = operation.abort('cancelled');
      consumer.log.appends++;
    });
    expect(reentered).toBe(false);
    expect(outcome).toMatchObject({ status: 'committed' });
    expect(consumer.log.appends).toBe(1);
    expect(consumer.log.aborts).toEqual([]);
  });

  it('a preview writer that throws aborts as failed and rolls back', () => {
    const { host } = makeHost();
    const consumer = makeConsumer();
    const operation = new EditAdmission(host).begin(consumer.callbacks)!;

    expect(
      operation.preview(() => {
        throw new Error('writer');
      })
    ).toBe(false);
    expect(consumer.log.aborts).toEqual(['failed']);
    expect(operation.state()).toBe('aborted');
  });

  it('a rollback that throws still settles the operation and releases it', async () => {
    const { host } = makeHost();
    const settled: EditOutcome[] = [];
    const admission = new EditAdmission(host);
    const operation = admission.begin({
      onAbort: () => {
        throw new Error('rollback failed');
      },
      onSettled: (outcome) => void settled.push(outcome),
    })!;

    expect(operation.abort('cancelled')).toBe(true);
    expect(await operation.outcome).toMatchObject({ status: 'aborted', reason: 'cancelled' });
    expect(settled).toHaveLength(1);
    expect(admission.pendingCount).toBe(0);
  });
});

describe('EditAdmission: ownership across sessions', () => {
  it('beginning a second operation supersedes the first in the same session', async () => {
    const { host } = makeHost();
    const first = makeConsumer();
    const second = makeConsumer();
    const admission = new EditAdmission(host);

    const older = admission.begin(first.callbacks)!;
    const newer = admission.begin(second.callbacks)!;
    expect(first.log.aborts).toEqual(['superseded']);
    expect(admission.pendingCount).toBe(1);

    older.prepare();
    expect(await older.commit(first.append)).toMatchObject({ status: 'aborted', reason: 'superseded' });
    newer.prepare();
    expect(await newer.commit(second.append)).toMatchObject({ status: 'committed' });
    expect([first.log.appends, second.log.appends]).toEqual([0, 1]);
  });

  it('disposing an old provider aborts its operation and never touches a newer session’s', async () => {
    const { host } = makeHost();
    const oldConsumer = makeConsumer();
    const newConsumer = makeConsumer();
    const oldSession = new EditAdmission(host, 'provider-1');
    const newSession = new EditAdmission(host, 'provider-2');
    const oldOperation = oldSession.begin(oldConsumer.callbacks)!;
    const newOperation = newSession.begin(newConsumer.callbacks)!;

    oldSession.dispose();
    expect(oldConsumer.log.aborts).toEqual(['session-disposed']);
    expect(oldOperation.state()).toBe('aborted');
    expect(newOperation.state()).toBe('preview');
    expect(newConsumer.log.aborts).toEqual([]);

    newOperation.prepare();
    expect(await newOperation.commit(newConsumer.append)).toMatchObject({ status: 'committed' });
    expect(oldOperation.sessionId).toBe('provider-1');
    expect(newOperation.sessionId).toBe('provider-2');
  });

  it('a disposed session begins nothing, and disposing twice is harmless', () => {
    const { host } = makeHost();
    const admission = new EditAdmission(host);
    admission.dispose();
    admission.dispose();
    expect(admission.isDisposed).toBe(true);
    expect(admission.begin()).toBeNull();
  });

  it('abortAll cancels every pending operation of the session and reports how many', () => {
    const { host } = makeHost();
    const consumer = makeConsumer();
    const admission = new EditAdmission(host);
    admission.begin(consumer.callbacks);

    expect(admission.abortAll('cancelled')).toBe(1);
    expect(admission.abortAll('cancelled')).toBe(0);
    expect(consumer.log.aborts).toEqual(['cancelled']);
    expect(admission.pendingCount).toBe(0);
  });
});

describe('EditAdmission: every terminal path settles once and releases', () => {
  type Path = [
    string,
    (operation: ReturnType<EditAdmission['begin']> & object, host: ReturnType<typeof makeHost>) => Promise<void>,
  ];
  const paths: Path[] = [
    [
      'commit',
      async (operation) => {
        operation.prepare();
        await operation.commit(() => {});
      },
    ],
    ['abort from preview', async (operation) => void operation.abort('cancelled')],
    [
      'abort from prepared',
      async (operation) => {
        operation.prepare();
        operation.abort('cancelled');
      },
    ],
    [
      'stale preview',
      async (operation, ctx) => {
        ctx.change({ layerRevision: 99 });
        operation.preview(() => {});
      },
    ],
    [
      'failed append',
      async (operation) => {
        operation.prepare();
        await operation.commit(() => {
          throw new Error('x');
        });
      },
    ],
    [
      'unrecoverable acknowledgment',
      async (operation) => {
        operation.prepare();
        await operation.commit(() => {}, { acknowledge: () => false });
      },
    ],
  ];

  it.each(paths)('%s: onSettled once, nothing pending, outcome settled', async (_, run) => {
    const ctx = makeHost();
    const consumer = makeConsumer();
    const admission = new EditAdmission(ctx.host);
    const operation = admission.begin(consumer.callbacks)!;

    await run(operation, ctx);
    const outcome = await operation.outcome;
    expect(consumer.log.settled).toEqual([outcome]);
    expect(admission.pendingCount).toBe(0);
    // Whatever happens afterwards cannot change the answer or run the callbacks again.
    operation.abort('cancelled');
    await operation.commit(consumer.append);
    expect(consumer.log.settled).toHaveLength(1);
    expect(await operation.outcome).toBe(outcome);
  });
});

describe('EditAdmission: seeded interleavings', () => {
  /** A small deterministic generator, so a failing seed reproduces. */
  const rng = (seed: number) => () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };

  it('never appends twice, never appends after an abort or a stale identity, and always settles', async () => {
    for (let seed = 1; seed <= 300; seed++) {
      const next = rng(seed);
      const ctx = makeHost();
      const consumer = makeConsumer();
      const acks: ReturnType<typeof deferred<boolean>>[] = [];
      const admission = new EditAdmission(ctx.host);
      const operation = admission.begin(consumer.callbacks)!;
      const commits: Promise<EditOutcome>[] = [];
      let staleAtAppend = false;

      for (let step = 0; step < 12; step++) {
        const action = Math.floor(next() * 8);
        if (action === 0) operation.preview(consumer.publish);
        else if (action === 1) operation.prepare();
        else if (action === 2) {
          const ack = deferred<boolean>();
          acks.push(ack);
          commits.push(
            operation.commit(
              () => {
                staleAtAppend ||= !sameEditIdentity(operation.identity, ctx.live.value);
                consumer.append();
              },
              next() < 0.5 ? { acknowledge: () => ack.promise } : {}
            )
          );
        } else if (action === 3) operation.abort('cancelled');
        else if (action === 4) ctx.change({ layerRevision: Math.floor(next() * 3) });
        else if (action === 5) acks.forEach((ack) => ack.resolve(next() < 0.8));
        else if (action === 6) admission.abortAll('cancelled');
        else ctx.change({ layerRevision: 7 });
      }
      // Settle whatever is still waiting on an acknowledgment.
      acks.forEach((ack) => ack.resolve(true));
      await Promise.all(commits);
      operation.abort('cancelled');

      const outcome = await operation.outcome;
      expect(consumer.log.appends, `seed ${seed}`).toBeLessThanOrEqual(1);
      expect(staleAtAppend, `seed ${seed}`).toBe(false);
      expect(outcome.status === 'committed', `seed ${seed}`).toBe(consumer.log.appends === 1);
      expect(consumer.log.settled, `seed ${seed}`).toEqual([outcome]);
      expect(consumer.log.aborts.length, `seed ${seed}`).toBe(outcome.status === 'aborted' ? 1 : 0);
      expect(admission.pendingCount, `seed ${seed}`).toBe(0);
    }
  });
});
