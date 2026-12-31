import { useEffect, useRef, useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Shape from '../Shape.tsx';

/**
 * PEWORK-1605: the Shape options-bar thumbnail is 96 x 48 CSS pixels, but it used to ask the shape processor for a
 * surface of `96 * dpr / brushScale` by `48 * dpr / brushScale` document units. `brushScale` is the workspace contain
 * fit, so a large photo at a small fit made that surface hundreds of times the thumbnail it was drawn into (9600 x 4800
 * at a fit of 0.02 and a display ratio of 2, which is 184 MB), and the surface was never given back.
 *
 * The thumbnail is now drawn through a backing scale, so the surface is the thumbnail's own device size, and the one
 * surface made for a draw is released whether the draw succeeds or throws. The thumbnail's own canvas is never released.
 */

const PREVIEW_WIDTH = 96;
const PREVIEW_HEIGHT = 48;

const state = vi.hoisted(() => ({
  scale: 1,
  lineWidth: 5,
  figure: 'rectangle' as string,
  lineDash: null as null | number[],
  alpha: 1,
  failNextDraw: null as Error | null,
  ratio: null as number | null,
}));

const setToolArgsSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      containerRef: { current: null },
      color: '#112233',
      backgroundColor: '#ffeedd',
      totalSize: { width: 6000, height: 4000 },
    },
    vi.fn(),
  ],
}));

vi.mock('../../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => {
    const [toolArgs, setToolArgs] = useState(() => ({
      toolName: 'shape' as const,
      figure: state.figure,
      alpha: state.alpha,
      color: '#112233',
      backgroundColor: '#ffeedd',
      hasFill: false,
      lineWidth: state.lineWidth,
      lineDash: state.lineDash,
    }));
    return {
      toolArgs,
      isDocumentBacked: true,
      setToolArgs: (next: typeof toolArgs) => {
        setToolArgsSpy(next);
        setToolArgs(next);
      },
    };
  },
}));

// The real hook never answers with a zero or a non-finite ratio, so a test that needs one has to supply it.
vi.mock('../../../../hooks/useDevicePixelRatio.ts', async () => {
  const actual = await vi.importActual<typeof import('../../../../hooks/useDevicePixelRatio.ts')>(
    '../../../../hooks/useDevicePixelRatio.ts'
  );
  return { ...actual, useDevicePixelRatio: () => state.ratio ?? actual.useDevicePixelRatio() };
});

vi.mock('../../../../hooks/usePointerPosition.ts', () => ({
  // Raises the contain fit the way the real hook does: once per change, from an effect.
  usePointerPosition: ({ onResize }: { onResize?: (arg: { scale: number }) => void }) => {
    const notified = useRef<number | null>(null);
    useEffect(() => {
      if (Object.is(notified.current, state.scale)) return;
      notified.current = state.scale;
      onResize?.({ scale: state.scale });
    });
    return {
      isPointerDownValid: vi.fn(() => false),
      isPointerMoveValid: vi.fn(() => false),
      isPointerUpValid: vi.fn(() => false),
      getLocalCoords: vi.fn(() => ({ x: 0, y: 0 })),
      isMouseDown: { current: false },
    };
  },
}));

type Matrix = [number, number, number, number, number, number];

/** What one stroke or fill drew, in the device pixels of the surface that received it. */
type Mark = {
  kind: 'stroke' | 'fill';
  shape: 'rect' | 'ellipse' | 'path';
  points: Array<[number, number]>;
  radii?: [number, number];
  lineWidth: number;
  alpha: number;
  dash: number[];
  strokeStyle: unknown;
  fillStyle: unknown;
};

/**
 * The 2D context calls `shape()` makes, with the transform applied at the moment of each mark so a test can ask where
 * a stroke landed rather than which call made it.
 */
class RecordingContext {
  matrix: Matrix = [1, 0, 0, 1, 0, 0];
  lineWidth = 1;
  globalAlpha = 1;
  strokeStyle: unknown = '#000000';
  fillStyle: unknown = '#000000';
  lineCap = 'butt';
  lineJoin = 'miter';
  miterLimit = 10;
  imageSmoothingEnabled = true;
  imageSmoothingQuality = 'low';
  dash: number[] = [];
  marks: Mark[] = [];
  private path: Array<[number, number]> = [];
  private current: { center: [number, number]; radii: [number, number] } | null = null;
  private stack: Array<Pick<RecordingContext, 'matrix' | 'lineWidth' | 'globalAlpha' | 'dash'>> = [];

  private device(x: number, y: number): [number, number] {
    const [a, b, c, d, e, f] = this.matrix;
    return [a * x + c * y + e, b * x + d * y + f];
  }

  setTransform(a: number, b: number, c: number, d: number, e: number, f: number) {
    this.matrix = [a, b, c, d, e, f];
  }
  save() {
    this.stack.push({
      matrix: [...this.matrix] as Matrix,
      lineWidth: this.lineWidth,
      globalAlpha: this.globalAlpha,
      dash: [...this.dash],
    });
  }
  restore() {
    const top = this.stack.pop();
    if (top) Object.assign(this, top);
  }
  setLineDash(dash: number[]) {
    this.dash = [...dash];
  }
  clearRect() {}
  beginPath() {
    this.path = [];
    this.current = null;
  }
  closePath() {}
  moveTo(x: number, y: number) {
    this.path.push(this.device(x, y));
  }
  lineTo(x: number, y: number) {
    this.path.push(this.device(x, y));
  }
  ellipse(cx: number, cy: number, rx: number, ry: number) {
    this.current = {
      center: this.device(cx, cy),
      radii: [rx * Math.abs(this.matrix[0]), ry * Math.abs(this.matrix[3])],
    };
  }
  strokeRect(x: number, y: number, w: number, h: number) {
    this.mark('stroke', 'rect', [this.device(x, y), this.device(x + w, y + h)]);
  }
  fillRect(x: number, y: number, w: number, h: number) {
    this.mark('fill', 'rect', [this.device(x, y), this.device(x + w, y + h)]);
  }
  stroke() {
    this.finishPath('stroke');
  }
  fill() {
    this.finishPath('fill');
  }
  private finishPath(kind: Mark['kind']) {
    if (this.current) this.mark(kind, 'ellipse', [this.current.center], this.current.radii);
    else this.mark(kind, 'path', [...this.path]);
  }
  private mark(kind: Mark['kind'], shape: Mark['shape'], points: Array<[number, number]>, radii?: [number, number]) {
    const scale = Math.abs(this.matrix[0]);
    this.marks.push({
      kind,
      shape,
      points,
      radii,
      lineWidth: this.lineWidth * scale,
      alpha: this.globalAlpha,
      dash: this.dash.map((length) => length * scale),
      strokeStyle: this.strokeStyle,
      fillStyle: this.fillStyle,
    });
  }
  drawImage() {}
}

/** An `OffscreenCanvas` that truncates its size the way a browser does and records every release. */
class RecordingSurface {
  static made: RecordingSurface[] = [];
  readonly createdWidth: number;
  readonly createdHeight: number;
  readonly widthWrites: number[] = [];
  readonly heightWrites: number[] = [];
  readonly ctx = new RecordingContext();
  private w: number;
  private h: number;

  constructor(width: number, height: number) {
    this.w = Math.trunc(width);
    this.h = Math.trunc(height);
    this.createdWidth = this.w;
    this.createdHeight = this.h;
    RecordingSurface.made.push(this);
  }
  get width() {
    return this.w;
  }
  set width(value: number) {
    this.widthWrites.push(value);
    this.w = value;
  }
  get height() {
    return this.h;
  }
  set height(value: number) {
    this.heightWrites.push(value);
    this.h = value;
  }
  getContext() {
    return this.ctx;
  }
  get released() {
    return this.widthWrites.includes(0) && this.heightWrites.includes(0);
  }
}

type Draw = { source: unknown; dx: number; dy: number; dw: number; dh: number; releasedAtDraw: boolean };

/** The thumbnail's own 2D context: what was drawn into it, and whether it was cleared. */
class PreviewContext {
  draws: Draw[] = [];
  clears = 0;
  imageSmoothingEnabled = true;
  imageSmoothingQuality = 'low';
  clearRect() {
    this.clears += 1;
  }
  drawImage(source: unknown, dx: number, dy: number, dw: number, dh: number) {
    const failure = state.failNextDraw;
    if (failure) {
      state.failNextDraw = null;
      throw failure;
    }
    // Whether the surface had already been given back when it was read: the release has to come after the draw.
    this.draws.push({ source, dx, dy, dw, dh, releasedAtDraw: (source as RecordingSurface).released });
  }
}

const previewContexts = new Map<HTMLCanvasElement, PreviewContext>();

const setDevicePixelRatio = (value: number) =>
  Object.defineProperty(window, 'devicePixelRatio', { value, configurable: true });

const previewCanvas = () => document.querySelector('canvas') as HTMLCanvasElement;
const previewContext = () => previewContexts.get(previewCanvas())!;

let originalRatio: number;

beforeEach(() => {
  originalRatio = window.devicePixelRatio;
  RecordingSurface.made = [];
  previewContexts.clear();
  state.scale = 1;
  state.lineWidth = 5;
  state.figure = 'rectangle';
  state.lineDash = null;
  state.alpha = 1;
  state.failNextDraw = null;
  state.ratio = null;
  setToolArgsSpy.mockClear();
  vi.stubGlobal('OffscreenCanvas', RecordingSurface as unknown as typeof OffscreenCanvas);
  // Installed after the setup file's own stub, which is re-installed before every test.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function getContext(this: HTMLCanvasElement) {
    let context = previewContexts.get(this);
    if (!context) {
      context = new PreviewContext();
      previewContexts.set(this, context);
    }
    return context as unknown as CanvasRenderingContext2D;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  setDevicePixelRatio(originalRatio);
  vi.restoreAllMocks();
});

const FITS = [0.02, 0.05, 0.2, 0.5, 1, 2, 5];
const RATIOS = [1, 1.5, 2, 3];

describe('the surface the thumbnail asks for (PEWORK-1605)', () => {
  it.each(FITS.flatMap((fit) => RATIOS.map((ratio) => [fit, ratio] as const)))(
    "is the thumbnail's own device size at a fit of %s and a display ratio of %s",
    (fit, ratio) => {
      state.scale = fit;
      setDevicePixelRatio(ratio);

      render(<Shape />);

      expect(RecordingSurface.made).toHaveLength(1);
      const [surface] = RecordingSurface.made;
      // At most one device pixel short, from the constructor's truncation; never larger than the thumbnail.
      expect(surface.createdWidth).toBeLessThanOrEqual(PREVIEW_WIDTH * ratio);
      expect(surface.createdWidth).toBeGreaterThanOrEqual(PREVIEW_WIDTH * ratio - 1);
      expect(surface.createdHeight).toBeLessThanOrEqual(PREVIEW_HEIGHT * ratio);
      expect(surface.createdHeight).toBeGreaterThanOrEqual(PREVIEW_HEIGHT * ratio - 1);
      // And it is drawn into the thumbnail whole, 1:1.
      const [draw] = previewContext().draws;
      expect(draw.source).toBe(surface);
      expect([draw.dx, draw.dy, draw.dw, draw.dh]).toEqual([0, 0, PREVIEW_WIDTH * ratio, PREVIEW_HEIGHT * ratio]);
    }
  );

  it('does not grow with the document: the smallest fit allocates what the largest does', () => {
    const sizes = [0.0001, 1, 50].map((fit) => {
      RecordingSurface.made = [];
      state.scale = fit;
      const view = render(<Shape />);
      const [surface] = RecordingSurface.made;
      view.unmount();
      return [surface.createdWidth, surface.createdHeight];
    });
    for (const [width, height] of sizes) {
      expect(width).toBeLessThanOrEqual(PREVIEW_WIDTH);
      expect(height).toBeLessThanOrEqual(PREVIEW_HEIGHT);
    }
  });
});

describe('giving the surface back (PEWORK-1605)', () => {
  it('releases the one surface it made, both sides, and keeps the thumbnail canvas', () => {
    setDevicePixelRatio(2);
    const view = render(<Shape />);

    const [surface] = RecordingSurface.made;
    expect(RecordingSurface.made).toHaveLength(1);
    expect(surface.widthWrites).toEqual([0]);
    expect(surface.heightWrites).toEqual([0]);
    expect(previewContext().draws.map((draw) => draw.releasedAtDraw)).toEqual([false]);
    const canvas = previewCanvas();
    expect(canvas.width).toBe(PREVIEW_WIDTH * 2);
    expect(canvas.height).toBe(PREVIEW_HEIGHT * 2);

    view.unmount();
    // Unmounting makes and releases nothing more.
    expect(RecordingSurface.made).toHaveLength(1);
    expect(canvas.width).toBe(PREVIEW_WIDTH * 2);
  });

  it("releases each update's own surface and no other", () => {
    render(<Shape />);
    const slider = screen.getByRole('slider', { name: /Thickness/ });

    for (const value of ['8', '12', '16']) fireEvent.change(slider, { target: { value } });

    expect(RecordingSurface.made.length).toBeGreaterThanOrEqual(4);
    for (const surface of RecordingSurface.made) {
      expect(surface.widthWrites, `surface ${RecordingSurface.made.indexOf(surface)}`).toEqual([0]);
      expect(surface.heightWrites).toEqual([0]);
    }
    // Every draw read a live surface: the release came after it.
    expect(previewContext().draws.map((draw) => draw.source)).toEqual(RecordingSurface.made);
    expect(previewContext().draws.every((draw) => !draw.releasedAtDraw)).toBe(true);
    expect(previewCanvas().width).toBe(PREVIEW_WIDTH);
  });

  it('releases the surface when the draw throws, and the next mount still draws', () => {
    const failure = new Error('drawImage refused');
    state.failNextDraw = failure;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(() => render(<Shape />)).toThrow(failure);

    expect(RecordingSurface.made).toHaveLength(1);
    expect(RecordingSurface.made[0].released).toBe(true);
    // The thumbnail's own canvas was not reset by the failure path.
    expect([...previewContexts.keys()][0].width).toBe(PREVIEW_WIDTH);

    logged.mockRestore();
    RecordingSurface.made = [];
    previewContexts.clear();
    render(<Shape />);
    expect(RecordingSurface.made).toHaveLength(1);
    expect(previewContext().draws).toHaveLength(1);
    expect(RecordingSurface.made[0].released).toBe(true);
  });

  it('does not let a refused release replace the draw', () => {
    // A browser may refuse the reset; the thumbnail was drawn and the refusal is not an error.
    class RefusingSurface extends RecordingSurface {
      set width(_value: number) {
        throw new Error('width reset refused');
      }
      get width() {
        return this.createdWidth;
      }
      set height(_value: number) {
        throw new Error('height reset refused');
      }
      get height() {
        return this.createdHeight;
      }
    }
    vi.stubGlobal('OffscreenCanvas', RefusingSurface as unknown as typeof OffscreenCanvas);

    render(<Shape />);

    expect(previewContext().draws).toHaveLength(1);
  });
});

describe('a thumbnail that cannot be drawn (PEWORK-1605)', () => {
  const blank = () => {
    expect(RecordingSurface.made).toHaveLength(0);
    expect(previewContext().draws).toHaveLength(0);
    expect(previewContext().clears).toBeGreaterThan(0);
  };

  it.each([
    ['not a number', Number.NaN],
    ['infinite', Number.POSITIVE_INFINITY],
    ['negative', -2],
    ['so small that its inverse overflows', 1e-320],
    ['zero', 0],
  ])('allocates nothing for a fit that is %s, and says nothing', (_name, fit) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    state.scale = fit;

    render(<Shape />);

    // NaN is falsy and never reaches the draw; the others are refused by the guard. Either way: blank, quiet.
    expect(RecordingSurface.made).toHaveLength(0);
    expect(previewContext().draws).toHaveLength(0);
    // Blank, not showing whatever was drawn before.
    expect(previewContext().clears).toBeGreaterThan(0);
    expect(error).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['zero', 0],
    ['negative', -3],
    ['infinite', Number.POSITIVE_INFINITY],
  ])('allocates nothing for a stroke width that is %s, clears the thumbnail, and says nothing', (_name, width) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    state.lineWidth = width;

    render(<Shape />);

    blank();
    expect(error).not.toHaveBeenCalled();
  });

  it.each([
    ['zero', 0, true],
    ['negative', -2, true],
    ['not a number', Number.NaN, false],
    ['infinite', Number.POSITIVE_INFINITY, true],
    ['under a device pixel for the whole thumbnail', 0.01, true],
    ['so small that the thumbnail underflows to nothing', 1e-320, true],
  ])('allocates nothing for a display ratio that is %s', (_name, ratio, quiet) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    state.ratio = ratio;

    render(<Shape />);

    expect(RecordingSurface.made).toHaveLength(0);
    expect(previewContexts.get(previewCanvas())?.draws ?? []).toHaveLength(0);
    // React itself warns about a NaN size on the thumbnail's canvas element, which is not the thumbnail's drawing.
    if (quiet) expect(error).not.toHaveBeenCalled();
  });

  it('still draws at the smallest ratio that leaves the thumbnail one device pixel tall', () => {
    state.ratio = 1 / PREVIEW_HEIGHT;

    render(<Shape />);

    expect(RecordingSurface.made).toHaveLength(1);
    expect(previewContext().draws).toHaveLength(1);
  });

  it('allocates nothing for a stroke that underflows to zero once the display ratio is applied', () => {
    state.ratio = 0.5;
    state.lineWidth = Number.MIN_VALUE;

    render(<Shape />);

    blank();
  });

  it('allocates nothing for a stroke width that is not a number', () => {
    // Not asserted quiet: React itself warns about a NaN value on the Thickness slider this seeds.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    state.lineWidth = Number.NaN;

    render(<Shape />);

    blank();
  });

  it('draws again as soon as the inputs are usable, without having been poisoned', () => {
    state.scale = Number.POSITIVE_INFINITY;
    const view = render(<Shape />);
    expect(RecordingSurface.made).toHaveLength(0);

    state.scale = 0.2;
    view.rerender(<Shape />);

    expect(RecordingSurface.made).toHaveLength(1);
    expect(previewContext().draws).toHaveLength(1);
    expect(RecordingSurface.made[0].released).toBe(true);
  });

  it('draws once the stroke width becomes usable', () => {
    state.lineWidth = 0;
    render(<Shape />);
    expect(RecordingSurface.made).toHaveLength(0);

    fireEvent.change(screen.getByRole('slider', { name: /Thickness/ }), { target: { value: '6' } });

    expect(RecordingSurface.made).toHaveLength(1);
    expect(previewContext().draws).toHaveLength(1);
  });
});

describe('where the stroke lands (PEWORK-1605)', () => {
  /**
   * The first mark, in the device pixels of the surface that received it. The surface is drawn into the thumbnail 1:1
   * (the allocation cases above pin its size to the thumbnail's within one pixel), so these ARE the thumbnail's pixels,
   * and they do not depend on how the constructor truncated the surface. Exact to floating-point noise.
   */
  const strokeOf = () => RecordingSurface.made[0].ctx.marks[0];

  const near = (actual: number, expected: number, tolerance = 1e-6) =>
    expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tolerance);

  describe.each([
    [0.2, 1],
    [0.5, 2],
    [1, 1.5],
    [3, 2],
    [0.02, 2],
  ])('at a fit of %s and a display ratio of %s', (fit, ratio) => {
    beforeEach(() => {
      state.scale = fit;
      setDevicePixelRatio(ratio);
    });

    it('insets a rectangle by the same device margin whatever the fit, with a stroke that scales with it', () => {
      state.lineWidth = 9;
      render(<Shape />);

      const stroke = strokeOf();
      const margin = (2.5 + Math.sqrt(9)) * ratio;
      expect(stroke.shape).toBe('rect');
      near(stroke.points[0][0], margin);
      near(stroke.points[0][1], margin);
      near(stroke.points[1][0], PREVIEW_WIDTH * ratio - margin);
      near(stroke.points[1][1], PREVIEW_HEIGHT * ratio - margin);
      // The stroke is a document-space width: its weight on the thumbnail follows the fit.
      near(stroke.lineWidth, 9 * ratio * fit, 1e-9);
      expect(stroke.strokeStyle).toBe('#112233');
    });

    it('centres an ellipse in the thumbnail with half-extents inside the margin', () => {
      state.figure = 'oval';
      state.lineWidth = 4;
      render(<Shape />);

      const stroke = strokeOf();
      const margin = (2.5 + Math.sqrt(4)) * ratio;
      expect(stroke.shape).toBe('ellipse');
      near(stroke.points[0][0], (PREVIEW_WIDTH * ratio) / 2);
      near(stroke.points[0][1], (PREVIEW_HEIGHT * ratio) / 2);
      near(stroke.radii![0], (PREVIEW_WIDTH * ratio) / 2 - margin);
      near(stroke.radii![1], (PREVIEW_HEIGHT * ratio) / 2 - margin);
    });

    it('draws a line corner to corner of the inset box', () => {
      state.figure = 'line';
      state.lineWidth = 2;
      render(<Shape />);

      const stroke = strokeOf();
      const margin = (2.5 + Math.sqrt(2)) * ratio;
      expect(stroke.points).toHaveLength(2);
      near(stroke.points[0][0], margin);
      near(stroke.points[0][1], margin);
      near(stroke.points[1][0], PREVIEW_WIDTH * ratio - margin);
      near(stroke.points[1][1], PREVIEW_HEIGHT * ratio - margin);
    });

    it('keeps the alpha, and scales a dash with the stroke', () => {
      state.alpha = 0.4;
      state.lineDash = [10, 6];
      render(<Shape />);

      const stroke = strokeOf();
      expect(stroke.alpha).toBe(0.4);
      expect(stroke.dash).toHaveLength(2);
      // PEWORK-2039: a dash takes the display ratio with the stroke width, or it is half size at a ratio of 2.
      near(stroke.dash[0], 10 * ratio * fit, 1e-9);
      near(stroke.dash[1], 6 * ratio * fit, 1e-9);
    });
  });
});
