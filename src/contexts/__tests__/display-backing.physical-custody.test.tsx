import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyDisplayBacking, disposeDisplayBacking } from '../display-backing.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { Reservation, WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { createOpenDecodeLane } from '../open-decode-lane.ts';
import { openPhysicalScope } from '../open-physical-scope.ts';
import type { ImageUploadResponse } from '../useFile.tsx';

let ledger: WorkspaceMemoryLedger;
function makeLane() {
  const starts = vi.fn(async () => ({ image: { removeAttribute: vi.fn() } }) as unknown as ImageUploadResponse);
  const reports = { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn(), unconfirmed: vi.fn() };
  const lane = createOpenDecodeLane(starts, reports, openPhysicalScope());
  lane.mount();
  const enter = async () => {
    const claim = await lane.enter(new File(['x'], 'new.png'), () => true);
    claim?.release('refused');
  };
  return { starts, reports, lane, enter };
}
function overlay() {
  const canvas = document.createElement('canvas');
  const ref = { current: canvas as HTMLCanvasElement | null };
  applyDisplayBacking([ref], 3, 3, 1);
  return { canvas, ref };
}
const descriptor = (axis: 'width' | 'height') => Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, axis)!;
function intercept(
  canvas: HTMLCanvasElement,
  axis: 'width' | 'height',
  change: (v: number, write: () => void) => void
) {
  const d = descriptor(axis);
  Object.defineProperty(canvas, axis, {
    configurable: true,
    get: () => d.get!.call(canvas),
    set: (v: number) => change(v, () => d.set!.call(canvas, v)),
  });
}
beforeEach(() => {
  ledger = new WorkspaceMemoryLedger(1000000);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  disposeDisplayBacking();
  setExportMemoryPolicy(null);
  vi.restoreAllMocks();
});
describe('display physical custody blocks independent native decode submission', () => {
  it('refuses while a retired overlay cannot reset, retries exact old backing on next Open', async () => {
    const { canvas, ref } = overlay();
    applyDisplayBacking([ref], 3, 3, 1.5);
    expect(ledger.snapshot().liveBytes).toBe(100);
    let refuse = true;
    const attempts = vi.fn();
    for (const axis of ['width', 'height'] as const)
      intercept(canvas, axis, (v, write) => {
        if (v === 0) {
          attempts();
          if (refuse) return;
        }
        write();
      });
    ref.current = null;
    disposeDisplayBacking();
    expect([canvas.width, canvas.height]).toEqual([5, 5]);
    const a = makeLane();
    try {
      await a.enter();
      const first = {
        starts: a.starts.mock.calls.length,
        debt: ledger.snapshot().liveBytes,
        dimensions: [canvas.width, canvas.height],
        notice: a.reports.unconfirmed.mock.calls.length,
      };
      refuse = false;
      await a.enter();
      const second = {
        starts: a.starts.mock.calls.length,
        debt: ledger.snapshot().liveBytes,
        dimensions: [canvas.width, canvas.height],
      };
      expect(first).toEqual({ starts: 0, debt: 100, dimensions: [5, 5], notice: 1 });
      expect(second).toEqual({ starts: 1, debt: 0, dimensions: [0, 0] });
    } finally {
      refuse = false;
      disposeDisplayBacking();
      a.lane.unmount();
    }
  });
  it('does not start reentrant Open before successful retirement reset completes', async () => {
    const { canvas, ref } = overlay();
    applyDisplayBacking([ref], 3, 3, 1.5);
    const a = makeLane();
    let inside: Promise<void> | undefined;
    let before: number[] | undefined;
    intercept(canvas, 'width', (v, write) => {
      if (v === 0 && !inside) {
        before = [canvas.width, canvas.height];
        inside = a.enter();
      }
      write();
    });
    try {
      ref.current = null;
      disposeDisplayBacking();
      await inside;
      const first = { starts: a.starts.mock.calls.length, notice: a.reports.unconfirmed.mock.calls.length };
      await a.enter();
      expect(before).toEqual([5, 5]);
      expect(first).toEqual({ starts: 0, notice: 1 });
      expect(a.starts).toHaveBeenCalledTimes(1);
      expect(ledger.snapshot().liveBytes).toBe(0);
    } finally {
      a.lane.unmount();
    }
  });
  it('refuses while failed growth remains physically live, and retries old geometry before decode', async () => {
    const { canvas, ref } = overlay();
    let stuck = true;
    intercept(canvas, 'width', (v, write) => {
      if (stuck && v === 3 && canvas.width === 5) throw new Error('restore failed');
      write();
    });
    intercept(canvas, 'height', (v, write) => {
      if (stuck && v === 5) throw new Error('growth failed');
      write();
    });
    applyDisplayBacking([ref], 3, 3, 1.5);
    expect([canvas.width, canvas.height]).toEqual([5, 3]);
    expect(ledger.snapshot().openReservations).toBe(1);
    const a = makeLane();
    try {
      await a.enter();
      const first = {
        starts: a.starts.mock.calls.length,
        pending: ledger.snapshot().openReservations,
        notice: a.reports.unconfirmed.mock.calls.length,
      };
      stuck = false;
      await a.enter();
      const second = {
        starts: a.starts.mock.calls.length,
        pending: ledger.snapshot().openReservations,
        dimensions: [canvas.width, canvas.height],
      };
      expect(first).toEqual({ starts: 0, pending: 1, notice: 1 });
      expect(second).toEqual({ starts: 1, pending: 0, dimensions: [3, 3] });
    } finally {
      stuck = false;
      disposeDisplayBacking();
      a.lane.unmount();
    }
  });
  it('recognizes genuine failed reservation after diagnostic, without repeatedly resetting a restored canvas', async () => {
    const { canvas, ref } = overlay();
    const failure = new Error('post-effect reservation diagnostic');
    let stuck = true;
    let attempts = 0;
    intercept(canvas, 'width', (v, write) => {
      if (v === 3 && canvas.width === 5) {
        attempts++;
        if (stuck) throw new Error('restore failed');
      }
      write();
    });
    intercept(canvas, 'height', (v, write) => {
      if (stuck && v === 5) throw new Error('growth failed');
      write();
    });
    applyDisplayBacking([ref], 3, 3, 1.5);
    expect(ledger.snapshot().openReservations).toBe(1);
    const original = Reservation.prototype.fail;
    const spy = vi.spyOn(Reservation.prototype, 'fail').mockImplementationOnce(function (this: Reservation) {
      original.call(this);
      throw failure;
    });
    stuck = false;
    const a = makeLane();
    try {
      applyDisplayBacking([ref], 3, 3, 1);
      expect(ledger.snapshot().openReservations).toBe(0);
      // The exact failed reservation is settled. A later legitimate display growth must not be stranded.
      applyDisplayBacking([ref], 3, 3, 1.5);
      const observed = {
        geometry: [canvas.width, canvas.height],
        live: ledger.snapshot().liveBytes,
        pending: ledger.snapshot().openReservations,
      };
      expect(observed).toEqual({ geometry: [5, 5], live: 100, pending: 0 });
      expect(attempts).toBe(2);
    } finally {
      spy.mockRestore();
      disposeDisplayBacking();
      a.lane.unmount();
    }
  });
});

/**
 * PEWORK-1951: one batch holds an overlay that grows by ratio, which reserves memory, and one already at that ratio that
 * grows only by size, which reserves none. A resize that fails on the second has to be undone, or remembered, all the same.
 */
describe('a failed resize in a batch of overlays at different ratios (PEWORK-1951)', () => {
  /** A is 3x3 at ratio 1 and B is 6x6 at ratio 2. Asking both for 4x4 at ratio 2 makes each 8x8. */
  function mixed() {
    const a = overlay();
    const canvas = document.createElement('canvas');
    const b = { canvas, ref: { current: canvas as HTMLCanvasElement | null } };
    applyDisplayBacking([b.ref], 3, 3, 2);
    expect([b.canvas.width, b.canvas.height]).toEqual([6, 6]);
    const grow = () => applyDisplayBacking([a.ref, b.ref], 4, 4, 2);
    return { a, b, grow };
  }
  const size = (canvas: HTMLCanvasElement) => [canvas.width, canvas.height];

  it('resizes both when nothing fails', () => {
    const { a, b, grow } = mixed();
    grow();
    expect([size(a.canvas), size(b.canvas)]).toEqual([
      [8, 8],
      [8, 8],
    ]);
    expect(ledger.snapshot().openReservations).toBe(0);
  });

  /** B takes the new width, then its new height either throws or is silently ignored. */
  function failOnB(how: 'throws' | 'is ignored') {
    const { b, grow } = mixed();
    let refused = 0;
    intercept(b.canvas, 'height', (v, write) => {
      if (v !== 8) return write();
      refused++;
      if (how === 'throws') throw new Error('growth failed');
    });
    grow();
    const left = { size: size(b.canvas), owed: openPhysicalScope().hasUnsettledMemory(), refused };
    // Back at its old size at once, or once the page has retried what it recorded.
    openPhysicalScope().retryUnsettledMemory();
    return { ...left, restored: size(b.canvas).join('x') === '6x6' };
  }

  it.each(['throws', 'is ignored'] as const)(
    'PEWORK-1951, as it is today: the uncharged overlay is left half resized when its height %s',
    (how) => {
      expect(failOnB(how)).toMatchObject({ size: [8, 6], owed: false, refused: 1 });
    }
  );

  // Once the rollback covers every overlay it started, make this ordinary and delete the case above. A fix may refuse
  // before B is ever written, so this asks only where B ends up.
  it.fails.each(['throws', 'is ignored'] as const)(
    'PEWORK-1951: the uncharged overlay ends at its old size when its height %s',
    (how) => {
      expect(failOnB(how).restored).toBe(true);
    }
  );

  /** Every byte left is taken, so A's growth is refused its memory: A keeps its scale, B is resized all the same. */
  function growWithoutMemory(how?: 'throws' | 'is ignored') {
    const { a, b, grow } = mixed();
    const rest = ledger.tryReserve(ledger.snapshot().availableBytes);
    if (!rest.ok) throw new Error('the pressure did not fit');
    let refused = 0;
    if (how) {
      intercept(b.canvas, 'height', (v, write) => {
        if (v !== 8) return write();
        refused++;
        if (how === 'throws') throw new Error('growth failed');
      });
    }
    let escaped = false;
    try {
      grow();
    } catch {
      escaped = true;
    } finally {
      rest.reservation.fail();
    }
    const left = { a: size(a.canvas), b: size(b.canvas), escaped, owed: openPhysicalScope().hasUnsettledMemory() };
    openPhysicalScope().retryUnsettledMemory();
    return { ...left, refused, restored: size(b.canvas).join('x') === '6x6' };
  }

  // Not wanted behaviour: growing anything with no memory granted is PEWORK-1785. A fix that writes nothing removes this.
  it('PEWORK-1785, as it is today: with the memory refused both are resized all the same', () => {
    expect(growWithoutMemory()).toMatchObject({ a: [4, 4], b: [8, 8], escaped: false, owed: false, refused: 0 });
  });

  it.each([
    ['throws', true],
    ['is ignored', false],
  ] as const)(
    'PEWORK-1951, as it is today: with the memory refused, B is left half resized when its height %s',
    (how, escaped) => {
      expect(growWithoutMemory(how)).toMatchObject({ b: [8, 6], escaped, owed: false, refused: 1 });
    }
  );

  // The refused path has no check and no rollback of its own: once it has, make this ordinary and delete the case above.
  it.fails.each(['throws', 'is ignored'] as const)(
    'PEWORK-1951: with the memory refused, B ends at its old size when its height %s',
    (how) => {
      const after = growWithoutMemory(how);
      expect({ escaped: after.escaped, restored: after.restored }).toEqual({ escaped: false, restored: true });
    }
  );
});
