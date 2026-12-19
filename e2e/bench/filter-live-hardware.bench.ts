import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import sharp from 'sharp';
import { expect, test, type Page } from '@playwright/test';
import { getWorkspaceCanvas, readWorkspaceDocumentSize } from '../helpers/canvas-helpers';
import { expectNoDiscardPrompt } from '../helpers/discard-prompt';

/**
 * Native interaction measurements. Screenshots include browser capture overhead, so the recorded
 * intervals are observed upper bounds. A renderer name alone never qualifies a filter.
 */
const enabled = process.env.PH_BENCH === '1';
const cases = [
  { type: 'blur.gaussian', category: 'blur', menu: 'gaussian-blur' },
  { type: 'sharpen.unsharp-mask', category: 'sharpen', menu: 'unsharp-mask' },
  { type: 'other.high-pass', category: 'other', menu: 'high-pass' },
  { type: 'other.fringe-reduction', category: 'other', menu: 'reduce-color-fringing' },
] as const;
const sizes = [
  { width: 1000, height: 1000 },
  { width: 2000, height: 2000 },
  { width: 4000, height: 3000 },
  { width: 6000, height: 4000 },
];

async function photo(width: number, height: number, file: string) {
  const data = Buffer.allocUnsafe(width * height * 3);
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      data[i++] = (x * 7 + y * 3) & 255;
      data[i++] = ((x * 5) ^ (y * 11)) & 255;
      data[i++] = ((x + y * 13) ^ ((x * y) >> 6)) & 255;
    }
  }
  await sharp(data, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 1 })
    .toFile(file);
}

async function openPhoto(page: Page, file: string, size: { width: number; height: number }) {
  await page.addInitScript(() => {
    localStorage.setItem('lightshopy_landing_viewed', 'true');
    localStorage.setItem('ph.firstUseTourSeen', 'true');
  });
  await page.goto('/');
  await expect(getWorkspaceCanvas(page)).toBeVisible();
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('header-file-menu-button').click();
  await page.getByTestId('header-file-open-button').click();
  await expectNoDiscardPrompt(page);
  await (await chooser).setFiles(file);
  await expect.poll(() => readWorkspaceDocumentSize(page, 'benchmark image'), { timeout: 120_000 }).toEqual(size);
}

function hash(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

for (const filter of cases) {
  for (const size of sizes) {
    test(`native live ${filter.type} ${size.width}x${size.height}`, async ({ page, browser }, info) => {
      test.skip(!enabled, 'Run on a native GPU with PH_BENCH=1');
      await mkdir(info.outputDir, { recursive: true });
      const file = info.outputPath('fixture.png');
      await photo(size.width, size.height, file);
      await openPhoto(page, file, size);
      const hardware = await page.evaluate(async () => {
        const url = '/src/filters/webgl2-filter-runner.ts';
        const module = (await import(
          /* @vite-ignore */ url
        )) as typeof import('../../src/filters/webgl2-filter-runner.ts');
        return module.getWebGL2FilterRunner()?.hardwareRenderer ?? null;
      });
      expect(hardware, 'native unmasked hardware renderer required').toBeTruthy();
      await page.getByTestId('header-filter-menu-button').click();
      await page.getByTestId(`filter-menu-${filter.category}-button`).click();
      await page.getByTestId(`filter-menu-${filter.menu}-button`).click();
      const report = {
        filter: filter.type,
        size,
        hardware,
        browser: browser.version(),
        commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        dirty: Boolean(execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()),
        status: 'unqualified',
        samples: [] as Array<{ at: number; lastInput: number; hash: string }>,
        maxObservedChangeGapMs: null as number | null,
        historyRowsBefore: null as number | null,
        historyRowsAfter: null as number | null,
        finalCommitLatencyVerified: false,
      };
      const save = () => writeFile(info.outputPath('live-interaction.json'), JSON.stringify(report, null, 2));
      await expect(page.getByTestId('filter-dialog-form')).toHaveAttribute('data-filter-preview-ready', 'true');
      if (!(await page.getByTestId('filter-dialog-done').isVisible())) {
        report.status = 'explicit-apply';
        await save();
        return;
      }

      const slider = page.getByTestId('filter-dialog-param-radius-slider');
      const control = (await slider.count()) ? slider : page.getByTestId('filter-dialog-param-purpleAmount-slider');
      const bounds = await control.boundingBox();
      const canvas = await getWorkspaceCanvas(page).boundingBox();
      const viewport = page.viewportSize();
      if (!bounds || !canvas || !viewport) throw new Error('Missing slider or workspace bounds');
      const x = Math.max(0, Math.ceil(canvas.x));
      const y = Math.max(0, Math.ceil(canvas.y));
      const clip = {
        x,
        y,
        width: Math.min(Math.floor(canvas.width * 0.4), viewport.width - x),
        height: Math.min(Math.floor(canvas.height * 0.6), viewport.height - y),
      };
      if (clip.width < 1 || clip.height < 1) throw new Error('Workspace is outside the viewport');
      await page.evaluate(() => {
        const timing = { lastInput: 0, count: 0 };
        (window as unknown as { filterTiming: typeof timing }).filterTiming = timing;
        document.addEventListener(
          'input',
          (event) => {
            if (event.target instanceof HTMLInputElement && event.target.type === 'range') {
              timing.lastInput = performance.now();
              timing.count++;
            }
          },
          true
        );
      });
      const sample = async () => {
        const image = await page.screenshot({ clip, animations: 'disabled' });
        const timing = await page.evaluate(() => ({
          at: performance.now(),
          lastInput: (window as unknown as { filterTiming: { lastInput: number } }).filterTiming.lastInput,
        }));
        report.samples.push({ ...timing, hash: hash(image) });
      };
      const historyRows = page.getByRole('listitem', { name: 'Click to go back to this state' });
      report.historyRowsBefore = await historyRows.count();
      await sample();
      let dragging = true;
      const drag = (async () => {
        try {
          const cy = bounds.y + bounds.height / 2;
          await page.mouse.move(bounds.x + bounds.width * 0.25, cy);
          await page.mouse.down();
          const start = Date.now();
          while (Date.now() - start < 5000) {
            const phase = ((Date.now() - start) % 1600) / 1600;
            const fraction = 0.25 + 0.5 * (phase < 0.5 ? phase * 2 : 2 - phase * 2);
            await page.mouse.move(bounds.x + bounds.width * fraction, cy);
            await page.waitForTimeout(70);
          }
          await page.mouse.up();
        } finally {
          dragging = false;
        }
      })();
      while (dragging) await sample();
      await drag;
      await page.waitForTimeout(400);
      await sample();
      const changed = report.samples.filter(
        (item, index, list) => index > 0 && item.lastInput > 0 && item.hash !== list[index - 1]!.hash
      );
      const gaps = changed.map((item, index) => item.at - (index ? changed[index - 1]!.at : item.lastInput));
      report.maxObservedChangeGapMs = gaps.length ? Math.max(...gaps) : null;
      report.historyRowsAfter = await historyRows.count();
      // Screenshot changes and row counts cannot establish the latency of the final durable
      // parameter value. Review the receipt alongside pixel and replay tests before qualification.
      report.status = 'needs-review';
      await save();
    });
  }
}
