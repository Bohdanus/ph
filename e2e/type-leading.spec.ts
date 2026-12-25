import sharp from 'sharp';
import { expect, type Page, test } from './fixtures/extended-test';
import { documentToCanvasOffset, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton, withBarMore } from './helpers/toolbar-helpers';

/**
 * PEWORK-1319: a fixed leading is a baseline-to-baseline distance that the type size does not change.
 * Read from real canvas rows and from the in-place editor's own line boxes.
 */

const CLICK = { x: 400, y: 300 };
const DOCUMENT_WIDTH = 800;
/** Larger than the ink of either size used here, so the editor has to lift its text to line up. */
const LEADING = 90;

const overlay = (page: Page) => page.locator('#text-edit-overlay');
const historyRows = (page: Page) => page.getByTitle('Click to go back to this state');
const leadingField = (page: Page) => page.locator('#leading-input');

async function pagePoint(page: Page, { x, y }: { x: number; y: number }) {
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('type-leading: the workspace canvas has no box');
  const offset = documentToCanvasOffset(box, x, y);
  return { x: box.x + offset.x, y: box.y + offset.y };
}

async function setField(page: Page, selector: string, value: string): Promise<void> {
  await withBarMore(page, async () => {
    await page.locator(selector).fill(value);
    await page.locator(selector).press('Enter');
    await expect(page.locator(selector)).toHaveValue(value);
  });
}

async function canvasPixels(page: Page) {
  const url = await getWorkspaceCanvas(page).evaluate((node) => (node as HTMLCanvasElement).toDataURL());
  return await sharp(Buffer.from(url.split(',')[1]!, 'base64'))
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
}

/** The runs of canvas rows that differ from the blank document, in document px, `bottom` exclusive. */
async function inkRows(page: Page, blank: Awaited<ReturnType<typeof canvasPixels>>) {
  const { data, info } = await canvasPixels(page);
  const scale = info.width / DOCUMENT_WIDTH;
  const stride = info.width * info.channels;
  const runs: { top: number; bottom: number }[] = [];
  let top: number | null = null;
  for (let row = 0; row <= info.height; row += 1) {
    const inked =
      row < info.height &&
      !data.subarray(row * stride, (row + 1) * stride).equals(blank.data.subarray(row * stride, (row + 1) * stride));
    if (inked && top === null) top = row;
    if (!inked && top !== null) {
      runs.push({ top: top / scale, bottom: row / scale });
      top = null;
    }
  }
  return runs;
}

/** Where the editor puts the baseline and the left edge of each line's first character, in page px. */
async function editorLines(page: Page) {
  return await overlay(page).evaluate((node) => {
    const style = getComputedStyle(node);
    const context = document.createElement('canvas').getContext('2d')!;
    context.font = `${style.fontSize} ${style.fontFamily}`;
    const ascent = context.measureText('').fontBoundingBoxAscent;
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const lines: { baseline: number; left: number; middle: number }[] = [];
    let atStart = true;
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const value = text.textContent ?? '';
      for (let index = 0; index < value.length; index += 1) {
        if (value[index] === '\n') {
          atStart = true;
          continue;
        }
        if (!atStart) continue;
        range.setStart(text, index);
        range.setEnd(text, index + 1);
        const { top, left, height } = range.getBoundingClientRect();
        lines.push({ baseline: top + ascent, left, middle: top + height / 2 });
        atStart = false;
      }
    }
    return lines;
  });
}

async function placeTwoLines(page: Page): Promise<void> {
  const at = await pagePoint(page, CLICK);
  await page.mouse.click(at.x, at.y);
  await expect(overlay(page)).toBeFocused();
  await page.keyboard.type('HHHH');
  await page.keyboard.press('Enter');
  await page.keyboard.type('HHHH');
}

/**
 * Presses in the open editor and waits for the caret move to be announced. The editor caches the caret
 * from `selectionchange`, and a keystroke sent in the same instant can arrive ahead of it.
 */
async function pressInEditor(page: Page, x: number, y: number): Promise<void> {
  await page.evaluate(() => {
    delete document.body.dataset.caretMoved;
    document.addEventListener('selectionchange', () => (document.body.dataset.caretMoved = 'true'), { once: true });
  });
  await page.mouse.click(x, y);
  await expect(page.locator('body')).toHaveAttribute('data-caret-moved', 'true');
}

/** Commits, and waits for the canvas to be repainted with the layer on it. */
async function commit(page: Page): Promise<void> {
  const canvas = getWorkspaceCanvas(page);
  const cursor = await canvas.getAttribute('data-presentation-paint-cursor');
  await page.getByRole('button', { name: 'Commit', exact: true }).click();
  await expect(overlay(page)).toHaveCount(0);
  await expect.poll(() => canvas.getAttribute('data-presentation-paint-cursor')).not.toBe(cursor);
}

/** The editor's baselines sit on the committed ones: an `H` rests on its baseline. */
async function expectEditorOnRows(page: Page, rows: { bottom: number }[]): Promise<void> {
  const lines = await editorLines(page);
  expect(lines).toHaveLength(rows.length);
  for (const [index, line] of lines.entries()) {
    const expected = await pagePoint(page, { x: 0, y: rows[index]!.bottom });
    expect(Math.abs(line.baseline - expected.y), `line ${index + 1} of the editor`).toBeLessThanOrEqual(2);
  }
}

test.describe('Type: fixed leading', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await clickToolButton(page, 'text');
    await setField(page, '#font-size-input', '40');
  });

  test('the baselines stay where the leading puts them when a committed layer changes size', async ({ page }) => {
    const blank = await canvasPixels(page);
    await placeTwoLines(page);
    await setField(page, '#leading-input', String(LEADING));
    await withBarMore(page, () => expect(page.locator('#line-height-slider')).toBeDisabled());
    const historyBefore = await historyRows(page).count();
    const draft = await editorLines(page);
    await commit(page);
    await expect(historyRows(page)).toHaveCount(historyBefore + 1);

    const large = await inkRows(page, blank);
    expect(large).toHaveLength(2);
    expect(Math.abs(large[1]!.bottom - large[0]!.bottom - LEADING)).toBeLessThanOrEqual(1);
    for (const [index, line] of draft.entries()) {
      const expected = await pagePoint(page, { x: 0, y: large[index]!.bottom });
      expect(Math.abs(line.baseline - expected.y), `line ${index + 1} of the draft`).toBeLessThanOrEqual(2);
    }

    const at = await pagePoint(page, CLICK);
    await page.mouse.click(at.x, at.y);
    await expect(overlay(page)).toBeFocused();
    await withBarMore(page, () => expect(leadingField(page)).toHaveValue(String(LEADING)));
    await expectEditorOnRows(page, large);

    // A press on the second line's first character puts the caret there.
    const second = (await editorLines(page))[1]!;
    await pressInEditor(page, second.left + 1, second.middle);
    await page.keyboard.type('I');
    await expect.poll(() => overlay(page).evaluate((node) => node.textContent)).toBe('HHHH\nIHHHH');
    await page.keyboard.press('Backspace');

    await setField(page, '#font-size-input', '20');
    await withBarMore(page, () => expect(leadingField(page)).toHaveValue(String(LEADING)));
    await commit(page);
    await expect(historyRows(page)).toHaveCount(historyBefore + 2);

    const small = await inkRows(page, blank);
    expect(small).toHaveLength(2);
    expect(small[0]!.bottom - small[0]!.top).toBeLessThan((large[0]!.bottom - large[0]!.top) * 0.6);
    expect(Math.abs(small[1]!.bottom - small[0]!.bottom - LEADING)).toBeLessThanOrEqual(1);
  });

  test('a leading under the ascent overlaps the lines without cropping the last one', async ({ page }) => {
    const blank = await canvasPixels(page);
    const step = 10;
    await placeTwoLines(page);
    await setField(page, '#leading-input', String(LEADING));
    await commit(page);
    const apart = await inkRows(page, blank);
    const capHeight = apart[0]!.bottom - apart[0]!.top;

    const at = await pagePoint(page, CLICK);
    await page.mouse.click(at.x, at.y);
    await expect(overlay(page)).toBeFocused();
    await setField(page, '#leading-input', String(step));
    await commit(page);

    const together = await inkRows(page, blank);
    expect(together).toHaveLength(1);
    expect(Math.abs(together[0]!.bottom - together[0]!.top - (capHeight + step))).toBeLessThanOrEqual(1.5);
  });
});
