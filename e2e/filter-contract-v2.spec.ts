import { expect, test } from './fixtures/extended-test';
import { getWorkspaceCanvas } from './helpers/canvas-helpers';

/**
 * PEWORK-241 (FLT-03): filter contract v2 in a real Chrome, on real canvases.
 *
 * Unit tests run the processor on a stub canvas. Here the same processor draws a real ImageBitmap
 * into a real OffscreenCanvas and reads it back, version 1 goes through the real WebGL2 runner, and
 * the selection comes from a real stored raster selection mask, so the bytes asserted are the bytes
 * preview, Apply and replay would store in this browser. The fixtures are opaque: a canvas keeps
 * premultiplied colour, so only opaque pixels survive its round trip exactly.
 */
test.describe('Filter contract v2 in the browser', () => {
  test('stored stacks run strictly, version 1 and 2 Invert agree, and the selection replaces whole-layer pixels', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(getWorkspaceCanvas(page)).toBeVisible();

    const result = await page.evaluate(async () => {
      const urls = {
        filter: '/src/tools/filter.ts',
        contract: '/src/filters/filter-contract.ts',
        boxBlur: '/src/filters/box-blur.ts',
        gaussian: '/src/filters/gaussian.ts',
        invert: '/src/tools/invert.ts',
        selection: '/src/util/selection.ts',
        mask: '/src/util/selection-mask.ts',
      };
      const { filter, getLastFilterBackend } = (await import(
        /* @vite-ignore */ urls.filter
      )) as typeof import('../src/tools/filter.ts');
      const contract = (await import(
        /* @vite-ignore */ urls.contract
      )) as typeof import('../src/filters/filter-contract.ts');
      const { boxBlur } = (await import(
        /* @vite-ignore */ urls.boxBlur
      )) as typeof import('../src/filters/box-blur.ts');
      const { gaussianBlurRgba8 } = (await import(
        /* @vite-ignore */ urls.gaussian
      )) as typeof import('../src/filters/gaussian.ts');
      const { invertPixels } = (await import(
        /* @vite-ignore */ urls.invert
      )) as typeof import('../src/tools/invert.ts');
      const { createSelectionAlphaMask } = (await import(
        /* @vite-ignore */ urls.selection
      )) as typeof import('../src/util/selection.ts');
      const { encodeRasterSelectionMask } = (await import(
        /* @vite-ignore */ urls.mask
      )) as typeof import('../src/util/selection-mask.ts');

      const width = 7;
      const height = 5;
      const size = { width, height };
      let seed = 0x2545f491;
      const next = () => {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        return (seed >>> 0) & 0xff;
      };
      const original = new Uint8ClampedArray(width * height * 4);
      for (let i = 0; i < original.length; i++) original[i] = i % 4 === 3 ? 255 : next();
      const source = new OffscreenCanvas(width, height);
      source.getContext('2d')!.putImageData(new ImageData(original.slice(), width, height), 0, 0);
      const bitmap = await createImageBitmap(source);

      type Args = Parameters<ReturnType<typeof filter>>[0];
      const run = (args: unknown) => {
        const [canvas] = filter({ bitmap, size })(args as Args);
        const pixels = (canvas as OffscreenCanvas).getContext('2d')!.getImageData(0, 0, width, height).data;
        return { pixels: [...pixels], backend: getLastFilterBackend() };
      };
      const invertV1 = { version: 1, filters: [{ id: 'a', type: 'adjustment.invert', enabled: true }] };
      const invertV2 = {
        version: 2,
        edge: 'clamp',
        filters: [{ id: 'a', type: 'adjustment.invert', algo: 1, enabled: true, params: {} }],
      };
      const boxV2 = {
        version: 2,
        edge: 'clamp',
        filters: [{ id: 'b', type: 'blur.box', algo: 1, enabled: true, params: { radius: 2 } }],
      };

      const inverted = original.slice();
      invertPixels(inverted, null);
      const v1 = run({ toolName: 'filter', stack: invertV1 });
      const v2 = run({ toolName: 'filter', stack: invertV2 });
      const blurred = run({ toolName: 'filter', stack: boxV2 });

      // PEWORK-245: Gaussian Blur through the processor, on the GPU, against its CPU reference, at
      // radii from the identity end of the range to a halo wider than the raster.
      const gaussian = [0.1, 0.3, 1, 2.5, 7.9].map((radius) => {
        const ran = run({
          toolName: 'filter',
          stack: {
            version: 2,
            edge: 'clamp',
            filters: [{ id: 'g', type: 'blur.gaussian', algo: 1, enabled: true, params: { radius } }],
          },
        });
        const reference = [...gaussianBlurRgba8(original, width, height, radius)];
        return {
          radius,
          backend: ran.backend,
          equal: ran.pixels.length === reference.length && ran.pixels.every((value, i) => value === reference[i]),
          reference,
        };
      });

      // A stored selection of the middle three columns, hard-edged: coverage 0 or 255 per pixel.
      const selected = new Uint8Array(width * height);
      for (let y = 0; y < height; y++) for (let x = 2; x < 5; x++) selected[y * width + x] = 1;
      const rasterMask = {
        ...encodeRasterSelectionMask(selected, width, height, { x: 0, y: 0, width, height })!,
        x: 0,
        y: 0,
      };
      const selection = { points: [], rasterMask, featherRadius: 0, antiAlias: false };
      const coverage = createSelectionAlphaMask(selection, size, selection);
      const blurredSelected = run({ toolName: 'filter', stack: boxV2, selection });

      // PEWORK-2069: a feathered selection over a half-transparent layer. The processor blends into its own readback;
      // the expectation blends the same readback with the unchanged pure function, through the same canvas round trip.
      const soft = original.slice();
      for (let i = 3; i < soft.length; i += 4) soft[i] = [0, 1, 40, 128, 254, 255][next() % 6]!;
      const softSource = new OffscreenCanvas(width, height);
      softSource.getContext('2d')!.putImageData(new ImageData(soft, width, height), 0, 0);
      const softBitmap = await createImageBitmap(softSource);
      const readBack = (draw: (context: OffscreenCanvasRenderingContext2D) => void) => {
        const context = new OffscreenCanvas(width, height).getContext('2d')!;
        draw(context);
        return context.getImageData(0, 0, width, height).data;
      };
      const p0 = readBack((context) => context.drawImage(softBitmap, 0, 0, width, height));
      const feathered = { points: [], rasterMask, featherRadius: 1.5, antiAlias: false };
      const soften = createSelectionAlphaMask(feathered, size, feathered)!;
      const gaussianStep = { id: 'g', type: 'blur.gaussian', algo: 1, enabled: true, params: { radius: 1 } };
      // PEWORK-2070: a small mask at a fractional position, so the processor blends a rectangle inside the raster only.
      const patch = new Uint8Array([1, 1, 0, 1]);
      const small = {
        points: [],
        rasterMask: {
          ...encodeRasterSelectionMask(patch, 2, 2, { x: 0, y: 0, width: 2, height: 2 })!,
          x: 3.4,
          y: 2.6,
        },
        featherRadius: 0.75,
        antiAlias: true,
      };
      const softCases = [
        { label: 'one CPU step', stack: boxV2, full: boxBlur({ width, height, data: p0.slice() }, 2).data },
        {
          label: 'a small selection inside the raster',
          stack: boxV2,
          full: boxBlur({ width, height, data: p0.slice() }, 2).data,
          ownSelection: small,
        },
        {
          label: 'a GPU step then a CPU step',
          stack: { ...boxV2, filters: [gaussianStep, ...boxV2.filters] },
          full: boxBlur({ width, height, data: gaussianBlurRgba8(p0.slice(), width, height, 1) }, 2).data,
        },
      ].map(({ label, stack, full, ownSelection = feathered }) => {
        const [canvas] = filter({ bitmap: softBitmap, size })({
          toolName: 'filter',
          stack,
          selection: ownSelection,
        } as unknown as Args);
        const actual = (canvas as OffscreenCanvas).getContext('2d')!.getImageData(0, 0, width, height).data;
        const alpha = ownSelection === feathered ? soften : createSelectionAlphaMask(ownSelection, size, ownSelection);
        const blended = contract.replaceByCoverage(p0.slice(), full, alpha);
        const expected = readBack((context) =>
          context.putImageData(new ImageData(blended.slice(), width, height), 0, 0)
        );
        return { label, actual: [...actual], expected: [...expected], untouched: [...p0] };
      });

      const refusals = [
        ['unknown version', { version: 3, filters: [] }],
        ['unknown type', { ...invertV2, filters: [{ ...invertV2.filters[0], type: 'blur.motion' }] }],
        ['unknown algo', { ...boxV2, filters: [{ ...boxV2.filters[0], algo: 2 }] }],
        ['bad parameter', { ...boxV2, filters: [{ ...boxV2.filters[0], params: { radius: 101 } }] }],
      ].map(([label, stack]) => {
        try {
          run({ toolName: 'filter', stack });
          return { label, refused: false, code: null as string | null };
        } catch (error) {
          return {
            label,
            refused: error instanceof contract.FilterContractError,
            code: error instanceof contract.FilterContractError ? error.code : String(error),
          };
        }
      });

      const px = (...values: number[]) => new Uint8ClampedArray(values);
      const fixtures = [
        [...contract.replaceByCoverage(px(0, 255, 0, 0), px(255, 0, 0, 255), new Uint8Array([128]))],
        [...contract.replaceByCoverage(px(255, 0, 0, 255), px(0, 255, 0, 0), new Uint8Array([128]))],
        [
          ...contract.applyFilterStackV2Cpu(
            px(0, 255, 0, 0, 10, 100, 200, 255, 0, 255, 0, 0),
            3,
            1,
            contract.readStoredFilterStack(invertV2) as import('../src/filters/filter-contract.ts').FilterStackV2,
            new Uint8Array([0, 128, 255])
          ),
        ],
      ];

      return {
        inverted: [...inverted],
        v1,
        v2,
        blurred: blurred.pixels,
        blurredBackend: blurred.backend,
        gaussian,
        boxReference: [...boxBlur({ width, height, data: original }, 2).data],
        original: [...original],
        coverage: [...coverage],
        blurredSelected: blurredSelected.pixels,
        refusals,
        fixtures,
        softCases,
        softCoverage: [...soften],
      };
    });

    // Invert: versions 1 and 2 both on the GPU (version 2 through the registry's fragment form since
    // PEWORK-245), the same bytes as the CPU reference.
    expect(result.v1.backend, 'version 1 ran on the WebGL2 runner').toBe('webgl2');
    expect(result.v2.backend, 'version 2 ran on the WebGL2 runner').toBe('webgl2');
    expect(result.v1.pixels).toEqual(result.inverted);
    expect(result.v2.pixels).toEqual(result.inverted);

    // Box Blur through the processor equals the util on the same pixels. It has no GPU form.
    expect(result.blurredBackend).toBe('cpu');
    expect(result.blurred).toEqual(result.boxReference);

    // Gaussian Blur on the GPU, byte for byte its CPU reference; 0.1 is identity.
    for (const { radius, backend, equal } of result.gaussian) {
      expect(backend, `radius ${radius} ran on the WebGL2 runner`).toBe('webgl2');
      expect(equal, `radius ${radius} equals gaussianBlurRgba8`).toBe(true);
    }
    expect(result.gaussian[0]!.reference).toEqual(result.original);
    expect(result.gaussian[3]!.reference).not.toEqual(result.original);
    expect(result.blurred).not.toEqual(result.original);

    // The selection: the whole layer is blurred first, then replaced where covered.
    expect(new Set(result.coverage)).toEqual(new Set([0, 255]));
    let selectedPixels = 0;
    for (let pixel = 0; pixel < result.coverage.length; pixel++) {
      const bytes = (from: number[]) => from.slice(pixel * 4, pixel * 4 + 4);
      if (result.coverage[pixel] === 255) {
        selectedPixels++;
        expect(bytes(result.blurredSelected), `pixel ${pixel} takes the whole-layer blur`).toEqual(
          bytes(result.boxReference)
        );
      } else {
        expect(bytes(result.blurredSelected), `pixel ${pixel} keeps the original`).toEqual(bytes(result.original));
      }
    }
    expect(selectedPixels).toBe(15);

    expect(
      result.softCoverage.some((value) => value > 0 && value < 255),
      'the feather gave partial coverage'
    ).toBe(true);
    for (const { label, actual, expected, untouched } of result.softCases) {
      expect(actual, `${label}: every channel of the feathered blend`).toEqual(expected);
      expect(actual, `${label}: the filter changed something`).not.toEqual(untouched);
    }

    // Strict: each refusal is a FilterContractError, never pixels returned as success.
    expect(result.refusals).toEqual([
      { label: 'unknown version', refused: true, code: 'unknown-version' },
      { label: 'unknown type', refused: true, code: 'unknown-type' },
      { label: 'unknown algo', refused: true, code: 'unknown-algo' },
      { label: 'bad parameter', refused: true, code: 'bad-param' },
    ]);

    // The card's coverage fixtures, and coverage 0, 128 and 255, in this engine.
    expect(result.fixtures).toEqual([
      [255, 0, 0, 128],
      [255, 0, 0, 127],
      [0, 255, 0, 0, 128, 128, 127, 255, 255, 0, 255, 0],
    ]);
  });
});
