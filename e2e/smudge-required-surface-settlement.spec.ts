import { createHash } from 'node:crypto';
import { expect, type Page, test } from './fixtures/extended-test';
import { getWorkspaceCanvas, loadImageData } from './helpers/canvas-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';
import { PAINT_TOOLS_TEST_TIMEOUT_MS } from './helpers/timeouts';

// A normal native gesture control for PE2275. Controlled surface faults remain in its
// mounted tests until a browser runner can inject them narrowly and verify the result.
test.describe('Smudge required-surface settlement', () => {
  test.describe.configure({ timeout: PAINT_TOOLS_TEST_TIMEOUT_MS });

  test('a small asymmetric raster survives stroke, undo and redo', async ({ page }, testInfo) => {
    await page.goto('/');
    const canvas = getWorkspaceCanvas(page);
    await expect(canvas).toBeVisible();
    const digest = async () => {
      const url = await canvas.evaluate((node) => (node as HTMLCanvasElement).toDataURL('image/png'));
      return createHash('sha256')
        .update(Buffer.from(url.split(',')[1]!, 'base64'))
        .digest('hex');
    };
    const pixel = async (x: number, y: number) => {
      const url = await canvas.evaluate((node) => (node as HTMLCanvasElement).toDataURL('image/png'));
      const image = await loadImageData(Buffer.from(url.split(',')[1]!, 'base64'));
      const scale = image.width / 800;
      if (!Number.isInteger(scale) || image.height !== 600 * scale) throw new Error('Unexpected document backing size');
      const offset = ((y * scale + Math.floor(scale / 2)) * image.width + x * scale + Math.floor(scale / 2)) * 4;
      return Array.from(image.data.subarray(offset, offset + 3)).join(',');
    };
    await expect.poll(() => pixel(400, 300), { timeout: 15_000 }).toBe('255,255,255');
    const initial = await digest();
    await page.evaluate(async () => {
      const source = document.createElement('canvas');
      source.width = 48;
      source.height = 48;
      const context = source.getContext('2d');
      if (!context) throw new Error('No clipboard canvas context');
      const image = context.createImageData(48, 48);
      for (let y = 0; y < 48; y++) {
        for (let x = 0; x < 48; x++) {
          const i = (y * 48 + x) * 4;
          image.data.set(x < 24 ? [220, 30, 30, 255] : [30, 60, 220, y < 12 ? 128 : 255], i);
        }
      }
      context.putImageData(image, 0, 0);
      const blob = await new Promise<Blob>((resolve, reject) => {
        source.toBlob((value) => (value ? resolve(value) : reject(new Error('Missing PNG'))), 'image/png');
      });
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { read: async () => [{ types: ['image/png'], getType: async () => blob }] },
      });
    });
    await page.keyboard.press('ControlOrMeta+v');
    await expect.poll(() => pixel(390, 300), { timeout: 15_000 }).toBe('220,30,30');
    expect(await digest()).not.toBe(initial);
    await clickToolButton(page, 'smudge');
    for (const [label, value] of [
      ['Size', '12'],
      ['Hardness', '100'],
      ['Strength', '85'],
    ] as const) {
      const slider = page.getByRole('slider', { name: label });
      await slider.fill(value);
      await expect(slider).toHaveValue(value);
    }
    const activeName = page.locator('[data-testid="layer-name"][aria-pressed="true"]');
    await expect(activeName).toHaveCount(1);
    const layerId = await activeName.locator('xpath=ancestor::li[@data-layer-id]').getAttribute('data-layer-id');
    expect(layerId).toBeTruthy();
    const rows = page.getByTitle('Click to go back to this state');
    const beforeRows = await rows.count();
    const before = await digest();
    const css = await documentToCss(page);
    const from = css(390, 300);
    const to = css(415, 300);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 24 });
    await page.mouse.up();
    await expect.poll(digest, { timeout: 15_000 }).not.toBe(before);
    await expect.poll(() => rows.count(), { timeout: 15_000 }).toBe(beforeRows + 1);
    const committed = await digest();
    expect(await activeName.locator('xpath=ancestor::li[@data-layer-id]').getAttribute('data-layer-id')).toBe(layerId);
    await expect(page.getByTestId('undo-button')).toBeEnabled();
    await page.getByTestId('undo-button').click();
    await expect.poll(digest, { timeout: 15_000 }).toBe(before);
    await expect(page.getByTestId('redo-button')).toBeEnabled();
    await page.getByTestId('redo-button').click();
    await expect.poll(digest, { timeout: 15_000 }).toBe(committed);
    testInfo.annotations.push({
      type: 'smudge-native-pixel-digests',
      description: JSON.stringify({ before, committed, browser: page.context().browser()?.version(), layerId }),
    });
  });
});

async function documentToCss(page: Page): Promise<(x: number, y: number) => { x: number; y: number }> {
  const workspace = page.getByTestId('workspace-container');
  await expect(workspace).toHaveAttribute('data-fit-scale', /.+/);
  const view = await workspace.evaluate((node) => {
    const read = (name: string) => {
      const raw = node.getAttribute(name);
      if (raw === null || !Number.isFinite(Number(raw))) throw new Error(`Missing ${name}`);
      return Number(raw);
    };
    return {
      scale: read('data-fit-scale'),
      x: read('data-fit-offset-x'),
      y: read('data-fit-offset-y'),
      rectX: read('data-fit-rect-x'),
      rectY: read('data-fit-rect-y'),
      width: read('data-fit-outer-width'),
      height: read('data-fit-outer-height'),
      scrollX: node.scrollLeft,
      scrollY: node.scrollTop,
      zoom: read('data-view-effective-zoom'),
      panX: read('data-view-pan-x'),
      panY: read('data-view-pan-y'),
    };
  });
  return (x, y) => ({
    x: view.rectX + view.width / 2 + view.panX + view.zoom * (view.x + x * view.scale - view.width / 2) - view.scrollX,
    y:
      view.rectY + view.height / 2 + view.panY + view.zoom * (view.y + y * view.scale - view.height / 2) - view.scrollY,
  });
}
