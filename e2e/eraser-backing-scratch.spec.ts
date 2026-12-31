import { expect, test } from './fixtures/extended-test';
import { ERASER_COVERAGE_PARITY_TEST_TIMEOUT_MS } from './helpers/timeouts';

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
    { size: [8, 8], same: true, erased: true, inputAlive: [4, 4], released: ['0x0'] },
    { size: [12, 8], same: true, erased: true, inputAlive: [6, 4], released: ['0x0'] },
  ]);
});

test('eraser coverage: one canvas gives the pixels an opaque source gave, in every mode', async ({ page }) => {
  test.setTimeout(ERASER_COVERAGE_PARITY_TEST_TIMEOUT_MS);
  await page.route('**/eraser-backing-probe', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<html></html>' })
  );
  await page.goto('/eraser-backing-probe');

  const seen = await page.evaluate(async () => {
    const paths = {
      backing: '/src/contexts/raster-backing.ts',
      processor: '/src/contexts/raster-processor-backing.ts',
      eraser: '/src/tools/eraser.ts',
      registry: '/src/tools/toolProcessors.ts',
      mask: '/src/util/selection-mask.ts',
    };
    const raster = (await import(paths.backing)) as typeof import('../src/contexts/raster-backing.ts');
    const { restoreToolRasterBacking } = (await import(
      paths.processor
    )) as typeof import('../src/contexts/raster-processor-backing.ts');
    const { produceBuiltinEraserCoverage } = (await import(paths.eraser)) as typeof import('../src/tools/eraser.ts');
    const { findToolProcessor } = (await import(paths.registry)) as typeof import('../src/tools/toolProcessors.ts');
    const { encodeRasterSelectionMask } = (await import(paths.mask)) as typeof import('../src/util/selection-mask.ts');
    const builtin = findToolProcessor('eraser')!;
    // The same Eraser behind another function identity takes the path that draws an opaque source.
    const drawn = {
      ...builtin,
      imageProcessor: ((params: never) => builtin.imageProcessor(params)) as typeof builtin.imageProcessor,
    };

    const paint = (width: number, height: number) => {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d')!;
      const gradient = ctx.createLinearGradient(0, 0, width, height);
      gradient.addColorStop(0, 'rgba(250, 20, 90, 1)');
      gradient.addColorStop(0.5, 'rgba(10, 200, 60, 0.35)');
      gradient.addColorStop(1, 'rgba(30, 40, 220, 0.8)');
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, width, height);
      ctx.clearRect(width / 3, height / 3, width / 8, height / 8);
      return canvas;
    };
    const read = (canvas: OffscreenCanvas) => canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    const differing = (a: OffscreenCanvas, b: OffscreenCanvas) => {
      if (a.width !== b.width || a.height !== b.height) return -1;
      const left = read(a).data;
      const right = read(b).data;
      let count = 0;
      for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) count++;
      return count;
    };

    const scenes = (width: number, height: number) => {
      const at = (x: number, y: number) => ({ x: x * width, y: y * height });
      const line = [at(0.1, 0.2), at(0.37, 0.71), at(0.62, 0.33), at(0.93, 0.81)];
      const tip = Math.max(3, Math.round(width / 12)) + 0.5;
      const rectangle = [at(0.2, 0.1), at(0.8, 0.1), at(0.8, 0.75), at(0.2, 0.75)];
      const irregular = [at(0.15, 0.12), at(0.91, 0.23), at(0.55, 0.52), at(0.84, 0.9), at(0.07, 0.66)];
      const cells = { x: 0, y: 0, width: 5, height: 5 };
      const bits = Uint8Array.from({ length: 25 }, (_, index) => (index % 3 === 0 ? 0 : 1));
      const rasterMask = {
        ...encodeRasterSelectionMask(bits, 5, 5, cells)!,
        x: Math.floor(width * 0.3),
        y: Math.floor(height * 0.3),
      };
      const select = (points: unknown, featherRadius: number, antiAlias: boolean) => ({
        points,
        featherRadius,
        antiAlias,
      });
      const modes: [string, Record<string, unknown>][] = [
        ['brush tip', { mode: 'brush' }],
        ['brush flow', { mode: 'brush', flow: 35 }],
        ['pencil flow', { mode: 'pencil', flow: 100 }],
        ['pencil legacy', { mode: 'pencil' }],
        ['block', { mode: 'block' }],
      ];
      const options: [string, Record<string, unknown>][] = [
        ['partial alpha', { alpha: 0.63 }],
        ['full alpha, hard', { alpha: 1, hardness: 100 }],
        ['soft', { alpha: 0.9, hardness: 0 }],
        ['zero alpha', { alpha: 0 }],
        ['invalid alpha', { alpha: 2 }],
        ['single point', { points: [at(0.5, 0.5)] }],
        ['off the raster', { points: [at(-3, -3), at(-2, -2)] }],
        ['crossing the edge', { points: [at(-0.2, 0.5), at(1.2, 0.6)] }],
        ['rectangle', { selection: select(rectangle, 0, false) }],
        ['irregular', { selection: select(irregular, 0, true) }],
        ['feathered', { selection: select(irregular, 3, true) }],
        ['raster mask', { selection: { ...select([], 0, true), rasterMask } }],
        ['Background', { backgroundPaint: '#336699' }],
        ['Background under a selection', { backgroundPaint: '#c04010', selection: select(irregular, 2, true) }],
      ];
      return modes.flatMap(([mode, modeArgs]) =>
        options.map(([option, optionArgs]) => ({
          name: `${width}x${height} ${mode}, ${option}`,
          args: {
            toolName: 'eraser',
            lineWidth: tip,
            alpha: 0.7,
            hardness: 50,
            spacing: 25,
            color: '#123456',
            points: line,
            ...modeArgs,
            ...optionArgs,
          } as never,
        }))
      );
    };

    const problems: string[] = [];
    let compared = 0;
    let erasing = 0;
    for (const [width, height, scaleX, scaleY] of [
      [16, 12, 2, 2],
      [97, 61, 1.5, 2.25],
      [320, 240, 2, 2],
    ] as const) {
      const size = { width, height };
      const bounds = { x: 0, y: 0, ...size };
      const original = paint(Math.round(width * scaleX), Math.round(height * scaleY));
      const logical = paint(width, height);
      for (const { name, args } of scenes(width, height)) {
        const coverageArgs = { ...(args as Record<string, unknown>) };
        delete coverageArgs.backgroundPaint;
        const opaque = new OffscreenCanvas(width, height);
        const ctx = opaque.getContext('2d')!;
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, width, height);
        const before = builtin.imageProcessor({ bitmap: opaque, size })(coverageArgs as never)[0] as OffscreenCanvas;
        const after = produceBuiltinEraserCoverage(size, coverageArgs as never);
        const coverage = differing(before, after);
        if (coverage) problems.push(`${name}: ${coverage} coverage bytes differ`);
        if (read(after).data.some((value, index) => index % 4 === 3 && value !== 255)) erasing++;

        const restore = (definition: typeof builtin) => {
          const backing = raster.captureRasterBacking(original, logical, size)!;
          const processed = builtin.imageProcessor({ bitmap: logical, size })(args)[0] as OffscreenCanvas;
          return restoreToolRasterBacking(
            backing,
            processed,
            bounds,
            undefined,
            definition,
            args,
            size
          ) as OffscreenCanvas;
        };
        const restored = differing(restore(drawn), restore(builtin));
        if (restored) problems.push(`${name}: ${restored} restored bytes differ`);
        compared++;
      }
    }

    // One high-resolution stroke: what the restoration itself allocates, draws and reads on each path.
    const size = { width: 2000, height: 1500 };
    const original = paint(4000, 3000);
    const logical = paint(2000, 1500);
    const args = scenes(2000, 1500).find((scene) => scene.name.endsWith('brush flow, partial alpha'))!.args;
    const counted = (definition: typeof builtin) => {
      const backing = raster.captureRasterBacking(original, logical, size)!;
      const processed = builtin.imageProcessor({ bitmap: logical, size })(args)[0] as OffscreenCanvas;
      const made: string[] = [];
      const draws: string[] = [];
      let reads = 0;
      const Native = window.OffscreenCanvas;
      const prototype = OffscreenCanvasRenderingContext2D.prototype;
      const { drawImage, getImageData } = prototype;
      window.OffscreenCanvas = class extends Native {
        constructor(w: number, h: number) {
          super(w, h);
          made.push(`${w}x${h}`);
        }
      };
      prototype.drawImage = function (this: OffscreenCanvasRenderingContext2D, ...values: unknown[]) {
        const source = values[0] as { width: number; height: number };
        draws.push(`${source.width}x${source.height}`);
        return (drawImage as (...rest: unknown[]) => void).apply(this, values);
      } as typeof drawImage;
      prototype.getImageData = function (this: OffscreenCanvasRenderingContext2D, ...values) {
        reads++;
        return getImageData.apply(this, values as Parameters<typeof getImageData>);
      };
      try {
        const restored = restoreToolRasterBacking(
          backing,
          processed,
          { x: 0, y: 0, ...size },
          undefined,
          definition,
          args,
          size
        ) as OffscreenCanvas;
        return { restored, made, draws, reads };
      } finally {
        window.OffscreenCanvas = Native;
        prototype.drawImage = drawImage;
        prototype.getImageData = getImageData;
      }
    };
    const one = counted(builtin);
    const two = counted(drawn);

    return {
      problems,
      compared,
      erasing,
      high: {
        differing: differing(one.restored, two.restored),
        one: { made: one.made, draws: one.draws, reads: one.reads },
        two: { made: two.made, draws: two.draws, reads: two.reads },
      },
    };
  });

  expect(seen.problems).toEqual([]);
  expect(seen.compared).toBe(210);
  // The comparison is of strokes that do erase, not of untouched sheets.
  expect(seen.erasing).toBeGreaterThan(150);
  expect(seen.high.differing).toBe(0);
  expect(seen.high.one.made).toEqual(['2000x1500']);
  expect(seen.high.one.draws).toEqual([]);
  expect(seen.high.two.made).toEqual(['2000x1500', '2000x1500']);
  expect(seen.high.two.draws).toEqual(['2000x1500']);
  expect(seen.high.one.reads).toBe(seen.high.two.reads);
});
