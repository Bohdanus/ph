import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
try {
  const page = await browser.newPage({ acceptDownloads: true });
  const errors = [];
  const downloads = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('download', (download) => downloads.push(download.suggestedFilename()));
  await page.addInitScript(() => {
    window.saveObservations = { encoder: 0, canvasCreations: 0, documentSaveKeys: 0 };
    const encode = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (...args) {
      window.saveObservations.encoder++;
      return encode.apply(this, args);
    };
    const createElement = document.createElement;
    document.createElement = function (tag, ...args) {
      if (tag === 'canvas') window.saveObservations.canvasCreations++;
      return createElement.call(this, tag, ...args);
    };
    document.addEventListener('keydown', (event) => {
      if (event.key === 's' && event.ctrlKey) window.saveObservations.documentSaveKeys++;
    });
  });
  await page.goto(process.env.FIXTURE_URL || 'http://127.0.0.1:42187/e2e/fixtures/keyboard-close/');
  await page.waitForFunction(() => window.keyboardClose || false);
  await page.evaluate(() => window.keyboardClose.makeDirtyPhoto());
  await page.waitForFunction(() => window.keyboardClose.snapshot().sessionIds.length === 1);
  const a = await page.evaluate(() => window.keyboardClose.snapshot());
  assert.equal(a.hasUnsavedChanges, true);
  assert.equal(await page.evaluate(() => window.keyboardClose.addSecond().ok), true);
  await page.waitForFunction(() => window.keyboardClose.snapshot().sessionIds.length === 2);
  assert.equal(await page.evaluate(async (id) => (await window.keyboardClose.switchTo(id)).ok, a.activeId), true);
  await page.waitForFunction((id) => window.keyboardClose.snapshot().documentId === id, a.documentId);

  await page.evaluate(() => window.keyboardClose.begin(true));
  const decision = page.getByRole('dialog', { name: 'Fixture close decision' });
  await decision.getByRole('button', { name: 'Cancel' }).focus();
  assert.equal(
    await decision.getByRole('button', { name: 'Cancel' }).evaluate((el) => document.activeElement === el),
    true
  );
  const before = await page.evaluate(() => ({ state: window.keyboardClose.snapshot(), ...window.saveObservations }));
  assert.equal(before.state.held, true);
  assert.equal(before.state.hasUnsavedChanges, true);
  await page.keyboard.press('Control+s');
  const after = await page.evaluate(() => ({ state: window.keyboardClose.snapshot(), ...window.saveObservations }));
  assert.deepEqual(after, before);
  assert.equal(await page.getByTestId('save-dialog').count(), 0);
  assert.deepEqual(downloads, []);
  await page.keyboard.press('Escape');
  await decision.waitFor({ state: 'detached' });
  await page.waitForFunction(() => window.closeResult?.reason === 'cancelled' && !window.keyboardClose.snapshot().held);

  await page.evaluate(() => window.keyboardClose.begin(false));
  assert.equal(await page.evaluate(() => window.keyboardClose.snapshot().held), true);
  const received = await page.evaluate(
    () =>
      !document.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 's',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        })
      )
  );
  assert.equal(received, true);
  await page.getByTestId('save-dialog').waitFor();
  assert.equal(await page.evaluate(() => window.keyboardClose.snapshot().held), true);
  const direct = await page.evaluate(() => ({ state: window.keyboardClose.snapshot(), ...window.saveObservations }));
  assert.equal(direct.documentSaveKeys, before.documentSaveKeys + 1);
  assert.equal(direct.encoder, before.encoder);
  assert.deepEqual(downloads, []);
  await page.keyboard.press('Escape');
  await page.getByTestId('save-dialog').waitFor({ state: 'detached' });
  await page.evaluate(() => window.finishClose('cancel'));
  await page.waitForFunction(() => window.closeResult?.reason === 'cancelled' && !window.keyboardClose.snapshot().held);

  await page.locator('#editor-control').focus();
  await page.keyboard.press('b');
  await page.waitForFunction(() => window.keyboardClose.snapshot().toolName === 'brush');
  await page.keyboard.press('Control+s');
  await page.getByTestId('save-dialog').waitFor();
  const download = page.waitForEvent('download');
  await page.getByTestId('save-dialog-submit-button').click();
  await download;
  await page.getByTestId('save-dialog').waitFor({ state: 'detached' });
  const final = await page.evaluate(() => ({ state: window.keyboardClose.snapshot(), ...window.saveObservations }));
  assert.equal(downloads.length, 1);
  assert.equal(final.encoder, before.encoder + 1);
  assert.ok(final.canvasCreations > before.canvasCreations);
  await page.waitForFunction(() => !window.keyboardClose.snapshot().hasUnsavedChanges);

  await page.locator('#edit').click();
  await page.waitForFunction((cursor) => {
    const state = window.keyboardClose.snapshot();
    return state.hasUnsavedChanges && state.historyIndex === cursor + 1;
  }, final.state.historyIndex);
  const discard = page.getByRole('button', { name: /and discard unsaved changes/i });
  assert.equal(await discard.count(), 1);
  await discard.click();
  await page.waitForFunction(() => window.keyboardClose.snapshot().sessionIds.length === 1);
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal(await page.evaluate(() => window.keyboardClose.snapshot().held), false);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ modal: { before, after }, direct, final, downloads }, null, 2));
} finally {
  await browser.close();
}
