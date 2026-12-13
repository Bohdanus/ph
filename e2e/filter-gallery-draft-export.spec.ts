import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from './fixtures/extended-test';
import { loadImageData } from './helpers/canvas-helpers';
import { fillSaveDialog, prepareExportDownloadDirectory, submitSaveDialogForDownload } from './export/helpers';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import {
  A_POINT,
  B_POINT,
  CYAN,
  MOD,
  RED,
  SIZE,
  YELLOW,
  apply,
  buildTwoLayers,
  entries,
  expectLayers,
  historyRows,
  previewInvertOnA,
  readPoints,
  settledHistoryCount,
  twoLayers,
} from './helpers/filter-gallery-layers';

/**
 * PEWORK-262: exporting while a Filter Gallery draft shows exports the document without it.
 *
 * Every export entry point flushes pending previews with an unscoped `commitDirtyTool()` before it
 * reads the layers, which records a Brightness/Contrast preview as a history state and exports it
 * (the control below). A gallery draft is not one of those previews: only Apply commits it
 * (PEWORK-240). Photoshop's gallery is modal and blocks export, so the closest match is to export
 * the document as it is without the draft, record nothing, and leave the draft previewing, so the
 * user can still Apply or Cancel it.
 *
 * The document is the shared two-layer one (`helpers/filter-gallery-layers.ts`): cyan A over the
 * left half and yellow B over the right half of the split red/blue PNG, with an Invert draft on A.
 */

const PNG = { label: 'PNG', extension: '.png', verification: 'browser-pixels' } as const;
const PHONE = { width: 390, height: 844 };
const filterRows = (page: Page) => historyRows(page).filter({ hasText: /filter/i });

/** The export entry points: each opens the Save dialog. The two mobile ones are used at a phone width. */
const ENTRY_POINTS: readonly (readonly [string, (page: Page) => Promise<void>, boolean])[] = [
  [
    'File > Save (desktop header)',
    async (page) => {
      await page.getByTestId('header-file-menu-button').click();
      await page.getByTestId('header-file-save-button').click();
    },
    false,
  ],
  ['Ctrl+S (keyboard shortcut)', (page) => page.keyboard.press(`${MOD}+s`), false],
  ['the mobile header’s Export button', (page) => page.getByTestId('mobile-export-button').click(), true],
  [
    'Save in the mobile menu',
    async (page) => {
      await page.getByTestId('mobile-menu-button').click();
      await page.getByTestId('mobile-menu-save-button').click();
    },
    true,
  ],
];

/** Exports the document as a PNG through `openSave`, and returns the exported RGB at A's and B's points. */
async function exportPng(page: Page, openSave: (page: Page) => Promise<void>, onPhone: boolean, name: string) {
  const desktop = page.viewportSize();
  if (onPhone) await page.setViewportSize(PHONE);
  await openSave(page);
  await expect(page.getByTestId('save-dialog')).toBeVisible();
  await fillSaveDialog(page, name, PNG.label);
  const download = await submitSaveDialogForDownload(page, PNG);
  const file = await readFile((await download.path())!);
  if (onPhone && desktop) await page.setViewportSize(desktop);
  const image = await loadImageData(file);
  expect({ width: image.width, height: image.height }, 'the export is the document at its own size').toEqual(SIZE);
  const at = (point: { x: number; y: number }) => {
    const index = (point.y * image.width + point.x) * 4;
    return [...image.data.subarray(index, index + 3)];
  };
  return { a: at(A_POINT), b: at(B_POINT) };
}

test.describe('Export with a Filter Gallery draft showing', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 2 });

  for (const [label, openSave, onPhone] of ENTRY_POINTS) {
    test(`${label}: exports A’s own pixels, records nothing, and the draft keeps previewing`, async ({
      page,
    }, testInfo) => {
      await prepareExportDownloadDirectory(testInfo);
      const { before } = await twoLayers(page, testInfo);
      await previewInvertOnA(page);

      const exported = await exportPng(page, openSave, onPhone, 'gallery-draft');

      expect(exported, 'the file holds A’s own cyan, not the draft’s red').toEqual({ a: [...CYAN], b: [...YELLOW] });
      await expect(historyRows(page), 'History is unchanged').toHaveCount(before);
      await expect(filterRows(page), 'no filter state').toHaveCount(0);
      await expectLayers(page, { a: RED, b: YELLOW }, 'the draft still previews on A');
      await expect(entries(page), 'the stack is kept').toHaveCount(1);

      // It is still a live draft: Apply commits it as the one filter state.
      await expect(apply(page)).toBeEnabled();
      await apply(page).click();
      await expect(historyRows(page), 'Apply records the filter').toHaveCount(before + 1);
      await expect(filterRows(page)).toHaveCount(1);
      await expectLayers(page, { a: RED, b: YELLOW }, 'A holds the applied filter');
    });
  }

  test('control: File > Save still commits and exports a Brightness/Contrast preview, as before', async ({
    page,
  }, testInfo) => {
    await prepareExportDownloadDirectory(testInfo);
    await buildTwoLayers(page, testInfo);
    await page.getByTestId('header-image-menu-button').click();
    await page.getByTestId('image-menu-adjustments-button').click();
    await page.getByTestId('image-menu-adjustments-brightness-contrast-button').click();
    const brightness = page.getByRole('slider', { name: /Brightness/ });
    await expect(brightness).toBeVisible();
    const before = await settledHistoryCount(page);

    await brightness.fill('-20');
    await expect(brightness).toHaveValue('-20');
    await expect
      .poll(async () => (await readPoints(page)).a, { message: 'the preview darkens A' })
      .not.toEqual([...CYAN]);
    const previewed = await readPoints(page);
    await expect(historyRows(page), 'a live preview records nothing').toHaveCount(before);

    const exported = await exportPng(page, ENTRY_POINTS[0]![1], false, 'brightness-preview');

    expect(exported, 'the file holds the previewed pixels').toEqual(previewed);
    await expect(historyRows(page), 'the export commits the preview as one state').toHaveCount(before + 1);
  });
});
