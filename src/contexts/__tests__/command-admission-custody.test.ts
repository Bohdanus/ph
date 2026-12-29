import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import {
  cancelDocumentOperation,
  claimDocumentGesture,
  isDocumentGestureOpen,
  releaseDocumentOperation,
  resetDocumentGestures,
  transferDocumentGestureToOperation,
} from '../../hooks/document-gesture.ts';
import { beginLayerWork, hasLayerWork } from '../../hooks/layer-work.ts';

describe('command admission custody primitives (synthetic producer, not mounted command policy)', () => {
  afterEach(resetDocumentGestures);

  it('keeps physical work and byte custody after logical cancellation, then drains only on settlement', async () => {
    const ledger = new WorkspaceMemoryLedger(200);
    const reservation = ledger.reserve(100, 50);
    const endWork = beginLayerWork('document-a');
    const discard = vi.fn();
    const publish = vi.fn();
    let finish!: () => void;
    const producer = new Promise<void>((resolve) => {
      finish = resolve;
    });
    try {
      expect(claimDocumentGesture('paint-stroke', 1)).toBe(true);
      const ticket = transferDocumentGestureToOperation('paint-stroke', 1, {
        abort: () => reservation.cancel(),
      });
      if (!ticket) throw new Error('transfer refused');

      const settled = producer.then(() => {
        try {
          if (reservation.state === 'cancelled') {
            discard();
            reservation.drain();
          } else {
            publish();
            reservation.materialize('result').release();
          }
        } finally {
          endWork();
          releaseDocumentOperation(ticket);
        }
      });

      expect(cancelDocumentOperation()).toBe(true);
      expect(isDocumentGestureOpen()).toBe(false);
      expect(hasLayerWork('document-a')).toBe(true);
      expect(ledger.snapshot()).toMatchObject({
        availableBytes: 50,
        cancelledBytes: 150,
        openReservations: 1,
      });
      expect(ledger.tryReserve(51)).toMatchObject({ ok: false, code: 'over-budget' });
      const small = ledger.reserve(50);
      small.fail();
      expect(discard).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();

      expect(claimDocumentGesture('paint-stroke', 2)).toBe(true);
      const next = transferDocumentGestureToOperation('paint-stroke', 2, { abort: () => undefined });
      if (!next) throw new Error('second transfer refused');

      finish();
      await settled;
      expect(discard).toHaveBeenCalledTimes(1);
      expect(publish).not.toHaveBeenCalled();
      expect(hasLayerWork('document-a')).toBe(false);
      expect(ledger.snapshot()).toMatchObject({ availableBytes: 200, cancelledBytes: 0, openReservations: 0 });
      expect(isDocumentGestureOpen()).toBe(true);
      releaseDocumentOperation(next);
      expect(isDocumentGestureOpen()).toBe(false);
      ledger.assertConsistent();
    } finally {
      finish();
      endWork();
    }
  });

  it('does not release a newer ticket installed synchronously by an abort callback', () => {
    expect(claimDocumentGesture('paint-stroke', 1)).toBe(true);
    let next: symbol | null = null;
    const first = transferDocumentGestureToOperation('paint-stroke', 1, {
      abort: () => {
        if (!first) throw new Error('missing first ticket');
        releaseDocumentOperation(first);
        expect(claimDocumentGesture('paint-stroke', 2)).toBe(true);
        next = transferDocumentGestureToOperation('paint-stroke', 2, { abort: () => undefined });
      },
    });
    expect(first).not.toBeNull();
    expect(cancelDocumentOperation()).toBe(true);
    expect(next).not.toBeNull();
    expect(isDocumentGestureOpen()).toBe(true);
    releaseDocumentOperation(next!);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('tracks nested work individually without treating it as exclusive admission', () => {
    const endOuter = beginLayerWork('document-a');
    const endInner = beginLayerWork('document-a');
    const endOther = beginLayerWork('document-b');
    try {
      endInner();
      expect(hasLayerWork('document-a')).toBe(true);
      endOuter();
      expect(hasLayerWork('document-a')).toBe(false);
      expect(hasLayerWork('document-b')).toBe(true);
      const endNext = beginLayerWork('document-a');
      try {
        endInner();
        endOuter();
        expect(hasLayerWork('document-a')).toBe(true);
      } finally {
        endNext();
      }
    } finally {
      endOuter();
      endInner();
      endOther();
    }
    expect(hasLayerWork('document-a')).toBe(false);
    expect(hasLayerWork('document-b')).toBe(false);
  });
});
