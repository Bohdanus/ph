import { describe, expect, it, vi } from 'vitest';
import { AssetRegistry } from '../asset-registry.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { acquireHolder } from '../../engine/memory/workspace-holder-lease.ts';

/**
 * A charge must not be returned while the bitmap it pays for may still be alive (PEWORK-1664). The close fault is
 * injected: a browser's ImageBitmap.close is not known to throw. The registry and the ledger are the real ones.
 * Not covered, both as before PEWORK-1664: a reader still outstanding at disposal, and an editor unmount that settles
 * before the document is disposed. Either returns the charge ahead of the close, close fault or not.
 */
const BYTES = 24;
type Fault = 'none' | 'before-effect' | 'after-effect';
type Route = 'reconcile' | 'rollback' | 'reader';
const ROUTES: Route[] = ['reconcile', 'rollback', 'reader'];

function fakeBitmap(initial: Fault) {
  const bitmap = {
    fault: initial,
    onClose: () => {},
    width: 3,
    height: 2,
    close: vi.fn(() => {
      bitmap.onClose();
      if (bitmap.fault !== 'before-effect') bitmap.width = bitmap.height = 0;
      if (bitmap.fault !== 'none') throw new Error('injected close failure');
    }),
  };
  return bitmap;
}

function setup() {
  const registry = new AssetRegistry();
  const ledger = new WorkspaceMemoryLedger(4 * BYTES);
  /** Registers a bitmap for a document, which revives a disposed id, then attaches the charge that pays for it. */
  const open = (documentId: string, bitmap: ReturnType<typeof fakeBitmap>) => {
    const holder = acquireHolder(ledger, bitmap, BYTES);
    if (!holder.ok) throw new Error('fixture reservation refused');
    const id = registry.registerBaseline(documentId, bitmap as unknown as ImageBitmap, { ownership: 'adopt' });
    const detach = registry.attachDocumentRelease(documentId, holder.lease.release);
    return { id, detach };
  };
  return { registry, ledger, open, charged: () => ledger.snapshot().liveBytes };
}

/** Drops the only baseline of `A` by the given route and returns the call that closes the bitmap. */
async function dropBaseline(route: Route, fixture: ReturnType<typeof setup>, bitmap: ReturnType<typeof fakeBitmap>) {
  const { registry, open } = fixture;
  if (route === 'rollback') {
    const transaction = registry.beginDocumentAssetTransaction('A');
    open('A', bitmap);
    return () => transaction.rollback();
  }
  const { id } = open('A', bitmap);
  if (route === 'reconcile') return () => registry.reconcileDocumentAssets('A', new Set());
  const lease = await registry.resolve(id);
  registry.reconcileDocumentAssets('A', new Set());
  return () => lease.release();
}

describe('a baseline close that fails', () => {
  it.each(ROUTES)('keeps the charge through disposal and shutdown, by %s', async (route) => {
    const fixture = setup();
    const bitmap = fakeBitmap('before-effect');
    const close = await dropBaseline(route, fixture, bitmap);

    expect(close).toThrow('injected close failure');
    expect(fixture.registry.releaseFailures).toHaveLength(1);
    fixture.registry.disposeDocument('A');
    fixture.registry.shutdown();

    expect(fixture.charged()).toBe(BYTES);
    expect(bitmap.close).toHaveBeenCalledTimes(1);
  });

  it.each(ROUTES)('returns the charge once when the close succeeds, by %s', async (route) => {
    const fixture = setup();
    const bitmap = fakeBitmap('none');
    (await dropBaseline(route, fixture, bitmap))();
    fixture.registry.disposeDocument('A');

    expect(fixture.charged()).toBe(0);
    expect(fixture.registry.releaseFailures).toHaveLength(0);
    expect(fixture.registry.retryFailedRetirements()).toBe(0);
    expect(bitmap.close).toHaveBeenCalledTimes(1);
  });

  it('keeps a charge that was attached before the bitmap was registered', () => {
    const fixture = setup();
    const bitmap = fakeBitmap('before-effect');
    const holder = acquireHolder(fixture.ledger, bitmap, BYTES);
    if (!holder.ok) throw new Error('fixture reservation refused');
    fixture.registry.attachDocumentRelease('A', holder.lease.release);
    fixture.registry.registerBaseline('A', bitmap as unknown as ImageBitmap, { ownership: 'adopt' });

    expect(() => fixture.registry.disposeDocument('A')).toThrow('injected close failure');
    expect(fixture.charged()).toBe(BYTES);
  });

  it('keeps the charge when the close fails inside the disposal itself', () => {
    const fixture = setup();
    fixture.open('A', fakeBitmap('before-effect'));

    expect(() => fixture.registry.disposeDocument('A')).toThrow('injected close failure');
    expect(fixture.charged()).toBe(BYTES);
  });

  it('returns the charge when the bitmap reports closed despite the throw, without closing it again', () => {
    const fixture = setup();
    const bitmap = fakeBitmap('after-effect');
    fixture.open('A', bitmap);

    expect(() => fixture.registry.disposeDocument('A')).toThrow('injected close failure');
    expect(fixture.charged()).toBe(0);
    expect(fixture.registry.releaseFailures).toHaveLength(1);
    expect(fixture.registry.retryFailedRetirements()).toBe(0);
    expect(bitmap.close).toHaveBeenCalledTimes(1);
  });

  it('retries the old bitmap alone, and leaves a reopened document with the same id to its own charge', () => {
    const fixture = setup();
    const old = fakeBitmap('before-effect');
    fixture.open('A', old);
    expect(() => fixture.registry.disposeDocument('A')).toThrow('injected close failure');

    const fresh = fakeBitmap('none');
    fixture.open('A', fresh);
    expect(fixture.charged()).toBe(2 * BYTES);
    expect(fixture.registry.retryFailedRetirements()).toBe(1);
    expect(fixture.charged()).toBe(2 * BYTES);

    old.fault = 'none';
    expect(fixture.registry.retryFailedRetirements()).toBe(0);
    expect(fixture.charged()).toBe(BYTES);
    expect(fresh.close).not.toHaveBeenCalled();

    fixture.registry.disposeDocument('A');
    expect(fixture.charged()).toBe(0);
    expect(fixture.registry.retryFailedRetirements()).toBe(0);
    expect(old.close).toHaveBeenCalledTimes(3);
  });

  it('keeps the charge of a document still open until that document is disposed', () => {
    const fixture = setup();
    const bitmap = fakeBitmap('before-effect');
    fixture.open('A', bitmap);
    expect(() => fixture.registry.reconcileDocumentAssets('A', new Set())).toThrow('injected close failure');

    bitmap.fault = 'none';
    expect(fixture.registry.retryFailedRetirements()).toBe(0);
    expect(fixture.charged()).toBe(BYTES);

    fixture.registry.disposeDocument('A');
    expect(fixture.charged()).toBe(0);
  });

  it('does not withhold the charge of another document', () => {
    const fixture = setup();
    fixture.open('A', fakeBitmap('before-effect'));
    fixture.open('B', fakeBitmap('none'));
    expect(() => fixture.registry.disposeDocument('A')).toThrow('injected close failure');

    fixture.registry.disposeDocument('B');

    expect(fixture.charged()).toBe(BYTES);
  });

  it('withholds the charge of every document that still pays for a shared bitmap', () => {
    const fixture = setup();
    const bitmap = fakeBitmap('before-effect');
    fixture.open('A', bitmap);
    const holder = acquireHolder(fixture.ledger, {}, BYTES);
    if (!holder.ok) throw new Error('fixture reservation refused');
    fixture.registry.attachDocumentRelease('B', holder.lease.release);
    fixture.registry.registerBaseline('B', bitmap as unknown as ImageBitmap);

    fixture.registry.reconcileDocumentAssets('A', new Set());
    expect(() => fixture.registry.disposeDocument('B')).toThrow('injected close failure');
    fixture.registry.disposeDocument('A');

    expect(fixture.charged()).toBe(2 * BYTES);
    bitmap.fault = 'none';
    expect(fixture.registry.retryFailedRetirements()).toBe(0);
    expect(fixture.charged()).toBe(0);
  });

  it('does not close again a bitmap that has reported closed since its close failed', () => {
    const fixture = setup();
    const bitmap = fakeBitmap('before-effect');
    fixture.open('A', bitmap);
    expect(() => fixture.registry.disposeDocument('A')).toThrow('injected close failure');

    bitmap.width = bitmap.height = 0;

    expect(fixture.registry.retryFailedRetirements()).toBe(0);
    expect(fixture.charged()).toBe(0);
    expect(bitmap.close).toHaveBeenCalledTimes(1);
  });

  it('leaves a bitmap registered again to its new holder', () => {
    const fixture = setup();
    const bitmap = fakeBitmap('before-effect');
    fixture.open('A', bitmap);
    expect(() => fixture.registry.disposeDocument('A')).toThrow('injected close failure');
    fixture.registry.registerBaseline('C', bitmap as unknown as ImageBitmap);
    bitmap.fault = 'none';

    expect(fixture.registry.retryFailedRetirements()).toBe(1);
    expect(bitmap.close).toHaveBeenCalledTimes(1);
    expect(fixture.charged()).toBe(BYTES);

    fixture.registry.disposeDocument('C');
    expect(fixture.registry.retryFailedRetirements()).toBe(0);
    expect(fixture.charged()).toBe(0);
    expect(bitmap.close).toHaveBeenCalledTimes(2);
  });

  it('keeps a held charge of the old incarnation apart from the reopened one', () => {
    const fixture = setup();
    const old = fakeBitmap('before-effect');
    fixture.open('A', old);
    fixture.registry.holdDocumentReleases('A');
    expect(() => fixture.registry.disposeDocument('A')).toThrow('injected close failure');
    fixture.open('A', fakeBitmap('none'));

    fixture.registry.settleDocumentReleases('A');
    expect(fixture.charged()).toBe(2 * BYTES);
    old.fault = 'none';
    expect(fixture.registry.retryFailedRetirements()).toBe(0);
    expect(fixture.charged()).toBe(BYTES);

    fixture.registry.disposeDocument('A');
    expect(fixture.charged()).toBe(0);
  });

  it('settles a held charge without touching the reopened one', () => {
    const fixture = setup();
    fixture.open('A', fakeBitmap('none'));
    fixture.registry.holdDocumentReleases('A');
    fixture.registry.disposeDocument('A');
    expect(fixture.charged()).toBe(BYTES);
    fixture.open('A', fakeBitmap('none'));
    fixture.registry.holdDocumentReleases('A');

    fixture.registry.settleDocumentReleases('A');
    expect(fixture.charged()).toBe(BYTES);

    fixture.registry.disposeDocument('A');
    expect(fixture.charged()).toBe(BYTES);
    fixture.registry.settleDocumentReleases('A');
    expect(fixture.charged()).toBe(0);
  });

  it('leaves no hold behind on a disposed id once it is settled', () => {
    const fixture = setup();
    fixture.open('A', fakeBitmap('none'));
    fixture.registry.holdDocumentReleases('A');
    fixture.registry.disposeDocument('A');
    fixture.registry.holdDocumentReleases('A');
    fixture.registry.settleDocumentReleases('A');

    fixture.open('A', fakeBitmap('none'));
    fixture.registry.disposeDocument('A');

    expect(fixture.charged()).toBe(0);
  });

  it.each(['none', 'before-effect'] as const)(
    'keeps the charge of a holder registered from inside the old close (close fault %s)',
    (fault) => {
      const fixture = setup();
      const old = fakeBitmap(fault);
      fixture.open('A', old);
      old.onClose = () => {
        old.onClose = () => {};
        fixture.open('A', fakeBitmap('none'));
      };

      if (fault === 'none') fixture.registry.disposeDocument('A');
      else expect(() => fixture.registry.disposeDocument('A')).toThrow('injected close failure');
      old.fault = 'none';
      expect(fixture.registry.retryFailedRetirements()).toBe(0);
      expect(fixture.charged()).toBe(BYTES);

      fixture.registry.disposeDocument('A');
      expect(fixture.charged()).toBe(0);
    }
  );

  it('ignores a second settle once the id is reopened', () => {
    const fixture = setup();
    fixture.open('A', fakeBitmap('none'));
    fixture.registry.holdDocumentReleases('A');
    fixture.registry.disposeDocument('A');
    fixture.registry.settleDocumentReleases('A');
    fixture.open('A', fakeBitmap('none'));

    fixture.registry.settleDocumentReleases('A');

    expect(fixture.charged()).toBe(BYTES);
  });

  it('does not return a charge to a settle made from inside its first close', () => {
    const fixture = setup();
    const first = fakeBitmap('none');
    const second = fakeBitmap('before-effect');
    fixture.open('A', first);
    fixture.registry.registerBaseline('A', second as unknown as ImageBitmap);
    fixture.registry.holdDocumentReleases('A');
    let chargedDuringClose = 0;
    first.onClose = () => fixture.registry.settleDocumentReleases('A');
    second.onClose = () => (chargedDuringClose = fixture.charged());

    expect(() => fixture.registry.disposeDocument('A')).toThrow('injected close failure');

    expect(chargedDuringClose).toBe(BYTES);
    expect(fixture.charged()).toBe(BYTES);
    second.fault = 'none';
    expect(fixture.registry.retryFailedRetirements()).toBe(0);
    expect(fixture.charged()).toBe(0);
  });

  it('runs a held charge that was never settled at shutdown', () => {
    const fixture = setup();
    fixture.open('A', fakeBitmap('none'));
    fixture.registry.holdDocumentReleases('A');
    fixture.registry.disposeDocument('A');

    fixture.registry.shutdown();

    expect(fixture.charged()).toBe(0);
  });

  it('waits for every bitmap a charge pays for', () => {
    const fixture = setup();
    const first = fakeBitmap('before-effect');
    const second = fakeBitmap('before-effect');
    fixture.open('A', first);
    fixture.registry.registerBaseline('A', second as unknown as ImageBitmap);
    expect(() => fixture.registry.disposeDocument('A')).toThrow('Multiple resource disposals failed');

    first.fault = 'none';
    expect(fixture.registry.retryFailedRetirements()).toBe(1);
    expect(fixture.charged()).toBe(BYTES);
    second.fault = 'none';
    expect(fixture.registry.retryFailedRetirements()).toBe(0);
    expect(fixture.charged()).toBe(0);
  });

  it('closes once when a retry is re-entered from the close', () => {
    const fixture = setup();
    const bitmap = fakeBitmap('before-effect');
    fixture.open('A', bitmap);
    expect(() => fixture.registry.disposeDocument('A')).toThrow('injected close failure');
    bitmap.fault = 'none';
    bitmap.onClose = () => void fixture.registry.retryFailedRetirements();

    expect(fixture.registry.retryFailedRetirements()).toBe(0);
    expect(bitmap.close).toHaveBeenCalledTimes(2);
    expect(fixture.charged()).toBe(0);
  });

  it('still lets a caller take a withheld release back', () => {
    const fixture = setup();
    const bitmap = fakeBitmap('before-effect');
    const { detach } = fixture.open('A', bitmap);
    expect(() => fixture.registry.disposeDocument('A')).toThrow('injected close failure');

    detach();
    bitmap.fault = 'none';
    expect(fixture.registry.retryFailedRetirements()).toBe(0);

    // The caller owns the release now, so the registry must not have run it.
    expect(fixture.charged()).toBe(BYTES);
  });
});
