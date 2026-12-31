import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockBitmap } from '../../__tests__/fixtures/asset-registry.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { AssetRegistry } from '../asset-registry.ts';

const documentId = 'photo-a';
const unrelatedId = 'photo-b';
const rasterBytes = 4;
const budgetBytes = 3 * rasterBytes;

let registry: AssetRegistry;
let ledger: WorkspaceMemoryLedger;
const onReleaseError = vi.fn();

beforeEach(() => {
  onReleaseError.mockClear();
  registry = new AssetRegistry({ onReleaseError });
  ledger = new WorkspaceMemoryLedger(budgetBytes);
});

function registerChargedPhoto(id: string, close?: () => void) {
  const backing = createMockBitmap(1, 1, close);
  const assetId = registry.registerBaseline(id, backing.bitmap, { ownership: 'adopt' });
  const generation = registry.getDocumentGeneration(id);
  const charge = ledger.adopt(backing.bitmap, rasterBytes);
  const release = vi.fn(() => charge.release());
  registry.attachDocumentRelease(id, release, generation);
  return { ...backing, id, assetId, generation, release };
}

type ChargedPhoto = ReturnType<typeof registerChargedPhoto>;

function expectLive(photo: ChargedPhoto) {
  expect(registry.matchesRegisteredSource(photo.assetId, photo.bitmap, photo.id)).toBe(true);
  expect(photo.close).not.toHaveBeenCalled();
}

function expectClosed(photo: ChargedPhoto) {
  expect(registry.getRecord(photo.assetId)).toBeUndefined();
  expect(photo.close).toHaveBeenCalledOnce();
  expect(photo.release).toHaveReturnedWith(true);
  expect(photo.release).toHaveBeenCalledOnce();
}

function expectRetainedCharge(photo: ChargedPhoto) {
  const { liveBytes, liveAllocations, availableBytes } = ledger.snapshot();
  // One owner is still live in A and one in B, so both reservations cannot fit.
  const admission = ledger.tryReserve(2 * rasterBytes);
  if (admission.ok) {
    admission.reservation.cancel();
    admission.reservation.drain();
  }
  expect({
    credits: photo.release.mock.calls.length,
    liveBytes,
    liveAllocations,
    availableBytes,
    admitted: admission.ok,
  }).toEqual({
    credits: 0,
    liveBytes: 2 * rasterBytes,
    liveAllocations: 2,
    availableBytes: rasterBytes,
    admitted: false,
  });
}

describe('raw AssetRegistry generation boundary', () => {
  describe('old bitmap close reenters baseline registration', () => {
    let reopened: ChargedPhoto;
    let old: ChargedPhoto;
    let unrelated: ChargedPhoto;
    const fault = new Error('an old retirement callback fails');

    beforeEach(() => {
      unrelated = registerChargedPhoto(unrelatedId);
      old = registerChargedPhoto(documentId, () => {
        reopened = registerChargedPhoto(documentId);
      });
      registry.attachDocumentRelease(
        documentId,
        () => {
          throw fault;
        },
        old.generation
      );
      registry.disposeDocument(documentId);
    });

    it('retires old custody once despite a failing callback and leaves the new backing and B live', () => {
      expectClosed(old);
      expectLive(reopened);
      expect(reopened.generation).toBeGreaterThan(old.generation);
      expect(reopened.assetId).not.toBe(old.assetId);
      expectLive(unrelated);
      expect(unrelated.release).not.toHaveBeenCalled();
      expect(onReleaseError).toHaveBeenCalledExactlyOnceWith({ documentId, error: fault });
      registry.disposeDocument(documentId);
      registry.disposeDocument(unrelatedId);
      expectClosed(reopened);
      expectClosed(unrelated);
      expect(ledger.snapshot().liveBytes).toBe(0);
    });

    // Raw API witness. A semantic owner may instead refuse the reentrant reopen before allocation.
    it.fails('cannot credit the reopened generation while its adopted bitmap remains live', () => {
      expectLive(reopened);
      expectRetainedCharge(reopened);
    });
  });

  describe('an old holder settles after the last reader releases', () => {
    let old: ChargedPhoto;
    let reopened: ChargedPhoto;
    let unrelated: ChargedPhoto;

    beforeEach(async () => {
      unrelated = registerChargedPhoto(unrelatedId);
      old = registerChargedPhoto(documentId, () => {
        reopened = registerChargedPhoto(documentId);
      });
      const reader = await registry.resolve(old.assetId);
      registry.holdDocumentReleases(documentId);
      const settleOld = () => registry.settleDocumentReleases(documentId);
      registry.disposeDocument(documentId);

      expect(reader.bitmap).toBe(old.bitmap);
      expect(old.close).not.toHaveBeenCalled();
      expect(old.release).not.toHaveBeenCalled();
      expect(ledger.snapshot().liveBytes).toBe(2 * rasterBytes);

      reader.release();
      reader.release();
      expect(old.close).toHaveBeenCalledOnce();
      expect(old.release).not.toHaveBeenCalled();
      expectLive(reopened);
      expect(reopened.generation).toBeGreaterThan(old.generation);
      expect(ledger.snapshot().liveBytes).toBe(budgetBytes);

      settleOld();
      settleOld();
    });

    it('settles the old holder exactly once and leaves the unrelated holder charged', () => {
      expectClosed(old);
      expectLive(reopened);
      expectLive(unrelated);
      expect(unrelated.release).not.toHaveBeenCalled();
      registry.disposeDocument(documentId);
      registry.disposeDocument(unrelatedId);
      expectClosed(reopened);
      expectClosed(unrelated);
      expect(ledger.snapshot().liveBytes).toBe(0);
    });

    it.fails('cannot let repeated old settlement credit the reopened holder', () => {
      expectLive(reopened);
      expectRetainedCharge(reopened);
    });
  });

  it('can reopen and dispose the same id after the proven old holder has drained', () => {
    const old = registerChargedPhoto(documentId);
    registry.holdDocumentReleases(documentId);
    registry.disposeDocument(documentId);
    expect(old.close).toHaveBeenCalledOnce();
    expect(old.release).not.toHaveBeenCalled();
    registry.settleDocumentReleases(documentId);
    expectClosed(old);
    expect(ledger.snapshot().liveBytes).toBe(0);

    const reopened = registerChargedPhoto(documentId);
    expect(reopened.generation).toBeGreaterThan(old.generation);
    expectLive(reopened);
    expect(ledger.snapshot().liveBytes).toBe(rasterBytes);
    registry.disposeDocument(documentId);
    expectClosed(reopened);
    expect(ledger.snapshot().liveBytes).toBe(0);
  });
});
