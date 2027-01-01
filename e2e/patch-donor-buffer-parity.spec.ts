import { expect, test } from './fixtures/extended-test';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * PEWORK-2075: Patch samples its own output buffer when the donor cannot touch the written rectangle.
 * PEWORK-2123: when it can, only the box the donor is sampled from is set aside, and a whole copy is left to geometry
 * nothing bounds. On a real canvas, every case must give the bytes the always-copy processor gives, including a 12 MP
 * raster, where a whole copy is 48 MB.
 */
test('Patch gives the full-clone bytes on a real canvas, with and without the donor copy', async ({ page }) => {
  test.setTimeout(DEFAULT_TEST_TIMEOUT_MS);
  await page.goto('/');
  await page.waitForLoadState('networkidle');

  const result = await page.evaluate(async () => {
    const paths = ['/src/tools/patch.ts', '/src/tools/__tests__/patch-donor-cases.ts'];
    const [{ patch }, { CASE_SIZE, DONOR_CASES, countCopiesOf, fullClonePatch, texture }] = await Promise.all(
      paths.map((path) => import(path))
    );

    const context = OffscreenCanvasRenderingContext2D.prototype;
    const read = context.getImageData;
    const failures: string[] = [];
    let compared = 0;
    let uncopied = 0;
    /** The pixel buffers the processor allocated by length in the latest case. */
    let allocated: number[] = [];

    const compare = async (
      label: string,
      size: { width: number; height: number },
      clearRing: unknown,
      args: Record<string, unknown>,
      copiesAllowed: number
    ) => {
      const source = new OffscreenCanvas(size.width, size.height);
      source.getContext('2d')!.putImageData(new ImageData(texture(size, clearRing), size.width, size.height), 0, 0);
      const bitmap = await createImageBitmap(source);
      const bytes = (canvas: OffscreenCanvas) => canvas.getContext('2d')!.getImageData(0, 0, size.width, size.height);
      const expected = bytes(fullClonePatch({ bitmap, size })(args)).data;

      let raster: Uint8ClampedArray | undefined;
      let canvas!: OffscreenCanvas;
      context.getImageData = function (this: OffscreenCanvasRenderingContext2D, x, y, width, height) {
        const image = read.call(this, x, y, width, height);
        raster = image.data;
        return image;
      };
      let copies: number;
      const Bytes = globalThis.Uint8ClampedArray;
      try {
        copies = countCopiesOf(
          () => raster,
          () => {
            allocated = [];
            const counted = globalThis.Uint8ClampedArray;
            globalThis.Uint8ClampedArray = new Proxy(counted, {
              construct(target, ctorArgs, newTarget) {
                if (typeof ctorArgs[0] === 'number') allocated.push(ctorArgs[0]);
                return Reflect.construct(target, ctorArgs, newTarget) as object;
              },
            });
            [canvas] = patch({ bitmap, size })(args);
          }
        );
      } finally {
        globalThis.Uint8ClampedArray = Bytes;
        context.getImageData = read;
      }
      const actual = bytes(canvas).data;
      bitmap.close();

      let differing = actual.length === expected.length ? 0 : expected.length;
      for (let i = 0; i < expected.length; i += 1) if (actual[i] !== expected[i]) differing += 1;
      if (differing || copies !== copiesAllowed) failures.push(`${label}: ${differing} bytes, ${copies} copies`);
      compared += 1;
      if (copies === 0) uncopied += 1;
    };

    for (const diffusion of [0, 3, 7]) {
      for (const { name, sourceRect, donorPoint, copies } of DONOR_CASES) {
        const args = { toolName: 'patch', sourceRect, donorPoint, diffusion };
        await compare(`${name}, diffusion ${diffusion}`, CASE_SIZE, undefined, args, copies);
        await compare(`${name}, diffusion ${diffusion}, clear ring`, CASE_SIZE, sourceRect, args, copies);
      }
    }

    const photo = { width: 4000, height: 3000 };
    const sourceRect = { x: 1000, y: 1000, width: 256, height: 256 };
    const onPhoto: number[][] = [];
    for (const [label, donorPoint] of [
      ['12 MP, donor apart', { x: 1600, y: 1100 }],
      ['12 MP, donor overlapping backward', { x: 900, y: 950 }],
    ] as const) {
      await compare(label, photo, undefined, { toolName: 'patch', sourceRect, donorPoint, diffusion: 3 }, 0);
      onPhoto.push(allocated);
    }

    return { failures, compared, uncopied, onPhoto, cases: DONOR_CASES.length };
  });

  expect(result.failures).toEqual([]);
  expect(result.compared).toBe(result.cases * 6 + 2);
  expect(result.uncopied).toBeGreaterThan(0);
  // On 12 MP: nothing set aside for a donor apart, and the 256 px square alone for an overlapping one.
  expect(result.onPhoto).toEqual([[], [256 * 256 * 4]]);
});
