import type { Page } from '@playwright/test';

/**
 * A test-only probe of the app's `filter` processor, installed in the page by the spec that wants it.
 *
 * The registry entry (`toolProcessors.filter`) is a plain mutable object and every caller looks the
 * processor up through it when it runs, so wrapping `imageProcessor` here sees the preview, the
 * Apply, a history replay and a durable materialization alike, and the wrapper returns exactly what
 * the original returns. Nothing in `src/` knows about it; it is the same technique as the processor
 * counter in `e2e/bench/filter-cost-page.ts`, kept in the page of the one test that installs it.
 *
 * The app's modules are imported inside `page.evaluate`, which Vite does not transform, so the
 * module instance wrapped is the one the running app uses.
 */

type ProbeWindow = Window & {
  __filterProcessorProbe?: { runs: number; lastInputAt: number };
};

/** Starts counting `filter` processor runs from zero, and stamps every pointerdown and keydown. */
export async function installFilterProcessorProbe(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const url = '/src/tools/toolProcessors.ts';
    const { toolProcessors } = (await import(/* @vite-ignore */ url)) as {
      toolProcessors: Record<string, { imageProcessor: (params: unknown) => (args: unknown) => unknown } | undefined>;
    };
    const probeWindow = window as ProbeWindow;
    if (probeWindow.__filterProcessorProbe) throw new Error('the filter processor probe is already installed');
    const probe = { runs: 0, lastInputAt: 0 };
    probeWindow.__filterProcessorProbe = probe;
    const entry = toolProcessors.filter;
    if (!entry) throw new Error('the registry has no filter processor');
    const original = entry.imageProcessor;
    entry.imageProcessor = (params) => {
      const inner = original(params);
      return (args) => {
        probe.runs += 1;
        return inner(args);
      };
    };
    const stamp = () => {
      probe.lastInputAt = performance.now();
    };
    window.addEventListener('pointerdown', stamp, true);
    window.addEventListener('keydown', stamp, true);
  });
}

/** How many times the `filter` processor has run since the probe was installed. */
export async function filterProcessorRuns(page: Page): Promise<number> {
  return page.evaluate(() => {
    const probe = (window as ProbeWindow).__filterProcessorProbe;
    if (!probe) throw new Error('the filter processor probe is not installed');
    return probe.runs;
  });
}

/**
 * Runs `act` (a click) and returns the time from its pointerdown to the second animation frame after
 * nothing in the page matches `selector` any more: the user's wait for the result to be committed
 * and painted. The waiter starts in the page before `act`, so the click's own latency is not part of
 * it. `selector` must match at the start, and stop matching when the click's work is done.
 */
export async function measureInputToPaintWhenGone(
  page: Page,
  selector: string,
  act: () => Promise<void>
): Promise<number> {
  const waiting = page.evaluate(async (watched) => {
    const probe = (window as ProbeWindow).__filterProcessorProbe;
    if (!probe) throw new Error('the filter processor probe is not installed');
    const nextFrame = () =>
      new Promise<number>((resolve) => {
        requestAnimationFrame(resolve);
      });
    if (document.querySelector(watched) === null) throw new Error(`${watched} is not in the page to begin with`);
    const deadline = performance.now() + 120_000;
    while (document.querySelector(watched) !== null) {
      if (performance.now() > deadline) throw new Error(`${watched} never left the page`);
      await nextFrame();
    }
    await nextFrame();
    const paintedAt = await nextFrame();
    return paintedAt - probe.lastInputAt;
  }, selector);
  try {
    await act();
  } catch (error) {
    waiting.catch(() => undefined);
    throw error;
  }
  return waiting;
}
