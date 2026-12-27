/**
 * PEWORK-1477: the edges of the one authority that resizes the overlay backings, with no editor mounted: the room a growth
 * needs (the new backing, the backing the width is written through, the old backing unless it is charged already), what is
 * charged after it, what a refusal leaves untouched, and what asks a refused growth again.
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
  type HolderCapability,
  LedgerError,
  WorkspaceMemoryLedger,
} from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { claimDocumentGesture, resetDocumentGestures } from '../../hooks/document-gesture.ts';

const BUDGET = 1_000_000;
let ledger: WorkspaceMemoryLedger;
const reservations: { fail: () => void }[] = [];
const held: Parameters<WorkspaceMemoryLedger['release']>[0][] = [];

type Ref = { current: HTMLCanvasElement | null };
const surfaces = (): Ref[] => [0, 1, 2].map(() => ({ current: document.createElement('canvas') }));
const dims = (refs: readonly Ref[]) => refs.map((ref) => [ref.current!.width, ref.current!.height]);
const scales = (refs: readonly Ref[]) => refs.map((ref) => ref.current!.getAttribute('data-hidpi-ratio'));
const all = (width: number, height = width) => [0, 1, 2].map(() => [width, height]);
const free = () => ledger.snapshot().availableBytes;

/** Records each write to a backing as `width x height` as it stands after the write. */
function watchWrites(refs: readonly Ref[], beforeWrite?: () => void): string[] {
  const writes: string[] = [];
  const width = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;
  const height = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'height')!;
  for (const ref of refs) {
    const canvas = ref.current!;
    Object.defineProperty(canvas, 'width', {
      configurable: true,
      get: () => width.get!.call(canvas) as number,
      set: (value: number) => {
        beforeWrite?.();
        width.set!.call(canvas, value);
        writes.push(`${canvas.width}x${canvas.height}`);
      },
    });
    Object.defineProperty(canvas, 'height', {
      configurable: true,
      get: () => height.get!.call(canvas) as number,
      set: (value: number) => {
        beforeWrite?.();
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
    held.push(identity);
    return adopt(identity, bytes);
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
  for (const identity of held.splice(0)) {
    try {
      ledger.release(identity);
    } catch {
      /* already returned */
    }
  }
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

  it('admits exactly that peak, and writes the width before the height', () => {
    const refs = mounted(3, 9);
    leaveFree(3 * (504 + 108));
    const writes = watchWrites(refs);
    applyDisplayBacking(refs, 9, 3, 1.5);
    expect(dims(refs)).toEqual(all(14, 5));
    expect(scales(refs)).toEqual(['1.5', '1.5', '1.5']);
    expect(writes.filter((write) => write === '14x9')).toHaveLength(3);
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

// PEWORK-1674 open defects. No upstream geometry debit in these helper calls. These traces
// describe today's bypass, not a contract for an already admitted document transition.
// Replace the bypass expectations with admission/refusal checks when the plan lands.
describe('geometry changes without a delegated reservation', () => {
  it.each([
    { from: [3, 3, 1], to: [5, 4], writes: ['5x3', '5x4'] },
    // The existing 9x9 logical photo at 2x has an 18x18 backing. Even a smaller final
    // backing can exceed that area during the width write.
    { from: [9, 9, 2], to: [20, 10], writes: ['20x18', '20x10'] },
    { from: [9, 9, 2], to: [20, 19], writes: ['20x18', '20x19'] },
    { from: [3, 9, 1], to: [14, 5], writes: ['14x9', '14x5'] },
  ] as const)('writes $from → $to at 1x with zero bytes available', ({ from: [w, h, scale], to, writes }) => {
    const refs = mounted(w, h);
    if (scale > 1) applyDisplayBacking(refs, w, h, scale);
    expect(dims(refs)).toEqual(all(w * scale, h * scale));
    leaveFree(0);
    vi.mocked(ledger.tryReserve).mockClear();
    const traces = refs.map((ref) => watchWrites([ref]));
    applyDisplayBacking(refs, to[0], to[1], 1);
    expect(traces).toEqual(refs.map(() => writes));
    expect(dims(refs)).toEqual(all(to[0], to[1]));
    expect(scales(refs)).toEqual([null, null, null]);
    expect(ledger.tryReserve).not.toHaveBeenCalled();
    const previous = scale === 1 ? 0 : w * h * scale * scale * 4;
    expect(chargedDisplayBytes()).toBe(3 * Math.min(previous, to[0] * to[1] * 4));
    ledger.assertConsistent();
  });

  // One overlay starts at 36 B. The fallback needs 80 B, the 2x target 320 B,
  // each alongside the old backing. Today only the 2x target asks for room.
  const fallback = 3 * (36 + 80);
  const target = 3 * (36 + 320);
  it.each([0, fallback - 1, fallback, fallback + 1, target - 1, target, target + 1])(
    'checks only the full resolution before writing with %i bytes available',
    (available) => {
      const refs = mounted();
      const giveBack = leaveFree(available);
      vi.mocked(ledger.tryReserve).mockClear();
      const roomDuringWrites: number[] = [];
      const traces = refs.map((ref) => watchWrites([ref], () => roomDuringWrites.push(free())));
      applyDisplayBacking(refs, 5, 4, 2);
      const full = available >= target;
      expect(vi.mocked(ledger.tryReserve).mock.calls).toEqual([[0, target]]);
      expect(roomDuringWrites).toEqual(Array(6).fill(full ? available - target : available));
      expect(traces).toEqual(refs.map(() => (full ? ['10x3', '10x8'] : ['5x3', '5x4'])));
      expect(dims(refs)).toEqual(full ? all(10, 8) : all(5, 4));
      expect(scales(refs)).toEqual(refs.map(() => (full ? '2' : null)));
      expect(keptDisplayScale()).toBe(full ? null : 1);
      expect(free()).toBe(available - (full ? 3 * 320 : 0));
      giveBack();
      if (!full) {
        vi.mocked(ledger.tryReserve).mockClear();
        applyDisplayBacking(refs, 5, 4, 2);
        expect(vi.mocked(ledger.tryReserve).mock.calls).toEqual([[0, 3 * (80 + 320)]]);
        expect(dims(refs)).toEqual(all(10, 8));
        expect(keptDisplayScale()).toBeNull();
      }
      expect(chargedDisplayBytes()).toBe(3 * 320);
      ledger.assertConsistent();
    }
  );
});

describe('PEWORK-1674 open defect: a single refused holder after a granted resize', () => {
  it.each([0, 1, 2])('leaves overlay %i untracked even after disposal', (failed) => {
    const refs = mounted();
    leaveFree(3 * (36 + 144));
    const adopt = vi.mocked(ledger.adopt).getMockImplementation()!;
    const tokens: HolderCapability[] = [];
    let index = 0;
    vi.mocked(ledger.adopt).mockImplementation((identity, bytes) => {
      if (index++ === failed) throw new LedgerError('metadata-limit', 'injected holder refusal');
      const token = adopt(identity, bytes);
      tokens.push(token);
      return token;
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      applyDisplayBacking(refs, 3, 3, 2);
      expect(error.mock.calls).toEqual([['An overlay backing could not be charged', 'injected holder refusal']]);
      expect(dims(refs)).toEqual(all(6));
      expect(chargedDisplayBytes()).toBe(2 * 144);
      expect(free()).toBe(3 * (36 + 144) - 2 * 144);
      expect(new Set(held).size).toBe(2);
      expect(new Set(tokens).size).toBe(2);
      disposeDisplayBacking();
      expect(dims(refs)).toEqual(refs.map((_, i) => (i === failed ? [6, 6] : [0, 0])));
      expect(ledger.snapshot().liveBytes).toBe(0);
      expect(tokens.map((token) => token.release())).toEqual([false, false]);
      ledger.assertConsistent();
    } finally {
      error.mockRestore();
    }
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
  });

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
  it('puts every grown overlay back and returns the reservation', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const refs = mounted();
    const height = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'height')!;
    const canvas = refs[1]!.current!;
    Object.defineProperty(canvas, 'height', {
      configurable: true,
      get: () => height.get!.call(canvas) as number,
      set: (v: number) => {
        if (v === 5) throw new Error('allocation failed');
        height.set!.call(canvas, v);
      },
    });
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect(dims(refs)).toEqual(all(3));
    expect(free()).toBe(BUDGET);
    expect(keptDisplayScale()).toBe(1);
    delete (canvas as { height?: number }).height;
    applyDisplayBacking(refs, 3, 3, 1.5);
    expect(dims(refs)).toEqual(all(5));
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
    // What was asked for stays reserved: this overlay may well have the new width.
    expect(free()).toBe(BUDGET - 3 * (100 + 36));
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

  it('counts the backing the width passes through', () => {
    // 3 x 9 to 9 x 3: the width is written first, so 9 x 9 (324 bytes) exists on the way.
    expect(neighborActivationBytes(photo(3, 9), photo(9, 3), 1)).toBe(2 * 108 + 3 * 108 + 108 + (3 * 108 + 324));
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
