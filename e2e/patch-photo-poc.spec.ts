import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, test, type Page } from './fixtures/extended-test';
import { acceptDiscardPromptIfPresent } from './helpers/discard-prompt';
import {
  documentToCanvasOffset,
  drawLineFromDocument,
  getWorkspaceCanvas,
  readWorkspaceDocumentSize,
} from './helpers/canvas-helpers';
import { getUndoButton, getRedoButton } from './helpers/history-helpers';
import { clickToolButton, openToolFlyout, selectFromFlyout } from './helpers/toolbar-helpers';
import { makePhoto } from './helpers/photo-lifecycle';
import { PATCH_PHOTO_POC_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { PHOTO_SIZES } from './global-setup/photo-stage';
import { PATCH_PHOTO_POC_ENV } from './global-setup/opt-in-specs';

const size = PHOTO_SIZES.poc;
const points = [0.25, 0.5, 0.75].flatMap((fy) => [0.25, 0.5, 0.75].map((fx) => ({ fx, fy })));

async function samplePatch(page: Page, side: number): Promise<number[][]> {
  return getWorkspaceCanvas(page).evaluate(
    (node, { size: documentSize, points: samplePoints, side: patchSide }) => {
      const canvas = node as HTMLCanvasElement;
      const ctx = canvas.getContext('2d');
      if (!ctx || !canvas.width || !canvas.height) throw new Error('Workspace canvas unavailable');
      return samplePoints.map(({ fx, fy }) => {
        const x = Math.floor(((1000 + patchSide * fx) * canvas.width) / documentSize.width);
        const y = Math.floor(((1000 + patchSide * fy) * canvas.height) / documentSize.height);
        return [...ctx.getImageData(x, y, 1, 1).data];
      });
    },
    { size, points, side }
  );
}

function difference(a: number[][], b: number[][]): number {
  return a.reduce((sum, pixel, i) => sum + pixel.reduce((n, channel, c) => n + Math.abs(channel - b[i][c]), 0), 0);
}

test('12 MP photo Patch preview, commit, undo and redo', async ({ page }, info) => {
  test.skip(process.env[PATCH_PHOTO_POC_ENV] !== '1', 'Opt-in 12 MP qualification');
  test.setTimeout(PATCH_PHOTO_POC_TEST_TIMEOUT_MS);
  const jpeg = await makePhoto(path.join(info.config.rootDir, 'fixtures/landscape-photo.jpg'), size);
  const file = info.outputPath('patch-source.jpg');
  await writeFile(file, jpeg);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await acceptDiscardPromptIfPresent(page);
  await (await chooser).setFiles(file);
  await expect.poll(() => readWorkspaceDocumentSize(page, 'Patch photo POC'), { timeout: 90_000 }).toEqual(size);
  await page.getByTestId('layers-convert-background-button').click();
  await expect(page.getByTestId('layers-convert-background-button')).toHaveCount(0, { timeout: 90_000 });
  const canvas = getWorkspaceCanvas(page);
  const box = await canvas.boundingBox();
  if (!box) throw new Error('Workspace canvas has no bounds');
  const rows = page.getByRole('listitem', { name: 'Click to go back to this state' });

  for (const side of [256, 512]) {
    const before = await samplePatch(page, side);
    await clickToolButton(page, 'rectangular-selection');
    await drawLineFromDocument(page, box, 1000, 1000, 1000 + side, 1000 + side, { steps: 8 }, size);
    await openToolFlyout(page, 'spot-healing');
    await selectFromFlyout(page, { toolName: 'patch', label: 'Patch Tool' });
    const count = await rows.count();
    const start = documentToCanvasOffset(box, 1000 + side / 2, 1000 + side / 2, size);
    const end = documentToCanvasOffset(box, 1600 + side / 2, 1100 + side / 2, size);
    await page.mouse.move(box.x + start.x, box.y + start.y);
    await page.mouse.down();
    try {
      await page.mouse.move(box.x + end.x, box.y + end.y, { steps: 4 });
      await expect
        .poll(async () => difference(before, await samplePatch(page, side)), { timeout: 90_000 })
        .toBeGreaterThan(12);
    } finally {
      await page.mouse.up();
    }
    await expect(rows).toHaveCount(count + 1, { timeout: 90_000 });
    let after: number[][] = [];
    await expect
      .poll(
        async () => {
          after = await samplePatch(page, side);
          return difference(before, after);
        },
        { timeout: 90_000 }
      )
      .toBeGreaterThan(12);
    await getUndoButton(page).click();
    await expect
      .poll(async () => difference(before, await samplePatch(page, side)), { timeout: 90_000 })
      .toBeLessThanOrEqual(3);
    await getRedoButton(page).click();
    await expect
      .poll(async () => difference(after, await samplePatch(page, side)), { timeout: 90_000 })
      .toBeLessThanOrEqual(3);
    await getUndoButton(page).click();
    await expect
      .poll(async () => difference(before, await samplePatch(page, side)), { timeout: 90_000 })
      .toBeLessThanOrEqual(3);
  }
  info.annotations.push({
    type: 'qualification',
    description: '12 MP JPEG, 256 and 512 px selections; no browser RSS or cap claim',
  });
});
