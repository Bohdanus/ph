import { expect, test } from './fixtures/extended-test';
import { documentToCanvasOffset, getWorkspaceCanvas, readWorkspaceDocumentSize } from './helpers/canvas-helpers';
import { setForegroundColor } from './helpers/color-helpers';
import { waitForCommittedAnts } from './helpers/selection-ants';
import { DEFAULT_TEST_TIMEOUT_MS, RECTANGLE_REGION_PARITY_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton, expectToolSelected, openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';

/**
 * PEWORK-2110: a rectangle on whole pixels has its coverage computed over its own reach, not over the raster. The old
 * code is `createSelectionAlphaMask` on the whole raster, which every other outline still takes, and only a real
 * canvas shows whether the two rasterize the same bytes.
 */
test('a whole-pixel rectangle has the alpha of the whole-raster mask, from its own region', async ({ page }) => {
  test.setTimeout(RECTANGLE_REGION_PARITY_TEST_TIMEOUT_MS);
  await page.goto('/');
  await page.waitForLoadState('networkidle');

  const result = await page.evaluate(async () => {
    const paths = ['/src/util/selection.ts', '/src/util/selection-coverage.ts'];
    const [{ createSelectionAlphaMask }, { regionalSelectionMask }] = (await Promise.all(
      paths.map((path) => import(/* @vite-ignore */ path))
    )) as [typeof import('../src/util/selection.ts'), typeof import('../src/util/selection-coverage.ts')];

    let seed = 2110;
    const random = (limit: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % limit;
    };
    const pick = <T>(values: readonly T[]) => values[random(values.length)]!;
    /** The four corners from any of them, wound either way. */
    const corners = (x: number, y: number, width: number, height: number) => {
      const around = [
        { x, y },
        { x: x + width, y },
        { x: x + width, y: y + height },
        { x, y: y + height },
      ];
      if (random(2)) around.reverse();
      const start = random(4);
      return around.map((_, index) => around[(index + start) % 4]!);
    };

    const differing: string[] = [];
    let compared = 0;
    let bounded = 0;
    let between = 0;

    const compare = (
      size: { width: number; height: number },
      [x, y, width, height]: readonly [number, number, number, number],
      featherRadius: number,
      antiAlias: boolean
    ) => {
      const selection = { points: [corners(x, y, width, height)], featherRadius, antiAlias };
      const whole = createSelectionAlphaMask(selection, size, selection);
      const mask = regionalSelectionMask(selection, size);
      const name = `${size.width}x${size.height} rect ${x},${y} ${width}x${height} feather ${featherRadius} ${antiAlias}`;
      const bounds = mask?.bounds;
      if (!bounds || bounds.width * bounds.height < size.width * size.height) bounded += 1;
      for (let row = 0, at = 0; row < size.height; row += 1) {
        for (let column = 0; column < size.width; column += 1, at += 1) {
          let seen = 0;
          if (bounds) {
            const inX = column - bounds.x;
            const inY = row - bounds.y;
            if (inX >= 0 && inY >= 0 && inX < bounds.width && inY < bounds.height)
              seen = mask.alpha[inY * bounds.width + inX]!;
          }
          if (seen !== whole[at]) {
            differing.push(`${name}: pixel ${column},${row} is ${seen}, not ${whole[at]}`);
            return;
          }
          if (featherRadius === 0 && seen > 0 && seen < 255) between += 1;
        }
      }
      compared += 1;
    };

    // Small rasters: layer offsets either side of the raster, one-pixel rectangles, clipped and missed ones.
    for (let run = 0; run < 1200; run += 1) {
      const size = { width: pick([1, 2, 31, 64, 129, 257]), height: pick([1, 3, 63, 128, 255]) };
      const width = 1 + random(pick([1, 4, size.width + 20]));
      const height = 1 + random(pick([1, 4, size.height + 20]));
      const placed = (side: number, extent: number) =>
        random(10) ? random(side + extent - 1) - extent + 1 : random(side + extent + 40) - extent - 20;
      compare(
        size,
        [placed(size.width, width), placed(size.height, height), width, height],
        pick([0, 0, 0.2, 0.5, 1, 1.5, 3.8, 7, 15, 33.3, 250, 999_999]),
        random(2) === 0
      );
    }

    // Photo-sized rasters.
    for (const size of [
      { width: 4000, height: 3000 },
      { width: 5000, height: 5000 },
    ]) {
      for (const rect of [
        [1800, 1200, 128, 128],
        [-37, -91, 200, 160],
        [size.width - 60, size.height - 45, 128, 128],
        [size.width + 400, 20, 50, 50],
        [1023, 2047, 513, 1],
      ] as const) {
        compare(size, rect, 0, true);
        compare(size, rect, 250, false);
        compare(size, rect, 3.8, true);
      }
      compare(size, [0, 0, size.width, size.height], 0, false);
      compare(size, [-5000, -5000, 20_000, 20_000], 7, true);
    }

    // A reach of exactly the region limit.
    for (const featherRadius of [0, 250]) {
      const side = 4096 - 2 * featherRadius;
      compare({ width: 5000, height: 5000 }, [300, 300, side, side], featherRadius, true);
    }

    // What a 128px marquee with a 250px feather allocates on 25 MP: its reach, and nothing raster-sized.
    let longest = 0;
    const originals = { Uint8Array, Float32Array };
    const canvases: string[] = [];
    const context = OffscreenCanvasRenderingContext2D.prototype;
    const { getImageData } = context;
    context.getImageData = function (this: OffscreenCanvasRenderingContext2D, ...args) {
      canvases.push(`${this.canvas.width}x${this.canvas.height}`);
      return getImageData.apply(this, args);
    };
    for (const name of ['Uint8Array', 'Float32Array'] as const) {
      (globalThis as unknown as Record<string, unknown>)[name] = new Proxy(originals[name], {
        construct(target, args, newTarget) {
          const array = Reflect.construct(target, args, newTarget) as Uint8Array;
          longest = Math.max(longest, array.length);
          return array;
        },
      });
    }
    try {
      regionalSelectionMask(
        { points: [corners(2400, 2400, 128, 128)], featherRadius: 250, antiAlias: true },
        { width: 5000, height: 5000 }
      );
    } finally {
      Object.assign(globalThis, originals);
      context.getImageData = getImageData;
    }

    return { differing, compared, bounded, between, longest, canvases };
  });

  expect(result.differing).toEqual([]);
  expect(result.compared).toBe(1236);
  // Rectangles that cover a whole small raster have nothing to save; most do not.
  expect(result.bounded).toBeGreaterThan(600);
  // Whole pixels: a hard-edged rectangle has no partial one, wherever it is rasterized.
  expect(result.between).toBe(0);
  expect(result.longest).toBe(628 * 628);
  expect(result.canvases).toEqual(['628x628']);
});

test('filters, the Paint Bucket and the Clone Stamp write the bytes the whole-raster mask gives', async ({ page }) => {
  test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
  await page.goto('/');
  await page.waitForLoadState('networkidle');

  const result = await page.evaluate(async () => {
    const paths = [
      '/src/tools/filter.ts',
      '/src/tools/fill.ts',
      '/src/tools/cloneStamp.ts',
      '/src/filters/filter-contract.ts',
      '/src/filters/gpu-filter-dispatch.ts',
      '/src/util/selection.ts',
      '/src/util/selection-coverage.ts',
    ];
    const [filterTool, fillTool, cloneTool, contract, dispatch, selectionUtil, coverageUtil] = (await Promise.all(
      paths.map((path) => import(/* @vite-ignore */ path))
    )) as [
      typeof import('../src/tools/filter.ts'),
      typeof import('../src/tools/fill.ts'),
      typeof import('../src/tools/cloneStamp.ts'),
      typeof import('../src/filters/filter-contract.ts'),
      typeof import('../src/filters/gpu-filter-dispatch.ts'),
      typeof import('../src/util/selection.ts'),
      typeof import('../src/util/selection-coverage.ts'),
    ];

    const size = { width: 320, height: 240 };
    let seed = 7;
    const random = (limit: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % limit;
    };
    const source = new OffscreenCanvas(size.width, size.height).getContext('2d')!;
    const noise = source.createImageData(size.width, size.height);
    // Partly and fully transparent pixels with colour in them included; the left half is flat, for the bucket.
    for (let i = 0; i < noise.data.length; i++) {
      const column = (i >> 2) % size.width;
      noise.data[i] = column < size.width / 2 ? [40, 90, 200, 180][i % 4]! : random(256);
    }
    source.putImageData(noise, 0, 0);
    const bitmap = await createImageBitmap(source.canvas);

    const read = (canvas: unknown) =>
      (canvas as OffscreenCanvas).getContext('2d')!.getImageData(0, 0, size.width, size.height).data;
    const before = (() => {
      const context = new OffscreenCanvas(size.width, size.height).getContext('2d')!;
      context.drawImage(bitmap, 0, 0);
      return context.getImageData(0, 0, size.width, size.height).data;
    })();
    const differences = (actual: Uint8ClampedArray, expected: Uint8ClampedArray) =>
      actual.reduce((count, byte, index) => count + (byte === expected[index] ? 0 : 1), 0);

    const stacks = [
      { id: 'b', type: 'blur.box', algo: 1, enabled: true, params: { radius: 3 } },
      { id: 'g', type: 'blur.gaussian', algo: 1, enabled: true, params: { radius: 2.5 } },
      { id: 'i', type: 'adjustment.invert', algo: 1, enabled: true, params: {} },
    ].map((step) => ({ version: 2, edge: 'clamp', filters: [step] }));

    const report: string[] = [];
    let changed = 0;
    let cases = 0;
    for (const [x, y, width, height] of [
      [41, 33, 150, 90],
      [-7, -5, 60, 44],
      [300, 226, 40, 40],
      [159, 100, 1, 1],
      [400, 400, 20, 20],
    ] as const) {
      const outline = [
        { x, y },
        { x: x + width, y },
        { x: x + width, y: y + height },
        { x, y: y + height },
      ];
      // The same rectangle with a fifth vertex on its top edge keeps the whole-raster mask: the old code.
      const kept = [outline[0]!, { x: x + width / 2, y }, ...outline.slice(1)];
      for (const featherRadius of [0, 3, 40]) {
        const selection = { points: [outline], featherRadius, antiAlias: true };
        const old = { points: [kept], featherRadius, antiAlias: true };
        const name = `${x},${y} ${width}x${height} feather ${featherRadius}`;
        const oldBounds = coverageUtil.regionalSelectionMask(old, size)!.bounds;
        if (oldBounds.width !== size.width || oldBounds.height !== size.height)
          report.push(`${name}: oracle is bounded`);

        for (const stack of stacks) {
          const args = { toolName: 'filter', stack, selection } as unknown as Parameters<
            ReturnType<typeof filterTool.filter>
          >[0];
          const [output] = filterTool.filter({ bitmap, size })(args);
          const expected = before.slice();
          contract.applyFilterStackV2InPlace(
            expected,
            size.width,
            size.height,
            contract.readStoredFilterStack(stack as never) as never,
            selectionUtil.createSelectionAlphaMask(selection, size, selection),
            (algorithm, raster, params, edge) => dispatch.runFilterAlgorithm(algorithm, raster, params, edge).pixels
          );
          const context = new OffscreenCanvas(size.width, size.height).getContext('2d')!;
          context.putImageData(new ImageData(expected, size.width, size.height), 0, 0);
          const actual = read(output);
          const wrong = differences(actual, read(context.canvas));
          if (wrong) report.push(`${stack.filters[0]!.id} ${name}: ${wrong} bytes`);
          if (differences(actual, before)) changed += 1;
          cases += 1;
        }

        const fill = (chosen: typeof selection) => {
          const args = {
            toolName: 'paint-bucket',
            tolerance: 20,
            contiguous: false,
            alpha: 0.7,
            color: '#00a000',
            pos: { x: 10, y: 10 },
            selection: chosen,
          };
          return read(fillTool.paintBucket({ bitmap, size })(args as never)[0]);
        };
        const clone = (chosen: typeof selection) => {
          const args = {
            toolName: 'clone-stamp' as const,
            size: 60,
            hardness: 0.5,
            alpha: 0.8,
            aligned: true,
            source: { x: 250, y: 60 },
            samplingOffset: { x: 100, y: -40 },
            points: [
              { x: Math.max(0, x), y: Math.max(0, y) },
              { x: Math.max(0, x) + 80, y: Math.max(0, y) + 50 },
            ],
            selection: chosen,
          };
          return read(cloneTool.cloneStamp({ bitmap, size } as never)(args)[0]);
        };
        for (const [tool, run] of [
          ['fill', fill],
          ['clone', clone],
        ] as const) {
          const actual = run(selection);
          const wrong = differences(actual, run(old));
          if (wrong) report.push(`${tool} ${name}: ${wrong} bytes`);
          if (differences(actual, before)) changed += 1;
          cases += 1;
        }
      }
    }
    return { report, cases, changed };
  });

  expect(result.report).toEqual([]);
  expect(result.cases).toBe(75);
  // Every tool did change pixels, so the equalities above compare edits, not untouched copies.
  expect(result.changed).toBeGreaterThan(30);
});

test('a dragged rectangular marquee is masked over its own pixels, not the document', async ({ page }) => {
  test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await expect(page.getByTitle('Drag to reorder').filter({ hasText: 'Blank 1' })).toBeVisible();
  const documentSize = await readWorkspaceDocumentSize(page, 'rectangular-selection-region');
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

  // A blank layer has no pixels for the bucket to match until something is painted on it.
  await clickToolButton(page, 'draw');
  await expectToolSelected(page, 'draw');
  await page.getByRole('slider', { name: /^Size/ }).fill('100');
  await drag({ x: 150, y: 300 }, { x: 450, y: 300 });
  await expect(entry(/^draw/)).toHaveCount(1);

  await clickToolButton(page, 'rectangular-selection');
  await expectToolSelected(page, 'rectangular-selection');
  await drag({ x: 250, y: 270 }, { x: 350, y: 330 });
  await waitForCommittedAnts(page, 'the marquee');

  await clickToolButton(page, 'paint-bucket');
  await expectToolSelected(page, 'paint-bucket');
  await setForegroundColor(page, '#00a000', true);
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
  const inside = await client(300, 300);
  await page.mouse.click(inside.x, inside.y);

  await expect(entry(/^paint-bucket/)).toHaveCount(1);
  // The mask canvas is the marquee's own rectangle, within the pixel the pointer may land either side of.
  const reads = await page.evaluate(() => (window as unknown as { __reads: [number, number][] }).__reads);
  expect(
    reads.filter(([width, height]) => Math.abs(width - 100) <= 2 && Math.abs(height - 60) <= 2),
    `canvas reads: ${JSON.stringify(reads)}`
  ).toHaveLength(1);
});

/**
 * PEWORK-2129: Quick Selection rasterizes a whole-pixel rectangle under it row by row. Painting over everything
 * afterwards shows exactly which pixels the combined selection holds.
 */
test('Quick Selection takes from and adds to a rectangular marquee, and the rest of it stays selected', async ({
  page,
}) => {
  test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await expect(page.getByTitle('Drag to reorder').filter({ hasText: 'Blank 1' })).toBeVisible();
  const documentSize = await readWorkspaceDocumentSize(page, 'rectangular-selection-region');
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
    await page.mouse.move(to.x, to.y, { steps: 4 });
    await page.mouse.up();
  };
  const entries = page.getByTitle('Click to go back to this state');
  /** One gesture, and the history step it commits. */
  const current = async () => (await entries.allInnerTexts()).findIndex((text) => text.includes('👈'));
  const commit = async (gesture: () => Promise<void>) => {
    const before = await current();
    await gesture();
    await expect.poll(current).toBe(before + 1);
  };
  const brush = async (color: string, size: string) => {
    await clickToolButton(page, 'draw');
    await expectToolSelected(page, 'draw');
    await page.getByRole('slider', { name: /^Size/ }).fill(size);
    await setForegroundColor(page, color, true);
  };
  const quickSelect = async (mode: 'add' | 'subtract', x: number) => {
    await openToolFlyout(page, 'magic-wand');
    await selectFromFlyout(page, { toolName: 'quick-selection', label: 'Quick Selection Tool' });
    await page.locator('#quick-selection-mode').selectOption(mode);
    await page.locator('#quick-selection-size').press('Home');
    // Published a frame later; a stroke started sooner uses the default brush.
    await expect(page.locator('#quick-selection-size')).toHaveValue('1');
    await commit(() => drag({ x: x - 2, y: 300 }, { x: x + 2, y: 300 }));
  };
  // The Brush clips to the selection; choosing Draw would clear it.
  const paintEverything = async () => {
    await clickToolButton(page, 'brush');
    await expectToolSelected(page, 'brush');
    await page.getByRole('slider', { name: /^Size/ }).fill('200');
    await setForegroundColor(page, '#ff0000', true);
    await commit(() => drag({ x: 200, y: 300 }, { x: 520, y: 300 }));
  };
  /** Where the red is, and what the two dots at x 300 (inside the marquee) and x 480 (outside it) show. */
  const read = () =>
    getWorkspaceCanvas(page).evaluate((element) => {
      const canvas = element as HTMLCanvasElement;
      const { width, height } = canvas;
      const { data } = canvas.getContext('2d')!.getImageData(0, 0, width, height);
      const red = (x: number, y: number) => {
        const at = (y * width + x) * 4;
        return data[at]! > 200 && data[at + 1]! < 60 && data[at + 3]! > 200;
      };
      // The marquee's own edges, from a row and a column that miss both dots.
      const onRow = Array.from({ length: 240 }, (_, i) => 200 + i).filter((x) => red(x, 270));
      const onColumn = Array.from({ length: 200 }, (_, i) => 200 + i).filter((y) => red(260, y));
      const box = { left: onRow[0]!, right: onRow.at(-1)! + 1, top: onColumn[0]!, bottom: onColumn.at(-1)! + 1 };
      let holes = 0;
      let outside = 0;
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const inside = x >= box.left && x < box.right && y >= box.top && y < box.bottom;
          if (inside && Math.hypot(x - 300, y - 300) > 18 && !red(x, y)) holes += 1;
          if (!inside && Math.hypot(x - 480, y - 300) > 18 && red(x, y)) outside += 1;
        }
      }
      return { box, holes, outside, insideDot: red(300, 300), outsideDot: red(480, 300) };
    });
  const undo = page.getByTestId('undo-button');
  const redo = page.getByTestId('redo-button');

  await brush('#00a000', '30');
  await commit(() => drag({ x: 299, y: 300 }, { x: 301, y: 300 }));
  await commit(() => drag({ x: 479, y: 300 }, { x: 481, y: 300 }));
  await clickToolButton(page, 'rectangular-selection');
  await expectToolSelected(page, 'rectangular-selection');
  await commit(() => drag({ x: 240, y: 260 }, { x: 360, y: 340 }));
  await waitForCommittedAnts(page, 'the marquee');

  // The marquee's own edges, before Quick Selection has rasterized it: nothing below may move them.
  await paintEverything();
  await expect.poll(read).toMatchObject({ holes: 0, outside: 0, insideDot: true, outsideDot: false });
  const alone = (await read()).box;
  for (const [edge, dragged] of [
    [alone.left, 240],
    [alone.top, 260],
    [alone.right, 360],
    [alone.bottom, 340],
  ] as const) {
    expect(Math.abs(edge - dragged), `marquee ${JSON.stringify(alone)}`).toBeLessThanOrEqual(2);
  }
  await undo.click();

  await quickSelect('subtract', 300);
  await paintEverything();
  await expect.poll(read).toMatchObject({ box: alone, holes: 0, outside: 0, insideDot: false, outsideDot: false });

  // Back to the marquee alone, then add the other dot to it.
  await undo.click();
  await undo.click();
  await quickSelect('add', 480);
  await paintEverything();
  await expect.poll(read).toMatchObject({ box: alone, holes: 0, outside: 0, insideDot: true, outsideDot: true });
  const added = await read();

  await undo.click();
  await undo.click();
  await expect.poll(async () => (await read()).box.left).toBeUndefined();
  await redo.click();
  await redo.click();
  await expect.poll(read).toEqual(added);
});
