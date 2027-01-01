/**
 * PEWORK-2096 (PE1672 A4): while a command holds the page, pointer input, keys and composition leave a Text draft and a
 * pending Crop frame exactly as they were, and everything works again once the command has let go. A Text or Crop drag
 * already in flight keeps a History command out until its release.
 *
 * Native pointer, keyboard and canvas, and the real page scope; the command is taken on the page directly because no command
 * takes one yet. Composition is Chromium's own, driven through the DevTools protocol: not an operating system input method.
 */
import { drawLine, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';
import { expect, type Locator, type Page, test } from './fixtures/extended-test';

type Command = 'ready' | 'waiting';
type Point = readonly [number, number];
type CommandWindow = Window & { __pe2096Finish: () => void; __pe2096Captures: number };

const draftOf = (page: Page) => page.getByTestId('text-edit-overlay');
const frameOf = (page: Page) => page.getByTestId('crop-selection-outline');
/** Where the frame's outline is. A turned frame is drawn without that element: then there is none to measure. */
const frameBox = async (page: Page) => ((await frameOf(page).count()) ? frameOf(page).boundingBox() : null);
const historyRows = (page: Page) => page.getByTitle('Click to go back to this state');
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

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

/** Counts, from here on, the presses that any element takes hold of: a refused one is taken by none. */
const countCaptures = (page: Page) =>
  page.evaluate(() => {
    const target = window as unknown as CommandWindow;
    target.__pe2096Captures = 0;
    document.addEventListener('gotpointercapture', () => (target.__pe2096Captures += 1), true);
  });

const capturesOf = (page: Page) => page.evaluate(() => (window as unknown as CommandWindow).__pe2096Captures);

/** Takes a command on the real page scope, ready or still waiting for an earlier optional holder. */
async function takeCommand(page: Page, command: Command) {
  const taken = await page.evaluate(async (state) => {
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
    return { holdsPage: scope.operationHeld(), waiting: result.held.pending() };
  }, command);
  expect(taken).toEqual({ holdsPage: true, waiting: command === 'waiting' });
}

const finishCommand = (page: Page) => page.evaluate(() => (window as unknown as CommandWindow).__pe2096Finish());

async function choose(page: Page, tool: 'text' | 'crop') {
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  await clickToolButton(page, tool);
}

/** A point of the canvas box, as a page point. */
async function onCanvas(page: Page, [x, y]: Point) {
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  return { x: box.x + x, y: box.y + y };
}

/** A press, a move and a release between two points of the canvas box. */
async function drag(page: Page, from: Point, to: Point) {
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  await drawLine(page, box, from[0], from[1], to[0], to[1], { steps: 6 });
}

/**
 * A drag that rests on the press before it moves. Linux and Windows drag a selection under the pointer at once; macOS only
 * after such a rest, so without it a local run cannot show what the hosted ones did (PEWORK-2096).
 */
async function restingDrag(page: Page, from: Point, to: Point) {
  const start = await onCanvas(page, from);
  const end = await onCanvas(page, to);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.waitForTimeout(500);
  await page.mouse.move(end.x, end.y, { steps: 6 });
  await page.mouse.up();
}

/** Notes what the next drag meets, for the message of the assertion after it. */
async function watchPress(page: Page, from: Point) {
  const at = await onCanvas(page, from);
  // Taken before the drag: afterwards the turned draft covers the point.
  const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.outerHTML.slice(0, 160), at);
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __pe2096Press: string[] }).__pe2096Press = seen;
    for (const type of ['pointerdown', 'selectstart', 'dragstart', 'gotpointercapture', 'pointercancel', 'pointerup'])
      window.addEventListener(type, (event) => seen.push(event.defaultPrevented ? `${type} prevented` : type));
  });
  return () =>
    page.evaluate(
      (under) =>
        JSON.stringify({
          under,
          rotation: document.querySelector('[data-rotation]')?.getAttribute('data-rotation'),
          focus: document.activeElement?.tagName,
          events: (window as unknown as { __pe2096Press: string[] }).__pe2096Press,
        }),
      hit
    );
}

/** The browser's own undo and redo inputs from here on, and whether each was refused. */
async function watchNativeHistoryInput(page: Page) {
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __pe2096History: string[] }).__pe2096History = seen;
    // On the window, so that it is read after the element's own listener has had its say.
    window.addEventListener('beforeinput', (event) => {
      const { inputType } = event as InputEvent;
      if (inputType.startsWith('history')) seen.push(event.defaultPrevented ? `${inputType} prevented` : inputType);
    });
  });
  return () => page.evaluate(() => (window as unknown as { __pe2096History: string[] }).__pe2096History);
}

async function placeText(page: Page) {
  await drag(page, [150, 60], [520, 240]);
  await expect(draftOf(page)).toBeVisible();
}

/** Replaces the placeholder of the open draft. */
async function write(page: Page, text: string) {
  await draftOf(page).focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(text);
  await expect(draftOf(page)).toHaveText(text);
}

/** A placed Text draft saying 'Wave'. */
async function openText(page: Page) {
  await choose(page, 'text');
  await placeText(page);
  await write(page, 'Wave');
}

async function typeAtEnd(page: Page, text: string) {
  await draftOf(page).focus();
  await page.keyboard.press('End');
  await page.keyboard.type(text);
}

async function openCrop(page: Page) {
  await choose(page, 'crop');
  await drag(page, [120, 120], [320, 260]);
  await expect(button(page, 'Clear')).toBeEnabled();
}

const composing = (text: string) => ({ text, selectionStart: text.length, selectionEnd: text.length });

const TEXT_DRAGS = [
  // The press points: 24px above the box is the rotation handle, 4px outside a corner is its resize handle.
  { what: 'on a resize handle', from: [524, 244], to: [600, 300], rowsAfter: 1 },
  { what: 'on the rotation handle', from: [335, 36], to: [430, 90], rowsAfter: 1 },
  { what: 'outside the draft', from: [650, 320], to: [760, 420], rowsAfter: 2 },
] as const;

const CROP_DRAGS = [
  { what: 'on a handle', from: [320, 260], to: [450, 360] },
  { what: 'on the frame', from: [220, 190], to: [420, 330] },
  { what: 'on the rotation handle', from: [220, 96], to: [300, 100] },
  { what: 'outside the frame', from: [500, 300], to: [650, 420] },
] as const;

for (const command of ['ready', 'waiting'] as const) {
  test.describe(`under a ${command} command, Text`, () => {
    test('a drag places no text box', async ({ page }) => {
      await choose(page, 'text');
      await countCaptures(page);
      await takeCommand(page, command);

      await drag(page, [150, 60], [520, 240]);

      expect(await draftShape(page)).toBeNull();
      expect(await capturesOf(page)).toBe(0);
      await expect(historyRows(page)).toHaveCount(1);
      await finishCommand(page);
      await placeText(page);
      expect(await capturesOf(page)).toBeGreaterThan(0);
    });

    // A press inside the box selects text in the editor, so there is nothing for it to do after the command either.
    test('a drag inside the draft box changes nothing', async ({ page }) => {
      await openText(page);
      const before = { draft: await draftShape(page), pixels: await pixelsOf(page), captures: 0 };
      await countCaptures(page);
      await takeCommand(page, command);

      await drag(page, [300, 150], [420, 150]);

      expect({
        draft: await draftShape(page),
        pixels: await pixelsOf(page),
        captures: await capturesOf(page),
      }).toEqual(before);
      await expect(historyRows(page)).toHaveCount(1);
      await finishCommand(page);
    });

    for (const { what, from, to, rowsAfter } of TEXT_DRAGS) {
      test(`a drag ${what} changes nothing, and works after the command`, async ({ page }) => {
        await openText(page);
        const before = { draft: await draftShape(page), pixels: await pixelsOf(page), captures: 0 };
        await countCaptures(page);
        await takeCommand(page, command);

        await drag(page, from, to);

        expect({
          draft: await draftShape(page),
          pixels: await pixelsOf(page),
          captures: await capturesOf(page),
        }).toEqual(before);
        await expect(historyRows(page)).toHaveCount(1);

        await finishCommand(page);
        const pressReport = await watchPress(page, from);
        await restingDrag(page, from, to);
        const message = await pressReport();
        await expect.poll(async () => (await draftShape(page))?.box, { message }).not.toEqual(before.draft!.box);
        await expect(historyRows(page)).toHaveCount(rowsAfter);

        await typeAtEnd(page, '!');
        await expect(draftOf(page)).toContainText('!');
        await button(page, 'Commit').click();
        await expect(historyRows(page)).toHaveCount(rowsAfter + 1);
        await expect.poll(() => pixelsOf(page)).not.toBe(before.pixels);
      });
    }

    test('Undo asked for under the command leaves what was typed', async ({ page }) => {
      await openText(page);
      await takeCommand(page, command);

      await page.keyboard.press('ControlOrMeta+z');

      await expect(draftOf(page)).toHaveText('Wave');
      await expect(historyRows(page)).toHaveCount(1);
      // With the page free the same key takes the typing back.
      await finishCommand(page);
      await page.keyboard.press('ControlOrMeta+z');
      await expect(draftOf(page)).not.toHaveText('Wave');
    });

    test('a composition the command cuts off does not come back', async ({ page }) => {
      await openText(page);
      const session = await page.context().newCDPSession(page);
      await session.send('Input.imeSetComposition', composing('ka'));
      await expect(draftOf(page)).toContainText('ka');
      await takeCommand(page, command);

      await session.send('Input.insertText', { text: 'か' });

      await expect(draftOf(page)).toHaveText('Wave');
      await expect(historyRows(page)).toHaveCount(1);
      await finishCommand(page);
      await typeAtEnd(page, '!');
      await expect(draftOf(page)).toHaveText('Wave!');
    });

    // Chromium marks the final input as composing and ends the composition after it, by which time the command is over.
    test('a composition refused during the command is not taken when it ends after it', async ({ page }) => {
      await openText(page);
      const session = await page.context().newCDPSession(page);
      await session.send('Input.imeSetComposition', composing('k'));
      await expect(draftOf(page)).toContainText('k');
      await takeCommand(page, command);
      await session.send('Input.imeSetComposition', composing('ka'));

      await finishCommand(page);
      await session.send('Input.insertText', { text: 'か' });

      await expect(draftOf(page)).toHaveText('Wave');
      await typeAtEnd(page, '!');
      await expect(draftOf(page)).toHaveText('Wave!');
      // What Commit draws and records is what a draft that met no composition draws.
      await button(page, 'Commit').click();
      await expect(draftOf(page)).toBeHidden();
      await expect(historyRows(page)).toHaveCount(2);
      const committed = await pixelsOf(page);
      await page.keyboard.press('ControlOrMeta+z');
      await expect.poll(() => pixelsOf(page)).not.toBe(committed);
      await placeText(page);
      await write(page, 'Wave!');
      await button(page, 'Commit').click();
      await expect(draftOf(page)).toBeHidden();
      await expect.poll(() => pixelsOf(page)).toBe(committed);
    });
  });

  test.describe(`under a ${command} command, a pending Crop`, () => {
    /** What must not change while the command holds the page. */
    const state = async (page: Page) => ({
      frame: await frameBox(page),
      pixels: await pixelsOf(page),
      size: await sizeOf(page),
      rows: await historyRows(page).count(),
    });

    for (const { what, from, to } of CROP_DRAGS) {
      test(`a drag ${what} changes nothing, and works after the command`, async ({ page }) => {
        await openCrop(page);
        const before = await state(page);
        await countCaptures(page);
        await takeCommand(page, command);

        await drag(page, from, to);

        expect(await state(page)).toEqual(before);
        expect(await capturesOf(page)).toBe(0);

        await finishCommand(page);
        await drag(page, from, to);
        await expect.poll(() => frameBox(page)).not.toEqual(before.frame);
        await page.keyboard.press('Enter');
        await expect(historyRows(page)).toHaveCount(2);
      });
    }

    test('Escape does not discard the frame', async ({ page }) => {
      await openCrop(page);
      const before = await state(page);
      await takeCommand(page, command);

      await page.keyboard.press('Escape');

      expect(await state(page)).toEqual(before);
      await expect(button(page, 'Clear')).toBeEnabled();
      await finishCommand(page);
      await page.keyboard.press('Escape');
      await expect(button(page, 'Clear')).toBeDisabled();
    });

    test('Enter neither applies nor discards the frame', async ({ page }) => {
      await openCrop(page);
      const before = await state(page);
      await takeCommand(page, command);

      await page.keyboard.press('Enter');

      expect(await state(page)).toEqual(before);
      await expect(button(page, 'Clear')).toBeEnabled();
      await finishCommand(page);
      await page.keyboard.press('Enter');
      await expect(historyRows(page)).toHaveCount(2);
      expect(await sizeOf(page)).not.toEqual(before.size);
    });
  });
}

/** A point `outward` pixels diagonally off the bottom right corner of an element, in canvas box coordinates. */
async function cornerOf(page: Page, element: Locator, outward: number): Promise<Point> {
  const canvas = (await getWorkspaceCanvas(page).boundingBox())!;
  const box = (await element.boundingBox())!;
  return [box.x + box.width + outward - canvas.x, box.y + box.height + outward - canvas.y];
}

/**
 * Waits until the frame covers the whole document again. An applied crop leaves the document centred in the canvas box, and
 * the frame is centred with it only once it has been measured against the new document.
 */
const frameSettled = (page: Page) =>
  expect
    .poll(async () => {
      const canvas = (await getWorkspaceCanvas(page).boundingBox())!;
      const frame = await frameBox(page);
      return frame ? Math.abs(frame.x + frame.width / 2 - (canvas.x + canvas.width / 2)) : null;
    })
    .toBeLessThan(2);

/**
 * Two applied crops, so that one Undo too many shows: Undo asked for mid-drag and then again after the release must leave
 * the first crop in place. Returns the size each step left.
 */
async function twoSteps(page: Page) {
  await choose(page, 'crop');
  await drag(page, [40, 40], [740, 540]);
  await page.keyboard.press('Enter');
  await expect(historyRows(page)).toHaveCount(2);
  const first = await sizeOf(page);
  // The frame now covers the whole cropped document, so the next crop is a resize from its corner.
  await frameSettled(page);
  const corner = await cornerOf(page, frameOf(page), -1);
  await drag(page, corner, [corner[0] - 150, corner[1] - 120]);
  await page.keyboard.press('Enter');
  await expect(historyRows(page)).toHaveCount(3);
  const second = await sizeOf(page);
  expect(second).not.toEqual(first);
  await frameSettled(page);
  return { first, second };
}

/** A press held on `from` and moved, Undo asked for, and only then the release. */
async function undoDuringDrag(page: Page, from: Point, to: Point) {
  const start = await onCanvas(page, from);
  const end = await onCanvas(page, to);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 6 });
  await page.keyboard.press('ControlOrMeta+z');
  const during = await sizeOf(page);
  await page.mouse.up();
  return during;
}

test.describe('a History command asked for during a drag', () => {
  test('is refused until a Crop drag is released', async ({ page }) => {
    const { first, second } = await twoSteps(page);
    const before = await frameBox(page);
    const corner = await cornerOf(page, frameOf(page), -1);

    expect(await undoDuringDrag(page, corner, [corner[0] - 80, corner[1] - 60])).toEqual(second);

    // The press was a real drag of the frame, and its release landed.
    await expect(button(page, 'Clear')).toBeEnabled();
    expect(await frameBox(page)).not.toEqual(before);

    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => sizeOf(page)).toEqual(first);
  });

  test('is refused until a Text drag is released, and so is the browser’s own undo', async ({ page }) => {
    const { first, second } = await twoSteps(page);
    await clickToolButton(page, 'text');
    await drag(page, [150, 100], [420, 240]);
    await write(page, 'Wave');
    const before = await draftShape(page);
    const nativeHistoryInputs = await watchNativeHistoryInput(page);
    const focused = () => page.evaluate(() => document.activeElement?.tagName);
    const corner = await cornerOf(page, draftOf(page), 4);
    const from = await onCanvas(page, corner);
    await countCaptures(page);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + 40, from.y + 30, { steps: 6 });

    // The press took the focus off the draft, so the keys are the page's, and the browser's undo reaches the draft unfocused.
    expect(await focused()).toBe('BODY');
    expect(await capturesOf(page)).toBeGreaterThan(0);
    const held = { draft: await draftShape(page), pixels: await pixelsOf(page), size: await sizeOf(page) };
    expect(held.size).toEqual(second);
    await page.keyboard.press('ControlOrMeta+z');
    await page.keyboard.press('ControlOrMeta+Shift+z');

    // The browser did try and was refused: without this, an unchanged draft would prove nothing.
    expect(await nativeHistoryInputs()).toContain('historyUndo prevented');
    expect({ draft: await draftShape(page), pixels: await pixelsOf(page), size: await sizeOf(page) }).toEqual(held);
    await page.mouse.up();

    // It was a real resize, and what was typed is still there.
    await expect.poll(async () => (await draftShape(page))?.box).not.toEqual(before?.box);
    expect((await draftShape(page))?.text).toBe('Wave');

    // With the drag over and the focus still on the page, the same key is History's again.
    expect(await focused()).toBe('BODY');
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => sizeOf(page)).toEqual(first);
    await expect(draftOf(page)).toBeHidden();
  });

  test('is not run from a Text draft with no drag either', async ({ page }) => {
    const { second } = await twoSteps(page);
    await clickToolButton(page, 'text');
    await drag(page, [150, 100], [420, 240]);
    const placeholder = (await draftShape(page))?.text;
    await write(page, 'Wave');
    expect(placeholder).not.toBe('Wave');

    await page.keyboard.press('ControlOrMeta+z');

    await expect.poll(async () => (await draftShape(page))?.text).toBe(placeholder);
    expect(await sizeOf(page)).toEqual(second);
  });
});

/** Commits the draft and opens its layer again: what the editor then shows is what was stored. */
async function commitAndReopen(page: Page) {
  const at = (await draftOf(page).boundingBox())!;
  await button(page, 'Commit').click();
  await expect(draftOf(page)).toBeHidden();
  await expect(historyRows(page)).toHaveCount(2);
  await page.mouse.click(at.x + 40, at.y + 40);
  await expect(draftOf(page)).toBeVisible();
}

/** Where the composition goes, as the keys that take the caret there from the end of 'Wave'. */
const COMPOSITIONS = [
  { where: 'at the end of the text', keys: [], stored: 'Waveき' },
  { where: 'inside the text', keys: ['ArrowLeft', 'ArrowLeft'], stored: 'Waきve' },
  { where: 'over the selected text', keys: ['ControlOrMeta+a'], stored: 'き' },
] as const;

test.describe('with no command, a composition', () => {
  for (const { where, keys, stored } of COMPOSITIONS) {
    test(`finished ${where} is stored by Commit`, async ({ page }) => {
      await openText(page);
      for (const key of keys) await page.keyboard.press(key);
      const session = await page.context().newCDPSession(page);
      await session.send('Input.imeSetComposition', composing('ki'));
      await session.send('Input.insertText', { text: 'き' });
      await expect(draftOf(page)).toHaveText(stored);

      await commitAndReopen(page);

      await expect(draftOf(page)).toHaveText(stored);
    });
  }

  test('finished is there for the next key', async ({ page }) => {
    await openText(page);
    const session = await page.context().newCDPSession(page);
    await session.send('Input.imeSetComposition', composing('ki'));
    await session.send('Input.insertText', { text: 'き' });

    await page.keyboard.type('?');

    await expect(draftOf(page)).toHaveText('Waveき?');
  });

  test('cancelled leaves the text as it was', async ({ page }) => {
    await openText(page);
    const session = await page.context().newCDPSession(page);
    await session.send('Input.imeSetComposition', composing('ki'));
    await expect(draftOf(page)).toHaveText('Waveki');

    await session.send('Input.imeSetComposition', composing(''));

    await expect(draftOf(page)).toHaveText('Wave');
    await commitAndReopen(page);
    await expect(draftOf(page)).toHaveText('Wave');
  });

  test('cancelled over the untouched placeholder leaves nothing to commit', async ({ page }) => {
    await choose(page, 'text');
    await placeText(page);
    await draftOf(page).focus();
    const session = await page.context().newCDPSession(page);
    await session.send('Input.imeSetComposition', composing('ki'));
    await expect(draftOf(page)).toContainText('ki');

    await session.send('Input.imeSetComposition', composing(''));

    // The composition replaced the selected placeholder, so the draft is left empty: there is no text to commit.
    await expect(draftOf(page)).toHaveText('');
    await expect(button(page, 'Commit')).toBeDisabled();
    await button(page, 'Cancel').click();
    await expect(draftOf(page)).toBeHidden();
    await expect(historyRows(page)).toHaveCount(1);
  });
});
