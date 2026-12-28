import { expect, test, type Page } from './fixtures/extended-test';
import { clickToolButton, withBarMore } from './helpers/toolbar-helpers';

const STABLE_LAYOUT_TOLERANCE_CSS_PX = 0.5;
const TOOLBAR_TEST_TIMEOUT_MS = 60_000;

interface ToolbarLayoutSelectors {
  slider: string;
  readout: string;
  following: string;
  readoutSuffix?: string;
}

interface ToolbarLayoutSample {
  value: string;
  readoutText: string;
  sliderX: number;
  readoutX: number;
  readoutWidth: number;
  readoutScrollWidth: number;
  followingX: number;
}

async function readToolbarLayout(page: Page, selectors: ToolbarLayoutSelectors): Promise<ToolbarLayoutSample> {
  return await page.evaluate((query) => {
    const slider = document.querySelector<HTMLInputElement>(query.slider);
    const readout = document.querySelector<HTMLElement>(query.readout);
    const following = document.querySelector<HTMLElement>(query.following);
    if (!slider || !readout || !following) throw new Error('Numeric toolbar controls are not mounted');

    const sliderRect = slider.getBoundingClientRect();
    const readoutRect = readout.getBoundingClientRect();
    const followingRect = following.getBoundingClientRect();
    return {
      value: slider.value,
      readoutText: readout.textContent?.trim() ?? '',
      sliderX: sliderRect.x,
      readoutX: readoutRect.x,
      readoutWidth: readoutRect.width,
      readoutScrollWidth: readout.scrollWidth,
      followingX: followingRect.x,
    };
  }, selectors);
}

async function captureRangeDrag(
  page: Page,
  rangeSlider: import('./fixtures/extended-test').Locator,
  selectors: ToolbarLayoutSelectors
): Promise<ToolbarLayoutSample[]> {
  const box = await rangeSlider.boundingBox();
  if (!box) throw new Error(`The range control ${selectors.slider} has no visible bounds`);

  await page.evaluate((query) => {
    const slider = document.querySelector<HTMLInputElement>(query.slider);
    const readout = document.querySelector<HTMLElement>(query.readout);
    const following = document.querySelector<HTMLElement>(query.following);
    if (!slider || !readout || !following) throw new Error('Numeric toolbar controls are not mounted');

    const trace: ToolbarLayoutSample[] = [];
    let sampling = false;
    const measure = (): ToolbarLayoutSample => {
      const sliderRect = slider.getBoundingClientRect();
      const readoutRect = readout.getBoundingClientRect();
      const followingRect = following.getBoundingClientRect();
      return {
        value: slider.value,
        readoutText: readout.textContent?.trim() ?? '',
        sliderX: sliderRect.x,
        readoutX: readoutRect.x,
        readoutWidth: readoutRect.width,
        readoutScrollWidth: readout.scrollWidth,
        followingX: followingRect.x,
      };
    };
    const sampleFrame = () => {
      if (!sampling) return;
      trace.push(measure());
      requestAnimationFrame(sampleFrame);
    };
    slider.addEventListener(
      'pointerdown',
      () => {
        sampling = true;
        sampleFrame();
      },
      { once: true }
    );
    document.addEventListener(
      'pointerup',
      () => {
        if (sampling) {
          sampling = false;
          trace.push(measure());
        }
      },
      { once: true, capture: true }
    );
    (window as Window & { __toolbarNumericLayoutTrace?: ToolbarLayoutSample[] }).__toolbarNumericLayoutTrace = trace;
  }, selectors);

  const y = box.y + box.height / 2;
  const leftThumb = box.x + 8;
  const rightThumb = box.x + box.width - 8;
  await page.mouse.move(leftThumb, y);
  await page.mouse.down();
  const steps = 32;
  for (let step = 1; step <= steps; step += 1) {
    const x = leftThumb + ((rightThumb - leftThumb) * step) / steps;
    await page.mouse.move(x, y);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => resolve());
        })
    );
  }
  await page.mouse.up();

  return await page.evaluate(
    () => (window as Window & { __toolbarNumericLayoutTrace?: ToolbarLayoutSample[] }).__toolbarNumericLayoutTrace ?? []
  );
}

function expectStableTrace(
  trace: ToolbarLayoutSample[],
  baseline: ToolbarLayoutSample,
  label: string,
  readoutSuffix = ''
): void {
  expect(trace.length, `${label}: the real drag should cover intermediate animation frames`).toBeGreaterThanOrEqual(24);
  for (const sample of trace) {
    expect(sample.readoutText, `${label}: readout should match slider value ${sample.value}`).toBe(
      `${sample.value}${readoutSuffix}`
    );
    expect(
      Math.abs(sample.sliderX - baseline.sliderX),
      `${label}: slider shifted at value ${sample.value}`
    ).toBeLessThanOrEqual(STABLE_LAYOUT_TOLERANCE_CSS_PX);
    expect(
      Math.abs(sample.followingX - baseline.followingX),
      `${label}: following control shifted at value ${sample.value}`
    ).toBeLessThanOrEqual(STABLE_LAYOUT_TOLERANCE_CSS_PX);
    expect(
      Math.abs(sample.readoutX - baseline.readoutX),
      `${label}: readout shifted at value ${sample.value}`
    ).toBeLessThanOrEqual(STABLE_LAYOUT_TOLERANCE_CSS_PX);
    expect(
      Math.abs(sample.readoutWidth - baseline.readoutWidth),
      `${label}: readout width changed at value ${sample.value}`
    ).toBeLessThanOrEqual(STABLE_LAYOUT_TOLERANCE_CSS_PX);
    expect(
      sample.readoutScrollWidth - sample.readoutWidth,
      'readout text overflowed its reserved width'
    ).toBeLessThanOrEqual(1);
  }
}

test.describe('stable numeric toolbar readouts', () => {
  test.describe.configure({ timeout: TOOLBAR_TEST_TIMEOUT_MS });

  for (const viewportWidth of [1280, 1920]) {
    test(`Text tracking keeps following controls fixed while dragging across digit boundaries at ${viewportWidth}px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: viewportWidth, height: 900 });
      await page.goto('/');
      await clickToolButton(page, 'text');
      await expect(page.locator('#font-size-input'), 'the Text options bar should be mounted').toBeVisible();

      await withBarMore(page, async () => {
        const selectors = {
          slider: '#tracking-slider',
          readout: '[data-testid="tracking-readout"]',
          following: '#text-bold',
        };
        const slider = page.locator(selectors.slider);
        const readout = page.getByTestId('tracking-readout');

        await slider.focus();
        await slider.press('Home');
        await expect(slider).toHaveValue('-1000');
        await expect(readout).toHaveText('-1000');

        const baseline = await readToolbarLayout(page, selectors);
        const trace = await captureRangeDrag(page, slider, selectors);

        await expect(slider).toHaveValue('1000');
        await expect(readout).toHaveText('1000');
        expect(trace[0]?.value).toBe('-1000');
        expect(trace.at(-1)?.value).toBe('1000');
        expect(trace.some((sample) => sample.value.startsWith('-') && sample.value.length === 4)).toBe(true);
        expect(trace.some((sample) => sample.value.length === 4 && !sample.value.startsWith('-'))).toBe(true);
        expectStableTrace(trace, baseline, `Text tracking at ${viewportWidth}px`);

        await slider.focus();
        await slider.press('Home');
        await expect(slider).toHaveValue('-1000');
        await slider.press('ArrowRight');
        await expect(slider).toHaveValue('-999');
        await expect(readout).toHaveText('-999');
        const keyboardMinimum = await readToolbarLayout(page, selectors);
        expect(Math.abs(keyboardMinimum.readoutWidth - baseline.readoutWidth)).toBeLessThanOrEqual(
          STABLE_LAYOUT_TOLERANCE_CSS_PX
        );
        expect(Math.abs(keyboardMinimum.followingX - baseline.followingX)).toBeLessThanOrEqual(
          STABLE_LAYOUT_TOLERANCE_CSS_PX
        );

        await slider.press('End');
        await expect(slider).toHaveValue('1000');
        await expect(readout).toHaveText('1000');
        const keyboardMaximum = await readToolbarLayout(page, selectors);
        expect(Math.abs(keyboardMaximum.readoutWidth - baseline.readoutWidth)).toBeLessThanOrEqual(
          STABLE_LAYOUT_TOLERANCE_CSS_PX
        );
        expect(Math.abs(keyboardMaximum.followingX - baseline.followingX)).toBeLessThanOrEqual(
          STABLE_LAYOUT_TOLERANCE_CSS_PX
        );
      });
    });
  }

  test('Paint size and opacity keep their sliders fixed across px and percent digit changes', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/');
    await clickToolButton(page, 'brush');

    await withBarMore(page, async () => {
      const cases = [
        {
          label: 'Paint size',
          selectors: {
            slider: '#brush-size',
            readout: 'label[for="brush-size"] > span',
            following: '#brush-opacity',
            readoutSuffix: 'px',
          },
          min: '1',
          max: '500',
          minText: '1px',
          maxText: '500px',
        },
        {
          label: 'Paint opacity',
          selectors: {
            slider: '#brush-opacity',
            readout: 'label[for="brush-opacity"] > span',
            following: '#brush-smoothing',
            readoutSuffix: '%',
          },
          min: '0',
          max: '100',
          minText: '0%',
          maxText: '100%',
        },
      ] as const;

      for (const scenario of cases) {
        const slider = page.locator(scenario.selectors.slider);
        const readout = page.locator(scenario.selectors.readout);
        await expect(slider, `${scenario.label} slider should be mounted`).toBeVisible();
        await slider.focus();
        await slider.press('Home');
        await expect(slider).toHaveValue(scenario.min);
        await expect(readout).toHaveText(scenario.minText);

        const baseline = await readToolbarLayout(page, scenario.selectors);
        const trace = await captureRangeDrag(page, slider, scenario.selectors);

        expect(trace[0]?.value).toBe(scenario.min);
        expect(trace.at(-1)?.value).toBe(scenario.max);
        await expect(slider).toHaveValue(scenario.max);
        await expect(readout).toHaveText(scenario.maxText);
        expect(trace.some((sample) => sample.value.length > scenario.min.length)).toBe(true);
        expectStableTrace(trace, baseline, scenario.label, scenario.selectors.readoutSuffix);

        await slider.press('End');
        await expect(slider).toHaveValue(scenario.max);
        await expect(readout).toHaveText(scenario.maxText);
        const keyboardMaximum = await readToolbarLayout(page, scenario.selectors);
        expect(Math.abs(keyboardMaximum.readoutWidth - baseline.readoutWidth)).toBeLessThanOrEqual(
          STABLE_LAYOUT_TOLERANCE_CSS_PX
        );
        expect(Math.abs(keyboardMaximum.followingX - baseline.followingX)).toBeLessThanOrEqual(
          STABLE_LAYOUT_TOLERANCE_CSS_PX
        );

        await slider.press('Home');
        await expect(slider).toHaveValue(scenario.min);
        const keyboardMinimum = await readToolbarLayout(page, scenario.selectors);
        expect(Math.abs(keyboardMinimum.readoutWidth - baseline.readoutWidth)).toBeLessThanOrEqual(
          STABLE_LAYOUT_TOLERANCE_CSS_PX
        );
        expect(Math.abs(keyboardMinimum.followingX - baseline.followingX)).toBeLessThanOrEqual(
          STABLE_LAYOUT_TOLERANCE_CSS_PX
        );
      }
    });
  });

  test('Levels signed percent readout stays fixed across pointer and keyboard changes', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto('/');
    await page.getByTestId('header-image-menu-button').click();
    await page.getByTestId('image-menu-adjustments-button').click();
    await page.getByTestId('image-menu-adjustments-brightness-contrast-button').click();

    const selectors = {
      slider: '#brightness-slider',
      readout: 'label[for="brightness-slider"] > span',
      following: '#contrast-slider',
      readoutSuffix: '%',
    };
    const slider = page.locator(selectors.slider);
    const readout = page.locator(selectors.readout);
    await expect(slider).toBeVisible();

    const minimum = (await slider.getAttribute('min')) ?? '';
    const maximum = (await slider.getAttribute('max')) ?? '';
    await slider.focus();
    await slider.press('Home');
    await expect(slider).toHaveValue(minimum);
    await expect(readout).toHaveText(minimum + '%');

    const baseline = await readToolbarLayout(page, selectors);
    const trace = await captureRangeDrag(page, slider, selectors);
    expect(trace[0]?.value).toBe(minimum);
    expect(trace.some((sample) => Number(sample.value) < 0)).toBe(true);
    expect(trace.some((sample) => Number(sample.value) > 0)).toBe(true);
    expectStableTrace(trace, baseline, 'Levels brightness', '%');

    await slider.press('End');
    await expect(slider).toHaveValue(maximum);
    await expect(readout).toHaveText(maximum + '%');
    const keyboardMaximum = await readToolbarLayout(page, selectors);
    expect(Math.abs(keyboardMaximum.readoutWidth - baseline.readoutWidth)).toBeLessThanOrEqual(
      STABLE_LAYOUT_TOLERANCE_CSS_PX
    );
    expect(Math.abs(keyboardMaximum.followingX - baseline.followingX)).toBeLessThanOrEqual(
      STABLE_LAYOUT_TOLERANCE_CSS_PX
    );
  });
});
