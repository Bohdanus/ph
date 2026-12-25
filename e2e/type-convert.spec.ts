import sharp from 'sharp';
import { expect, type Page, test } from './fixtures/extended-test';
import { drawLine, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';
import { DEFAULT_TEST_TIMEOUT_MS } from './helpers/timeouts';
import { clickToolButton, openBarMoreIfPresent, withBarMore } from './helpers/toolbar-helpers';

/**
 * Convert to Point Text and Convert to Paragraph Text, in a real browser with real font metrics: a
 * centred box whose text soft-wraps, so both the line breaks and the point anchor have to be right.
 */

const TEXT = 'The quick brown fox jumps over the lazy dog and runs home';
const TO_POINT = 'Convert to Point Text';
const TO_PARAGRAPH = 'Convert to Paragraph Text';

const overlay = (page: Page) => page.locator('#text-edit-overlay');

async function canvasPixels(page: Page): Promise<Buffer> {
  const url = await getWorkspaceCanvas(page).evaluate((node) => (node as HTMLCanvasElement).toDataURL());
  return await sharp(Buffer.from(url.split(',')[1]!, 'base64'))
    .ensureAlpha()
    .raw()
    .toBuffer();
}

function differingPixels(left: Buffer, right: Buffer): number {
  expect(left.length).toBe(right.length);
  let count = 0;
  for (let offset = 0; offset < left.length; offset += 4) {
    if (left.readUInt32LE(offset) !== right.readUInt32LE(offset)) count += 1;
  }
  return count;
}

/** Runs a history-writing action and waits until the canvas has been repainted for it. */
async function repainted(page: Page, action: () => Promise<void>): Promise<void> {
  const canvas = getWorkspaceCanvas(page);
  const cursor = await canvas.getAttribute('data-presentation-paint-cursor');
  await action();
  await expect.poll(() => canvas.getAttribute('data-presentation-paint-cursor')).not.toBe(cursor);
  await expect(canvas).toHaveAttribute('data-presentation-paint-source', /^(legacy|durable)$/);
}

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

/** The conversion sits at the end of the bar, so at this width it can be in the More panel. */
const convert = (page: Page, name: string) => withBarMore(page, () => button(page, name).click());
const expectOffered = (page: Page, name: string) => withBarMore(page, () => expect(button(page, name)).toBeVisible());

/** Drags a paragraph box, types the text into it and centres it. */
async function draftCentredParagraph(page: Page): Promise<void> {
  const box = await getWorkspaceCanvas(page).boundingBox();
  if (!box) throw new Error('type-convert: the workspace canvas has no box');
  await drawLine(page, box, 140, 120, 480, 460, { steps: 10 });
  await expect(overlay(page)).toBeVisible();
  await page.keyboard.type(TEXT);
  await page.locator('#align-select').selectOption('center');
}

/** Where each visible character of the open editor is drawn on the page. */
async function glyphPositions(page: Page) {
  return await overlay(page).evaluate((node) => {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const glyphs: { glyph: string; left: number; top: number }[] = [];
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const value = text.textContent ?? '';
      for (let index = 0; index < value.length; index += 1) {
        if (/\s/.test(value[index]!)) continue;
        range.setStart(text, index);
        range.setEnd(text, index + 1);
        const { left, top } = range.getBoundingClientRect();
        glyphs.push({ glyph: value[index]!, left, top });
      }
    }
    return glyphs;
  });
}

test.describe('Type: converting between point and paragraph text', () => {
  test.describe.configure({ timeout: DEFAULT_TEST_TIMEOUT_MS });

  test.beforeEach(async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(getWorkspaceCanvas(page)).toBeVisible();
    await clickToolButton(page, 'text');
    const fontSize = page.locator('#font-size-input');
    await fontSize.fill('48');
    await fontSize.press('Enter');
  });

  test('a committed layer keeps its canvas pixels through both conversions, undo and redo', async ({ page }) => {
    const blank = await canvasPixels(page);
    await draftCentredParagraph(page);
    await repainted(page, () => button(page, 'Commit').click());
    await expect(overlay(page)).toHaveCount(0);
    const paragraph = await canvasPixels(page);
    expect(differingPixels(paragraph, blank), 'the text drew no ink').toBeGreaterThan(1000);

    await repainted(page, () => convert(page, TO_POINT));
    await expectOffered(page, TO_PARAGRAPH);
    expect(differingPixels(await canvasPixels(page), paragraph), 'paragraph to point moved ink').toBe(0);

    await repainted(page, () => getUndoButton(page).click());
    await expectOffered(page, TO_POINT);
    expect(differingPixels(await canvasPixels(page), paragraph), 'undo').toBe(0);

    await repainted(page, () => getRedoButton(page).click());
    await expectOffered(page, TO_PARAGRAPH);
    expect(differingPixels(await canvasPixels(page), paragraph), 'redo').toBe(0);

    await repainted(page, () => convert(page, TO_PARAGRAPH));
    await expectOffered(page, TO_POINT);
    expect(differingPixels(await canvasPixels(page), paragraph), 'point to paragraph moved ink').toBe(0);
    await expect(page.getByTitle('Drag to reorder')).toHaveCount(2);
  });

  test('an open draft keeps every character in place, with real line breaks and the caret', async ({ page }) => {
    await draftCentredParagraph(page);
    const before = await glyphPositions(page);
    expect(new Set(before.map(({ top }) => Math.round(top))).size, 'the text did not wrap').toBeGreaterThan(1);

    for (const [name, offered] of [
      [TO_POINT, TO_PARAGRAPH],
      [TO_PARAGRAPH, TO_POINT],
    ] as const) {
      // The panel stays open here: closing it would take the focus back from the editor.
      await openBarMoreIfPresent(page);
      await button(page, name).click();
      await expect(overlay(page)).toBeFocused();
      await openBarMoreIfPresent(page);
      await expect(button(page, offered)).toBeVisible();
      await expect.poll(() => overlay(page).evaluate((node) => node.textContent)).toContain('\n');
      const after = await glyphPositions(page);
      expect(after.map(({ glyph }) => glyph)).toEqual(before.map(({ glyph }) => glyph));
      after.forEach(({ left, top }, index) => {
        expect(Math.abs(left - before[index]!.left), `${name}: glyph ${index} moved across`).toBeLessThan(1);
        expect(Math.abs(top - before[index]!.top), `${name}: glyph ${index} moved down`).toBeLessThan(1);
      });
    }

    // The converted text is not left selected, so typing adds to it.
    await page.keyboard.type('!');
    await expect.poll(() => overlay(page).evaluate((node) => node.textContent?.replace(/\n/g, ' '))).toBe(`${TEXT}!`);
  });
});
