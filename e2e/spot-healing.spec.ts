import { expect, test } from './fixtures/extended-test';
import { drawLine, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';

test.describe('Spot Healing Brush Tool', () => {
  test('is reachable from its Photoshop healing group and commits one replayable raster action', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const canvas = getWorkspaceCanvas(page);
    await expect(canvas).toBeVisible();
    const box = await canvas.boundingBox();
    if (!box) throw new Error('workspace canvas has no bounding box');

    await clickToolButton(page, 'draw');
    await drawLine(page, box, 260, 200, 310, 200, { steps: 8 });
    await clickToolButton(page, 'spot-healing');

    await expect(page.locator('#spot-healing-size')).toBeVisible();
    await drawLine(page, box, 285, 200, 289, 200, { steps: 2 });

    const undo = page.getByTestId('undo-button');
    const redo = page.getByTestId('redo-button');
    await expect(undo, 'Spot Healing must commit through the history path').toBeEnabled();
    await undo.click();
    await expect(undo, 'the first undo must remove Spot Healing, leaving the draw stroke').toBeEnabled();
    await undo.click();
    await expect(undo).toBeDisabled();
    await expect(redo).toBeEnabled();
    await redo.click();
    await redo.click();
    await expect(undo).toBeEnabled();
  });
});

/**
 * PEWORK-2083: the donor is copied from the region the dabs can read instead of the whole raster. Healed pixels are part of
 * accepted History, so on a real canvas, partial alpha included, they must stay what a whole-raster donor gave.
 */
test('a regional donor gives the canvas bytes a whole-raster donor gives', async ({ page }) => {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(getWorkspaceCanvas(page)).toBeVisible();

  const result = await page.evaluate(async () => {
    const paths = ['/src/tools/spotHealing.ts', '/src/tools/__tests__/spot-heal-full-copy-oracle.ts'];
    const [{ spotHealing }, { fullCopySpotHeal }] = await Promise.all(paths.map((path) => import(path)));
    const size = { width: 640, height: 480 };
    let seed = 2083;
    const random = (limit: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % limit;
    };
    const source = new OffscreenCanvas(size.width, size.height);
    const noise = source.getContext('2d')!.createImageData(size.width, size.height);
    for (let i = 0; i < noise.data.length; i++) noise.data[i] = random(256);
    source.getContext('2d')!.putImageData(noise, 0, 0);
    const bitmap = await createImageBitmap(source);
    const bytes = (canvas: OffscreenCanvas) =>
      canvas.getContext('2d')!.getImageData(0, 0, size.width, size.height).data;

    // A short stroke, fractions, all four corners, a center off the raster and a stroke across it.
    const strokes = [
      [
        { x: 300, y: 200 },
        { x: 340, y: 210 },
      ],
      [{ x: 120.4, y: 90.9 }],
      [{ x: 0, y: 0 }],
      [{ x: size.width - 1, y: 0 }],
      [{ x: 0, y: size.height - 1 }],
      [{ x: size.width - 1, y: size.height - 1 }],
      [{ x: -6.5, y: 240.25 }],
      [
        { x: 10, y: 10 },
        { x: 630, y: 470 },
      ],
    ];
    return strokes.map((points) => {
      const args = { toolName: 'spot-healing', points, size: 21, hardness: 40, opacity: 0.7 };
      const reference = new OffscreenCanvas(size.width, size.height);
      const context = reference.getContext('2d')!;
      context.drawImage(bitmap, 0, 0);
      const image = context.getImageData(0, 0, size.width, size.height);
      const before = image.data.slice();
      image.data.set(fullCopySpotHeal(image.data, size, args));
      context.putImageData(image, 0, 0);
      const expected = bytes(reference);
      const actual = bytes(spotHealing({ size, bitmap })(args)[0]);
      let different = 0;
      let healed = 0;
      for (let i = 0; i < expected.length; i++) {
        if (actual[i] !== expected[i]) different++;
        if (image.data[i] !== before[i]) healed++;
      }
      return { different, healed: healed > 0 };
    });
  });

  expect(result).toEqual(result.map(() => ({ different: 0, healed: true })));
  expect(result).toHaveLength(8);
});
