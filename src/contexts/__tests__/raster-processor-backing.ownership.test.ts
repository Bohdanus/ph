import { afterEach, describe, expect, it, vi } from 'vitest';
import { eraser } from '../../tools/eraser.ts';
import { restoreToolRasterBacking } from '../raster-processor-backing.ts';

const { restore, processEraser } = vi.hoisted(() => ({ restore: vi.fn(), processEraser: vi.fn() }));

vi.mock('../../tools/eraser.ts', () => ({ eraser: processEraser }));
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
  const render = (processor = eraser) => {
    const args = [
      { canvas: backing },
      processed,
      { x: 0, y: 0, width: 2, height: 2 },
      undefined,
      { imageProcessor: processor },
      { toolName: 'eraser' },
      { width: 2, height: 2 },
    ] as unknown as Parameters<typeof restoreToolRasterBacking>;
    return restoreToolRasterBacking(...args);
  };
  return { processed, backing, render };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  restore.mockReset();
  processEraser.mockReset();
  TrackedCanvas.instances.length = 0;
});

describe('eraser backing scratch ownership', () => {
  it('retires only the opaque input and distinct built-in coverage after restoration', () => {
    const { processed, backing, render } = setup();
    const coverage = new TrackedCanvas();
    processEraser.mockReturnValue(() => [coverage]);
    restore.mockImplementation((_backing, _processed, _bounds, _patch, actualCoverage) => {
      expect(actualCoverage).toBe(coverage);
      expect(coverage.width).toBe(2);
      return backing;
    });
    expect(render()).toBe(backing);
    const opaque = TrackedCanvas.instances.at(-1)!;
    expect([opaque.width, opaque.height, coverage.width, coverage.height]).toEqual([0, 0, 0, 0]);
    expect([processed.width, processed.height, backing.width, backing.height]).toEqual([2, 2, 2, 2]);
  });

  it('continues independent resets when one fails and preserves the original restoration error', () => {
    const { render } = setup();
    const coverage = new TrackedCanvas();
    processEraser.mockImplementation(({ bitmap }: { bitmap: TrackedCanvas }) => {
      bitmap.failWidthReset = true;
      return () => [coverage];
    });
    const primary = new Error('restore failed');
    restore.mockImplementation(() => {
      throw primary;
    });
    let result: unknown;
    try {
      render();
    } catch (error) {
      result = error;
    }
    const opaque = TrackedCanvas.instances.at(-1)!;
    expect(result).toBe(primary);
    expect([opaque.width, opaque.height, coverage.width, coverage.height]).toEqual([2, 0, 0, 0]);
  });
  it('returns the restored backing when private scratch retirement fails', () => {
    const { backing, render } = setup();
    const coverage = new TrackedCanvas();
    processEraser.mockImplementation(({ bitmap }: { bitmap: TrackedCanvas }) => {
      bitmap.failWidthReset = true;
      return () => [coverage];
    });
    restore.mockReturnValue(backing);
    expect(render()).toBe(backing);
    const opaque = TrackedCanvas.instances.at(-1)!;
    expect([opaque.width, opaque.height, coverage.width, coverage.height]).toEqual([2, 0, 0, 0]);
  });

  it('leaves a coverage surface another processor returns, which it may only be borrowing', () => {
    const { backing, render } = setup();
    const borrowed = new TrackedCanvas();
    restore.mockReturnValue(backing);

    expect(render((() => () => [borrowed]) as unknown as typeof eraser)).toBe(backing);

    const opaque = TrackedCanvas.instances.at(-1)!;
    expect([opaque.width, opaque.height, borrowed.width, borrowed.height]).toEqual([0, 0, 2, 2]);
  });

  it.each(['its processed input', 'the backing'])('leaves a coverage result that is %s', (alias) => {
    const { processed, backing, render } = setup();
    const coverage = alias === 'the backing' ? backing : processed;
    processEraser.mockReturnValue(() => [coverage]);
    restore.mockReturnValue(backing);

    expect(render()).toBe(backing);

    expect([coverage.width, coverage.height]).toEqual([2, 2]);
  });
});
