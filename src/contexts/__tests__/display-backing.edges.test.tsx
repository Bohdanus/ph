/**
 * PEWORK-1477: the edges of the one authority that resizes the overlay backings, with no editor mounted: the room a growth
 * needs (the new backing, the backing the width is written through, the old backing unless it is charged already), what is
 * charged after it, what a refusal leaves untouched, and what asks a refused growth again.
 *
 * PEWORK-1913, OPEN DEFECT, at the end: a shrink releases the old charge before it takes the new one. The `it.fails` cases
 * pass only while that is so; drop `.fails` with the repair. The failures are injected into a modelled ledger.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  applyDisplayBacking,
  chargedDisplayBytes,
  disposeDisplayBacking,
  keptDisplayScale,
  resizePeakBytes,
  retryDisplayBacking,
  useDisplayBackingRevision,
} from '../display-backing.ts';
import {
  admitNeighborActivation,
  admitShellActivation,
  neighborActivationBytes,
  shellActivationBytes,
} from '../activation-admission.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import {
  LedgerError,
  MAX_LEDGER_METADATA_UNITS,
  Reservation,
  type HolderCapability,
  WorkspaceMemoryLedger,
} from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { claimDocumentGesture, resetDocumentGestures } from '../../hooks/document-gesture.ts';
import { pageView } from '../open-physical-scope.ts';

const BUDGET = 1_000_000;
let ledger: WorkspaceMemoryLedger;
const reservations: { fail: () => void }[] = [];
const held: HolderCapability[] = [];

type Ref = { current: HTMLCanvasElement | null };
const surfaces = (): Ref[] => [0, 1, 2].map(() => ({ current: document.createElement('canvas') }));
const dims = (refs: readonly Ref[]) => refs.map((ref) => [ref.current!.width, ref.current!.height]);
const scales = (refs: readonly Ref[]) => refs.map((ref) => ref.current!.getAttribute('data-hidpi-ratio'));
const all = (width: number, height = width) => [0, 1, 2].map(() => [width, height]);
const free = () => ledger.snapshot().availableBytes;

/** Records each write to a backing as `width x height` as it stands after the write. */
function watchWrites(refs: readonly Ref[]): string[] {
  const writes: string[] = [];
  const width = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;
  const height = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'height')!;
  for (const ref of refs) {
    const canvas = ref.current!;
    Object.defineProperty(canvas, 'width', {
      configurable: true,
      get: () => width.get!.call(canvas) as number,
      set: (value: number) => {
        width.set!.call(canvas, value);
        writes.push(`${canvas.width}x${canvas.height}`);
      },
    });
    Object.defineProperty(canvas, 'height', {
      configurable: true,
      get: () => height.get!.call(canvas) as number,
      set: (value: number) => {
        height.set!.call(canvas, value);
        writes.push(`${canvas.width}x${canvas.height}`);
      },
    });
  }
  return writes;
}

/** Leaves exactly `bytes` free on the ledger, for the test's own reservation to give back. */
function leaveFree(bytes: number) {
  const taken = ledger.tryReserve(0, free() - bytes);
  if (!taken.ok) throw new Error('could not leave the room');
  reservations.push(taken.reservation);
  return () => {
    if (taken.reservation.state === 'pending') taken.reservation.fail();
  };
}

beforeEach(() => {
  ledger = new WorkspaceMemoryLedger(BUDGET);
  const tryReserve = ledger.tryReserve.bind(ledger);
  vi.spyOn(ledger, 'tryReserve').mockImplementation((...request) => {
    const outcome = tryReserve(...request);
    if (outcome.ok) reservations.push(outcome.reservation);
    return outcome;
  });
  const adopt = ledger.adopt.bind(ledger);
  vi.spyOn(ledger, 'adopt').mockImplementation((identity, bytes) => {
    const capability = adopt(identity, bytes);
    held.push(capability);
    return capability;
  });
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
});

afterEach(() => {
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, writable: true, value: 1 });
  disposeDisplayBacking();
  resetDocumentGestures();
  for (const reservation of reservations.splice(0)) {
    try {
      reservation.fail();
    } catch {
      /* already returned */
    }
  }
  // A charge a test left held on purpose is given back here, so the next test starts from a free policy.
  for (const capability of held.splice(0)) capability.release();
  setExportMemoryPolicy(null);
});

/** A 3 x 3 photo at ratio 1 is 36 bytes an overlay; at 1.5 it is 5 x 5 and 100 bytes. */
function mounted(width = 3, height = 3) {
  const refs = surfaces();
  applyDisplayBacking(refs, width, height, 1);
  return refs;
}

describe('the peak a resize passes through', () => {
  it('is the new backing, or the new width at the old height when that is larger', () => {
    expect(resizePeakBytes({ width: 3, height: 3 }, { width: 5, height: 5 })).toBe(100);
    expect(resizePeakBytes({ width: 3, height: 9 }, { width: 14, height: 5 })).toBe(14 * 9 * 4);
    expect(resizePeakBytes({ width: 14, height: 9 }, { width: 14, height: 5 })).toBe(14 * 5 * 4);
    expect(resizePeakBytes({ width: 3, height: 5 }, { width: 5, height: 3 })).toBe(100);
    // The height is written last: a taller backing at the old width is never passed through.
    expect(resizePeakBytes({ width: 9, height: 3 }, { width: 3, height: 14 })).toBe(3 * 14 * 4);
  });
});

describe('the room a growth needs', () => {
  it('is the new backing plus the old one when nothing is charged: exactly that fits, one byte less does not', () => {
    const refs = mounted();
    const give = leaveFree(3 * (100 + 36) - 1);
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect(dims(refs)).toEqual(all(3));
    expect(free()).toBe(3 * (100 + 36) - 1);
    give();
    leaveFree(3 * (100 + 36));
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect(dims(refs)).toEqual(all(5));
    expect(scales(refs)).toEqual(['1.5', '1.5', '1.5']);
    expect(free()).toBe(3 * (100 + 36) - 300);
    expect(chargedDisplayBytes()).toBe(300);
  });

  it.each([2, 3, 5, 6, 8, 9])('admits every overlay or none with %i free metadata units', (available) => {
    const refs = mounted();
    const writes = watchWrites(refs);
    const identity = {};
    const taken = Array.from({ length: MAX_LEDGER_METADATA_UNITS - available - 1 }, () => ledger.adopt(identity, 0));
    try {
      applyDisplayBacking(refs, 3, 3, 2);
      expect(ledger.snapshot().openReservations).toBe(0);
      if (available === 9) {
        expect(dims(refs)).toEqual(all(6));
        expect(chargedDisplayBytes()).toBe(432);
      } else {
        expect(writes).toEqual([]);
        expect(dims(refs)).toEqual(all(3));
        expect(chargedDisplayBytes()).toBe(0);
        expect(keptDisplayScale()).toBe(1);
      }
    } finally {
      for (const holder of taken) holder.release();
    }

    applyDisplayBacking(refs, 3, 3, 2);
    expect(dims(refs)).toEqual(all(6));
    expect(chargedDisplayBytes()).toBe(432);
    disposeDisplayBacking();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0 });
    ledger.assertConsistent();
  });

  it('does not ask again for what is charged: the next growth needs the new backing alone', () => {
    const refs = mounted();
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect(chargedDisplayBytes()).toBe(300);
    // 5 x 5 to 6 x 6: 144 each. The old 100 is paid for.
    const give = leaveFree(3 * 144 - 1);
    applyDisplayBacking(refs, 3, 3, 2);
    expect(dims(refs)).toEqual(all(5));
    give();
    leaveFree(3 * 144);
    applyDisplayBacking(refs, 3, 3, 2);
    expect(dims(refs)).toEqual(all(6));
    expect(chargedDisplayBytes()).toBe(3 * 144);
  });

  it('counts the backing the width is written through when the photo changes shape with the ratio', () => {
    // A 3 x 9 photo (108 bytes an overlay) turned into a 9 x 3 one at 1.5: 14 x 5 (280 bytes) by way of 14 x 9 (504 bytes).
    const refused = mounted(3, 9);
    leaveFree(3 * (504 + 108) - 1);
    const none = watchWrites(refused);
    applyDisplayBacking(refused, 9, 3, 1.5);
    // Refused, the overlays take the photo's new shape at the scale they have, and never pass through the larger backing.
    expect(dims(refused)).toEqual(all(9, 3));
    expect(scales(refused)).toEqual([null, null, null]);
    expect(none.every((write) => write.split('x').every((side) => Number(side) <= 9))).toBe(true);
  });

  // The reservation still counts the backing a width-first write passed through; `resizeCanvas` now shrinks the height
  // first (PEWORK-2164), so that backing is never there and the reservation is an upper bound.
  it('admits the width-first peak it reserves for, and shrinks the height before growing the width', () => {
    const refs = mounted(3, 9);
    leaveFree(3 * (504 + 108));
    const writes = watchWrites(refs);
    applyDisplayBacking(refs, 9, 3, 1.5);
    expect(dims(refs)).toEqual(all(14, 5));
    expect(scales(refs)).toEqual(['1.5', '1.5', '1.5']);
    expect(writes).toEqual(['3x5', '14x5', '3x5', '14x5', '3x5', '14x5']);
    expect(chargedDisplayBytes()).toBe(3 * 280);
    expect(free()).toBe(3 * (504 + 108) - 3 * 280);
  });

  it('does not grow an overlay at an unchanged or lower ratio, and asks for nothing', () => {
    const refs = mounted();
    leaveFree(0);
    applyDisplayBacking(refs, 3, 3, 1);
    applyDisplayBacking(refs, 2, 2, 1);
    expect(dims(refs)).toEqual(all(2));
    expect(keptDisplayScale()).toBeNull();
  });
});

describe('a refused growth', () => {
  it('writes nothing, keeps the scale and the ratio attribute, and is remembered', () => {
    const refs = mounted();
    leaveFree(0);
    const writes = watchWrites(refs);
    applyDisplayBacking(refs, 3, 3, 2);
    expect(writes).toEqual([]);
    expect(dims(refs)).toEqual(all(3));
    expect(scales(refs)).toEqual([null, null, null]);
    expect(keptDisplayScale()).toBe(1);
    expect(chargedDisplayBytes()).toBe(0);
  });

  it("still gives the overlays the photo's new size, at the scale they have", () => {
    const refs = mounted();
    leaveFree(0);
    applyDisplayBacking(refs, 5, 4, 2);
    expect(dims(refs)).toEqual(all(5, 4));
    expect(scales(refs)).toEqual([null, null, null]);
    expect(keptDisplayScale()).toBe(1);
  });

  it('keeps the lowest scale it left an overlay at', () => {
    const refs = mounted();
    applyDisplayBacking(refs, 3, 3, 1.5);
    leaveFree(0);
    applyDisplayBacking(refs, 3, 3, 3);
    expect(keptDisplayScale()).toBe(1.5);
    expect(dims(refs)).toEqual(all(5));
  });

  it('forgets the refusal once a growth is granted or the ratio comes back down', () => {
    const refs = mounted();
    const give = leaveFree(0);
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect(keptDisplayScale()).toBe(1);
    applyDisplayBacking(refs, 3, 3, 1);
    expect(keptDisplayScale()).toBeNull();
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect(keptDisplayScale()).toBe(1);
    give();
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect(keptDisplayScale()).toBeNull();
    expect(dims(refs)).toEqual(all(5));
  });
});

describe('what is charged after a growth', () => {
  it('is the new bytes of each grown overlay, lowered as they shrink and gone with the last byte', () => {
    const refs = mounted();
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect(free()).toBe(BUDGET - 300);
    applyDisplayBacking(refs, 3, 3, 1.25);
    // 3 x 3 at 1.25 is 4 x 4: 64 bytes.
    expect(dims(refs)).toEqual(all(4));
    expect(chargedDisplayBytes()).toBe(3 * 64);
    applyDisplayBacking(refs, 3, 3, 1);
    expect(chargedDisplayBytes()).toBe(3 * 36);
    applyDisplayBacking(refs, 0, 0, 1);
    expect(chargedDisplayBytes()).toBe(0);
    expect(free()).toBe(BUDGET);
    ledger.assertConsistent();
  });

  it('keeps each live overlay charged when shrink replacement holders are refused', () => {
    const refs = mounted();
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect(ledger.snapshot().liveBytes).toBe(300);
    expect(dims(refs)).toEqual(all(5));

    const adopt = vi.mocked(ledger.adopt);
    const original = adopt.getMockImplementation()!;
    const refusal = new LedgerError('over-budget', 'replacement overlay holder refused');
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      adopt.mockImplementation((identity, bytes) => {
        if (bytes === 64) throw refusal;
        return original(identity, bytes);
      });
      applyDisplayBacking(refs, 3, 3, 1.25);
      expect(dims(refs)).toEqual(all(4));
      expect(scales(refs)).toEqual(['1.25', '1.25', '1.25']);
      expect(ledger.snapshot().liveBytes).toBe(300);
      expect(chargedDisplayBytes()).toBe(300);
      expect(ledger.snapshot().openReservations).toBe(0);
    } finally {
      adopt.mockImplementation(original);
      report.mockRestore();
    }

    applyDisplayBacking(refs, 3, 3, 1.25);
    expect(dims(refs)).toEqual(all(4));
    expect(ledger.snapshot().liveBytes).toBe(192);
    expect(chargedDisplayBytes()).toBe(192);
    disposeDisplayBacking();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0 });
    ledger.assertConsistent();
  });

  it('is returned for an overlay that was replaced, and for the editor going away', () => {
    const refs = mounted();
    applyDisplayBacking(refs, 3, 3, 1.5);
    const replaced = refs[0]!.current!;
    refs[0]!.current = document.createElement('canvas');
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect(replaced.width).toBe(0);
    expect(replaced.height).toBe(0);
    expect(chargedDisplayBytes()).toBe(200);
    disposeDisplayBacking();
    expect(chargedDisplayBytes()).toBe(0);
    expect(free()).toBe(BUDGET);
  });

  it('stays charged for a replaced overlay that will not free', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const refs = mounted();
    applyDisplayBacking(refs, 3, 3, 1.5);
    const stuck = refs[0]!.current!;
    Object.defineProperty(stuck, 'width', { configurable: true, get: () => 5, set: () => undefined });
    refs[0]!.current = document.createElement('canvas');
    applyDisplayBacking(refs, 3, 3, 1.5);
    // Two charges are kept for the overlays that are still there, and the stuck one is not given back.
    expect(chargedDisplayBytes()).toBe(200);
    expect(free()).toBe(BUDGET - 300);

    delete (stuck as { width?: number }).width;
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect([stuck.width, stuck.height]).toEqual([0, 0]);
    expect(chargedDisplayBytes()).toBe(200);
    expect(free()).toBe(BUDGET - 200);
  });

  it('keeps a retired charge discoverable when reading a cleared backing throws', () => {
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const refs = mounted();
    applyDisplayBacking(refs, 3, 3, 1.5);
    const unreadable = refs[0]!.current!;
    const sibling = refs[1]!.current!;
    const width = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;
    const failure = new Error('backing readback failed');
    Object.defineProperty(unreadable, 'width', {
      configurable: true,
      get: () => {
        throw failure;
      },
      set: (value: number) => width.set!.call(unreadable, value),
    });
    refs[0]!.current = null;
    refs[1]!.current = null;

    try {
      applyDisplayBacking(refs, 3, 3, 1.5);
      expect(diagnostic).toHaveBeenCalledWith(
        'An overlay canvas could not be freed; its memory stays charged',
        failure
      );
      expect([sibling.width, sibling.height]).toEqual([0, 0]);
      expect(chargedDisplayBytes()).toBe(100);
      expect(ledger.snapshot().liveBytes).toBe(200);
    } finally {
      delete (unreadable as { width?: number }).width;
    }

    applyDisplayBacking(refs, 3, 3, 1.5);
    expect([unreadable.width, unreadable.height]).toEqual([0, 0]);
    expect(ledger.snapshot().liveBytes).toBe(100);
  });

  it.each(['retired backing', 'in-place replacement'] as const)(
    'attempts an uncertain release of a %s once and settles the other holders',
    (mode) => {
      const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const failure = new Error('holder release outcome is unknown');
      const release = vi.fn(() => {
        throw failure;
      });
      const refs = mounted();
      const originalMaterialize = Reservation.prototype.materialize;
      let confirmLedgerCleanup: (() => unknown) | undefined;
      const materialize = vi.spyOn(Reservation.prototype, 'materialize').mockImplementationOnce(function (
        this: Reservation,
        identity
      ) {
        const capability = originalMaterialize.call(this, identity);
        confirmLedgerCleanup = () => capability.release();
        return { ...capability, release };
      });
      try {
        applyDisplayBacking(refs, 3, 3, 1.5);
        if (mode === 'in-place replacement') {
          applyDisplayBacking(refs, 3, 3, 2);
          expect(dims(refs)).toEqual(all(6));
          expect(chargedDisplayBytes()).toBe(432);
          expect(ledger.snapshot()).toMatchObject({ liveBytes: 532, openReservations: 0 });
          applyDisplayBacking(refs, 3, 3, 2);
          expect(dims(refs)).toEqual(all(6));
        }
        disposeDisplayBacking();
        disposeDisplayBacking();
        expect(release).toHaveBeenCalledOnce();
        expect(diagnostic).toHaveBeenCalledExactlyOnceWith('An overlay charge release could not be confirmed', failure);
        expect(ledger.snapshot()).toMatchObject({ liveBytes: 100, openReservations: 0 });
        expect(dims(refs)).toEqual(all(0));
      } finally {
        materialize.mockRestore();
        confirmLedgerCleanup?.();
      }
    }
  );

  it('is nothing at all with no workspace memory policy', () => {
    setExportMemoryPolicy(null);
    const refs = mounted();
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect(dims(refs)).toEqual(all(5));
    expect(chargedDisplayBytes()).toBe(0);
    expect(keptDisplayScale()).toBeNull();
  });
});

describe('a resize that throws', () => {
  it.each([0, 1, 2])('restores the original dimensions when growth fails on overlay %i', (position) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const refs = mounted();
    const height = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'height')!;
    const canvas = refs[position]!.current!;
    Object.defineProperty(canvas, 'height', {
      configurable: true,
      get: () => height.get!.call(canvas) as number,
      set: (v: number) => {
        if (v === 8) throw new Error('allocation failed');
        height.set!.call(canvas, v);
      },
    });
    applyDisplayBacking(refs, 5, 4, 2);
    expect(dims(refs)).toEqual(all(3));
    expect(scales(refs)).toEqual([null, null, null]);
    expect(free()).toBe(BUDGET);
    expect(keptDisplayScale()).toBe(1);
    delete (canvas as { height?: number }).height;
    applyDisplayBacking(refs, 5, 4, 2);
    expect(dims(refs)).toEqual(all(10, 8));
  });

  it('keeps the reservation when an overlay cannot be put back', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const refs = mounted();
    const width = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;
    const height = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'height')!;
    const canvas = refs[1]!.current!;
    let grown = false;
    Object.defineProperty(canvas, 'width', {
      configurable: true,
      get: () => width.get!.call(canvas) as number,
      set: (v: number) => {
        // The growth gets as far as the width, then fails; putting the width back fails too.
        if (grown && v === 3) throw new Error('allocation failed');
        width.set!.call(canvas, v);
        if (v === 5) grown = true;
      },
    });
    Object.defineProperty(canvas, 'height', {
      configurable: true,
      get: () => height.get!.call(canvas) as number,
      set: (v: number) => {
        if (v === 5) throw new Error('allocation failed');
        height.set!.call(canvas, v);
      },
    });
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect(keptDisplayScale()).toBe(1);
    // The failed restoration keeps its own charge, while the other two can settle.
    expect(dims(refs)).toEqual([
      [3, 3],
      [5, 3],
      [3, 3],
    ]);
    expect(free()).toBe(BUDGET - (100 + 36));
    expect(ledger.snapshot().openReservations).toBe(1);

    disposeDisplayBacking();
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
    expect(free()).toBe(BUDGET);
    expect(ledger.snapshot().openReservations).toBe(0);
    ledger.assertConsistent();
  });
});

describe('a growth that is still owed (PE1709)', () => {
  /** Overlay 1's growth gets as far as its width, then fails, and its width cannot be put back: its growth stays reserved. */
  function owedGrowth() {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const refs = mounted();
    const width = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;
    const height = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'height')!;
    const canvas = refs[1]!.current!;
    const control = { grown: false, ignoring: false };
    Object.defineProperty(canvas, 'width', {
      configurable: true,
      get: () => width.get!.call(canvas) as number,
      set: (v: number) => {
        if (control.ignoring) return;
        if (control.grown && v === 3) throw new Error('allocation failed');
        width.set!.call(canvas, v);
        if (v === 5) control.grown = true;
      },
    });
    Object.defineProperty(canvas, 'height', {
      configurable: true,
      get: () => height.get!.call(canvas) as number,
      set: (v: number) => {
        if (control.ignoring) return;
        if (v === 5) throw new Error('allocation failed');
        height.set!.call(canvas, v);
      },
    });
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect(ledger.snapshot().openReservations).toBe(1);
    return { refs, canvas, control };
  }

  it('resizes nothing else while a growth is owed, and asks nothing new of the ledger', () => {
    const { refs } = owedGrowth();
    const before = dims(refs);
    // The owed overlay is asked to restore itself again; the others are left alone.
    const writes = watchWrites([refs[0]!, refs[2]!]);
    const reserved = ledger.snapshot();

    applyDisplayBacking(refs, 4, 4, 1);

    expect(writes).toEqual([]);
    expect(dims(refs)).toEqual(before);
    expect(ledger.snapshot().openReservations).toBe(1);
    expect(ledger.snapshot().liveBytes).toBe(reserved.liveBytes);
  });

  it('retires the old backing, never restores it, when its overlay was replaced, and stays reserved until that is confirmed', () => {
    const { refs, canvas, control } = owedGrowth();
    const replacement = document.createElement('canvas');
    replacement.width = 3;
    replacement.height = 3;
    refs[1]!.current = replacement;
    control.ignoring = true;

    applyDisplayBacking(refs, 3, 3, 1.5);

    // Resetting the replaced canvas did not take: its growth stays reserved and nothing is credited for it.
    expect([canvas.width, canvas.height]).toEqual([5, 3]);
    expect(ledger.snapshot().openReservations).toBe(1);

    control.ignoring = false;
    applyDisplayBacking(refs, 3, 3, 1.5);

    expect([canvas.width, canvas.height]).toEqual([0, 0]);
    expect(ledger.snapshot().openReservations).toBe(0);
    disposeDisplayBacking();
    ledger.assertConsistent();
  });
});

describe('what asks a refused growth again', () => {
  const revision = () => renderHook(() => useDisplayBackingRevision());

  it('is a retry from whoever returned memory, but not while nothing is refused', () => {
    const refs = mounted();
    const seen = revision();
    const start = seen.result.current;
    act(() => retryDisplayBacking());
    expect(seen.result.current).toBe(start);
    leaveFree(0);
    applyDisplayBacking(refs, 3, 3, 2);
    act(() => retryDisplayBacking());
    expect(seen.result.current).toBe(start + 1);
  });

  it('is a window resize, but memory merely draining is not', () => {
    const refs = mounted();
    const give = leaveFree(0);
    applyDisplayBacking(refs, 3, 3, 2);
    const seen = revision();
    const start = seen.result.current;
    give();
    expect(seen.result.current).toBe(start);
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(seen.result.current).toBe(start + 1);
    // Granted, nothing is waiting for a resize any more.
    applyDisplayBacking(refs, 3, 3, 2);
    expect(keptDisplayScale()).toBeNull();
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(seen.result.current).toBe(start + 1);
  });

  it('waits while a document gesture is open and asks when it closes', async () => {
    const refs = mounted();
    leaveFree(0);
    applyDisplayBacking(refs, 3, 3, 2);
    const seen = revision();
    const start = seen.result.current;
    act(() => {
      expect(claimDocumentGesture('paint-stroke', 1)).toBe(true);
    });
    act(() => {
      window.dispatchEvent(new Event('resize'));
      retryDisplayBacking();
    });
    expect(seen.result.current).toBe(start);
    await act(async () => {
      resetDocumentGestures();
      await Promise.resolve();
    });
    expect(seen.result.current).toBe(start + 1);
  });

  it('stops listening once the editor is gone', () => {
    const refs = mounted();
    leaveFree(0);
    applyDisplayBacking(refs, 3, 3, 2);
    const seen = revision();
    const start = seen.result.current;
    disposeDisplayBacking();
    act(() => {
      window.dispatchEvent(new Event('resize'));
      retryDisplayBacking();
    });
    expect(seen.result.current).toBe(start);
    expect(keptDisplayScale()).toBeNull();
  });
});

describe('a backing that a growth does not enlarge', () => {
  it('is not asked for: an equal backing at a higher scale needs no room', () => {
    const refs = mounted(5, 5);
    leaveFree(0);
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect(dims(refs)).toEqual(all(5));
    expect(scales(refs)).toEqual(['1.5', '1.5', '1.5']);
    expect(keptDisplayScale()).toBeNull();
    expect(chargedDisplayBytes()).toBe(0);
  });
});

describe('overlays at different scales', () => {
  /** The first overlay alone is grown to `scale`; the others stay at 1. */
  function oneGrown(scale: number) {
    const refs = mounted();
    applyDisplayBacking([refs[0]!], 3, 3, scale);
    return refs;
  }

  it('keeps the lowest scale of those a refusal left behind', () => {
    const refs = oneGrown(1.5);
    expect(chargedDisplayBytes()).toBe(100);
    leaveFree(0);
    applyDisplayBacking(refs, 3, 3, 3);
    expect(keptDisplayScale()).toBe(1);
    expect(dims(refs)).toEqual([
      [5, 5],
      [3, 3],
      [3, 3],
    ]);
  });

  it('takes an overlay that is not growing to the new ratio even when the others are refused', () => {
    const refs = oneGrown(2);
    expect(dims(refs)[0]).toEqual([6, 6]);
    leaveFree(0);
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect(dims(refs)).toEqual([
      [5, 5],
      [3, 3],
      [3, 3],
    ]);
    expect(scales(refs)).toEqual(['1.5', null, null]);
    expect(chargedDisplayBytes()).toBe(100);
  });

  it('takes an overlay that is not growing to the new ratio when the others are granted', () => {
    const refs = oneGrown(2);
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect(dims(refs)).toEqual(all(5));
    expect(chargedDisplayBytes()).toBe(3 * 100);
    expect(free()).toBe(BUDGET - 3 * 100);
  });
});

describe('what an activation asks of the ledger', () => {
  const photo = (width: number, height: number) => ({
    totalSize: { width, height },
    documentFrame: documentFrameFromSize({ width, height }),
    layers: {},
  });
  const setRatio = (value: number) =>
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, writable: true, value });

  it('is six display canvases for a photo shown from the shell', () => {
    expect(shellActivationBytes(photo(3, 3), 1)).toBe(6 * 36);
    expect(shellActivationBytes(photo(3, 3), 1.5)).toBe(6 * 100);
  });

  it('is five backings of the outgoing photo and one of the new when they are alike', () => {
    expect(neighborActivationBytes(photo(3, 3), photo(3, 3), 1)).toBe(6 * 36);
  });

  it('counts every canvas as resized for a larger photo', () => {
    // 2 x 36 outgoing, 3 x 36 overlays, 100 new, and four resizes: three whole backings and the one passed through.
    expect(neighborActivationBytes(photo(3, 3), photo(5, 5), 1)).toBe(2 * 36 + 3 * 36 + 100 + (3 * 100 + 100));
  });

  it('counts a canvas as resized when only one side differs', () => {
    expect(neighborActivationBytes(photo(3, 3), photo(3, 5), 1)).toBe(2 * 36 + 3 * 36 + 60 + (3 * 60 + 60));
  });

  it('counts no more than the new size when the height is written first', () => {
    // 3 x 9 to 9 x 3: the height goes first (PEWORK-2164), so only 3 x 3 exists on the way, never 9 x 9 (PEWORK-2226).
    expect(neighborActivationBytes(photo(3, 9), photo(9, 3), 1)).toBe(2 * 108 + 3 * 108 + 108 + (3 * 108 + 108));
    // 100 x 4000 to 4000 x 100: every backing is 1.6 MB, and no 64 MB square is ever written.
    expect(neighborActivationBytes(photo(100, 4000), photo(4000, 100), 1)).toBe(16_000_000);
    expect(neighborActivationBytes(photo(100, 4000), photo(4000, 100), 2)).toBe(64_000_000);
  });

  it('counts the backing the width passes through when it is written first', () => {
    // 9 x 9 to 3 x 5: both shrink, the width goes first, and 3 x 9 (108 bytes) is larger than the new 3 x 5 (60).
    expect(neighborActivationBytes(photo(9, 9), photo(3, 5), 1)).toBe(2 * 324 + 3 * 324 + 60 + (3 * 60 + 108));
  });

  it('counts no passing backing when only the height shrinks', () => {
    // 9 x 9 to 9 x 3: one write, straight to the new size.
    expect(neighborActivationBytes(photo(9, 9), photo(9, 3), 1)).toBe(2 * 324 + 3 * 324 + 108 + (3 * 108 + 108));
  });

  it('takes the overlays at the scale they really have', () => {
    // The outgoing photo at 1.5 (5 x 5), its overlays still at 1 (3 x 3), the new photo at 1.5.
    expect(neighborActivationBytes(photo(3, 3), photo(3, 3), 1.5, 1)).toBe(2 * 100 + 3 * 36 + 100 + (2 * 100 + 100));
    expect(neighborActivationBytes(photo(3, 3), photo(3, 3), 1.5)).toBe(2 * 100 + 3 * 100 + 100);
  });

  it('is asked for less by what the grown overlays are charged already', () => {
    const refs = mounted();
    applyDisplayBacking(refs, 3, 3, 1.5);
    setRatio(1.5);
    const admission = admitNeighborActivation(photo(3, 3), photo(3, 3));
    if (!admission.ok) throw new Error('refused');
    expect(free()).toBe(BUDGET - 300 - (600 - 300));
    admission.release();
    expect(free()).toBe(BUDGET - 300);
  });

  it('is asked at the scale of overlays a refusal left behind', () => {
    const refs = mounted();
    const drain = leaveFree(100);
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect(keptDisplayScale()).toBe(1);
    drain();
    leaveFree(650);
    setRatio(1.5);
    // At 1.5 with the overlays at 1 the figure is 708, more than is free; assuming 1.5 for them it would be 600.
    expect(admitNeighborActivation(photo(3, 3), photo(3, 3)).ok).toBe(false);
  });

  it('gives back what it took once, and asks a refused growth again', () => {
    const refs = mounted();
    const admission = admitShellActivation(photo(3, 3));
    if (!admission.ok) throw new Error('refused');
    expect(free()).toBe(BUDGET - 6 * 36);
    leaveFree(0);
    applyDisplayBacking(refs, 3, 3, 1.5);
    const seen = renderHook(() => useDisplayBackingRevision());
    const start = seen.result.current;
    // Nothing is free for the test's own filler to give back: the grant is the memory that comes back.
    reservations.at(-1)?.fail();
    act(() => {
      admission.release();
      admission.release();
    });
    expect(seen.result.current).toBe(start + 1);
    expect(free()).toBe(BUDGET);
  });
});

describe('what listens while a growth is refused', () => {
  it('is added once and removed when the growth is granted', () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const refs = mounted();
    const drain = leaveFree(0);
    applyDisplayBacking(refs, 3, 3, 1.5);
    const added = add.mock.calls.filter(([type]) => type === 'resize');
    expect(added).toHaveLength(1);
    drain();
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect(remove.mock.calls.filter(([type, listener]) => type === 'resize' && listener === added[0]![1])).toHaveLength(
      1
    );
  });
});

/**
 * Three overlays grown to 100 bytes each, the release of one charge failing: `before` it reached the ledger or `after`.
 * `confirm` is the test's way out, giving the charge back so that nothing stays owed to the next test.
 */
function grownWithAFailingRelease(position: number, effect: 'before' | 'after') {
  const materialize = Reservation.prototype.materialize;
  let made = 0;
  let real: HolderCapability | undefined;
  const release = vi.fn(() => {
    if (effect === 'after') real!.release();
    throw new Error('holder release outcome is unknown');
  });
  const spy = vi.spyOn(Reservation.prototype, 'materialize').mockImplementation(function (this: Reservation, identity) {
    const capability = materialize.call(this, identity);
    if (made++ !== position) return capability;
    real = capability;
    return { ...capability, release };
  });
  const refs = mounted();
  applyDisplayBacking(refs, 3, 3, 1.5);
  spy.mockRestore();
  const confirm = () => {
    real!.release();
    disposeDisplayBacking();
    expect(pageView().retryUnsettledMemory()).toBe(false);
  };
  return { refs, release, confirm };
}

/** Applies a ratio and hands back what it threw, if anything. */
function thrownByApplying(refs: readonly Ref[], ratio: number): unknown {
  try {
    applyDisplayBacking(refs, 3, 3, ratio);
    return undefined;
  } catch (error) {
    return error;
  }
}

describe('a shrink (PEWORK-1913)', () => {
  it.each([0, 63, 64])('with %i bytes free, never leaves a live overlay uncharged', (spare) => {
    const refs = mounted();
    applyDisplayBacking(refs, 3, 3, 1.5);
    leaveFree(spare);
    applyDisplayBacking(refs, 3, 3, 1.25);
    expect(dims(refs)).toEqual(all(4));
    // 192 once every charge is lowered; up to the old 300 if lowering one is put off.
    expect(ledger.snapshot().liveBytes).toBeGreaterThanOrEqual(192);
    expect(ledger.snapshot().liveBytes).toBeLessThanOrEqual(300);
  });

  it.fails('keeps each live overlay charged when the replacement holders are refused', () => {
    const refs = mounted();
    applyDisplayBacking(refs, 3, 3, 1.5);
    const adopt = vi.mocked(ledger.adopt);
    const original = adopt.getMockImplementation()!;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    adopt.mockImplementation((identity, bytes) => {
      if (bytes === 64) throw new LedgerError('over-budget', 'replacement overlay holder refused');
      return original(identity, bytes);
    });
    try {
      applyDisplayBacking(refs, 3, 3, 1.25);
      expect(dims(refs)).toEqual(all(4));
      expect(ledger.snapshot().liveBytes).toBe(300);
    } finally {
      adopt.mockImplementation(original);
    }
  });
});

const failingReleases = [0, 1, 2].flatMap((position) =>
  (['before', 'after'] as const).map((effect) => [position, effect] as const)
);

describe.each(failingReleases)('a shrink whose release of charge %i fails %s taking effect', (position, effect) => {
  it('tries that release once, resets no canvas until disposed, and credits nothing unconfirmed', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { refs, release, confirm } = grownWithAFailingRelease(position, effect);
    try {
      thrownByApplying(refs, 1.25);
      thrownByApplying(refs, 1.25);
      expect(release).toHaveBeenCalledOnce();
      expect(dims(refs)).toEqual(all(4));

      disposeDisplayBacking();
      disposeDisplayBacking();
      expect(release).toHaveBeenCalledOnce();
      expect(dims(refs)).toEqual(all(0));
      expect(ledger.snapshot().liveBytes).toBe(effect === 'before' ? 100 : 0);
    } finally {
      confirm();
    }
  });

  it.fails('lowers the other charges and stops throwing, leaving no live overlay uncharged', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { refs, confirm } = grownWithAFailingRelease(position, effect);
    try {
      thrownByApplying(refs, 1.25);
      expect(thrownByApplying(refs, 1.25)).toBeUndefined();
      // A release with no effect keeps the old 100, with or without a new 64 beside it.
      expect(effect === 'before' ? [228, 292] : [192]).toContain(ledger.snapshot().liveBytes);
    } finally {
      confirm();
    }
  });
});
