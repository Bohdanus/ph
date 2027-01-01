import { expect, test } from './fixtures/extended-test';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * PEWORK-2073: Invert and Curves build a packed selection's coverage over its bounds only. Stored edits replay through
 * the same processors, so the bytes must be the ones the whole-raster mask gave. The oracle runs that older processor on
 * the same transparent bitmap, with the same whole-raster read and write.
 */
test('Invert and Curves inside a packed selection give the bytes a whole-raster mask gives', async ({ page }) => {
  test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
  await page.goto('/');
  await page.waitForLoadState('networkidle');

  const result = await page.evaluate(async () => {
    const paths = [
      '/src/tools/invert.ts',
      '/src/tools/curves.ts',
      '/src/util/selection.ts',
      '/src/util/selection-mask.ts',
      '/src/util/curves-adjust.ts',
    ];
    const [
      { invert, invertPixels },
      { curves },
      { createSelectionAlphaMask },
      { encodeRasterSelectionMask },
      { applyCurvesLuts, buildCurvesLuts, IDENTITY_CURVES },
    ] = await Promise.all(paths.map((path) => import(path)));
    type Size = { width: number; height: number };
    type Adjust = (data: Uint8ClampedArray, mask: Uint8Array) => void;

    let seed = 7;
    const random = (limit: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % limit;
    };
    const noise = async ({ width, height }: Size) => {
      const context = new OffscreenCanvas(width, height).getContext('2d')!;
      const image = context.createImageData(width, height);
      for (let i = 0; i < image.data.length; i++) image.data[i] = random(256);
      context.putImageData(image, 0, 0);
      return createImageBitmap(context.canvas);
    };
    const shaped = (x: number, y: number, width: number, height: number) => {
      const bytes = new Uint8Array(width * height);
      for (let row = 0; row < height; row++) {
        for (let column = 0; column < width; column++) {
          const inside = column / width + row / height <= 1.1;
          const hole = (column - width / 3) ** 2 + (row - height / 3) ** 2 < (height / 6) ** 2;
          bytes[row * width + column] = (inside && !hole) || (column === width - 1 && row === height - 1) ? 1 : 0;
        }
      }
      return { ...encodeRasterSelectionMask(bytes, width, height, { x: 0, y: 0, width, height }), x, y };
    };

    const adjustment = {
      ...IDENTITY_CURVES,
      rgb: [
        [0, 0.1],
        [0.4, 0.7],
        [1, 0.9],
      ],
      red: [
        [0, 1],
        [1, 0],
      ],
    };
    const luts = buildCurvesLuts(adjustment);
    const tools = [
      { toolName: 'invert', processor: invert, adjust: invertPixels as Adjust },
      {
        toolName: 'curves',
        processor: curves,
        adjust: ((data, mask) => applyCurvesLuts(data, luts, mask)) as Adjust,
      },
    ];

    /** The longest array of `Base` allocated from here to `stop`. */
    let longest = 0;
    const measure = (name: 'Uint8Array' | 'Float32Array') => {
      const Base = globalThis[name];
      (globalThis as unknown as Record<string, unknown>)[name] = new Proxy(Base, {
        construct(target, args, newTarget) {
          const array = Reflect.construct(target, args, newTarget) as Uint8Array;
          longest = Math.max(longest, array.length);
          return array;
        },
      });
      return () => {
        (globalThis as unknown as Record<string, unknown>)[name] = Base;
      };
    };

    const context = OffscreenCanvasRenderingContext2D.prototype;
    const { getImageData, putImageData } = context;
    const differing: string[] = [];
    const calls: string[] = [];
    const smallOnLarge: number[] = [];
    let unchanged = 0;
    let compared = 0;

    const compare = async (size: Size, bitmap: ImageBitmap, x: number, y: number, mask: Size, feather: number) => {
      const rasterMask = shaped(x, y, mask.width, mask.height);
      const selection = { points: [], rasterMask, featherRadius: feather, antiAlias: feather !== 3 };
      for (const { toolName, processor, adjust } of tools) {
        const name = `${toolName} ${size.width}x${size.height} mask ${mask.width} at ${x},${y} feather ${feather}`;

        const old = new OffscreenCanvas(size.width, size.height).getContext('2d')!;
        old.drawImage(bitmap, 0, 0, size.width, size.height);
        const image = old.getImageData(0, 0, size.width, size.height);
        adjust(image.data, createSelectionAlphaMask(selection, size, selection));
        old.putImageData(image, 0, 0);

        const made: string[] = [];
        context.getImageData = function (this: OffscreenCanvasRenderingContext2D, ...args) {
          made.push(`read ${args[2]}x${args[3]}`);
          return getImageData.apply(this, args);
        };
        context.putImageData = function (this: OffscreenCanvasRenderingContext2D, ...args: unknown[]) {
          made.push(`write ${args.length}`);
          return (putImageData as (...all: unknown[]) => void).apply(this, args);
        };
        longest = 0;
        const stops = [measure('Uint8Array'), measure('Float32Array')];
        let output: OffscreenCanvas;
        try {
          [output] = processor({ size, bitmap })({ toolName, curves: adjustment, selection });
        } finally {
          stops.forEach((stop) => stop());
          Object.assign(context, { getImageData, putImageData });
        }
        if (made.join() !== `read ${size.width}x${size.height},write 3`) calls.push(`${name}: ${made.join()}`);
        if (size.width === 4000) smallOnLarge.push(longest);

        const before = new OffscreenCanvas(size.width, size.height).getContext('2d')!;
        before.drawImage(bitmap, 0, 0);
        const source = before.getImageData(0, 0, size.width, size.height).data;
        const expected = old.getImageData(0, 0, size.width, size.height).data;
        const actual = output.getContext('2d')!.getImageData(0, 0, size.width, size.height).data;
        let moved = false;
        for (let i = 0; i < expected.length; i++) {
          if (actual[i] !== expected[i]) {
            differing.push(`${name}: byte ${i} is ${actual[i]}, not ${expected[i]}`);
            break;
          }
          moved ||= actual[i] !== source[i];
        }
        if (!moved) unchanged++;
        compared++;
      }
    };

    const small = { width: 320, height: 240 };
    const smallBitmap = await noise(small);
    for (const [x, y] of [
      [41, 33],
      [41.25, 33.5],
      [-7.4, -5.6],
      [300.75, 226.3],
      [400, 400],
    ]) {
      for (const feather of [0, 1, 3, 40, 250]) {
        await compare(small, smallBitmap, x, y, { width: 37, height: 29 }, feather);
      }
    }
    const outside = unchanged;

    const large = { width: 4000, height: 3000 };
    const largeBitmap = await noise(large);
    await compare(large, largeBitmap, 1800, 1200, { width: 128, height: 128 }, 250);
    await compare(large, largeBitmap, 3900.5, 2900.25, { width: 128, height: 128 }, 0);

    return { differing, calls, compared, outside, unchanged, longest: Math.max(...smallOnLarge) };
  });

  expect(result.differing).toEqual([]);
  expect(result.calls).toEqual([]);
  expect(result.compared).toBe(54);
  // Only the mask placed far outside leaves the pixels alone: both tools, all five feathers.
  expect([result.outside, result.unchanged]).toEqual([10, 10]);
  // 128 selected pixels and a 250px halo on each side, not the 12 million pixels of the raster.
  expect(result.longest).toBe(628 * 628);
});

/**
 * PEWORK-2117: Invert, Curves and the Gradient read one rectangle on whole pixels over its reach only. Invert and Curves
 * are held against the whole-raster mask as above. The Gradient is held against itself given the same rectangle with one
 * more point on its top edge, which is not four corners and so keeps the whole-raster path.
 */
test('Invert, Curves and Gradient inside a rectangle give the bytes the whole-raster path gives', async ({ page }) => {
  test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
  await page.goto('/');
  await page.waitForLoadState('networkidle');

  const result = await page.evaluate(async () => {
    const paths = [
      '/src/tools/invert.ts',
      '/src/tools/curves.ts',
      '/src/tools/gradient.ts',
      '/src/util/selection.ts',
      '/src/util/curves-adjust.ts',
    ];
    const [
      { invert, invertPixels },
      { curves },
      { gradient },
      { createSelectionAlphaMask },
      { applyCurvesLuts, buildCurvesLuts, IDENTITY_CURVES },
    ] = await Promise.all(paths.map((path) => import(path)));
    type Size = { width: number; height: number };
    type Box = { x: number; y: number; width: number; height: number };

    let seed = 7;
    const random = (limit: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % limit;
    };
    // Opaque, clear and partly transparent pixels.
    const noise = async ({ width, height }: Size) => {
      const context = new OffscreenCanvas(width, height).getContext('2d')!;
      const image = context.createImageData(width, height);
      for (let i = 0; i < image.data.length; i++) image.data[i] = random(256);
      context.putImageData(image, 0, 0);
      return createImageBitmap(context.canvas);
    };
    const corners = ({ x, y, width, height }: Box, reversed: boolean) => {
      const points = [
        { x, y },
        { x: x + width, y },
        { x: x + width, y: y + height },
        { x, y: y + height },
      ];
      return reversed ? points.reverse() : points;
    };
    const withMidpoint = ({ x, y, width, height }: Box) => [
      { x, y },
      { x: x + Math.floor(width / 2), y },
      { x: x + width, y },
      { x: x + width, y: y + height },
      { x, y: y + height },
    ];

    const adjustment = {
      ...IDENTITY_CURVES,
      rgb: [
        [0, 0.1],
        [0.4, 0.7],
        [1, 0.9],
      ],
    };
    const luts = buildCurvesLuts(adjustment);

    /** The longest array allocated while `work` runs. */
    const longestIn = <T>(work: () => T): [T, number] => {
      let longest = 0;
      const names = ['Uint8Array', 'Float32Array'] as const;
      const globals = globalThis as unknown as Record<string, unknown>;
      const bases = names.map((name) => globalThis[name]);
      names.forEach((name, index) => {
        globals[name] = new Proxy(bases[index]!, {
          construct(target, args, newTarget) {
            const array = Reflect.construct(target, args, newTarget) as Uint8Array;
            longest = Math.max(longest, array.length);
            return array;
          },
        });
      });
      try {
        return [work(), longest];
      } finally {
        names.forEach((name, index) => (globals[name] = bases[index]));
      }
    };
    const bytesOf = (canvas: OffscreenCanvas) =>
      canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;

    const differing: string[] = [];
    let compared = 0;
    let moved = 0;
    const longestOnLarge: number[] = [];
    let longestWholeGradient = 0;

    const compare = (
      name: string,
      size: Size,
      source: Uint8ClampedArray,
      actual: Uint8ClampedArray,
      expected: Uint8ClampedArray
    ) => {
      compared++;
      let changed = false;
      for (let i = 0; i < expected.length; i++) {
        if (actual[i] !== expected[i]) {
          differing.push(`${name}: byte ${i} of ${size.width}x${size.height} is ${actual[i]}, not ${expected[i]}`);
          return;
        }
        changed ||= actual[i] !== source[i];
      }
      if (changed) moved++;
    };

    const run = (
      size: Size,
      bitmap: ImageBitmap,
      box: Box,
      featherRadius: number,
      antiAlias: boolean,
      type: string
    ) => {
      const plain = new OffscreenCanvas(size.width, size.height).getContext('2d')!;
      plain.drawImage(bitmap, 0, 0);
      const source = plain.getImageData(0, 0, size.width, size.height).data;
      const selection = { points: [corners(box, featherRadius === 3)], featherRadius, antiAlias };
      const label = `${box.x},${box.y} ${box.width}x${box.height} feather ${featherRadius} aa ${antiAlias}`;

      for (const [toolName, processor, adjust] of [
        ['invert', invert, invertPixels],
        ['curves', curves, (data: Uint8ClampedArray, mask: Uint8Array) => applyCurvesLuts(data, luts, mask)],
      ] as const) {
        const old = new OffscreenCanvas(size.width, size.height).getContext('2d')!;
        old.drawImage(bitmap, 0, 0, size.width, size.height);
        const image = old.getImageData(0, 0, size.width, size.height);
        adjust(image.data, createSelectionAlphaMask(selection, size, selection));
        old.putImageData(image, 0, 0);
        const [[output], longest] = longestIn(() =>
          processor({ size, bitmap })({ toolName, curves: adjustment, selection })
        );
        if (size.width === 4000) longestOnLarge.push(longest);
        compare(`${toolName} ${label}`, size, source, bytesOf(output), bytesOf(old.canvas));
      }

      const args = {
        toolName: 'gradient',
        type,
        from: { x: box.x - 11.5, y: box.y + 3 },
        to: { x: box.x + box.width + 20, y: box.y + box.height + 7.25 },
        colorA: '#c81e5a',
        colorB: '#0a9bf0',
        alpha: 0.85,
        ...(featherRadius === 1 ? { reverse: true } : {}),
      };
      const [[output], longest] = longestIn(() => gradient({ size, bitmap })({ ...args, selection }));
      const [[whole], longestWhole] = longestIn(() =>
        gradient({ size, bitmap })({ ...args, selection: { ...selection, points: [withMidpoint(box)] } })
      );
      if (size.width === 4000) {
        longestOnLarge.push(longest);
        longestWholeGradient = Math.max(longestWholeGradient, longestWhole);
      }
      compare(`gradient ${type} ${label}`, size, source, bytesOf(output), bytesOf(whole));
    };

    const types = ['linear', 'radial', 'angle', 'reflected', 'diamond'];
    const small = { width: 320, height: 240 };
    const smallBitmap = await noise(small);
    const boxes: Box[] = [
      { x: 41, y: 33, width: 37, height: 29 },
      { x: -7, y: -5, width: 37, height: 29 },
      { x: 300, y: 226, width: 37, height: 29 },
      { x: 60, y: 50, width: 1, height: 90 },
      { x: 0, y: 0, width: 320, height: 240 },
      { x: 400, y: 400, width: 37, height: 29 },
    ];
    let turn = 0;
    for (const box of boxes) {
      for (const feather of [0, 1, 3, 40, 250]) {
        run(small, smallBitmap, box, feather, feather !== 3, types[turn++ % types.length]!);
      }
      run(small, smallBitmap, box, 0, false, types[turn++ % types.length]!);
    }

    const large = { width: 4000, height: 3000 };
    const largeBitmap = await noise(large);
    run(large, largeBitmap, { x: 1800, y: 1200, width: 128, height: 128 }, 250, true, 'radial');

    return { differing, compared, moved, longest: Math.max(...longestOnLarge), longestWholeGradient };
  });

  expect(result.differing).toEqual([]);
  expect(result.compared).toBe(6 * 6 * 3 + 3);
  // Only the rectangle far outside leaves the pixels alone: three tools, six settings.
  expect(result.moved).toBe(result.compared - 18);
  // 128 selected pixels and a 250px halo on each side, against the 12 million of the whole-raster path.
  expect(result.longest).toBeLessThanOrEqual(628 * 628);
  expect(result.longestWholeGradient).toBeGreaterThanOrEqual(4000 * 3000);
});
