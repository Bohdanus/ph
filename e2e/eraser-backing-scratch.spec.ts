import { expect, test } from './fixtures/extended-test';

test('eraser backing: the real eraser restores the same pixels and keeps no scratch canvas', async ({ page }) => {
  await page.route('**/eraser-backing-probe', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<html></html>' })
  );
  await page.goto('/eraser-backing-probe');

  const seen = await page.evaluate(async () => {
    const paths = {
      backing: '/src/contexts/raster-backing.ts',
      processor: '/src/contexts/raster-processor-backing.ts',
      registry: '/src/tools/toolProcessors.ts',
    };
    const raster = (await import(paths.backing)) as typeof import('../src/contexts/raster-backing.ts');
    const { restoreToolRasterBacking } = (await import(
      paths.processor
    )) as typeof import('../src/contexts/raster-processor-backing.ts');
    const { findToolProcessor } = (await import(paths.registry)) as typeof import('../src/tools/toolProcessors.ts');
    const eraser = findToolProcessor('eraser')!;
    const args = {
      toolName: 'eraser',
      mode: 'brush',
      lineWidth: 3,
      alpha: 0.6,
      hardness: 50,
      spacing: 25,
      flow: 100,
      color: '#000000',
      points: [
        { x: 1, y: 1 },
        { x: 3, y: 2 },
      ],
    } as never;
    const paint = (width: number, height: number) => {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d')!;
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          ctx.fillStyle = `rgba(${(x * 29) % 256}, ${(y * 31) % 256}, 90, ${0.35 + ((x + y) % 4) * 0.2})`;
          ctx.fillRect(x, y, 1, 1);
        }
      }
      return canvas;
    };
    const bytes = (canvas: OffscreenCanvas, width = canvas.width, height = canvas.height) =>
      canvas.getContext('2d')!.getImageData(0, 0, width, height).data.join(',');

    return [4, 6].map((width) => {
      const size = { width, height: 4 };
      const bounds = { x: 0, y: 0, ...size };
      // A backing twice as dense as the document grid; a wider result than the baseline grows it.
      const capture = () => {
        const logical = new OffscreenCanvas(4, 4);
        logical.getContext('2d')!.drawImage(paint(8, 8), 0, 0, 4, 4);
        return raster.captureRasterBacking(paint(8, 8), logical, { width: 4, height: 4 })!;
      };
      const processed = () => eraser.imageProcessor({ bitmap: paint(width, 4), size })(args)[0] as OffscreenCanvas;

      const opaque = new OffscreenCanvas(width, 4);
      opaque.getContext('2d')!.fillRect(0, 0, width, 4);
      const coverage = eraser.imageProcessor({ bitmap: opaque, size })(args)[0];
      const expected = raster.restoreRasterBacking(capture(), processed(), bounds, undefined, coverage);

      const backing = capture();
      const input = processed();
      const untouched = bytes(backing.canvas);
      const made: OffscreenCanvas[] = [];
      const Native = window.OffscreenCanvas;
      window.OffscreenCanvas = class extends Native {
        constructor(w: number, h: number) {
          super(w, h);
          made.push(this);
        }
      };
      let restored: OffscreenCanvas;
      try {
        restored = restoreToolRasterBacking(backing, input, bounds, undefined, eraser, args, size) as OffscreenCanvas;
      } finally {
        window.OffscreenCanvas = Native;
      }
      return {
        size: [restored.width, restored.height],
        same: bytes(restored) === bytes(expected as OffscreenCanvas),
        // Over the backing's own cells: an expansion keeps them at its origin.
        erased: bytes(restored, 8, 8) !== untouched,
        inputAlive: [input.width, input.height],
        released: made.filter((canvas) => canvas !== restored).map((canvas) => `${canvas.width}x${canvas.height}`),
      };
    });
  });

  expect(seen).toEqual([
    { size: [8, 8], same: true, erased: true, inputAlive: [4, 4], released: ['0x0', '0x0'] },
    { size: [12, 8], same: true, erased: true, inputAlive: [6, 4], released: ['0x0', '0x0'] },
  ]);
});
