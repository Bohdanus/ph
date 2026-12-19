import { describe, expect, it, vi } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import { DocumentPresentationScope } from '../layer-presentation.ts';
import type { BitmapSource } from '../general-types.ts';

/**
 * PEWORK-1055 independent review: kills the registry/presentation mutants that survive the landed tests (see the review report).
 * Each test says which mutation of the production line it pins.
 */
const BOOM = new Error('boom');
const bitmap = (close = vi.fn()) => ({ width: 4, height: 4, close }) as unknown as BitmapSource;
const throwing = () =>
  vi.fn(() => {
    throw BOOM;
  });

describe('AssetRegistry disposal ordering and progress (PEWORK-1055 review)', () => {
  // Mutant: release() closes the bitmap BEFORE forgetting the asset (parent order). A throwing close then leaves a disposed entry
  // (and its bitmap reference) in the asset map for the life of the registry.
  it('forgets an asset before closing its bitmap, so a throwing close leaves no entry behind', () => {
    const registry = new AssetRegistry();
    const id = registry.registerBaseline('doc', bitmap(throwing()));
    expect(() => registry.disposeDocument('doc')).toThrow(BOOM);
    expect((registry as unknown as { assets: Map<string, unknown> }).assets.has(id)).toBe(false);
  });

  // Mutant: the disposal steps run in reverse (document release callbacks before the assets are closed).
  it('closes the document assets before it runs the document release callbacks', () => {
    const registry = new AssetRegistry();
    const order: string[] = [];
    registry.registerBaseline('doc', bitmap(vi.fn(() => order.push('asset'))));
    registry.attachDocumentRelease('doc', () => order.push('callback'));
    registry.disposeDocument('doc');
    expect(order).toEqual(['asset', 'callback']);
  });

  // Mutant: the baseline obligation is detached inside the step instead of before any user close callback runs.
  it('detaches every baseline of the document before the first close callback runs', () => {
    const registry = new AssetRegistry();
    const second = bitmap();
    let secondId = '';
    let secondStillOwnedDuringFirstClose: boolean | undefined;
    registry.registerBaseline(
      'doc',
      bitmap(
        vi.fn(() => {
          secondStillOwnedDuringFirstClose = registry.matchesRegisteredSource(secondId as never, second, 'doc');
        })
      )
    );
    secondId = registry.registerBaseline('doc', second);
    registry.disposeDocument('doc');
    expect(secondStillOwnedDuringFirstClose).toBe(false);
  });

  // Mutant: clearMaterializations clears only the first removable entry.
  it('clearMaterializations closes every unleased entry and attempts all of them after one throws', async () => {
    const registry = new AssetRegistry();
    const closes = [throwing(), vi.fn(), vi.fn()];
    for (const [index, close] of closes.entries()) {
      const lease = await registry.materialize({ key: `k${index}`, producer: () => bitmap(close) });
      lease.release();
    }
    expect(() => registry.clearMaterializations()).toThrow(BOOM);
    for (const close of closes) expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('DocumentPresentationScope disposal progress (PEWORK-1055 review)', () => {
  // Mutant: releaseOwner runs the lease releases as a plain loop, so the first throwing lease strands the others.
  it('runs every lease release of a shared bitmap even if the first one throws', () => {
    const scope = new DocumentPresentationScope();
    const shared = bitmap();
    const second = vi.fn();
    scope.trackPublishedLease('doc', shared, throwing());
    scope.trackPublishedLease('doc', shared, second);
    expect(() => scope.releaseDocument('doc')).toThrow(BOOM);
    expect(second).toHaveBeenCalledTimes(1);
  });

  // Mutant: retireUnreferenced is a plain loop.
  it('retireUnreferenced closes every departed bitmap even if the first close throws, and a retry has nothing left', () => {
    const scope = new DocumentPresentationScope();
    const firstClose = throwing();
    const secondClose = vi.fn();
    scope.trackPublished('doc', bitmap(firstClose));
    scope.trackPublished('doc', bitmap(secondClose));
    expect(() => scope.retireUnreferenced('doc', () => new Set())).toThrow(BOOM);
    expect(secondClose).toHaveBeenCalledTimes(1);
    expect(() => scope.retireUnreferenced('doc', () => new Set())).not.toThrow();
    expect(firstClose).toHaveBeenCalledTimes(1);
  });

  // Mutant: dispose() sets `disposed` only after releasing, so a throwing dispose leaves a scope that still accepts work.
  it('stays disposed after a dispose that threw: work tracked later is closed at once', () => {
    const scope = new DocumentPresentationScope();
    scope.trackPublished('doc', bitmap(throwing()));
    expect(() => scope.dispose()).toThrow(BOOM);
    const late = vi.fn();
    scope.trackPublished('late', bitmap(late));
    expect(late).toHaveBeenCalledTimes(1);
  });

  // Mutant: the lease record of a bitmap is not forgotten when its last owner leaves (white-box, like the owners-map test).
  it('forgets the lease record of a released bitmap', () => {
    const scope = new DocumentPresentationScope();
    scope.trackPublishedLease('doc', bitmap(), vi.fn());
    scope.releaseDocument('doc');
    expect((scope as unknown as { leases: Map<unknown, unknown> }).leases.size).toBe(0);
  });
});
