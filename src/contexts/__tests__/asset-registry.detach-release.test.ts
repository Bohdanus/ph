/**
 * The way back that `attachDocumentRelease` returns (PEWORK-577): it takes the release it attached off a document that has
 * not run it, and does nothing once the document's releases have run or are running.
 *
 * The real `AssetRegistry`, with plain functions as releases. A document is reopened by registering a baseline for its id.
 *
 * Fails if: the way back takes off another release of the document, runs or skips one, stays effective after the
 * releases ran and the id was reopened, or the release it was given for a stale or disposed document is later taken as
 * another one's.
 */
import { describe, expect, it, vi } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';

const bitmap = () => ({ width: 1, height: 1, close: () => undefined }) as unknown as ImageBitmap;

describe('the way back from attachDocumentRelease', () => {
  it('takes off only its own release, so the others of the document still run once', () => {
    const registry = new AssetRegistry();
    const first = vi.fn();
    const second = vi.fn();
    const third = vi.fn();
    registry.attachDocumentRelease('doc', first);
    const detachSecond = registry.attachDocumentRelease('doc', second);
    registry.attachDocumentRelease('doc', third);

    detachSecond();
    registry.disposeDocument('doc');

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    expect(third).toHaveBeenCalledTimes(1);
  });

  it('takes off one of two attachments of the same function', () => {
    const registry = new AssetRegistry();
    const release = vi.fn();
    const detachFirst = registry.attachDocumentRelease('doc', release);
    registry.attachDocumentRelease('doc', release);

    detachFirst();
    registry.disposeDocument('doc');

    expect(release).toHaveBeenCalledTimes(1);
  });

  it('can be used twice and leaves the others alone', () => {
    const registry = new AssetRegistry();
    const kept = vi.fn();
    const gone = vi.fn();
    registry.attachDocumentRelease('doc', kept);
    const detach = registry.attachDocumentRelease('doc', gone);

    detach();
    detach();
    registry.disposeDocument('doc');

    expect(gone).not.toHaveBeenCalled();
    expect(kept).toHaveBeenCalledTimes(1);
  });

  it('is too late once the document was disposed: the release ran, and it does not run again', () => {
    const registry = new AssetRegistry();
    const release = vi.fn();
    const detach = registry.attachDocumentRelease('doc', release);

    registry.disposeDocument('doc');
    detach();
    registry.disposeDocument('doc');

    expect(release).toHaveBeenCalledTimes(1);
  });

  it('does not take off the releases of the same id after it was disposed and reopened', () => {
    const registry = new AssetRegistry();
    const old = vi.fn();
    const detachOld = registry.attachDocumentRelease('doc', old);
    registry.disposeDocument('doc');
    registry.registerBaseline('doc', bitmap(), { ownership: 'adopt' });
    const reopened = vi.fn();
    registry.attachDocumentRelease('doc', reopened, registry.getDocumentGeneration('doc'));

    detachOld();
    registry.disposeDocument('doc');

    expect(old).toHaveBeenCalledTimes(1);
    expect(reopened).toHaveBeenCalledTimes(1);
  });

  it('does not make a release that detaches itself skip the next one of the document', () => {
    const registry = new AssetRegistry();
    const next = vi.fn();
    let detach = () => {};
    const own = vi.fn(() => detach());
    detach = registry.attachDocumentRelease('doc', own);
    registry.attachDocumentRelease('doc', next);

    registry.disposeDocument('doc');

    expect(own).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('given for a release that ran at once (disposed, stale or shut down) takes nothing off the live ones', () => {
    const registry = new AssetRegistry();
    registry.disposeDocument('doc');
    const early = vi.fn();
    const detachEarly = registry.attachDocumentRelease('doc', early);
    expect(early).toHaveBeenCalledTimes(1);

    registry.registerBaseline('doc', bitmap(), { ownership: 'adopt' });
    const stale = vi.fn();
    const detachStale = registry.attachDocumentRelease('doc', stale, 0);
    expect(stale).toHaveBeenCalledTimes(1);

    const live = vi.fn();
    registry.attachDocumentRelease('doc', live, registry.getDocumentGeneration('doc'));
    detachEarly();
    detachStale();
    registry.disposeDocument('doc');

    expect(live).toHaveBeenCalledTimes(1);
    expect(early).toHaveBeenCalledTimes(1);
    expect(stale).toHaveBeenCalledTimes(1);
  });

  it('is a no-op after shutdown', () => {
    const registry = new AssetRegistry();
    const release = vi.fn();
    const detach = registry.attachDocumentRelease('doc', release);

    registry.shutdown();
    detach();

    expect(release).toHaveBeenCalledTimes(1);
  });
});
