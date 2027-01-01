import { afterEach, describe, expect, it, vi } from 'vitest';
import { eraser } from '../../tools/eraser.ts';
import { restoreToolRasterBacking } from '../raster-processor-backing.ts';

const { restore, processEraser, produceCoverage } = vi.hoisted(() => ({
  restore: vi.fn(),
  processEraser: vi.fn(),
  produceCoverage: vi.fn(),
}));

vi.mock('../../tools/eraser.ts', () => ({ eraser: processEraser, produceBuiltinEraserCoverage: produceCoverage }));
vi.mock('../raster-backing.ts', () => ({ restoreRasterBacking: restore }));

class TrackedCanvas {
  static instances: TrackedCanvas[] = [];
  failWidthReset = false;
  private currentWidth = 2;
  height = 2;

  constructor() {
    TrackedCanvas.instances.push(this);
  }

  get width() {
    return this.currentWidth;
  }
  set width(value: number) {
    if (value === 0 && this.failWidthReset) throw new Error('width reset failed');
    this.currentWidth = value;
  }

  getContext() {
    return { fillRect: vi.fn() };
  }
}

function setup() {
  vi.stubGlobal('OffscreenCanvas', TrackedCanvas);
  const processed = new TrackedCanvas();
  const backing = new TrackedCanvas();
  const render = (processor = eraser, toolArgs: Record<string, unknown> = { toolName: 'eraser' }) => {
    const args = [
      { canvas: backing },
      processed,
      { x: 0, y: 0, width: 2, height: 2 },
      undefined,
      { imageProcessor: processor },
      toolArgs,
      { width: 2, height: 2 },
    ] as unknown as Parameters<typeof restoreToolRasterBacking>;
    return restoreToolRasterBacking(...args);
  };
  return { processed, backing, render };
}

/** A processor that is not the built-in Eraser and answers `surface`. */
const other = (surface: unknown, onParams?: (params: { bitmap: TrackedCanvas }) => void) =>
  ((params: { bitmap: TrackedCanvas }) => {
    onParams?.(params);
    return () => [surface];
  }) as unknown as typeof eraser;

const thrownBy = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  restore.mockReset();
  processEraser.mockReset();
  produceCoverage.mockReset();
  TrackedCanvas.instances.length = 0;
});

describe('eraser backing scratch ownership of the built-in Eraser', () => {
  it('asks for one coverage without an opaque input or a processor call, and retires it after restoration', () => {
    const { processed, backing, render } = setup();
    const coverage = new TrackedCanvas();
    produceCoverage.mockReturnValue(coverage);
    restore.mockImplementation((_backing, _processed, _bounds, _patch, actualCoverage, paint) => {
      expect(actualCoverage).toBe(coverage);
      expect(coverage.width).toBe(2);
      expect(paint).toEqual([255, 0, 16]);
      return backing;
    });
    const made = TrackedCanvas.instances.length;
    expect(render(eraser, { toolName: 'eraser', mode: 'brush', backgroundPaint: '#ff0010' })).toBe(backing);
    expect(produceCoverage.mock.calls).toEqual([
      [
        { width: 2, height: 2 },
        { toolName: 'eraser', mode: 'brush' },
      ],
    ]);
    expect(processEraser).not.toHaveBeenCalled();
    expect(TrackedCanvas.instances).toHaveLength(made);
    expect([coverage.width, coverage.height]).toEqual([0, 0]);
    expect([processed.width, processed.height, backing.width, backing.height]).toEqual([2, 2, 2, 2]);
  });

  it('preserves the restoration error when the coverage refuses a reset, and tries the other side', () => {
    const { render } = setup();
    const coverage = new TrackedCanvas();
    coverage.failWidthReset = true;
    produceCoverage.mockReturnValue(coverage);
    const primary = new Error('restore failed');
    restore.mockImplementation(() => {
      throw primary;
    });
    expect(thrownBy(render)).toBe(primary);
    expect([coverage.width, coverage.height]).toEqual([2, 0]);
  });

  it('returns the restored backing when private scratch retirement fails', () => {
    const { backing, render } = setup();
    const coverage = new TrackedCanvas();
    coverage.failWidthReset = true;
    produceCoverage.mockReturnValue(coverage);
    restore.mockReturnValue(backing);
    expect(render()).toBe(backing);
    expect([coverage.width, coverage.height]).toEqual([2, 0]);
  });

  it('reports a failure to make the coverage as itself and restores nothing', () => {
    const { processed, backing, render } = setup();
    const primary = new Error('coverage failed');
    produceCoverage.mockImplementation(() => {
      throw primary;
    });
    expect(thrownBy(render)).toBe(primary);
    expect(restore).not.toHaveBeenCalled();
    expect([processed.width, processed.height, backing.width, backing.height]).toEqual([2, 2, 2, 2]);
  });
});

describe('eraser backing scratch ownership of another processor', () => {
  it('retires only the opaque input and leaves the coverage, which it may only be borrowing', () => {
    const { backing, render } = setup();
    const borrowed = new TrackedCanvas();
    restore.mockReturnValue(backing);

    expect(render(other(borrowed))).toBe(backing);

    const opaque = TrackedCanvas.instances.at(-1)!;
    expect([opaque.width, opaque.height, borrowed.width, borrowed.height]).toEqual([0, 0, 2, 2]);
    expect(produceCoverage).not.toHaveBeenCalled();
  });

  it('preserves the restoration error when the opaque input refuses a reset', () => {
    const { render } = setup();
    const coverage = new TrackedCanvas();
    const primary = new Error('restore failed');
    restore.mockImplementation(() => {
      throw primary;
    });
    const processor = other(coverage, ({ bitmap }) => {
      bitmap.failWidthReset = true;
    });
    expect(thrownBy(() => render(processor))).toBe(primary);
    const opaque = TrackedCanvas.instances.at(-1)!;
    expect([opaque.width, opaque.height, coverage.width, coverage.height]).toEqual([2, 0, 2, 2]);
  });

  it.each(['its processed input', 'the backing'])('leaves a coverage result that is %s', (alias) => {
    const { processed, backing, render } = setup();
    const coverage = alias === 'the backing' ? backing : processed;
    restore.mockReturnValue(backing);

    expect(render(other(coverage))).toBe(backing);

    expect([coverage.width, coverage.height]).toEqual([2, 2]);
  });
});
