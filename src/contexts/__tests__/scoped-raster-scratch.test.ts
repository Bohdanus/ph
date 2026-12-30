import { afterEach, describe, expect, it, vi } from 'vitest';
import { openPhysicalScope, createOpenPhysicalScope, pageView, type HeavyRelease } from '../open-physical-scope.ts';
import { withScopedOffscreenScratch } from '../scoped-raster-scratch.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';

function fixture(gated: boolean, limit = 1000) {
  const ledger = new WorkspaceMemoryLedger(limit);
  setExportMemoryPolicy(gated ? { ledger, canvasCopies: 1, encoderCopies: 0, qualified: true } : null);
  const scope = openPhysicalScope();
  let stuck = false;
  let onMake = () => {};
  let onReset = () => {};
  let foreign: object | undefined;
  class Band {
    #width: number;
    #height: number;
    constructor(w: number, h: number) {
      this.#width = w;
      this.#height = h;
      made.push(this);
      onMake();
      if (foreign) return foreign as Band;
    }
    get width() {
      return this.#width;
    }
    set width(v: number) {
      if (v === 0) onReset();
      if (!stuck || v !== 0) this.#width = v;
    }
    get height() {
      return this.#height;
    }
    set height(v: number) {
      if (!stuck || v !== 0) this.#height = v;
    }
  }
  const made: Band[] = [];
  vi.stubGlobal('OffscreenCanvas', Band);
  return {
    ledger,
    scope,
    made,
    stuck: (value: boolean) => {
      stuck = value;
    },
    onMake: (fn: () => void) => {
      onMake = fn;
    },
    onReset: (fn: () => void) => {
      onReset = fn;
    },
    foreign: (value: object) => {
      foreign = value;
    },
  };
}
afterEach(() => {
  vi.unstubAllGlobals();
  setExportMemoryPolicy(null);
});
describe.each([true, false])('operation-owned scratch factory (qualified=%s)', (gated) => {
  it('refuses forged, other-scope, expired and absent owner before allocation', () => {
    const f = fixture(gated);
    const foreignScope = createOpenPhysicalScope();
    const wrong = foreignScope.holdHeavy('other scope')!;
    const owner = f.scope.holdHeavy('actual command')!;
    owner();
    const hold = Symbol('independent Open');
    expect(f.scope.hold(hold)).toBe(true);
    try {
      for (const invalid of [() => {}, wrong, owner, undefined]) {
        expect(() => withScopedOffscreenScratch(invalid as HeavyRelease, 4, 3, 48, [], () => true)).toThrow(
          'no live operation authority'
        );
      }
      expect(f.made).toHaveLength(0);
      expect(f.ledger.snapshot().openReservations).toBe(0);
    } finally {
      f.scope.release(hold);
      wrong();
    }
  });
  it('admits explicitly delegated scratch with peak reservation and exact retirement', () => {
    const f = fixture(gated);
    const owner = f.scope.holdHeavy('actual command')!;
    let during = 0;
    try {
      const answer = withScopedOffscreenScratch(owner, 4, 3, 48, [], (canvas) => {
        const snapshot = f.ledger.snapshot();
        during = snapshot.unmaterializedBytes + snapshot.headroomBytes;
        expect(canvas.width).toBe(4);
        expect(canvas.height).toBe(3);
        expect(f.scope.holdHeavy('loser')).toBeNull();
        return 7;
      });
      expect(answer).toBe(7);
      expect(during).toBe(gated ? 96 : 0);
      expect(f.made.map((x) => [x.width, x.height])).toEqual([[0, 0]]);
      expect(f.ledger.snapshot().liveBytes).toBe(0);
      expect(f.ledger.snapshot().openReservations).toBe(0);
      expect(f.scope.heavyHeld()).toBe(true);
    } finally {
      owner();
    }
    expect(f.scope.heavyHeld()).toBe(false);
  });
  it('pins producer through reentrant logical release during factory and retires the late result', () => {
    const f = fixture(gated);
    const owner = f.scope.holdHeavy('actual command')!;
    const nested = Symbol('nested Open');
    const consume = vi.fn(() => true);
    let atFactory: boolean | undefined;
    f.onMake(() => {
      owner();
      atFactory = f.scope.hold(nested);
      if (atFactory) f.scope.release(nested);
    });
    try {
      expect(() => withScopedOffscreenScratch(owner, 4, 3, 48, [], consume)).toThrow('no longer current');
      expect(atFactory).toBe(false);
      expect(consume).not.toHaveBeenCalled();
      expect(f.made.map((x) => [x.width, x.height])).toEqual([[0, 0]]);
      expect(f.scope.hold(nested)).toBe(true);
      expect(f.ledger.snapshot().openReservations).toBe(0);
    } finally {
      f.scope.release(nested);
      owner();
    }
  });
  it('does not return successful classification if owner ends inside retirement callback', () => {
    const f = fixture(gated);
    const owner = f.scope.holdHeavy('actual command')!;
    const nested = Symbol('nested Open');
    let during: boolean | undefined;
    f.onReset(() => {
      owner();
      during = f.scope.hold(nested);
      if (during) f.scope.release(nested);
    });
    try {
      expect(() => withScopedOffscreenScratch(owner, 4, 3, 48, [], () => true)).toThrow('no longer current');
      expect(during).toBe(false);
      expect(f.made.map((x) => [x.width, x.height])).toEqual([[0, 0]]);
      expect(f.scope.hold(nested)).toBe(true);
    } finally {
      f.scope.release(nested);
      owner();
    }
  });
  it('retains failed physical retirement in existing page scope, then allows a fresh command', () => {
    const f = fixture(gated);
    const owner = f.scope.holdHeavy('actual command')!;
    f.stuck(true);
    const primary = new Error('readback fault');
    try {
      expect(() =>
        withScopedOffscreenScratch(owner, 4, 3, 48, [], () => {
          throw primary;
        })
      ).toThrow(primary);
      owner();
      expect(f.made.map((x) => [x.width, x.height])).toEqual([[4, 3]]);
      expect(pageView().observe().questions).toBe(1);
      expect(f.scope.holdHeavy('independent allocation')).toBeNull();
      f.stuck(false);
      const next = f.scope.holdHeavy('retry')!;
      expect(next).not.toBeNull();
      expect(f.made.map((x) => [x.width, x.height])).toEqual([[0, 0]]);
      expect(f.ledger.snapshot().openReservations).toBe(0);
      expect(pageView().observe().questions).toBe(0);
      next();
    } finally {
      f.stuck(false);
      owner();
      pageView().retryUnsettledMemory();
    }
  });
  it('rejects a known foreign native result without consuming or retiring it', () => {
    const f = fixture(gated);
    const foreign = new OffscreenCanvas(4, 3);
    f.foreign(foreign);
    const owner = f.scope.holdHeavy('actual command')!;
    const consume = vi.fn(() => true);
    try {
      expect(() => withScopedOffscreenScratch(owner, 4, 3, 48, [foreign], consume)).toThrow('aliases');
      expect(consume).not.toHaveBeenCalled();
      expect([foreign.width, foreign.height]).toEqual([4, 3]);
      expect(f.ledger.snapshot().openReservations).toBe(0);
    } finally {
      owner();
    }
  });
});
it('refuses insufficient qualified peak before native construction and releases its child', () => {
  const f = fixture(true, 95);
  const owner = f.scope.holdHeavy('actual command')!;
  try {
    expect(() => withScopedOffscreenScratch(owner, 4, 3, 48, [], () => true)).toThrow();
    expect(f.made).toHaveLength(0);
  } finally {
    owner();
  }
  expect(f.scope.heavyHeld()).toBe(false);
  expect(f.ledger.snapshot().openReservations).toBe(0);
});
