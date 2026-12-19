import path from 'node:path';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { getWorkspaceCanvas, readWorkspaceDocumentSize } from './helpers/canvas-helpers';
import { expectNoDiscardPrompt } from './helpers/discard-prompt';
import { setFilterLiveAdmissionForTest } from './helpers/filter-live-admission';
import { getRedoButton, getUndoButton } from './helpers/history-helpers';

const rows = (page: Page) => page.getByRole('listitem', { name: 'Click to go back to this state' });

async function pixels(page: Page): Promise<string> {
  return getWorkspaceCanvas(page).evaluate((node) => {
    const canvas = node as HTMLCanvasElement;
    const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
    let hash = 0x811c9dc5;
    for (const byte of data) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
    return hash.toString(16);
  });
}

async function reference(page: Page, radius: number): Promise<string> {
  return page.evaluate(async (r) => {
    const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="workspace-canvas"]')!;
    const original = (window as unknown as { filterOriginal: Uint8ClampedArray }).filterOriginal;
    const url = '/src/filters/gaussian.ts';
    const { gaussianBlurRgba8 } = (await import(/* @vite-ignore */ url)) as typeof import('../src/filters/gaussian.ts');
    const data = gaussianBlurRgba8(original, canvas.width, canvas.height, r);
    let hash = 0x811c9dc5;
    for (const byte of data) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
    return hash.toString(16);
  }, radius);
}

async function openPhoto(page: Page, info: TestInfo) {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await expectNoDiscardPrompt(page);
  await (await chooser).setFiles(path.join(info.config.rootDir, 'fixtures/landscape-photo.jpg'));
  await expect.poll(() => readWorkspaceDocumentSize(page, 'photo')).toEqual({ width: 960, height: 640 });
  await getWorkspaceCanvas(page).evaluate((node) => {
    const canvas = node as HTMLCanvasElement;
    (window as unknown as { filterOriginal: Uint8ClampedArray }).filterOriginal = canvas
      .getContext('2d')!
      .getImageData(0, 0, canvas.width, canvas.height).data;
  });
}

test('live Gaussian adjustments settle from the original and replay as one edit', async ({ page }, info) => {
  // Exercise the session on CI software WebGL too. Native performance requires a separate run.
  await setFilterLiveAdmissionForTest(page, true);
  await openPhoto(page, info);
  const original = await pixels(page);
  await expect.poll(() => rows(page).count()).toBeGreaterThan(0);
  const before = await rows(page).count();
  await page.getByTestId('header-filter-menu-button').click();
  await page.getByTestId('filter-menu-blur-button').click();
  await page.getByTestId('filter-menu-gaussian-blur-button').click();
  await expect(page.getByTestId('filter-dialog-done')).toBeVisible();
  await expect(page.getByTestId('filter-dialog-ok')).toHaveCount(0);

  const field = page.getByTestId('filter-dialog-param-radius-input');
  await field.fill('2.5');
  const first = await reference(page, 2.5);
  await expect.poll(() => pixels(page)).toBe(first);
  await expect.poll(() => rows(page).count()).toBe(before + 1);

  await field.fill('5.0');
  const second = await reference(page, 5);
  expect(second).not.toBe(first);
  await expect.poll(() => pixels(page)).toBe(second);
  await expect.poll(() => rows(page).count()).toBe(before + 1);
  await page.getByTestId('filter-dialog-done').click();
  await expect(page.getByTestId('filter-dialog')).toHaveCount(0);
  await getUndoButton(page).click();
  await expect.poll(() => pixels(page)).toBe(original);
  await getRedoButton(page).click();
  await expect.poll(() => pixels(page)).toBe(second);
});

type LiveCase = {
  type: 'sharpen.unsharp-mask' | 'other.high-pass' | 'other.fringe-reduction';
  category: string;
  menu: string;
  edits: ReadonlyArray<readonly [string, number]>;
};

const liveCases: LiveCase[] = [
  {
    type: 'sharpen.unsharp-mask',
    category: 'sharpen',
    menu: 'unsharp-mask',
    edits: [
      ['radius', 2.5],
      ['amount', 200],
    ],
  },
  {
    type: 'other.high-pass',
    category: 'other',
    menu: 'high-pass',
    edits: [
      ['radius', 2.5],
      ['radius', 5],
    ],
  },
  {
    type: 'other.fringe-reduction',
    category: 'other',
    menu: 'reduce-color-fringing',
    edits: [
      ['purpleAmount', 20],
      ['greenAmount', 30],
    ],
  },
];

async function filterReference(page: Page, type: LiveCase['type'], edits: LiveCase['edits']): Promise<string> {
  return page.evaluate(
    async ({ filterType, changes }) => {
      const load = (url: string) => import(/* @vite-ignore */ url);
      const registry = (await load(
        '/src/filters/filter-registry.ts'
      )) as typeof import('../src/filters/filter-registry.ts');
      const contract = (await load(
        '/src/filters/filter-contract.ts'
      )) as typeof import('../src/filters/filter-contract.ts');
      const definition = registry.getFilterDefinition(filterType);
      const params = Object.fromEntries(definition.params.map((schema) => [schema.key, schema.default]));
      for (const [key, value] of changes) params[key] = value;
      const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="workspace-canvas"]')!;
      const original = (window as unknown as { filterOriginal: Uint8ClampedArray }).filterOriginal;
      const result = contract.applyFilterStackV2Cpu(
        original,
        canvas.width,
        canvas.height,
        {
          version: 2,
          edge: 'clamp',
          filters: [{ id: filterType, type: filterType, algo: definition.algo, enabled: true, params }],
        },
        null
      );
      let hash = 0x811c9dc5;
      for (const byte of result) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
      return hash.toString(16);
    },
    { filterType: type, changes: edits }
  );
}

for (const filter of liveCases) {
  test(`live ${filter.type} uses the original across controls and replays the final values`, async ({ page }, info) => {
    test.setTimeout(120_000);
    await setFilterLiveAdmissionForTest(page, true);
    await openPhoto(page, info);
    const original = await pixels(page);
    await expect.poll(() => rows(page).count()).toBeGreaterThan(0);
    const before = await rows(page).count();
    await page.getByTestId('header-filter-menu-button').click();
    await page.getByTestId(`filter-menu-${filter.category}-button`).click();
    await page.getByTestId(`filter-menu-${filter.menu}-button`).click();
    await expect(page.getByTestId('filter-dialog-done')).toBeVisible();
    for (let index = 0; index < filter.edits.length; index++) {
      const [key, value] = filter.edits[index]!;
      await page.getByTestId(`filter-dialog-param-${key}-input`).fill(String(value));
      const expected = await filterReference(page, filter.type, filter.edits.slice(0, index + 1));
      await expect.poll(() => pixels(page)).toBe(expected);
      await expect.poll(() => rows(page).count()).toBe(before + 1);
    }
    const final = await filterReference(page, filter.type, filter.edits);
    await page.getByTestId('filter-dialog-done').click();
    await getUndoButton(page).click();
    await expect.poll(() => pixels(page)).toBe(original);
    await getRedoButton(page).click();
    await expect.poll(() => pixels(page)).toBe(final);
  });
}
