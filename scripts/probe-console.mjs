#!/usr/bin/env node
/**
 * Headless console/pageerror probe.
 * ----------------------------------
 * WHY THIS EXISTS
 *   `e2e/` had no `console` listener anywhere, so a React prop warning or an
 *   unhandled rejection in any of the ~300 specs was invisible: the run went
 *   green and the message went to stdout nobody reads. A throwaway tour of the
 *   real app found `redraw` being spread onto a `<div>` (React logs an error for
 *   every render of the Crop and Rectangular Selection tools) and a 404, both
 *   under a passing suite. This makes that class of finding a command.
 *
 * WHY A SCRIPT AND NOT AN MCP SERVER
 *   The capability is not missing. `@playwright/test` re-exports `chromium`, the
 *   browser is already downloaded, and `launch()` is headless by default — the
 *   cost of a server would be process lifecycle, stdio framing and version
 *   pinning, to call a library this repo already depends on.
 *
 *   It would also be a hole in this repo's own safety mechanism. `kilo.jsonc`
 *   denies window-opening commands with `permission.bash` globs, which match
 *   shell commands, and `e2e/global-setup.ts` refuses them from inside
 *   Playwright. An `mcp_*_navigate_page` call is neither, so any browser MCP
 *   would reopen exactly the window `AGENTS.md` forbids. A file in `scripts/`
 *   is version-controlled, reviewable, and visible in the Commands table agents
 *   read.
 *
 * HEADLESS IS NOT NEGOTIABLE
 *   `headless` is hardcoded and is NOT read from the environment. An
 *   env-read flag is one refactor away from an operator's terminal opening a
 *   window mid-run, and every input that reaches a headed run also reaches the
 *   test as real input. The invocation guard exists so the failure is an
 *   explanation rather than a blank refusal.
 *
 * USAGE
 *   npm run probe:console                              # the app on :5173
 *   npm run probe:console -- --url http://localhost:5199
 *   npm run probe:console -- --viewport 390x844 --dsf 3
 *   npm run probe:console -- --allow "Failed to load resource"
 *
 * EXIT CODE
 *   1 when any console error or page error survived the allowlist, or when the
 *   probe could not complete its browser inspection or cleanup. 0 otherwise.
 */
import { createRequire } from 'node:module';
import { getChromeForTestingExecutablePath } from './chrome-for-testing.ts';
import { runConsoleProbe } from './lib/console-probe.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('@playwright/test');

const argv = process.argv.slice(2);
const flag = (name) => {
  const index = argv.indexOf(`--${name}`);
  return index === -1 ? undefined : argv[index + 1];
};
const has = (name) => argv.includes(`--${name}`);

if (has('headed') || process.env.PLAYWRIGHT_ALLOW_HEADED) {
  console.error(
    'probe:console is headless by design and refuses a headed invocation.\n' +
      "A visible window puts live input on the page that is indistinguishable from the probe's own.\n" +
      'To watch the app by hand, run `npm run dev` and open it yourself.'
  );
  process.exit(2);
}

const port = process.env.PLAYWRIGHT_PORT ?? '5173';
const url = flag('url') ?? `http://localhost:${port}/`;
const dsf = Number(flag('dsf') ?? '1');
const viewportArg = flag('viewport') ?? '1280x800';
const [width, height] = viewportArg.split('x').map(Number);
const allow = [flag('allow')].filter(Boolean);

const result = await runConsoleProbe({
  chromium,
  resolveExecutablePath: getChromeForTestingExecutablePath,
  url,
  viewport: { width, height },
  deviceScaleFactor: dsf,
  allow,
  outputPath: flag('out') ?? 'test-results/probe-console.png',
  write: (line) => console.log(line),
});
process.exitCode = result.exitCode;
