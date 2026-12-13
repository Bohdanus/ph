import { describe, expect, it } from 'vitest';

import { checkCode, reportToCsv, snapshotDigest, validateDispatch } from '../lib/dispatch-validator.mjs';

// PEWORK-335 (PLAN-VALIDATOR-TYPES1). A dependency that is not a string must never be turned into text before it is
// matched or hashed: String(['PEWORK-1']) is 'PEWORK-1', so a JSON snapshot whose dependency is the ARRAY
// ['PEWORK-1'] used to read as the legitimate string dependency (satisfied once PEWORK-1 is Done) and to share its
// digest. These tests drive the real validator; nothing here re-implements it.

const NOW = '2026-12-12T12:00:00.000Z';
let nextId = 1;
const row = (code, dependencies = [], state = 'Proposed', extra = {}) => ({
  code,
  id: nextId++,
  state,
  ownerAgentId: null,
  attempt: 0,
  claimedUntil: null,
  evidence: null,
  dependencies,
  ...extra,
});
const snap = (rows, extra = {}) => ({ now: NOW, rows, ...extra });
const byCode = (report) => Object.fromEntries(report.rows.map((r) => [r.code, r]));
const clone = (value) => JSON.parse(JSON.stringify(value));

/** PEWORK-1 is Done, so a real string dependency on it is satisfied and the dependent is dispatchable. */
const base = (dependencies, extra = {}) =>
  snap([row('PEWORK-1', [], 'Done', { id: 1 }), row('PEWORK-2', dependencies, 'Proposed', { id: 2 })], extra);

const MALFORMED = [
  ['an array holding the code', ['PEWORK-1']],
  ['a nested array', [['PEWORK-1']]],
  ['an object', { code: 'PEWORK-1' }],
  ['an object with a toString that spells the code', { toString: () => 'PEWORK-1' }],
  ['a number', 1],
  ['null', null],
  ['undefined', undefined],
  ['a boolean', true],
  ['a String object', new String('PEWORK-1')],
];

describe('a well-formed dependency still works exactly as before', () => {
  it('a Done string dependency makes the dependent eligible, with the same digest the validator always gave', () => {
    const report = validateDispatch(base(['PEWORK-1']));
    expect(byCode(report)['PEWORK-2']).toMatchObject({ eligible: true, lane: 'dispatch', reasons: [] });
    expect(report.manifest).toEqual(['PEWORK-2']);
    expect(checkCode(report, 'PEWORK-2').eligible).toBe(true);
  });

  it('keeps every digest already recorded for an all-string snapshot byte for byte', () => {
    const rows = [
      { code: 'PEWORK-1', id: 1, state: 'Done', dependencies: [] },
      {
        code: 'PEWORK-2',
        id: 2,
        state: 'Proposed',
        ownerAgentId: null,
        attempt: 0,
        claimedUntil: null,
        evidence: null,
        dependencies: ['PEWORK-1', 'PEWORK-1', 'PEDEC-9', 'b:1'],
      },
    ];
    // Computed by the validator before PEWORK-335, from this exact snapshot.
    expect(snapshotDigest(snap(rows))).toBe('db47227d5e604d8c6665f26d9a61b3e0c103350eba388829244141940066edbb');
  });

  it('a numeric-looking STRING stays an ambiguous unknown, as before', () => {
    const report = validateDispatch(base(['168']));
    expect(byCode(report)['PEWORK-2']).toMatchObject({ eligible: false });
    expect(byCode(report)['PEWORK-2'].reasons).toContain('unknown-dependency:168:ambiguous-number');
    expect(byCode(report)['PEWORK-2'].reasons.some((r) => r.startsWith('malformed-dependency'))).toBe(false);
  });
});

describe('a malformed dependency is a blocking reason and never an alias', () => {
  it.each(MALFORMED)('%s is never eligible and is named, not coerced', (_name, token) => {
    const report = validateDispatch(base([token]));
    const result = byCode(report)['PEWORK-2'];
    expect(result.eligible).toBe(false);
    expect(result.lane).toBe('blocked');
    expect(result.reasons.some((r) => r.startsWith('malformed-dependency:'))).toBe(true);
    expect(report.manifest).toEqual([]);
    expect(checkCode(report, 'PEWORK-2').eligible).toBe(false);
    // It created no edge: the legitimate PEWORK-1 was not matched through the malformed token.
    expect(report.counts.hardEdges).toBe(0);
    expect(report.counts.literalEdges).toBe(0);
  });

  it('blocks next to a valid Done string dependency: the valid one does not launder the malformed one', () => {
    const report = validateDispatch(base(['PEWORK-1', ['PEWORK-1']]));
    expect(byCode(report)['PEWORK-2']).toMatchObject({ eligible: false });
    expect(report.manifest).toEqual([]);
  });

  it('blocks whatever the classification says: related and verification keys cannot hide it', () => {
    for (const kind of ['related', 'verification', 'decision', 'hard']) {
      const report = validateDispatch(
        base([['PEWORK-1']], {
          classification: { 'PEWORK-2>PEWORK-1': kind, 'PEWORK-2>PEWORK-1,': kind, 'PEWORK-2>': kind },
        })
      );
      expect(byCode(report)['PEWORK-2'].eligible, kind).toBe(false);
    }
    const closure = validateDispatch(base([['PEWORK-1']], { phase: 'closure' }));
    expect(byCode(closure)['PEWORK-2'].eligible).toBe(false);
  });

  it('a hole in a sparse dependency list is malformed too', () => {
    const report = validateDispatch(base([, 'PEWORK-1']));
    expect(byCode(report)['PEWORK-2']).toMatchObject({ eligible: false });
    expect(byCode(report)['PEWORK-2'].reasons).toContain('malformed-dependency:undefined');
  });

  it('names the kind of every malformed token, and never echoes its text', () => {
    const report = validateDispatch(base([['PEWORK-1'], { a: 1 }, 7, null, true]));
    expect(byCode(report)['PEWORK-2'].reasons).toEqual(
      expect.arrayContaining([
        'malformed-dependency:array',
        'malformed-dependency:object',
        'malformed-dependency:number',
        'malformed-dependency:null',
        'malformed-dependency:boolean',
      ])
    );
    expect(JSON.stringify(report.rows)).not.toContain('"a":1');
  });

  it('a malformed dependency on a row that is not Proposed is still reported', () => {
    const report = validateDispatch(snap([row('PEWORK-1', [], 'Done'), row('PEWORK-2', [['PEWORK-1']], 'Review')]));
    expect(byCode(report)['PEWORK-2'].reasons).toContain('malformed-dependency:array');
    expect(byCode(report)['PEWORK-2'].eligible).toBe(false);
  });

  it('never throws on exotic input: BigInt, symbol, function, cyclic object', () => {
    const cyclic = {};
    cyclic.self = cyclic;
    for (const token of [10n, Symbol('x'), () => 'PEWORK-1', cyclic]) {
      let report;
      expect(() => {
        report = validateDispatch(base([token]));
      }).not.toThrow();
      expect(byCode(report)['PEWORK-2'].eligible).toBe(false);
      expect(() => reportToCsv(report)).not.toThrow();
    }
  });
});

describe('the digest tells a malformed snapshot from a well-formed one', () => {
  const clean = () => snapshotDigest(base(['PEWORK-1']));

  it.each(MALFORMED.filter(([name]) => !name.includes('toString') && !name.includes('String object')))(
    '%s does not share the digest of the legitimate string',
    (_name, token) => {
      expect(snapshotDigest(base([token]))).not.toBe(clean());
      expect(snapshotDigest(base(['PEWORK-1', token]))).not.toBe(clean());
    }
  );

  it('different malformed values give different digests, and the same one is stable', () => {
    const a = snapshotDigest(base([['PEWORK-1']]));
    const b = snapshotDigest(base([['PEWORK-2']]));
    const c = snapshotDigest(base([{ x: 1 }]));
    expect(new Set([a, b, c]).size).toBe(3);
    expect(snapshotDigest(base([['PEWORK-1']]))).toBe(a);
  });

  it('a number and its decimal string no longer alias', () => {
    expect(snapshotDigest(base([1]))).not.toBe(snapshotDigest(base(['1'])));
  });

  it('tells apart the values JSON cannot tell apart', () => {
    const digests = [
      [Number.NaN],
      [Number.POSITIVE_INFINITY],
      [Number.NEGATIVE_INFINITY],
      [0],
      [-0],
      [10n],
      [11n],
      [Symbol('a')],
      [Symbol('b')],
      [{ a: 1, b: 2 }, undefined],
    ].map((deps) => snapshotDigest(base(deps)));
    expect(new Set(digests).size).toBe(digests.length);
  });

  it('is canonical for objects: key order does not matter, content does', () => {
    expect(snapshotDigest(base([{ a: 1, b: { c: [1, 2] } }]))).toBe(snapshotDigest(base([{ b: { c: [1, 2] }, a: 1 }])));
    expect(snapshotDigest(base([{ a: 1 }]))).not.toBe(snapshotDigest(base([{ a: 2 }])));
  });

  it('never throws on a revoked Proxy, a throwing getter or a cycle, and still blocks', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const getter = {
      get boom() {
        throw new Error('boom');
      },
    };
    const cyclic = {};
    cyclic.self = cyclic;
    for (const token of [proxy, getter, cyclic]) {
      let report;
      expect(() => {
        report = validateDispatch(base([token]));
        snapshotDigest(base([token]));
      }).not.toThrow();
      expect(byCode(report)['PEWORK-2'].eligible).toBe(false);
    }
  });

  it('does not depend on the order of the malformed tokens', () => {
    expect(snapshotDigest(base([['a'], 7]))).toBe(snapshotDigest(base([7, ['a']])));
  });

  it('the report carries the digest of the snapshot it was made from', () => {
    const snapshot = base([['PEWORK-1']]);
    expect(validateDispatch(snapshot).digest).toBe(snapshotDigest(snapshot));
  });
});

describe('purity', () => {
  it('does not mutate the snapshot, malformed tokens included', () => {
    const snapshot = base([['PEWORK-1'], 'PEWORK-1', { a: [1] }]);
    const before = clone(snapshot);
    validateDispatch(snapshot);
    snapshotDigest(snapshot);
    expect(clone(snapshot)).toEqual(before);
  });

  it('is invariant to row order, and the same input gives the same output', () => {
    const rows = [
      row('PEWORK-1', [], 'Done'),
      row('PEWORK-2', [['PEWORK-1']]),
      row('PEWORK-3', ['PEWORK-1']),
      row('PEWORK-4', [null]),
    ];
    const forward = validateDispatch(snap(rows));
    const reversed = validateDispatch(snap([...rows].reverse()));
    expect(reversed).toEqual(forward);
    expect(forward.manifest).toEqual(['PEWORK-3']);
    expect(validateDispatch(snap(rows))).toEqual(forward);
  });
});
