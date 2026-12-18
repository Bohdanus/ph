/**
 * PEWORK-308 (H-I6): callback re-entrancy of the PH-03 edit admission state machine, driven with the REAL `EditAdmission`
 * and explicit callbacks, never a timer.
 *
 * The contract asserted is only what `edit-admission.ts` already promises in its own header: rule 1 ("`commit` is
 * idempotent: a second call ... returns the first outcome and appends nothing"), rule 3 (an aborted operation never
 * publishes; asserted only as a known defect, when a host identity read aborts the operation from inside `preview`), rule 4 ("a session has one pending operation: beginning another supersedes the first", and a disposed
 * session refuses to begin any more), and "`committed` / `aborted`: each is reached once, runs `onSettled` once".
 * Where the header does not say who wins a nested `begin`, the tests assert the INVARIANT (at most one pending operation,
 * nothing live after dispose, never two appends) and not a winner.
 *
 * KNOWN DEFECTS are pinned with `it.fails` (the repo's tripwire convention): they pass while the defect exists and FAIL
 * once it is fixed, so whoever fixes edit-admission.ts must flip them to plain `it`. Runtime reachability from product
 * code is NOT established here; these are source-derived re-entrancy hazards. The exact patch is in the PEWORK-308 evidence.
 */
import { describe, expect, it } from 'vitest';

import {
  EditAdmission,
  type EditAbortReason,
  type EditAdmissionHost,
  type EditIdentity,
  type EditOperation,
  type EditOutcome,
} from '../edit-admission.ts';

const identity: EditIdentity = {
  documentId: 'doc-1',
  documentRevision: 1,
  branchRevision: 1,
  historyIndex: 4,
  layerId: 'layer-a',
  layerRevision: 7,
  selectionRevision: 2,
  algorithmVersion: 2,
};
const host: EditAdmissionHost = { readIdentity: () => identity };

type Log = { appends: string[]; aborts: EditAbortReason[]; settled: EditOutcome[] };
const newLog = (): Log => ({ appends: [], aborts: [], settled: [] });
const logging = (log: Log, extra: Partial<{ onAbort: () => void; onSettled: () => void }> = {}) => ({
  onAbort: (reason: EditAbortReason) => {
    log.aborts.push(reason);
    extra.onAbort?.();
  },
  onSettled: (outcome: EditOutcome) => {
    log.settled.push(outcome);
    extra.onSettled?.();
  },
});
const prepared = (admission: EditAdmission, callbacks = {}): EditOperation => {
  const operation = admission.begin(callbacks);
  if (!operation) throw new Error('begin refused');
  operation.prepare();
  return operation;
};

describe('serial positive controls (the contract holds without re-entrancy)', () => {
  it('begin, prepare, commit appends once; a following operation begins cleanly', async () => {
    const admission = new EditAdmission(host);
    const log = newLog();
    const first = prepared(admission, logging(log));
    expect(await first.commit(() => log.appends.push('a'))).toMatchObject({
      status: 'committed',
      durability: 'memory',
    });
    expect(admission.pendingCount).toBe(0);
    const second = prepared(admission, logging(log));
    expect(await second.commit(() => log.appends.push('b'))).toMatchObject({ status: 'committed' });
    expect(log.appends).toEqual(['a', 'b']);
    expect(log.settled).toHaveLength(2);
  });

  it('a commit re-entered from INSIDE append is held by the committing guard: first outcome, one append (observes the guard, not the claim)', async () => {
    const admission = new EditAdmission(host);
    const log = newLog();
    const operation = prepared(admission, logging(log));
    let duplicate: Promise<EditOutcome> | undefined;
    const first = operation.commit(() => {
      log.appends.push('first');
      duplicate = operation.commit(() => log.appends.push('duplicate'));
    });
    const [a, b] = await Promise.all([first, duplicate!]);
    expect(a).toMatchObject({ status: 'committed' });
    expect(b).toBe(a);
    expect(log.appends).toEqual(['first']);
    expect(log.settled).toHaveLength(1);
  });

  it('a commit re-entered from onSettled returns the first outcome and appends nothing more', async () => {
    const admission = new EditAdmission(host);
    const log = newLog();
    let duplicate: Promise<EditOutcome> | undefined;
    const operationRef: { op?: EditOperation } = {};
    operationRef.op = prepared(
      admission,
      logging(log, { onSettled: () => (duplicate = operationRef.op!.commit(() => log.appends.push('late'))) })
    );
    const first = await operationRef.op.commit(() => log.appends.push('first'));
    expect(await duplicate!).toBe(first);
    expect(log.appends).toEqual(['first']);
    expect(log.settled).toHaveLength(1);
  });

  it('has already released the operation when onSettled runs, so a begin from onSettled is admitted and is the one pending operation', async () => {
    const admission = new EditAdmission(host);
    const log = newLog();
    let pendingInsideSettled = -1;
    let next: EditOperation | null | undefined;
    const operation = prepared(
      admission,
      logging(log, {
        onSettled: () => {
          pendingInsideSettled = admission.pendingCount;
          next = admission.begin({});
        },
      })
    );
    await operation.commit(() => log.appends.push('first'));
    expect(pendingInsideSettled).toBe(0);
    expect(next).not.toBeNull();
    expect(next).toBeDefined();
    expect(admission.pendingCount).toBe(1);
    expect(log.settled).toHaveLength(1);
  });

  it('abort re-entered from inside onAbort runs onAbort and onSettled once each', async () => {
    const admission = new EditAdmission(host);
    const log = newLog();
    const ref: { op?: EditOperation } = {};
    ref.op = prepared(admission, logging(log, { onAbort: () => void ref.op!.abort('cancelled') }));
    expect(ref.op.abort('refused')).toBe(true);
    expect(log.aborts).toEqual(['refused']);
    expect(log.settled).toHaveLength(1);
    expect(log.settled[0]).toMatchObject({ status: 'aborted', reason: 'refused' });
    expect(admission.pendingCount).toBe(0);
  });

  it('begin from onAbort of an operation aborted by the OWNER (not by begin) leaves exactly one pending operation', () => {
    const admission = new EditAdmission(host);
    const log = newLog();
    const created: Array<EditOperation | null> = [];
    const old = prepared(admission, logging(log, { onAbort: () => created.push(admission.begin()) }));
    old.abort('cancelled');
    expect(created).toHaveLength(1);
    expect(created[0]).not.toBeNull();
    expect(admission.pendingCount).toBe(1);
  });

  it('dispose from onAbort of an owner abort leaves nothing pending', () => {
    const admission = new EditAdmission(host);
    const old = prepared(admission, { onAbort: () => admission.dispose() });
    old.abort('cancelled');
    expect(admission.pendingCount).toBe(0);
    expect(admission.begin()).toBeNull();
  });

  it('a preview publisher that begins a new operation and then throws leaves one pending operation, one abort and no append', async () => {
    const admission = new EditAdmission(host);
    const log = newLog();
    const old = admission.begin(logging(log))!;
    // The nested begin supersedes `old`; the throw then reaches the catch, whose abort('failed') finds it terminal.
    expect(
      old.preview(() => {
        admission.begin();
        throw new Error('boom');
      })
    ).toBe(false);
    expect(old.state()).toBe('aborted');
    expect(log.aborts).toEqual(['superseded']); // not a second onAbort for 'failed'
    expect(log.settled).toHaveLength(1);
    expect(admission.pendingCount).toBe(1);
    const outcome = await old.outcome;
    expect(outcome).toMatchObject({ status: 'aborted', reason: 'superseded' });
    expect(outcome).not.toHaveProperty('error'); // the thrown error did not become the outcome
    expect(log.appends).toEqual([]);
  });

  it('a preview publisher that begins a new operation without throwing returns true and the old operation is superseded', () => {
    const admission = new EditAdmission(host);
    const log = newLog();
    const old = admission.begin(logging(log))!;
    expect(
      old.preview(() => {
        admission.begin();
      })
    ).toBe(true);
    expect(old.state()).toBe('aborted');
    expect(log.aborts).toEqual(['superseded']);
    expect(admission.pendingCount).toBe(1);
  });

  it('a host whose identity read is re-entrant but quiet lets a preview publish once (control for the rule 3 tripwire)', () => {
    const armed = { on: false };
    const ref: { op?: EditOperation } = {};
    const admission = new EditAdmission({
      readIdentity: () => {
        if (armed.on) {
          armed.on = false;
          ref.op!.abort('cancelled');
        }
        return identity;
      },
    });
    ref.op = admission.begin()!;
    let published = 0;
    expect(ref.op.preview(() => void (published += 1))).toBe(true);
    expect(published).toBe(1);
    expect(ref.op.state()).toBe('preview');
  });

  it('a begin made from inside the append boundary cannot interrupt it: two are pending DURING the append, one after (rule 4 holds outside the boundary only)', async () => {
    const admission = new EditAdmission(host);
    const log = newLog();
    const old = prepared(admission, logging(log));
    let nested: EditOperation | null = null;
    let pendingDuring = -1;
    const outcome = await old.commit(() => {
      log.appends.push('old');
      nested = admission.begin();
      pendingDuring = admission.pendingCount;
    });
    expect(outcome).toMatchObject({ status: 'committed' });
    expect(nested).not.toBeNull();
    expect(log.aborts).toEqual([]); // the committing operation was not aborted
    expect(pendingDuring).toBe(2);
    expect(admission.pendingCount).toBe(1);
    // The header does not say how the nested begin relates to the one being appended: no winner is asserted here.
  });

  it('a dispose made from inside the append boundary cannot interrupt it: the append completes, then nothing is pending', async () => {
    const admission = new EditAdmission(host);
    const log = newLog();
    const operation = prepared(admission, logging(log));
    const outcome = await operation.commit(() => {
      log.appends.push('x');
      admission.dispose();
    });
    expect(outcome).toMatchObject({ status: 'committed' });
    expect(log.appends).toEqual(['x']);
    expect(admission.isDisposed).toBe(true);
    expect(admission.pendingCount).toBe(0);
  });
});

describe('KNOWN DEFECTS (it.fails tripwires; flip to it when edit-admission.ts is fixed)', () => {
  it.fails(
    'a commit re-entered SYNCHRONOUSLY from inside acknowledge returns the first outcome instead of aborting it (rule 1)',
    async () => {
      const admission = new EditAdmission(host);
      const log = newLog();
      const operation = prepared(admission, logging(log));
      let duplicate: Promise<EditOutcome> | undefined;
      const first = operation.commit(() => log.appends.push('first'), {
        acknowledge: () => {
          duplicate = operation.commit(() => log.appends.push('duplicate'));
          return true;
        },
      });
      const outcome = await first;
      expect(outcome).toMatchObject({ status: 'committed' });
      expect(await duplicate!).toBe(outcome);
      expect(log.appends).toEqual(['first']);
    }
  );

  it.fails('begin from inside the superseded operation onAbort leaves at most ONE pending operation (rule 4)', () => {
    const admission = new EditAdmission(host);
    const created: Array<EditOperation | null> = [];
    admission.begin({ onAbort: () => created.push(admission.begin()) });
    admission.begin();
    expect(created).toHaveLength(1); // the nested begin ran; which of the two survives is not specified, only the count
    expect(admission.pendingCount).toBeLessThanOrEqual(1);
  });

  it.fails(
    'a host callback that re-enters commit during the first identity check cannot cause a second append (rule 1)',
    async () => {
      const armed = { on: false };
      const log = newLog();
      const ref: { op?: EditOperation } = {};
      const reentrantHost: EditAdmissionHost = {
        readIdentity: () => {
          if (armed.on) {
            armed.on = false;
            void ref.op!.commit(() => log.appends.push('inner'));
          }
          return identity;
        },
      };
      const admission = new EditAdmission(reentrantHost);
      ref.op = prepared(admission, logging(log));
      armed.on = true;
      await ref.op.commit(() => log.appends.push('outer'));
      expect(log.appends).toHaveLength(1);
    }
  );

  it.fails(
    'begin returns an operation on the LIVE identity even when the superseded operation rollback moved it (header: begin on the live identity)',
    () => {
      const live = { value: identity };
      const movingHost: EditAdmissionHost = { readIdentity: () => live.value };
      const admission = new EditAdmission(movingHost);
      admission.begin({ onAbort: () => void (live.value = { ...live.value, layerRevision: 8 }) });
      const next = admission.begin();
      expect(next).not.toBeNull();
      expect(next!.isCurrent()).toBe(true);
    }
  );

  it.fails('a host identity read that aborts the operation from inside preview cannot make it publish (rule 3)', () => {
    const armed = { on: false };
    const ref: { op?: EditOperation } = {};
    const abortingHost: EditAdmissionHost = {
      readIdentity: () => {
        if (armed.on) {
          armed.on = false;
          ref.op!.abort('cancelled');
        }
        return identity;
      },
    };
    const admission = new EditAdmission(abortingHost);
    ref.op = admission.begin()!;
    armed.on = true;
    let published = false;
    const result = ref.op.preview(() => void (published = true));
    expect(ref.op.state()).toBe('aborted');
    expect(published).toBe(false);
    expect(result).toBe(false);
  });

  it.fails(
    'dispose from inside the superseded operation onAbort leaves nothing live and begins nothing (rule 4)',
    () => {
      const admission = new EditAdmission(host);
      admission.begin({ onAbort: () => admission.dispose() });
      const outer = admission.begin();
      expect(admission.isDisposed).toBe(true);
      expect(admission.pendingCount).toBe(0);
      expect(outer).toBeNull();
    }
  );
});
