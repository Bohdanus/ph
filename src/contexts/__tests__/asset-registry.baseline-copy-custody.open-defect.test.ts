import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PixelOffscreenCanvas, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { AssetRegistry } from '../asset-registry.ts';

/**
 * PEWORK-1787. `registerBaseline` snapshots a mutable raster through a canvas of its own. That canvas is never resized
 * to nothing, whether the snapshot succeeds or fails, so its backing waits for garbage collection. The `it.fails` cases
 * pin that; drop `.fails` once the registry retires it. The ordinary cases are what such a fix has to keep.
 */
const documentId = 'baseline-copy-custody';
const failure = new Error('the browser refused');

let allocated: Scratch[] = [];
let arrange: (canvas: Scratch) => void = () => {};

class Scratch extends PixelOffscreenCanvas {
  constructor(width: number, height: number) {
    super(width, height);
    allocated.push(this);
    arrange(this);
  }
}

const refuseResize = (canvas: Scratch) => {
  for (const [side, value] of [
    ['width', canvas.width],
    ['height', canvas.height],
  ] as const) {
    Object.defineProperty(canvas, side, {
      get: () => value,
      set: () => {
        throw new Error('resize refused');
      },
    });
  }
};

const sides = () => allocated.map(({ width, height }) => [width, height]);
const pixels = (source: unknown) => Array.from(readPixelSource(source)?.data ?? []);
const published = () => registry.censusHoldings().assets;

function expectSourceUntouched() {
  expect([source.width, source.height]).toEqual([4, 3]);
  expect(pixels(source)).toEqual(original);
}

let registry: AssetRegistry;
let source: OffscreenCanvas;
let original: number[];

beforeEach(() => {
  arrange = () => {};
  vi.stubGlobal('OffscreenCanvas', Scratch as unknown as typeof OffscreenCanvas);
  const drawn = new Scratch(4, 3);
  drawn.ctx.fillStyle = '#123456';
  drawn.ctx.fillRect(0, 0, 4, 3);
  source = drawn as unknown as OffscreenCanvas;
  original = pixels(source);
  expect(original.slice(0, 4)).toEqual([18, 52, 86, 255]);
  allocated = [];
  registry = new AssetRegistry();
});

afterEach(() => {
  registry.shutdown();
  vi.unstubAllGlobals();
});

const register = () => registry.registerBaseline(documentId, source);

function refusal(): unknown {
  try {
    register();
  } catch (error) {
    return error;
  }
  throw new Error('Expected the registration to be refused');
}

const failures: ReadonlyArray<Readonly<{ name: string; fault: (canvas: Scratch) => void; message: string }>> = [
  {
    name: 'there is no 2D context',
    fault: (canvas) => Object.assign(canvas, { getContext: () => null }),
    message: 'A 2D canvas context is required to register a mutable raster source',
  },
  {
    name: 'asking for the context throws',
    fault: (canvas) =>
      Object.assign(canvas, {
        getContext: () => {
          throw failure;
        },
      }),
    message: failure.message,
  },
  {
    name: 'drawing throws',
    fault: (canvas) =>
      Object.assign(canvas.ctx, {
        drawImage: () => {
          throw failure;
        },
      }),
    message: failure.message,
  },
  {
    name: 'there is no transferToImageBitmap',
    fault: (canvas) => Object.assign(canvas, { transferToImageBitmap: undefined }),
    message: 'transferToImageBitmap is required to synchronously register a mutable raster source',
  },
  {
    name: 'the transfer throws',
    fault: (canvas) =>
      Object.assign(canvas, {
        transferToImageBitmap: () => {
          throw failure;
        },
      }),
    message: failure.message,
  },
];

describe.each(failures)('registerBaseline of a mutable canvas when $name', ({ fault, message }) => {
  // A hook that throws also satisfies `it.fails`; the ordinary cases below share this one, so a broken setup still turns
  // the run red.
  beforeEach(() => {
    arrange = fault;
    expect(refusal()).toStrictEqual(new Error(message));
    expect(allocated).toHaveLength(1);
  });

  it('publishes nothing, leaves the source alone, and accepts the same canvas afterwards', () => {
    expect(published()).toEqual([]);
    expectSourceUntouched();
    arrange = () => {};
    const id = register();
    expect(published()).toHaveLength(1);
    expect(pixels(published()[0].bitmap)).toEqual(original);
    expect(register()).toBe(id);
  });

  it.fails('retires the canvas it allocated', () => {
    expect(sides()).toEqual([[0, 0]]);
  });

  it('keeps reporting that error when the canvas also refuses to be resized', () => {
    arrange = (canvas) => {
      refuseResize(canvas);
      fault(canvas);
    };
    expect(refusal()).toStrictEqual(new Error(message));
    expect(published()).toEqual([]);
    expectSourceUntouched();
  });
});

describe('registerBaseline of a mutable canvas when the copy succeeds', () => {
  let id: ReturnType<typeof register>;
  beforeEach(() => {
    id = register();
    expect(allocated).toHaveLength(1);
  });

  it('publishes a separate copy with the same pixels and keeps that id for the same canvas', () => {
    const [asset] = published();
    expect(asset.bitmap).not.toBe(source);
    expect(asset.bitmap).not.toBe(allocated[0]);
    expect(pixels(asset.bitmap)).toEqual(original);
    expectSourceUntouched();
    expect(register()).toBe(id);
    expect(allocated).toHaveLength(1);
    // Drawing on the source afterwards must not reach the published copy.
    (source as unknown as Scratch).ctx.fillStyle = '#ff0000';
    (source as unknown as Scratch).ctx.fillRect(0, 0, 4, 3);
    expect(pixels(source)).not.toEqual(original);
    expect(pixels(published()[0].bitmap)).toEqual(original);
  });

  it.fails('retires the canvas it allocated', () => {
    expect(sides()).toEqual([[0, 0]]);
  });

  it('still returns the copy when the canvas refuses to be resized', () => {
    registry.shutdown();
    registry = new AssetRegistry();
    arrange = refuseResize;
    register();
    expect(pixels(published()[0].bitmap)).toEqual(original);
    expectSourceUntouched();
  });
});
