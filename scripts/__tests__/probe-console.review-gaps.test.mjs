// Gaps in probe-console.test.mjs that an independent review of PEWORK-1264 found by mutating scripts/lib/console-probe.mjs
// (26 of 27 surviving mutants are killed here; the 27th, the label of the navigate phase, is equivalent). Most important: a
// failure with a SINGLE source (only a console error, or only a page error) must fail the run, which the landed test never
// isolated because it emits both at once. Also pinned: CRLF splitting and the 300-character first-line cut, the fallback
// text for an unprintable throw, duplicate counting, the verdict line for each error kind, the location line, the header's
// width and height, the default wait, the goto arguments, a spurious CLEANUP FAILED on a setup failure, the allowlist applying
// to errors only (not warnings or request failures) and the optional chaining on request.failure().
// No filesystem writes, no processes: none of the budget, write-boundary or Windows registrations apply.
import { describe, expect, it, vi } from 'vitest';
import { runConsoleProbe } from '../lib/console-probe.mjs';

const PAGE_STATE = { dpr: 1, fonts: 2, canvas: null };

function harness(options = {}) {
  const has = (name) => Object.hasOwn(options, name);
  const listeners = new Map();
  const page = {
    on: vi.fn((event, listener) => listeners.set(event, listener)),
    goto: vi.fn(async () => {
      if (has('gotoError')) throw options.gotoError;
      options.onGoto?.(listeners);
    }),
    waitForTimeout: vi.fn(async () => {}),
    evaluate: vi.fn(async () => {
      if (has('evaluateError')) throw options.evaluateError;
      return PAGE_STATE;
    }),
    screenshot: vi.fn(async () => {
      if (has('screenshotError')) throw options.screenshotError;
    }),
  };
  const context = { newPage: vi.fn(async () => page), close: vi.fn(async () => {}) };
  const browser = {
    newContext: vi.fn(async () => {
      if (has('contextError')) throw options.contextError;
      return context;
    }),
    close: vi.fn(async () => {}),
  };
  const chromium = {
    launch: vi.fn(async () => {
      if (has('launchError')) throw options.launchError;
      return browser;
    }),
  };
  const resolveExecutablePath = vi.fn(async () => {
    if (has('resolveError')) throw options.resolveError;
    return '/pinned/chrome';
  });
  return { chromium, browser, context, page, listeners, resolveExecutablePath };
}

async function run(h, overrides = {}) {
  const output = [];
  const value = await runConsoleProbe({
    chromium: h.chromium,
    resolveExecutablePath: h.resolveExecutablePath,
    url: 'http://localhost:5173/',
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    allow: [],
    outputPath: 'probe.png',
    waitMs: 0,
    write: (line) => output.push(line),
    ...overrides,
  });
  return { value, output: output.join('\n') };
}

const consoleEntry = (type, text, location = {}) => ({ type: () => type, text: () => text, location: () => location });

describe('console probe: review gaps (PEWORK-1264)', () => {
  // Original probe contract: "1 when any console error or page error survived the allowlist".
  // The existing test emits BOTH kinds at once, so dropping either term from `failed` stays green.
  it.each([
    ['a console error alone', (l) => l.get('console')(consoleEntry('error', 'React: unknown prop `redraw`'))],
    ['a page error alone', (l) => l.get('pageerror')(new Error('unhandled rejection'))],
  ])('fails on %s and says so in the verdict line', async (_label, emit) => {
    const h = harness({ onGoto: emit });
    const { value, output } = await run(h);

    expect(value.exitCode).toBe(1);
    expect(value.failed).toBe(true);
    expect(value.probeFailure).toBeNull();
    expect(value.cleanupFailures).toEqual([]);
    expect(output).toContain('probe:console FAILED');
    expect(output).not.toContain('probe:console clean');
    expect(h.context.close).toHaveBeenCalledTimes(1);
    expect(h.browser.close).toHaveBeenCalledTimes(1);
  });

  // A setup failure must not invent a cleanup failure for a resource that was never acquired.
  // (`if (context)` -> `if (true)` turns a null context into a TypeError reported as CLEANUP FAILED.)
  it.each([
    ['Chrome lookup', { resolveError: new Error('lookup failed') }, 0, 0],
    ['launch', { launchError: new Error('launch failed') }, 0, 0],
    ['context creation', { contextError: new Error('context failed') }, 0, 1],
  ])('reports no cleanup failure after a %s failure', async (_label, failure, contextCloses, browserCloses) => {
    const h = harness(failure);
    const { value, output } = await run(h);

    expect(value.exitCode).toBe(1);
    expect(value.probeFailure).not.toBeNull();
    expect(value.cleanupFailures).toEqual([]);
    expect(output).not.toContain('CLEANUP FAILED');
    expect(h.context.close).toHaveBeenCalledTimes(contextCloses);
    expect(h.browser.close).toHaveBeenCalledTimes(browserCloses);
  });

  it('counts duplicate entries once and reports how many times they happened', async () => {
    const h = harness({
      onGoto: (l) => {
        for (let i = 0; i < 3; i += 1) l.get('console')(consoleEntry('error', 'same error'));
        l.get('console')(consoleEntry('warning', 'same warning'));
        l.get('console')(consoleEntry('warning', 'same warning'));
        l.get('pageerror')(new Error('same page error'));
        l.get('pageerror')(new Error('same page error'));
      },
    });
    const { value, output } = await run(h);

    expect(value.consoleErrors).toHaveLength(1);
    expect(value.consoleErrors[0].count).toBe(3);
    expect(value.consoleWarnings[0].count).toBe(2);
    expect(value.pageErrors[0].count).toBe(2);
    expect(output).toContain('x3  same error');
    expect(output).toContain('console errors: 1   page errors: 1');
  });

  // Existing behaviour (old script): the allowlist filters console errors and page errors only.
  it('applies the allowlist to errors but never hides warnings or failed requests', async () => {
    const h = harness({
      onGoto: (l) => {
        l.get('console')(consoleEntry('warning', 'noise: deprecated API'));
        l.get('requestfailed')({
          url: () => 'https://cdn.test/noise.png',
          failure: () => ({ errorText: 'net::ERR_X' }),
        });
        l.get('console')(consoleEntry('error', 'noise: tolerated error'));
      },
    });
    const { value } = await run(h, { allow: ['noise'] });

    expect(value.exitCode).toBe(0);
    expect(value.consoleErrors).toEqual([]);
    expect(value.consoleWarnings.map((e) => e.text)).toEqual(['noise: deprecated API']);
    expect(value.requestFailures.map((e) => e.text)).toEqual(['https://cdn.test/noise.png :: net::ERR_X']);
  });

  it('keeps the navigation and settle parameters of the old script', async () => {
    const h = harness();
    await run(h, { waitMs: undefined });

    expect(h.page.goto).toHaveBeenCalledWith('http://localhost:5173/', { waitUntil: 'load', timeout: 45_000 });
    expect(h.page.waitForTimeout).toHaveBeenCalledWith(2500);

    const custom = harness();
    await run(custom, { waitMs: 1234 });
    expect(custom.page.waitForTimeout).toHaveBeenCalledWith(1234);
  });

  it('prints the header, the unavailable page state and the source location of an entry', async () => {
    const h = harness({
      evaluateError: new Error('evaluate failed'),
      onGoto: (l) =>
        l.get('console')(consoleEntry('error', 'with location', { url: 'http://x.test/app.js', lineNumber: 7 })),
    });
    const { output } = await run(h, { viewport: { width: 390, height: 844 }, deviceScaleFactor: 3 });

    expect(output.split('\n')[0]).toBe('probe:console  http://localhost:5173/  390x844 @3x');
    expect(output).toContain('page: unavailable');
    expect(output).toContain('http://x.test/app.js:7');
  });

  it('lists a second failure once and prints nothing extra for a single failure', async () => {
    const both = await run(
      harness({ evaluateError: new Error('evaluate failed'), screenshotError: new Error('screenshot failed') })
    );
    expect(both.output.match(/PROBE INCOMPLETE/g)).toHaveLength(1);
    expect(both.output.match(/PROBE ALSO INCOMPLETE/g)).toHaveLength(1);
    expect(both.output).not.toContain('PROBE ALSO INCOMPLETE (inspect page)');

    const single = await run(harness({ screenshotError: new Error('screenshot failed') }));
    expect(single.output).not.toContain('ALSO INCOMPLETE');
  });

  describe('diagnostic text is a single bounded line', () => {
    const cases = [
      ['CRLF message', new Error('first line\r\nsecond line'), 'Error: first line'],
      ['whitespace-only rejection', '   ', 'unprintable failure'],
      ['long message', new Error('x'.repeat(1000)), `Error: ${'x'.repeat(293)}`],
      ['object whose toString throws', Object.create(null), 'unprintable failure'],
    ];
    it.each(cases)('launch rejection: %s', async (_label, error, message) => {
      const { value, output } = await run(harness({ launchError: error }));
      expect(value.probeFailure).toEqual({ phase: 'launch browser', message });
      expect(value.probeFailure.message.length).toBeLessThanOrEqual(300);
      expect(output).toContain(`PROBE INCOMPLETE (launch browser): ${message}`);
    });
  });

  it('truncates captured texts and survives a request with no failure record', async () => {
    const h = harness({
      onGoto: (l) => {
        l.get('console')(consoleEntry('error', 'c'.repeat(400)));
        l.get('pageerror')('p'.repeat(400));
        l.get('requestfailed')({ url: () => 'u'.repeat(200), failure: () => null });
      },
    });
    const { value } = await run(h);

    expect(value.consoleErrors[0].text).toHaveLength(300);
    expect(value.pageErrors[0].text).toHaveLength(300);
    expect(value.requestFailures[0].text).toBe(`${'u'.repeat(140)} :: undefined`);
  });
});
