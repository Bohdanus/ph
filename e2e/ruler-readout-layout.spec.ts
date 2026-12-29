import { expect, test, type Page } from './fixtures/extended-test';
import { acceptDiscardPrompt } from './helpers/discard-prompt';
import { RULER_READOUT_LAYOUT_TEST_TIMEOUT_MS } from './helpers/timeouts';

type Size = { width: number; height: number };
type Rect = { x: number; y: number; width: number; height: number };
type ReadoutSnapshot = {
  boxes: Array<{
    id: string;
    label: Rect | null;
    output: Rect | null;
    overflowed: boolean;
  }>;
  clear: Rect | null;
  more: Rect | null;
  moreOpen: boolean | null;
  textOverflows: string[];
  visible: string[];
  values: Record<string, string>;
};

const READOUT_IDS = ['ruler-x', 'ruler-y', 'ruler-w', 'ruler-h', 'ruler-a', 'ruler-d1', 'ruler-d2'];

const snapshotReadouts = async (page: Page): Promise<ReadoutSnapshot> =>
  page.evaluate((ids) => {
    const toolbar = document.querySelector<HTMLElement>('[aria-label="ruler tool options"]');
    if (!toolbar) throw new Error('Ruler options toolbar is missing');
    const rect = (element: Element | null): Rect | null => {
      if (!element) return null;
      const bounds = element.getBoundingClientRect();
      return {
        x: Math.round(bounds.x * 2) / 2,
        y: Math.round(bounds.y * 2) / 2,
        width: Math.round(bounds.width * 2) / 2,
        height: Math.round(bounds.height * 2) / 2,
      };
    };

    const boxes = ids.map((id) => {
      const output = document.getElementById(id);
      const label = output?.closest('label') ?? null;
      return {
        id,
        label: rect(label),
        output: rect(output),
        overflowed: label?.hasAttribute('data-bar-overflow') ?? false,
      };
    });
    const clear = document.getElementById('ruler-clear');
    const more = toolbar.querySelector<HTMLButtonElement>('button[aria-label="More options"]');
    const values = Object.fromEntries(ids.map((id) => [id, document.getElementById(id)?.textContent?.trim() ?? '']));
    const textOverflows = ids.flatMap((id) => {
      const output = document.getElementById(id);
      if (!output || output.getBoundingClientRect().width === 0) return [];
      const range = document.createRange();
      range.selectNodeContents(output);
      const textWidth = range.getBoundingClientRect().width;
      const style = getComputedStyle(output);
      const padding = Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight);
      const contentWidth = output.clientWidth - padding;
      return textWidth > contentWidth + 0.5
        ? [
            `${id} ${JSON.stringify(output.textContent?.trim() ?? '')}: ${textWidth.toFixed(2)}px text in ${contentWidth.toFixed(2)}px`,
          ]
        : [];
    });
    const visible = ids.filter((id) => {
      const output = document.getElementById(id);
      return !!output && output.getBoundingClientRect().width > 0 && getComputedStyle(output).display !== 'none';
    });

    return {
      boxes,
      clear: rect(clear),
      more: rect(more),
      moreOpen: more ? more.getAttribute('aria-expanded') === 'true' : null,
      textOverflows,
      visible,
      values,
    };
  }, READOUT_IDS);

const expectStableGeometry = (expected: ReadoutSnapshot, actual: ReadoutSnapshot, sample: number) => {
  expect(actual.boxes, `Ruler readout boxes should stay fixed at drag sample ${sample}`).toEqual(expected.boxes);
  expect(actual.clear, `Clear should stay fixed at drag sample ${sample}`).toEqual(expected.clear);
  expect(actual.more, `More should stay fixed at drag sample ${sample}`).toEqual(expected.more);
  expect(actual.moreOpen, `More membership should not open a panel at drag sample ${sample}`).toBe(expected.moreOpen);
  expect(actual.textOverflows, `Ruler text should remain readable at drag sample ${sample}`).toEqual([]);
  expect(actual.visible, `Ruler readout visibility should stay fixed at drag sample ${sample}`).toEqual(
    expected.visible
  );
};

const createDocument = async (page: Page, size: Size, discard = false) => {
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-new-button').click();
  if (discard) await acceptDiscardPrompt(page);
  await expect(page.getByTestId('new-image-dialog')).toBeVisible();
  await page.getByTestId('new-image-width-input').fill(String(size.width));
  await page.getByTestId('new-image-height-input').fill(String(size.height));
  await page.getByTestId('new-image-dialog-submit-button').click();
  await expect(page.getByTestId('new-image-dialog')).toHaveCount(0);
  await expect(page.getByTestId('workspace-canvas')).toBeVisible();
};

const selectRuler = async (page: Page) => {
  const readout = page.getByTestId('ruler-d1');
  if (await readout.isVisible()) return;

  const eyedropper = page.getByRole('button', { name: 'Eyedropper Tool' });
  await expect(eyedropper).toBeVisible();
  await eyedropper.click({ button: 'right' });
  await expect(eyedropper).toHaveAttribute('aria-expanded', 'true');
  const ruler = page.getByRole('menuitemradio', { name: 'Ruler Tool' });
  await expect(ruler).toBeVisible();
  await ruler.click();
  await expect(readout).toBeVisible();
};

const traceAndAssertStable = async (
  page: Page,
  start: { x: number; y: number },
  end: { x: number; y: number },
  baseline: ReadoutSnapshot
) => {
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  let samples = 0;
  let finalDuringDrag = baseline;
  for (let step = 1; step <= 32; step += 1) {
    const ratio = step / 32;
    await page.mouse.move(start.x + (end.x - start.x) * ratio, start.y + (end.y - start.y) * ratio, { steps: 1 });
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => {
            resolve();
          });
        })
    );
    const snapshot = await snapshotReadouts(page);
    expectStableGeometry(baseline, snapshot, step);
    finalDuringDrag = snapshot;
    samples += 1;
  }
  await page.mouse.up();
  expect(samples).toBe(32);
  return finalDuringDrag;
};

test.describe('Ruler readout layout', () => {
  test('keeps the readouts and Clear fixed through long, signed measurements on desktop canvases', async ({ page }) => {
    test.setTimeout(RULER_READOUT_LAYOUT_TEST_TIMEOUT_MS);
    await page.setViewportSize({ width: 1024, height: 900 });
    await page.goto('/');
    await expect(page.getByTestId('workspace-canvas')).toBeVisible();

    const sizes = [
      { width: 4000, height: 3000 },
      { width: 10000, height: 2500 },
    ];
    for (const [index, size] of sizes.entries()) {
      await createDocument(page, size, index > 0);
      await selectRuler(page);
      const canvas = page.getByTestId('workspace-canvas');
      const bounds = await canvas.boundingBox();
      expect(bounds, `the ${size.width}x${size.height} canvas should be available for a native drag`).not.toBeNull();
      const baseline = await snapshotReadouts(page);
      const first = { x: bounds!.x + bounds!.width * 0.01, y: bounds!.y + bounds!.height * 0.01 };
      const last = { x: bounds!.x + bounds!.width * 0.99, y: bounds!.y + bounds!.height * 0.99 };

      const forward = await traceAndAssertStable(page, first, last, baseline);
      expect(forward.values['ruler-d1']).toMatch(size.width >= 10000 ? /^\d{5} px$/ : /^\d{4} px$/);
      expect(forward.values['ruler-w']).not.toBe('');
      expect(await page.getByTestId('ruler-clear').isVisible()).toBe(true);

      const clear = page.getByTestId('ruler-clear');
      if (await clear.isEnabled()) await clear.click();
      await expect(page.getByTestId('ruler-d1')).toHaveText('');
      const cleared = await snapshotReadouts(page);
      const reverse = await traceAndAssertStable(page, last, first, cleared);
      expect(reverse.values['ruler-a']).toMatch(/^-/);
      expect(reverse.values['ruler-d1']).toMatch(size.width >= 10000 ? /^\d{5} px$/ : /^\d{4} px$/);
    }
  });
});
