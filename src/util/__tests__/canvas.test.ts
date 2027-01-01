import { describe, expect, it, vi } from 'vitest';
import { clearCanvasBackingStore, resetOverlayAlpha, resizeCanvas } from '../canvas.ts';
import type { Ctx2D } from '../../contexts/general-types.ts';

/**
 * Assigning `width`/`height` on a real canvas resets its drawing state, so the
 * conditional writes in `resizeCanvas` are the behaviour worth pinning. The spy
 * canvas records every write so the test can prove untouched dimensions are not
 * reassigned.
 */
function createSpyCanvas(width: number, height: number) {
  const size = { width, height };
  const widthWrites: number[] = [];
  const heightWrites: number[] = [];
  const attributes = new Map<string, string>();

  // Mock transform state
  let currentTransform = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

  const mockContext = {
    getTransform: vi.fn(() => currentTransform),
    setTransform: vi.fn((a, b, c, d, e, f) => {
      currentTransform = { a, b, c, d, e, f };
    }),
    scale: vi.fn((x, y) => {
      currentTransform = { a: x, b: 0, c: 0, d: y, e: 0, f: 0 };
    }),
  };

  const canvas = {
    get width() {
      return size.width;
    },
    set width(value: number) {
      widthWrites.push(value);
      size.width = value;
      currentTransform = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }; // a real canvas resets its context state on any write
    },
    get height() {
      return size.height;
    },
    set height(value: number) {
      heightWrites.push(value);
      size.height = value;
      currentTransform = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
    },
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    removeAttribute: (name: string) => attributes.delete(name),
    getContext: vi.fn(() => mockContext),
  } as unknown as HTMLCanvasElement;

  return { canvas, widthWrites, heightWrites, mockContext, getTransform: () => currentTransform };
}

describe('resizeCanvas', () => {
  it('applies both dimensions when both differ', () => {
    const { canvas, widthWrites, heightWrites } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, 200, 80);

    expect(canvas.width).toBe(200);
    expect(canvas.height).toBe(80);
    expect(widthWrites).toEqual([200]);
    expect(heightWrites).toEqual([80]);
  });

  it('leaves an already matching dimension untouched', () => {
    const { canvas, widthWrites, heightWrites } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, 100, 50);

    expect(widthWrites).toEqual([]);
    expect(heightWrites).toEqual([]);
    expect(canvas.width).toBe(100);
    expect(canvas.height).toBe(50);
  });

  it('only writes the dimension that changed', () => {
    const { canvas, widthWrites, heightWrites } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, 100, 300);

    expect(widthWrites).toEqual([]);
    expect(heightWrites).toEqual([300]);
  });

  it('works on a real HTMLCanvasElement', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 10;
    canvas.height = 20;

    resizeCanvas(canvas, 300, 400);

    expect(canvas.width).toBe(300);
    expect(canvas.height).toBe(400);
  });

  it('applies a zero or negative target size instead of ignoring it', () => {
    const { canvas, widthWrites } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, 0, -5);

    expect(widthWrites).toEqual([0]);
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(-5);
  });

  it('writes each dimension at most once per call', () => {
    const { canvas, widthWrites, heightWrites } = createSpyCanvas(1, 1);
    const spy = vi.spyOn(canvas, 'width', 'set');

    resizeCanvas(canvas, 2, 2);

    expect(widthWrites).toEqual([2]);
    expect(heightWrites).toEqual([2]);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('replaces a skewed or translated transform with the requested scale', () => {
    const { canvas, mockContext, getTransform } = createSpyCanvas(200, 100);
    getTransform().b = 1;
    getTransform().e = 4;

    resizeCanvas(canvas, 100, 50, 2);

    expect(mockContext.setTransform).toHaveBeenCalledWith(2, 0, 0, 2, 0, 0);
    expect(getTransform()).toEqual({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 });
  });

  // Non-finite / degenerate dimensions — documents that resizeCanvas currently
  // forwards these values verbatim to the canvas. A defensive Number.isFinite
  // guard would change this behaviour; the tripwires below declare what such a
  // guard ought to guarantee before it lands.

  it('passes NaN dimensions through to the canvas', () => {
    const { canvas, widthWrites, heightWrites } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, NaN, NaN);

    expect(widthWrites).toEqual([NaN]);
    expect(heightWrites).toEqual([NaN]);
    expect(canvas.width).toBeNaN();
    expect(canvas.height).toBeNaN();
  });

  it('passes -Infinity dimensions through to the canvas', () => {
    const { canvas, widthWrites, heightWrites } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, -Infinity, -Infinity);

    expect(widthWrites).toEqual([-Infinity]);
    expect(heightWrites).toEqual([-Infinity]);
    expect(canvas.width).toBe(-Infinity);
    expect(canvas.height).toBe(-Infinity);
  });

  it('passes Infinity dimensions through to the canvas', () => {
    const { canvas, widthWrites, heightWrites } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, Infinity, Infinity);

    expect(widthWrites).toEqual([Infinity]);
    expect(heightWrites).toEqual([Infinity]);
    expect(canvas.width).toBe(Infinity);
    expect(canvas.height).toBe(Infinity);
  });

  it('passes Infinity width through even when a HiDPI ratio is applied', () => {
    const { canvas, widthWrites, heightWrites } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, Infinity, 200, 2);

    expect(widthWrites).toEqual([Infinity]);
    expect(heightWrites).toEqual([400]);
  });

  it('applies zero width without touching height', () => {
    const { canvas, widthWrites, heightWrites } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, 0, 50);

    expect(widthWrites).toEqual([0]);
    expect(heightWrites).toEqual([]);
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(50);
  });

  it('applies zero height without touching width', () => {
    const { canvas, widthWrites, heightWrites } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, 100, 0);

    expect(widthWrites).toEqual([]);
    expect(heightWrites).toEqual([0]);
    expect(canvas.width).toBe(100);
    expect(canvas.height).toBe(0);
  });

  it('applies both zero dimensions', () => {
    const { canvas, widthWrites, heightWrites } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, 0, 0);

    expect(widthWrites).toEqual([0]);
    expect(heightWrites).toEqual([0]);
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
  });

  it('applies negative dimensions without clamping', () => {
    const { canvas, widthWrites, heightWrites } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, -100, -200);

    expect(widthWrites).toEqual([-100]);
    expect(heightWrites).toEqual([-200]);
    expect(canvas.width).toBe(-100);
    expect(canvas.height).toBe(-200);
  });

  it('applies negative width without clamping height', () => {
    const { canvas, widthWrites, heightWrites } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, -50, 50);

    expect(widthWrites).toEqual([-50]);
    expect(heightWrites).toEqual([]);
    expect(canvas.width).toBe(-50);
    expect(canvas.height).toBe(50);
  });

  it('applies very large dimensions', () => {
    const { canvas, widthWrites, heightWrites } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, 1_000_000, 2_000_000);

    expect(widthWrites).toEqual([1_000_000]);
    expect(heightWrites).toEqual([2_000_000]);
    expect(canvas.width).toBe(1_000_000);
    expect(canvas.height).toBe(2_000_000);
  });

  it('scales very large dimensions with a HiDPI ratio', () => {
    const { canvas, widthWrites, heightWrites } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, 500_000, 1_000_000, 2);

    expect(widthWrites).toEqual([1_000_000]);
    expect(heightWrites).toEqual([2_000_000]);
    expect(canvas.width).toBe(1_000_000);
    expect(canvas.height).toBe(2_000_000);
  });
});

describe('clearCanvasBackingStore', () => {
  it('clears the whole backing bitmap under identity and restores the drawing transform', () => {
    const canvas = { width: 40, height: 20 } as HTMLCanvasElement;
    let transform = { a: 0.4, b: 0, c: 0, d: 0.4, e: 0, f: 0 };
    const savedTransforms: (typeof transform)[] = [];
    const clearState: Array<{ args: number[]; transform: typeof transform }> = [];
    const ctx = {
      canvas,
      save: vi.fn(() => savedTransforms.push({ ...transform })),
      setTransform: vi.fn((a: number, b: number, c: number, d: number, e: number, f: number) => {
        transform = { a, b, c, d, e, f };
      }),
      clearRect: vi.fn((...args: [number, number, number, number]) => {
        clearState.push({ args, transform: { ...transform } });
      }),
      restore: vi.fn(() => {
        transform = savedTransforms.pop()!;
      }),
    } as unknown as Ctx2D;

    clearCanvasBackingStore(ctx);

    expect(clearState).toEqual([{ args: [0, 0, 40, 20], transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 } }]);
    expect(transform).toEqual({ a: 0.4, b: 0, c: 0, d: 0.4, e: 0, f: 0 });
  });

  it('preserves the caller clipping region during a backing-store clear', () => {
    const canvas = { width: 40, height: 20 } as HTMLCanvasElement;
    let transform = { a: 0.4, b: 0, c: 0, d: 0.4, e: 0, f: 0 };
    let clippingRegion: string | null = 'selection';
    const savedStates: Array<{ transform: typeof transform; clippingRegion: string | null }> = [];
    const clearState: Array<{ args: number[]; transform: typeof transform; clippingRegion: string | null }> = [];
    const ctx = {
      canvas,
      save: vi.fn(() => savedStates.push({ transform: { ...transform }, clippingRegion })),
      setTransform: vi.fn((a: number, b: number, c: number, d: number, e: number, f: number) => {
        transform = { a, b, c, d, e, f };
      }),
      clearRect: vi.fn((...args: [number, number, number, number]) => {
        clearState.push({ args, transform: { ...transform }, clippingRegion });
      }),
      restore: vi.fn(() => {
        const saved = savedStates.pop()!;
        transform = saved.transform;
        clippingRegion = saved.clippingRegion;
      }),
    } as unknown as Ctx2D;

    clearCanvasBackingStore(ctx);

    expect(clearState).toEqual([
      {
        args: [0, 0, 40, 20],
        transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
        clippingRegion: 'selection',
      },
    ]);
    expect(transform).toEqual({ a: 0.4, b: 0, c: 0, d: 0.4, e: 0, f: 0 });
    expect(clippingRegion).toBe('selection');
  });

  it('restores the caller save stack when clearing throws', () => {
    const canvas = { width: 40, height: 20 } as HTMLCanvasElement;
    const identity = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
    let transform = { ...identity };
    const savedTransforms: (typeof transform)[] = [];
    const ctx = {
      canvas,
      save: vi.fn(() => savedTransforms.push({ ...transform })),
      setTransform: vi.fn((a: number, b: number, c: number, d: number, e: number, f: number) => {
        transform = { a, b, c, d, e, f };
      }),
      clearRect: vi.fn(() => {
        throw new Error('clear failed');
      }),
      restore: vi.fn(() => {
        transform = savedTransforms.pop()!;
      }),
    } as unknown as Ctx2D;

    ctx.save();
    ctx.setTransform(0.4, 0, 0, 0.4, 0, 0);
    const callerTransform = { ...transform };

    expect(() => clearCanvasBackingStore(ctx)).toThrow('clear failed');
    expect(ctx.save).toHaveBeenCalledTimes(2);
    expect(ctx.restore).toHaveBeenCalledTimes(1);
    expect(savedTransforms).toHaveLength(1);
    expect(transform).toEqual(callerTransform);

    ctx.restore();

    expect(savedTransforms).toHaveLength(0);
    expect(transform).toEqual(identity);
  });
});

describe('resizeCanvas fail-closed tripwires (known gaps this hardens)', () => {
  // Each block below asserts the behaviour we WANT from a missing input guard.
  // It is wrapped in `it.fails` so it stays green while the gap is open; the
  // moment the guard lands and the assertion starts passing, `it.fails` flips
  // and the tripwire reports an unexpected pass, which is the signal to delete it.

  it.fails('guards against NaN width by leaving the canvas untouched', () => {
    // `Math.round(NaN * ratio)` is NaN, and `canvas.width !== NaN` is always
    // true, so the NaN is written unconditionally. A missing Number.isFinite
    // guard should leave the canvas at its current width and height.
    const { canvas } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, NaN, 50);

    expect(canvas.width).toBe(100);
    expect(canvas.height).toBe(50);
  });

  it.fails('guards against NaN height by leaving the canvas untouched', () => {
    // Same gap on the vertical axis: NaN height is written verbatim.
    const { canvas } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, 100, NaN);

    expect(canvas.width).toBe(100);
    expect(canvas.height).toBe(50);
  });

  it.fails('guards against Infinity width by leaving the canvas untouched', () => {
    // `Math.round(Infinity * ratio)` is Infinity; browsers clamp this to an
    // internal maximum, but resizeCanvas forwards it raw to the spy. A guard
    // should leave the canvas at its current width.
    const { canvas } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, Infinity, 50);

    expect(canvas.width).toBe(100);
    expect(canvas.height).toBe(50);
  });

  it.fails('guards against Infinity height by leaving the canvas untouched', () => {
    const { canvas } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, 100, Infinity);

    expect(canvas.width).toBe(100);
    expect(canvas.height).toBe(50);
  });

  it.fails('guards against -Infinity width by leaving the canvas untouched', () => {
    // -Infinity is equally non-finite; the guard should treat it the same as
    // NaN and +Infinity.
    const { canvas } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, -Infinity, 50);

    expect(canvas.width).toBe(100);
    expect(canvas.height).toBe(50);
  });

  it.fails('guards against -Infinity height by leaving the canvas untouched', () => {
    const { canvas } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, 100, -Infinity);

    expect(canvas.width).toBe(100);
    expect(canvas.height).toBe(50);
  });

  it.fails('does not redundantly rewrite a canvas that already has NaN width', () => {
    // The `!==` comparison used for `needsResize` can never be false when either
    // operand is NaN (NaN !== NaN is always true), so a canvas already at NaN
    // width is rewritten every call. A guard that rejects NaN would also fix
    // this redundant write.
    const { canvas, widthWrites } = createSpyCanvas(NaN, 50);

    resizeCanvas(canvas, NaN, 50);

    expect(widthWrites).toEqual([]);
  });
});

function createAlphaCtx(globalAlpha: number) {
  return { globalAlpha, setLineDash: vi.fn() } as unknown as Ctx2D;
}

describe('resetOverlayAlpha', () => {
  it('restores full opacity on a context a previous tool left at its own alpha', () => {
    const ctx = createAlphaCtx(0.2);

    resetOverlayAlpha(ctx);

    expect(ctx.globalAlpha).toBe(1);
  });

  it('leaves an already clean context at full opacity', () => {
    const ctx = createAlphaCtx(1);

    resetOverlayAlpha(ctx);

    expect(ctx.globalAlpha).toBe(1);
  });

  it('resets on every call, so a paint can never inherit the previous one', () => {
    const ctx = createAlphaCtx(0.5);

    resetOverlayAlpha(ctx);
    ctx.globalAlpha = 0.9;
    resetOverlayAlpha(ctx);

    expect(ctx.globalAlpha).toBe(1);
  });

  it('leaves the line dash alone, which the painters that use one own themselves', () => {
    const ctx = createAlphaCtx(0.2);

    resetOverlayAlpha(ctx);

    expect(ctx.setLineDash).not.toHaveBeenCalled();
  });

  it('corrects the paint inside a bracket but cannot heal the context after it', () => {
    // `useAnts.animate` calls the reset between its own `save()` and `restore()`, so the `restore()`
    // puts the leaked alpha straight back and the next painter still inherits it. That is why the
    // reset is a per-paint discipline for the painter that runs it and not a property of the
    // context — and why bracketing the WRITERS is the only thing that stops the leak at the source.
    // A `vi.fn()` context cannot show this, so the stack is modelled.
    let state = { globalAlpha: 0.2 };
    const stack: { globalAlpha: number }[] = [];
    const ctx = {
      get globalAlpha() {
        return state.globalAlpha;
      },
      set globalAlpha(value: number) {
        state.globalAlpha = value;
      },
      save: () => {
        stack.push({ ...state });
      },
      restore: () => {
        const popped = stack.pop();
        if (popped) state = { ...popped };
      },
      setLineDash: vi.fn(),
    } as unknown as Ctx2D;

    ctx.save();
    resetOverlayAlpha(ctx);
    // The paint inside the bracket is correct.
    expect(ctx.globalAlpha).toBe(1);

    ctx.restore();
    // And the context is exactly as dirty as it was before.
    expect(ctx.globalAlpha).toBe(0.2);
  });
});

describe('resizeCanvas at a ratio of 1', () => {
  it('restores the identity transform when the backing store did not change and a scale was left behind', () => {
    // 2x2 at ratio 0.8 rounds to a 2x2 backing store, so ratio 1 needs no dimension write and the
    // browser never resets the transform: the 0.8 scale would otherwise survive into 1:1 painting.
    const { canvas, widthWrites, heightWrites, mockContext, getTransform } = createSpyCanvas(2, 2);
    resizeCanvas(canvas, 2, 2, 0.8);
    expect(getTransform().a).toBe(0.8);

    resizeCanvas(canvas, 2, 2, 1);

    expect(getTransform()).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
    expect(mockContext.setTransform).toHaveBeenLastCalledWith(1, 0, 0, 1, 0, 0);
    expect(canvas.getAttribute('data-hidpi-ratio')).toBeNull();
    // The fix must not reset the backing store to repair a transform.
    expect(widthWrites).toEqual([]);
    expect(heightWrites).toEqual([]);
  });

  it('restores identity when the logical size changed but the backing store is the same size (2x -> 1x)', () => {
    const { canvas, widthWrites, heightWrites, getTransform } = createSpyCanvas(200, 100);
    resizeCanvas(canvas, 100, 50, 2);
    expect(getTransform().a).toBe(2);

    resizeCanvas(canvas, 200, 100, 1);

    expect(canvas.width).toBe(200);
    expect(canvas.height).toBe(100);
    expect(widthWrites).toEqual([]);
    expect(heightWrites).toEqual([]);
    expect(getTransform()).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
    expect(canvas.getAttribute('data-hidpi-ratio')).toBeNull();
  });

  it('replaces a skewed or translated transform with identity', () => {
    const { canvas, mockContext, getTransform } = createSpyCanvas(100, 50);
    getTransform().b = 1;
    getTransform().e = 7;

    resizeCanvas(canvas, 100, 50, 1);

    expect(mockContext.setTransform).toHaveBeenCalledWith(1, 0, 0, 1, 0, 0);
    expect(getTransform()).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
  });

  it.each(['a', 'b', 'c', 'd', 'e', 'f'] as const)(
    'restores identity when only the %s component of the transform is off',
    (component) => {
      const { canvas, mockContext, getTransform } = createSpyCanvas(100, 50);
      getTransform()[component] += 3;

      resizeCanvas(canvas, 100, 50, 1);

      expect(mockContext.setTransform).toHaveBeenCalledWith(1, 0, 0, 1, 0, 0);
      expect(getTransform()).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
    }
  );

  it('does not touch an already-identity transform (control)', () => {
    const { canvas, mockContext, widthWrites } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, 100, 50, 1);

    expect(mockContext.setTransform).not.toHaveBeenCalled();
    expect(widthWrites).toEqual([]);
  });

  it('still tolerates a context without getTransform at ratio 1', () => {
    const { canvas, mockContext } = createSpyCanvas(100, 50);
    (mockContext as { getTransform?: unknown }).getTransform = undefined;

    expect(() => resizeCanvas(canvas, 120, 50, 1)).not.toThrow();
    expect(canvas.width).toBe(120);
  });

  it('tolerates a canvas stand-in with no getContext at ratio 1 (callers that never had one before)', () => {
    const { canvas } = createSpyCanvas(100, 50);
    (canvas as unknown as { getContext?: unknown }).getContext = undefined;

    expect(() => resizeCanvas(canvas, 120, 50, 1)).not.toThrow();
    expect(canvas.width).toBe(120);
  });

  it('keeps the ratio-above-1 behaviour: scale applied, attribute written (control)', () => {
    const { canvas, getTransform } = createSpyCanvas(100, 50);

    resizeCanvas(canvas, 50, 25, 2);

    expect(getTransform().a).toBe(2);
    expect(canvas.getAttribute('data-hidpi-ratio')).toBe('2');
  });
  it('applies the scale after a dimension write has reset it, not before (a write resets the context transform)', () => {
    // 50x25 at ratio 2 is a 100x50 backing store: a canvas that is already that size is left alone, one that is not
    // is written, and the write resets the transform to identity. The scale must be read and set AFTER the write.
    const sameSize = createSpyCanvas(100, 50);
    resizeCanvas(sameSize.canvas, 50, 25, 2);
    expect(sameSize.widthWrites).toEqual([]);
    expect(sameSize.getTransform().a).toBe(2);
    expect(sameSize.getTransform().d).toBe(2);

    const resized = createSpyCanvas(10, 10);
    resizeCanvas(resized.canvas, 50, 25, 2);
    expect(resized.widthWrites).toEqual([100]);
    expect(resized.getTransform()).toEqual({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 });
  });

  it('puts a canvas that already has a stale 2x scale back to identity when the ratio drops to 1 at the same backing size', () => {
    const { canvas, getTransform, mockContext } = createSpyCanvas(100, 50);
    mockContext.setTransform(2, 0, 0, 2, 0, 0);

    resizeCanvas(canvas, 100, 50, 1);

    expect(getTransform()).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
  });
});

/** A canvas that records both axes' writes in one list, with the backing size each write leaves. */
function createAxisTrace(width: number, height: number) {
  const size = { width, height };
  const writes: Array<['width' | 'height', number]> = [];
  let largest = width * height;
  const axis = (name: 'width' | 'height') => ({
    get: () => size[name],
    set: (value: number) => {
      writes.push([name, value]);
      size[name] = value;
      largest = Math.max(largest, size.width * size.height);
    },
    configurable: true,
  });
  const canvas = Object.defineProperties({}, { width: axis('width'), height: axis('height') }) as HTMLCanvasElement;
  return { canvas, writes, largest: () => largest };
}

// PEWORK-2164: each write allocates at once, so one axis growing before the other shrinks passes through a canvas
// larger than either end (100x4000 to 4000x100 through 4000x4000).
describe('resizeCanvas when one axis grows and the other shrinks', () => {
  it('writes the shrinking height before the growing width', () => {
    const { canvas, writes, largest } = createAxisTrace(100, 4000);

    resizeCanvas(canvas, 4000, 100);

    expect(writes).toEqual([
      ['height', 100],
      ['width', 4000],
    ]);
    expect(largest()).toBe(400_000);
  });

  it('writes the shrinking width before the growing height', () => {
    const { canvas, writes, largest } = createAxisTrace(4000, 100);

    resizeCanvas(canvas, 100, 4000);

    expect(writes).toEqual([
      ['width', 100],
      ['height', 4000],
    ]);
    expect(largest()).toBe(400_000);
  });

  it('never passes through more pixels than the larger end, over sizes and ratios', () => {
    let seed = 2164;
    const next = (limit: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % limit;
    };
    let mixed = 0;
    for (let trial = 0; trial < 600; trial++) {
      const ratio = [0.8, 1, 1.25, 1.5, 2][next(5)]!;
      const from = { width: next(3000), height: next(3000) };
      const to = { width: next(2000), height: next(2000) };
      const { canvas, writes, largest } = createAxisTrace(from.width, from.height);

      resizeCanvas(canvas, to.width, to.height, ratio);

      const end = { width: Math.round(to.width * ratio), height: Math.round(to.height * ratio) };
      expect({ width: canvas.width, height: canvas.height }).toEqual(end);
      expect(largest()).toBeLessThanOrEqual(Math.max(from.width * from.height, end.width * end.height));
      expect(new Set(writes.map(([name]) => name)).size, 'each axis at most once').toBe(writes.length);
      if ((end.width - from.width) * (end.height - from.height) < 0) mixed += 1;
    }
    expect(mixed).toBeGreaterThan(100);
  });

  it.each([
    ['both grow', 10, 10, 20, 30],
    ['both shrink', 20, 30, 10, 10],
  ])('keeps width first when %s', (_, width, height, toWidth, toHeight) => {
    const { canvas, writes } = createAxisTrace(width, height);

    resizeCanvas(canvas, toWidth, toHeight);

    expect(writes.map(([name]) => name)).toEqual(['width', 'height']);
  });

  it.each([
    ['a negative height', 200, -5],
    ['a NaN height', 200, Number.NaN],
    ['an infinite width', Number.POSITIVE_INFINITY, 5],
  ])('passes %s through as before, width first', (_, toWidth, toHeight) => {
    const { canvas, writes } = createAxisTrace(100, 50);

    resizeCanvas(canvas, toWidth, toHeight);

    expect(writes).toEqual([
      ['width', toWidth],
      ['height', toHeight],
    ]);
  });

  it('does not grow the width when the canvas refuses the shrink without a word', () => {
    const { canvas, writes } = createAxisTrace(100, 4000);
    Object.defineProperty(canvas, 'height', { get: () => 4000, set: () => undefined });

    expect(() => resizeCanvas(canvas, 4000, 100)).toThrow('Canvas height was not resized before width growth');

    expect(writes).toEqual([]);
  });

  it('does not grow the width when the shrink throws, and keeps that error', () => {
    const { canvas, writes } = createAxisTrace(100, 4000);
    const boom = new Error('no backing store');
    Object.defineProperty(canvas, 'height', {
      get: () => 4000,
      set: () => {
        throw boom;
      },
    });

    expect(() => resizeCanvas(canvas, 4000, 100)).toThrow(boom);

    expect(writes).toEqual([]);
  });
});
