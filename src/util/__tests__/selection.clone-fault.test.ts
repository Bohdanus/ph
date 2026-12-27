/**
 * `cloneBitmapToCanvas` allocates its surface before it can fail. Until it returns, no caller holds that surface, so a
 * clone that cannot finish gives it back itself (PEWORK-1561).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cloneBitmapToCanvas, SelectionCanvasContextError } from '../selection.ts';

type Side = 'width' | 'height';
type Write = `${Side}=${number}`;

/** A canvas that records every dimension write, and can refuse one of them while keeping its old value. */
class Surface {
  readonly writes: Write[] = [];
  private readonly size: { width: number; height: number };
  private readonly context: () => unknown;
  private readonly refusal?: { write: Write; error: Error };

  constructor(width: number, height: number, context: () => unknown, refusal?: { write: Write; error: Error }) {
    this.size = { width, height };
    this.context = context;
    this.refusal = refusal;
  }

  get width() {
    return this.size.width;
  }

  set width(value: number) {
    this.write('width', value);
  }

  get height() {
    return this.size.height;
  }

  set height(value: number) {
    this.write('height', value);
  }

  getContext() {
    return this.context();
  }

  private write(side: Side, value: number) {
    const write: Write = `${side}=${value}`;
    this.writes.push(write);
    if (this.refusal?.write === write) throw this.refusal.error;
    this.size[side] = value;
  }
}

function stubOffscreenSurfaces(context: () => unknown, refusal?: { write: Write; error: Error }) {
  const made: Surface[] = [];
  vi.stubGlobal(
    'OffscreenCanvas',
    class extends Surface {
      constructor(width: number, height: number) {
        super(width, height, context, refusal);
        made.push(this);
      }
    }
  );
  return made;
}

/** The `document.createElement('canvas')` path: the surface starts empty and is sized by its two setters. */
function stubDomSurface(context: () => unknown, refusal?: { write: Write; error: Error }) {
  const surface = new Surface(0, 0, context, refusal);
  vi.stubGlobal('OffscreenCanvas', undefined);
  vi.spyOn(document, 'createElement').mockReturnValue(surface as unknown as HTMLCanvasElement);
  return surface;
}

const source = Object.freeze({ width: 4, height: 3 }) as unknown as ImageBitmap;
const drawing = () => ({ drawImage: vi.fn() });
const refusingDraw = (error: Error) => () => ({
  drawImage: () => {
    throw error;
  },
});

/** What the call threw, so a test can require that very object. */
const thrownBy = (call: () => unknown): unknown => {
  try {
    call();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw');
};

describe('cloneBitmapToCanvas gives its surface back when it cannot finish', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('when the surface has no 2D context', () => {
    const made = stubOffscreenSurfaces(() => null);

    const thrown = thrownBy(() => cloneBitmapToCanvas(source));

    expect(thrown).toBeInstanceOf(SelectionCanvasContextError);
    expect((thrown as Error).message).toContain('the 4x3 selection canvas');
    expect(made).toHaveLength(1);
    expect([made[0]!.width, made[0]!.height]).toEqual([0, 0]);
  });

  it('when the draw is refused', () => {
    const refused = new DOMException('The image source is detached', 'InvalidStateError');
    const made = stubOffscreenSurfaces(refusingDraw(refused));

    expect(thrownBy(() => cloneBitmapToCanvas(source))).toBe(refused);
    expect(made).toHaveLength(1);
    expect([made[0]!.width, made[0]!.height]).toEqual([0, 0]);
  });

  it.each<[Side, Side]>([
    ['width', 'height'],
    ['height', 'width'],
  ])('keeps the original error when giving back the %s throws, and still gives back the %s', (broken, other) => {
    const refused = new Error('draw refused');
    const made = stubOffscreenSurfaces(refusingDraw(refused), {
      write: `${broken}=0`,
      error: new Error('release refused'),
    });

    expect(thrownBy(() => cloneBitmapToCanvas(source))).toBe(refused);
    expect(made[0]!.writes).toEqual(['width=0', 'height=0']);
    expect(made[0]![other]).toBe(0);
  });

  it('when the DOM fallback sizes the width and the height setter throws', () => {
    const refused = new Error('height refused');
    const surface = stubDomSurface(drawing, { write: 'height=3', error: refused });

    expect(thrownBy(() => cloneBitmapToCanvas(source))).toBe(refused);
    expect(surface.writes).toEqual(['width=4', 'height=3', 'width=0', 'height=0']);
    expect([surface.width, surface.height]).toEqual([0, 0]);
  });

  it('when the DOM fallback surface has no 2D context', () => {
    const surface = stubDomSurface(() => null);

    expect(() => cloneBitmapToCanvas(source)).toThrow(SelectionCanvasContextError);
    expect([surface.width, surface.height]).toEqual([0, 0]);
  });

  it('control: a clone that finishes keeps its size for the caller', () => {
    const made = stubOffscreenSurfaces(drawing);

    const copy = cloneBitmapToCanvas(source);

    expect(copy).toBe(made[0]);
    expect([copy.width, copy.height]).toEqual([4, 3]);
    expect(made[0]!.writes).toEqual([]);
  });

  it('control: a DOM fallback clone that finishes is only sized, never given back', () => {
    const surface = stubDomSurface(drawing);

    const copy = cloneBitmapToCanvas(source);

    expect(copy).toBe(surface);
    expect(surface.writes).toEqual(['width=4', 'height=3']);
  });
});
