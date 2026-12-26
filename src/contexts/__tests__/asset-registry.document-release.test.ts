import { describe, expect, it, vi } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';

describe('AssetRegistry.attachDocumentRelease', () => {
  it('runs the release once even when the document is disposed twice', () => {
    const registry = new AssetRegistry();
    const release = vi.fn();
    registry.attachDocumentRelease('doc', release);
    expect(release).not.toHaveBeenCalled();
    registry.disposeDocument('doc');
    registry.disposeDocument('doc');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('runs the release once when disposal is re-entered from the release', () => {
    const registry = new AssetRegistry();
    const release = vi.fn(() => registry.disposeDocument('doc'));
    registry.attachDocumentRelease('doc', release);
    registry.disposeDocument('doc');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('runs the release once when shutdown is re-entered from the release', () => {
    const registry = new AssetRegistry();
    const release = vi.fn(() => registry.shutdown());
    registry.attachDocumentRelease('doc', release);
    registry.disposeDocument('doc');
    registry.shutdown();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('runs the release immediately for an already disposed document', () => {
    const registry = new AssetRegistry();
    registry.disposeDocument('doc');
    const release = vi.fn();
    registry.attachDocumentRelease('doc', release);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('runs pending releases on shutdown, once', () => {
    const registry = new AssetRegistry();
    const release = vi.fn();
    registry.attachDocumentRelease('doc', release);
    registry.shutdown();
    registry.shutdown();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('does not run releases of other documents on dispose', () => {
    const registry = new AssetRegistry();
    const other = vi.fn();
    registry.attachDocumentRelease('other', other);
    registry.disposeDocument('doc');
    expect(other).not.toHaveBeenCalled();
  });

  it('a throwing release never throws out of dispose, other releases run and the failure is recorded', () => {
    const seen: unknown[] = [];
    const registry = new AssetRegistry({ onReleaseError: (failure) => seen.push(failure.error) });
    const boom = new Error('boom');
    const after = vi.fn();
    registry.attachDocumentRelease('doc', () => {
      throw boom;
    });
    registry.attachDocumentRelease('doc', after);
    const generation = registry.getDocumentGeneration('doc');
    expect(() => registry.disposeDocument('doc')).not.toThrow();
    expect(after).toHaveBeenCalledTimes(1);
    expect(registry.getDocumentGeneration('doc')).toBe(generation + 1);
    expect(registry.releaseFailures).toEqual([{ documentId: 'doc', error: boom }]);
    expect(seen).toEqual([boom]);
  });

  it('shutdown never throws and runs every release even when one throws', () => {
    const registry = new AssetRegistry();
    const after = vi.fn();
    registry.attachDocumentRelease('a', () => {
      throw new Error('boom');
    });
    registry.attachDocumentRelease('b', after);
    expect(() => registry.shutdown()).not.toThrow();
    expect(after).toHaveBeenCalledTimes(1);
    expect(registry.releaseFailures).toHaveLength(1);
  });

  it('an immediate release that throws is recorded, not thrown, and a throwing sink is swallowed', () => {
    const registry = new AssetRegistry({
      onReleaseError: () => {
        throw new Error('sink');
      },
    });
    registry.disposeDocument('doc');
    expect(() =>
      registry.attachDocumentRelease('doc', () => {
        throw new Error('boom');
      })
    ).not.toThrow();
    expect(registry.releaseFailures).toHaveLength(1);
  });

  it('keeps the failure list bounded', () => {
    const registry = new AssetRegistry();
    registry.disposeDocument('doc');
    for (let i = 0; i < 100; i += 1) {
      registry.attachDocumentRelease('doc', () => {
        throw new Error(String(i));
      });
    }
    expect(registry.releaseFailures.length).toBeLessThanOrEqual(32);
    expect((registry.releaseFailures.at(-1)?.error as Error).message).toBe('99');
  });

  it('runs immediately when the document was disposed and reopened since the expected generation', () => {
    const registry = new AssetRegistry();
    const before = registry.getDocumentGeneration('doc');
    registry.disposeDocument('doc');
    registry.registerBaseline('doc', { width: 1, height: 1, close: () => undefined } as unknown as ImageBitmap, {
      ownership: 'adopt',
    });
    const release = vi.fn();
    registry.attachDocumentRelease('doc', release, before);
    expect(release).toHaveBeenCalledTimes(1);
    const live = vi.fn();
    registry.attachDocumentRelease('doc', live, registry.getDocumentGeneration('doc'));
    expect(live).not.toHaveBeenCalled();
  });

  it('a release that attaches another release for a different document runs each once', () => {
    const registry = new AssetRegistry();
    const inner = vi.fn();
    const outer = vi.fn(() => {
      registry.attachDocumentRelease('doc', inner);
      registry.disposeDocument('other');
    });
    registry.attachDocumentRelease('doc', outer);
    registry.attachDocumentRelease('other', vi.fn());
    registry.disposeDocument('doc');
    expect(outer).toHaveBeenCalledTimes(1);
    expect(inner).toHaveBeenCalledTimes(1);
  });
});

describe('AssetRegistry held releases', () => {
  it('keeps a held release attached through disposal and a repeated disposal, then runs it once on settle', () => {
    const registry = new AssetRegistry();
    const release = vi.fn();
    registry.attachDocumentRelease('doc', release);
    registry.holdDocumentReleases('doc');

    registry.disposeDocument('doc');
    registry.disposeDocument('doc');
    expect(release).not.toHaveBeenCalled();

    registry.settleDocumentReleases('doc');
    registry.settleDocumentReleases('doc');
    registry.disposeDocument('doc');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('holds only the named document', () => {
    const registry = new AssetRegistry();
    const held = vi.fn();
    const other = vi.fn();
    registry.attachDocumentRelease('held', held);
    registry.attachDocumentRelease('other', other);
    registry.holdDocumentReleases('held');

    registry.disposeDocument('held');
    registry.disposeDocument('other');

    expect(held).not.toHaveBeenCalled();
    expect(other).toHaveBeenCalledTimes(1);
  });

  it('stops holding once settled', () => {
    const registry = new AssetRegistry();
    registry.holdDocumentReleases('doc');
    registry.settleDocumentReleases('doc');
    const release = vi.fn();
    registry.attachDocumentRelease('doc', release);

    registry.disposeDocument('doc');

    expect(release).toHaveBeenCalledTimes(1);
  });

  it('runs a held release on shutdown, once', () => {
    const registry = new AssetRegistry();
    const release = vi.fn();
    registry.attachDocumentRelease('doc', release);
    registry.holdDocumentReleases('doc');
    registry.disposeDocument('doc');

    registry.shutdown();
    registry.settleDocumentReleases('doc');

    expect(release).toHaveBeenCalledTimes(1);
  });
});
