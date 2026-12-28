/**
 * PEWORK-1785: an overlay can need a larger backing with no rise in the device pixel ratio: the document grows, or changes
 * shape and is written through a larger backing than either end. That room is asked for first like any other growth, and a
 * refusal writes nothing that could be larger than what is there. A photo switch has already reserved it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  applyDisplayBacking,
  chargedDisplayBytes,
  disposeDisplayBacking,
  keptDisplayScale,
} from '../display-backing.ts';
import { admitShellActivation, type PhotoToShow } from '../activation-admission.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';

const BUDGET = 1_000_000;
let ledger: WorkspaceMemoryLedger;
const taken: (() => void)[] = [];

type Ref = { current: HTMLCanvasElement | null };
const surfaces = (): Ref[] => [0, 1, 2].map(() => ({ current: document.createElement('canvas') }));
const dims = (refs: readonly Ref[]) => refs.map((ref) => [ref.current!.width, ref.current!.height]);
const scales = (refs: readonly Ref[]) => refs.map((ref) => ref.current!.getAttribute('data-hidpi-ratio'));
const all = (width: number, height = width) => [0, 1, 2].map(() => [width, height]);
const free = () => ledger.snapshot().availableBytes;

/** Counts every write to a backing. */
function watchWrites(refs: readonly Ref[]) {
  const writes: number[] = [];
  for (const ref of refs) {
    for (const side of ['width', 'height'] as const) {
      const canvas = ref.current!;
      const native = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, side)!;
      Object.defineProperty(canvas, side, {
        configurable: true,
        get: () => native.get!.call(canvas) as number,
        set: (value: number) => {
          writes.push(value);
          native.set!.call(canvas, value);
        },
      });
    }
  }
  return writes;
}

/** Leaves exactly `bytes` free; the returned function gives the rest back. */
function leaveFree(bytes: number) {
  const outcome = ledger.tryReserve(0, free() - bytes);
  if (!outcome.ok) throw new Error('could not leave the room');
  const give = () => {
    if (outcome.reservation.state === 'pending') outcome.reservation.fail();
  };
  taken.push(give);
  return give;
}

beforeEach(() => {
  ledger = new WorkspaceMemoryLedger(BUDGET);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
});

afterEach(() => {
  for (const give of taken.splice(0)) give();
  disposeDisplayBacking();
  setExportMemoryPolicy(null);
  vi.restoreAllMocks();
});

function mounted(width: number, height = width, ratio = 1) {
  const refs = surfaces();
  applyDisplayBacking(refs, width, height, 1);
  if (ratio !== 1) applyDisplayBacking(refs, width, height, ratio);
  return refs;
}

describe('overlay growth that is not a higher device pixel ratio', () => {
  // [name, from, to, ratio before, ratio after, peak bytes of one overlay, bytes of its backing before]
  it.each([
    ['a larger document at the same ratio', [4, 4], [8, 8], 1, 1, 256, 64],
    ['a change of shape written through a larger backing', [2, 8], [8, 2], 1, 1, 256, 64],
  ] as const)('%s: fits exactly, and one byte less writes nothing', (_name, from, to, before, after, peak, old) => {
    const room = 3 * (peak + old);
    const refused = mounted(from[0], from[1], before);
    const give = leaveFree(room - 1);
    const writes = watchWrites(refused);
    applyDisplayBacking(refused, to[0], to[1], after);
    expect(writes).toEqual([]);
    expect(dims(refused)).toEqual(all(from[0], from[1]));
    expect(chargedDisplayBytes()).toBe(0);
    expect(keptDisplayScale()).toBe(before);
    give();

    leaveFree(room);
    applyDisplayBacking(refused, to[0], to[1], after);
    expect(dims(refused)).toEqual(all(to[0] * after, to[1] * after));
    expect(keptDisplayScale()).toBeNull();
    // The room was only checked: the estimates count a document's own canvases.
    expect(chargedDisplayBytes()).toBe(0);
    expect(ledger.snapshot().openReservations).toBe(1);
    ledger.assertConsistent();
  });

  it('an overlay that holds a charge already is charged for its new size', () => {
    const refs = mounted(4, 4, 2);
    applyDisplayBacking(refs, 8, 8, 2);
    expect(dims(refs)).toEqual(all(16));
    expect(chargedDisplayBytes()).toBe(3 * 16 * 16 * 4);
    ledger.assertConsistent();
  });

  it('a larger document at a lower ratio is asked for too', () => {
    const refs = mounted(4, 4, 2);
    const charged = chargedDisplayBytes();
    leaveFree(0);
    const writes = watchWrites(refs);
    applyDisplayBacking(refs, 12, 12, 1);
    expect(writes).toEqual([]);
    expect(dims(refs)).toEqual(all(8));
    expect(scales(refs)).toEqual(['2', '2', '2']);
    expect(chargedDisplayBytes()).toBe(charged);
  });

  it('a refused ratio rise does not fall back to a larger document at the old ratio', () => {
    const refs = mounted(4);
    leaveFree(0);
    const writes = watchWrites(refs);
    applyDisplayBacking(refs, 8, 8, 2);
    expect(writes).toEqual([]);
    expect(dims(refs)).toEqual(all(4));
    expect(keptDisplayScale()).toBe(1);
  });

  it('still shrinks with no room at all', () => {
    const refs = mounted(8);
    leaveFree(0);
    applyDisplayBacking(refs, 4, 4, 1);
    expect(dims(refs)).toEqual(all(4));
    expect(keptDisplayScale()).toBeNull();
  });
});

describe('while a photo switch holds its own reservation', () => {
  const size = { width: 8, height: 8 };
  const target: PhotoToShow = { documentFrame: documentFrameFromSize(size), totalSize: size, layers: {} };

  it('does not ask for the new size a second time, and asks again once it is released', () => {
    const refs = mounted(4);
    const admission = admitShellActivation(target);
    if (!admission.ok) throw new Error('the switch was not admitted');
    const give = leaveFree(0);
    applyDisplayBacking(refs, 8, 8, 1);
    expect(dims(refs)).toEqual(all(8));
    expect(keptDisplayScale()).toBeNull();
    give();
    admission.release();
    admission.release();
    leaveFree(0);
    applyDisplayBacking(refs, 12, 12, 1);
    expect(dims(refs)).toEqual(all(8));
  });

  it('charges an overlay that held a charge for what it grew to, once the reservation is returned', () => {
    const refs = mounted(4, 4, 2);
    const admission = admitShellActivation(target);
    if (!admission.ok) throw new Error('the switch was not admitted');
    applyDisplayBacking(refs, 8, 8, 2);
    expect(dims(refs)).toEqual(all(16));
    admission.release();
    expect(chargedDisplayBytes()).toBe(3 * 16 * 16 * 4);
    ledger.assertConsistent();
  });
});
