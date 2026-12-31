import { describe, expect, it } from 'vitest';

import { ConsentLedger, memoryConsentStorage } from '../ledger.ts';
import { needsConsentFor, planFirstUse } from '../plan.ts';
import { ModelConsentSession } from '../session.ts';
import type { AssetCacheState, ModelSet } from '../types.ts';
import { FakeWorld } from './fake-world.ts';
import { fixture } from './fixtures.ts';

function reportedSizes(sizes: readonly unknown[]): ModelSet {
  const { set } = fixture(sizes.map((_, index) => ({ id: `asset-${index}`, bytes: 10 })));
  return { ...set, assets: set.assets.map((asset, index) => ({ ...asset, bytes: sizes[index] })) } as ModelSet;
}

describe('first-use byte counts', () => {
  const malformed: [string, unknown][] = [
    ['NaN', Number.NaN],
    ['negative', -1],
    ['zero', 0],
    ['fractional', 1.5],
    ['numeric string', '600000'],
    ['missing', undefined],
    ['infinite', Number.POSITIVE_INFINITY],
    ['unsafe integer', Number.MAX_SAFE_INTEGER + 1],
  ];

  it.each(malformed)('blocks a required download whose byte count is %s', (_name, value) => {
    const plan = planFirstUse(reportedSizes([value]), new Map());
    expect(plan.kind).toBe('blocked');
    expect(plan.totalMissingBytes).toBeNull();
    expect(plan.consentKey).toBeNull();
    expect(plan.missing).toMatchObject([{ id: 'asset-0', bytes: null }]);
    expect(plan.reasons).toMatchObject([{ code: 'unknown-size', assetId: 'asset-0' }]);
  });

  it.each(malformed.filter(([, value]) => value !== 0))('never treats a %s aggregate as small', (_name, value) => {
    expect(needsConsentFor(value as number)).toBe(true);
  });

  it('refuses to disclose an aggregate that cannot be counted exactly', () => {
    const plan = planFirstUse(reportedSizes([Number.MAX_SAFE_INTEGER, 1]), new Map());
    expect(plan.kind).toBe('blocked');
    expect(plan.totalMissingBytes).toBeNull();
    expect(plan.consentKey).toBeNull();
    expect(plan.reasons).toMatchObject([{ code: 'unknown-size', assetId: null }]);
  });

  it('asks for a valid remainder when its whole install total cannot be counted exactly', () => {
    const plan = planFirstUse(
      reportedSizes([Number.MAX_SAFE_INTEGER, 10]),
      new Map<string, AssetCacheState>([['asset-0', 'ready']])
    );
    expect(plan.kind).toBe('needs-consent');
    expect(plan.totalMissingBytes).toBe(10);
    expect(plan.consentKey?.totalBytes).toBe(10);
  });

  it('retains the largest exact aggregate as a disclosed total', () => {
    const plan = planFirstUse(reportedSizes([Number.MAX_SAFE_INTEGER - 1, 1]), new Map());
    expect(plan.kind).toBe('needs-consent');
    expect(plan.totalMissingBytes).toBe(Number.MAX_SAFE_INTEGER);
    expect(plan.consentKey?.totalBytes).toBe(Number.MAX_SAFE_INTEGER);
  });

  it.each([0, Number.NaN])('keeps the session off the network when a required file reports %s bytes', (value) => {
    const world = new FakeWorld(new Map());
    const session = new ModelConsentSession(reportedSizes([value]), {
      ledger: new ConsentLedger('tab', memoryConsentStorage()),
      storage: world.storage('tab'),
      network: world.network('tab'),
    });

    expect(session.dispatch({ type: 'request' }).plan?.kind).toBe('blocked');
    expect(session.dispatch({ type: 'confirm' }).plan?.consentKey).toBeNull();
    expect(session.pump()).toBe('no-download');
    expect(world.opens()).toEqual([]);
  });

  it('keeps an empty download total for a ready or bundled set', () => {
    const set = reportedSizes([undefined, 0]);
    const expected = { kind: 'ready', missing: [], totalMissingBytes: 0, reasons: [], consentKey: null };
    expect(
      planFirstUse(
        set,
        new Map<string, AssetCacheState>([
          ['asset-0', 'ready'],
          ['asset-1', 'bundled'],
        ])
      )
    ).toEqual(expected);
    expect(planFirstUse({ ...set, assets: [] }, new Map())).toEqual(expected);
    expect(needsConsentFor(0)).toBe(false);
  });
});
