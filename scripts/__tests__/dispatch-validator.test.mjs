import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  compareCodes,
  hardGraphAcyclicWithout,
  reportToCsv,
  snapshotDigest,
  dispositionFingerprint,
  stronglyConnectedComponents,
  validateDispatch,
  isSourceOnlyRecord,
} from '../lib/dispatch-validator.mjs';
import { compareDispatchSnapshots } from '../lib/dispatch-snapshot-delta.mjs';
import { run } from '../king-dispatch-validator.mjs';

const NOW = '2026-12-12T12:00:00.000Z';
let nextId = 1;
// `publicationBlockers: []` is the database saying every dependency edge is proven (PEWORK-2222); tests of the other
// rules assume it, and the publication cases below override or remove it.
const row = (code, dependencies = [], state = 'Proposed', extra = {}) => ({
  code,
  id: nextId++,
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
const byCode = (report) => Object.fromEntries(report.rows.map((r) => [r.code, r]));
const P = (n) => `PEWORK-${n}`;

/** The 250-258 cluster as King stores it on 12 Dec 2026: raw dependency arrays and states. */
const CLUSTER = [
  [250, [168, 212, 213, 251, 252, 253, 254, 255, 256, 258], 'Proposed'],
  [251, [168, 88, 90, 211, 212, 250], 'Proposed'],
  [252, [168, 88, 90, 209, 212, 251], 'Proposed'],
  [253, [168, 88, 211, 213, 250, 254], 'Proposed'],
  [254, [168, 98, 100, 101, 250, 253], 'Proposed'],
  [255, [168, 75, 250], 'Proposed'],
  [256, [168, 85, 211, 215, 255], 'Proposed'],
  [257, [168, 92, 101, 85], 'Proposed'],
  [258, [168, 213, 212], 'Review'],
];
const clusterRows = () => CLUSTER.map(([n, deps, state]) => row(P(n), deps.map(P), state));
/** Every dependency target outside the cluster, present and Done, so only the cluster's own structure matters. */
const external = () => {
  const inCluster = new Set(CLUSTER.map(([n]) => n));
  const needed = new Set(CLUSTER.flatMap(([, deps]) => deps).filter((n) => !inCluster.has(n)));
  return [...needed].map((n) => row(P(n), [], 'Done'));
};

describe('the real 250-256 strongly connected component', () => {
  const report = validateDispatch(snap([...clusterRows(), ...external()]));

  it('finds exactly one literal hard cycle, {250..256}, and neither 257 nor 258', () => {
    expect(report.hardCycles).toEqual([[250, 251, 252, 253, 254, 255, 256].map(P)]);
    expect(report.literalCycles).toEqual(report.hardCycles);
  });

  it('blocks every member, names the cycle, and dispatches none of them', () => {
    const rows = byCode(report);
    for (const n of [250, 251, 252, 253, 254, 255, 256]) {
      expect(rows[P(n)].eligible, P(n)).toBe(false);
      expect(rows[P(n)].lane, P(n)).toBe('blocked');
      expect(rows[P(n)].reasons, P(n)).toContain(
        'hard-cycle:PEWORK-250,PEWORK-251,PEWORK-252,PEWORK-253,PEWORK-254,PEWORK-255,PEWORK-256'
      );
    }
    for (const n of [250, 251, 252, 253, 254, 255, 256]) expect(report.manifest).not.toContain(P(n));
  });

  it('257 is outside the cycle but its prerequisites are not met, and 258 stays Review, never Done', () => {
    const rows = byCode(report);
    expect(rows[P(257)].reasons.some((r) => r.startsWith('hard-cycle'))).toBe(false);
    expect(rows[P(257)].eligible).toBe(true); // 168, 92, 101, 85 are Done in this fixture
    expect(rows[P(258)]).toMatchObject({ lane: 'review', eligible: false, reasons: ['review-is-not-done'] });
  });

  it('proposes exactly the seven back edges by code order, as related, flagged for owner approval', () => {
    expect(report.proposedEdgeDeltas.map((d) => `${d.from}>${d.to}`)).toEqual([
      'PEWORK-250>PEWORK-251',
      'PEWORK-250>PEWORK-252',
      'PEWORK-250>PEWORK-253',
      'PEWORK-250>PEWORK-254',
      'PEWORK-250>PEWORK-255',
      'PEWORK-250>PEWORK-256',
      'PEWORK-253>PEWORK-254',
    ]);
    expect(
      report.proposedEdgeDeltas.every(
        (d) => d.was === 'hard' && d.proposed === 'related' && d.needsOwnerApproval === true
      )
    ).toBe(true);
    expect(report.hardAcyclicAfterDeltas).toBe(true);
  });

  it('applying the deltas as a classification removes every hard cycle but leaves the raw graph as it was', () => {
    const classification = Object.fromEntries(report.proposedEdgeDeltas.map((d) => [`${d.from}>${d.to}`, d.proposed]));
    const unpublished = clusterRows().map((r) =>
      r.code === P(250) ? { ...r, publicationBlockers: ['publication-receipt-missing:PEWORK-258'] } : r
    );
    const after = validateDispatch(snap([...unpublished, ...external()], { classification }));
    expect(after.hardCycles).toEqual([]);
    expect(after.literalCycles).toEqual(report.literalCycles);
    expect(after.order.indexOf(P(250))).toBeLessThan(after.order.indexOf(P(255)));
    expect(after.order.indexOf(P(255))).toBeLessThan(after.order.indexOf(P(256)));
    // 250 still hard-depends on 258, which is Review: Review is not Done, so it stays blocked.
    expect(byCode(after)[P(250)].reasons).toEqual([
      'unmet-hard-dependency:PEWORK-258(Review)',
      'unpublished:publication-receipt-missing:PEWORK-258',
    ]);
  });
});

describe('the acyclicity check behind hardAcyclicAfterDeltas', () => {
  const edge = (from, to, kind = 'hard') => ({ from: P(from), to: P(to), kind });
  const codes = [P(1), P(2), P(3)];

  it('is false while a hard cycle survives the demotion and true once every cycle is broken', () => {
    const ring = [edge(1, 2), edge(2, 3), edge(3, 1)];
    expect(hardGraphAcyclicWithout(codes, ring, new Set())).toBe(false);
    expect(hardGraphAcyclicWithout(codes, ring, new Set(['PEWORK-3>PEWORK-1']))).toBe(true);
    // demoting an edge that is not on the cycle leaves it in place
    expect(hardGraphAcyclicWithout(codes, [...ring, edge(1, 3)], new Set(['PEWORK-1>PEWORK-3']))).toBe(false);
    // a self-loop is a cycle, and only demoting it clears it
    expect(hardGraphAcyclicWithout(codes, [edge(2, 2)], new Set())).toBe(false);
    expect(hardGraphAcyclicWithout(codes, [edge(2, 2)], new Set(['PEWORK-2>PEWORK-2']))).toBe(true);
    // an edge that is not hard never forms a hard cycle
    expect(hardGraphAcyclicWithout(codes, [edge(1, 2), edge(2, 1, 'related')], new Set())).toBe(true);
  });
});

describe('edge kinds and phase', () => {
  const two = (kind, phase, depState = 'Proposed') =>
    validateDispatch(
      snap([row(P(1), [P(2)]), row(P(2), [], depState)], {
        classification: kind ? { 'PEWORK-1>PEWORK-2': kind } : {},
        phase,
      })
    );

  it('an unclassified edge is hard: unknown stays strict', () => {
    expect(byCode(two(undefined))[P(1)]).toMatchObject({
      eligible: false,
      reasons: ['unmet-hard-dependency:PEWORK-2(Proposed)'],
    });
  });

  it('a related edge never gates; a decision edge gates dispatch until Done; a verification edge gates only closure', () => {
    expect(byCode(two('related'))[P(1)].eligible).toBe(true);
    expect(byCode(two('decision'))[P(1)]).toMatchObject({
      eligible: false,
      reasons: ['unresolved-decision:PEWORK-2(Proposed)'],
    });
    expect(byCode(two('decision', 'dispatch', 'Done'))[P(1)].eligible).toBe(true);
    expect(byCode(two('verification', 'dispatch'))[P(1)].eligible).toBe(true);
    expect(byCode(two('verification', 'closure'))[P(1)]).toMatchObject({
      eligible: false,
      reasons: ['unverified:PEWORK-2(Proposed)'],
    });
    expect(byCode(two('verification', 'closure', 'Done'))[P(1)].eligible).toBe(true);
  });

  it('the closure phase still gates on a decision edge, and on a hard edge, not only on verification', () => {
    expect(byCode(two('decision', 'closure'))[P(1)]).toMatchObject({
      eligible: false,
      reasons: ['unresolved-decision:PEWORK-2(Proposed)'],
    });
    expect(byCode(two('decision', 'closure', 'Done'))[P(1)].eligible).toBe(true);
    expect(byCode(two(undefined, 'closure'))[P(1)].reasons).toEqual(['unmet-hard-dependency:PEWORK-2(Proposed)']);
    expect(byCode(two('related', 'closure'))[P(1)].eligible).toBe(true);
  });

  it('only hard edges order: a non-hard edge does not put its target first', () => {
    const report = validateDispatch(
      snap([row(P(1), [P(2)]), row(P(2), [])], { classification: { 'PEWORK-1>PEWORK-2': 'related' } })
    );
    expect(report.order).toEqual([P(1), P(2)]); // plain code order, no constraint
    const hard = validateDispatch(snap([row(P(1), [P(2)]), row(P(2), [])]));
    expect(hard.order).toEqual([P(2), P(1)]);
  });

  it('an invalid edge kind fails closed to hard and is reported', () => {
    const report = validateDispatch(
      snap([row(P(1), [P(2)]), row(P(2), [])], { classification: { 'PEWORK-1>PEWORK-2': 'optional' } })
    );
    expect(report.edgeKindProblems).toEqual([{ from: P(1), to: P(2), kind: 'optional' }]);
    expect(byCode(report)[P(1)].reasons).toEqual(['unmet-hard-dependency:PEWORK-2(Proposed)']);
  });
});

describe('cycles that are not all hard', () => {
  const cycle = (kinds) => {
    const rows = [row(P(1), [P(2)]), row(P(2), [P(3)]), row(P(3), [P(1)])];
    const classification = {};
    ['PEWORK-1>PEWORK-2', 'PEWORK-2>PEWORK-3', 'PEWORK-3>PEWORK-1'].forEach((k, i) => {
      if (kinds[i] !== 'hard') classification[k] = kinds[i];
    });
    return validateDispatch(snap(rows, { classification }));
  };

  it('a cycle made only of related edges is not a hard cycle and blocks nothing', () => {
    const report = cycle(['related', 'related', 'related']);
    expect(report.hardCycles).toEqual([]);
    expect(report.literalCycles).toEqual([[P(1), P(2), P(3)]]);
    expect(report.manifest).toEqual([P(1), P(2), P(3)]);
  });

  it('a mixed cycle with one non-hard edge is broken: the hard edges form a chain, ordered', () => {
    const report = cycle(['hard', 'hard', 'verification']);
    expect(report.hardCycles).toEqual([]);
    expect(report.order).toEqual([P(3), P(2), P(1)]);
  });

  it('a fully hard cycle blocks all three, and a self-loop is a cycle by itself', () => {
    const report = cycle(['hard', 'hard', 'hard']);
    expect(report.hardCycles).toEqual([[P(1), P(2), P(3)]]);
    expect(report.manifest).toEqual([]);
    const loop = validateDispatch(snap([row(P(1), [P(1)])]));
    expect(loop.hardCycles).toEqual([[P(1)]]);
    expect(byCode(loop)[P(1)].reasons).toContain('hard-cycle:PEWORK-1');
    expect(loop.proposedEdgeDeltas).toEqual([
      { from: P(1), to: P(1), was: 'hard', proposed: 'related', basis: 'self-loop', needsOwnerApproval: true },
    ]);
    expect(loop.hardAcyclicAfterDeltas).toBe(true);
  });
});

describe('unknown ids are never read as satisfied', () => {
  it('names why each token is unknown: missing PEWORK, PEDEC decision, bare number, foreign namespace, malformed', () => {
    const tokens = ['PEWORK-999', 'PEDEC-24', '92', 'notion:92', ' PEWORK-2', 'pework-2', ''];
    const report = validateDispatch(
      snap([row(P(1), tokens, 'Proposed', { publicationBlockers: ['unknown-dependency:92'] }), row(P(2), [], 'Done')])
    );
    expect(report.unknownEdges.map((e) => [e.to, e.why])).toEqual(
      [
        ['', 'malformed-token'],
        [' PEWORK-2', 'malformed-token'],
        ['92', 'ambiguous-number'],
        ['PEDEC-24', 'decision-id'],
        ['PEWORK-999', 'unknown-code'],
        ['notion:92', 'foreign-namespace'],
        ['pework-2', 'unknown-code'],
      ].sort((a, b) => compareCodes(a[0], b[0]))
    );
    const r = byCode(report)[P(1)];
    expect(r.eligible).toBe(false);
    expect(r.reasons).toContain('unknown-dependency:92:ambiguous-number');
    expect(r.reasons).toContain('unknown-dependency:PEDEC-24:decision-id');
    expect(r.reasons).toContain('unknown-dependency:notion:92:foreign-namespace');
  });

  it('a Notion number that collides with a PEWORK number is ambiguous, never resolved to the PEWORK row', () => {
    const report = validateDispatch(snap([row(P(1), ['92']), row(P(92), [], 'Done')]));
    expect(byCode(report)[P(1)].reasons).toEqual(['unknown-dependency:92:ambiguous-number']);
  });

  it('an unknown related edge does not block, and an unknown verification edge blocks only closure', () => {
    const rows = [row(P(1), ['PEWORK-404', 'PEWORK-405'])];
    const classification = { 'PEWORK-1>PEWORK-404': 'related', 'PEWORK-1>PEWORK-405': 'verification' };
    expect(byCode(validateDispatch(snap(rows, { classification })))[P(1)].eligible).toBe(true);
    expect(byCode(validateDispatch(snap(rows, { classification, phase: 'closure' })))[P(1)].reasons).toEqual([
      'unknown-dependency:PEWORK-405:unknown-code',
    ]);
  });
});

describe('identity, claims and evidence', () => {
  it('reports duplicate codes and duplicate row ids on every row involved, and uses none of them', () => {
    const a = row(P(1), []);
    const dup = { ...row(P(1), []), id: 77 };
    const sameId = row(P(2), [], 'Proposed', { id: 500 });
    const sameId2 = row(P(3), [], 'Proposed', { id: 500 });
    const report = validateDispatch(snap([a, dup, sameId, sameId2, row(P(4), [P(1)])]));
    const codes = report.rows.filter((r) => r.code === P(1));
    expect(codes).toHaveLength(2);
    for (const r of codes) expect(r).toMatchObject({ eligible: false, reasons: ['duplicate-code'] });
    expect(byCode(report)[P(2)].reasons).toEqual(['duplicate-row-id']);
    expect(byCode(report)[P(3)].reasons).toEqual(['duplicate-row-id']);
    expect(byCode(report)[P(4)].reasons).toEqual(['unknown-dependency:PEWORK-1:unknown-code']); // a duplicated code is not a usable target
    expect(report.manifest).toEqual([]);
  });

  it('a Done row with a shared or missing row id is not trusted as a satisfied dependency of anything that gates', () => {
    const closure = (kind) => ({
      classification: kind ? { 'PEWORK-1>PEWORK-2': kind, 'PEWORK-6>PEWORK-7': kind } : {},
    });
    const rows = () => [
      row(P(1), [P(2)]),
      row(P(2), [], 'Done', { id: 5 }),
      row(P(3), [], 'Proposed', { id: 5 }),
      row(P(6), [P(7)]),
      row(P(7), [], 'Done', { id: null }),
      row(P(8), [P(9)]), // control: a Done row with a clean, unique id still satisfies
      row(P(9), [], 'Done'),
    ];
    const report = validateDispatch(snap(rows()));
    const r = byCode(report);
    expect(r[P(2)].reasons).toContain('duplicate-row-id');
    expect(r[P(7)].reasons).toContain('malformed-row:id');
    expect(r[P(1)]).toMatchObject({
      lane: 'blocked',
      eligible: false,
      reasons: ['unusable-dependency:PEWORK-2:duplicate-row-id'],
    });
    expect(r[P(6)]).toMatchObject({
      lane: 'blocked',
      eligible: false,
      reasons: ['unusable-dependency:PEWORK-7:malformed-row:id'],
    });
    expect(r[P(8)]).toMatchObject({ lane: 'dispatch', eligible: true, reasons: [] });
    expect(report.manifest).toEqual([P(8)]); // PEWORK-3 shares id 5 and is held itself
    // The same holds for a decision edge, and for a verification edge once the phase is closure.
    const decision = byCode(validateDispatch(snap(rows(), closure('decision'))));
    expect(decision[P(1)].reasons).toEqual(['unusable-dependency:PEWORK-2:duplicate-row-id']);
    const verification = byCode(validateDispatch(snap(rows(), { ...closure('verification'), phase: 'closure' })));
    expect(verification[P(1)].reasons).toEqual(['unusable-dependency:PEWORK-2:duplicate-row-id']);
    // A related edge never gates, and a verification edge never gates dispatch.
    expect(byCode(validateDispatch(snap(rows(), closure('related'))))[P(1)].eligible).toBe(true);
    expect(byCode(validateDispatch(snap(rows(), closure('verification'))))[P(1)].eligible).toBe(true);
  });

  it('an active claim, an expired claim and an owner without a lease are all left alone, never stolen', () => {
    const report = validateDispatch(
      snap([
        row(P(1), [], 'Proposed', { claimedUntil: '2026-12-12T18:00:00.000Z', ownerAgentId: 'a' }),
        row(P(2), [], 'Proposed', { claimedUntil: '2026-12-12T08:00:00.000Z', ownerAgentId: 'a', attempt: 1 }),
        row(P(3), [], 'Proposed', { ownerAgentId: 'b' }),
        row(P(4), [], 'Claimed', { ownerAgentId: 'c' }),
        row(P(5), [], 'In progress', { ownerAgentId: 'c' }),
        row(P(6), [], 'Proposed', { claimedUntil: 'not a date' }),
      ])
    );
    const r = byCode(report);
    expect(r[P(1)]).toMatchObject({ lane: 'claimed', eligible: false, reasons: ['claimed-lease-active'] });
    expect(r[P(2)]).toMatchObject({ lane: 'claimed', eligible: false, reasons: ['claim-expired-do-not-steal'] });
    expect(r[P(3)]).toMatchObject({ lane: 'claimed', eligible: false, reasons: ['owned-without-lease'] });
    expect(r[P(4)].lane).toBe('claimed');
    expect(r[P(5)].lane).toBe('claimed');
    expect(r[P(6)]).toMatchObject({ eligible: false, reasons: ['malformed-claimed-until'] });
    expect(report.manifest).toEqual([]);
  });

  it('a lease that ends exactly at now has expired, and one that ends a millisecond later is still active', () => {
    const at = (iso) =>
      byCode(validateDispatch(snap([row(P(1), [], 'Proposed', { claimedUntil: iso, ownerAgentId: 'a' })])))[P(1)];
    expect(at(NOW)).toMatchObject({ lane: 'claimed', reasons: ['claim-expired-do-not-steal'] });
    expect(at('2026-12-12T12:00:00.001Z')).toMatchObject({ lane: 'claimed', reasons: ['claimed-lease-active'] });
    expect(at('2026-12-12T11:59:59.999Z')).toMatchObject({ lane: 'claimed', reasons: ['claim-expired-do-not-steal'] });
  });

  it('a chat UUID in evidence is not read as a commit sha (its 12-hex tail would match)', () => {
    const rows = [
      row(P(1), [], 'Proposed', { evidence: 'ANNOUNCE from Chat a54aabc2-ebd6-4955-9cef-f826958dcaf5, no commit' }),
    ];
    expect(byCode(validateDispatch(snap(rows)))[P(1)]).toMatchObject({ lane: 'dispatch', eligible: true });
  });

  it('a Proposed row with landed evidence is the reconciliation lane, not dispatched; with knownShas a missing receipt is flagged stale', () => {
    const rows = [
      row(P(1), [], 'Proposed', { evidence: 'merged at 2c44eb8bc6e3b3523d128995979dcf73b81f2f7f, tests green' }),
      row(P(2), [], 'Proposed', { evidence: 'landed as deadbeef1 on a branch' }),
      row(P(3), [], 'Proposed', { evidence: 'discussion only, no commit' }),
    ];
    const plain = byCode(validateDispatch(snap(rows)));
    expect(plain[P(1)]).toMatchObject({
      lane: 'reconciliation',
      eligible: false,
      reasons: ['proposed-with-landed-evidence'],
    });
    expect(plain[P(3)]).toMatchObject({ lane: 'dispatch', eligible: true });
    const known = byCode(validateDispatch(snap(rows, { knownShas: ['2c44eb8bc6e3b3523d128995979dcf73b81f2f7f'] })));
    expect(known[P(1)].reasons).toEqual(['proposed-with-landed-evidence']);
    expect(known[P(2)].reasons).toEqual([
      'proposed-with-landed-evidence',
      'stale-evidence-sha-not-on-canonical:deadbeef1',
    ]);
  });

  it('a receipt matches a known sha as a prefix in either direction, and only then is it not flagged stale', () => {
    const full = '2c44eb8bc6e3b3523d128995979dcf73b81f2f7f';
    const reasonsOf = (evidence, knownShas) =>
      byCode(validateDispatch(snap([row(P(1), [], 'Proposed', { evidence })], { knownShas })))[P(1)].reasons;
    // the evidence abbreviates a known full sha
    expect(reasonsOf(`landed as ${full.slice(0, 9)}`, [full])).toEqual(['proposed-with-landed-evidence']);
    // the evidence is the full sha and the known list only has an abbreviation
    expect(reasonsOf(`landed as ${full}`, [full.slice(0, 9)])).toEqual(['proposed-with-landed-evidence']);
    // neither is a prefix of the other
    expect(reasonsOf(`landed as ${full.slice(0, 9)}`, ['fedcba9876543210'])).toEqual([
      'proposed-with-landed-evidence',
      `stale-evidence-sha-not-on-canonical:${full.slice(0, 9)}`,
    ]);
  });

  it('the evidence test sees hex words of 9 to 40 characters in either case (the documented, fail-open limit)', () => {
    const laneOf = (evidence) => byCode(validateDispatch(snap([row(P(1), [], 'Proposed', { evidence })])))[P(1)].lane;
    expect(laneOf('landed as abc1234def')).toBe('reconciliation'); // 10 characters
    expect(laneOf(`merged ${'a'.repeat(9)}`)).toBe('reconciliation');
    expect(laneOf(`merged ${'a'.repeat(40)}`)).toBe('reconciliation');
    // upper and mixed case are receipts too (PEWORK-405 review): git prints lower case, a person may not
    expect(laneOf('merged at DEADBEEF12345')).toBe('reconciliation');
    expect(laneOf(`merged ${'A'.repeat(9)}`)).toBe('reconciliation');
    expect(laneOf(`merged ${'F'.repeat(40)}`)).toBe('reconciliation');
    expect(laneOf('merged at DeadBeef12345')).toBe('reconciliation');
    // misses: not seen, so the row is offered (the header says so; widening the test is an owner decision)
    expect(laneOf(`merged ${'a'.repeat(8)}`)).toBe('dispatch');
    expect(laneOf(`merged ${'A'.repeat(8)}`)).toBe('dispatch');
    expect(laneOf('landed as abc1234 on main')).toBe('dispatch');
    expect(laneOf(`merged ${'a'.repeat(41)}`)).toBe('dispatch');
    expect(laneOf(`merged ${'A'.repeat(41)}`)).toBe('dispatch');
  });

  it('an all-digit run id in evidence also parks a Proposed row in reconciliation (fails closed)', () => {
    const r = byCode(validateDispatch(snap([row(P(1), [], 'Proposed', { evidence: 'CI run 48986694693 only' })])));
    expect(r[P(1)]).toMatchObject({ lane: 'reconciliation', eligible: false });
  });

  it('Review and Done are never dispatchable, and a Review dependency does not satisfy a hard edge', () => {
    const report = validateDispatch(
      snap([
        row(P(1), [P(2)], 'Proposed', { publicationBlockers: ['publication-receipt-missing:PEWORK-2'] }),
        row(P(2), [], 'Review'),
        row(P(3), [P(4)]),
        row(P(4), [], 'Done'),
      ])
    );
    const r = byCode(report);
    expect(r[P(1)].reasons).toEqual([
      'unmet-hard-dependency:PEWORK-2(Review)',
      'unpublished:publication-receipt-missing:PEWORK-2',
    ]);
    expect(r[P(2)]).toMatchObject({ lane: 'review', eligible: false });
    expect(r[P(3)].eligible).toBe(true);
    expect(r[P(4)]).toMatchObject({ lane: 'done', eligible: false });
  });
});

describe('a source-only planning record in evidence is not a delivery receipt (PEWORK-405)', () => {
  const A = 'b5409e47ddd7ac93e23833ee2e516e0a4d6cfbbc';
  const B = '2c44eb8bc6e3b3523d128995979dcf73b81f2f7f';
  const link = (path = 'src/filters/mosaic.ts', { sha = A, repo = 'Bohdanus/ph', tail = '' } = {}) =>
    `https://github.com/${repo}/blob/${sha}/${path}${tail}`;
  const NO_TEST = 'static source reasoning; no test execution in this planning pass.';
  const FOCUSED = 'static source reasoning; actual focused source tests required.';
  const card = (url = link(), tail = NO_TEST) => `Exact source ${url} ; ${tail}`;
  // The three stored cards, byte for byte (PEWORK-376, 377 and 378 before any work was recorded on them).
  const STORED = [
    `Exact source https://github.com/Bohdanus/ph/blob/${A}/src/filters/mosaic.ts ; static source reasoning; no test execution in this planning pass.`,
    `Exact source https://github.com/Bohdanus/ph/blob/${A}/src/filters/min-max.ts ; static source reasoning; no test execution in this planning pass.`,
    `Exact source https://github.com/Bohdanus/ph/blob/${A}/src/filters/box-blur.ts ; static source reasoning; no test execution in this planning pass.`,
  ];
  // The snapshot query says whether it sent the evidence whole: a recognized record is only trusted when it did.
  const only = (evidence, extra = {}, rowExtra = {}) =>
    byCode(
      validateDispatch(snap([row(P(1), [], 'Proposed', { evidence, evidenceComplete: true, ...rowExtra })], extra))
    )[P(1)];
  const HELD = { lane: 'reconciliation', eligible: false, reasons: ['proposed-with-landed-evidence'] };
  const FREE = { lane: 'dispatch', eligible: true, reasons: [] };

  it.each(STORED.map((text, n) => [`stored card ${376 + n}`, text]))(
    '%s is dispatchable (old-red fixture)',
    (_n, text) => {
      expect(only(text)).toMatchObject(FREE);
    }
  );

  it.each([
    ['the second stored template', card(link('src/util/contenteditable-text.ts'), FOCUSED)],
    [
      'the arithmetic-counterexample template',
      card(
        link('src/util/canvas-image-data.ts'),
        'static source reasoning and executed arithmetic counterexample; actual focused source tests required.'
      ),
    ],
    ['the canonical repository', card(link('src/a.ts', { repo: 'drguz69/lightshopy.com' }))],
    ['a line anchor', card(link('src/a.ts', { tail: '#L10' }))],
    ['a line range', card(link('src/a.ts', { tail: '#L10-L200' }))],
    ['two links', `Exact source ${link('src/a.ts')} ; ${link('src/__tests__/a.test.ts')} ; ${NO_TEST}`],
    ['three links', `Exact source ${link('src/a.ts')} ; ${link('src/b.ts')} ; ${link('src/c.ts')} ; ${NO_TEST}`],
    ['no final period', card(link(), 'static source reasoning; no test execution in this planning pass')],
    ['a trailing newline, CRLF and doubled spaces', `${card(link()).replace(' ; ', '  ;\r\n ')}\n`],
    ['a dot directory and dotted names', card(link('.github/workflows/ci.v2.yml'))],
    ['a bare source pin', link('scripts/lib/chat-search.mjs')],
    ['two bare source pins', `${link('src/a.ts')} ; ${link('src/b.ts', { tail: '#L3' })}`],
  ])('is dispatchable: %s', (_name, evidence) => {
    expect(only(evidence)).toMatchObject(FREE);
  });

  it.each([
    ['the same hash in candidate context, after the record', `${card()} Candidate ${A}`],
    ['the same hash in landed context, before the record', `Landed ${A}; ${card()}`],
    ['the record plus a real receipt', `${card()} merged as ${B}`],
    [
      'the record with landed notes appended (the card after its work)',
      `${card()}\n\n[2026-12-14] DONE-FOR-REVIEW. Commit e40e28225 landed on local main.`,
    ],
    ['the hash alone', A],
    ['the hash next to the word blob', `blob ${A}`],
    ['a numeric CI run id', 'CI run 48986694693'],
    ['the record plus a numeric CI run id', `${card()} CI run 48986694693`],
    ['a numeric CI run link', 'https://github.com/Bohdanus/ph/actions/runs/48986694693'],
    ['an http link', card(link().replace('https', 'http'))],
    ['a link with no file path', card(`https://github.com/Bohdanus/ph/blob/${A}`)],
    ['a link ending in a slash', card(`https://github.com/Bohdanus/ph/blob/${A}/src/`)],
    ['an empty path segment', card(link('src//a.ts'))],
    ['a dot segment', card(link('src/./a.ts'))],
    ['a final dot segment', card(link('src/.'))],
    ['a final parent segment', card(link('src/..'))],
    ['a path that is only a parent segment', card(link('..'))],
    ['a parent segment', card(link('../a.ts'))],
    ['a query string', card(link('src/a.ts', { tail: '?plain=1' }))],
    ['a receipt in the query string', card(link('src/a.ts', { tail: `?ref=${B}` }))],
    ['a line anchor of zero', card(link('src/a.ts', { tail: '#L0' }))],
    ['a malformed line anchor', card(link('src/a.ts', { tail: '#Lx' }))],
    ['an unfinished line range', card(link('src/a.ts', { tail: '#L10-' }))],
    ['a lower-case line anchor', card(link('src/a.ts', { tail: '#l10' }))],
    ['a short commit', card(link('src/a.ts', { sha: A.slice(0, 12) }))],
    ['a 39-character commit', card(link('src/a.ts', { sha: A.slice(0, 39) }))],
    ['a foreign owner', card(link('src/a.ts', { repo: 'someone/ph' }))],
    ['a foreign repository', card(link('src/a.ts', { repo: 'drguz69/other' }))],
    ['a repository that only starts with a known name', card(link('src/a.ts', { repo: 'Bohdanus/phx' }))],
    [
      'a repository with the known name as a prefix of a longer one',
      card(link('src/a.ts', { repo: 'Bohdanus/ph.evil' })),
    ],
    ['another host', card(link().replace('github.com', 'gitlab.com'))],
    ['a raw-content link', card(`https://raw.githubusercontent.com/Bohdanus/ph/${A}/src/a.ts`)],
    ['a commit link', card(`https://github.com/Bohdanus/ph/commit/${A}`)],
    ['a tree link', card(`https://github.com/Bohdanus/ph/tree/${A}/src`)],
    ['a compare link', card(`https://github.com/Bohdanus/ph/compare/${B}...${A}`)],
    ['an extra sentence', `${card()} The mask check is already in place.`],
    ['an extra sentence before the record', `Already fixed upstream. ${card()}`],
    ['another reasoning phrase', card(link(), 'dynamic reasoning; no test execution in this planning pass.')],
    [
      'another kind of source reasoning',
      card(link(), 'dynamic source reasoning; no test execution in this planning pass.'),
    ],
    ['another tail', card(link(), 'static source reasoning; tests pass.')],
    [
      'a source link claiming an implementation',
      card(link(), 'implemented and landed; no test execution in this planning pass.'),
    ],
    [
      'a source link claiming executed tests',
      card(link(), 'static source reasoning; all focused source tests executed and passing.'),
    ],
    ['a lower-case opening', card().replace('Exact source', 'exact source')],
    ['a missing opening', `${link()} ; ${NO_TEST}`],
    ['a missing separator', `Exact source ${link()} static source reasoning; no test execution in this planning pass.`],
    ['two records', `${card()} ${card(link('src/b.ts'))}`],
    ['a pinned link and an unpinned word', `${link()} later`],
    ['a record padded far beyond any planning pin', `${card()}${' '.repeat(2500)}`],
  ])('is held in the reconciliation lane: %s', (_name, evidence) => {
    expect(only(evidence)).toMatchObject(HELD);
  });

  it('knownShas judge real receipts only: the pin of a recognized record is never flagged stale', () => {
    expect(only(card(), { knownShas: [B] })).toMatchObject(FREE);
    // Held evidence is read exactly as before: every hex word counts, the link's commit included.
    expect(only(`${card()} merged as ${B}`, { knownShas: [A] }).reasons).toEqual([
      'proposed-with-landed-evidence',
      `stale-evidence-sha-not-on-canonical:${B}`,
    ]);
    expect(only(`${card()} merged as ${B}`, { knownShas: [B] }).reasons).toEqual([
      'proposed-with-landed-evidence',
      `stale-evidence-sha-not-on-canonical:${A}`,
    ]);
  });

  it('owners, claims, leases, states, dependencies, cycles and duplicates are decided exactly as without evidence', () => {
    const gates = (evidence) => {
      const e = { evidence, evidenceComplete: true };
      const rows = [
        row(P(1), [P(2)], 'Proposed', e),
        row(P(2), [], 'Proposed'),
        row(P(3), [], 'Proposed', { ...e, ownerAgentId: 'x', claimedUntil: '2026-12-12T18:00:00.000Z' }),
        row(P(4), [], 'Proposed', { ...e, ownerAgentId: 'x' }),
        row(P(5), [], 'Review', e),
        row(P(6), [], 'Done', e),
        row(P(7), [], 'In progress', e),
        row(P(8), ['PEWORK-404'], 'Proposed', e),
        row(P(9), [P(10)], 'Proposed', e),
        row(P(10), [P(9)], 'Proposed', e),
        row(P(11), [], 'Proposed', e),
        row(P(12), [], 'Proposed', e),
        { ...row(P(12), [], 'Proposed', e), id: 9012 },
        row(P(13), [], 'Proposed', { ...e, claimedUntil: '2026-12-12T06:00:00.000Z' }),
      ];
      return validateDispatch(snap(rows)).rows.map(({ code, lane, eligible, reasons }) => ({
        code,
        lane,
        eligible,
        reasons,
      }));
    };
    const without = gates(null);
    expect(gates(STORED[0])).toEqual(without);
    expect(gates(link())).toEqual(without);
    // The comparison is not vacuous: held evidence changes exactly the rows that are otherwise dispatchable.
    const held = gates(`${STORED[0]} merged as ${B}`);
    expect(held).not.toEqual(without);
    expect(without.find((r) => r.code === P(1)).reasons).toEqual(['unmet-hard-dependency:PEWORK-2(Proposed)']);
    expect(without.find((r) => r.code === P(11))).toMatchObject({ lane: 'dispatch', eligible: true });
    expect(without.filter((r) => r.reasons.includes('duplicate-code')).length).toBe(2);
    expect(held.find((r) => r.code === P(11))).toMatchObject({ lane: 'reconciliation', eligible: false });
  });

  it('isSourceOnlyRecord is a whole-record test and tolerates non-strings', () => {
    expect(isSourceOnlyRecord(STORED[1])).toBe(true);
    expect(isSourceOnlyRecord(`\n${STORED[1]}\n\n`)).toBe(true);
    expect(isSourceOnlyRecord(`${STORED[1]} extra`)).toBe(false);
    expect(isSourceOnlyRecord('')).toBe(false);
    expect(isSourceOnlyRecord('   ')).toBe(false);
    for (const value of [null, undefined, 42, {}, [STORED[1]], true]) expect(isSourceOnlyRecord(value)).toBe(false);
  });

  it('the single-card command line agrees: eligible for a recognized record, held for a mixed one, exit codes unchanged', () => {
    const check = (evidence) => {
      const files = {
        'snapshot.json': JSON.stringify(snap([row(P(1), [], 'Proposed', { evidence, evidenceComplete: true })])),
      };
      const out = [];
      const err = [];
      const rc = run(['snapshot.json', '--code', P(1)], {
        stdout: { write: (x) => out.push(x) },
        stderr: { write: (x) => err.push(x) },
        readText: (path) => files[path],
      });
      return { rc, out: out.join(''), err: err.join('') };
    };
    for (const text of STORED) expect(check(text)).toEqual({ rc: 0, out: 'PEWORK-1 eligible\n', err: '' });
    const held = check(`${STORED[0]} merged as ${B}`);
    expect(held).toMatchObject({ rc: 1, out: '' });
    expect(held.err).toContain('PEWORK-1 not eligible (reconciliation)');
    expect(held.err).toContain('proposed-with-landed-evidence');
  });
});

describe('the source-only exception needs whole evidence, and receipts are read in either case (PEWORK-405 review)', () => {
  const A = 'b5409e47ddd7ac93e23833ee2e516e0a4d6cfbbc';
  const B = '2c44eb8bc6e3b3523d128995979dcf73b81f2f7f';
  const RECORD = `Exact source https://github.com/Bohdanus/ph/blob/${A}/src/filters/mosaic.ts ; static source reasoning; no test execution in this planning pass.`;
  const NOTES = ` [2026-12-14] DONE-FOR-REVIEW. Commit ${B.slice(0, 9)} landed on local main. ${'Work was recorded and checked. '.repeat(40)}`;
  const DOC = readFileSync(join(import.meta.dirname, '..', '..', 'docs', 'KING-DISPATCH-VALIDATOR.md'), 'utf8').replace(
    /\r\n/g,
    '\n'
  );
  const SQL = DOC.match(/```sql\n([\s\S]*?)```/)[1];

  /**
   * What the documented snapshot query puts in a row for a stored evidence text: a JS twin of the SQL block in
   * docs/KING-DISPATCH-VALIDATOR.md (UUIDs removed, whole when 1000 characters or fewer, otherwise windows around
   * hex words in either case, and the completeness flag). The test 'the twin follows the documented query' pins the
   * parts of the SQL this relies on, so the twin cannot drift from the document unnoticed.
   */
  const asSnapshotRow = (stored) => {
    const e = String(stored ?? '').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ' ');
    if (e.length <= 1000) return { evidence: e === '' ? null : e, evidenceComplete: true };
    const windows = [...e.matchAll(/(.{0,90}\b[0-9a-f]{9,40}\b.{0,60})/gis)].map((m) => m[1]);
    return { evidence: windows.length ? windows.join(' ... ') : null, evidenceComplete: false };
  };
  const laneOfStored = (stored, extra = {}) =>
    byCode(validateDispatch(snap([row(P(1), [], 'Proposed', asSnapshotRow(stored))], extra)))[P(1)];
  const HELD = { lane: 'reconciliation', eligible: false };
  const FREE = { lane: 'dispatch', eligible: true, reasons: [] };

  it('the twin follows the documented query', () => {
    expect(SQL).toContain("'evidenceComplete', length(s.e) <= 1000");
    expect(SQL).toContain("case when length(s.e) <= 1000 then nullif(s.e, '')");
    expect(SQL).toContain("'(.{0,90}\\m[0-9a-f]{9,40}\\M.{0,60})', 'gi'");
    expect(SQL).toContain("'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', ' ', 'gi'");
    expect(asSnapshotRow(RECORD)).toEqual({ evidence: RECORD, evidenceComplete: true });
    expect(asSnapshotRow('')).toEqual({ evidence: null, evidenceComplete: true });
    expect(asSnapshotRow(null)).toEqual({ evidence: null, evidenceComplete: true });
    expect(asSnapshotRow('x'.repeat(1000)).evidenceComplete).toBe(true);
    expect(asSnapshotRow('x'.repeat(1001))).toEqual({ evidence: null, evidenceComplete: false });
  });

  it('a stored record that fits whole is dispatchable through the snapshot representation', () => {
    expect(laneOfStored(RECORD)).toMatchObject(FREE);
    expect(
      laneOfStored(`${RECORD} ; ${RECORD.replace('Exact source ', '')}`.replace(' ; https', ' ; https'))
    ).toMatchObject(HELD);
  });

  it('the same record with notes appended that push it past 1000 characters is windowed, incomplete and held', () => {
    const stored = `${RECORD}${NOTES}`;
    expect(stored.length).toBeGreaterThan(1000);
    const sent = asSnapshotRow(stored);
    expect(sent.evidenceComplete).toBe(false);
    expect(isSourceOnlyRecord(sent.evidence)).toBe(false);
    expect(laneOfStored(stored)).toMatchObject({ ...HELD, reasons: ['proposed-with-landed-evidence'] });
  });

  it('a long evidence whose only hex word is in capitals is still windowed, so its receipt is found (the old query lost it)', () => {
    const stored = `${'Planning notes without any commit. '.repeat(40)} merged as ${B.toUpperCase().slice(0, 12)} done`;
    const sent = asSnapshotRow(stored);
    expect(sent.evidence).toContain(B.toUpperCase().slice(0, 12));
    expect(laneOfStored(stored)).toMatchObject(HELD);
  });

  it('a recognized record on a row that says its evidence is truncated is held, with the reason', () => {
    const r = byCode(
      validateDispatch(snap([row(P(1), [], 'Proposed', { evidence: RECORD, evidenceComplete: false })]))
    )[P(1)];
    expect(r).toMatchObject({
      ...HELD,
      reasons: ['proposed-with-landed-evidence', 'source-only-record-not-trusted:evidence-truncated'],
    });
  });

  it.each([
    ['no field at all', undefined],
    ['null', null],
    ['the string "true"', 'true'],
    ['the number 1', 1],
    ['an object', {}],
    ['an array', [true]],
  ])('a recognized record on a row whose completeness is %s is held as unknown', (_name, value) => {
    const extra = value === undefined ? {} : { evidenceComplete: value };
    const r = byCode(validateDispatch(snap([row(P(1), [], 'Proposed', { evidence: RECORD, ...extra })])))[P(1)];
    expect(r).toMatchObject({
      ...HELD,
      reasons: ['proposed-with-landed-evidence', 'source-only-record-not-trusted:evidence-unknown'],
    });
  });

  it('only an explicit true frees a recognized record, and only the record: any other text keeps its reasons', () => {
    const freeRow = byCode(
      validateDispatch(snap([row(P(1), [], 'Proposed', { evidence: RECORD, evidenceComplete: true })]))
    )[P(1)];
    expect(freeRow).toMatchObject(FREE);
    for (const evidenceComplete of [true, false, undefined]) {
      const r = byCode(
        validateDispatch(snap([row(P(1), [], 'Proposed', { evidence: `${RECORD} merged as ${B}`, evidenceComplete })]))
      )[P(1)];
      expect(r).toMatchObject({ ...HELD, reasons: ['proposed-with-landed-evidence'] });
    }
  });

  it('a row with no evidence is dispatchable whatever it says about completeness', () => {
    for (const evidenceComplete of [true, false, undefined]) {
      const r = byCode(validateDispatch(snap([row(P(1), [], 'Proposed', { evidence: null, evidenceComplete })])))[P(1)];
      expect(r).toMatchObject(FREE);
    }
  });

  it('the completeness flag is part of the digest, and a snapshot without it keeps the digest it always had', () => {
    const base = row(P(1), [], 'Proposed', { evidence: RECORD });
    const digestOf = (extra) => snapshotDigest(snap([{ ...base, ...extra }]));
    const without = digestOf({});
    expect(digestOf({ evidenceComplete: undefined })).toBe(without);
    const whole = digestOf({ evidenceComplete: true });
    const cut = digestOf({ evidenceComplete: false });
    expect(new Set([without, whole, cut]).size).toBe(3);
  });

  it('the single-card command line holds a truncated record and prints the reason', () => {
    const check = (rowExtra) => {
      const files = {
        'snapshot.json': JSON.stringify(snap([row(P(1), [], 'Proposed', { evidence: RECORD, ...rowExtra })])),
      };
      const out = [];
      const err = [];
      const rc = run(['snapshot.json', '--code', P(1)], {
        stdout: { write: (x) => out.push(x) },
        stderr: { write: (x) => err.push(x) },
        readText: (path) => files[path],
      });
      return { rc, out: out.join(''), err: err.join('') };
    };
    expect(check({ evidenceComplete: true })).toEqual({ rc: 0, out: 'PEWORK-1 eligible\n', err: '' });
    const cut = check({ evidenceComplete: false });
    expect(cut).toMatchObject({ rc: 1, out: '' });
    expect(cut.err).toContain('source-only-record-not-trusted:evidence-truncated');
    const unknown = check({});
    expect(unknown).toMatchObject({ rc: 1, out: '' });
    expect(unknown.err).toContain('source-only-record-not-trusted:evidence-unknown');
  });

  it('the manifest lists a complete record and leaves out a truncated one', () => {
    const rows = [
      row(P(1), [], 'Proposed', { evidence: RECORD, evidenceComplete: true }),
      row(P(2), [], 'Proposed', { evidence: RECORD, evidenceComplete: false }),
      row(P(3), [], 'Proposed', { evidence: RECORD }),
    ];
    expect(validateDispatch(snap(rows)).manifest).toEqual([P(1)]);
  });

  describe('receipts in capitals', () => {
    const record = (sha) =>
      `Exact source https://github.com/Bohdanus/ph/blob/${sha}/src/filters/mosaic.ts ; static source reasoning; no test execution in this planning pass.`;
    const whole = (evidence, extra = {}) => laneOfStored(evidence, extra);

    it.each([
      ['a candidate hash after the record', `${RECORD} Candidate ${A.toUpperCase()}`],
      ['a landing hash before the record', `Landed ${B.toUpperCase()}; ${RECORD}`],
      ['the record plus a receipt in capitals', `${RECORD} merged as ${B.toUpperCase()}`],
      ['the record plus a receipt in mixed case', `${RECORD} merged as ${B.slice(0, 10).toUpperCase()}${B.slice(10)}`],
      ['a receipt in capitals alone', B.toUpperCase()],
      ['a short receipt in capitals', `commit ${B.slice(0, 9).toUpperCase()}`],
      ['the longest receipt in capitals', `commit ${B.toUpperCase()}`],
      ['the link itself with its commit in capitals', record(A.toUpperCase())],
      ['the link with a mixed-case commit', record(`${A.slice(0, 20).toUpperCase()}${A.slice(20)}`)],
    ])('is held: %s', (_name, evidence) => {
      expect(whole(evidence)).toMatchObject({ ...HELD, reasons: ['proposed-with-landed-evidence'] });
    });

    it('is still dispatchable when the record is whole and lower case, with no other hex word', () => {
      expect(whole(RECORD)).toMatchObject(FREE);
    });

    it('knownShas are compared in lower case, and the stale reason is printed in lower case', () => {
      const upper = B.toUpperCase();
      expect(whole(`merged as ${upper}`, { knownShas: [B] }).reasons).toEqual(['proposed-with-landed-evidence']);
      expect(whole(`merged as ${upper}`, { knownShas: [A] }).reasons).toEqual([
        'proposed-with-landed-evidence',
        `stale-evidence-sha-not-on-canonical:${B}`,
      ]);
      expect(whole(`merged as ${upper.slice(0, 9)}`, { knownShas: [B] }).reasons).toEqual([
        'proposed-with-landed-evidence',
      ]);
    });
  });
});

// A clean verdict already counts a Review prerequisite, so the receipt rules are shown on an In progress one.
describe('partial interface receipts', () => {
  const rows = () => [row(P(10), [P(89)]), row(P(11), [P(89)]), row(P(89), [], 'In progress')];

  it('satisfy a hard edge only for a named dependent with a non-empty slice; the whole card is still not Done', () => {
    const receipts = [{ code: P(89), slice: 'resolver-interface', acceptedBy: [P(10)] }];
    const r = byCode(validateDispatch(snap(rows(), { partialReceipts: receipts })));
    expect(r[P(10)]).toMatchObject({
      eligible: true,
      reasons: [],
      notes: ['partial-receipt-accepted:PEWORK-89:resolver-interface'],
    });
    expect(r[P(11)]).toMatchObject({ eligible: false, reasons: ['unmet-hard-dependency:PEWORK-89(In progress)'] });
    expect(r[P(89)].lane).toBe('claimed');
  });

  it('a receipt with an empty slice, a missing acceptedBy or another card code is ignored', () => {
    for (const receipts of [
      [{ code: P(89), slice: '', acceptedBy: [P(10)] }],
      [{ code: P(89), slice: 's' }],
      [{ code: P(90), slice: 's', acceptedBy: [P(10)] }],
      [{ code: P(89), slice: 's', acceptedBy: [P(11)] }],
    ]) {
      expect(byCode(validateDispatch(snap(rows(), { partialReceipts: receipts })))[P(10)].eligible).toBe(false);
    }
  });

  it('a receipt with a blank or non-string slice, or a non-list acceptedBy, certifies nothing', () => {
    for (const receipt of [
      { code: P(89), slice: '   ', acceptedBy: [P(10)] },
      { code: P(89), slice: '\t\n', acceptedBy: [P(10)] },
      { code: P(89), slice: '\u200B', acceptedBy: [P(10)] },
      { code: P(89), slice: ' \u200B\u200C\u2060\uFEFF ', acceptedBy: [P(10)] },
      { code: P(89), slice: 7, acceptedBy: [P(10)] },
      { code: P(89), acceptedBy: [P(10)] },
      { code: P(89), slice: 's', acceptedBy: P(10) },
    ]) {
      expect(
        byCode(validateDispatch(snap(rows(), { partialReceipts: [receipt] })))[P(10)],
        receipt.slice
      ).toMatchObject({
        eligible: false,
        reasons: ['unmet-hard-dependency:PEWORK-89(In progress)'],
        notes: [],
      });
    }
  });

  it('do not certify a prerequisite whose own identity is unusable (PEWORK-1312)', () => {
    const receipts = [{ code: P(1), slice: 'api', acceptedBy: [P(3)] }];
    const judge = (first, others = []) =>
      byCode(validateDispatch(snap([first, ...others, row(P(3), [P(1)])], { partialReceipts: receipts })))[P(3)];
    const shared = judge(row(P(1), [], 'In progress', { id: 'same' }), [row(P(2), [], 'In progress', { id: 'same' })]);
    expect(shared).toMatchObject({
      lane: 'blocked',
      eligible: false,
      reasons: ['unusable-dependency:PEWORK-1:duplicate-row-id'],
      notes: [],
    });
    for (const id of [
      undefined,
      null,
      '',
      '  ',
      '\t\n',
      '\u200B',
      ' \u200B\u2060 ',
      ['same'],
      { value: 'same' },
      true,
    ]) {
      expect(judge(row(P(1), [], 'In progress', { id })), JSON.stringify(id)).toMatchObject({
        eligible: false,
        reasons: ['unusable-dependency:PEWORK-1:malformed-row:id'],
        notes: [],
      });
    }
    expect(judge(row(P(1), [], 'In progress'), [row(P(1), [], 'In progress')])).toMatchObject({
      eligible: false,
      reasons: ['unknown-dependency:PEWORK-1:unknown-code'],
      notes: [],
    });
    // Control: a unique, well-formed prerequisite with the same receipt still works.
    expect(judge(row(P(1), [], 'In progress'), [row(P(2), [], 'In progress')])).toMatchObject({
      eligible: true,
      reasons: [],
      notes: ['partial-receipt-accepted:PEWORK-1:api'],
    });
  });

  it('two usable receipts for one edge give the same note in any order', () => {
    const receipts = ['b', 'a'].map((slice) => ({ code: P(89), slice, acceptedBy: [P(10)] }));
    for (const partialReceipts of [receipts, [...receipts].reverse()])
      expect(byCode(validateDispatch(snap(rows(), { partialReceipts })))[P(10)].notes).toEqual([
        'partial-receipt-accepted:PEWORK-89:a',
      ]);
  });
});

describe('publication verdict (PEWORK-2222)', () => {
  const judge = (verdict, state = 'Done', extra = {}) =>
    byCode(
      validateDispatch(
        snap([row(P(1), [P(2)], 'Proposed', { publicationBlockers: verdict }), row(P(2), [], state)], extra)
      )
    )[P(1)];

  it('does not release a Done prerequisite without the database verdict, and reports each blocker', () => {
    for (const absent of [undefined, null, 'clean', {}])
      expect(judge(absent), JSON.stringify(absent)).toMatchObject({
        eligible: false,
        reasons: ['publication-unverified'],
      });
    expect(judge(['publication-receipt-revoked:PEWORK-2'])).toMatchObject({
      eligible: false,
      reasons: ['unpublished:publication-receipt-revoked:PEWORK-2'],
    });
  });

  it('counts a published Review or Ready prerequisite, but no unsettled one', () => {
    for (const state of ['Review', 'Ready for publication', 'Done'])
      expect(judge([], state).eligible, state).toBe(true);
    for (const state of ['Proposed', 'Claimed', 'In progress', 'Blocked'])
      expect(judge([], state).eligible, state).toBe(false);
  });

  it('gates every edge kind the claim gates, and a partial receipt does not replace the verdict', () => {
    const classification = { [`${P(1)}>${P(2)}`]: 'related' };
    expect(judge(['publication-receipt-missing:PEWORK-2'], 'Done', { classification }).eligible).toBe(false);
    const partialReceipts = [{ code: P(2), slice: 'api', acceptedBy: [P(1)] }];
    expect(judge(undefined, 'Review', { partialReceipts }).eligible).toBe(false);
  });

  it('accepts a PEDEC edge only under a clean verdict, and needs none for a card without dependencies', () => {
    const decision = (verdict) =>
      byCode(validateDispatch(snap([row(P(1), ['PEDEC-7'], 'Proposed', { publicationBlockers: verdict })])))[P(1)];
    expect(decision([]).eligible).toBe(true);
    expect(decision(['decision-not-approved:PEDEC-7']).eligible).toBe(false);
    expect(
      byCode(validateDispatch(snap([row(P(3), [], 'Proposed', { publicationBlockers: undefined })])))[P(3)]
    ).toMatchObject({ eligible: true, reasons: [] });
  });

  it('changes the digest and the delta verdict when a receipt is revoked', () => {
    const before = snap([row(P(1), [P(2)]), row(P(2), [], 'Done')]);
    const after = structuredClone(before);
    after.rows[0].publicationBlockers = ['publication-receipt-revoked:PEWORK-2'];
    expect(snapshotDigest(after)).not.toBe(snapshotDigest(before));
    const delta = compareDispatchSnapshots({
      code: P(1),
      expectedPriorDigest: snapshotDigest(before),
      prior: before,
      fresh: after,
    });
    expect(delta.verdict).toBe('changed');
    expect(delta.rows[0].changes).toContainEqual({
      field: 'publicationBlockers',
      before: [],
      after: ['publication-receipt-revoked:PEWORK-2'],
    });
  });
});

describe('determinism and the digest', () => {
  const rows = () => [...clusterRows(), ...external()];

  it('the report is identical for any row order and any dependency order', () => {
    const a = validateDispatch(snap(rows()));
    const shuffled = rows()
      .reverse()
      .map((r) => ({ ...r, dependencies: [...r.dependencies].reverse() }));
    const b = validateDispatch(snap(shuffled));
    expect(JSON.stringify(b.rows.map(({ id, ...rest }) => rest))).toBe(
      JSON.stringify(a.rows.map(({ id, ...rest }) => rest))
    );
    expect(b.hardCycles).toEqual(a.hardCycles);
    expect(b.order).toEqual(a.order);
    expect(b.proposedEdgeDeltas).toEqual(a.proposedEdgeDeltas);
  });

  it('the digest ignores order but changes with any field that can change a result', () => {
    const base = snap(rows());
    const d = snapshotDigest(base);
    const same = { ...base, rows: [...base.rows].reverse() };
    expect(snapshotDigest(same)).toBe(d);
    expect(snapshotDigest({ ...base, now: '2026-12-13T12:00:00.000Z' })).not.toBe(d);
    expect(snapshotDigest({ ...base, phase: 'closure' })).not.toBe(d);
    expect(snapshotDigest({ ...base, classification: { 'PEWORK-250>PEWORK-251': 'related' } })).not.toBe(d);
    const edited = base.rows.map((r) => (r.code === P(257) ? { ...r, state: 'Done' } : r));
    expect(snapshotDigest({ ...base, rows: edited })).not.toBe(d);
    expect(d).toMatch(/^[0-9a-f]{64}$/);
  });

  describe('every field of the canonical form is in the digest, and only order is ignored', () => {
    const full = () =>
      snap(
        [
          row(P(1), [P(2), P(3)], 'Proposed', {
            id: 11,
            ownerAgentId: 'agent-a',
            attempt: 1,
            claimedUntil: '2026-12-12T18:00:00.000Z',
            evidence: 'planned only',
          }),
          row(P(2), [], 'Done', { id: 12 }),
          row(P(3), [], 'Review', { id: 13 }),
        ],
        {
          version: 'v1',
          classification: { 'PEWORK-1>PEWORK-2': 'related', 'PEWORK-1>PEWORK-3': 'decision' },
          partialReceipts: [
            { code: P(3), slice: 'api', acceptedBy: [P(1), P(9)] },
            { code: P(3), slice: 'ui', acceptedBy: [P(1)] },
          ],
          knownShas: ['aaaaaaaaa', 'bbbbbbbbb'],
        }
      );
    const withRow = (edit) => {
      const base = full();
      return { ...base, rows: base.rows.map((r, i) => (i === 0 ? { ...r, ...edit } : r)) };
    };

    it('changes when any one input changes', () => {
      const d = snapshotDigest(full());
      const changed = {
        version: { ...full(), version: 'v2' },
        versionRemoved: { ...full(), version: undefined },
        now: { ...full(), now: '2026-12-12T12:00:00.001Z' },
        phase: { ...full(), phase: 'closure' },
        classificationValue: {
          ...full(),
          classification: { 'PEWORK-1>PEWORK-2': 'hard', 'PEWORK-1>PEWORK-3': 'decision' },
        },
        classificationKey: {
          ...full(),
          classification: { 'PEWORK-1>PEWORK-2': 'related', 'PEWORK-1>PEWORK-4': 'decision' },
        },
        receiptCode: {
          ...full(),
          partialReceipts: [{ code: P(2), slice: 'api', acceptedBy: [P(1), P(9)] }, full().partialReceipts[1]],
        },
        receiptSlice: {
          ...full(),
          partialReceipts: [{ code: P(3), slice: 'api2', acceptedBy: [P(1), P(9)] }, full().partialReceipts[1]],
        },
        receiptAcceptedBy: {
          ...full(),
          partialReceipts: [{ code: P(3), slice: 'api', acceptedBy: [P(1)] }, full().partialReceipts[1]],
        },
        receiptRemoved: { ...full(), partialReceipts: full().partialReceipts.slice(1) },
        knownShaChanged: { ...full(), knownShas: ['aaaaaaaaa', 'ccccccccc'] },
        knownShaRemoved: { ...full(), knownShas: ['aaaaaaaaa'] },
        rowCode: withRow({ code: P(4) }),
        rowId: withRow({ id: 99 }),
        rowState: withRow({ state: 'Claimed' }),
        rowOwner: withRow({ ownerAgentId: 'agent-b' }),
        rowAttempt: withRow({ attempt: 2 }),
        rowClaimedUntil: withRow({ claimedUntil: '2026-12-12T18:00:00.001Z' }),
        rowEvidence: withRow({ evidence: 'planned and more' }),
        rowDependencyChanged: withRow({ dependencies: [P(2), P(4)] }),
        rowDependencyRemoved: withRow({ dependencies: [P(2)] }),
        rowDependencyDuplicated: withRow({ dependencies: [P(2), P(3), P(3)] }),
        rowAdded: { ...full(), rows: [...full().rows, row(P(5), [])] },
      };
      const seen = new Map([[d, 'the unchanged snapshot']]);
      for (const [name, snapshot] of Object.entries(changed)) {
        const digest = snapshotDigest(snapshot);
        expect(seen.get(digest), `${name} must not share a digest with ${seen.get(digest)}`).toBeUndefined();
        seen.set(digest, name);
      }
    });

    it('is the same for any order of rows, dependencies, classification keys, receipts, acceptedBy and knownShas', () => {
      const d = snapshotDigest(full());
      const base = full();
      const reordered = {
        ...base,
        rows: base.rows.map((r) => ({ ...r, dependencies: [...r.dependencies].reverse() })).reverse(),
        classification: Object.fromEntries(Object.entries(base.classification).reverse()),
        partialReceipts: base.partialReceipts.map((p) => ({ ...p, acceptedBy: [...p.acceptedBy].reverse() })).reverse(),
        knownShas: [...base.knownShas].reverse(),
      };
      expect(snapshotDigest(reordered)).toBe(d);
      // each of the six reorderings on its own
      expect(snapshotDigest({ ...base, rows: [...base.rows].reverse() })).toBe(d);
      expect(
        snapshotDigest({ ...base, rows: base.rows.map((r) => ({ ...r, dependencies: [...r.dependencies].reverse() })) })
      ).toBe(d);
      expect(
        snapshotDigest({ ...base, classification: Object.fromEntries(Object.entries(base.classification).reverse()) })
      ).toBe(d);
      expect(snapshotDigest({ ...base, partialReceipts: [...base.partialReceipts].reverse() })).toBe(d);
      expect(
        snapshotDigest({
          ...base,
          partialReceipts: base.partialReceipts.map((p) => ({ ...p, acceptedBy: [...p.acceptedBy].reverse() })),
        })
      ).toBe(d);
      expect(snapshotDigest({ ...base, knownShas: [...base.knownShas].reverse() })).toBe(d);
    });

    it('does not depend on the process locale: ties are broken by code unit, so a capital letter sorts before a small one', () => {
      // `'a'.localeCompare('B')` is negative in every ICU locale that is not C; code-unit order puts 'B' first.
      const receipts = [
        { code: P(1), slice: 'a', acceptedBy: [] },
        { code: P(1), slice: 'B', acceptedBy: [] },
      ];
      // No publication verdict: a snapshot without the field keeps the digest it had before the field existed.
      const base = snap([row(P(1), [], 'Proposed', { id: 1, publicationBlockers: undefined })], {
        partialReceipts: receipts,
      });
      const d = snapshotDigest(base);
      expect(snapshotDigest({ ...base, partialReceipts: [...receipts].reverse() })).toBe(d);
      // The digest of the code-unit canonical form, pinned: it is the same on every host and every locale.
      expect(d).toBe('4612504be8529223b8686af0b0aabb63f9d887fa5ad872287c36efcfe5d40d23');
      const dupRows = [row(P(1), [], 'Proposed', { id: 'a' }), row(P(1), [], 'Proposed', { id: 'B' })];
      expect(validateDispatch(snap(dupRows)).rows.map((r) => r.id)).toEqual(['B', 'a']);
      expect(validateDispatch(snap([...dupRows].reverse())).rows.map((r) => r.id)).toEqual(['B', 'a']);
      const sameCodeDigest = snapshotDigest(snap(dupRows));
      expect(snapshotDigest(snap([...dupRows].reverse()))).toBe(sameCodeDigest);
    });
  });

  it('is pure: the input snapshot is not modified', () => {
    const input = snap(rows(), { classification: { 'PEWORK-250>PEWORK-251': 'related' } });
    const before = JSON.stringify(input);
    validateDispatch(input);
    expect(JSON.stringify(input)).toBe(before);
  });

  it('the CSV has one line per row, a header, and quotes cells that need it', () => {
    const csv = reportToCsv(validateDispatch(snap([row(P(1), ['a,b "c"']), row(P(2), [], 'Done')])));
    const lines = csv.trimEnd().split('\n');
    expect(lines[0]).toBe('code,id,state,lane,eligible,reasons');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('"unknown-dependency:a,b ""c"":unknown-code"');
  });

  it('the CSV quotes a cell with a carriage return, a line feed, a comma or a quote, and leaves a plain cell bare', () => {
    const plain = reportToCsv({
      rows: [{ code: 'A-1', id: 1, state: 'Proposed', lane: 'dispatch', eligible: true, reasons: [] }],
    });
    expect(plain).toBe('code,id,state,lane,eligible,reasons\nA-1,1,Proposed,dispatch,true,\n');
    for (const [cell, quoted] of [
      ['a\rb', '"a\rb"'],
      ['a\nb', '"a\nb"'],
      ['a,b', '"a,b"'],
      ['a"b', '"a""b"'],
    ]) {
      const csv = reportToCsv({
        rows: [{ code: cell, id: 1, state: 'Proposed', lane: 'blocked', eligible: false, reasons: [] }],
      });
      expect(csv, JSON.stringify(cell)).toBe(
        `code,id,state,lane,eligible,reasons\n${quoted},1,Proposed,blocked,false,\n`
      );
    }
    // through the real report: a dependency token that ends in a carriage return is malformed and is quoted as a cell
    const csv = reportToCsv(validateDispatch(snap([row(P(1), ['PEWORK-9\r'])])));
    expect(csv).toContain('"unknown-dependency:PEWORK-9\r:malformed-token"');
  });
});

describe('CSV text a spreadsheet would read as a formula', () => {
  const cellFor = (code) =>
    reportToCsv({ rows: [{ code, id: -1, state: 'Proposed', lane: 'blocked', eligible: false, reasons: [] }] }).slice(
      'code,id,state,lane,eligible,reasons\n'.length,
      -',-1,Proposed,blocked,false,\n'.length
    );

  it('marks formula-leading text as text, also behind whitespace and in full width', () => {
    for (const [code, cell] of [
      ['=1+1', "'=1+1"],
      ['+SUM(A1)', "'+SUM(A1)"],
      ['-2', "'-2"],
      ['@cmd', "'@cmd"],
      ['  =A1', "'  =A1"],
      ['\tplain', "'\tplain"],
      ['\rplain', '"\'\rplain"'],
      ['\nplain', '"\'\nplain"'],
      ['\n=A1', '"\'\n=A1"'],
      ['\uFF1D1', "'\uFF1D1"],
      ['=HYPERLINK("x","y")', '"\'=HYPERLINK(""x"",""y"")"'],
    ]) {
      expect(cellFor(code), JSON.stringify(code)).toBe(cell);
    }
  });

  it('leaves ordinary labels and negative numbers alone', () => {
    for (const code of ['PEWORK-1', 'REVIEW-SUMMARY', 'a=b', 'x - y', 'me@host', ' plain', '']) {
      expect(cellFor(code), JSON.stringify(code)).toBe(code);
    }
  });
});

describe('input validation', () => {
  it('rejects a malformed snapshot with a TypeError and reports a malformed row instead of dropping it', () => {
    for (const bad of [
      null,
      [],
      {},
      { now: 'x', rows: [] },
      { now: NOW },
      { now: NOW, rows: [{ code: 'A' }] },
      { now: NOW, rows: [], phase: 'weekly' },
    ]) {
      expect(() => validateDispatch(bad), JSON.stringify(bad)).toThrow(TypeError);
    }
    const report = validateDispatch(
      snap([
        { code: '', id: 1, state: 'Proposed', dependencies: [] },
        { code: P(1), id: null, state: '', dependencies: [] },
      ])
    );
    expect(report.rows).toHaveLength(2);
    expect(
      report.rows.every((r) => r.eligible === false && r.reasons.some((x) => x.startsWith('malformed-row'))),
      JSON.stringify(report.rows)
    ).toBe(true);
  });
});

/** All pairs (a, b) with a reaching b and b reaching a, by transitive closure: an oracle with nothing in common with Tarjan. */
const oracleComponents = (n, edges) => {
  const reach = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => i === j));
  for (const [a, b] of edges) reach[a][b] = true;
  for (let k = 0; k < n; k++)
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if (reach[i][k] && reach[k][j]) reach[i][j] = true;
  const seen = new Set();
  const out = [];
  for (let i = 0; i < n; i++) {
    if (seen.has(i)) continue;
    const comp = [];
    for (let j = 0; j < n; j++) if (reach[i][j] && reach[j][i]) comp.push(j);
    comp.forEach((c) => seen.add(c));
    out.push(comp);
  }
  return out;
};

describe('the strongly connected component routine', () => {
  const lcg = (seed) => {
    let s = seed >>> 0;
    return (n) => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0), (s >>> 8) % n);
  };

  it('matches a transitive-closure oracle on 600 seeded random graphs of up to 9 nodes', () => {
    const next = lcg(273);
    for (let g = 0; g < 600; g++) {
      const n = 1 + next(9);
      const edges = [];
      for (let k = next(n * 3); k > 0; k--) edges.push([next(n), next(n)]);
      const ids = Array.from({ length: n }, (_, i) => P(i + 1));
      const map = new Map(ids.map((id) => [id, []]));
      for (const [a, b] of edges) if (!map.get(ids[a]).includes(ids[b])) map.get(ids[a]).push(ids[b]);
      for (const list of map.values()) list.sort(compareCodes);
      const got = stronglyConnectedComponents(ids, map)
        .map((c) => c.join(','))
        .sort();
      const want = oracleComponents(n, edges)
        .map((c) =>
          c
            .map((i) => ids[i])
            .sort(compareCodes)
            .join(',')
        )
        .sort();
      expect(got, JSON.stringify(edges)).toEqual(want);
    }
  });

  it('returns components with dependencies first (reverse topological order of the condensation)', () => {
    const map = new Map([
      [P(1), [P(2)]],
      [P(2), [P(3)]],
      [P(3), []],
    ]);
    expect(stronglyConnectedComponents([P(1), P(2), P(3)], map)).toEqual([[P(3)], [P(2)], [P(1)]]);
  });

  it('survives a 50000-long chain and a 50000-node cycle without a stack overflow', () => {
    const n = 50_000;
    const ids = Array.from({ length: n }, (_, i) => P(i + 1));
    const chain = new Map(ids.map((id, i) => [id, i + 1 < n ? [ids[i + 1]] : []]));
    expect(stronglyConnectedComponents(ids, chain)).toHaveLength(n);
    const ring = new Map(ids.map((id, i) => [id, [ids[(i + 1) % n]]]));
    const comps = stronglyConnectedComponents(ids, ring);
    expect(comps).toHaveLength(1);
    expect(comps[0]).toHaveLength(n);
  });

  it('codes sort by prefix then number: PEWORK-9 before PEWORK-10, PEDEC before PEWORK', () => {
    expect(['PEWORK-10', 'PEWORK-9', 'PEDEC-100', 'PEWORK-2'].sort(compareCodes)).toEqual([
      'PEDEC-100',
      'PEWORK-2',
      'PEWORK-9',
      'PEWORK-10',
    ]);
  });
});

describe('the command line', () => {
  let files = {};
  const capture = () => {
    const out = [];
    const err = [];
    return {
      io: {
        stdout: { write: (s) => out.push(s) },
        stderr: { write: (s) => err.push(s) },
        readText: (path) => {
          if (!(path in files)) throw new Error(`ENOENT: ${path}`);
          return files[path];
        },
      },
      out,
      err,
    };
  };
  const withFile = (content, fn) => {
    files = { 'snapshot.json': content };
    return fn('snapshot.json');
  };
  const snapshotText = JSON.stringify(snap([row(P(1), [P(2)]), row(P(2), [], 'Done')]));

  it('prints the JSON report, the CSV, or the manifest, and returns 0', () => {
    withFile(snapshotText, (path) => {
      const json = capture();
      expect(run([path], json.io)).toBe(0);
      expect(JSON.parse(json.out.join('')).manifest).toEqual([P(1)]);
      const csv = capture();
      expect(run([path, '--csv'], csv.io)).toBe(0);
      expect(csv.out.join('')).toContain('PEWORK-1,');
      const manifest = capture();
      expect(run([path, '--manifest'], manifest.io)).toBe(0);
      expect(manifest.out.join('')).toBe('PEWORK-1\n');
    });
  });

  it('returns 2 with a message for a missing file, bad JSON, a malformed snapshot, or bad arguments, and writes nothing to stdout', () => {
    for (const argv of [[], ['/no/such/file.json'], ['--bogus-only', '--csv', 'extra']]) {
      const c = capture();
      expect(run(argv, c.io), JSON.stringify(argv)).toBe(2);
      expect(c.out).toEqual([]);
    }
    withFile('{not json', (path) => {
      const c = capture();
      expect(run([path], c.io)).toBe(2);
      expect(c.out).toEqual([]);
    });
    withFile('{"now":"2026-12-12T00:00:00Z"}', (path) => {
      const c = capture();
      expect(run([path], c.io)).toBe(2);
      expect(c.err.join('')).toContain('rows must be an array');
    });
  });

  it('--help prints usage to stderr and returns 0', () => {
    const c = capture();
    expect(run(['--help'], c.io)).toBe(0);
    expect(c.err.join('')).toContain('Usage');
  });
  describe('the single-card check (--code)', () => {
    const rows = [
      row(P(1), []),
      row(P(2), [P(3)]),
      row(P(3), []),
      row(P(4), [], 'Proposed', { ownerAgentId: 'x', claimedUntil: '2026-12-12T18:00:00.000Z' }),
      row(P(5), []),
      { ...row(P(5), []), id: 9005 },
      row(P(6), ['PEWORK-404']),
      row(P(7), [], 'Review'),
      row(P(8), [], 'Proposed', { evidence: 'landed in 2c44eb8bc' }),
    ];
    const text = JSON.stringify(snap(rows));
    const check = (argv) => {
      files = { 'snapshot.json': text };
      const c = capture();
      const rc = run(['snapshot.json', ...argv], c.io);
      return { rc, out: c.out.join(''), err: c.err.join('') };
    };

    it('exits 0 with one line on stdout for an eligible card, and prints nothing to stderr', () => {
      expect(check(['--code', P(1)])).toEqual({ rc: 0, out: 'PEWORK-1 eligible\n', err: '' });
    });

    it('exits 1 for every kind of ineligible card, with the lane and each reason on stderr and nothing on stdout', () => {
      const cases = {
        [P(2)]: ['blocked', 'unmet-hard-dependency:PEWORK-3(Proposed)'],
        [P(4)]: ['claimed', 'claimed-lease-active'],
        [P(6)]: ['blocked', 'unknown-dependency:PEWORK-404:unknown-code'],
        [P(7)]: ['review', 'review-is-not-done'],
        [P(8)]: ['reconciliation', 'proposed-with-landed-evidence'],
      };
      for (const [code, [lane, reason]] of Object.entries(cases)) {
        const r = check(['--code', code]);
        expect(r.rc, code).toBe(1);
        expect(r.out, code).toBe('');
        expect(r.err, code).toContain(`${code} not eligible (${lane})`);
        expect(r.err, code).toContain(`- ${reason}`);
      }
    });

    it('a code that is not in the snapshot is exit 1 with reason unknown-code, never exit 0', () => {
      const r = check(['--code', 'PEWORK-999']);
      expect(r).toEqual({ rc: 1, out: '', err: 'PEWORK-999 not eligible (not-in-snapshot)\n  - unknown-code\n' });
    });

    it('a duplicated code is exit 1 and names the duplicate, even though one of its rows looks fine', () => {
      const r = check(['--code', P(5)]);
      expect(r.rc).toBe(1);
      expect(r.err).toContain('- duplicate-code');
    });

    it('the answer matches the full report for every row of the fixture', () => {
      const report = validateDispatch(snap(rows));
      for (const code of [...new Set(rows.map((r) => r.code))]) {
        const expected = report.rows.filter((r) => r.code === code).every((r) => r.eligible) ? 0 : 1;
        expect(check(['--code', code]).rc, code).toBe(expected);
      }
    });

    it('is a usage error (exit 2, nothing on stdout) when the code is missing, empty or combined with another output mode', () => {
      for (const argv of [
        ['--code'],
        ['--code', ''],
        ['--code', P(1), '--csv'],
        ['--code', P(1), '--manifest'],
        ['--csv', '--code', P(1)],
        ['--code', P(1), '--code', P(2)],
        ['--code', P(1), 'extra'],
      ]) {
        const r = check(argv);
        expect(r.rc, JSON.stringify(argv)).toBe(2);
        expect(r.out, JSON.stringify(argv)).toBe('');
        expect(r.err, JSON.stringify(argv)).toContain('Usage');
      }
    });

    it('an eligible card that depends on a partial receipt says so on stdout, one note line per receipt', () => {
      const receipts = [{ code: P(89), slice: 'resolver-interface', acceptedBy: [P(10)] }];
      files = {
        'snapshot.json': JSON.stringify(
          snap([row(P(10), [P(89)]), row(P(89), [], 'In progress')], { partialReceipts: receipts })
        ),
      };
      const c = capture();
      expect(run(['snapshot.json', '--code', P(10)], c.io)).toBe(0);
      expect(c.out.join('')).toBe(
        'PEWORK-10 eligible\n  note: partial-receipt-accepted:PEWORK-89:resolver-interface\n'
      );
      expect(c.err).toEqual([]);
    });

    it('keeps every earlier mode working: bare report, --csv, --manifest, --help', () => {
      expect(check([]).rc).toBe(0);
      expect(check(['--csv']).out.startsWith('code,id,state,lane,eligible,reasons')).toBe(true);
      expect(check(['--manifest']).out).toBe('PEWORK-1\nPEWORK-3\n');
      expect(check(['--help']).rc).toBe(2); // --help after the path is not the first argument: unchanged usage error
    });

    it('a malformed or missing snapshot is still exit 2 in this mode', () => {
      files = { 'snapshot.json': '{broken' };
      const c = capture();
      expect(run(['snapshot.json', '--code', P(1)], c.io)).toBe(2);
      expect(c.out).toEqual([]);
    });
  });
});

describe('read-only guarantee', () => {
  it('the library and the CLI import no database client, no network, no child process and write no file', async () => {
    const { readFileSync } = await import('node:fs');
    for (const file of ['scripts/lib/dispatch-validator.mjs', 'scripts/king-dispatch-validator.mjs']) {
      const source = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      expect(source, file).not.toMatch(
        /supabase|node:http|node:https|node:net|fetch\(|child_process|writeFile|appendFile|unlink|rmSync|mkdirSync/
      );
    }
  });
});

describe('recycled attempt disposition', () => {
  const agent = '11111111-1111-4111-8111-111111111111';
  const disposition = (overrides = {}) => ({
    source: 'king-work-item-event',
    code: 'PEWORK-1',
    workItemId: 1,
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
    ...overrides,
  });
  const result = (extra = {}, verifiedDispositionFingerprints) =>
    validateDispatch(
      {
        now: NOW,
        rows: [{ code: 'PEWORK-1', id: 1, state: 'Proposed', attempt: 1, dependencies: [], ...extra }],
      },
      { verifiedDispositionFingerprints }
    ).rows[0];

  it('holds a recycled card without attributable disposition even when evidence has no SHA', () => {
    expect(result().lane).toBe('reconciliation');
    expect(result({ attempt: 0 }).eligible).toBe(true);
    const receipt = disposition();
    expect(result({ priorAttemptDisposition: receipt }).eligible).toBe(false);
    expect(result({ priorAttemptDisposition: receipt }, new Set([dispositionFingerprint(receipt)])).eligible).toBe(
      true
    );
    expect(result({ attempt: 0, priorAttemptDisposition: receipt }).eligible).toBe(false);
  });

  it.each([
    { kind: 'candidate-preserved' },
    { kind: 'unknown' },
    { source: 'unverified' },
    { workItemId: 2 },
    { workItemId: '1' },
    { code: 'PEWORK-2' },
    { attempt: 2 },
    { actorAgentId: '22222222-2222-4222-8222-222222222222' },
    { eventId: 0 },
    { event: 'created' },
    { toOwner: agent },
    { dispositionRef: '' },
  ])('holds an untrusted, mismatched or preserved disposition %j', (override) => {
    const receipt = disposition(override);
    const row = result({ priorAttemptDisposition: receipt }, new Set([dispositionFingerprint(receipt)]));
    expect(row.eligible).toBe(false);
    expect(row.lane).toBe('reconciliation');
  });

  it('allows only an explicit continuation receipt and keeps existing evidence and lease guards', () => {
    const receipt = disposition({ kind: 'continuation-authorized' });
    const verified = new Set([dispositionFingerprint(receipt)]);
    expect(result({ priorAttemptDisposition: receipt }, verified).eligible).toBe(true);
    expect(result({ priorAttemptDisposition: receipt, evidence: 'candidate abcdef123' }, verified).eligible).toBe(
      false
    );
    expect(result({ priorAttemptDisposition: receipt, claimedUntil: '2027-01-01T00:00:00Z' }, verified).lane).toBe(
      'claimed'
    );
    expect(result({ priorAttemptDisposition: disposition({ eventId: 43 }) }, verified).eligible).toBe(false);
    expect(result({ attempt: -1 }).eligible).toBe(false);
  });

  it('binds the entire disposition to the snapshot digest', () => {
    const snapshot = (receipt) => ({
      now: NOW,
      rows: [
        { code: 'PEWORK-1', id: 1, state: 'Proposed', attempt: 1, dependencies: [], priorAttemptDisposition: receipt },
      ],
    });
    expect(snapshotDigest(snapshot(disposition()))).not.toBe(snapshotDigest(snapshot(disposition({ eventId: 43 }))));
  });

  describe('the decision receipt (PEWORK-1312)', () => {
    const receipt = disposition();
    const fingerprint = dispositionFingerprint(receipt);
    const other = 'b'.repeat(64);
    const snapshot = (extra = {}) => ({
      now: NOW,
      rows: [
        { code: 'PEWORK-1', id: 1, state: 'Proposed', attempt: 1, dependencies: [], priorAttemptDisposition: receipt },
      ],
      ...extra,
    });
    const decide = (trusted, extra) => validateDispatch(snapshot(extra), { verifiedDispositionFingerprints: trusted });

    it('differs for one snapshot under different trust, while the raw snapshot digest stays the same', () => {
      const without = decide(undefined);
      const verified = decide(new Set([fingerprint]));
      expect([without.rows[0].eligible, verified.rows[0].eligible]).toEqual([false, true]);
      expect(verified.digest).toBe(without.digest);
      expect(verified.digest).toBe(snapshotDigest(snapshot()));
      expect(verified.decision).toMatchObject({
        version: 'dispatch-decision/1',
        snapshotDigest: verified.digest,
        phase: 'dispatch',
        verifiedDispositionFingerprints: [fingerprint],
      });
      expect(without.decision.verifiedDispositionFingerprints).toEqual([]);
      expect(verified.decision.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(verified.decision.digest).not.toBe(verified.digest);
      expect(verified.decision.digest).not.toBe(without.decision.digest);
      expect(verified.decision.resultDigest).not.toBe(without.decision.resultDigest);
    });

    it('binds the exact trusted set, in any order, and treats absent, empty and unusable entries alike', () => {
      const both = decide(new Set([fingerprint, other])).decision;
      expect(decide(new Set([other, fingerprint])).decision).toEqual(both);
      expect(both.digest).not.toBe(decide(new Set([fingerprint])).decision.digest);
      const none = decide(undefined).decision;
      for (const same of [new Set(), new Set([7, null, 'not a fingerprint', fingerprint.toUpperCase()]), [fingerprint]])
        expect(decide(same).decision).toEqual(none);
    });

    it('binds the phase and the snapshot', () => {
      const trusted = new Set([fingerprint]);
      const digests = [{}, { phase: 'closure' }, { version: 'v2' }].map(
        (extra) => decide(trusted, extra).decision.digest
      );
      expect(new Set(digests).size).toBe(3);
      expect(decide(trusted, { phase: 'dispatch' }).decision.digest).toBe(digests[0]);
    });

    it('never takes trust from the snapshot itself', () => {
      const asserted = snapshot({ verifiedDispositionFingerprints: [fingerprint], decision: { fingerprint } });
      asserted.rows[0].verifiedDispositionFingerprints = [fingerprint];
      const report = validateDispatch(asserted);
      expect(report.rows[0]).toMatchObject({ eligible: false, reasons: ['prior-attempt:disposition-unverified'] });
      expect(report.decision).toEqual(decide(undefined).decision);
    });
  });
});
