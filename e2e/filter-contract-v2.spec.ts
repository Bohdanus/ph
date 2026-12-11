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
        boxReference: [...boxBlur({ width, height, data: original }, 2).data],
        original: [...original],
        coverage: [...coverage],
        blurredSelected: blurredSelected.pixels,
        refusals,
        fixtures,
      };
    });

    // Invert: version 1 on the GPU, version 2 on the CPU, the same bytes.
    expect(result.v1.backend, 'version 1 ran on the WebGL2 runner').toBe('webgl2');
    expect(result.v2.backend).toBe('cpu');
    expect(result.v1.pixels).toEqual(result.inverted);
    expect(result.v2.pixels).toEqual(result.inverted);

    // Box Blur through the processor equals the util on the same pixels.
    expect(result.blurred).toEqual(result.boxReference);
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
