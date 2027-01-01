import { expect, test } from './fixtures/extended-test';
import { ERASER_BOUNDED_READ_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * PEWORK-2065: a Flow stroke reads and writes only a rectangle around itself. Strokes are part of accepted History, so the
 * pixels must be the ones a whole-raster read and write gave. The oracle is the same stroke under a selection of the
 * entire raster, which takes the processor's whole-raster path and keeps every erased pixel.
 *
 * Chrome with the GPU on converts partial alpha differently in a read of a few thousand pixels. On a canvas that does not
 * (a software raster, as on CI) this still checks that the rectangle covers the stroke; the annotation says which ran.
 */
test('a Flow stroke reading a rectangle gives the bytes a whole read and write give', async ({ page }) => {
  test.setTimeout(ERASER_BOUNDED_READ_TEST_TIMEOUT_MS);
  await page.goto('/');
  await page.waitForLoadState('networkidle');

  const result = await page.evaluate(async () => {
    const paths = ['/src/tools/eraser.ts', '/src/tools/settings.ts'];
    const [{ eraser }, { defaultSettings }] = await Promise.all(paths.map((path) => import(path)));
    const size = { width: 2000, height: 1500 };
    let seed = 7;
    const random = (limit: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % limit;
    };
    const source = new OffscreenCanvas(size.width, size.height);
    const noise = source.getContext('2d')!.createImageData(size.width, size.height);
    for (let i = 0; i < noise.data.length; i++) noise.data[i] = random(256);
    source.getContext('2d')!.putImageData(noise, 0, 0);
    const start = await createImageBitmap(source);

    const drawn = () => {
      const context = new OffscreenCanvas(size.width, size.height).getContext('2d')!;
      context.drawImage(start, 0, 0);
      return context;
    };
    const all = drawn().getImageData(0, 0, size.width, size.height).data;
    const small = drawn().getImageData(1000, 700, 45, 45).data;
    let smallReadDiffers = false;
    for (let i = 0; i < small.length; i++) {
      const x = 1000 + ((i >> 2) % 45);
      const y = 700 + Math.floor((i >> 2) / 45);
      if (small[i] !== all[(y * size.width + x) * 4 + (i % 4)]) smallReadDiffers = true;
    }

    // Both far corners, a fraction, a stroke that starts off the raster and two much longer than the square; then random.
    const fixed = [
      [
        { x: 100, y: 300 },
        { x: 900, y: 420 },
      ],
      [
        { x: 1500, y: 100 },
        { x: 1620, y: 900 },
      ],
      [{ x: 0, y: 0 }],
      [{ x: size.width - 1, y: size.height - 1 }],
      [{ x: 640.5, y: 480.25 }],
      [
        { x: -30, y: 700 },
        { x: 90, y: 760 },
      ],
    ];
    const strokes = Array.from({ length: 30 }, (_, index) => {
      const x = random(size.width);
      const y = random(size.height);
      const points =
        fixed[index] ??
        (index % 3
          ? [{ x, y }]
          : [
              { x, y },
              { x: x + random(120) - 60, y: y + random(120) - 60 },
            ]);
      return {
        ...defaultSettings.eraser,
        toolName: 'eraser',
        mode: index % 4 < 2 ? 'brush' : 'pencil',
        lineWidth: 4 + random(60),
        hardness: random(101),
        flow: 1 + random(100),
        points,
      };
    });
    const everything = {
      points: [
        { x: 0, y: 0 },
        { x: size.width, y: 0 },
        { x: size.width, y: size.height },
        { x: 0, y: size.height },
      ],
      featherRadius: 0,
      antiAlias: false,
    };

    const context = OffscreenCanvasRenderingContext2D.prototype;
    const read = context.getImageData;
    const reads: number[] = [];
    const run = async (selection?: typeof everything) => {
      let bitmap = start;
      let canvas!: OffscreenCanvas;
      for (const stroke of strokes) {
        [canvas] = eraser({ size, bitmap })({ ...stroke, selection });
        bitmap = await createImageBitmap(canvas);
      }
      return canvas.getContext('2d')!;
    };

    const whole = (await run(everything)).getImageData(0, 0, size.width, size.height).data;
    let boundedContext: OffscreenCanvasRenderingContext2D;
    context.getImageData = function (this: OffscreenCanvasRenderingContext2D, x, y, width, height) {
      reads.push(width * height);
      return read.call(this, x, y, width, height);
    };
    try {
      boundedContext = await run();
    } finally {
      context.getImageData = read;
    }
    const bounded = boundedContext.getImageData(0, 0, size.width, size.height).data;

    let differing = 0;
    let erased = 0;
    for (let i = 0; i < whole.length; i++) {
      if (whole[i] !== bounded[i]) differing++;
      if (i % 4 === 3 && bounded[i] < all[i]) erased++;
    }
    return {
      differing,
      erased,
      smallReadDiffers,
      reads: reads.length,
      largestRead: Math.max(...reads),
      smallestRead: Math.min(...reads),
      raster: size.width * size.height,
    };
  });

  test.info().annotations.push({
    type: 'canvas',
    description: result.smallReadDiffers ? 'small reads differ here' : 'small reads match here (software raster)',
  });
  console.log(`eraser parity: ${JSON.stringify(result)}`);
  expect(result.differing).toBe(0);
  expect(result.erased).toBeGreaterThan(10_000);
  expect(result.reads).toBe(30);
  expect(result.smallestRead).toBeGreaterThanOrEqual(256 * 256);
  expect(result.largestRead).toBeGreaterThan(256 * 256);
  expect(result.largestRead).toBeLessThan(result.raster / 2);
});
