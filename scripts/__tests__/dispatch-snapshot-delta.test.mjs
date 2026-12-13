import { describe, expect, it } from 'vitest';

import { snapshotDigest, validateDispatch } from '../lib/dispatch-validator.mjs';
import { compareDispatchSnapshots, summarizeDelta } from '../lib/dispatch-snapshot-delta.mjs';

const NOW = '2026-12-13T10:00:00.000Z';
const LATER = '2026-12-13T10:05:00.000Z';
const row = (code, dependencies = [], state = 'Proposed', extra = {}) => ({
  code,
  id: `id-${code}`,
  state,
  ownerAgentId: null,
  attempt: 0,
  claimedUntil: null,
  evidence: null,
  dependencies,
  ...extra,
});
const snap = (rows, extra = {}) => ({ now: NOW, rows, ...extra });
const clone = (v) => JSON.parse(JSON.stringify(v));

/** 1: Proposed, hard-depends on 2 and 3 (both Done), so it is eligible. 9 is unrelated. */
const base = () =>
  snap([
    row('PEWORK-1', ['PEWORK-2', 'PEWORK-3']),
    row('PEWORK-2', [], 'Done'),
    row('PEWORK-3', [], 'Done'),
    row('PEWORK-9'),
  ]);

function compare(prior, freshSnap, overrides = {}) {
  return compareDispatchSnapshots({
    code: 'PEWORK-1',
    expectedPriorDigest: snapshotDigest(prior),
    prior,
    fresh: freshSnap,
    ...overrides,
  });
}
const fresh = (mutate, extra = {}) => {
  const f = clone(base());
  f.now = LATER;
  mutate(f);
  return { ...f, ...extra };
};
const rowOf = (s, code) => s.rows.find((r) => r.code === code);

describe('unchanged', () => {
  it('a later `now`, a reordered rows array and reordered equivalent dependency arrays are NOT a change', () => {
    const f = fresh((s) => {
      s.rows.reverse();
      rowOf(s, 'PEWORK-1').dependencies.reverse();
    });
    const d = compare(base(), f);
    expect(d).toMatchObject({
      verdict: 'unchanged',
      authority: 'none',
      unknownReasons: [],
      rows: [],
      freshEligible: true,
    });
    expect(d.eligibility.changed).toBe(false);
    expect(d.closure).toEqual({
      prior: ['PEWORK-1', 'PEWORK-2', 'PEWORK-3'],
      fresh: ['PEWORK-1', 'PEWORK-2', 'PEWORK-3'],
      added: [],
      removed: [],
    });
  });

  it('a duplicated dependency token and CRLF-vs-LF evidence are not a change', () => {
    const p = base();
    rowOf(p, 'PEWORK-3').evidence = 'a\nb';
    const f = fresh((s) => {
      rowOf(s, 'PEWORK-1').dependencies.push('PEWORK-2');
      rowOf(s, 'PEWORK-3').evidence = 'a\r\nb';
    });
    expect(compare(p, f).verdict).toBe('unchanged');
  });

  it('a change to an UNRELATED row, or a lease written in another zone for the same instant, is not a change', () => {
    const p = base();
    rowOf(p, 'PEWORK-2').claimedUntil = '2026-12-13T12:00:00.000Z';
    const f = fresh((s) => {
      rowOf(s, 'PEWORK-9').state = 'Done';
      rowOf(s, 'PEWORK-9').ownerAgentId = 'someone';
      rowOf(s, 'PEWORK-9').evidence = 'lots of new text';
      rowOf(s, 'PEWORK-2').claimedUntil = '2026-12-13T14:00:00+02:00';
    });
    expect(compare(p, f).verdict).toBe('unchanged');
  });

  it('a row reachable only over a `related` edge changes freely; flipping the edge kind is a change', () => {
    const p = base();
    p.classification = { 'PEWORK-1>PEWORK-3': 'related' };
    const f1 = fresh(
      (s) => {
        rowOf(s, 'PEWORK-3').state = 'Proposed';
      },
      { classification: { 'PEWORK-1>PEWORK-3': 'related' } }
    );
    expect(compare(p, f1).verdict).toBe('unchanged');
    const d = compare(
      p,
      fresh(() => {}, { classification: {} })
    );
    expect(d.verdict).toBe('changed');
    expect(rowOf(d, 'PEWORK-1').changes).toEqual([
      { field: 'dependencies', added: ['PEWORK-3(hard)'], removed: ['PEWORK-3(related)'] },
    ]);
    expect(d.closure.added).toEqual(['PEWORK-3']);
  });
});

describe('changed', () => {
  it('stale Proposed -> Review: the target row is reported and eligibility flips', () => {
    const d = compare(
      base(),
      fresh((s) => (rowOf(s, 'PEWORK-1').state = 'Review'))
    );
    expect(d.verdict).toBe('changed');
    expect(rowOf(d, 'PEWORK-1')).toEqual({
      code: 'PEWORK-1',
      role: 'target',
      changes: [{ field: 'state', before: 'Proposed', after: 'Review' }],
    });
    expect(d.eligibility.prior.eligible).toBe(true);
    expect(d.eligibility.fresh).toMatchObject({ eligible: false, lane: 'review' });
    expect(d.freshEligible).toBe(false);
  });

  it('a new owner and a new attempt', () => {
    const d = compare(
      base(),
      fresh((s) => Object.assign(rowOf(s, 'PEWORK-1'), { ownerAgentId: 'agent-x', attempt: 1 }))
    );
    expect(rowOf(d, 'PEWORK-1').changes).toEqual([
      { field: 'owner', before: null, after: 'agent-x' },
      { field: 'attempt', before: 0, after: 1 },
    ]);
    expect(d.eligibility.fresh.reasons).toContain('owned-without-lease');
  });

  it('a changed prerequisite (Done -> Proposed) is a dependency row with the eligibility reason', () => {
    const d = compare(
      base(),
      fresh((s) => (rowOf(s, 'PEWORK-3').state = 'Proposed'))
    );
    expect(d.verdict).toBe('changed');
    expect(rowOf(d, 'PEWORK-3')).toMatchObject({
      role: 'dependency',
      changes: [{ field: 'state', before: 'Done', after: 'Proposed' }],
    });
    expect(d.eligibility.fresh.reasons).toEqual(['unmet-hard-dependency:PEWORK-3(Proposed)']);
  });

  it('a transitive prerequisite is in the closure: a grandparent regressing is seen', () => {
    const p = snap([
      row('PEWORK-1', ['PEWORK-2']),
      row('PEWORK-2', ['PEWORK-3'], 'Review'),
      row('PEWORK-3', [], 'Done'),
    ]);
    const f = clone(p);
    f.now = LATER;
    f.rows[2].state = 'Review';
    const d = compare(p, f);
    expect(d.verdict).toBe('changed');
    expect(d.rows.map((r) => r.code)).toEqual(['PEWORK-3']);
  });

  it('a new dependency added to the target, and one removed', () => {
    const added = compare(
      base(),
      fresh((s) => rowOf(s, 'PEWORK-1').dependencies.push('PEWORK-9'))
    );
    expect(rowOf(added, 'PEWORK-1').changes).toEqual([
      { field: 'dependencies', added: ['PEWORK-9(hard)'], removed: [] },
    ]);
    expect(added.closure.added).toEqual(['PEWORK-9']);
    expect(added.eligibility.fresh.reasons).toEqual(['unmet-hard-dependency:PEWORK-9(Proposed)']);
    const removed = compare(
      base(),
      fresh((s) => (rowOf(s, 'PEWORK-1').dependencies = ['PEWORK-2']))
    );
    expect(removed.closure.removed).toEqual(['PEWORK-3']);
    expect(removed.verdict).toBe('changed');
  });

  it('the same code with a different row id is a change of identity', () => {
    const d = compare(
      base(),
      fresh((s) => (rowOf(s, 'PEWORK-1').id = 'id-other'))
    );
    expect(d.verdict).toBe('changed');
    expect(rowOf(d, 'PEWORK-1').changes).toEqual([{ field: 'id', before: 'id-PEWORK-1', after: 'id-other' }]);
  });

  it('a newly added hard cycle through the closure is reported by members', () => {
    const d = compare(
      base(),
      fresh((s) => rowOf(s, 'PEWORK-2').dependencies.push('PEWORK-1'))
    );
    expect(d.verdict).toBe('changed');
    expect(d.newHardCycles).toEqual([['PEWORK-1', 'PEWORK-2']]);
    expect(d.eligibility.fresh.reasons).toContain('hard-cycle:PEWORK-1,PEWORK-2');
  });

  it('a pre-existing cycle is not reported as new', () => {
    const p = snap([row('PEWORK-1', ['PEWORK-2']), row('PEWORK-2', ['PEWORK-1'])]);
    const f = clone(p);
    f.now = LATER;
    expect(compare(p, f)).toMatchObject({ verdict: 'unchanged', newHardCycles: [] });
  });

  it('evidence changes are reported by hash and length, never inline', () => {
    const d = compare(
      base(),
      fresh((s) => (rowOf(s, 'PEWORK-1').evidence = 'landed abcdef012345'))
    );
    const change = rowOf(d, 'PEWORK-1').changes[0];
    expect(change).toMatchObject({ field: 'evidence', before: null, after: { length: 19 } });
    expect(change.after.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(d.eligibility.fresh.lane).toBe('reconciliation');
  });

  it('a lease change is reported as an instant', () => {
    const p = base();
    rowOf(p, 'PEWORK-1').claimedUntil = '2026-12-13T09:00:00Z';
    const f = fresh((s) => (rowOf(s, 'PEWORK-1').claimedUntil = '2026-12-13T11:00:00Z'));
    expect(rowOf(compare(p, f), 'PEWORK-1').changes[0]).toEqual({
      field: 'lease',
      before: '2026-12-13T09:00:00.000Z',
      after: '2026-12-13T11:00:00.000Z',
    });
  });

  it('a partial receipt naming a closure row and a classification change are changes', () => {
    const receipt = fresh(() => {}, { partialReceipts: [{ code: 'PEWORK-3', slice: 's1', acceptedBy: ['PEWORK-1'] }] });
    expect(rowOf(compare(base(), receipt), 'PEWORK-3').changes[0]).toMatchObject({
      field: 'receipts',
      before: [],
      after: ['s1|PEWORK-1'],
    });
    const decision = fresh(() => {}, { classification: { 'PEWORK-1>PEWORK-3': 'decision' } });
    expect(rowOf(compare(base(), decision), 'PEWORK-1').changes[0]).toMatchObject({ field: 'dependencies' });
  });

  it('the closure is the UNION of both snapshots: a dropped or newly added prerequisite that also moved is reported', () => {
    const dropped = compare(
      base(),
      fresh((s) => {
        rowOf(s, 'PEWORK-1').dependencies = ['PEWORK-2'];
        rowOf(s, 'PEWORK-3').state = 'Review';
      })
    );
    expect(dropped.rows.map((r) => r.code)).toEqual(['PEWORK-1', 'PEWORK-3']);
    const added = compare(
      base(),
      fresh((s) => {
        rowOf(s, 'PEWORK-1').dependencies.push('PEWORK-9');
        rowOf(s, 'PEWORK-9').state = 'Done';
      })
    );
    expect(added.rows.map((r) => r.code)).toEqual(['PEWORK-1', 'PEWORK-9']);
  });

  it('eligibility can change with no row change at all (the canonical sha set moved): that is a change', () => {
    const p = base();
    rowOf(p, 'PEWORK-1').evidence = 'landed abcdef012345';
    p.knownShas = ['abcdef0123456789'];
    const f = fresh(() => {}, { knownShas: [] });
    rowOf(f, 'PEWORK-1').evidence = 'landed abcdef012345';
    const d = compare(p, f);
    expect(d.rows).toEqual([]);
    expect(d.eligibility.changed).toBe(true);
    expect(d.verdict).toBe('changed');
  });

  it('a Done dependency is a leaf: its own prerequisites (even foreign ids) are outside the closure', () => {
    const p = snap([
      row('PEWORK-1', ['PEWORK-2']),
      row('PEWORK-2', ['notion:legacy', 'PEWORK-3'], 'Done'),
      row('PEWORK-3', [], 'Done'),
    ]);
    const f = clone(p);
    f.now = LATER;
    f.rows[2].state = 'Proposed';
    const d = compare(p, f);
    expect(d).toMatchObject({ verdict: 'unchanged', freshEligible: true });
    expect(d.closure.fresh).toEqual(['PEWORK-1', 'PEWORK-2']);
  });
});

describe('unknown: fail closed', () => {
  const reasons = (d) => d.unknownReasons;

  it('a malformed snapshot (any of the three) and malformed arguments', () => {
    expect(reasons(compare(base(), { now: NOW }))).toEqual(['malformed-snapshot:fresh']);
    expect(
      reasons(compareDispatchSnapshots({ code: 'PEWORK-1', expectedPriorDigest: 'x', prior: null, fresh: base() }))
    ).toEqual(['malformed-snapshot:prior']);
    expect(
      reasons(
        compare(
          base(),
          fresh(() => {}),
          { recheck: { rows: 3 } }
        )
      )
    ).toEqual(['malformed-snapshot:recheck']);
    expect(
      reasons(compareDispatchSnapshots({ code: '', expectedPriorDigest: 'x', prior: base(), fresh: base() }))
    ).toEqual(['invalid-arguments:code']);
    expect(reasons(compareDispatchSnapshots({ code: 'PEWORK-1', prior: base(), fresh: base() }))).toEqual([
      'invalid-arguments:expectedPriorDigest',
    ]);
    expect(reasons(compareDispatchSnapshots(undefined))).toEqual(['invalid-arguments:code']);
  });

  it('a prior digest that does not match, even when nothing else differs', () => {
    const d = compare(
      base(),
      fresh(() => {}),
      { expectedPriorDigest: '0'.repeat(64) }
    );
    expect(d).toMatchObject({ verdict: 'unknown', unknownReasons: ['prior-digest-mismatch'], rows: [] });
  });

  it('a fresh snapshot older than the prior', () => {
    const f = fresh(() => {});
    f.now = '2026-12-13T09:00:00.000Z';
    expect(reasons(compare(base(), f))).toEqual(['fresh-older-than-prior']);
  });

  it('target absent or duplicated in either snapshot', () => {
    expect(
      reasons(
        compare(
          base(),
          fresh((s) => (s.rows = s.rows.filter((r) => r.code !== 'PEWORK-1')))
        )
      )
    ).toEqual(['target-absent:fresh']);
    expect(
      reasons(
        compare(
          base(),
          fresh((s) => s.rows.push({ ...rowOf(s, 'PEWORK-1'), id: 'dup' }))
        )
      )
    ).toEqual(['target-duplicate:fresh']);
    const dupPrior = base();
    dupPrior.rows.push({ ...rowOf(dupPrior, 'PEWORK-1'), id: 'dup' });
    expect(
      reasons(
        compare(
          dupPrior,
          fresh(() => {})
        )
      )
    ).toEqual(['target-duplicate:prior']);
    const absentPrior = base();
    absentPrior.rows = absentPrior.rows.filter((r) => r.code !== 'PEWORK-1');
    expect(
      reasons(
        compare(
          absentPrior,
          fresh(() => {})
        )
      )
    ).toEqual(['target-absent:prior']);
  });

  it('a duplicated dependency row in the fresh closure', () => {
    const d = compare(
      base(),
      fresh((s) => s.rows.push({ ...rowOf(s, 'PEWORK-2'), id: 'dup' }))
    );
    expect(d.unknownReasons).toEqual(['duplicate-row:PEWORK-2']);
  });

  it('unknown and ambiguous dependency tokens: unknown code, bare number, decision id, foreign namespace', () => {
    for (const token of ['PEWORK-999', '307', 'PEDEC-25', 'notion:abc']) {
      const d = compare(
        base(),
        fresh((s) => rowOf(s, 'PEWORK-1').dependencies.push(token))
      );
      expect(d.verdict, token).toBe('unknown');
      expect(d.unknownReasons, token).toEqual([`unknown-dependency:PEWORK-1>${token}`]);
      expect(d.freshEligible).toBe(false);
    }
  });

  it('an unknown token on a related edge does not gate; on a verification edge it gates only in the closure phase', () => {
    const cls = { 'PEWORK-1>PEWORK-999': 'related', 'PEWORK-1>PEWORK-998': 'verification' };
    const p = base();
    p.classification = cls;
    const f = fresh((s) => rowOf(s, 'PEWORK-1').dependencies.push('PEWORK-999', 'PEWORK-998'), {
      classification: cls,
    });
    expect(compare(p, f).verdict).toBe('changed');
    const pc = { ...p, phase: 'closure' };
    expect(compare(pc, { ...f, phase: 'closure' }).unknownReasons).toEqual(['unknown-dependency:PEWORK-1>PEWORK-998']);
  });

  it('expired and malformed leases in the fresh closure; Done/Review rows are exempt', () => {
    const expired = compare(
      base(),
      fresh((s) => Object.assign(rowOf(s, 'PEWORK-2'), { state: 'In progress', claimedUntil: '2026-12-13T10:01:00Z' }))
    );
    expect(expired.unknownReasons).toEqual(['attempt-expired:PEWORK-2']);
    const target = compare(
      base(),
      fresh((s) => (rowOf(s, 'PEWORK-1').claimedUntil = '2026-12-13T10:01:00Z'))
    );
    expect(target.unknownReasons).toEqual(['attempt-expired:PEWORK-1']);
    const malformed = compare(
      base(),
      fresh((s) => (rowOf(s, 'PEWORK-1').claimedUntil = 'soon'))
    );
    expect(malformed.unknownReasons).toEqual(['malformed-lease:PEWORK-1']);
    const live = compare(
      base(),
      fresh((s) => Object.assign(rowOf(s, 'PEWORK-2'), { state: 'In progress', claimedUntil: '2026-12-13T12:00:00Z' }))
    );
    expect(live.verdict).toBe('changed');
    const done = compare(
      base(),
      fresh((s) => (rowOf(s, 'PEWORK-2').claimedUntil = '2020-01-01T00:00:00Z'))
    );
    expect(done.verdict).toBe('changed');
    expect(done.unknownReasons).toEqual([]);
  });

  it('a malformed row (missing state or id) in the fresh closure', () => {
    expect(
      compare(
        base(),
        fresh((s) => delete rowOf(s, 'PEWORK-2').state)
      ).unknownReasons
    ).toEqual(['malformed-row:PEWORK-2']);
    expect(
      compare(
        base(),
        fresh((s) => (rowOf(s, 'PEWORK-2').id = ''))
      ).unknownReasons
    ).toEqual(['malformed-row:PEWORK-2']);
  });

  it('a change between fresh and a second read (during preflight), by row; unrelated rows do not count', () => {
    const f = fresh(() => {});
    const re = clone(f);
    re.now = '2026-12-13T10:06:00.000Z';
    expect(compare(base(), f, { recheck: re }).verdict).toBe('unchanged');
    rowOf(re, 'PEWORK-3').state = 'Proposed';
    expect(compare(base(), f, { recheck: re }).unknownReasons).toEqual([
      'changed-during-preflight:PEWORK-3',
      'changed-during-preflight:eligibility',
    ]);
    rowOf(re, 'PEWORK-3').state = 'Done';
    rowOf(re, 'PEWORK-9').state = 'Done';
    expect(compare(base(), f, { recheck: re }).verdict).toBe('unchanged');
  });

  it('a phase that differs between prior and fresh is unknown, never changed-and-eligible', () => {
    const d = compare(
      base(),
      fresh(() => {}, { phase: 'closure' })
    );
    expect(d).toMatchObject({ verdict: 'unknown', unknownReasons: ['phase-mismatch'], freshEligible: false });
  });

  it('leases and clocks must be strict ISO instants with a zone and a real date', () => {
    for (const lease of [
      '2026-12-13 10:30:00',
      '2026-12-13T10:30:00',
      '2026-02-31T10:30:00Z',
      '2026-12-13',
      'soon',
      5,
    ]) {
      const d = compare(
        base(),
        fresh((s) => (rowOf(s, 'PEWORK-1').claimedUntil = lease))
      );
      expect(d.unknownReasons, String(lease)).toEqual(['malformed-lease:PEWORK-1']);
    }
    for (const falsy of [0, '', null]) {
      const d = compare(
        base(),
        fresh((s) => (rowOf(s, 'PEWORK-1').claimedUntil = falsy))
      );
      expect(d.verdict, String(falsy)).toBe('unchanged');
    }
    const badNow = fresh(() => {});
    badNow.now = '2026-12-13T11:00:00';
    expect(compare(base(), badNow).unknownReasons).toContain('malformed-now:fresh');
    const badPrior = base();
    badPrior.now = '2026-12-13';
    expect(
      compareDispatchSnapshots({
        code: 'PEWORK-1',
        expectedPriorDigest: snapshotDigest(badPrior),
        prior: badPrior,
        fresh: fresh(() => {}),
      }).unknownReasons
    ).toContain('malformed-now:prior');
  });

  it('recheck: older than fresh, a different phase, a lease that expired in between, eligibility and target all fail closed', () => {
    const f = fresh(() => {});
    const older = clone(f);
    older.now = '2026-12-13T09:00:00.000Z';
    expect(compare(base(), f, { recheck: older }).unknownReasons).toEqual(['recheck-older-than-fresh']);

    const phased = clone(f);
    phased.now = '2026-12-13T10:06:00.000Z';
    phased.phase = 'closure';
    expect(compare(base(), f, { recheck: phased }).unknownReasons).toEqual(['changed-during-preflight:phase']);

    const p = base();
    rowOf(p, 'PEWORK-2').state = 'In progress';
    rowOf(p, 'PEWORK-2').claimedUntil = '2026-12-13T10:05:30.000Z';
    const leased = clone(p);
    leased.now = LATER;
    const later = clone(leased);
    later.now = '2026-12-13T10:06:00.000Z';
    expect(compare(p, leased, { recheck: later }).unknownReasons).toEqual(['recheck:attempt-expired:PEWORK-2']);

    const sha = clone(f);
    sha.now = '2026-12-13T10:06:00.000Z';
    rowOf(sha, 'PEWORK-1').evidence = 'landed abcdef012345';
    expect(compare(base(), f, { recheck: sha }).unknownReasons).toEqual([
      'changed-during-preflight:PEWORK-1',
      'changed-during-preflight:eligibility',
    ]);

    const shaPrior = base();
    rowOf(shaPrior, 'PEWORK-1').evidence = 'landed abcdef012345';
    const shaFresh = clone(shaPrior);
    shaFresh.now = LATER;
    shaFresh.knownShas = ['abcdef0123456789'];
    const shaRecheck = clone(shaFresh);
    shaRecheck.now = '2026-12-13T10:06:00.000Z';
    shaRecheck.knownShas = [];
    expect(compare(shaPrior, shaFresh, { recheck: shaRecheck }).unknownReasons).toEqual([
      'changed-during-preflight:eligibility',
    ]);

    const missing = clone(f);
    missing.now = '2026-12-13T10:06:00.000Z';
    missing.rows = missing.rows.filter((r) => r.code !== 'PEWORK-1');
    expect(compare(base(), f, { recheck: missing }).unknownReasons).toContain('changed-during-preflight:target');
  });

  it('an unknown result still carries the diff that could be computed, and never grants eligibility', () => {
    const d = compare(
      base(),
      fresh((s) => rowOf(s, 'PEWORK-1').dependencies.push('PEWORK-999'))
    );
    expect(d.freshEligible).toBe(false);
    expect(d.authority).toBe('none');
    expect(rowOf(d, 'PEWORK-1').changes[0]).toMatchObject({ field: 'dependencies' });
  });
});

describe('reuse and purity', () => {
  it('eligibility is exactly the existing validator on each snapshot (no second rule set)', () => {
    const f = fresh((s) => (rowOf(s, 'PEWORK-3').state = 'Proposed'));
    const d = compare(base(), f);
    const direct = validateDispatch(f).rows.find((r) => r.code === 'PEWORK-1');
    expect(d.eligibility.fresh).toEqual({
      code: 'PEWORK-1',
      eligible: direct.eligible,
      lane: direct.lane,
      reasons: direct.reasons,
      notes: direct.notes,
    });
    expect(d.freshDigest).toBe(snapshotDigest(f));
  });

  it('does not mutate deeply frozen inputs and gives identical output for identical input', () => {
    const deepFreeze = (v) => {
      if (v && typeof v === 'object' && !Object.isFrozen(v)) {
        Object.freeze(v);
        Object.values(v).forEach(deepFreeze);
      }
      return v;
    };
    const p = deepFreeze(base());
    const f = deepFreeze(fresh((s) => (rowOf(s, 'PEWORK-1').state = 'Review')));
    expect(compare(p, f).verdict).toBe('changed');
    expect(compare(p, f)).toEqual(compare(p, f));
    expect(JSON.stringify(p)).toBe(JSON.stringify(base()));
  });

  it('odd dependency values do not throw and fail closed as unknown dependencies', () => {
    const f = fresh((s) => rowOf(s, 'PEWORK-1').dependencies.push(null, 42, {}));
    const d = compare(base(), f);
    expect(d.verdict).toBe('unknown');
    expect(d.unknownReasons).toEqual([
      'unknown-dependency:PEWORK-1>42',
      'unknown-dependency:PEWORK-1>[object Object]',
      'unknown-dependency:PEWORK-1>null',
    ]);
  });

  it('object-valued fields are summarized without throwing', () => {
    const f = fresh((s) => Object.assign(rowOf(s, 'PEWORK-1'), { attempt: { n: 1 }, ownerAgentId: { who: 'x' } }));
    const d = compare(base(), f);
    expect(d.verdict).toBe('changed');
    expect(() => summarizeDelta(d)).not.toThrow();
    expect(summarizeDelta(d)).toContain('attempt 0->{"n":1}');
  });

  it('coercion cannot hide a change: evidence objects and NaN attempts differ', () => {
    const p = base();
    rowOf(p, 'PEWORK-1').evidence = { a: 1 };
    const f = fresh((s) => (rowOf(s, 'PEWORK-1').evidence = { b: 2 }));
    expect(compare(p, f).verdict).toBe('changed');
    const q = base();
    rowOf(q, 'PEWORK-1').attempt = null;
    expect(
      compare(
        q,
        fresh((s) => (rowOf(s, 'PEWORK-1').attempt = Number.NaN))
      ).verdict
    ).toBe('changed');
  });
});

describe('compact per-card diff (the sample a dispatcher would log)', () => {
  it('summarizes a changed card in a few lines', () => {
    const f = fresh((s) => {
      rowOf(s, 'PEWORK-1').state = 'Review';
      rowOf(s, 'PEWORK-3').state = 'Proposed';
      rowOf(s, 'PEWORK-1').dependencies.push('PEWORK-9');
    });
    expect(summarizeDelta(compare(base(), f))).toBe(
      [
        'PEWORK-1: changed',
        '  PEWORK-1 (target): state Proposed->Review; deps +[PEWORK-9(hard)] -[]',
        '  PEWORK-3 (dependency): state Done->Proposed',
        '  eligible true->false [review-is-not-done]',
      ].join('\n')
    );
    expect(
      summarizeDelta(
        compare(
          base(),
          fresh(() => {})
        )
      )
    ).toBe('PEWORK-1: unchanged');
  });
});

describe('negative control: a comparator that ignores owner or dependency changes is caught by these cases', () => {
  /** A deliberately weak comparator: the state of the target only. */
  const naive = (prior, freshSnap) => {
    const a = prior.rows.find((r) => r.code === 'PEWORK-1');
    const b = freshSnap.rows.find((r) => r.code === 'PEWORK-1');
    return a.state === b.state ? 'unchanged' : 'changed';
  };
  const cases = {
    'new owner': fresh((s) => (rowOf(s, 'PEWORK-1').ownerAgentId = 'agent-x')),
    'prerequisite regressed': fresh((s) => (rowOf(s, 'PEWORK-3').state = 'Proposed')),
    'new dependency': fresh((s) => rowOf(s, 'PEWORK-1').dependencies.push('PEWORK-9')),
    'new cycle': fresh((s) => rowOf(s, 'PEWORK-2').dependencies.push('PEWORK-1')),
  };
  for (const [name, f] of Object.entries(cases)) {
    it(`${name}: the naive comparator misses it, the real one does not`, () => {
      expect(naive(base(), f)).toBe('unchanged');
      expect(compare(base(), f).verdict).toBe('changed');
    });
  }
});
