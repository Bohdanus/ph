// PROPOSED NEW FILE: scripts/__tests__/e2e-memory-cap.open-defect.test.mjs
// Passes at HEAD only because each defect case is `it.fails`: the assertion inside is the intended behaviour and it does
// not hold yet (the sanity case is an ordinary test). When a defect is fixed its case starts failing as "expected to
// fail"; then change `it.fails` to `it` and fold it into e2e-memory-cap.fake-linux.test.mjs.
//
// Kills (when the defect is fixed): none of the mutants listed for that file; these are tripwires for defects found by reading.
//
// Needs scripts/__tests__/fixtures/{fake-linux-cgroup,fake-linux-world,fake-systemd-run,fake-systemctl}.mjs.
//
// Defect 1: guardPlaywrightExecution skips the boundary check when the argument list merely CONTAINS the token `--list`.
// Playwright (commander) takes the token after an option that needs a value as that value, so
// `playwright test -G --list` (grep-invert "--list": every test runs) and `playwright test --output --list` (artifacts
// go to a directory named "--list": every test runs) are full runs while the guard believes they only list tests. On
// Linux that is a full e2e run outside the 8 GiB boundary that nothing refuses.
import { existsSync, readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { GUARD, createWorld, evaluate, setUnit } from './fixtures/fake-linux-world.mjs';

const worlds = [];
afterEach(() => {
  for (const world of worlds.splice(0)) world.dispose();
});

const guard = (world, argv) =>
  evaluate(
    world,
    `import { guardPlaywrightExecution } from ${JSON.stringify(GUARD)};
     try { guardPlaywrightExecution(${JSON.stringify(['node', 'playwright', ...argv])}); console.log('allowed'); } catch (error) { console.log('refused: ' + error.message); }`
  ).stdout.trim();

describe.skipIf(process.platform === 'win32')(
  'Playwright config guard: a run that is not a listing but mentions --list',
  () => {
    const outside = () => {
      const world = createWorld();
      worlds.push(world);
      setUnit(world, { memoryMax: 'max', swapMax: 'max' });
      return world;
    };

    it('sanity: a plain listing outside the boundary is allowed and a plain run is refused', () => {
      const world = outside();
      expect(guard(world, ['test', '--list'])).toBe('allowed');
      expect(guard(world, ['test'])).toMatch(/^refused/);
    });

    // Fixed by PEWORK-1441: ordinary tests now.
    it.each([
      ['--list as the value of --grep-invert', ['test', '--grep-invert', '--list']],
      ['--list as the value of -G', ['test', '-G', '--list', 'e2e/a.spec.ts']],
      ['--list as the value of --output', ['test', '--output', '--list']],
    ])('refuses %s outside the boundary', (_label, argv) => {
      expect(guard(outside(), argv)).toMatch(/^refused/);
    });
  }
);

describe.skipIf(process.platform === 'win32')(
  'Playwright config guard: commands other than `test` that load the config',
  () => {
    // Defect 2 (not proven end to end: no test server client was run): the guard only looks at `test`. The pinned
    // Playwright also has `test-server` (hidden: starts the server that editors and UI mode drive, and whose dispatcher
    // implements runTests) and `run-test-mcp-server`. Both load playwright.config.ts, so the guard runs and returns
    // without verifying anything. Decide whether these must be refused or verified outside the boundary.
    const outside = () => {
      const world = createWorld();
      worlds.push(world);
      setUnit(world, { memoryMax: 'max', swapMax: 'max' });
      return world;
    };

    it.fails.each([['test-server'], ['run-test-mcp-server']])('refuses `%s` outside the boundary', (command) => {
      expect(guard(outside(), [command])).toMatch(/^refused/);
    });
  }
);

describe.skipIf(process.platform === 'win32')('E2E memory supervisor: a receipt that cannot be written', () => {
  // Defect 3: the supervisor writes the receipt in the `finally` block before it removes its request directory, so a
  // receipt path that cannot be written (missing parent directory, read-only mount) throws out of `finally` and the
  // directory under TMPDIR is left behind. The command itself has already run to completion by then.
  it.fails('removes its request directory even when the receipt file cannot be written', () => {
    const world = createWorld();
    worlds.push(world);
    const marker = world.path('ran');
    const result = world.supervise([
      '--limit-bytes',
      String(96 * 1024 ** 2),
      '--receipt',
      world.path('missing-directory', 'receipt.json'),
      '--',
      process.execPath,
      '-e',
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`,
    ]);
    expect(existsSync(marker)).toBe(true);
    expect(result.status).toBe(1);
    expect(readdirSync(world.tmp)).toEqual([]);
  });
});
