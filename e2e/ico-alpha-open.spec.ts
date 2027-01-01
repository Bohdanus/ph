import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from './fixtures/extended-test';
import { icoFixture } from '../src/contexts/__tests__/fixtures/ico-dib-fixtures.ts';
import { fillSaveDialog, openSaveDialog, submitSaveDialogForDownload } from './export/helpers';
import { getWorkspaceCanvas, readWorkspaceDocumentSize } from './helpers/canvas-helpers';
import { expectNoDiscardPrompt } from './helpers/discard-prompt';

// PEWORK-1886: a 32-bpp BI_RGB icon, the usual kind, opened with its transparency dropped.
// The fixtures' source pattern (see the fixtures file); sips carries it only in the XOR alpha bytes.
const isHole = (x: number, y: number, edge: number) => (x + 2 * y) % 5 === 0 || (x === edge - 1 && y < 3);
const colourAt = (x: number, y: number) => [(37 * x + 11) & 255, (53 * y + 7) & 255, (x * y + 101) & 255];

async function openFile(page: Page, name: string, mimeType: string, buffer: Buffer, edge: number) {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await expectNoDiscardPrompt(page);
  await (await chooser).setFiles({ name, mimeType, buffer });
  await expect.poll(() => readWorkspaceDocumentSize(page, `open ${name}`)).toEqual({ width: edge, height: edge });
}

/** Every pixel's alpha, and the colour of the visible ones: a canvas keeps no colour under alpha 0. */
async function expectPattern(page: Page, edge: number) {
  const rgba = await getWorkspaceCanvas(page).evaluate((node) => {
    const canvas = node as HTMLCanvasElement;
    return Array.from(canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data);
  });
  const got: number[][] = [];
  const want: number[][] = [];
  for (let y = 0; y < edge; y++) {
    for (let x = 0; x < edge; x++) {
      const at = (y * edge + x) * 4;
      got.push(rgba[at + 3] === 0 ? [0] : rgba.slice(at, at + 4));
      want.push(isHole(x, y, edge) ? [0] : [...colourAt(x, y), 255]);
    }
  }
  expect(got).toEqual(want);
}

for (const { fixture, edge } of [
  { fixture: 'sips-16x16', edge: 16 },
  { fixture: 'sips-32x32', edge: 32 },
] as const) {
  test(`a ${edge} px 32-bit icon keeps its transparency through open, PNG export and reopen`, async ({
    page,
  }, testInfo) => {
    await openFile(page, `icon-${edge}.ico`, 'image/x-icon', Buffer.from(icoFixture(fixture)), edge);
    await expectPattern(page, edge);

    await openSaveDialog(page);
    await fillSaveDialog(page, 'icon', 'PNG');
    const download = await submitSaveDialogForDownload(page, {
      label: 'PNG',
      extension: '.png',
      verification: 'browser-pixels',
    });
    const file = testInfo.outputPath(`icon-${edge}.png`);
    await download.saveAs(file);

    await openFile(page, `icon-${edge}.png`, 'image/png', await readFile(file), edge);
    await expectPattern(page, edge);
  });
}
