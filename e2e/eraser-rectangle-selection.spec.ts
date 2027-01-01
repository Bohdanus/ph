import { expect, test } from './fixtures/extended-test';
import { documentToCanvasOffset, getWorkspaceCanvas, readWorkspaceDocumentSize } from './helpers/canvas-helpers';
import { waitForCommittedAnts } from './helpers/selection-ants';
import { DEFAULT_TEST_TIMEOUT_MS, ERASER_RECTANGLE_REGION_PARITY_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton, expectToolSelected } from './helpers/toolbar-helpers';

/**
 * PEWORK-2118: the Eraser covers a rectangle on whole pixels over its own reach. The old code is the whole-raster mask,
 * which the same rectangle with a fifth vertex on one edge still takes, and only a real canvas shows whether the two
 * erase the same bytes.
 */
test('a rectangle selection erases the bytes the whole-raster mask erased, in every mode', async ({ page }) => {
  test.setTimeout(ERASER_RECTANGLE_REGION_PARITY_TEST_TIMEOUT_MS);
  await page.goto('/');
  await page.waitForLoadState('networkidle');

  const result = await page.evaluate(async () => {
    const paths = [
      '/src/tools/eraser.ts',
      '/src/tools/toolProcessors.ts',
      '/src/contexts/raster-backing.ts',
      '/src/contexts/raster-processor-backing.ts',
    ];
    const [eraserTool, registry, backing, processorBacking] = (await Promise.all(
      paths.map((path) => import(/* @vite-ignore */ path))
    )) as [
      typeof import('../src/tools/eraser.ts'),
      typeof import('../src/tools/toolProcessors.ts'),
      typeof import('../src/contexts/raster-backing.ts'),
      typeof import('../src/contexts/raster-processor-backing.ts'),
    ];
    const definition = registry.findToolProcessor('eraser')!;

    let seed = 2118;
    const random = (limit: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % limit;
    };
    /** Opaque, fully transparent and partly transparent pixels, colour under the transparent ones included. */
    const noise = (width: number, height: number) => {
      const canvas = new OffscreenCanvas(width, height);
      const image = canvas.getContext('2d')!.createImageData(width, height);
      for (let i = 0; i < image.data.length; i++) {
        image.data[i] = i % 4 === 3 && random(2) ? 255 : random(256);
        if (i % 4 === 3 && random(8) === 0) image.data[i] = 0;
      }
      canvas.getContext('2d')!.putImageData(image, 0, 0);
      return canvas;
    };
    const read = (canvas: OffscreenCanvas) =>
      canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    const differences = (a: Uint8ClampedArray, b: Uint8ClampedArray) => {
      let count = a.length === b.length ? 0 : 1;
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) count++;
      return count;
    };

    type Rect = readonly [number, number, number, number];
    const corners = ([x, y, width, height]: Rect, reversed = false, start = 0) => {
      const around = [
        { x, y },
        { x: x + width, y },
        { x: x + width, y: y + height },
        { x, y: y + height },
      ];
      if (reversed) around.reverse();
      return around.map((_, index) => around[(index + start) % 4]!);
    };
    /** The same outline with a fifth vertex on its first edge: not a rectangle to the processor, the same pixels. */
    const oldOutline = (points: { x: number; y: number }[]) => [
      points[0]!,
      { x: (points[0]!.x + points[1]!.x) / 2, y: (points[0]!.y + points[1]!.y) / 2 },
      ...points.slice(1),
    ];

    /** Runs `run` and answers its result with the longest byte array constructed while it ran. */
    const measured = <T>(run: () => T) => {
      const Native = Uint8Array;
      let longest = 0;
      globalThis.Uint8Array = new Proxy(Native, {
        construct(target, args, newTarget) {
          const array = Reflect.construct(target, args, newTarget) as Uint8Array;
          longest = Math.max(longest, array.length);
          return array;
        },
      });
      try {
        return { value: run(), longest };
      } finally {
        globalThis.Uint8Array = Native;
      }
    };

    const size = { width: 317, height: 231 };
    const source = await createImageBitmap(noise(size.width, size.height));
    const drawnSource = (bitmap: ImageBitmap) => {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
      return read(canvas);
    };
    /**
     * Chrome can change canvas backends partway through a long run, and partial alpha then converts differently. A
     * comparison that straddles that change compares two backends, so it is made again: `run` is given the source as the
     * backend reads it, and is kept only if the backend still reads it the same afterwards.
     */
    const onOneBackend = <T>(run: (untouched: Uint8ClampedArray) => T): T => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const untouched = drawnSource(source);
        const value = run(untouched);
        if (!differences(untouched, drawnSource(source))) return value;
      }
      throw new Error('The canvas backend did not settle');
    };
    // A zigzag wider than the gaps between its legs, so that it crosses every rectangle below.
    const points = [
      { x: -10, y: 20 },
      { x: 330, y: 50 },
      { x: -10, y: 110 },
      { x: 330, y: 160 },
      { x: -10, y: 225 },
      { x: 330, y: 240 },
    ];
    const base = { toolName: 'eraser', lineWidth: 90.5, alpha: 0.7, hardness: 45, spacing: 25, color: '#123456' };
    const modes: [string, Record<string, unknown>][] = [
      ['brush flow', { mode: 'brush', flow: 35 }],
      ['brush', { mode: 'brush' }],
      ['pencil flow', { mode: 'pencil', flow: 100 }],
      ['pencil legacy', { mode: 'pencil' }],
      ['block', { mode: 'block' }],
    ];
    const rectangles: Rect[] = [
      [41, 33, 150, 90],
      [150, 100, 12, 9],
      [-17, -9, 60, 44],
      [290, 210, 60, 60],
      [159, 10, 1, 200],
      [10, 115, 290, 1],
      // The last two reach no pixel: one far away, one whose halo alone would be over the raster.
      [400, 400, 20, 20],
      [317, 20, 30, 30],
    ];
    const missing = 2;

    const problems: string[] = [];
    let compared = 0;
    let erasing = 0;
    let bounded = 0;
    let coverageCompared = 0;
    for (const [modeName, mode] of modes) {
      for (const backgroundPaint of [undefined, '#c04010']) {
        for (const [index, rect] of rectangles.entries()) {
          for (const featherRadius of [0, 3.8, 40, 250]) {
            for (const antiAlias of [true, false]) {
              const outcome = onOneBackend((untouched) => {
                const found: string[] = [];
                let covered = false;
                const outline = corners(rect, !antiAlias, index % 4);
                const args = (selected: unknown) =>
                  ({
                    ...base,
                    ...mode,
                    points,
                    ...(backgroundPaint ? { backgroundPaint } : {}),
                    selection: { points: [selected], featherRadius, antiAlias },
                  }) as never;
                const erase = (selected: unknown) =>
                  measured(
                    () => definition.imageProcessor({ bitmap: source, size })(args(selected))[0] as OffscreenCanvas
                  );
                const now = erase(outline);
                const before = erase(oldOutline(outline));
                const name = `${modeName} ${backgroundPaint ?? 'transparent'} ${rect.join()} ${featherRadius} ${antiAlias}`;
                const bytes = read(now.value);
                const wrong = differences(bytes, read(before.value));
                if (wrong) found.push(`${name}: ${wrong} bytes differ`);

                // Outside the reach every byte is the source's; a rectangle reaching nothing erases nothing.
                const halo = Math.ceil(featherRadius);
                const outside = index >= rectangles.length - missing;
                let leaked = 0;
                let changed = 0;
                for (let at = 0; at < bytes.length; at++) {
                  if (bytes[at] === untouched[at]) continue;
                  changed++;
                  const x = (at >> 2) % size.width;
                  const y = Math.floor((at >> 2) / size.width);
                  if (x < rect[0] - halo || y < rect[1] - halo) leaked++;
                  else if (x >= rect[0] + rect[2] + halo || y >= rect[1] + rect[3] + halo) leaked++;
                }
                if (outside ? changed : leaked)
                  found.push(`${name}: ${outside ? changed : leaked} bytes changed outside`);

                // The oracle allocates alpha for the raster; the rectangle only where it reaches.
                if (before.longest < size.width * size.height) found.push(`${name}: the oracle is bounded`);
                if (outside && now.longest > 64 * 64)
                  found.push(`${name}: a missed rectangle allocated ${now.longest}`);

                // The high-resolution path: the built-in coverage canvas, and the backing restored from it.
                if (!backgroundPaint && featherRadius !== 250 && antiAlias) {
                  const coverage = (selected: unknown) =>
                    read(eraserTool.produceBuiltinEraserCoverage(size, args(selected)));
                  if (differences(coverage(outline), coverage(oldOutline(outline))))
                    found.push(`${name}: coverage differs`);
                  const restore = (selected: unknown) => {
                    const original = new OffscreenCanvas(size.width * 2, size.height * 2);
                    original.getContext('2d')!.drawImage(source, 0, 0, original.width, original.height);
                    const logical = new OffscreenCanvas(size.width, size.height);
                    logical.getContext('2d')!.drawImage(source, 0, 0);
                    const dense = backing.captureRasterBacking(original, logical, size)!;
                    const processed = definition.imageProcessor({ bitmap: logical, size })(args(selected))[0];
                    return read(
                      processorBacking.restoreToolRasterBacking(
                        dense,
                        processed as OffscreenCanvas,
                        { x: 0, y: 0, ...size },
                        undefined,
                        definition,
                        args(selected),
                        size
                      ) as OffscreenCanvas
                    );
                  };
                  if (differences(restore(outline), restore(oldOutline(outline))))
                    found.push(`${name}: restored high-resolution bytes differ`);
                  covered = true;
                }
                return { found, covered, changed, reached: now.longest };
              });
              problems.push(...outcome.found);
              if (outcome.changed) erasing++;
              if (outcome.reached < size.width * size.height) bounded++;
              if (outcome.covered) coverageCompared++;
              compared++;
            }
          }
        }
      }
    }

    // A 128px marquee with a 250px feather on 12 and 25 megapixels: what is allocated, read and drawn.
    const large = [];
    for (const raster of [
      { width: 4000, height: 3000 },
      { width: 5000, height: 5000 },
    ]) {
      const bitmap = await createImageBitmap(noise(raster.width, raster.height));
      const outline = corners([2400, 1400, 128, 128]);
      const stroke = [
        { x: 2000, y: 1464 },
        { x: 2900, y: 1464 },
      ];
      const run = (selected: unknown) => {
        const canvases: string[] = [];
        const reads: string[] = [];
        let floats = 0;
        const Native = window.OffscreenCanvas;
        const Floats = Float32Array;
        const context = OffscreenCanvasRenderingContext2D.prototype;
        const { getImageData } = context;
        window.OffscreenCanvas = class extends Native {
          constructor(width: number, height: number) {
            super(width, height);
            canvases.push(`${width}x${height}`);
          }
        };
        globalThis.Float32Array = new Proxy(Floats, {
          construct(target, args, newTarget) {
            const array = Reflect.construct(target, args, newTarget) as Float32Array;
            floats = Math.max(floats, array.length);
            return array;
          },
        });
        context.getImageData = function (this: OffscreenCanvasRenderingContext2D, ...args) {
          reads.push(`${args[2]}x${args[3]}`);
          return getImageData.apply(this, args);
        };
        try {
          const started = performance.now();
          const { value, longest } = measured(
            () =>
              definition.imageProcessor({ bitmap, size: raster })({
                ...base,
                mode: 'brush',
                flow: 80,
                points: stroke,
                selection: { points: [selected], featherRadius: 250, antiAlias: true },
              } as never)[0] as OffscreenCanvas
          );
          const milliseconds = Math.round(performance.now() - started);
          return { value, longest, floats, canvases, reads, milliseconds };
        } finally {
          window.OffscreenCanvas = Native;
          globalThis.Float32Array = Floats;
          context.getImageData = getImageData;
        }
      };
      large.push(
        onOneBackend(() => {
          const { value: now, ...after } = run(outline);
          const { value: old, ...before } = run(oldOutline(outline));
          const untouched = drawnSource(bitmap);
          const bytes = read(now);
          let inside = 0;
          for (let at = 0; at < bytes.length; at++) if (bytes[at] !== untouched[at]) inside++;
          return {
            raster: `${raster.width}x${raster.height}`,
            differing: differences(bytes, read(old)),
            inside,
            after,
            before,
          };
        })
      );
    }

    return { problems: problems.slice(0, 20), compared, erasing, bounded, coverageCompared, large };
  });

  console.log(`eraser rectangle parity: ${JSON.stringify(result)}`);
  expect(result.problems).toEqual([]);
  expect(result.compared).toBe(640);
  // Every rectangle that reaches the raster is erased in; the two that do not are never.
  expect(result.erasing).toBe(480);
  expect(result.bounded).toBeGreaterThan(300);
  expect(result.coverageCompared).toBe(120);
  for (const { raster, differing, inside, after, before } of result.large) {
    const [width, height] = raster.split('x').map(Number) as [number, number];
    expect(differing).toBe(0);
    expect(inside).toBeGreaterThan(1000);
    // The mask's canvas and arrays are the marquee's reach; the image is still read whole.
    expect(after.canvases).toEqual([raster, '628x628']);
    expect(after.longest).toBe(628 * 628);
    expect(after.floats).toBe(628 * 628);
    // The same three whole reads of the image as before; only the mask's read shrank.
    expect(after.reads).toEqual(['628x628', raster, raster, raster]);
    expect(before.reads).toEqual([raster, raster, raster, raster]);
    expect(before.canvases).toEqual([raster, raster]);
    expect(before.longest).toBe(width * height);
    expect(before.floats).toBe(width * height);
  }
});

test('a dragged rectangular marquee clips an Eraser stroke through a mask of its own size', async ({ page }) => {
  test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await expect(page.getByTitle('Drag to reorder').filter({ hasText: 'Blank 1' })).toBeVisible();
  const documentSize = await readWorkspaceDocumentSize(page, 'eraser-rectangle-selection');
  const client = async (x: number, y: number) => {
    const box = (await getWorkspaceCanvas(page).boundingBox())!;
    const offset = documentToCanvasOffset(box, x, y, documentSize);
    return { x: box.x + offset.x, y: box.y + offset.y };
  };
  const drag = async (start: { x: number; y: number }, end: { x: number; y: number }) => {
    const from = await client(start.x, start.y);
    const to = await client(end.x, end.y);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 8 });
    await page.mouse.up();
  };
  const entry = (title: RegExp) => page.getByTitle('Click to go back to this state').filter({ hasText: title });

  await clickToolButton(page, 'draw');
  await expectToolSelected(page, 'draw');
  await page.getByRole('slider', { name: /^Size/ }).fill('100');
  await drag({ x: 150, y: 300 }, { x: 450, y: 300 });
  await expect(entry(/^draw/)).toHaveCount(1);

  await clickToolButton(page, 'rectangular-selection');
  await expectToolSelected(page, 'rectangular-selection');
  await drag({ x: 250, y: 270 }, { x: 350, y: 330 });
  await waitForCommittedAnts(page, 'the marquee');

  await clickToolButton(page, 'eraser');
  await expectToolSelected(page, 'eraser');
  await page.evaluate(() => {
    const reads: [number, number][] = [];
    (window as unknown as { __reads: typeof reads }).__reads = reads;
    const context = OffscreenCanvasRenderingContext2D.prototype;
    const { getImageData } = context;
    context.getImageData = function (this: OffscreenCanvasRenderingContext2D, ...args) {
      reads.push([this.canvas.width, this.canvas.height]);
      return getImageData.apply(this, args);
    };
  });
  await drag({ x: 180, y: 300 }, { x: 420, y: 300 });
  await expect(entry(/^eraser/i)).toHaveCount(1);

  // The mask canvas is the marquee's own rectangle, within the pixel the pointer may land either side of.
  const reads = await page.evaluate(() => (window as unknown as { __reads: [number, number][] }).__reads);
  expect(
    reads.filter(([width, height]) => Math.abs(width - 100) <= 2 && Math.abs(height - 60) <= 2).length,
    `canvas reads: ${JSON.stringify(reads.slice(0, 40))}`
  ).toBeGreaterThan(0);
});
