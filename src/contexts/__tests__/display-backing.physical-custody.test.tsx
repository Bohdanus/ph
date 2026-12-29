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
