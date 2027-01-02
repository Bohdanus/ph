import { describe, expect, it } from 'vitest';

import { dispositionFingerprint, snapshotDigest, validateDispatch } from '../lib/dispatch-validator.mjs';
import {
  compareDispatchSnapshots,
  malformedDependencyReasons,
  strictInstant,
  summarizeDelta,
} from '../lib/dispatch-snapshot-delta.mjs';

const NOW = '2026-12-13T10:00:00.000Z';
const LATER = '2026-12-13T10:05:00.000Z';
// `publicationBlockers: []` is the database saying every dependency edge is proven (PEWORK-2222); tests of the other
// rules assume it, and the publication cases below override or remove it.
const row = (code, dependencies = [], state = 'Proposed', extra = {}) => ({
  code,
  id: `id-${code}`,
  state,
  ownerAgentId: null,
  attempt: 0,
  claimedUntil: null,
  evidence: null,
  dependencies,
  publicationBlockers: [],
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
  it.each([
    ['PEWORK-1', 'target'],
    ['PEWORK-2', 'dependency'],
  ])('preserves the type of the %s row identity', (code, role) => {
    const p = base();
    rowOf(p, code).id = 1;
    const f = clone(p);
    rowOf(f, code).id = '1';
    expect(snapshotDigest(f)).not.toBe(snapshotDigest(p));
    expect(compare(p, f)).toMatchObject({
      verdict: 'changed',
      rows: [{ code, role, changes: [{ field: 'id', before: 1, after: '1' }] }],
    });
    expect(compare(p, clone(p)).verdict).toBe('unchanged');
  });

  it('refuses non-scalar row identities', () => {
    const f = fresh((s) => (rowOf(s, 'PEWORK-2').id = ['id-PEWORK-2']));
    expect(compare(base(), f).unknownReasons).toContain('malformed-row:PEWORK-2');
  });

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

  it('refuses a typed identity change during recheck', () => {
    const p = base();
    rowOf(p, 'PEWORK-2').id = 1;
    const recheck = clone(p);
    rowOf(recheck, 'PEWORK-2').id = '1';
    expect(compare(p, p, { recheck })).toMatchObject({
      verdict: 'unknown',
      unknownReasons: ['changed-during-preflight:PEWORK-2'],
    });
    expect(compare(p, p, { recheck: clone(p) }).verdict).toBe('unchanged');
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

  it('odd dependency values do not throw and fail closed as a malformed dependency (they are no longer coerced to strings)', () => {
    const f = fresh((s) => rowOf(s, 'PEWORK-1').dependencies.push(null, 42, {}));
    const d = compare(base(), f);
    expect(d.verdict).toBe('unknown');
    expect(d.unknownReasons).toEqual(['malformed-dependency:fresh:PEWORK-1']);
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

/**
 * PEWORK-306 review PEMSG-1292 (and PEWORK-335's finding, which the validator fixed but this module did not inherit):
 * a dependency token that is not a string must never be coerced and followed. `['PEWORK-11']` was read as PEWORK-11,
 * 42 equalled '42', so a malformed snapshot could be `unchanged` (or `changed` with no row named). It is `unknown`.
 */
describe('a dependency token that is not a string is never coerced', () => {
  const NESTED = ['PEWORK-11'];
  const eligible = (deps, now = NOW) =>
    snap([row('PEWORK-1', deps), row('PEWORK-11', [], 'Done'), row('PEWORK-9')], { now });
  const decide = (priorDeps, freshDeps, overrides = {}) => {
    const prior = eligible(priorDeps);
    let digest;
    try {
      digest = snapshotDigest(prior);
    } catch {
      digest = 'not-a-digest';
    }
    return compareDispatchSnapshots({
      code: 'PEWORK-1',
      expectedPriorDigest: digest,
      prior,
      fresh: eligible(freshDeps, LATER),
      ...overrides,
    });
  };
  const refused = (d, reasons) => {
    expect(d).toMatchObject({
      verdict: 'unknown',
      authority: 'none',
      freshEligible: false,
      priorDigest: null,
      freshDigest: null,
      rows: [],
    });
    expect(d.unknownReasons).toEqual(reasons);
  };

  it('present in BOTH snapshots (it used to read unchanged): unknown, naming each snapshot and the row', () => {
    refused(decide([NESTED], [NESTED]), ['malformed-dependency:fresh:PEWORK-1', 'malformed-dependency:prior:PEWORK-1']);
  });

  it('present only in the fresh snapshot (it used to read changed, with no row attributed): unknown', () => {
    refused(decide(['PEWORK-11'], [NESTED]), ['malformed-dependency:fresh:PEWORK-1']);
  });

  it('present only in the prior snapshot: unknown, even when the expected digest was taken from it', () => {
    refused(decide([NESTED], ['PEWORK-11']), ['malformed-dependency:prior:PEWORK-1']);
  });

  it('every non-string kind is refused: number, null, undefined, boolean, object, array, bigint, function, symbol', () => {
    for (const token of [
      42,
      0,
      null,
      undefined,
      true,
      {},
      { code: 'PEWORK-11' },
      [],
      [[]],
      10n,
      () => 'PEWORK-11',
      Symbol('x'),
    ]) {
      const d = decide(['PEWORK-11'], [token]);
      expect(d.verdict, String(typeof token)).toBe('unknown');
      expect(d.unknownReasons, String(typeof token)).toEqual(['malformed-dependency:fresh:PEWORK-1']);
    }
  });

  it('the number 42 does not equal the string "42": the number is refused instead of compared', () => {
    refused(decide(['42'], [42]), ['malformed-dependency:fresh:PEWORK-1']);
    refused(decide([42], ['42']), ['malformed-dependency:prior:PEWORK-1']);
  });

  it('an empty string token is a string and is left to the existing unknown-dependency rule', () => {
    const d = decide(['PEWORK-11'], ['']);
    expect(d.unknownReasons.some((r) => r.startsWith('malformed-dependency'))).toBe(false);
  });

  it('a malformed token in the recheck snapshot is refused too', () => {
    const f = eligible(['PEWORK-11'], LATER);
    const re = eligible([NESTED], '2026-12-13T10:06:00.000Z');
    refused(compare(eligible(['PEWORK-11']), f, { recheck: re }), ['malformed-dependency:recheck:PEWORK-1']);
  });

  it('a malformed token on a row OUTSIDE the closure still refuses: the snapshot as a whole is not trustworthy', () => {
    const prior = base();
    const f = fresh((s) => (rowOf(s, 'PEWORK-9').dependencies = [NESTED]));
    refused(compare(prior, f), ['malformed-dependency:fresh:PEWORK-9']);
  });

  it('a hole in a sparse array is not a string, and a huge sparse array costs nothing to refuse', () => {
    const holes = new Array(4_294_967_295);
    const started = performance.now();
    const d = decide(['PEWORK-11'], holes);
    expect(performance.now() - started).toBeLessThan(10_000);
    refused(d, ['malformed-dependency:fresh:PEWORK-1']);
    // a small hole too
    const small = ['PEWORK-11', , 'PEWORK-9']; // eslint-disable-line no-sparse-arrays
    refused(decide(['PEWORK-11'], small), ['malformed-dependency:fresh:PEWORK-1']);
  });

  it('a hostile getter or revoked proxy is a refusal, never a throw', () => {
    const hostileRow = {
      ...row('PEWORK-1'),
      get dependencies() {
        throw new Error('boom');
      },
    };
    const { proxy, revoke } = Proxy.revocable([], {});
    revoke();
    for (const bad of [hostileRow, { ...row('PEWORK-1'), dependencies: proxy }]) {
      const prior = eligible(['PEWORK-11']);
      const d = compareDispatchSnapshots({
        code: 'PEWORK-1',
        expectedPriorDigest: snapshotDigest(prior),
        prior,
        fresh: snap([bad, row('PEWORK-11', [], 'Done')], { now: LATER }),
      });
      expect(d.verdict).toBe('unknown');
      expect(d.freshEligible).toBe(false);
      expect(d.unknownReasons).toEqual(['malformed-dependency:fresh:unreadable']);
    }
  });

  it('many malformed rows give a bounded reason list, and the count is not lost', () => {
    const rows = Array.from({ length: 100 }, (_, i) => row(`PEWORK-${i + 100}`, [i]));
    const reasons = malformedDependencyReasons(snap(rows), 'fresh');
    expect(reasons.length).toBe(21);
    expect(reasons[20]).toBe('malformed-dependency:fresh:+80 more');
    expect(reasons[0]).toBe('malformed-dependency:fresh:PEWORK-100');
  });

  it('a row without a usable code is named by its position', () => {
    expect(
      malformedDependencyReasons(snap([{ dependencies: [1] }, null, row('PEWORK-1', ['PEWORK-2'])]), 'prior')
    ).toEqual(['malformed-dependency:prior:row#0']);
  });

  it('valid string dependencies, reordered or duplicated, are untouched by the new check', () => {
    expect(malformedDependencyReasons(base(), 'prior')).toEqual([]);
    expect(decide(['PEWORK-11', 'PEWORK-11'], ['PEWORK-11']).verdict).toBe('unchanged');
  });

  it('does not modify its input', () => {
    const prior = eligible(['PEWORK-11']);
    const f = eligible([NESTED], LATER);
    const before = JSON.stringify([prior, f]);
    compareDispatchSnapshots({ code: 'PEWORK-1', expectedPriorDigest: snapshotDigest(prior), prior, fresh: f });
    expect(JSON.stringify([prior, f])).toBe(before);
  });

  it('negative control: coercing the token (the old behaviour) would have said unchanged', () => {
    const coerced = eligible(['PEWORK-11']);
    const d = compareDispatchSnapshots({
      code: 'PEWORK-1',
      expectedPriorDigest: snapshotDigest(coerced),
      prior: coerced,
      fresh: eligible(['PEWORK-11'], LATER),
    });
    expect(d.verdict).toBe('unchanged'); // the same shape with a real string is fine; only the non-string differs
    expect(decide([NESTED], [NESTED]).verdict).not.toBe('unchanged');
  });
});

/** Findings of the independent paid review of 0e711cc50 (all reproduced before being fixed). */
describe('review of the token check: bypass, valid extras, order, live objects, huge lists', () => {
  const eligible = (deps, now = NOW, other = []) =>
    snap([row('PEWORK-1', deps), row('PEWORK-11', [], 'Done'), row('PEWORK-9', other)], { now });
  const decide = (priorDeps, freshDeps, overrides = {}) => {
    const prior = eligible(priorDeps);
    return compareDispatchSnapshots({
      code: 'PEWORK-1',
      expectedPriorDigest: snapshotDigest(prior),
      prior,
      fresh: eligible(freshDeps, LATER),
      ...overrides,
    });
  };
  /** A hole PLUS one extra enumerable property: the key count equals the length, which fooled a total-key-count test. */
  const holeWithExtra = () => {
    const a = ['PEWORK-11', ,]; // eslint-disable-line no-sparse-arrays
    a.length = 2;
    a.x = 'y';
    return a;
  };
  /** A nested-array token on a NON-enumerable index plus one extra enumerable property: invisible to Object.keys. */
  const hiddenToken = () => {
    const a = ['PEWORK-11'];
    Object.defineProperty(a, '1', { value: ['PEWORK-11'], enumerable: false });
    a.x = 'y';
    return a;
  };

  it('a hole or a non-enumerable index cannot be hidden behind an extra property (it used to read unchanged)', () => {
    for (const make of [holeWithExtra, hiddenToken]) {
      expect(malformedDependencyReasons(eligible(make()), 'fresh')).toEqual(['malformed-dependency:fresh:PEWORK-1']);
      const d = decide(make(), make());
      expect(d.verdict).toBe('unknown');
      expect(d.unknownReasons).toEqual(['malformed-dependency:fresh:PEWORK-1', 'malformed-dependency:prior:PEWORK-1']);
      expect(d.freshEligible).toBe(false);
      // outside the closure, and in the recheck snapshot only
      const outside = compareDispatchSnapshots({
        code: 'PEWORK-1',
        expectedPriorDigest: snapshotDigest(eligible(['PEWORK-11'])),
        prior: eligible(['PEWORK-11']),
        fresh: eligible(['PEWORK-11'], LATER),
        recheck: eligible(['PEWORK-11'], '2026-12-13T10:06:00.000Z', make()),
      });
      expect(outside.verdict).toBe('unknown');
      expect(outside.unknownReasons).toEqual(['malformed-dependency:recheck:PEWORK-9']);
    }
  });

  it('a VALID string-only list is not refused for carrying extra non-index properties (a regex exec result does)', () => {
    const exec = /(PEWORK-11)/.exec('PEWORK-11'); // ['PEWORK-11', 'PEWORK-11'] with index, input, groups
    expect(Object.keys(exec)).toEqual(expect.arrayContaining(['0', '1', 'index', 'input']));
    expect(malformedDependencyReasons(eligible(exec), 'prior')).toEqual([]);
    expect(decide(exec, exec).verdict).toBe('unchanged');
    const tagged = ['PEWORK-11'];
    tagged.index = 5; // a non-string extra property is not a token
    expect(malformedDependencyReasons(eligible(tagged), 'prior')).toEqual([]);
    // but a bad token AT AN INDEX is still refused next to those extras
    const bad = /(PEWORK-11)/.exec('PEWORK-11');
    bad[1] = 7;
    expect(malformedDependencyReasons(eligible(bad), 'prior')).toEqual(['malformed-dependency:prior:PEWORK-1']);
  });

  it('an extra non-index property on the rows array is not a row: a bad row hidden there is ignored, as the validator ignores it', () => {
    const f = eligible(['PEWORK-11'], LATER);
    f.rows.foo = row('PEWORK-77', [['PEWORK-11']]);
    expect(malformedDependencyReasons(f, 'fresh')).toEqual([]);
    expect(decide(['PEWORK-11'], ['PEWORK-11'], { fresh: f }).verdict).toBe('unchanged');
    // the same row as a real member of the list is refused
    const g = eligible(['PEWORK-11'], LATER);
    g.rows.push(row('PEWORK-77', [['PEWORK-11']]));
    expect(malformedDependencyReasons(g, 'fresh')).toEqual(['malformed-dependency:fresh:PEWORK-77']);
  });

  it('the reasons do not depend on the order of the rows', () => {
    const rows = Array.from({ length: 25 }, (_, i) => row(`PEWORK-${100 + i}`, [i]));
    const forward = malformedDependencyReasons(snap(rows), 'fresh');
    const backward = malformedDependencyReasons(snap([...rows].reverse()), 'fresh');
    const shuffled = malformedDependencyReasons(snap([...rows].sort((a, b) => (a.code < b.code ? 1 : -1))), 'fresh');
    expect(backward).toEqual(forward);
    expect(shuffled).toEqual(forward);
    expect(forward).toHaveLength(21);
    expect(forward[0]).toBe('malformed-dependency:fresh:PEWORK-100');
    expect(forward[19]).toBe('malformed-dependency:fresh:PEWORK-119');
    expect(forward[20]).toBe('malformed-dependency:fresh:+5 more');
  });

  it('a live object that answers differently the second time is judged on ONE copy, read exactly twice and never again', () => {
    for (let flipAfter = 0; flipAfter <= 6; flipAfter++) {
      let reads = 0;
      const live = ['PEWORK-11'];
      Object.defineProperty(live, '0', {
        enumerable: true,
        get() {
          reads++;
          return reads <= flipAfter ? 'PEWORK-11' : ['PEWORK-11'];
        },
      });
      const d = decide(['PEWORK-11'], live);
      const label = `flip after ${flipAfter} reads`;
      if (flipAfter < 2) {
        // the scan or the copy saw the nested array: refused
        expect(d.verdict, label).toBe('unknown');
        expect(d.unknownReasons, label).toEqual(['malformed-dependency:fresh:PEWORK-1']);
      } else {
        // the scan and the copy both saw the string, and nothing reads the live object after the copy was taken
        expect(d.verdict, label).toBe('unchanged');
        expect(reads, label).toBe(2);
      }
    }
  });

  it('a rows getter that flips after the scan cannot swap the rows that are judged', () => {
    for (const flipAfter of [0, 1, 2, 3]) {
      let reads = 0;
      const good = eligible(['PEWORK-11'], LATER);
      const bad = eligible([['PEWORK-11']], LATER);
      const live = {
        now: LATER,
        get rows() {
          reads++;
          return reads <= flipAfter ? good.rows : bad.rows;
        },
      };
      const prior = eligible(['PEWORK-11']);
      const d = compareDispatchSnapshots({
        code: 'PEWORK-1',
        expectedPriorDigest: snapshotDigest(prior),
        prior,
        fresh: live,
      });
      if (flipAfter < 2) expect(d.verdict, `flip ${flipAfter}`).toBe('unknown');
      else {
        expect(d.verdict, `flip ${flipAfter}`).toBe('unchanged');
        expect(reads, `flip ${flipAfter}`).toBe(2);
      }
    }
  });

  it('a snapshot that cannot be copied (a function in an unrelated field) is refused, not read live', () => {
    const f = eligible(['PEWORK-11'], LATER);
    f.rows[2].evidence = () => 'x';
    const d = decide(['PEWORK-11'], ['PEWORK-11'], { fresh: f });
    expect(d.verdict).toBe('unknown');
    expect(d.unknownReasons).toEqual(['malformed-snapshot:fresh']);
  });

  it('an absurdly large dependency list is unknown, never an exception (it used to exhaust the call stack)', () => {
    const huge = Array.from({ length: 400_000 }, (_, i) => `PEWORK-X${i}`);
    let d;
    expect(() => (d = decide(['PEWORK-11'], huge))).not.toThrow();
    expect(d.verdict).toBe('unknown');
    expect(d.authority).toBe('none');
    expect(d.freshEligible).toBe(false);
  });

  it('a failure inside the comparison is an unknown with an internal-error reason, not a throw', () => {
    // An options object whose getter throws is the place an internal failure can be forced deterministically (a code that
    // cannot be converted to a string is an invalid argument, see the independent review below).
    const hostile = {
      get verifiedDispositionFingerprints() {
        throw new Error('boom');
      },
    };
    const f = fresh(() => {});
    const d = compareDispatchSnapshots(
      { code: 'PEWORK-1', expectedPriorDigest: snapshotDigest(base()), prior: base(), fresh: f },
      hostile
    );
    expect(d.verdict).toBe('unknown');
    expect(d.unknownReasons).toEqual(['internal-error:Error']);
    expect(d.code).toBe('PEWORK-1');
    // The code in the answer is still printable when it is the code that is hostile.
    const hostileCode = {
      toString: () => {
        throw new Error('boom');
      },
    };
    expect(
      compareDispatchSnapshots({ code: hostileCode, expectedPriorDigest: 'x', prior: base(), fresh: base() })
        .unknownReasons
    ).toEqual(['invalid-arguments:code']);
  });
});

/** Boundaries the review found unpinned (mutation survivors in PEMSG-1292). */
describe('clock and lease boundaries are pinned', () => {
  it('a fresh clock equal to the prior clock is accepted, and so is a recheck equal to the fresh clock', () => {
    const p = base();
    const sameClock = fresh(() => {}, { now: NOW });
    expect(compare(p, sameClock).verdict).toBe('unchanged');
    const f = fresh(() => {});
    expect(compare(p, f, { recheck: clone(f) }).verdict).toBe('unchanged');
  });

  it('the date fields: hour 24, minute 60 and second 60 are not instants; the last valid second is', () => {
    for (const bad of [
      '2026-12-13T24:00:00Z',
      '2026-12-13T10:60:00Z',
      '2026-12-13T10:00:60Z',
      '2026-12-13T10:00:00+24:00',
    ]) {
      expect(Number.isNaN(strictInstant(bad)), bad).toBe(true);
    }
    for (const good of ['2026-12-13T23:59:59Z', '2026-12-13T00:00:00Z', '2026-12-13T10:59:00.999Z']) {
      expect(Number.isNaN(strictInstant(good)), good).toBe(false);
    }
    // and a snapshot whose own clock is not an instant is refused by the validator before any comparison
    const f = fresh(() => {}, { now: '2026-12-13T10:00:60Z' });
    expect(compare(base(), f).verdict).toBe('unknown');
    expect(compare(base(), f).unknownReasons).toEqual(['malformed-snapshot:fresh']);
  });

  it('a lease exactly equal to the fresh clock is treated as expired; one millisecond later is not', () => {
    // The King function release_expired_leases treats a lease as expired only when claimed_until < now(), so at this exact
    // instant the guard says `unknown` where King still counts the lease live: the safe direction (it can only withhold a
    // dispatch), and one millisecond wide. Pinned so that a change either way is a decision, not an accident.
    const at = (lease) =>
      compare(
        base(),
        fresh((s) => Object.assign(rowOf(s, 'PEWORK-2'), { state: 'In progress', claimedUntil: lease }))
      );
    expect(at(LATER).unknownReasons).toEqual(['attempt-expired:PEWORK-2']);
    expect(at('2026-12-13T10:05:00.001Z').unknownReasons).not.toContain('attempt-expired:PEWORK-2');
  });
});

describe('prior-attempt disposition preflight', () => {
  it('lists evidenceComplete before priorAttemptDisposition when both change on one row', () => {
    const prior = snap([
      row('PEWORK-1', [], 'Proposed', {
        attempt: 1,
        evidenceComplete: true,
        priorAttemptDisposition: {
          source: 'king-work-item-event',
          code: 'PEWORK-1',
          workItemId: 'id-PEWORK-1',
          attempt: 1,
          kind: 'released',
          eventId: 42,
          event: 'state_change',
          fromState: 'In progress',
          toState: 'Proposed',
          fromOwner: '11111111-1111-4111-8111-111111111111',
          toOwner: null,
          actorAgentId: '11111111-1111-4111-8111-111111111111',
          dispositionRef: 'PEMSG-123',
        },
      }),
    ]);
    const fresh = clone(prior);
    fresh.rows[0].evidenceComplete = false;
    fresh.rows[0].priorAttemptDisposition.eventId = 43;
    const delta = compareDispatchSnapshots(
      { code: 'PEWORK-1', expectedPriorDigest: snapshotDigest(prior), prior, fresh },
      {
        verifiedDispositionFingerprints: new Set([dispositionFingerprint(prior.rows[0].priorAttemptDisposition)]),
        priorVerifiedDispositionFingerprints: new Set([dispositionFingerprint(prior.rows[0].priorAttemptDisposition)]),
      }
    );
    expect(delta.rows[0].changes.map((c) => c.field)).toEqual(['evidenceComplete', 'priorAttemptDisposition']);
  });

  it('reports receipt-only changes and refuses drift on recheck', () => {
    const prior = snap([
      row('PEWORK-1', [], 'Proposed', {
        attempt: 1,
        priorAttemptDisposition: {
          source: 'king-work-item-event',
          code: 'PEWORK-1',
          workItemId: 'id-PEWORK-1',
          attempt: 1,
          kind: 'released',
          eventId: 42,
          event: 'state_change',
          fromState: 'In progress',
          toState: 'Proposed',
          fromOwner: '11111111-1111-4111-8111-111111111111',
          toOwner: null,
          actorAgentId: '11111111-1111-4111-8111-111111111111',
          dispositionRef: 'PEMSG-123',
        },
      }),
    ]);
    const fresh = clone(prior);
    fresh.rows[0].priorAttemptDisposition.eventId = 43;
    const options = {
      verifiedDispositionFingerprints: new Set([dispositionFingerprint(prior.rows[0].priorAttemptDisposition)]),
      priorVerifiedDispositionFingerprints: new Set([dispositionFingerprint(prior.rows[0].priorAttemptDisposition)]),
    };
    const delta = compareDispatchSnapshots(
      {
        code: 'PEWORK-1',
        expectedPriorDigest: snapshotDigest(prior),
        prior,
        fresh,
      },
      options
    );
    expect(delta.rows[0].changes.map((c) => c.field)).toContain('priorAttemptDisposition');
    expect(delta.eligibility.prior.eligible).toBe(true);
    expect(delta.eligibility.fresh.eligible).toBe(false);
    const recheck = clone(fresh);
    recheck.rows[0].priorAttemptDisposition.eventId = 44;
    const checked = compareDispatchSnapshots(
      {
        code: 'PEWORK-1',
        expectedPriorDigest: snapshotDigest(prior),
        prior,
        fresh,
        recheck,
      },
      options
    );
    expect(checked.verdict).toBe('unknown');
    expect(checked.unknownReasons.join(' ')).toContain('changed-during-preflight');
  });
});

describe('evidence completeness in the relevant closure', () => {
  const record =
    'Exact source https://github.com/Bohdanus/ph/blob/0123456789abcdef0123456789abcdef01234567/src/example.ts ; static source reasoning; no test execution in this planning pass.';
  const withEvidence = () => {
    const s = base();
    Object.assign(rowOf(s, 'PEWORK-1'), { evidence: record, evidenceComplete: true });
    Object.assign(rowOf(s, 'PEWORK-2'), { evidence: 'source notes', evidenceComplete: true });
    return s;
  };

  it('reports a target completeness-only change and the resulting eligibility change', () => {
    const prior = withEvidence();
    const next = clone(prior);
    next.now = LATER;
    rowOf(next, 'PEWORK-1').evidenceComplete = false;
    const d = compare(prior, next);
    expect(d.verdict).toBe('changed');
    expect(rowOf(d, 'PEWORK-1').changes).toEqual([{ field: 'evidenceComplete', before: true, after: false }]);
    expect(d.eligibility.prior.eligible).toBe(true);
    expect(d.eligibility.fresh.eligible).toBe(false);
  });

  it('lists evidence before evidenceComplete when both change, and prints the completeness change in the summary', () => {
    const prior = withEvidence();
    const next = clone(prior);
    next.now = LATER;
    rowOf(next, 'PEWORK-1').evidence = `${record} (edited)`;
    rowOf(next, 'PEWORK-1').evidenceComplete = false;
    const d = compare(prior, next);
    expect(rowOf(d, 'PEWORK-1').changes.map((change) => change.field)).toEqual(['evidence', 'evidenceComplete']);
    expect(summarizeDelta(d)).toContain('evidenceComplete true->false');
  });

  it('reports a dependency completeness change even when target eligibility is unchanged', () => {
    const prior = withEvidence();
    const next = clone(prior);
    next.now = LATER;
    rowOf(next, 'PEWORK-2').evidenceComplete = false;
    const d = compare(prior, next);
    expect(d.verdict).toBe('changed');
    expect(rowOf(d, 'PEWORK-2')).toEqual({
      code: 'PEWORK-2',
      role: 'dependency',
      changes: [{ field: 'evidenceComplete', before: true, after: false }],
    });
    expect(d.eligibility.changed).toBe(false);
  });

  it('refuses a completeness-only recheck change in a dependency', () => {
    const prior = withEvidence();
    const next = clone(prior);
    next.now = LATER;
    const recheck = clone(next);
    delete rowOf(recheck, 'PEWORK-2').evidenceComplete;
    const d = compare(prior, next, { recheck });
    expect(d.verdict).toBe('unknown');
    expect(d.unknownReasons).toContain('changed-during-preflight:PEWORK-2');
  });

  it('preserves true and false, treats non-booleans as unknown, and ignores unrelated rows', () => {
    const prior = withEvidence();
    delete rowOf(prior, 'PEWORK-2').evidenceComplete;
    const next = clone(prior);
    next.now = LATER;
    rowOf(next, 'PEWORK-2').evidenceComplete = 'true';
    rowOf(next, 'PEWORK-9').evidenceComplete = false;
    next.rows.reverse();
    expect(compare(prior, next).verdict).toBe('unchanged');
    rowOf(next, 'PEWORK-2').evidenceComplete = false;
    expect(rowOf(compare(prior, next), 'PEWORK-2').changes).toEqual([
      { field: 'evidenceComplete', before: null, after: false },
    ]);
  });
});

describe('fail-closed branches and stated boundaries (independent review of PEWORK-306)', () => {
  it('a recheck whose clock is not a strict instant is unknown on its own account, whatever the rows say', () => {
    // A zone-less clock is read in the process time zone by Date.parse, so the lease and ordering checks that are guarded
    // by "the clock is usable" would silently skip. The refusal has to come from the recheck's own clock.
    const f = fresh(() => {});
    for (const now of ['2026-12-13T10:06:00.000', '2026-12-13 10:06:00Z']) {
      const d = compare(base(), f, { recheck: { ...clone(f), now } });
      expect(d.verdict, now).toBe('unknown');
      expect(d.unknownReasons, now).toEqual(['recheck:malformed-now']);
    }
    // A clock the validator itself rejects is refused earlier, as a malformed snapshot.
    expect(compare(base(), f, { recheck: { ...clone(f), now: 'later' } }).unknownReasons).toEqual([
      'malformed-snapshot:recheck',
    ]);
    // And the same clock on the fresh snapshot is its own, differently named refusal.
    expect(
      compare(
        base(),
        fresh(() => {}, { now: '2026-12-13T10:06:00.000' })
      ).unknownReasons
    ).toEqual(['malformed-now:fresh']);
  });

  it('an edge kind that is not one of the known kinds gates like a hard edge, in the closure and in the diff', () => {
    const classification = { 'PEWORK-1>PEWORK-2': 'bogus' };
    const p = { ...base(), classification };
    const f = fresh((s) => (rowOf(s, 'PEWORK-2').state = 'Proposed'), { classification });
    const d = compare(p, f);
    expect(d.closure.fresh).toEqual(['PEWORK-1', 'PEWORK-2', 'PEWORK-3']);
    expect(d.verdict).toBe('changed');
    expect(d.rows.map((r) => [r.code, r.role])).toEqual([['PEWORK-2', 'dependency']]);
    // A bogus kind and a hard kind are the same edge: swapping one for the other is no change.
    expect(
      compare(
        p,
        fresh(() => {}, { classification: { 'PEWORK-1>PEWORK-2': 'hard' } })
      ).verdict
    ).toBe('unchanged');
  });

  it('a decision edge gates: its target is in the closure and a change to it is reported', () => {
    const classification = { 'PEWORK-1>PEWORK-3': 'decision' };
    const p = { ...base(), classification };
    const f = fresh((s) => (rowOf(s, 'PEWORK-3').state = 'Proposed'), { classification });
    const d = compare(p, f);
    expect(d.closure.prior).toEqual(['PEWORK-1', 'PEWORK-2', 'PEWORK-3']);
    expect(rowOf(d, 'PEWORK-3').changes).toEqual([{ field: 'state', before: 'Done', after: 'Proposed' }]);
  });

  it('a NEW hard cycle among rows OUTSIDE the closure is not a change', () => {
    const p = snap([...base().rows, row('PEWORK-7', ['PEWORK-8']), row('PEWORK-8')]);
    const f = clone(p);
    f.now = LATER;
    rowOf(f, 'PEWORK-8').dependencies.push('PEWORK-7');
    expect(compare(p, f)).toMatchObject({ verdict: 'unchanged', newHardCycles: [], rows: [] });
    // The same cycle through a row of the closure is a change (the neighbouring test pins that it is reported).
    const inside = clone(p);
    inside.now = LATER;
    rowOf(inside, 'PEWORK-3').dependencies.push('PEWORK-1');
    expect(compare(p, inside).newHardCycles.length).toBeGreaterThan(0);
  });

  it('Review rows are exempt from the lease checks, like Done rows: an expired or malformed lease on one is no refusal', () => {
    for (const lease of ['2020-01-01T00:00:00Z', 'soon']) {
      const prerequisite = compare(
        base(),
        fresh((s) => Object.assign(rowOf(s, 'PEWORK-2'), { state: 'Review', claimedUntil: lease }))
      );
      expect(prerequisite.unknownReasons, lease).toEqual([]);
      expect(prerequisite.verdict, lease).toBe('changed');
      const target = compare(
        base(),
        fresh((s) => Object.assign(rowOf(s, 'PEWORK-1'), { state: 'Review', claimedUntil: lease }))
      );
      expect(target.unknownReasons, lease).toEqual([]);
    }
    // While the same lease on an In progress row is refused: the exemption is the state, not the lease.
    const working = compare(
      base(),
      fresh((s) => Object.assign(rowOf(s, 'PEWORK-2'), { state: 'In progress', claimedUntil: '2020-01-01T00:00:00Z' }))
    );
    expect(working.unknownReasons).toEqual(['attempt-expired:PEWORK-2']);
  });

  it('a row present in only one snapshot is a presence change, in both directions', () => {
    const without = snap([row('PEWORK-1', ['PEWORK-2']), row('PEWORK-2', [], 'Done')]);
    const withThird = clone(base());
    withThird.now = LATER;
    const added = compare(without, withThird);
    expect(rowOf(added, 'PEWORK-3').changes).toEqual([{ field: 'presence', before: 'absent', after: 'present' }]);
    expect(rowOf(added, 'PEWORK-1').changes).toEqual([
      { field: 'dependencies', added: ['PEWORK-3(hard)'], removed: [] },
    ]);
    // The other way: the prerequisite row vanished while PEWORK-1 still names it, which is unknown, with the diff kept.
    const gone = compare(base(), { ...clone(without), now: LATER, rows: [...clone(without).rows] });
    expect(rowOf(gone, 'PEWORK-3').changes).toEqual([{ field: 'presence', before: 'present', after: 'absent' }]);
  });

  it('partial receipts: the order of acceptedBy is not a change, a different set is', () => {
    const receipts = (acceptedBy) => [{ code: 'PEWORK-3', slice: 's1', acceptedBy }];
    const p = { ...base(), partialReceipts: receipts(['PEWORK-1', 'PEWORK-9']) };
    expect(
      compare(
        p,
        fresh(() => {}, { partialReceipts: receipts(['PEWORK-9', 'PEWORK-1']) })
      ).verdict
    ).toBe('unchanged');
    const other = compare(
      p,
      fresh(() => {}, { partialReceipts: receipts(['PEWORK-1']) })
    );
    expect(rowOf(other, 'PEWORK-3').changes).toEqual([
      { field: 'receipts', before: ['s1|PEWORK-1,PEWORK-9'], after: ['s1|PEWORK-1'] },
    ]);
  });

  it('the summary names a new hard cycle and a changed eligibility on lines of their own', () => {
    const d = compare(
      base(),
      fresh((s) => rowOf(s, 'PEWORK-2').dependencies.push('PEWORK-1'))
    );
    const lines = summarizeDelta(d).split('\n');
    expect(lines).toContain('  new hard cycle: PEWORK-1,PEWORK-2');
    expect(lines.some((line) => line.startsWith('  eligible true->false'))).toBe(true);
  });

  it('a code that is not a string, even one with no toString, is an invalid argument and never an exception', () => {
    const f = fresh(() => {});
    for (const code of [
      Object.create(null),
      Symbol('x'),
      { toString: null },
      {
        toString: () => {
          throw new Error('boom');
        },
      },
      42,
      null,
    ]) {
      let d;
      expect(() => {
        d = compareDispatchSnapshots({ code, expectedPriorDigest: snapshotDigest(base()), prior: base(), fresh: f });
      }).not.toThrow();
      expect(d.verdict).toBe('unknown');
      expect(d.unknownReasons).toEqual(['invalid-arguments:code']);
      expect(typeof d.code).toBe('string');
    }
  });
});

describe('the summary is one line per entry, whatever the board text holds (independent review of PEWORK-306)', () => {
  const BREAKS = ['\n', '\r\n', '\r', '\u2028', '\u2029', '\u0085', '\v', '\f', '\u0000'];
  /** What a line-based reader (any of these separators) would see as lines. */
  const physicalLines = (text) => text.split(/\r\n|[\n\r\u2028\u2029\u0085\v\f\u0000]/);

  it.each(BREAKS)('a dependency token holding %j cannot start a verdict line of its own (unknown result)', (brk) => {
    const dependency = `legacy${brk}PEWORK-1: unchanged`;
    const p = snap([row('PEWORK-1', [dependency])]);
    const d = compare(p, { ...clone(p), now: LATER });
    expect(d.verdict).toBe('unknown');
    const text = summarizeDelta(d);
    expect(physicalLines(text)).toEqual([text]);
    expect(text.startsWith('PEWORK-1: unknown [unknown-dependency:PEWORK-1>legacy')).toBe(true);
    expect(physicalLines(text).some((line) => line === 'PEWORK-1: unchanged')).toBe(false);
  });

  it.each(BREAKS)('an owner holding %j cannot forge an unchanged line below a changed verdict', (brk) => {
    const p = snap([row('PEWORK-1', [], 'Proposed', { ownerAgentId: 'x' })]);
    const f = { ...clone(p), now: LATER };
    f.rows[0].ownerAgentId = `x${brk}PEWORK-1: unchanged`;
    const d = compare(p, f);
    expect(d.verdict).toBe('changed');
    const text = summarizeDelta(d);
    const lines = physicalLines(text);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('PEWORK-1: changed');
    expect(lines[1].startsWith('  PEWORK-1 (target): owner x->x')).toBe(true);
  });

  it('writes the escapes in a readable form, leaves ordinary text alone, and is deterministic', () => {
    const p = snap([row('PEWORK-1', [], 'Proposed', { ownerAgentId: 'a' })]);
    const f = { ...clone(p), now: LATER };
    f.rows[0].ownerAgentId = 'line one\nline two\ttabbed\u2028sep\u0001';
    const text = summarizeDelta(compare(p, f));
    expect(text).toBe(
      ['PEWORK-1: changed', '  PEWORK-1 (target): owner a->line one\\nline two\\ttabbed\\u2028sep\\u0001'].join('\n')
    );
    expect(summarizeDelta(compare(p, f))).toBe(text);
  });

  it('a code with a line break is escaped too', () => {
    const code = 'PEWORK-1\nPEWORK-2: unchanged';
    const p = snap([row(code)]);
    const text = summarizeDelta(
      compareDispatchSnapshots({
        code,
        expectedPriorDigest: snapshotDigest(p),
        prior: p,
        fresh: { ...clone(p), now: LATER },
      })
    );
    expect(physicalLines(text)).toEqual([text]);
    expect(text).toBe('PEWORK-1\\nPEWORK-2: unchanged: unchanged');
  });
});

describe('verification context of each phase (PEWORK-1312)', () => {
  const agent = '11111111-1111-4111-8111-111111111111';
  const receipt = {
    source: 'king-work-item-event',
    code: 'PEWORK-1',
    workItemId: 'id-PEWORK-1',
    attempt: 1,
    kind: 'released',
    eventId: 42,
    event: 'state_change',
    fromState: 'In progress',
    toState: 'Proposed',
    fromOwner: agent,
    toOwner: null,
    actorAgentId: agent,
    dispositionRef: 'PEMSG-123',
  };
  const fp = dispositionFingerprint(receipt);
  const other = 'b'.repeat(64);
  const recycled = (now = NOW) =>
    snap([row('PEWORK-1', [], 'Proposed', { attempt: 1, priorAttemptDisposition: receipt }), row('PEWORK-9')], { now });
  const decisionOf = (trusted) =>
    validateDispatch(recycled(), { verifiedDispositionFingerprints: trusted }).decision.digest;
  const run = ({ prior, fresh: now, recheck, ...input } = {}) =>
    compareDispatchSnapshots(
      {
        code: 'PEWORK-1',
        expectedPriorDigest: snapshotDigest(recycled()),
        prior: recycled(),
        fresh: recycled(LATER),
        ...input,
      },
      {
        verifiedDispositionFingerprints: now,
        priorVerifiedDispositionFingerprints: prior,
        recheckVerifiedDispositionFingerprints: recheck,
      }
    );
  const trust = (...list) => new Set(list);

  it('verified -> unverified on the same rows is a change and is named as revoked', () => {
    const d = run({ prior: trust(fp), fresh: trust(), expectedPriorDecisionDigest: decisionOf(trust(fp)) });
    expect(d).toMatchObject({ verdict: 'changed', rows: [], freshEligible: false, authority: 'none' });
    expect(d.eligibility).toMatchObject({ prior: { eligible: true }, fresh: { eligible: false }, changed: true });
    expect(d.verification).toMatchObject({ basis: 'prior-decision', added: [], revoked: [fp] });
    expect(d.verification.priorDecisionDigest).toBe(decisionOf(trust(fp)));
    expect(summarizeDelta(d)).toContain('  verification: +0 -1');
  });

  it('unverified -> verified on the same rows is a change and is named as added', () => {
    const d = run({ prior: trust(), fresh: trust(fp), expectedPriorDecisionDigest: decisionOf(trust()) });
    expect(d).toMatchObject({ verdict: 'changed', rows: [], freshEligible: true });
    expect(d.eligibility.prior.eligible).toBe(false);
    expect(d.verification).toMatchObject({ added: [fp], revoked: [] });
  });

  it('the same trust, in any order, is unchanged; trust for another card alone is listed but changes nothing', () => {
    const kept = run({
      prior: trust(fp, other),
      fresh: trust(other, fp),
      expectedPriorDecisionDigest: decisionOf(trust(other, fp)),
    });
    expect(kept).toMatchObject({ verdict: 'unchanged', freshEligible: true });
    expect(kept.verification).toMatchObject({ added: [], revoked: [] });
    const unrelated = run({ prior: trust(fp), fresh: trust(fp, other) });
    expect(unrelated).toMatchObject({ verdict: 'unchanged', verification: { basis: 'prior-context', added: [other] } });
  });

  it('a prior decision that does not reproduce, or comes without its context, is unknown', () => {
    const wrong = run({ prior: trust(), fresh: trust(fp), expectedPriorDecisionDigest: decisionOf(trust(fp)) });
    expect(wrong).toMatchObject({ verdict: 'unknown', freshEligible: false });
    expect(wrong.unknownReasons).toEqual(['prior-decision-mismatch']);
    const missing = run({ fresh: trust(fp), expectedPriorDecisionDigest: decisionOf(trust(fp)) });
    expect(missing).toMatchObject({ verdict: 'unknown', unknownReasons: ['prior-verification-not-supplied'] });
    expect(run({ prior: trust(fp), expectedPriorDecisionDigest: 7 }).unknownReasons).toEqual([
      'invalid-arguments:expectedPriorDecisionDigest',
    ]);
  });

  it('current trust is never applied to the prior: without the prior context a trust-dependent card is unknown', () => {
    for (const now of [trust(fp), trust()]) {
      const d = run({ fresh: now });
      expect(d).toMatchObject({ verdict: 'unknown', freshEligible: false });
      expect(d.unknownReasons).toEqual(['prior-verification-not-supplied']);
      expect(d.verification).toMatchObject({
        basis: 'snapshot-only',
        priorDecisionDigest: null,
        added: null,
        revoked: null,
      });
    }
    // A card that does not depend on trust is still compared, and the answer says it is snapshot-only.
    const plain = compareDispatchSnapshots(
      { code: 'PEWORK-9', expectedPriorDigest: snapshotDigest(recycled()), prior: recycled(), fresh: recycled(LATER) },
      { verifiedDispositionFingerprints: trust(fp) }
    );
    expect(plain).toMatchObject({
      verdict: 'unchanged',
      freshEligible: true,
      verification: { basis: 'snapshot-only' },
    });
  });

  it('the raw snapshot-only call without any trust keeps its answer and is labelled as such', () => {
    const d = run();
    expect(d).toMatchObject({ verdict: 'unchanged', freshEligible: false, verification: { basis: 'snapshot-only' } });
    expect(d.freshDigest).toBe(snapshotDigest(recycled(LATER)));
  });

  it('trust that changes between fresh and recheck is unknown, in both directions; the same trust is not', () => {
    const recheck = (freshTrust, recheckTrust) =>
      compareDispatchSnapshots(
        {
          code: 'PEWORK-1',
          expectedPriorDigest: snapshotDigest(recycled()),
          prior: recycled(),
          fresh: recycled(LATER),
          recheck: recycled(LATER),
        },
        {
          verifiedDispositionFingerprints: freshTrust,
          priorVerifiedDispositionFingerprints: trust(fp),
          recheckVerifiedDispositionFingerprints: recheckTrust,
        }
      );
    for (const d of [recheck(trust(fp), trust()), recheck(trust(), trust(fp))]) {
      expect(d).toMatchObject({ verdict: 'unknown', freshEligible: false });
      expect(d.unknownReasons).toEqual([
        'changed-during-preflight:eligibility',
        'changed-during-preflight:verification',
      ]);
    }
    expect(recheck(trust(fp), trust(fp)).verdict).toBe('unchanged');
    expect(recheck(trust(fp), undefined).verdict).toBe('unchanged');
  });

  it('a prior or recheck context that is not a Set is refused, never read as absent', () => {
    expect(run({ prior: [fp], fresh: trust(fp) }).unknownReasons).toEqual([
      'invalid-arguments:priorVerifiedDispositionFingerprints',
    ]);
    expect(run({ prior: trust(fp), fresh: trust(fp), recheck: null }).unknownReasons).toEqual([
      'invalid-arguments:recheckVerifiedDispositionFingerprints',
    ]);
  });

  it('a fingerprint asserted inside a snapshot is not trust', () => {
    const asserting = { ...recycled(LATER), verifiedDispositionFingerprints: [fp] };
    const d = run({ prior: trust(fp), fresh: trust(), expectedPriorDecisionDigest: decisionOf(trust(fp)) });
    const e = compareDispatchSnapshots(
      { code: 'PEWORK-1', expectedPriorDigest: snapshotDigest(recycled()), prior: recycled(), fresh: asserting },
      { priorVerifiedDispositionFingerprints: trust(fp) }
    );
    expect(d.freshEligible).toBe(false);
    expect(e).toMatchObject({ verdict: 'changed', freshEligible: false });
  });
});
