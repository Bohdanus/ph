import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { classifyOpenPullRequests, REPOSITORY } from '../lib/king-pr-intake.mjs';
import { run } from '../king-pr-intake.mjs';
import { classifyCandidate } from '../lib/reconcile-report.mjs';

const tip = 'a'.repeat(40);
const sha = (n) => n.toString(16).padStart(40, 'b');
const card = (n, extra = {}) => ({
  code: 'PEWORK-' + n,
  state: 'Review',
  attempt: 1,
  owner: 'historical',
  custody: 'released',
  ...extra,
});
const pr = (n, extra = {}) => ({
  repository: 'Bohdanus/PH',
  repositoryId: 123,
  number: n,
  headSha: sha(n),
  headRepository: REPOSITORY,
  baseSha: tip,
  baseRef: 'main',
  state: 'open',
  draft: false,
  updatedAt: '2026-12-25T22:00:00Z',
  kind: 'implementation',
  ...extra,
});
const map = (n, code, role = 'parent', headSha = sha(n)) => ({ number: n, code, role, headSha });
const result = (commit, checkedTip, contained) => ({
  token: commit,
  commit,
  classification: contained ? 'landed' : 'on-branch-only',
  landedOn: contained ? [checkedTip] : [],
  checkedTip,
});
const ancestry = (commit, originTip = tip, mirrorTip = tip, originContained = false, mirrorContained = false) => ({
  headSha: commit,
  originTip,
  mirrorTip,
  origin: result(commit, originTip, originContained),
  mirror: result(commit, mirrorTip, mirrorContained),
});
const receipt = (n, extra = {}) => ({
  number: n,
  observedHeadSha: sha(n),
  ancestry: ancestry(sha(n)),
  lead: {
    headSha: sha(n),
    parentCode: 'PEWORK-' + n,
    scope: 'Integrate reviewed utility and qualify it on current main',
    scopeVerified: true,
    sourceVerified: true,
    ownershipVerified: true,
    overlap: 'none',
    scopeReceipt: 'PEMSG-1',
    ownershipReceipt: 'PEMSG-2',
    changedPaths: ['src/b.ts', 'src/a.ts'],
  },
  ...extra,
});
const delivered = (n, replacement = sha(n), kind = 'delivered') => ({
  ...receipt(n),
  delivery: {
    headSha: sha(n),
    commitSha: replacement,
    kind,
    scopeVerified: true,
    pairedVerified: true,
    scopeReceipt: 'PEMSG-3',
    reviewReceipt: 'PEMSG-4',
    ciReceipt: 'CI exact verified run',
    equivalenceReceipt: 'PEMSG-5',
    ancestry: ancestry(replacement, tip, tip, true, true),
  },
});
const snapshot = (extra = {}) => ({
  repository: REPOSITORY,
  repositoryId: 123,
  originTip: tip,
  mirrorTip: tip,
  prInventoryComplete: true,
  kingInventoryComplete: true,
  mappingInventoryComplete: true,
  prs: [pr(1)],
  cards: [card(1)],
  mappings: [map(1, 'PEWORK-1')],
  evidence: [receipt(1)],
  ...extra,
});
const one = (input) => classifyOpenPullRequests(input).rows[0];

describe('PR intake classifier', () => {
  it('produces 19 distinct dispositions from a fixture shaped like the historical inventory', () => {
    const prs = Array.from({ length: 13 }, (_, index) => pr(index + 1));
    prs.push(
      pr(34),
      pr(38),
      pr(41, { kind: 'dependency' }),
      pr(42, { kind: 'dependency' }),
      pr(28, { kind: 'experimental' }),
      pr(50)
    );
    const cards = Array.from({ length: 13 }, (_, index) =>
      card(index + 100, { state: 'Proposed', attempt: 0, owner: null, custody: 'unowned' })
    );
    cards.push(card(50));
    const mappings = cards.slice(0, 13).map((child, index) => map(index + 1, child.code, 'child'));
    mappings.push(map(50, 'PEWORK-50'));
    const evidence = [delivered(34, sha(134), 'superseded'), delivered(38, sha(138), 'superseded'), receipt(50)];
    const report = classifyOpenPullRequests(snapshot({ prs, cards, mappings, evidence }));
    assert.equal(report.rows.length, 19);
    assert.deepEqual(report.counts, {
      tracked: 13,
      separate: 3,
      'known-delivered-or-superseded': 2,
      'actionable-unowned-lead': 1,
    });
    assert.equal(new Set(report.rows.map((row) => row.key)).size, 19);
    assert.equal(report.rows.at(-1).lead.deliveryKey, 'bohdanus/ph#50:PEWORK-50');
    assert.deepEqual(report.rows.at(-1).lead.changedPaths, ['src/a.ts', 'src/b.ts']);
  });

  it('deduplicates duplicate pagination rows but never joins distinct PRs by head SHA', () => {
    const report = classifyOpenPullRequests(snapshot({ prs: [pr(1), pr(1), pr(2, { headSha: sha(1) })] }));
    assert.equal(report.rows.length, 2);
    assert.notEqual(report.rows[0].key, report.rows[1].key);
    assert.equal(report.rows[0].headSha, report.rows[1].headSha);
  });

  it('fails closed on conflicting pagination records, independent of input order', () => {
    const prs = [pr(1), pr(1, { headSha: sha(2) }), pr(2)];
    const report = classifyOpenPullRequests(snapshot({ prs }));
    assert.equal(report.inventoryComplete, false);
    assert.equal(report.rows[0].headSha, null);
    assert.deepEqual(report.rows[0].conflictingHeads, [sha(1), sha(2)]);
    assert.equal(report.rows[1].disposition, 'incomplete-access');
    assert.deepEqual(report, classifyOpenPullRequests(snapshot({ prs: [...prs].reverse() })));
  });

  it('keeps stable identity but refuses stale review or mapping after a head move', () => {
    const original = one(snapshot());
    const changed = one(snapshot({ prs: [pr(1, { headSha: sha(2) })] }));
    assert.equal(original.key, changed.key);
    assert.notEqual(original.version, changed.version);
    assert.equal(changed.reason, 'head-changed');
    assert.equal(changed.lead, undefined);
  });

  it('does not infer an actionable lead from unknown kind or inaccessible head', () => {
    assert.equal(one(snapshot({ prs: [pr(1, { kind: 'unknown' })] })).reason, 'kind-unknown');
    assert.equal(one(snapshot({ prs: [pr(1, { headRepository: null })] })).reason, 'head-or-target-unavailable');
    const fork = snapshot({ prs: [pr(1, { headRepository: 'contributor/ph' })], evidence: [] });
    assert.equal(one(fork).disposition, 'needs-evidence');
  });

  it('surfaces a verified draft only as a review lead, with a stable delivery key', () => {
    const row = one(snapshot({ prs: [pr(1, { draft: true })] }));
    const ordinary = one(snapshot());
    assert.equal(row.disposition, 'actionable-draft-review-lead');
    assert.equal(row.reason, 'verified-bounded-draft-review');
    assert.equal(row.lead, undefined);
    assert.equal(row.reviewLead.deliveryKey, ordinary.lead.deliveryKey);
    assert.equal(row.reviewLead.scopeReceipt, 'PEMSG-1');
    assert.equal(row.reviewLead.ownershipReceipt, 'PEMSG-2');
    assert.deepEqual(row.reviewLead.changedPaths, ['src/a.ts', 'src/b.ts']);
    assert.match(row.reviewLead.requiredEvidence[2], /explicit readiness before any delivery action/);
    assert.equal(ordinary.reviewLead, undefined);
  });

  it('retains the same custody, evidence and dependency holds for draft review', () => {
    const draft = (extra = {}) => snapshot({ prs: [pr(1, { draft: true })], ...extra });
    const overlap = receipt(1);
    overlap.lead.overlap = 'active';
    const unverified = receipt(1);
    unverified.lead.scopeVerified = false;
    const cases = [
      [draft({ evidence: [] }), 'ancestry-or-surviving-scope-unproved'],
      [draft({ evidence: [receipt(1, { lead: undefined })] }), 'scope-or-ownership-unproved'],
      [draft({ evidence: [overlap] }), 'scope-or-ownership-unproved'],
      [draft({ evidence: [unverified] }), 'scope-or-ownership-unproved'],
      [draft({ cards: [card(1, { state: 'In progress', custody: 'active' })] }), 'active-owner'],
      [
        draft({ cards: [card(1), card(2)], mappings: [map(1, 'PEWORK-1'), map(1, 'PEWORK-2', 'child')] }),
        'existing-child',
      ],
      [draft({ prs: [pr(1, { draft: true, headSha: sha(2) })] }), 'head-changed'],
      [draft({ prs: [pr(1, { draft: true, kind: 'experimental' })] }), 'experimental'],
      [draft({ prs: [pr(1, { draft: true, kind: 'dependency' })] }), 'dependency'],
      [draft({ prs: [pr(1, { draft: true, headRepository: null })] }), 'head-or-target-unavailable'],
      [draft({ mirrorTip: sha(10) }), 'paired-refs-differ'],
      [draft({ prInventoryComplete: false }), 'inventory-or-ref-unavailable'],
      [
        draft({ evidence: [receipt(1, { ancestry: ancestry(sha(1), tip, tip, true, false) })] }),
        'ancestry-or-surviving-scope-unproved',
      ],
    ];
    for (const [input, reason] of cases) {
      const row = one(input);
      assert.equal(row.reason, reason);
      assert.equal(row.reviewLead, undefined);
      assert.equal(row.lead, undefined);
    }
  });

  it('does not equate missing PR pages, cards, mappings or refs with no work', () => {
    for (const flag of ['prInventoryComplete', 'kingInventoryComplete', 'mappingInventoryComplete']) {
      assert.equal(one(snapshot({ [flag]: false })).disposition, 'incomplete-access');
    }
    assert.equal(one(snapshot({ originTip: null })).disposition, 'incomplete-access');
    const empty = classifyOpenPullRequests(snapshot({ prs: [], prInventoryComplete: false }));
    assert.equal(empty.inventoryComplete, false);
    assert.equal(empty.rows.length, 0);
  });

  it('respects active custody even when receipt suggests an unowned lead', () => {
    assert.equal(
      one(snapshot({ cards: [card(1, { state: 'In progress', custody: 'active' })] })).reason,
      'active-owner'
    );
    assert.equal(one(snapshot({ cards: [card(1, { custody: 'unknown' })] })).reason, 'unknown-card-custody');
    assert.equal(one(snapshot({ cards: [] })).reason, 'unknown-card-custody');
    assert.equal(
      one(snapshot({ evidence: [receipt(1, { lead: { ...receipt(1).lead, overlap: 'active' } })] })).reason,
      'scope-or-ownership-unproved'
    );
  });

  it('never promotes an existing child, supports several children and one card across PRs', () => {
    const cards = [card(1), card(2), card(3)];
    const mappings = [
      map(1, 'PEWORK-1'),
      map(1, 'PEWORK-2', 'child'),
      map(1, 'PEWORK-3', 'child'),
      map(2, 'PEWORK-2', 'child'),
    ];
    const report = classifyOpenPullRequests(snapshot({ prs: [pr(1), pr(2)], cards, mappings }));
    assert.equal(report.rows[0].reason, 'existing-child');
    assert.equal(report.rows[0].mappings.length, 3);
    assert.equal(report.rows[1].reason, 'existing-child');
  });

  it('consumes the existing exact reconciliation adapter without interpreting commit prose', () => {
    const calls = [];
    const git = (args) => {
      calls.push(args);
      if (args[0] === 'rev-parse') return { status: 0, stdout: sha(1) + '\n' };
      if (args[0] === 'cat-file') return { status: 0, stdout: 'commit\n' };
      if (args[0] === 'merge-base') return { status: 1, stdout: '' };
      if (args[0] === 'log') return { status: 0, stdout: 'Unrelated subject\x1f' };
      throw new Error('Unexpected Git command');
    };
    const exact = { ...classifyCandidate(sha(1), git, [tip]), checkedTip: tip };
    assert.equal(exact.classification, 'on-branch-only');
    const evidence = receipt(1, { ancestry: { ...ancestry(sha(1)), origin: exact, mirror: exact } });
    assert.equal(one(snapshot({ evidence: [evidence] })).disposition, 'actionable-unowned-lead');
    assert.ok(calls.some((args) => args.join(' ') === 'merge-base --is-ancestor ' + sha(1) + ' ' + tip));
  });

  it('requires paired pins and refuses a partial or unproved publish', () => {
    assert.equal(one(snapshot({ mirrorTip: sha(10) })).reason, 'paired-refs-differ');
    const partial = receipt(1, { ancestry: ancestry(sha(1), tip, tip, true, false) });
    assert.equal(one(snapshot({ evidence: [partial] })).reason, 'ancestry-or-surviving-scope-unproved');
    const missing = receipt(1, { ancestry: { ...ancestry(sha(1)), mirror: { classification: 'not-found' } } });
    assert.equal(one(snapshot({ evidence: [missing] })).ancestry.mirror, 'unknown');
    const wrongTip = ancestry(sha(1));
    wrongTip.origin.checkedTip = sha(8);
    assert.equal(one(snapshot({ evidence: [receipt(1, { ancestry: wrongTip })] })).ancestry.origin, 'unknown');
    const mismatched = receipt(1, { ancestry: ancestry(sha(2)) });
    assert.equal(one(snapshot({ evidence: [mismatched] })).ancestry.origin, 'unknown');
  });

  it('requires exact reviewed scope and CI on both refs even when the head is an ancestor', () => {
    const evidence = delivered(1);
    assert.equal(one(snapshot({ evidence: [evidence] })).disposition, 'known-delivered-or-superseded');
    delete evidence.delivery.ciReceipt;
    evidence.ancestry = ancestry(sha(1), tip, tip, true, true);
    assert.equal(one(snapshot({ evidence: [evidence] })).disposition, 'needs-evidence');
    const reverted = delivered(1);
    reverted.delivery.ancestry.mirror.revertedBy = { sha: sha(9) };
    reverted.ancestry = ancestry(sha(1), tip, tip, true, true);
    assert.equal(one(snapshot({ evidence: [reverted] })).disposition, 'needs-evidence');
  });

  for (const kind of ['delivered', 'superseded']) {
    it('preserves explicit replacement proof in the ' + kind + ' report without inferring head ancestry', () => {
      const proof = delivered(1, sha(2), kind);
      const row = one(snapshot({ evidence: [proof] }));
      assert.equal(row.disposition, 'known-delivered-or-superseded');
      assert.deepEqual(row.ancestry, { origin: 'absent', mirror: 'absent' });
      assert.deepEqual(row.delivery, {
        kind,
        headSha: sha(1),
        commitSha: sha(2),
        scopeReceipt: 'PEMSG-3',
        reviewReceipt: 'PEMSG-4',
        ciReceipt: 'CI exact verified run',
        equivalenceReceipt: 'PEMSG-5',
        ancestry: { originTip: tip, mirrorTip: tip, origin: 'contained', mirror: 'contained' },
      });
      delete proof.delivery.equivalenceReceipt;
      // Prior delivery evidence is unresolved; a stale lead must not spawn redundant work.
      const incomplete = one(snapshot({ evidence: [proof] }));
      assert.equal(incomplete.reason, 'delivery-proof-incomplete');
      assert.equal(incomplete.delivery, undefined);
    });
  }

  it('does not imply equivalence was required or verified for direct delivery', () => {
    const proof = delivered(1);
    delete proof.delivery.equivalenceReceipt;
    const row = one(snapshot({ evidence: [proof] }));
    assert.equal(row.disposition, 'known-delivered-or-superseded');
    assert.equal(row.delivery.headSha, row.delivery.commitSha);
    assert.equal(row.delivery.equivalenceReceipt, null);
  });

  it('reports explicit unknown paths without inventing scope or an owner', () => {
    const evidence = receipt(1);
    evidence.lead.changedPaths = null;
    const row = one(snapshot({ evidence: [evidence] }));
    assert.equal(row.disposition, 'actionable-unowned-lead');
    assert.equal(row.lead.changedPaths, null);
    assert.equal(row.lead.requiredEvidence.length, 3);
    evidence.lead.sourceVerified = false;
    assert.equal(one(snapshot({ evidence: [evidence] })).disposition, 'needs-evidence');
  });

  it('rejects unauthorized repositories, malformed identity, invalid dates and duplicate mapping', () => {
    for (const input of [
      snapshot({ repository: 'other/ph' }),
      snapshot({ prs: [pr(1, { repositoryId: 999 })] }),
      snapshot({ prs: [pr(1, { headSha: '--help' })] }),
      snapshot({ prs: [pr(0)] }),
      snapshot({ prs: [pr(1, { updatedAt: '2026-02-30T00:00:00Z' })] }),
      snapshot({ mappings: [map(1, 'PEWORK-1'), map(1, 'PEWORK-1')] }),
      snapshot({ prInventoryComplete: false, mappingInventoryComplete: 'true' }),
    ])
      assert.throws(() => classifyOpenPullRequests(input));
  });

  it('prints incomplete empty inventories with nonzero status, and never prints invalid input as empty', () => {
    const invoke = (input) => {
      let stdout = '';
      let stderr = '';
      const status = run(['-'], {
        readInput: () => input,
        stdout: {
          write: (value) => {
            stdout += value;
          },
        },
        stderr: {
          write: (value) => {
            stderr += value;
          },
        },
      });
      return { status, stdout, stderr };
    };
    const error = invoke('bad JSON');
    assert.equal(error.status, 2);
    assert.equal(error.stdout, '');
    const partial = invoke(JSON.stringify(snapshot({ prs: [], prInventoryComplete: false })));
    assert.equal(partial.status, 3);
    assert.equal(JSON.parse(partial.stdout).inventoryComplete, false);
    assert.equal(invoke(JSON.stringify(snapshot())).status, 0);
  });
});
