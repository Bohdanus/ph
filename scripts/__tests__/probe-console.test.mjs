import { describe, expect, it, vi } from 'vitest';
import { runConsoleProbe } from '../lib/console-probe.mjs';

const PAGE_STATE = { dpr: 1, fonts: 2, canvas: null };

function fakeBrowser(options = {}) {
  const {
    resolveError,
    launchError,
    contextError,
    pageError,
    listenerErrorAt,
    gotoError,
    waitError,
    evaluateError,
    screenshotError,
    contextCloseError,
    browserCloseError,
  } = options;
  const hasFailure = (name) => Object.hasOwn(options, name);
  const listeners = new Map();
  const closeOrder = [];
  const page = {
    on: vi.fn((event, listener) => {
      if (event === listenerErrorAt) throw new Error(`listener ${event} failed`);
      listeners.set(event, listener);
    }),
    goto: vi.fn(async () => {
      if (hasFailure('gotoError')) throw gotoError;
    }),
    waitForTimeout: vi.fn(async () => {
      if (hasFailure('waitError')) throw waitError;
    }),
    evaluate: vi.fn(async () => {
      if (hasFailure('evaluateError')) throw evaluateError;
      return PAGE_STATE;
    }),
    screenshot: vi.fn(async () => {
      if (hasFailure('screenshotError')) throw screenshotError;
    }),
  };
  const context = {
    newPage: vi.fn(async () => {
      if (pageError) throw pageError;
      return page;
    }),
    close: vi.fn(async () => {
      closeOrder.push('context');
      if (hasFailure('contextCloseError')) throw contextCloseError;
    }),
  };
  const browser = {
    newContext: vi.fn(async () => {
      if (contextError) throw contextError;
      return context;
    }),
    close: vi.fn(async () => {
      closeOrder.push('browser');
      if (hasFailure('browserCloseError')) throw browserCloseError;
    }),
  };
  const chromium = {
    launch: vi.fn(async () => {
      if (hasFailure('launchError')) throw launchError;
      return browser;
    }),
  };

  return {
    chromium,
    browser,
    context,
    page,
    listeners,
    closeOrder,
    resolveExecutablePath: vi.fn(async () => {
      if (hasFailure('resolveError')) throw resolveError;
      return '/pinned/chrome';
    }),
  };
}

async function run(harness, options = {}) {
  const output = [];
  const value = await runConsoleProbe({
    chromium: harness.chromium,
    resolveExecutablePath: harness.resolveExecutablePath,
    url: 'http://localhost:5173/',
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    allow: [],
    outputPath: 'probe.png',
    waitMs: 0,
    write: (line) => output.push(line),
    ...options,
  });
  return { value, output: output.join('\n') };
}

const phaseFailures = [
  ['Chrome lookup', 'resolve Chrome for Testing', { resolveError: new Error('lookup failed') }, 0, 0],
  ['browser launch', 'launch browser', { launchError: new Error('launch failed') }, 0, 0],
  ['context creation', 'create browser context', { contextError: new Error('context failed') }, 0, 1],
  ['page creation', 'create page', { pageError: new Error('page failed') }, 1, 1],
  ['listener setup', 'register page listeners', { listenerErrorAt: 'pageerror' }, 1, 1],
  ['page settling', 'settle page', { waitError: new Error('wait failed') }, 1, 1],
  ['page inspection', 'inspect page', { evaluateError: new Error('evaluate failed') }, 1, 1],
  ['screenshot capture', 'save screenshot', { screenshotError: new Error('screenshot failed') }, 1, 1],
];

describe('console probe lifecycle', () => {
  it('keeps a successful probe clean and uses the pinned headless browser', async () => {
    const harness = fakeBrowser();
    const { value, output } = await run(harness);

    expect(value.exitCode).toBe(0);
    expect(value.pageState).toEqual(PAGE_STATE);
    expect(value.requestFailures).toEqual([]);
    expect(harness.chromium.launch).toHaveBeenCalledWith({ executablePath: '/pinned/chrome', headless: true });
    expect(harness.browser.newContext).toHaveBeenCalledWith({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 1,
    });
    expect(harness.page.screenshot).toHaveBeenCalledWith({ path: 'probe.png' });
    expect(harness.context.close).toHaveBeenCalledTimes(1);
    expect(harness.browser.close).toHaveBeenCalledTimes(1);
    expect(harness.closeOrder).toEqual(['context', 'browser']);
    expect(output).toContain('probe:console clean');
  });

  it('preserves the diagnostic-only request-failure policy', async () => {
    const harness = fakeBrowser();
    harness.page.goto.mockImplementation(async () => {
      harness.listeners.get('requestfailed')({
        url: () => 'https://assets.test/missing.png',
        failure: () => ({ errorText: 'net::ERR_ABORTED' }),
      });
    });
    const { value, output } = await run(harness);

    expect(value.exitCode).toBe(0);
    expect(value.requestFailures).toEqual([{ text: 'https://assets.test/missing.png :: net::ERR_ABORTED', count: 1 }]);
    expect(output).toContain('failed requests: 1');
    expect(output).toContain('FAILED REQUEST');
    expect(output).not.toContain('FAILED —');
  });

  it('keeps allowlisted console errors from failing a completed probe', async () => {
    const harness = fakeBrowser();
    harness.page.goto.mockImplementation(async () => {
      const report = harness.listeners.get('console');
      report({ type: () => 'error', text: () => 'known warning: Failed to load resource', location: () => ({}) });
      report({ type: () => 'warning', text: () => 'expected browser warning', location: () => ({}) });
    });
    const { value, output } = await run(harness, { allow: ['Failed to load resource'] });

    expect(value.exitCode).toBe(0);
    expect(value.consoleErrors).toEqual([]);
    expect(value.consoleWarnings).toEqual([{ text: 'expected browser warning', location: {}, count: 1 }]);
    expect(output).toContain('console warnings: 1');
  });

  it('fails on unallowlisted console and page errors while filtering allowed entries from both', async () => {
    const harness = fakeBrowser();
    harness.page.goto.mockImplementation(async () => {
      const reportConsole = harness.listeners.get('console');
      const reportPageError = harness.listeners.get('pageerror');
      reportConsole({ type: () => 'error', text: () => 'unallowlisted console failure', location: () => ({}) });
      reportConsole({ type: () => 'error', text: () => 'allowed console failure', location: () => ({}) });
      reportPageError(new Error('unallowlisted page failure'));
      reportPageError(new Error('allowed page failure'));
    });
    const { value, output } = await run(harness, { allow: ['allowed'] });

    expect(value.exitCode).toBe(1);
    expect(value.consoleErrors.map((entry) => entry.text)).toEqual(['unallowlisted console failure']);
    expect(value.pageErrors.map((entry) => entry.text)).toEqual(['Error: unallowlisted page failure']);
    expect(output).toContain('CONSOLE ERROR');
    expect(output).toContain('PAGE ERROR');
    expect(output).not.toContain('allowed console failure');
    expect(output).not.toContain('allowed page failure');
    expect(harness.context.close).toHaveBeenCalledTimes(1);
    expect(harness.browser.close).toHaveBeenCalledTimes(1);
  });

  it.each(phaseFailures)(
    'reports %s failure and closes every acquired resource once',
    async (_label, phase, failures, contextCloses, browserCloses) => {
      const harness = fakeBrowser(failures);
      const { value, output } = await run(harness);

      expect(value.exitCode).toBe(1);
      expect(value.probeFailure).toMatchObject({ phase });
      expect(output).toContain(`PROBE INCOMPLETE (${phase})`);
      expect(output).not.toContain('probe:console clean');
      expect(harness.page.screenshot).toHaveBeenCalledTimes(
        Object.hasOwn(failures, 'evaluateError') || Object.hasOwn(failures, 'screenshotError') ? 1 : 0
      );
      expect(harness.context.close).toHaveBeenCalledTimes(contextCloses);
      expect(harness.browser.close).toHaveBeenCalledTimes(browserCloses);
    }
  );

  it('keeps the first probe failure primary and reports a later screenshot failure separately', async () => {
    const harness = fakeBrowser({
      evaluateError: new Error('evaluate failed'),
      screenshotError: new Error('screenshot failed'),
    });
    const { value, output } = await run(harness);

    expect(value.probeFailure).toEqual({ phase: 'inspect page', message: 'Error: evaluate failed' });
    expect(value.probeFailures).toEqual([
      { phase: 'inspect page', message: 'Error: evaluate failed' },
      { phase: 'save screenshot', message: 'Error: screenshot failed' },
    ]);
    expect(value.exitCode).toBe(1);
    expect(output).toContain('PROBE INCOMPLETE (inspect page)');
    expect(output).toContain('PROBE ALSO INCOMPLETE (save screenshot)');
    expect(harness.page.screenshot).toHaveBeenCalledTimes(1);
    expect(harness.context.close).toHaveBeenCalledTimes(1);
    expect(harness.browser.close).toHaveBeenCalledTimes(1);
  });

  it('continues best-effort capture after a navigation error and reports it as a failure', async () => {
    const harness = fakeBrowser({ gotoError: new Error('navigation timed out\nextra details') });
    const { value } = await run(harness);

    expect(value.exitCode).toBe(1);
    expect(value.loadFailure).toBe('Error: navigation timed out');
    expect(harness.page.waitForTimeout).toHaveBeenCalledTimes(1);
    expect(harness.page.evaluate).toHaveBeenCalledTimes(1);
    expect(harness.page.screenshot).toHaveBeenCalledTimes(1);
    expect(harness.context.close).toHaveBeenCalledTimes(1);
    expect(harness.browser.close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['empty string', '', 'unprintable failure'],
    ['undefined', undefined, 'undefined'],
    ['null', null, 'null'],
    ['zero', 0, '0'],
  ])('treats a %s navigation rejection as failure and still captures diagnostics', async (_label, error, message) => {
    const harness = fakeBrowser({ gotoError: error });
    const { value, output } = await run(harness);

    expect(value.exitCode).toBe(1);
    expect(value.failed).toBe(true);
    expect(value.loadFailure).toBe(message);
    expect(output).toContain(`LOAD FAILED: ${message}`);
    expect(output).toContain('probe:console FAILED');
    expect(harness.page.screenshot).toHaveBeenCalledTimes(1);
    expect(harness.context.close).toHaveBeenCalledTimes(1);
    expect(harness.browser.close).toHaveBeenCalledTimes(1);
    expect(harness.closeOrder).toEqual(['context', 'browser']);
  });

  it('reports cleanup failures separately and still closes the browser after context failure', async () => {
    const harness = fakeBrowser({
      screenshotError: new Error('screenshot failed'),
      contextCloseError: new Error('context close failed'),
      browserCloseError: new Error('browser close failed'),
    });
    const { value, output } = await run(harness);

    expect(value.probeFailure).toEqual({ phase: 'save screenshot', message: 'Error: screenshot failed' });
    expect(value.cleanupFailures).toEqual([
      { resource: 'browser context', message: 'Error: context close failed' },
      { resource: 'browser', message: 'Error: browser close failed' },
    ]);
    expect(value.exitCode).toBe(1);
    expect(output).toContain('PROBE INCOMPLETE (save screenshot)');
    expect(output).toContain('CLEANUP FAILED (browser context)');
    expect(output).toContain('CLEANUP FAILED (browser)');
    expect(harness.context.close).toHaveBeenCalledTimes(1);
    expect(harness.browser.close).toHaveBeenCalledTimes(1);
    expect(harness.closeOrder).toEqual(['context', 'browser']);
  });

  it('keeps an inspection failure primary when cleanup also fails', async () => {
    const harness = fakeBrowser({
      evaluateError: new Error('evaluate failed'),
      contextCloseError: new Error('context close failed'),
      browserCloseError: new Error('browser close failed'),
    });
    const { value, output } = await run(harness);

    expect(value.probeFailure).toEqual({ phase: 'inspect page', message: 'Error: evaluate failed' });
    expect(value.probeFailures).toEqual([{ phase: 'inspect page', message: 'Error: evaluate failed' }]);
    expect(value.cleanupFailures).toEqual([
      { resource: 'browser context', message: 'Error: context close failed' },
      { resource: 'browser', message: 'Error: browser close failed' },
    ]);
    expect(value.exitCode).toBe(1);
    expect(output).toContain('PROBE INCOMPLETE (inspect page)');
    expect(output).toContain('CLEANUP FAILED (browser context)');
    expect(output).toContain('CLEANUP FAILED (browser)');
    expect(harness.page.screenshot).toHaveBeenCalledTimes(1);
    expect(harness.context.close).toHaveBeenCalledTimes(1);
    expect(harness.browser.close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['context', { contextCloseError: new Error('context close failed') }, 'browser context', 1],
    ['browser', { browserCloseError: new Error('browser close failed') }, 'browser', 1],
  ])('fails a successful capture when %s cleanup fails', async (_label, failures, resource, browserCloses) => {
    const harness = fakeBrowser(failures);
    const { value, output } = await run(harness);

    expect(value.exitCode).toBe(1);
    expect(value.probeFailure).toBeNull();
    expect(value.cleanupFailures).toEqual([
      { resource, message: `Error: ${resource === 'browser context' ? 'context' : resource} close failed` },
    ]);
    expect(output).toContain(`CLEANUP FAILED (${resource})`);
    expect(output).not.toContain('probe:console clean');
    expect(harness.context.close).toHaveBeenCalledTimes(1);
    expect(harness.browser.close).toHaveBeenCalledTimes(browserCloses);
  });
});
