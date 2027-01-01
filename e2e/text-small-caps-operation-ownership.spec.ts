/**
 * PEWORK-2095 (PE1672 A4): a Small Caps draft schedules its own retries, so no second input is needed for it to draw. While
 * a command holds the page, a retry already scheduled must do no rendering and no painting.
 *
 * Native canvas, the real Text tool and the real page scope; the command is taken on the page directly because no command
 * takes one yet. The retry is the app's own: one `drawImage` on the document canvas throws once, the app schedules, and
 * the test holds the callback back and runs it by hand, so nothing here waits on a timer. The two retries are told apart
 * by the names in their source, which the dev server keeps; a capture that matched nothing fails before anything is asserted.
 *
 * RED ON PURPOSE, until the retries ask the page: the held cases are marked `test.fail` at their last step, after every
 * other part of the journey has been checked. Delete that one line when the retries are closed.
 */
import { E2E_DEFAULT_DOCUMENT_STORAGE_KEY } from '../src/testing/e2e-startup.ts';
import { drawLine, getWorkspaceCanvas } from './helpers/canvas-helpers';
import { clickToolButton } from './helpers/toolbar-helpers';
import { type Browser, expect, type Page, test } from './fixtures/extended-test';

/** The injected fault's whole message, and the one console entry `console-police.ts` accepts for this spec. */
const FAULT = 'pe2095-test-owned-composite-fault';

/** `draw-only` is `useLayer`'s repaint of a new draft; `republish` is the Text tool rendering an edited layer again. */
type Route = 'draw-only' | 'republish';
type Command = 'ready' | 'waiting' | 'draining';

type Probe = {
  held: { id: number; route: Route; run: () => void }[];
  renders: number;
  paints: number;
  surfaces: number;
  tagging: boolean;
};
type ProbeWindow = Window & { __pe2095: Probe; __pe2095Finish: () => void };

const draftOf = (page: Page) => page.getByTestId('text-edit-overlay');
const historyRows = (page: Page) => page.getByTitle('Click to go back to this state');

/** Every pixel of the document canvas, as one number, and how many of them are ink. */
const canvasState = (page: Page) =>
  getWorkspaceCanvas(page).evaluate((element) => {
    const canvas = element as HTMLCanvasElement;
    const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
    let digest = 0;
    let ink = 0;
    for (let i = 0; i < data.length; i += 4) {
      digest = (Math.imul(digest, 31) + data[i]! + data[i + 1]! * 3 + data[i + 2]! * 7 + data[i + 3]! * 11) >>> 0;
      if (data[i + 3]! > 0 && data[i]! < 100) ink += 1;
    }
    return { digest, ink };
  });

/** A Small Caps draft saying 'Wave', painted: a new one, or an existing type layer opened again. */
async function openDraft(page: Page, route: Route) {
  await page.goto('/');
  await clickToolButton(page, 'text');
  await expect(page.locator('#text-color')).toBeVisible();
  const box = (await getWorkspaceCanvas(page).boundingBox())!;
  await drawLine(page, box, 150, 60, 520, 240, { steps: 5 });
  await page.getByRole('button', { name: 'Small Caps', exact: true }).click();
  await draftOf(page).focus();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Wave');
  if (route === 'republish') {
    const at = (await draftOf(page).boundingBox())!;
    await page.getByRole('button', { name: 'Commit', exact: true }).click();
    await expect(draftOf(page)).toBeHidden();
    await page.mouse.click(at.x + 40, at.y + 40);
    await draftOf(page).focus();
    await page.keyboard.press('End');
  }
  await expect(getWorkspaceCanvas(page)).toHaveAttribute('data-presentation-preview-layer-count', '1');
  await expect.poll(async () => (await canvasState(page)).ink).toBeGreaterThan(0);
}

/** Holds the app's retries back, counts what draws, and makes the next paint of the document canvas throw once. */
const arm = (page: Page) =>
  page.evaluate((fault) => {
    const probe: Probe = { held: [], renders: 0, paints: 0, surfaces: 0, tagging: true };
    (window as unknown as ProbeWindow).__pe2095 = probe;

    // A held timer has an id of its own and can be cancelled, as a browser's would be.
    const later = window.setTimeout.bind(window);
    const cancel = window.clearTimeout.bind(window);
    let lastHeld = 0;
    window.setTimeout = ((handler: TimerHandler, delay?: number, ...rest: unknown[]) => {
      const source = typeof handler === 'function' ? String(handler) : '';
      const route = source.includes('smallCapsDraftRetry')
        ? 'republish'
        : source.includes('smallCapsPresentationRetry')
          ? 'draw-only'
          : null;
      if (!route) return later(handler, delay, ...rest);
      probe.held.push({ id: --lastHeld, route, run: handler as () => void });
      return lastHeld;
    }) as typeof window.setTimeout;
    window.clearTimeout = ((id?: number) => {
      const at = probe.held.findIndex((entry) => entry.id === id);
      if (at < 0) cancel(id);
      else probe.held.splice(at, 1);
    }) as typeof window.clearTimeout;

    let faulted = false;
    // The failed paint is reported twice, by the renderer and by the publisher, and the publisher's report says nothing of
    // the cause. The reports between the fault and the scheduled retry are tagged with the token `console-police.ts`
    // accepts; a console error at any other time, or with other words, still fails the test.
    const report = console.error.bind(console);
    console.error = (...args: unknown[]) => {
      const cause = args[1] as { message?: string } | undefined;
      const ofTheFault = cause === undefined || cause.message === fault;
      if (faulted && probe.tagging && ofTheFault && args[0] === 'Unable to publish runtime layer presentation') {
        report(`${args[0]} [${fault}]`);
        return;
      }
      report(...args);
    };
    const contexts = [CanvasRenderingContext2D.prototype, OffscreenCanvasRenderingContext2D.prototype];
    for (const context of contexts as unknown as Record<string, (...args: unknown[]) => unknown>[]) {
      const fillText = context.fillText!;
      const drawImage = context.drawImage!;
      context.fillText = function (this: unknown, ...args: unknown[]) {
        probe.renders += 1;
        return fillText.apply(this, args);
      };
      context.drawImage = function (this: { canvas?: HTMLCanvasElement }, ...args: unknown[]) {
        if (this.canvas?.dataset?.testid === 'workspace-canvas') {
          probe.paints += 1;
          if (!faulted) {
            faulted = true;
            throw new DOMException(fault, 'InvalidStateError');
          }
        }
        return drawImage.apply(this, args);
      };
    }
    // A private surface made or resized is work too, even if nothing is then drawn with it.
    for (const side of ['width', 'height'] as const) {
      const property = Object.getOwnPropertyDescriptor(OffscreenCanvas.prototype, side)!;
      Object.defineProperty(OffscreenCanvas.prototype, side, {
        ...property,
        set(this: OffscreenCanvas, value: number) {
          probe.surfaces += 1;
          property.set!.call(this, value);
        },
      });
    }
    window.OffscreenCanvas = new Proxy(window.OffscreenCanvas, {
      construct(real, args, newTarget) {
        probe.surfaces += 1;
        return Reflect.construct(real, args, newTarget) as OffscreenCanvas;
      },
    });
  }, FAULT);

const heldRoutes = (page: Page) =>
  page.evaluate(() => (window as unknown as ProbeWindow).__pe2095.held.map((entry) => entry.route));

/** One more letter, whose paint fails: the app now has a retry scheduled, which the test holds. */
async function typeIntoTheFault(page: Page, route: Route) {
  await arm(page);
  await draftOf(page).focus();
  await page.keyboard.type('s');
  await expect.poll(() => heldRoutes(page)).toEqual([route]);
  await page.evaluate(() => {
    (window as unknown as ProbeWindow).__pe2095.tagging = false;
  });
}

/** Runs the held callbacks, and says what they did. */
const runHeld = (page: Page) =>
  page.evaluate(() => {
    const probe = (window as unknown as ProbeWindow).__pe2095;
    probe.renders = probe.paints = probe.surfaces = 0;
    const queued = probe.held.splice(0);
    for (const entry of queued) entry.run();
    return {
      ran: queued.map((entry) => entry.route),
      renders: probe.renders,
      paints: probe.paints,
      surfaces: probe.surfaces,
    };
  });

/** Takes a command on the real page scope, in one of the states in which it holds the page. */
const takeCommand = (page: Page, command: Command) =>
  page.evaluate(async (state) => {
    const url = '/src/contexts/open-physical-scope.ts';
    const module = (await import(/* @vite-ignore */ url)) as typeof import('../src/contexts/open-physical-scope.ts');
    const scope = module.openPhysicalScope();
    const earlier = state === 'waiting' ? scope.holdHeavy('background presentation', { optional: true }) : null;
    const result = scope.holdOperation('undo');
    if (!('held' in result)) throw new Error(`the command was refused: ${result.refused}`);
    const { held } = result;
    let finish = () => {
      held.release();
      earlier?.();
    };
    if (state === 'draining') {
      const child = module.beginHeavyResource(held.owner);
      if (!child) throw new Error('the command took no child');
      held.release();
      finish = () => child.finish();
    }
    (window as unknown as ProbeWindow).__pe2095Finish = finish;
    return { holdsPage: scope.operationHeld(), waiting: held.pending() };
  }, command);

const finishCommand = (page: Page) => page.evaluate(() => (window as unknown as ProbeWindow).__pe2095Finish());

async function commit(page: Page) {
  await page.getByRole('button', { name: 'Commit', exact: true }).click();
  await expect(draftOf(page)).toBeHidden();
  await expect(getWorkspaceCanvas(page)).toHaveAttribute('data-presentation-preview-layer-count', '0');
}

/** The committed pixels of the same journey with no fault and no command, on a page of its own. */
async function undisturbedCommit(browser: Browser, route: Route, text: string) {
  // A context of its own: a second page of this one would be offered the first page's unsaved work.
  const context = await browser.newContext();
  // The two things `extended-test.ts` sets before a page starts: a returning visitor, on the test document.
  await context.addInitScript((documentKey) => {
    window.localStorage.setItem('lightshopy_landing_viewed', 'true');
    window.sessionStorage.setItem(documentKey, '1');
  }, E2E_DEFAULT_DOCUMENT_STORAGE_KEY);
  const other = await context.newPage();
  await openDraft(other, route);
  await draftOf(other).focus();
  await other.keyboard.type(text);
  await commit(other);
  const state = await canvasState(other);
  await context.close();
  return state;
}

for (const route of ['draw-only', 'republish'] as const) {
  test.describe(`a Small Caps ${route} retry`, () => {
    test('renders and paints the draft when nothing holds the page', async ({ page }) => {
      await openDraft(page, route);
      await typeIntoTheFault(page, route);
      const before = await canvasState(page);

      const work = await runHeld(page);

      expect(work.ran).toEqual([route]);
      expect(work.paints).toBeGreaterThan(0);
      if (route === 'republish') expect(work.renders).toBeGreaterThan(0);
      expect((await canvasState(page)).ink, 'the new letter is on the canvas').toBeGreaterThan(before.ink);
    });

    test('is cancelled, or does nothing, once Commit has consumed the draft', async ({ page }) => {
      await openDraft(page, route);
      await typeIntoTheFault(page, route);
      await commit(page);
      const before = await canvasState(page);
      const rows = await historyRows(page).count();

      await runHeld(page);

      expect(await canvasState(page)).toEqual(before);
      await expect(historyRows(page)).toHaveCount(rows);
      await expect(draftOf(page)).toBeHidden();
    });

    for (const command of ['ready', 'waiting', 'draining'] as const) {
      test(`does nothing while a ${command} command holds the page`, async ({ page, browser, consolePolice }) => {
        await openDraft(page, route);
        const rows = await historyRows(page).count();
        await typeIntoTheFault(page, route);
        const text = await draftOf(page).textContent();
        const frame = await draftOf(page).boundingBox();
        const before = await canvasState(page);
        expect(await takeCommand(page, command)).toEqual({ holdsPage: true, waiting: command === 'waiting' });

        const work = await runHeld(page);
        const during = await canvasState(page);

        await expect(historyRows(page)).toHaveCount(rows);
        expect(await draftOf(page).textContent()).toBe(text);
        expect(await draftOf(page).boundingBox()).toEqual(frame);

        // After the command the retry is put off, not dropped: with no further input the new letter still appears. Then
        // typing and Commit work as if nothing had happened: one History entry, the same pixels.
        await finishCommand(page);
        await runHeld(page);
        await expect.poll(async () => (await canvasState(page)).ink).toBeGreaterThan(before.ink);
        await draftOf(page).focus();
        await page.keyboard.type('!');
        await commit(page);
        await expect(historyRows(page)).toHaveCount(rows + 1);
        expect(await canvasState(page)).toEqual(await undisturbedCommit(browser, route, 's!'));

        // A marked failure hides what fails after the body, so the console is judged here first.
        consolePolice.assertClean(test.info());
        test.fail(true, 'PEWORK-2095: the retry still renders and paints under the command');
        const { renders, paints, surfaces } = work;
        expect({ renders, paints, surfaces, during }).toEqual({ renders: 0, paints: 0, surfaces: 0, during: before });
      });
    }
  });
}
