import { createHash } from 'node:crypto';
import path from 'node:path';
import { expect, test, type Page, type TestInfo } from './fixtures/extended-test';
import { E2E_DEFAULT_DOCUMENT_STORAGE_KEY } from '../src/testing/e2e-startup.ts';
import { getWorkspaceCanvas, readWorkspaceDocumentSize } from './helpers/canvas-helpers';
import { acceptDiscardPromptIfPresent, expectNoDiscardPrompt } from './helpers/discard-prompt';
import { AUTOSAVE_RECOVERY_TEST_TIMEOUT_MS } from './helpers/timeouts';

/**
 * PEWORK-259: an opened image's Background is still the Background after autosave, reload and
 * Recover.
 *
 * The autosave record is a PSD, and every PSD leaf used to come back as an ordinary layer, so an
 * opened JPEG's Background lost its protections on recovery. Since PEWORK-239, Invert, Curves and
 * the Filter Gallery run on the Background in place, so a successful filter no longer tells the
 * two apart. Identity is proved through what the Background still refuses or offers: it cannot be
 * moved or reordered, its blend mode, opacity and lock are locked, Layer from Background is
 * offered while it is the active layer, and it is the active layer it was. Then pixels, and that one
 * edit is one Undo and one Redo.
 *
 * The controls: a converted Background (Layer from Background), renamed "Background" and then
 * locked, recovers as that ordinary locked layer, never promoted by its name or its lock; and a
 * second layer above the Background recovers as an ordinary layer, active as it was.
 */

const MOD = 'Control';
const JPEG = 'fixtures/landscape-photo.jpg';
const JPEG_SIZE = { width: 960, height: 640 };
const historyRows = (page: Page) => page.getByTitle('Click to go back to this state');
const layerRows = (page: Page) => page.getByTestId('layer-row');
const convertButton = (page: Page) => page.getByTestId('layers-convert-background-button');
/** The active layer's full lock, the last of its protection controls. */
const lockButton = (page: Page) =>
  page.getByRole('group', { name: 'Layer protection controls' }).getByRole('button').last();

/** What the bottom layer allows, read from the Layers panel with the bottom layer active. */
async function bottomLayer(page: Page) {
  const rows = layerRows(page);
  const count = await rows.count();
  const bottom = rows.nth(count - 1);
  const name = (await bottom.getByTestId('layer-name').innerText()).trim();
  const activeName = (await page.locator('[data-testid="layer-name"][aria-pressed="true"]').innerText()).trim();
  // The active layer's controls. Read by position, not by the layer's name: the panel shortens long names.
  const panel = page.getByRole('group', { name: 'Layers panel' });
  const lock = lockButton(page);
  return {
    layers: count,
    name,
    activeName,
    reorderable: await bottom.getByTestId('layer-row-content').getAttribute('draggable'),
    fromBackgroundOffered: await convertButton(page).count(),
    blendModeLocked: await panel.getByRole('combobox', { name: /^Blend mode for / }).isDisabled(),
    // The slider sits in a closed disclosure, so it is read as a node rather than by its role.
    opacityLocked: await page.locator('[aria-label="Layers panel"] input[aria-label="Layer opacity"]').isDisabled(),
    lockLocked: await lock.isDisabled(),
    locked: await lock.getAttribute('aria-pressed'),
  };
}

/** The flattened document, exactly, as a digest of the workspace canvas's backing store. */
async function pixels(page: Page): Promise<string> {
  const dataUrl = await getWorkspaceCanvas(page).evaluate((node) => (node as HTMLCanvasElement).toDataURL('image/png'));
  return createHash('sha256').update(dataUrl).digest('hex');
}

/** The Move tool's arrow-key nudge of the active layer: true when it recorded a state. */
async function nudgeRecords(page: Page): Promise<boolean> {
  // Keys typed into a focused control are not shortcuts.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('v');
  const before = await historyRows(page).count();
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(500);
  const recorded = (await historyRows(page).count()) !== before;
  if (recorded) await page.keyboard.press(`${MOD}+z`);
  await expect(historyRows(page)).toHaveCount(before);
  return recorded;
}

interface StoredRecord {
  historyIndex: number;
  background: unknown;
}

async function readStoredRecord(page: Page): Promise<StoredRecord | null> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('lightshop-autosave', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('documents', { keyPath: 'key' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const record = await new Promise<{ metadata: { historyIndex: number; background?: unknown } } | null>(
        (resolve, reject) => {
          const request = db.transaction('documents', 'readonly').objectStore('documents').get('current');
          request.onsuccess = () => resolve(request.result ?? null);
          request.onerror = () => reject(request.error);
        }
      );
      return record ? { historyIndex: record.metadata.historyIndex, background: record.metadata.background } : null;
    } finally {
      db.close();
    }
  });
}

async function openJpeg(page: Page, testInfo: TestInfo) {
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await expectNoDiscardPrompt(page);
  await (await chooser).setFiles(path.join(testInfo.config.rootDir, JPEG));
  await expect.poll(() => readWorkspaceDocumentSize(page, 'JPEG open')).toEqual(JPEG_SIZE);
  await expect(layerRows(page)).toHaveCount(1);
  await expect(historyRows(page)).toHaveCount(1);
}

/** Waits for the autosave of the state at `historyIndex`, reloads, and recovers it. */
async function autosaveReloadRecover(page: Page, historyIndex: number) {
  await expect
    .poll(async () => (await readStoredRecord(page))?.historyIndex ?? -1, {
      message: 'the dirty document is autosaved',
      timeout: 20_000,
    })
    .toBe(historyIndex);
  const stored = await readStoredRecord(page);
  // Later loads boot like production: no development baseline document opens over the prompt.
  await page.addInitScript((key) => {
    try {
      window.sessionStorage.removeItem(key);
    } catch {
      // Opaque origins have no session storage.
    }
  }, E2E_DEFAULT_DOCUMENT_STORAGE_KEY);
  const accept = (dialog: { type(): string; accept(): Promise<void> }) => {
    if (dialog.type() === 'beforeunload') void dialog.accept();
  };
  page.on('dialog', accept);
  try {
    await page.reload();
  } finally {
    page.off('dialog', accept);
  }
  await expect(page.getByTestId('autosave-recovery-banner')).toBeVisible();
  // A recovered PSD with import limitations (a locked layer's lock flags, for one) asks before it
  // opens, exactly as opening that PSD would. Accept it, and report what it said.
  const confirmations: string[] = [];
  const confirm = (dialog: { type(): string; message(): string; accept(): Promise<void> }) => {
    if (dialog.type() !== 'confirm') return;
    confirmations.push(dialog.message());
    void dialog.accept();
  };
  page.on('dialog', confirm);
  try {
    await page.getByTestId('autosave-recovery-recover-button').click();
    await acceptDiscardPromptIfPresent(page);
    await expect(page.getByTestId('autosave-recovery-banner')).toBeHidden();
  } finally {
    page.off('dialog', confirm);
  }
  await expect.poll(() => readWorkspaceDocumentSize(page, 'recovered')).toEqual(JPEG_SIZE);
  return { ...stored!, confirmations };
}

const BACKGROUND = {
  reorderable: 'false',
  blendModeLocked: true,
  opacityLocked: true,
  lockLocked: true,
  locked: 'false',
};

test.describe('Background identity survives autosave recovery', () => {
  test.describe.configure({ timeout: AUTOSAVE_RECOVERY_TEST_TIMEOUT_MS });

  test('an opened JPEG’s Background recovers as the Background, with its pixels and a one-entry Undo/Redo', async ({
    page,
  }, testInfo) => {
    await openJpeg(page, testInfo);
    const opened = await bottomLayer(page);
    expect(opened, 'the opened JPEG is a lone, active Background').toMatchObject({
      ...BACKGROUND,
      layers: 1,
      activeName: opened.name,
      fromBackgroundOffered: 1,
    });
    expect(await nudgeRecords(page), 'the Background cannot be moved').toBe(false);

    // Invert runs on the Background in place (PEWORK-239): one state, still the Background.
    const original = await pixels(page);
    await page.keyboard.press(`${MOD}+i`);
    await expect(historyRows(page)).toHaveCount(2);
    await expect.poll(() => pixels(page)).not.toBe(original);
    const edited = await pixels(page);
    const before = await bottomLayer(page);
    expect(before).toEqual(opened);

    const stored = await autosaveReloadRecover(page, 1);

    const after = await bottomLayer(page);
    expect(after, 'the recovered bottom layer allows exactly what the Background allowed').toEqual(before);
    expect(stored.background, 'the record names the Background').toEqual({
      version: 1,
      layerCount: 1,
      backgroundIndex: 0,
    });
    expect(await nudgeRecords(page), 'the recovered Background cannot be moved').toBe(false);
    await expect.poll(() => pixels(page), { message: 'the recovered pixels are the edited ones' }).toBe(edited);
    await expect(historyRows(page), 'the recovered document opens as one state').toHaveCount(1);

    // One edit is one Undo and one Redo, and the Background stays the Background through both.
    await page.keyboard.press(`${MOD}+i`);
    await expect(historyRows(page)).toHaveCount(2);
    await expect.poll(() => pixels(page)).toBe(original);
    await page.keyboard.press(`${MOD}+z`);
    await expect.poll(() => pixels(page), { message: 'one Undo restores the recovered pixels' }).toBe(edited);
    await page.keyboard.press(`${MOD}+Shift+z`);
    await expect.poll(() => pixels(page), { message: 'one Redo re-applies the edit' }).toBe(original);
    expect(await bottomLayer(page)).toEqual(before);
  });

  test('control: a converted Background, named “Background” and locked, recovers as that ordinary locked layer', async ({
    page,
  }, testInfo) => {
    await openJpeg(page, testInfo);
    await convertButton(page).click();
    await expect(convertButton(page)).toHaveCount(0);
    const nameSpan = layerRows(page).first().getByTestId('layer-name');
    await nameSpan.dblclick();
    await expect(nameSpan).toHaveAttribute('contenteditable', 'true');
    // Select All in an editable name is the platform's own key, not the app's Control shortcut.
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('Background');
    await page.keyboard.press('Enter');
    await expect(nameSpan).toHaveText('Background');
    await lockButton(page).click();
    await expect(historyRows(page)).toHaveCount(4);
    const before = await bottomLayer(page);
    expect(before, 'an ordinary layer named “Background”, locked').toMatchObject({
      layers: 1,
      name: 'Background',
      reorderable: 'false',
      fromBackgroundOffered: 0,
      blendModeLocked: true,
      opacityLocked: true,
      lockLocked: false,
      locked: 'true',
    });
    const edited = await pixels(page);

    const stored = await autosaveReloadRecover(page, 3);
    expect(stored.background, 'the record names no Background').toBeUndefined();
    expect(stored.confirmations, 'the lock is reported as a PSD import limitation, as before').toEqual([
      expect.stringContaining('Photoshop lock flags are represented by a single full-layer lock.'),
    ]);

    expect(await bottomLayer(page), 'not promoted by its name or its lock').toEqual(before);
    await expect.poll(() => pixels(page)).toBe(edited);
  });

  test('control: a layer above the Background recovers as an ordinary layer, active as it was', async ({
    page,
  }, testInfo) => {
    await openJpeg(page, testInfo);
    const { name } = await bottomLayer(page);
    await page.getByTestId('layers-new-layer-button').click();
    await expect(layerRows(page)).toHaveCount(2);
    await expect(historyRows(page)).toHaveCount(2);
    const topName = (await layerRows(page).first().getByTestId('layer-name').innerText()).trim();
    const activeBefore = (await page.locator('[data-testid="layer-name"][aria-pressed="true"]').innerText()).trim();
    expect(activeBefore).toBe(topName);
    expect(await layerRows(page).first().getByTestId('layer-row-content').getAttribute('draggable')).toBe('true');
    const edited = await pixels(page);

    const stored = await autosaveReloadRecover(page, 1);

    await expect(layerRows(page)).toHaveCount(2);
    const names = await layerRows(page).getByTestId('layer-name').allInnerTexts();
    expect(names.map((text) => text.trim())).toEqual([topName, name]);
    expect(
      (await page.locator('[data-testid="layer-name"][aria-pressed="true"]').innerText()).trim(),
      'the active layer is the one that was active'
    ).toBe(topName);
    expect(await layerRows(page).first().getByTestId('layer-row-content').getAttribute('draggable')).toBe('true');
    await expect.poll(() => pixels(page)).toBe(edited);

    // The bottom layer is still the Background, which offers Layer from Background under other layers.
    await layerRows(page).last().getByTestId('layer-row-content').click();
    expect(await bottomLayer(page)).toMatchObject({
      ...BACKGROUND,
      layers: 2,
      name,
      activeName: name,
      fromBackgroundOffered: 1,
    });
    expect(stored.background).toEqual({ version: 1, layerCount: 2, backgroundIndex: 0 });
  });
});
