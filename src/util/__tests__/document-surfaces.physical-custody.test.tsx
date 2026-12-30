import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  prepareDocumentSurfaces,
  publishDocumentSurfaces,
  registerDocumentSurface,
  hasUnfreedDocumentSurfaces,
  resetUnfreedDocumentSurfacesForTests,
} from '../document-surfaces.ts';
import { createOpenDecodeLane } from '../../contexts/open-decode-lane.ts';
import { openPhysicalScope } from '../../contexts/open-physical-scope.ts';
import type { ImageUploadResponse } from '../../contexts/useFile.tsx';

const cleanup: Array<() => void> = [];
function holder() {
  const old = document.createElement('canvas');
  old.width = 3;
  old.height = 2;
  const ref = { current: old as HTMLCanvasElement | null };
  const replaced = vi.fn((next: HTMLCanvasElement) => {
    ref.current = next;
  });
  cleanup.push(registerDocumentSurface(ref, { current: () => ref.current, replace: replaced }));
  return { old, ref, replaced };
}
const dims = (c: HTMLCanvasElement) => [c.width, c.height];
function createAlias(...canvases: HTMLCanvasElement[]) {
  const create = vi.spyOn(document, 'createElement');
  for (const canvas of canvases) create.mockReturnValueOnce(canvas);
  return create;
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
function lane() {
  const starts = vi.fn(async () => ({ image: { removeAttribute: vi.fn() } }) as unknown as ImageUploadResponse);
  const reports = { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn(), unconfirmed: vi.fn() };
  const made = createOpenDecodeLane(starts, reports, openPhysicalScope());
  made.mount();
  cleanup.push(() => made.unmount());
  const enter = async () => {
    const claim = await made.enter(new File(['x'], 'new.png'), () => true);
    claim?.release('refused');
  };
  return { starts, reports, made, enter };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const stop of cleanup.splice(0).reverse()) stop();
  resetUnfreedDocumentSurfacesForTests();
});
describe('staged document surface physical ownership', () => {
  it.each([false, true])('refuses factory alias without modifying/zeroing any live canvas, foreign=%s', (foreign) => {
    const a = holder(),
      b = holder();
    const alias = foreign ? b.old : a.old;
    const spy = createAlias(alias);
    let refused = false;
    try {
      prepareDocumentSurfaces([a.ref], 'new', 4, 5, 1).cancel();
    } catch {
      refused = true;
    }
    const observed = { refused, a: dims(a.old), b: dims(b.old), native: spy.mock.calls.length };
    expect(observed).toEqual({ refused: true, a: [3, 2], b: [3, 2], native: 1 });
  });
  it('refuses the same new surface returned twice before publication', () => {
    const a = holder(),
      b = holder(),
      shared = document.createElement('canvas');
    const spy = createAlias(shared, shared);
    let refused = false;
    try {
      const p = prepareDocumentSurfaces([a.ref, b.ref], 'new', 4, 5, 1);
      publishDocumentSurfaces(a.ref, 'new');
      p.cancel();
    } catch {
      refused = true;
    }
    const observed = {
      refused,
      bothOld: a.ref.current === a.old && b.ref.current === b.old,
      shared: dims(shared),
      native: spy.mock.calls.length,
    };
    expect(observed).toEqual({ refused: true, bothOld: true, shared: [0, 0], native: 2 });
  });
  it('refuses and retires a silently malformed staged surface before publication', () => {
    const a = holder(),
      next = document.createElement('canvas');
    intercept(next, 'height', (v, write) => {
      if (v === 5) return;
      write();
    });
    createAlias(next);
    let refused = false;
    try {
      const p = prepareDocumentSurfaces([a.ref], 'new', 4, 5, 1);
      publishDocumentSurfaces(a.ref, 'new');
      p.cancel();
    } catch {
      refused = true;
    }
    const observed = { refused, old: a.ref.current === a.old, staged: dims(next) };
    expect(observed).toEqual({ refused: true, old: true, staged: [0, 0] });
  });
  it('keeps failed staged retirement in page custody and retries exact canvas before new Open', async () => {
    const a = holder(),
      next = document.createElement('canvas');
    let stuck = true;
    for (const axis of ['width', 'height'] as const)
      intercept(next, axis, (v, write) => {
        if (v === 0 && stuck) return;
        write();
      });
    createAlias(next);
    const p = prepareDocumentSurfaces([a.ref], 'new', 4, 5, 1);
    const settled = vi.fn(),
      doubt = vi.fn();
    p.whenSettled(settled, doubt);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    p.cancel();
    const b = lane();
    try {
      await b.enter();
      const first = {
        starts: b.starts.mock.calls.length,
        notice: b.reports.unconfirmed.mock.calls.length,
        staged: dims(next),
        doubt: doubt.mock.calls.length,
      };
      stuck = false;
      await b.enter();
      const second = {
        starts: b.starts.mock.calls.length,
        staged: dims(next),
        settled: settled.mock.calls.length,
        flag: hasUnfreedDocumentSurfaces(),
      };
      expect(first).toEqual({ starts: 0, notice: 1, staged: [4, 5], doubt: 1 });
      expect(second).toEqual({ starts: 1, staged: [0, 0], settled: 1, flag: false });
    } finally {
      stuck = false;
      next.width = 0;
      next.height = 0;
    }
  });
  it.each(['cancel', 'publish'] as const)(
    'does not start a decoder from inside the successful %s retirement setter',
    async (mode) => {
      const a = holder(),
        next = document.createElement('canvas'),
        b = lane();
      createAlias(next);
      const p = prepareDocumentSurfaces([a.ref], 'new', 4, 5, 1, { freeReplaced: true });
      const retiring = mode === 'cancel' ? next : a.old;
      let entered: Promise<void> | undefined;
      let at: number[] | undefined;
      intercept(retiring, 'width', (v, write) => {
        if (v === 0 && !entered) {
          at = dims(retiring);
          entered = b.enter();
        }
        write();
      });
      if (mode === 'cancel') p.cancel();
      else publishDocumentSurfaces(a.ref, 'new');
      await entered;
      const first = { starts: b.starts.mock.calls.length, notice: b.reports.unconfirmed.mock.calls.length, at };
      await b.enter();
      expect(first).toEqual({ starts: 0, notice: 1, at: mode === 'cancel' ? [4, 5] : [3, 2] });
      expect(b.starts).toHaveBeenCalledTimes(1);
    }
  );
  it('refuses a staged surface whose geometry changes between preparation and publication', () => {
    const a = holder(),
      next = document.createElement('canvas');
    createAlias(next);
    prepareDocumentSurfaces([a.ref], 'new', 4, 5, 1);
    next.height = 6;
    let refused = false;
    try {
      publishDocumentSurfaces(a.ref, 'new');
    } catch {
      refused = true;
    }
    const observed = {
      refused,
      old: a.ref.current === a.old,
      staged: dims(next),
      replacements: a.replaced.mock.calls.length,
    };
    expect(observed).toEqual({ refused: true, old: true, staged: [0, 0], replacements: 0 });
  });
  it('rolls back the entire group if a replacement callback invalidates an already shown backing geometry', () => {
    const a = holder(),
      b = holder(),
      nextA = document.createElement('canvas'),
      nextB = document.createElement('canvas');
    createAlias(nextA, nextB);
    prepareDocumentSurfaces([a.ref, b.ref], 'new', 4, 5, 1, { freeReplaced: true });
    b.replaced.mockImplementationOnce((next) => {
      b.ref.current = next;
      nextA.height = 7;
    });
    let refused = false;
    try {
      publishDocumentSurfaces(a.ref, 'new');
    } catch {
      refused = true;
    }
    const observed = {
      refused,
      bothOld: a.ref.current === a.old && b.ref.current === b.old,
      oldA: dims(a.old),
      oldB: dims(b.old),
      stagedA: dims(nextA),
      stagedB: dims(nextB),
    };
    expect(observed).toEqual({
      refused: true,
      bothOld: true,
      oldA: [3, 2],
      oldB: [3, 2],
      stagedA: [0, 0],
      stagedB: [0, 0],
    });
  });
});
