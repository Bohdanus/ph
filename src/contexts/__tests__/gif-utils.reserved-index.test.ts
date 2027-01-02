import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeGif } from '../gif-utils.ts';

// The real quantiser keeps a near-black opaque entry whenever soft black pixels exist, so the
// failing arrangement is built at the codec seam instead: `quantize` is replaced by a palette that
// has no dark opaque colour, while `applyPalette` and the encoder stay real.
const { quantizeStub, writeFrame } = vi.hoisted(() => ({
  quantizeStub: vi.fn<(data: Uint8ClampedArray, max: number, options: unknown) => number[][]>(),
  writeFrame: vi.fn(),
}));
vi.mock('gifenc', async () => {
  const actual = await vi.importActual<typeof import('gifenc')>('gifenc');
  return {
    ...actual,
    quantize: quantizeStub,
    GIFEncoder: () => {
      const real = actual.GIFEncoder();
      return {
        writeFrame: (...args: Parameters<typeof real.writeFrame>) => {
          writeFrame(...args);
          real.writeFrame(...args);
        },
        finish: () => real.finish(),
        bytes: () => real.bytes(),
        bytesView: () => real.bytesView(),
      };
    },
  };
});

afterEach(() => {
  quantizeStub.mockReset();
  writeFrame.mockReset();
  vi.restoreAllMocks();
});

function canvasOf(pixels: number[][]) {
  const data = new Uint8ClampedArray(pixels.flat());
  const canvas = document.createElement('canvas');
  canvas.width = pixels.length;
  canvas.height = 1;
  vi.spyOn(canvas, 'getContext').mockReturnValue({
    getImageData: vi.fn(() => ({ data, width: pixels.length, height: 1 })),
  } as unknown as CanvasRenderingContext2D);
  return canvas;
}

function indexHandedToEncoder(): Uint8Array {
  expect(writeFrame).toHaveBeenCalledTimes(1);
  return writeFrame.mock.calls[0][0] as Uint8Array;
}

describe('GIF reserved transparent index', () => {
  it('never hands the transparent slot to a pixel above the cutoff, even when the slot is its nearest colour', async () => {
    // Opaque palette: white only. Black at alpha 128 is 128 away from transparent black and about 440
    // away from white, so the nearest-colour matcher picks the reserved slot unless it is corrected.
    quantizeStub.mockReturnValue([[255, 255, 255, 255]]);
    await encodeGif(
      canvasOf([
        [0, 0, 0, 0],
        [0, 0, 0, 127],
        [0, 0, 0, 128],
        [0, 0, 0, 200],
        [255, 255, 255, 255],
      ])
    );

    const index = indexHandedToEncoder();
    expect(index[0]).toBe(0);
    expect(index[1]).toBe(0);
    expect(index[2]).toBe(1);
    expect(index[3]).toBe(1);
    expect(index[4]).toBe(1);
    const options = writeFrame.mock.calls[0][3] as {
      palette: number[][];
      transparent: boolean;
      transparentIndex: number;
    };
    expect(options.transparent).toBe(true);
    expect(options.transparentIndex).toBe(0);
    expect(options.palette).toHaveLength(2);
  });

  it('keeps the nearest opaque colour for a pixel above the cutoff when several exist', async () => {
    quantizeStub.mockReturnValue([
      [255, 255, 255, 255],
      [90, 90, 90, 255],
      [250, 0, 0, 255],
    ]);
    await encodeGif(
      canvasOf([
        [0, 0, 0, 0],
        [10, 10, 10, 128],
        [240, 10, 10, 129],
        [250, 250, 250, 140],
      ])
    );

    const index = indexHandedToEncoder();
    expect([...index]).toEqual([0, 2, 3, 1]);
  });

  it('leaves a fully opaque frame untouched and unflagged', async () => {
    quantizeStub.mockReturnValue([
      [0, 0, 0, 255],
      [255, 255, 255, 255],
    ]);
    await encodeGif(
      canvasOf([
        [0, 0, 0, 255],
        [255, 255, 255, 255],
      ])
    );
    const options = writeFrame.mock.calls[0][3] as { transparent: boolean };
    expect(options.transparent).toBe(false);
    expect([...indexHandedToEncoder()]).toEqual([0, 1]);
  });

  it('bounds opaque palette training but assigns indices for the complete periodic frame', async () => {
    const pixels = Array.from({ length: 16 }, (_, index) => (index % 2 === 0 ? [255, 0, 0, 255] : [0, 0, 255, 255]));
    quantizeStub.mockReturnValue([
      [255, 0, 0, 255],
      [0, 0, 255, 255],
    ]);

    await encodeGif(canvasOf(pixels), 8);

    expect(quantizeStub).toHaveBeenCalledOnce();
    const trainingPixels = quantizeStub.mock.calls[0][0];
    expect(trainingPixels).toHaveLength(8 * 4);
    expect(
      new Set(
        Array.from({ length: trainingPixels.length / 4 }, (_, index) =>
          trainingPixels.slice(index * 4, index * 4 + 3).join(',')
        )
      )
    ).toEqual(new Set(['255,0,0', '0,0,255']));
    expect([...indexHandedToEncoder()]).toEqual(pixels.map((pixel) => (pixel[0] === 255 ? 0 : 1)));
  });

  it('keeps partial-alpha frames on full-raster palette training', async () => {
    quantizeStub.mockReturnValue([[128, 128, 128, 255]]);
    const pixels = [
      [16, 16, 16, 128],
      [48, 48, 48, 192],
      [96, 96, 96, 254],
    ];

    await encodeGif(canvasOf(pixels), 1);

    expect(quantizeStub).toHaveBeenCalledOnce();
    expect(quantizeStub.mock.calls[0][0]).toHaveLength(pixels.length * 4);
    expect(quantizeStub.mock.calls[0][2]).toMatchObject({ format: 'rgba4444', oneBitAlpha: true });
  });
});
