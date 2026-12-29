import { expect, test, type Page } from './fixtures/extended-test';
import { clickToolButton } from './helpers/toolbar-helpers';

/**
 * PEWORK-1780: the options bar at the one width where it has no room to spare, with More closed. A value that needs
 * more room than the last one would push a control into More under the pointer. `toolbar-stable-values.spec.ts`
 * measures with the More panel open, so it cannot see that.
 */

const SLIDER = '#tracking-slider';
const FOLLOWING = '#text-bold';
const READOUT = '[data-testid="tracking-readout"]';

interface BarSample {
  value: string;
  readout: string;
  visible: boolean;
  slider: number[];
  following: number[];
  inMore: number[];
}

const twoFrames = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((done) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            done();
          });
        });
      })
  );

const inMore = (page: Page) => page.locator(SLIDER).evaluate((input) => !!input.closest('[data-bar-overflow]'));

/** Resizes and returns once the bar has read the same for three looks in a row. */
const atWidth = async (page: Page, width: number) => {
  await page.setViewportSize({ width, height: 900 });
  let previous = '';
  let same = 0;
  await expect
    .poll(async () => {
      await twoFrames(page);
      const now = await page
        .locator(SLIDER)
        .evaluate((input) => `${!!input.closest('[data-bar-overflow]')} ${input.getBoundingClientRect().x}`);
      same = now === previous ? same + 1 : 0;
      previous = now;
      return same;
    })
    .toBeGreaterThanOrEqual(2);
};

/** A width reached from a much wider window, so that no earlier More button is left to decide the answer. */
const fromWide = async (page: Page, width: number) => {
  await atWidth(page, 2600);
  await atWidth(page, width);
};

/** The narrowest viewport at which the tracking slider stays on the bar. */
async function thresholdWidth(page: Page): Promise<number> {
  let low = 800;
  let high = 2600;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    await fromWide(page, middle);
    if (await inMore(page)) low = middle + 1;
    else high = middle;
  }
  await fromWide(page, low - 1);
  expect(await inMore(page), 'one pixel narrower moves the slider into More').toBe(true);
  await fromWide(page, low);
  expect(await inMore(page)).toBe(false);
  return low;
}

/** Records the bar on every frame until `stop` is read. */
async function recordFrames(page: Page): Promise<() => Promise<BarSample[]>> {
  await page.evaluate(
    ({ slider, following, readout }) => {
      const input = document.querySelector<HTMLInputElement>(slider)!;
      const next = document.querySelector<HTMLElement>(following)!;
      const text = document.querySelector<HTMLElement>(readout)!;
      const row = input.closest<HTMLElement>('[data-bar-row]')!;
      const box = (element: Element) => {
        const rect = element.getBoundingClientRect();
        return [rect.x, rect.y, rect.width, rect.height].map((n) => Math.round(n * 2) / 2);
      };
      const trace: BarSample[] = [];
      const state = { running: true };
      const frame = () => {
        if (!state.running) return;
        trace.push({
          value: input.value,
          readout: text.textContent?.trim() ?? '',
          visible: input.checkVisibility(),
          slider: box(input),
          following: box(next),
          inMore: Array.from(row.children).flatMap((child, i) => (child.hasAttribute('data-bar-overflow') ? [i] : [])),
        });
        requestAnimationFrame(frame);
      };
      frame();
      Object.assign(window, { barTrace: { trace, state } });
    },
    { slider: SLIDER, following: FOLLOWING, readout: READOUT }
  );
  return () =>
    page.evaluate(() => {
      const { trace, state } = (window as unknown as { barTrace: { trace: BarSample[]; state: { running: boolean } } })
        .barTrace;
      state.running = false;
      return trace;
    });
}

/** Keyboard to both ends, then a pointer drag across the whole track. */
async function sweepTracking(page: Page): Promise<BarSample[]> {
  const slider = page.locator(SLIDER);
  const stop = await recordFrames(page);
  await slider.focus();
  for (const key of ['Home', 'ArrowRight', 'End', 'ArrowLeft', 'Home']) {
    await slider.press(key);
    await twoFrames(page);
  }
  // A slider already pushed into More has no box to drag; the frames recorded so far show how it got there.
  const box = await slider.boundingBox();
  if (box) {
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + 8, y);
    await page.mouse.down();
    for (let step = 1; step <= 24; step += 1) {
      await page.mouse.move(box.x + 8 + ((box.width - 16) * step) / 24, y);
      await twoFrames(page);
    }
    await page.mouse.up();
    await twoFrames(page);
  }
  return stop();
}

/** How each frame differs from the first one in layout; the value and its text are free to change. */
const movedFrames = (trace: BarSample[]) => {
  const layout = ({ visible, slider, following, inMore: more }: BarSample) =>
    JSON.stringify({ visible, slider, following, more });
  return trace
    .filter((sample) => layout(sample) !== layout(trace[0]))
    .map((sample) => `${sample.value}: ${layout(sample)}`);
};

const openTextTool = async (page: Page) => {
  await page.goto('/');
  await clickToolButton(page, 'text');
  await expect(page.locator(SLIDER)).toBeAttached();
  await expect(page.getByTestId('tracking-readout')).toHaveText('0');
};

test.describe('options bar at its overflow width', () => {
  test.describe.configure({ timeout: 90_000 });

  test('no tracking value moves a control or sends one to More', async ({ page }) => {
    await openTextTool(page);
    await thresholdWidth(page);

    const trace = await sweepTracking(page);

    const values = new Set(trace.map((sample) => sample.value));
    for (const value of ['-1000', '-999', '999', '1000']) expect(values).toContain(value);
    expect(values.size).toBeGreaterThan(20);
    expect(trace.filter((sample) => sample.readout !== sample.value)).toEqual([]);
    expect(trace[0].visible).toBe(true);
    expect(movedFrames(trace)).toEqual([]);
    await expect(page.getByRole('button', { name: 'More options' })).toHaveCount(0);
  });

  // Control for the test above: the same sweep, with a readout that grows with its text.
  test('the sweep does see a readout that pushes a control into More', async ({ page }) => {
    await openTextTool(page);
    await page.addStyleTag({
      content: `${READOUT} { width: auto !important; min-width: 0 !important; letter-spacing: 8px !important; }`,
    });
    await thresholdWidth(page);

    const trace = await sweepTracking(page);

    expect(new Set(trace.map((sample) => sample.inMore.join())).size).toBeGreaterThan(1);
    expect(movedFrames(trace).length).toBeGreaterThan(0);
  });

  // Known defect: once More is shown it takes room from the row it is measured against, so a window that grows to
  // this width keeps the slider in More, and one that shrinks to it keeps the slider on the bar.
  test('a window width shows the same bar whether it was reached by growing or shrinking', async ({ page }) => {
    await openTextTool(page);
    const width = await thresholdWidth(page);

    await atWidth(page, 800);
    await atWidth(page, width);

    test.fail(); // Only from here: a failure above is not the known defect.
    expect(await inMore(page)).toBe(false);
  });

  test('the widest shape thickness fits its readout without overflow', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/');
    await clickToolButton(page, 'shape');
    const slider = page.locator('#thickness-slider');
    await expect(slider).toBeAttached();
    // Seven characters, the longest this control can show: 499.5px.
    await slider.evaluate((input: HTMLInputElement) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '499.5');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const readout = page.locator('label[for="thickness-slider"] > span');
    await expect(readout).toHaveText('499.5px');
    const overflow = () =>
      readout.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return range.getBoundingClientRect().width - element.getBoundingClientRect().width;
      });
    const more = page.getByRole('button', { name: 'More options' });
    if (await slider.evaluate((input) => !!input.closest('[data-bar-overflow]'))) await more.click();
    await expect(readout).toBeVisible();

    expect(await overflow(), 'glyphs wider than the reserved width, in CSS px').toBeLessThanOrEqual(1);
  });
});
