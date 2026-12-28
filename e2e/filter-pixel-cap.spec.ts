import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { getWorkspaceCanvas, readWorkspaceDocumentSize } from './helpers/canvas-helpers';
import { expectNoDiscardPrompt } from './helpers/discard-prompt';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { navigateAndSelectInFlyout, openToolFlyout } from './helpers/toolbar-helpers';

import { newestOf } from './helpers/history-helpers';
/**
 * PEWORK-264: Invert, Curves and the Filter Gallery take a whole layer of up to 25,000,000 pixels
 * (`MAX_RASTER_FILTER_PIXELS`), which covers the 24 MP camera photos that 16,777,216 refused. A
 * selection keeps its own, smaller, bound: the mask is built next to the raster and kept in history.
 *
 * Each case makes a New Image whose Background is mid-grey, so the result of every command is a
 * known value on every pixel, then reads a 5 x 5 grid of the composite (corners, edges, centre)
 * through the workspace canvas's 2D context. A grid, not every pixel: at 24 MP a full readback is
 * 96 MB and the point here is that the whole raster was processed, which a grid reaching all four
 * corners proves for a command that treats every pixel alike. Exact per-pixel behaviour of the
 * kernels is pinned by their own unit tests.
 *
 * What this spec records beyond pass or fail is on the test's annotations: the wall-clock time of
 * each Apply and of its Undo and Redo, and the JS heap, in MiB, from `performance.memory`.
 */
const MOD = 'Control';
const GREY = '#808080';
/** What `GREY` composites to. */
const GREY_VALUE = 128;
/** 255 - `GREY_VALUE`. */
const INVERTED_VALUE = 127;
const GRID = [0, 0.25, 0.5, 0.75, 1] as const;

type Rgba = readonly [number, number, number, number];
type Size = Readonly<{ width: number; height: number }>;

const historyRows = (page: Page) => page.getByRole('listitem', { name: 'Click to go back to this state' });
const footerStatus = (page: Page) => page.getByTestId('footer-command-status');

async function settledHistoryCount(page: Page): Promise<number> {
  let previous = -1;
  await expect
    .poll(
      async () => {
        const current = await historyRows(page).count();
        const stable = current === previous;
        previous = current;
        return stable;
      },
      { message: 'the History panel settles', intervals: [750], timeout: 30_000 }
    )
    .toBe(true);
  return previous;
}

/** Writes `hex` into the New Image background colour input, which React only accepts through the native setter. */
async function setBackgroundColor(page: Page, hex: string): Promise<void> {
  const input = page.getByTestId('new-image-background-color-input');
  await expect(input).toBeVisible();
  await input.evaluate((node, value) => {
    const element = node as HTMLInputElement;
    const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value');
    if (!descriptor?.set) throw new Error('native value setter not found on HTMLInputElement.prototype');
    descriptor.set.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
  }, hex);
  await expect(input).toHaveValue(hex);
}

/** A New Image of `size` with a mid-grey Background, open in a fresh page. */
async function newGreyImage(page: Page, size: Size): Promise<void> {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-new-button').click();
  await expectNoDiscardPrompt(page);
  await expect(page.getByTestId('new-image-dialog')).toBeVisible();
  await page.getByTestId('new-image-width-input').fill(String(size.width));
  await page.getByTestId('new-image-height-input').fill(String(size.height));
  await setBackgroundColor(page, GREY);
  await page.getByTestId('new-image-dialog-submit-button').click();
  await expect(page.getByTestId('new-image-dialog')).toHaveCount(0);
  await expect(page.getByTestId('footer-dimensions')).toContainText(`${size.width} × ${size.height} px`);
  await expect.poll(() => readWorkspaceDocumentSize(page, 'new image')).toEqual(size);
}

/** The composite at a 5 x 5 grid of document pixels, row by row, from the workspace canvas's own pixels. */
async function sampleGrid(page: Page, size: Size): Promise<Rgba[]> {
  const samples = await getWorkspaceCanvas(page).evaluate(
    (node, { width, height, grid }) => {
      const canvas = node as HTMLCanvasElement;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('workspace compositor has no 2D context');
      const scaleX = canvas.width / width;
      const scaleY = canvas.height / height;
      const rows: number[][] = [];
      for (const fy of grid) {
        for (const fx of grid) {
          const x = Math.floor(fx * (width - 1));
          const y = Math.floor(fy * (height - 1));
          const px = Math.min(canvas.width - 1, Math.floor((x + 0.5) * scaleX));
          const py = Math.min(canvas.height - 1, Math.floor((y + 0.5) * scaleY));
          rows.push([...context.getImageData(px, py, 1, 1).data]);
        }
      }
      return rows;
    },
    { width: size.width, height: size.height, grid: [...GRID] }
  );
  return samples.map(([r, g, b, a]) => [r ?? 0, g ?? 0, b ?? 0, a ?? 0] as const);
}

const everyPixel = (value: number): Rgba[] =>
  Array.from({ length: GRID.length ** 2 }, () => [value, value, value, 255]);

/** Waits until the grid is `expected`. */
async function expectGrid(page: Page, size: Size, expected: readonly Rgba[], message: string): Promise<void> {
  await expect.poll(() => sampleGrid(page, size), { message, timeout: 120_000, intervals: [1000] }).toEqual(expected);
}

/** The page's JS heap in MiB, or null where `performance.memory` is not offered. */
const heapMiB = (page: Page): Promise<number | null> =>
  page.evaluate(() => {
    const memory = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
    return memory ? Math.round(memory.usedJSHeapSize / 1048576) : null;
  });

type Command = 'Ctrl+I' | 'Filter Gallery' | 'Curves';

async function runCommand(page: Page, command: Command): Promise<RegExp> {
  switch (command) {
    case 'Ctrl+I': {
      await page.keyboard.press(`${MOD}+i`);
      return /invert/i;
    }
    case 'Filter Gallery': {
      await page.getByTestId('header-filter-menu-button').click();
      await page.getByTestId('filter-menu-filter-gallery-button').click();
      await expect(page.getByTestId('filter-gallery-panel')).toBeVisible();
      await page.getByTestId('filter-gallery-add-adjustment.invert').click();
      await page.getByTestId('filter-gallery-apply').click();
      await expect(page.getByTestId('filter-gallery-entry')).toHaveCount(0, { timeout: 120_000 });
      return /filter/i;
    }
    case 'Curves': {
      await page.getByTestId('header-image-menu-button').click();
      await page.getByTestId('image-menu-adjustments-button').click();
      await page.getByTestId('image-menu-adjustments-curves-button').click();
      const editor = page.getByTestId('curve-editor');
      await expect(editor).toBeVisible();
      // A click on empty plot space adds a knot there: input 50% to output 70%, a midtone lift.
      const plot = await editor.boundingBox();
      if (!plot) throw new Error('The curve editor has no box');
      await page.mouse.click(plot.x + plot.width * 0.5, plot.y + plot.height * 0.3);
      await expect(page.getByTestId('curve-knot')).toHaveCount(3);
      await page.getByTestId('curves-apply').click();
      return /curves/i;
    }
  }
}

function note(testInfo: TestInfo, type: string, description: string): void {
  testInfo.annotations.push({ type, description });
}

test.describe('a layer of up to 25 million pixels is filtered whole', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 5 });

  // The Filter Gallery's Invert is GPU-only (PEWORK-1027, ADR 0011 D3): a layer with a side over the GPU's
  // MAX_TEXTURE_SIZE is refused, not sliced and not sent to the CPU. The hosted Linux and Windows runners' software
  // GL reports 8192, so the wide case keeps its 25 MP and its thin shape but not a side past 8192. (It was
  // 10000 x 2500, which CI used to filter on the CPU fallback that no longer exists.)
  const CASES: readonly [string, Size, Command][] = [
    ['24 MP (6000 x 4000)', { width: 6000, height: 4000 }, 'Ctrl+I'],
    ['24 MP (6000 x 4000)', { width: 6000, height: 4000 }, 'Filter Gallery'],
    ['24 MP (6000 x 4000)', { width: 6000, height: 4000 }, 'Curves'],
    ['exactly 25 MP (5000 x 5000)', { width: 5000, height: 5000 }, 'Ctrl+I'],
    ['exactly 25 MP, wide and thin (8000 x 3125)', { width: 8000, height: 3125 }, 'Filter Gallery'],
  ];

  for (const [label, size, command] of CASES) {
    test(`${command} on a ${label} Background applies, undoes and redoes`, async ({ page }, testInfo) => {
      await newGreyImage(page, size);
      await expectGrid(page, size, everyPixel(GREY_VALUE), 'the New Image is mid-grey');
      const before = await settledHistoryCount(page);
      const heapBefore = await heapMiB(page);

      const startedAt = Date.now();
      const historyLabel = await runCommand(page, command);
      await expect(historyRows(page)).toHaveCount(before + 1, { timeout: 120_000 });
      await expect(newestOf(historyRows(page))).toContainText(historyLabel);
      await expect(footerStatus(page), 'no reason is shown').toHaveCount(0);

      const edited = await sampleGrid(page, size);
      const applyMs = Date.now() - startedAt;
      if (command === 'Curves') {
        // The midtone lift brightens grey, the same on every pixel; which value is the curve's business.
        const first = edited[0]!;
        expect(first[0], 'the lift brightened the grey').toBeGreaterThan(GREY_VALUE);
        expect(edited, 'every sampled pixel took the same value').toEqual(edited.map(() => first));
      } else {
        expect(edited, 'every sampled pixel, corners included, is inverted').toEqual(everyPixel(INVERTED_VALUE));
      }
      const heapAfterApply = await heapMiB(page);

      const undoStartedAt = Date.now();
      await page.keyboard.press(`${MOD}+z`);
      await expectGrid(page, size, everyPixel(GREY_VALUE), 'undo restores the grey');
      const undoMs = Date.now() - undoStartedAt;

      const redoStartedAt = Date.now();
      await page.keyboard.press(`${MOD}+Shift+z`);
      await expectGrid(page, size, edited, 'redo restores the edit');
      const redoMs = Date.now() - redoStartedAt;
      await expect(historyRows(page)).toHaveCount(before + 1);

      note(
        testInfo,
        'cap-measurement',
        `${command} ${size.width}x${size.height}: apply ${applyMs} ms, undo ${undoMs} ms, redo ${redoMs} ms; JS heap ${heapBefore} -> ${heapAfterApply} MiB`
      );
    });
  }
});

/**
 * `Filter ▸ Blur ▸ Gaussian Blur…` (PEWORK-245) on a 24 MP Background, the card's last acceptance line:
 * the dialog previews and OK commits through the GPU path, one state, undo and redo exact, with no
 * refusal. The image is uniform grey, which a blur leaves unchanged, so this is about the path, the
 * history and the cost at full size, not about the blur's values: those are compared with the CPU
 * reference byte for byte on a photograph in `filter-gaussian-dialog.spec.ts` and `filter-gaussian-webgl2.spec.ts`.
 */
test.describe('the Gaussian Blur dialog on a layer of 24 million pixels', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 5 });

  test('previews and commits on the GPU path as one state, and undo and redo are exact', async ({ page }, testInfo) => {
    const size = { width: 6000, height: 4000 } as const;
    await newGreyImage(page, size);
    await expectGrid(page, size, everyPixel(GREY_VALUE), 'the New Image is mid-grey');
    const before = await settledHistoryCount(page);

    const openedAt = Date.now();
    await page.getByTestId('header-filter-menu-button').click();
    await page.getByTestId('filter-menu-blur-button').click();
    await page.getByTestId('filter-menu-gaussian-blur-button').click();
    const dialog = page.getByRole('dialog', { name: 'Gaussian Blur' });
    await expect(dialog).toBeVisible();
    await page.getByTestId('filter-dialog-param-radius-input').fill('12');

    // The preview ran on the GPU, and nothing in the dialog refuses.
    await expect
      .poll(
        () =>
          page.evaluate(async () => {
            const url = '/src/tools/filter.ts';
            const module = (await import(/* @vite-ignore */ url)) as { getLastFilterBackend(): string | null };
            return module.getLastFilterBackend();
          }),
        { message: 'the 24 MP preview ran on the GPU', timeout: 120_000, intervals: [500] }
      )
      .toBe('webgl2');
    const previewMs = Date.now() - openedAt;
    await expect(page.getByTestId('filter-dialog-status')).toHaveCount(0);
    await expect(historyRows(page), 'the preview records no state').toHaveCount(before);

    const okAt = Date.now();
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden({ timeout: 120_000 });
    await expect(historyRows(page)).toHaveCount(before + 1, { timeout: 120_000 });
    await expect(newestOf(historyRows(page))).toContainText('Gaussian Blur');
    await expect(footerStatus(page), 'no reason is shown').toHaveCount(0);
    const okMs = Date.now() - okAt;
    await expectGrid(page, size, everyPixel(GREY_VALUE), 'a blur leaves a uniform grey as it was');

    const undoAt = Date.now();
    await page.keyboard.press(`${MOD}+z`);
    await expect(historyRows(page)).toHaveCount(before + 1);
    await expectGrid(page, size, everyPixel(GREY_VALUE), 'undo restores the grey');
    await page.keyboard.press(`${MOD}+Shift+z`);
    await expectGrid(page, size, everyPixel(GREY_VALUE), 'redo restores the blur');
    const undoRedoMs = Date.now() - undoAt;

    note(
      testInfo,
      'cap-measurement',
      `Gaussian Blur dialog 6000x4000 radius 12: open to GPU preview ${previewMs} ms, OK ${okMs} ms, undo and redo ${undoRedoMs} ms`
    );
  });
});

test.describe('what is still refused', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS * 3 });

  test('a layer one row past 25 million pixels names the new limit and its size, and records nothing', async ({
    page,
  }) => {
    // 5001 x 5000 = 25,005,000, the smallest New Image past the limit with whole-number sides that are nearly square.
    await newGreyImage(page, { width: 5001, height: 5000 });
    const before = await settledHistoryCount(page);

    const limitText = /works on layers up to 25\D?000\D?000 pixels\. This layer has 25\D?005\D?000 pixels\./;
    await page.keyboard.press(`${MOD}+i`);
    await expect(footerStatus(page)).toHaveAttribute('data-code', 'over-pixel-limit');
    await expect(footerStatus(page)).toHaveText(new RegExp(`^Invert ${limitText.source}$`));

    await page.getByTestId('header-filter-menu-button').click();
    await page.getByTestId('filter-menu-filter-gallery-button').click();
    await expect(page.getByTestId('raster-command-notice')).toHaveAttribute('data-code', 'over-pixel-limit');
    await expect(page.getByTestId('raster-command-notice')).toHaveText(
      new RegExp(`^Filter Gallery ${limitText.source}$`)
    );
    await page.getByTestId('filter-gallery-add-adjustment.invert').click();
    await expect(page.getByTestId('filter-gallery-apply')).toBeDisabled();
    await expect(historyRows(page), 'the refusals record nothing').toHaveCount(before);
    await expectGrid(page, { width: 5001, height: 5000 }, everyPixel(GREY_VALUE), 'no pixel changed');
  });

  test('a selection on a 24 MP layer keeps the selection limit and says how to proceed', async ({ page }) => {
    const size = { width: 6000, height: 4000 };
    await newGreyImage(page, size);
    const box = await getWorkspaceCanvas(page).boundingBox();
    expect(box, 'the workspace canvas is on screen').not.toBeNull();

    await openToolFlyout(page, 'rectangular-selection');
    await navigateAndSelectInFlyout(page, 'rectangular-selection', 'Rectangular Marquee Tool');
    const beforeSelection = await settledHistoryCount(page);
    await page.mouse.move(box!.x + 100, box!.y + 100);
    await page.mouse.down();
    await page.mouse.move(box!.x + 260, box!.y + 220, { steps: 4 });
    await page.mouse.up();
    await expect(historyRows(page).filter({ hasText: /selection/ })).toHaveCount(1, { timeout: 60_000 });
    const before = await settledHistoryCount(page);
    expect(before).toBe(beforeSelection + 1);

    await page.keyboard.press(`${MOD}+i`);
    await expect(footerStatus(page)).toHaveAttribute('data-code', 'selection-over-pixel-limit');
    await expect(footerStatus(page)).toHaveText(
      /^Invert inside a selection works on layers up to 16\D?777\D?216 pixels\. This layer has 24\D?000\D?000 pixels\. Deselect to apply it to the whole layer\.$/
    );
    await expect(historyRows(page), 'the refusal records nothing').toHaveCount(before);
    await expectGrid(page, size, everyPixel(GREY_VALUE), 'no pixel changed');

    // Deselecting is the way out the message names, and it works: the same layer then inverts whole.
    await page.keyboard.press(`${MOD}+d`);
    // Deselecting is itself a History state, labelled like the selection it clears.
    await expect(historyRows(page)).toHaveCount(before + 1, { timeout: 60_000 });
    await page.keyboard.press(`${MOD}+i`);
    await expectGrid(page, size, everyPixel(INVERTED_VALUE), 'the whole layer inverts once nothing is selected');
  });
});
