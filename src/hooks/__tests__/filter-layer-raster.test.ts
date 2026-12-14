import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Layer } from '../../contexts/layer-types.ts';
import { READ_BAND_PIXELS, readLayerFilterRaster, readLayerFilterRasterInBands } from '../filter-layer-raster.ts';

const WIDTH = 7;
const HEIGHT = 11;
const SOURCE = Uint8ClampedArray.from({ length: WIDTH * HEIGHT * 4 }, (_, i) => (i * 37 + 11) % 256);

const reads: { y: number; height: number }[] = [];

vi.mock('../../tools/toolProcessors.ts', () => ({ findToolProcessor: () => ({}) }));
vi.mock('../../contexts/presentation-evaluator.ts', () => ({
  stageProcessorInputForTool: () => ({ bitmap: {}, rasterSize: { width: 7, height: 11 } }),
}));

class FakeContext {
  drawImage() {}
  getImageData(_x: number, y: number, width: number, height: number) {
    reads.push({ y, height });
    return { data: SOURCE.slice(y * width * 4, (y + height) * width * 4) };
  }
}
class FakeOffscreenCanvas {
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
  getContext() {
    return new FakeContext();
  }
}

const layer = { id: 'a', bitmap: {} } as unknown as Layer;

beforeEach(() => {
  reads.length = 0;
  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
});
afterEach(() => vi.unstubAllGlobals());

/**
 * `readLayerFilterRasterInBands` (PEWORK-248 follow-up): the 12 MP readback was one 48 MB `getImageData` inside the
 * submit task (CI run 49239384203, 222 ms on a shared macOS runner), so it is read in bands of whole rows with a yield
 * between them. The bytes must be the ones the whole read gives, or the precomputed result would not match the
 * processor's own raster.
 */
describe('readLayerFilterRasterInBands', () => {
  it('returns exactly the bytes the whole read returns, for every band height', async () => {
    const whole = readLayerFilterRaster(layer);
    expect(whole.data).toEqual(SOURCE);
    for (const bandPixels of [1, WIDTH, WIDTH + 1, WIDTH * 3, WIDTH * 4 + 2, WIDTH * HEIGHT, WIDTH * HEIGHT * 5]) {
      reads.length = 0;
      const banded = await readLayerFilterRasterInBands(layer, () => Promise.resolve(), bandPixels);
      expect(banded.width, `${bandPixels}`).toBe(WIDTH);
      expect(banded.height).toBe(HEIGHT);
      expect(banded.data, `${bandPixels} pixels per band`).toEqual(SOURCE);
    }
  });

  it('reads whole-row bands that tile the raster once, and yields between them but not after the last', async () => {
    let yields = 0;
    await readLayerFilterRasterInBands(
      layer,
      () => {
        yields += 1;
        return Promise.resolve();
      },
      WIDTH * 4
    );
    expect(reads).toEqual([
      { y: 0, height: 4 },
      { y: 4, height: 4 },
      { y: 8, height: 3 },
    ]);
    expect(yields).toBe(2);
  });

  it('reads at least one row per band however small the budget is', async () => {
    await readLayerFilterRasterInBands(layer, () => Promise.resolve(), 0);
    expect(reads).toHaveLength(HEIGHT);
    expect(reads.every((band) => band.height === 1)).toBe(true);
  });

  it('keeps each band near the pixel budget: a 4000 x 3000 raster is read in 12 bands, not one', () => {
    const rows = Math.max(1, Math.floor(READ_BAND_PIXELS / 4000));
    expect(rows).toBe(262);
    expect(Math.ceil(3000 / rows)).toBe(12);
  });

  it('a read that throws stops the run without a second yield', async () => {
    const yieldBetween = vi.fn(() => Promise.resolve());
    const empty = { id: 'b' } as unknown as Layer;
    await expect(readLayerFilterRasterInBands(empty, yieldBetween)).rejects.toThrow(/no pixels to filter/);
    expect(yieldBetween).not.toHaveBeenCalled();
  });
});
