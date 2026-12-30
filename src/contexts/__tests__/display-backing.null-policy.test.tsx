import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyDisplayBacking, disposeDisplayBacking } from '../display-backing.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { getWorkspaceLedger } from '../open-admission-gate.ts';
import { createOpenDecodeLane } from '../open-decode-lane.ts';
import { openPhysicalScope } from '../open-physical-scope.ts';
import type { ImageUploadResponse } from '../useFile.tsx';

function lane() {
  const starts = vi.fn(async () => ({ image: { removeAttribute: vi.fn() } }) as unknown as ImageUploadResponse);
  const reports = { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn(), unconfirmed: vi.fn() };
  const made = createOpenDecodeLane(starts, reports, openPhysicalScope());
  made.mount();
  const enter = async () => {
    const claim = await made.enter(new File(['x'], 'new.png'), () => true);
    claim?.release('refused');
  };
  return { starts, reports, made, enter };
}
function overlay() {
  const canvas = document.createElement('canvas');
  const ref = { current: canvas as HTMLCanvasElement | null };
  applyDisplayBacking([ref], 3, 3, 1);
  return { canvas, ref };
}
function intercept(
  canvas: HTMLCanvasElement,
  axis: 'width' | 'height',
  change: (v: number, write: () => void) => void
) {
  const d = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, axis)!;
  Object.defineProperty(canvas, axis, {
    configurable: true,
    get: () => d.get!.call(canvas),
    set: (v: number) => change(v, () => d.set!.call(canvas, v)),
  });
}
const dimensions = (canvas: HTMLCanvasElement) => [canvas.width, canvas.height];
beforeEach(() => {
  setExportMemoryPolicy(null);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  disposeDisplayBacking();
  vi.restoreAllMocks();
});

describe('physical display rollback is mandatory without numerical memory policy', () => {
  it('restores exact old geometry after native growth fails even without a budget', async () => {
    expect(getWorkspaceLedger()).toBeNull();
    const { canvas, ref } = overlay();
    intercept(canvas, 'height', (v, write) => {
      if (v === 5) throw new Error('allocation failure');
      write();
    });
    expect(() => applyDisplayBacking([ref], 3, 3, 1.5)).not.toThrow();
    const a = lane();
    try {
      await a.enter();
      const observed = { geometry: dimensions(canvas), starts: a.starts.mock.calls.length };
      expect(observed).toEqual({ geometry: [3, 3], starts: 1 });
    } finally {
      a.made.unmount();
    }
  });
  it('retains failed rollback until the exact geometry can be restored before a new Open', async () => {
    expect(getWorkspaceLedger()).toBeNull();
    const { canvas, ref } = overlay();
    let fail = true;
    intercept(canvas, 'width', (v, write) => {
      if (fail && v === 3 && canvas.width === 5) throw new Error('restore failed');
      write();
    });
    intercept(canvas, 'height', (v, write) => {
      if (fail && v === 5) throw new Error('growth failed');
      write();
    });
    expect(() => applyDisplayBacking([ref], 3, 3, 1.5)).not.toThrow();
    const a = lane();
    try {
      await a.enter();
      const first = {
        geometry: dimensions(canvas),
        starts: a.starts.mock.calls.length,
        notice: a.reports.unconfirmed.mock.calls.length,
      };
      fail = false;
      await a.enter();
      const second = { geometry: dimensions(canvas), starts: a.starts.mock.calls.length };
      expect(first).toEqual({ geometry: [5, 3], starts: 0, notice: 1 });
      expect(second).toEqual({ geometry: [3, 3], starts: 1 });
    } finally {
      fail = false;
      disposeDisplayBacking();
      a.made.unmount();
    }
  });
  it('keeps abandoned failed uncharged growth across replacement and provider disposal until exact reset', async () => {
    expect(getWorkspaceLedger()).toBeNull();
    const { canvas, ref } = overlay();
    let fail = true;
    intercept(canvas, 'width', (v, write) => {
      if (fail && (v === 0 || (v === 3 && canvas.width === 5))) throw new Error('reset failed');
      write();
    });
    intercept(canvas, 'height', (v, write) => {
      if (fail && (v === 0 || v === 5)) throw new Error('growth/reset failed');
      write();
    });
    expect(() => applyDisplayBacking([ref], 3, 3, 1.5)).not.toThrow();
    ref.current = document.createElement('canvas');
    const replacement = ref.current;
    replacement.width = 3;
    replacement.height = 3;
    disposeDisplayBacking();
    const a = lane();
    try {
      await a.enter();
      const first = {
        old: dimensions(canvas),
        replacement: dimensions(replacement),
        starts: a.starts.mock.calls.length,
        notice: a.reports.unconfirmed.mock.calls.length,
      };
      fail = false;
      await a.enter();
      const second = {
        old: dimensions(canvas),
        replacement: dimensions(replacement),
        starts: a.starts.mock.calls.length,
      };
      expect(first).toEqual({ old: [5, 3], replacement: [3, 3], starts: 0, notice: 1 });
      expect(second).toEqual({ old: [0, 0], replacement: [3, 3], starts: 1 });
    } finally {
      fail = false;
      disposeDisplayBacking();
      a.made.unmount();
    }
  });
  it('restores the previous sibling as well as the failed second backing, without numerical policy', async () => {
    expect(getWorkspaceLedger()).toBeNull();
    const a = overlay(),
      b = overlay();
    intercept(b.canvas, 'height', (v, write) => {
      if (v === 5) throw new Error('second growth failed');
      write();
    });
    expect(() => applyDisplayBacking([a.ref, b.ref], 3, 3, 1.5)).not.toThrow();
    const observed = [dimensions(a.canvas), dimensions(b.canvas)];
    expect(observed).toEqual([
      [3, 3],
      [3, 3],
    ]);
  });
  it('treats a silently incomplete native resize as failure and restores both axes', async () => {
    expect(getWorkspaceLedger()).toBeNull();
    const { canvas, ref } = overlay();
    intercept(canvas, 'height', (v, write) => {
      if (v === 5) return;
      write();
    });
    expect(() => applyDisplayBacking([ref], 3, 3, 1.5)).not.toThrow();
    const a = lane();
    try {
      await a.enter();
      const observed = { geometry: dimensions(canvas), starts: a.starts.mock.calls.length };
      expect(observed).toEqual({ geometry: [3, 3], starts: 1 });
    } finally {
      a.made.unmount();
    }
  });
});
