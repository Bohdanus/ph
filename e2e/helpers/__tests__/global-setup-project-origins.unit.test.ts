import type { FullConfig } from '@playwright/test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import globalSetup, { checkOwnServer, checkProjectOrigins } from '../../global-setup';

vi.mock('../../global-setup/browser-version.ts', () => ({
  inspectLaunchedBrowserVersion: vi.fn(async () => '156.0.8078.80'),
}));

// PEWORK-331. `resolvedBaseUrl` returns the FIRST project's base URL and the origin guard looked only at that value, so a
// config whose first project was local and whose second pointed at another origin passed the guard, and the second
// project's suite tested somebody else's code and reported green. Today's config has one project, so this is a
// defensive gap, not an observed regression. `FullConfig.projects` lists every project whether or not `--project`
// selects it, so the guard now fails closed: every listed project must resolve to this run's own origin. Nothing here
// opens a socket or a browser: `fetch` is stubbed and the browser-version probe is mocked, as in global-setup.unit.test.ts.

const LOCAL = 'http://localhost:5173';
const project = (name: string, baseURL?: string) => ({ name, use: baseURL === undefined ? {} : { baseURL } });
const check = (
  projects: ReadonlyArray<{ name?: string; use?: { baseURL?: unknown } }>,
  extra: { allowRemote?: string; fallbackBaseUrl?: string; webServerUrl?: string | undefined } = {}
) =>
  checkProjectOrigins({
    projects,
    webServerUrl: 'webServerUrl' in extra ? extra.webServerUrl : LOCAL,
    allowRemote: extra.allowRemote,
    fallbackBaseUrl: extra.fallbackBaseUrl,
  });

describe('checkProjectOrigins: one project behaves exactly like checkOwnServer', () => {
  it.each([
    ['the same origin', LOCAL, undefined],
    ['the same origin on another path', `${LOCAL}/app/index.html?x=1`, undefined],
    ['a foreign origin', 'https://staging.example.com', undefined],
    ['a different port', 'http://localhost:5174', undefined],
    ['an unparsable URL', 'file:///tmp/other/dist', undefined],
    ['a foreign origin with the remote opt-in', 'https://staging.example.com', '1'],
    ['an invalid value for the opt-in', 'https://staging.example.com', 'yes'],
  ])('%s', (_name, baseURL, allowRemote) => {
    expect(check([project('Google Chrome', baseURL)], { allowRemote })).toEqual(
      checkOwnServer({ baseUrl: baseURL, webServerUrl: LOCAL, allowRemote })
    );
  });

  it('a project with no base URL uses the fallback exactly as before', () => {
    expect(check([project('Google Chrome')], { fallbackBaseUrl: LOCAL })).toEqual(
      checkOwnServer({ baseUrl: LOCAL, webServerUrl: LOCAL, allowRemote: undefined })
    );
    expect(check([project('Google Chrome')])).toEqual(
      checkOwnServer({ baseUrl: undefined, webServerUrl: LOCAL, allowRemote: undefined })
    );
    expect(check([project('Google Chrome')]).permitted).toBe(false);
  });

  it('no projects at all falls back to the single-value check', () => {
    expect(check([], { fallbackBaseUrl: LOCAL })).toEqual(
      checkOwnServer({ baseUrl: LOCAL, webServerUrl: LOCAL, allowRemote: undefined })
    );
  });
});

describe('checkProjectOrigins: several projects', () => {
  it('permits projects that all resolve to this run origin, whatever their paths', () => {
    const result = check([project('Chrome', LOCAL), project('Wide', `${LOCAL}/other`), project('Mobile', LOCAL)]);
    expect(result.permitted).toBe(true);
    expect(result.reason).toContain('all 3 projects');
    expect(result.reason).toContain('http://localhost:5173');
  });

  it('refuses a foreign SECOND project and names it (the reproduced false green)', () => {
    const projects = [project('Chrome', LOCAL), project('Staging', 'https://staging.example.com')];
    // The old guard saw only the first value, so it passed this config.
    expect(checkOwnServer({ baseUrl: LOCAL, webServerUrl: LOCAL, allowRemote: undefined }).permitted).toBe(true);
    const result = check(projects);
    expect(result.permitted).toBe(false);
    expect(result.reason).toContain('"Staging"');
    expect(result.reason).toContain('https://staging.example.com');
  });

  it('refuses a foreign FIRST project too, and the order does not change the verdict', () => {
    const a = check([project('Staging', 'https://staging.example.com'), project('Chrome', LOCAL)]);
    const b = check([project('Chrome', LOCAL), project('Staging', 'https://staging.example.com')]);
    expect(a.permitted).toBe(false);
    expect(b.permitted).toBe(false);
    expect(a.reason).toContain('"Staging"');
    expect(b.reason).toContain('"Staging"');
  });

  it('names the FIRST offending project when several are foreign', () => {
    const result = check([
      project('Chrome', LOCAL),
      project('One', 'https://one.example.com'),
      project('Two', 'https://two.example.com'),
    ]);
    expect(result.reason).toContain('"One"');
    expect(result.reason).not.toContain('"Two"');
  });

  it.each([
    ['a missing base URL', undefined],
    ['an empty base URL', ''],
    ['a non-string base URL', 5173 as unknown as string],
  ])('refuses a later project with %s when there is no fallback', (_name, baseURL) => {
    const second = { name: 'Broken', use: { baseURL } };
    const result = check([project('Chrome', LOCAL), second]);
    expect(result.permitted).toBe(false);
    expect(result.reason).toContain('"Broken"');
  });

  it.each([5173, null, new URL('https://staging.example.com')])(
    'refuses a declared non-string base URL even with a local fallback: %s',
    (baseURL) => {
      for (const allowRemote of [undefined, '1']) {
        const result = check([project('Chrome', LOCAL), { name: 'Invalid', use: { baseURL } }], {
          fallbackBaseUrl: LOCAL,
          allowRemote,
        });
        expect(result.permitted).toBe(false);
        expect(result.reason).toContain('"Invalid"');
      }
    }
  );

  it('refuses an unparsable URL on a later project', () => {
    const result = check([project('Chrome', LOCAL), project('Odd', 'not a url')]);
    expect(result.permitted).toBe(false);
    expect(result.reason).toContain('"Odd"');
  });

  it('a project with no base URL inherits the fallback, which must itself be this origin', () => {
    expect(check([project('Chrome', LOCAL), project('Inherit')], { fallbackBaseUrl: LOCAL }).permitted).toBe(true);
    const foreign = check([project('Chrome', LOCAL), project('Inherit')], { fallbackBaseUrl: 'https://x.example.com' });
    expect(foreign.permitted).toBe(false);
    expect(foreign.reason).toContain('"Inherit"');
  });

  it('a FIRST project with no base URL is refused even when a later project declares one', () => {
    // resolvedBaseUrl alone would have resolved this config to the later project's value and passed it.
    const result = check([project('Bare'), project('Chrome', LOCAL)]);
    expect(result.permitted).toBe(false);
    expect(result.reason).toContain('"Bare"');
    expect(check([project('Bare'), project('Chrome', LOCAL)], { fallbackBaseUrl: LOCAL }).permitted).toBe(true);
  });

  it('an unnamed project (missing or empty name) is named by its position', () => {
    expect(check([project('Chrome', LOCAL), { use: { baseURL: 'https://x.example.com' } }]).reason).toContain('"#1"');
    expect(check([project('Chrome', LOCAL), project('', 'https://x.example.com')]).reason).toContain('"#1"');
  });

  it('an empty base URL is not a declaration: with a fallback the project inherits it', () => {
    expect(check([project('Chrome', LOCAL), project('Empty', '')], { fallbackBaseUrl: LOCAL }).permitted).toBe(true);
    expect(
      check([project('Chrome', LOCAL), project('Empty', '')], { fallbackBaseUrl: 'https://x.example.com' }).permitted
    ).toBe(false);
  });

  it('the permitted reason of several projects names the one checked origin', () => {
    expect(check([project('A', LOCAL), project('B', LOCAL)]).reason).toBe(
      'all 2 projects load the dev server this run started (http://localhost:5173)'
    );
  });

  it('refuses everything when the config starts no webServer to compare with', () => {
    expect(check([project('Chrome', LOCAL), project('Wide', LOCAL)], { webServerUrl: undefined }).permitted).toBe(
      false
    );
  });
});

describe('checkProjectOrigins: the explicit remote opt-in', () => {
  it('permits, and says in every case that the run is not verified as this checkout', () => {
    const same = check([project('A', 'https://staging.example.com'), project('B', 'https://staging.example.com')], {
      allowRemote: '1',
    });
    expect(same).toEqual(
      checkOwnServer({ baseUrl: 'https://staging.example.com', webServerUrl: LOCAL, allowRemote: '1' })
    );
    expect(same.reason).toContain('NOT this checkout');

    const mixed = check([project('A', LOCAL), project('B', 'https://staging.example.com')], { allowRemote: '1' });
    expect(mixed.permitted).toBe(true);
    expect(mixed.reason).toContain('A: http://localhost:5173');
    expect(mixed.reason).toContain('B: https://staging.example.com');
    expect(mixed.reason).toContain('none is verified as this checkout');
  });

  it('only the exact value 1 opts in', () => {
    for (const value of ['true', '0', '', 'yes', ' 1']) {
      expect(
        check([project('A', LOCAL), project('B', 'https://x.example.com')], { allowRemote: value }).permitted
      ).toBe(false);
    }
  });
});

describe('globalSetup refuses before any warm-up or browser work', () => {
  beforeEach(() => {
    vi.stubEnv('PH_E2E_LOCK_HELD', '1');
    delete process.env.PLAYWRIGHT_BASE_URL; // a shell that exports it must not decide these cases
    delete process.env.E2E_ALLOW_REMOTE;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    delete process.env.PLAYWRIGHT_BASE_URL;
    delete process.env.E2E_ALLOW_REMOTE;
  });

  const config = (projects: unknown[]) =>
    ({
      argv: [],
      projects,
      webServer: { command: 'npm run dev', url: LOCAL },
    }) as unknown as FullConfig;
  const chrome = (baseURL: string) => ({ name: 'Google Chrome', use: { baseURL, headless: true } });

  it('first local, second foreign: refused, names the project, nothing fetched', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await expect(
      globalSetup(config([chrome(LOCAL), { name: 'Elsewhere', use: { baseURL: 'https://x.example.com' } }]))
    ).rejects.toThrow(/Refusing to start an E2E run[\s\S]*project "Elsewhere"/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('first foreign, second local: refused too, nothing fetched', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const projects = [{ name: 'Elsewhere', use: { baseURL: 'https://x.example.com' } }, chrome(LOCAL)];
    await expect(globalSetup(config(projects))).rejects.toThrow(/project "Elsewhere"/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a missing base URL on a later project is refused by name', async () => {
    vi.stubGlobal('fetch', vi.fn());
    await expect(globalSetup(config([chrome(LOCAL), { name: 'Bare', use: {} }]))).rejects.toThrow(/project "Bare"/);
  });

  it('remote opt-in with mixed destinations runs, and logs that none is this checkout', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(
        async () => new Response('export {}', { status: 200, headers: { 'content-type': 'text/javascript' } })
      )
    );
    vi.stubEnv('E2E_ALLOW_REMOTE', '1');
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.join(' '));
    });
    try {
      await globalSetup(config([chrome(LOCAL), { name: 'Elsewhere', use: { baseURL: 'https://x.example.com' } }]));
    } finally {
      log.mockRestore();
    }
    expect(lines.some((line) => line.includes('none is verified as this checkout'))).toBe(true);
  });

  // The env fallback is read at the globalSetup call site, so only a run through globalSetup can pin it: the
  // unit cases above hand `fallbackBaseUrl` to checkProjectOrigins directly.
  it('a project with no base URL resolves to PLAYWRIGHT_BASE_URL: the dev server origin is permitted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(
        async () => new Response('export {}', { status: 200, headers: { 'content-type': 'text/javascript' } })
      )
    );
    vi.stubEnv('PLAYWRIGHT_BASE_URL', LOCAL);
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.join(' '));
    });
    try {
      await globalSetup(config([{ name: 'Google Chrome', use: { headless: true } }]));
    } finally {
      log.mockRestore();
    }
    expect(
      lines.some((line) =>
        line.includes('the tests will load the dev server this run started at http://localhost:5173')
      )
    ).toBe(true);
    expect(lines.some((line) => line.includes('no base URL is configured'))).toBe(false);
  });

  it('a project with no base URL resolves to PLAYWRIGHT_BASE_URL: a foreign value is refused by its origin', async () => {
    vi.stubGlobal('fetch', vi.fn());
    vi.stubEnv('PLAYWRIGHT_BASE_URL', 'https://x.example.com');
    await expect(globalSetup(config([{ name: 'Google Chrome', use: { headless: true } }]))).rejects.toThrow(
      /the tests will load https:\/\/x\.example\.com/
    );
  });

  it('with several projects, each project with no base URL is checked against PLAYWRIGHT_BASE_URL', async () => {
    vi.stubGlobal('fetch', vi.fn());
    vi.stubEnv('PLAYWRIGHT_BASE_URL', 'https://x.example.com');
    await expect(globalSetup(config([chrome(LOCAL), { name: 'Inherit', use: {} }]))).rejects.toThrow(
      /project "Inherit": the tests will load https:\/\/x\.example\.com/
    );
  });

  it('the single-project control still passes and logs the origin it checked', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(
        async () => new Response('export {}', { status: 200, headers: { 'content-type': 'text/javascript' } })
      )
    );
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.join(' '));
    });
    try {
      await globalSetup(config([chrome(LOCAL)]));
    } finally {
      log.mockRestore();
    }
    expect(
      lines.some((line) =>
        line.includes('the tests will load the dev server this run started at http://localhost:5173')
      )
    ).toBe(true);
  });
});
