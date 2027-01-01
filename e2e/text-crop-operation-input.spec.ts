/**
 * PEWORK-2096 (PE1672 A4): while a command holds the page, pointer input, keys and composition must leave a Text draft and a
 * pending Crop frame exactly as they were, and everything must work again once the command has let go.
 *
 * Native pointer, keyboard and canvas, and the real page scope; the command is taken on the page directly because no command
 * takes one yet. Composition is Chromium's own, driven through the DevTools protocol: not an operating system input method.
 *
 * RED ON PURPOSE where a route does not ask the page yet: those cases are marked `test.fail` at their last step, after the
 * rest of the journey has been checked. Delete the one line when the route is closed.
 */
import { E2E_DEFAULT_DOCUMENT_STORAGE_KEY } from '../src/testing/e2e-startup.ts';
import { drawLine, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';
import { type Browser, expect, type Page, test } from './fixtures/extended-test';

type Command = 'ready' | 'waiting';
type Point = readonly [number, number];
type CommandWindow = Window & { __pe2096Finish: () => void };

const draftOf = (page: Page) => page.getByTestId('text-edit-overlay');
const historyRows = (page: Page) => page.getByTitle('Click to go back to this state');

const sizeOf = (page: Page) =>
  getWorkspaceCanvas(page).evaluate((element) => {
    const canvas = element as HTMLCanvasElement;
    return [canvas.width, canvas.height];
  });

/** Every pixel of the document canvas, as one number. */
const pixelsOf = (page: Page) =>
  getWorkspaceCanvas(page).evaluate((element) => {
    const canvas = element as HTMLCanvasElement;
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    let digest = 0;
    for (const value of data) digest = (Math.imul(digest, 31) + value) >>> 0;
    return digest;
  });

/** What the open Text draft is: where it is and what it says, or nothing. */
async function draftShape(page: Page) {
  if (!(await draftOf(page).isVisible())) return null;
  return { box: await draftOf(page).boundingBox(), text: await draftOf(page).textContent() };
}

/** Takes a command on the real page scope, ready or still waiting for an earlier optional holder. */
const takeCommand = (page: Page, command: Command) =>
  page.evaluate(async (state) => {
    const url = '/src/contexts/open-physical-scope.ts';
    const module = (await import(/* @vite-ignore */ url)) as typeof import('../src/contexts/open-physical-scope.ts');
    const scope = module.openPhysicalScope();
    const earlier = state === 'waiting' ? scope.holdHeavy('background presentation', { optional: true }) : null;
    const result = scope.holdOperation('undo');
    if (!('held' in result)) throw new Error(`the command was refused: ${result.refused}`);
    (window as unknown as CommandWindow).__pe2096Finish = () => {
      result.held.release();
      earlier?.();
    };
    if (!scope.operationHeld()) throw new Error('the command does not hold the page');
  }, command);

const finishCommand = (page: Page) => page.evaluate(() => (window as unknown as CommandWindow).__pe2096Finish());

async function choose(page: Page, tool: 'text' | 'crop') {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await clickToolButton(page, tool);
}

/** A press, a move and a release between two points of the canvas box. */
async function drag(page: Page, from: Point, to: Point) {
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  await drawLine(page, box, from[0], from[1], to[0], to[1], { steps: 6 });
}

async function placeText(page: Page) {
  await drag(page, [150, 60], [520, 240]);
  await expect(draftOf(page)).toBeVisible();
}

/** A placed Text draft saying 'Wave'. */
async function openText(page: Page) {
  await choose(page, 'text');
  await placeText(page);
  await draftOf(page).focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Wave');
  await expect(draftOf(page)).toHaveText('Wave');
}

async function openCrop(page: Page) {
  await choose(page, 'crop');
  await drag(page, [120, 120], [320, 260]);
}

/** Enter, and the size of what it leaves. */
async function applyCrop(page: Page) {
  await page.keyboard.press('Enter');
  await expect(historyRows(page)).toHaveCount(2);
  return sizeOf(page);
}

/** What the untouched pending frame crops to, on a page and a context of its own. */
async function undisturbedCrop(browser: Browser) {
  const context = await browser.newContext();
  // The two things `extended-test.ts` sets before a page starts: a returning visitor, on the test document.
  await context.addInitScript((documentKey) => {
    window.localStorage.setItem('lightshopy_landing_viewed', 'true');
    window.sessionStorage.setItem(documentKey, '1');
  }, E2E_DEFAULT_DOCUMENT_STORAGE_KEY);
  const page = await context.newPage();
  await openCrop(page);
  const size = await applyCrop(page);
  await context.close();
  return size;
}

const TEXT_DRAGS = [
  { what: 'a drag on a resize handle leaves the draft its size', from: [520, 240], to: [600, 300], open: true },
  { what: 'a drag on the rotation handle leaves the draft unturned', from: [335, 48], to: [430, 90], open: true },
  { what: 'a drag outside the draft neither commits nor moves it', from: [650, 320], to: [760, 420], open: false },
] as const;

const CROP_INPUTS = [
  {
    what: 'a drag on a handle leaves the pending frame',
    act: (page: Page) => drag(page, [320, 260], [450, 360]),
    open: true,
  },
  {
    what: 'a drag elsewhere does not replace the frame',
    act: (page: Page) => drag(page, [500, 300], [650, 420]),
    open: true,
  },
  { what: 'Escape does not discard the frame', act: (page: Page) => page.keyboard.press('Escape'), open: true },
  {
    what: 'Enter neither applies nor discards the frame',
    act: (page: Page) => page.keyboard.press('Enter'),
    open: false,
  },
] as const;

for (const command of ['ready', 'waiting'] as const) {
  test.describe(`under a ${command} command, Text`, () => {
    test('a drag places no text box', async ({ page, consolePolice }) => {
      await choose(page, 'text');
      await takeCommand(page, command);

      await drag(page, [150, 60], [520, 240]);
      const held = { draft: await draftShape(page), rows: await historyRows(page).count() };

      // Afterwards the same drag places a box.
      await finishCommand(page);
      if (await draftOf(page).isVisible()) await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await placeText(page);

      consolePolice.assertClean(test.info());
      test.fail(true, 'PEWORK-2096: the press is not refused');
      expect(held).toEqual({ draft: null, rows: 1 });
    });

    for (const { what, from, to, open } of TEXT_DRAGS) {
      test(what, async ({ page, consolePolice }) => {
        await openText(page);
        const before = { draft: await draftShape(page), rows: 1, pixels: await pixelsOf(page) };
        await takeCommand(page, command);

        await drag(page, from, to);
        const held = {
          draft: await draftShape(page),
          rows: await historyRows(page).count(),
          pixels: await pixelsOf(page),
        };

        // Afterwards the draft takes typing and commits as one History entry, and a drag places the next box.
        await finishCommand(page);
        await draftOf(page).focus();
        await page.keyboard.press('End');
        await page.keyboard.type('!');
        await expect(draftOf(page)).toContainText('!');
        await page.getByRole('button', { name: 'Commit', exact: true }).click();
        await expect(historyRows(page)).toHaveCount(2);
        await expect(draftOf(page)).toBeHidden();
        await drag(page, [560, 300], [760, 420]);
        await expect(draftOf(page)).toBeVisible();

        consolePolice.assertClean(test.info());
        if (open) test.fail(true, 'PEWORK-2096: the drag is not refused');
        expect(held).toEqual(before);
      });
    }

    test('a composition cut short by the command does not come back, and the next one is taken', async ({ page }) => {
      await openText(page);
      const session = await page.context().newCDPSession(page);
      await session.send('Input.imeSetComposition', { text: 'ka', selectionStart: 2, selectionEnd: 2 });
      await expect(draftOf(page)).toContainText('ka');
      await takeCommand(page, command);

      await session.send('Input.insertText', { text: 'か' });
      await expect(draftOf(page)).toHaveText('Wave');
      await expect(historyRows(page)).toHaveCount(1);

      await finishCommand(page);
      await draftOf(page).focus();
      await page.keyboard.press('End');
      await page.keyboard.type('!');
      await expect(draftOf(page)).toHaveText('Wave!');
      await session.send('Input.imeSetComposition', { text: 'ki', selectionStart: 2, selectionEnd: 2 });
      await session.send('Input.insertText', { text: 'き' });
      await expect(draftOf(page)).toHaveText('Wave!き');
    });
  });

  test.describe(`under a ${command} command, a pending Crop`, () => {
    for (const { what, act, open } of CROP_INPUTS) {
      test(what, async ({ page, browser, consolePolice }) => {
        await openCrop(page);
        await takeCommand(page, command);

        await act(page);
        const held = { rows: await historyRows(page).count(), size: await sizeOf(page) };

        // Afterwards Enter applies what is pending, and a new frame can be drawn and applied. Clear is enabled exactly
        // while a frame is pending: one that was discarded leaves Enter nothing to apply and nothing to wait for.
        await finishCommand(page);
        if (await page.getByRole('button', { name: 'Clear', exact: true }).isEnabled()) {
          await page.keyboard.press('Enter');
          await expect(historyRows(page)).toHaveCount(2);
        }
        const applied = { rows: await historyRows(page).count(), size: await sizeOf(page) };
        await drag(page, [40, 40], [120, 100]);
        await page.keyboard.press('Enter');
        await expect(historyRows(page)).toHaveCount(applied.rows + 1);
        const expected = await undisturbedCrop(browser);

        consolePolice.assertClean(test.info());
        if (open) test.fail(true, 'PEWORK-2096: the input is not refused');
        expect({ held, applied }).toEqual({
          held: { rows: 1, size: [800, 600] },
          applied: { rows: 2, size: expected },
        });
      });
    }
  });
}
