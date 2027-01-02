import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { reportPickup } from '../lib/king-pickup-report.mjs';

// One case starts a Node child process; under a loaded machine or hosted coverage that is spawn cost, not computation.
vi.setConfig({ testTimeout: 30_000 });

function card(n, overrides = {}) {
  return {
    code: `PEWORK-${n}`,
    state: 'Proposed',
    attempt: 0,
    dependencies: [],
    publicationBlockers: [],
    unowned: true,
    prescreen: false,
    held: false,
    duplicate: false,
    landed: false,
    sourceVerified: true,
    ownershipVerified: true,
    ...overrides,
  };
}

function snapshot(cards, sessions = []) {
  return { inventoryComplete: true, cards, sessions };
}

describe('read-only pickup report', () => {
  it('excludes a Done prerequisite that has no publication verdict (PEWORK-2222)', () => {
    for (const publicationBlockers of [undefined, null, ['publication-receipt-missing:PEWORK-1']]) {
      const cards = [card(1, { state: 'Done' }), card(2, { dependencies: ['PEWORK-1'], publicationBlockers })];
      const report = reportPickup(snapshot(cards));
      expect(report.reserve.offerable, JSON.stringify(publicationBlockers)).toBe(0);
      expect(JSON.stringify(report)).toContain('dependency-unpublished');
    }
  });

  it('excludes holds, imported prescreens, duplicates, landed work and open dependencies', () => {
    const cards = [
      card(1, { held: true }),
      card(2, { prescreen: true }),
      card(3, { duplicate: true }),
      card(4, { landed: true }),
      card(5, { state: 'Review' }),
      card(6, { dependencies: ['PEWORK-5'], publicationBlockers: ['publication-receipt-missing:PEWORK-5'] }),
      card(7, { state: 'Done' }),
      card(8, { dependencies: ['PEWORK-7'] }),
    ];
    const before = structuredClone(cards);
    expect(reportPickup(snapshot(cards)).reserve).toMatchObject({
      offerable: 1,
      excluded: 7,
      unknown: 0,
      totalOfferable: 1,
      floorMet: false,
      targetMet: false,
    });
    expect(cards).toEqual(before);
  });

  it('does not turn incomplete source, ownership, dependency or inventory evidence into a reserve', () => {
    const result = reportPickup(
      snapshot([
        card(1, { prescreen: true }),
        card(2, { sourceVerified: false }),
        card(3, { ownershipVerified: false }),
        card(4, { dependencies: ['PEWORK-99'] }),
        card(5, { unowned: undefined }),
        card(6),
      ])
    ).reserve;
    expect(result).toMatchObject({ offerable: 1, excluded: 1, unknown: 4, totalOfferable: null, floorMet: null });
    expect(reportPickup({ ...snapshot([card(1)]), inventoryComplete: false }).reserve.totalOfferable).toBeNull();
  });

  describe('the practical reserve, by kind of work', () => {
    const offered = (from, count, workCategory) =>
      Array.from({ length: count }, (_, i) => card(from + i, { workCategory }));

    it('counts only coding cards toward the floor, however long the whole list is', () => {
      const cards = [...offered(1, 40, 'research'), ...offered(41, 1, 'decision'), ...offered(42, 9, 'coding')];
      const { reserve } = reportPickup(snapshot(cards));
      expect(reserve).toMatchObject({ offerable: 50, totalOfferable: 50, targetMet: true });
      expect(reserve.practical).toEqual({
        byCategory: { coding: 9, research: 40, decision: 1, delivery: 0, unknown: 0 },
        totalOfferable: 9,
        floorMet: false,
        targetMet: false,
      });
    });

    it('differs for otherwise identical cards only by the category they are given', () => {
      const practical = (workCategory) => reportPickup(snapshot([card(1, { workCategory })])).reserve;
      expect(practical('coding').practical.totalOfferable).toBe(1);
      expect(practical('delivery').practical.totalOfferable).toBe(0);
      expect(practical('delivery')).toMatchObject({ offerable: 1, totalOfferable: 1 });
    });

    it.each([undefined, null, 'unknown'])(
      'is unknown, never zero, while an offerable card has no category (%s)',
      (missing) => {
        const { practical, totalOfferable } = reportPickup(
          snapshot([card(1, { workCategory: 'coding' }), card(2, { workCategory: missing, title: 'fix the code' })])
        ).reserve;
        expect(totalOfferable).toBe(2);
        expect(practical).toMatchObject({ totalOfferable: null, floorMet: null, targetMet: null });
        expect(practical.byCategory).toMatchObject({ coding: 1, unknown: 1 });
      }
    );

    it('asks no category of a card that is not on offer, and stays unknown with the whole report', () => {
      const held = reportPickup(snapshot([card(1, { workCategory: 'coding' }), card(2, { held: true })])).reserve;
      expect(held.practical.totalOfferable).toBe(1);
      const unknown = { totalOfferable: null, floorMet: null, targetMet: null };
      const enough = offered(1, 25, 'coding');
      const unproved = snapshot([...enough, card(99, { sourceVerified: false })]);
      expect(reportPickup(unproved).reserve.practical).toMatchObject(unknown);
      const partial = { ...snapshot(enough), inventoryComplete: false };
      expect(reportPickup(partial).reserve.practical).toMatchObject(unknown);
      expect(reportPickup(partial).reserve.practical.byCategory.coding).toBe(25);
    });

    it.each([
      [9, false, false],
      [10, true, false],
      [24, true, false],
      [25, true, true],
    ])('applies the floor and target to %i coding cards among others', (n, floorMet, targetMet) => {
      const cards = [...offered(1, n, 'coding'), ...offered(100, 30, 'research')];
      expect(reportPickup(snapshot(cards)).reserve.practical).toMatchObject({ totalOfferable: n, floorMet, targetMet });
    });

    it.each(['docs', '', 'Coding', 'toString', 3, true])('refuses the category %j', (workCategory) => {
      expect(() => reportPickup(snapshot([card(1, { workCategory })]))).toThrow(/work category/);
    });
  });

  it('excludes recycled attempts and treats missing attempt evidence as unknown', () => {
    expect(reportPickup(snapshot([card(1, { attempt: 1 }), card(2, { attempt: undefined })])).reserve).toMatchObject({
      excluded: 1,
      unknown: 1,
      totalOfferable: null,
    });
  });

  it.each([
    [9, false, false],
    [10, true, false],
    [24, true, false],
    [25, true, true],
  ])('reports reserve thresholds at %i', (n, floorMet, targetMet) => {
    expect(reportPickup(snapshot(Array.from({ length: n }, (_, i) => card(i + 1)))).reserve).toMatchObject({
      totalOfferable: n,
      floor: 10,
      target: 25,
      floorMet,
      targetMet,
    });
  });

  it('counts only calls before the first edit and keeps cached input separate', () => {
    const sessions = [
      {
        complete: true,
        events: [
          { kind: 'call', inputTokens: 100, cachedInputTokens: 40, outputTokens: 10 },
          { kind: 'call', inputTokens: 20, cachedInputTokens: 0, outputTokens: 5 },
          { kind: 'edit' },
          { kind: 'call', inputTokens: 999, cachedInputTokens: 0, outputTokens: 999 },
        ],
      },
    ];
    const usage = reportPickup(snapshot([], sessions)).usage;
    expect(usage.calls.total).toBe(2);
    expect(usage.inputTokens.total).toBe(120);
    expect(usage.cachedInputTokens.total).toBe(40);
    expect(usage.outputTokens.total).toBe(15);
  });

  it('reports absent usage and incomplete receipts as unknown, without inventing zeroes', () => {
    const usage = reportPickup(
      snapshot(
        [],
        [
          { complete: true, events: [{ kind: 'call', inputTokens: 5 }, { kind: 'edit' }] },
          { complete: false, events: [{ kind: 'edit' }] },
          { complete: true, events: [] },
        ]
      )
    ).usage;
    expect(usage.calls).toEqual({ knownSessions: 1, unknownSessions: 2, total: null });
    expect(usage.inputTokens).toEqual({ knownSessions: 1, unknownSessions: 2, total: null });
    expect(usage.cachedInputTokens.knownSessions).toBe(0);
    expect(reportPickup(snapshot([])).usage.calls.total).toBeNull();
  });

  it('rejects duplicate identities, invalid dependencies and impossible usage', () => {
    for (const input of [
      snapshot([card(1), card(1)]),
      snapshot([card(1, { dependencies: ['PEWORK-2', 'PEWORK-2'] })]),
      snapshot([card(1, { dependencies: ['bad'] })]),
      snapshot([card(1, { dependencies: ['PEWORK-1'] })]),
      snapshot([card(1, { unowned: 'true' })]),
      snapshot([], [{ complete: true, events: [{ kind: 'call', inputTokens: 2, cachedInputTokens: 3 }] }]),
      snapshot([], [{ complete: true, events: [{ kind: 'call', inputTokens: -1 }] }]),
    ])
      expect(() => reportPickup(input)).toThrow();
  });

  it('does not report cached input as known without its containing input total', () => {
    const usage = reportPickup(
      snapshot([], [{ complete: true, events: [{ kind: 'call', cachedInputTokens: 100 }, { kind: 'edit' }] }])
    ).usage;
    expect(usage.inputTokens.total).toBeNull();
    expect(usage.cachedInputTokens.total).toBeNull();
  });

  it('accepts a bounded local CLI snapshot and rejects invalid input', () => {
    const run = (input) =>
      spawnSync(process.execPath, ['scripts/king-context.mjs', '--pickup-report', '-'], {
        input,
        encoding: 'utf8',
      });
    const valid = run(JSON.stringify(snapshot([card(1)])));
    expect(valid.status).toBe(0);
    expect(JSON.parse(valid.stdout).reserve.totalOfferable).toBe(1);
    expect(run('{bad').status).toBe(2);
    expect(run('{}').status).toBe(2);
  });
});
