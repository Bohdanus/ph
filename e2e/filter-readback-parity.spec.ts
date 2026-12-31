import { expect, test } from './fixtures/extended-test';

/**
 * PEWORK-2058: a sliced filter's result is used only where the bytes it was computed from equal the processor's own whole
 * read. Chrome with the GPU on converts partial alpha differently in a read of a few thousand pixels, so a band left
 * short at the end of the raster was enough to lose the result. The first three sizes leave one row over at the reader's
 * budget; the last is an ordinary 12 MP layer.
 */
test('the banded filter readback gives the whole readback bytes, whatever the last rows come to', async ({ page }) => {
  await page.goto('/');
  await page.waitForLoadState('networkidle');

  const differing = await page.evaluate(async () => {
    const path = '/src/hooks/filter-layer-raster.ts';
    const { readLayerFilterRaster, readLayerFilterRasterInBands } = await import(path);
    const counts: number[] = [];
    for (const [width, height] of [
      [1024, 1025],
      [4000, 787],
      [2048, 513],
      [4000, 3000],
    ] as const) {
      const source = new OffscreenCanvas(width, height);
      const context = source.getContext('2d')!;
      const noise = context.createImageData(width, height);
      let seed = 5;
      for (let i = 0; i < noise.data.length; i++) {
        seed = (seed * 48271) % 2147483647;
        noise.data[i] = seed % 256;
      }
      context.putImageData(noise, 0, 0);
      const bitmap = await createImageBitmap(source);
      const layer = { id: 'parity', bitmap, operations: [], pos: { x: 0, y: 0, width, height } };
      const whole = readLayerFilterRaster(layer).data;
      const banded = (await readLayerFilterRasterInBands(layer, async () => {})).data;
      let count = 0;
      for (let i = 0; i < whole.length; i++) if (whole[i] !== banded[i]) count++;
      counts.push(count);
    }
    return counts;
  });

  expect(differing).toEqual([0, 0, 0, 0]);
});
