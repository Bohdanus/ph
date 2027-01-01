import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMockImageBitmap } from '../../__tests__/fixtures/canvas.ts';
import { pageView } from '../open-physical-scope.ts';
import { DocumentPresentationScope } from '../layer-presentation.ts';

/**
 * PEWORK-951 independent review (read-only reviewer, proposed tests).
 *
 * The card's retry-safety argument for RELEASE_PARKED_DOCUMENT leans on one sentence: "presentation release removes its record
 * before closing, so it is idempotent". The existing scope tests only call `releaseDocument` twice on a scope whose closes
 * never throw, so moving the `published.delete` AFTER the loop (mutant M90) passes every one of them. These tests throw from
 * `close` to make the claim observable.
 */
function throwingOnce(error: Error) {
  const bitmap = createMockImageBitmap();
  (bitmap.close as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
    throw error;
  });
  return bitmap;
}

const BOOM = new Error('boom');
afterEach(() => {
  expect(pageView().retryUnsettledMemory()).toBe(false);
});

describe('DocumentPresentationScope.releaseDocument when a close throws (PEWORK-951 retry safety)', () => {
  it('forgets the document BEFORE closing: after a throwing release, a retry does not close the same bitmap again', () => {
    const scope = new DocumentPresentationScope();
    const bitmap = throwingOnce(BOOM);
    scope.trackPublished('doc-a', bitmap);

    expect(() => scope.releaseDocument('doc-a')).toThrow(BOOM);
    expect(bitmap.close).toHaveBeenCalledTimes(1);

    // The retry that RELEASE_PARKED_DOCUMENT promises must be harmless: no throw and no second close.
    expect(() => scope.releaseDocument('doc-a')).not.toThrow();
    expect(bitmap.close).toHaveBeenCalledTimes(1);
  });

  it('keeps the document charge pending across a failed private close and settles it after an exact retry', () => {
    const scope = new DocumentPresentationScope();
    const raster = throwingOnce(BOOM);
    const settled = vi.fn();
    scope.trackPublished('doc-a', raster);
    expect(() => scope.releaseDocument('doc-a')).toThrow(BOOM);
    scope.whenClosed('doc-a', settled);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(settled).not.toHaveBeenCalled();
    expect(() => scope.trackPublished('other-doc', raster)).toThrow('retiring presentation bitmap');
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(raster.close).toHaveBeenCalledTimes(2);
    expect(settled).toHaveBeenCalledOnce();
    expect(scope.censusHoldings()).toEqual([]);
  });

  it('leaves no owner bookkeeping behind once the last owner has been released (white-box: owners map is empty)', () => {
    const scope = new DocumentPresentationScope();
    const shared = createMockImageBitmap();
    scope.trackPublished('doc-a', shared);
    scope.trackPublished('doc-b', shared);

    scope.releaseDocument('doc-a');
    expect((scope as unknown as { owners: Map<unknown, unknown> }).owners.size).toBe(1);
    scope.releaseDocument('doc-b');

    expect(shared.close).toHaveBeenCalledTimes(1);
    // A stale entry would pin the bitmap object for the life of the provider.
    expect((scope as unknown as { owners: Map<unknown, unknown> }).owners.size).toBe(0);
  });

  /**
   * PEWORK-951 recorded this as a known defect (the record was deleted first, so a throw from the FIRST bitmap's close
   * abandoned every later bitmap of the document) and pinned it with an `it.fails` tripwire. PEWORK-1055 made
   * `releaseDocument` attempt every bitmap, so the tripwire went red and this is now an ordinary test: one throwing close
   * leaves no bitmap of the document unclosed, and a retry closes nothing a second time.
   */
  it("a throwing close does not abandon the document's other bitmaps, and a retry closes none of them again", () => {
    const scope = new DocumentPresentationScope();
    const first = throwingOnce(BOOM);
    const second = createMockImageBitmap();
    scope.trackPublished('doc-a', first);
    scope.trackPublished('doc-a', second);

    expect(() => scope.releaseDocument('doc-a')).toThrow(BOOM);
    expect(second.close).toHaveBeenCalledTimes(1);

    expect(() => scope.releaseDocument('doc-a')).not.toThrow();
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(second.close).toHaveBeenCalledTimes(1);
  });
});
