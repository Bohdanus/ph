// The guard decides from the argument list whether `--list` is Playwright's list flag or the value of another option. This
// file asks the installed Playwright instead of a hand-written list: it reads the option table of the `test` command and
// runs Playwright's own parser (every command action replaced, so nothing starts) on `<option> --list` for every option.
// If a Playwright upgrade adds an option that takes a value, a case here fails until the guard learns it.
import { createRequire } from 'node:module';
import * as streams from 'node:stream/web';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { guardPlaywrightExecution } from '../lib/e2e-memory-config-guard.mjs';
import { verifyE2eMemoryCap } from '../lib/e2e-memory-cap.mjs';

vi.mock('../lib/e2e-memory-cap.mjs', () => ({ verifyE2eMemoryCap: vi.fn() }));

// The suite runs in jsdom, whose global object lacks the web-stream classes Playwright's CLI bundle touches while loading.
for (const name of ['TransformStream', 'ReadableStream', 'WritableStream']) globalThis[name] ??= streams[name];
const require = createRequire(import.meta.url);
const { program } = require('playwright/lib/program');

let taken = null;
for (const command of [program, ...program.commands]) {
  command.exitOverride();
  command.configureOutput({ writeOut() {}, writeErr() {}, outputError() {} });
  if (command !== program) {
    command.action((...received) => {
      taken = { name: command.name(), options: { ...received.at(-1).opts() } };
    });
  }
}
const testCommand = program.commands.find((command) => command.name() === 'test');
const flagsOf = (option) => [option.long, option.short].filter(Boolean);

/** What Playwright does with `playwright test <args>`: 'rejected' before it loads any config, else 'ui', 'list' or 'run'. */
async function playwrightDoes(args) {
  taken = null;
  try {
    await program.parseAsync(['test', ...args], { from: 'user' });
  } catch (error) {
    if (String(error?.code).startsWith('commander.')) return 'rejected';
    throw error;
  }
  expect(taken?.name).toBe('test');
  const { ui, uiHost, uiPort, list } = taken.options;
  if (ui || uiHost || uiPort) return 'ui';
  return list ? 'list' : 'run';
}

function guardChecks(args) {
  vi.mocked(verifyE2eMemoryCap).mockClear();
  guardPlaywrightExecution(['node', 'cli', 'test', ...args]);
  return vi.mocked(verifyE2eMemoryCap).mock.calls.length > 0;
}

describe('the guard agrees with the installed Playwright about what --list means', () => {
  beforeAll(() => {
    expect(testCommand.options.length).toBeGreaterThan(30);
  });

  it('checks `<option> --list` for every option that takes a value, because Playwright takes --list as the value', async () => {
    const taking = testCommand.options.filter((option) => option.required);
    expect(taking.length).toBeGreaterThanOrEqual(20);
    let compared = 0;
    for (const flag of taking.flatMap(flagsOf)) {
      const does = await playwrightDoes([flag, '--list']);
      // Refused by the parser (a value restricted to a few choices): no config is loaded, so the guard is not reached.
      if (does === 'rejected') continue;
      compared += 1;
      // --ui-host and --ui-port start UI mode, which ignores --list; the guard refuses them by name.
      expect(['run', 'ui'], flag).toContain(does);
      expect(guardChecks([flag, '--list']), flag).toBe(true);
    }
    expect(compared).toBeGreaterThanOrEqual(15);
  });

  it('skips the check for `<option> --list` when the option takes no value or an optional one, as Playwright lists', async () => {
    const free = testCommand.options.filter((option) => !option.required);
    for (const flag of free.flatMap(flagsOf)) {
      const does = await playwrightDoes([flag, '--list']);
      if (flag === '--ui' || flag === '--debug') {
        // UI mode ignores --list and runs the suite; the guard keeps checking it.
        expect(does === 'ui' || does === 'list', flag).toBe(true);
        expect(guardChecks([flag, '--list']), flag).toBe(true);
        continue;
      }
      expect(does, flag).toBe('list');
      expect(guardChecks([flag, '--list']), flag).toBe(false);
    }
  });

  it('keeps checking UI and debug runs, whatever else is on the line, because Playwright ignores --list there', async () => {
    for (const args of [
      ['--ui', '--list'],
      ['--list', '--ui'],
      ['--ui-host', 'localhost', '--list'],
      ['--ui-port', '0', '--list'],
      ['--ui-port=0', '--list'],
      ['--list', '--debug'],
      ['--debug=cli', '--list'],
    ]) {
      const does = await playwrightDoes(args);
      // Debug mode still lists; UI mode runs the suite. The guard refuses both rather than telling them apart.
      expect(['ui', 'list'], args.join(' ')).toContain(does);
      expect(guardChecks(args), args.join(' ')).toBe(true);
    }
  });

  it('treats anything that is not exactly --list as not a listing', () => {
    for (const token of ['--list=true', '--list=', '--LIST', '--lis', '--listx', '-list', '--no-list']) {
      expect(guardChecks([token]), token).toBe(true);
    }
  });

  it('follows a bundle of short flags to the letter that takes the next token', async () => {
    const valueLetters = testCommand.options.filter((o) => o.required && o.short).map((o) => o.short.slice(1));
    const booleanLetters = testCommand.options
      .filter((o) => o.short && !o.required && !o.optional)
      .map((o) => o.short.slice(1));
    expect(valueLetters.sort()).toEqual(['G', 'c', 'g', 'j']);
    expect(booleanLetters).toEqual(['x']);
    for (const letter of valueLetters) {
      for (const lead of ['', 'x', 'xx']) {
        const bundle = `-${lead}${letter}`;
        expect(await playwrightDoes([bundle, '--list']), bundle).toBe('run');
        expect(guardChecks([bundle, '--list']), bundle).toBe(true);
      }
    }
    // The value letter closes the bundle only when nothing follows it: here it owns the rest of the token as its value.
    expect(await playwrightDoes(['-gx', '--list'])).toBe('list');
    expect(guardChecks(['-gx', '--list'])).toBe(false);
    expect(await playwrightDoes(['-gfoo', '--list'])).toBe('list');
    expect(guardChecks(['-gfoo', '--list'])).toBe(false);
  });

  it('agrees with the real parser on every short bundle of up to three letters, with --list and other tokens around it', async () => {
    // Every short flag of `test`, plus one letter no option uses, so unknown letters are covered too.
    const letters = [...testCommand.options.filter((o) => o.short).map((o) => o.short.slice(1)), 'z'];
    const bundles = [];
    for (let length = 1; length <= 3; length += 1) {
      const build = (prefix, depth) =>
        depth === 0 ? bundles.push(`-${prefix}`) : letters.forEach((letter) => build(prefix + letter, depth - 1));
      build('', length);
    }
    const mismatches = [];
    let compared = 0;
    let rejected = 0;
    for (const bundle of bundles) {
      for (const argv of [
        [bundle, '--list'],
        [bundle, 'pattern', '--list'],
        [bundle, '--list', 'pattern'],
        [bundle, '--', '--list'],
      ]) {
        const does = await playwrightDoes(argv);
        if (does === 'rejected') {
          rejected += 1;
          continue;
        }
        compared += 1;
        // Playwright lists only on 'list'; the guard skips the memory cap exactly then.
        if (guardChecks(argv) !== (does !== 'list')) mismatches.push({ argv, playwright: does });
      }
    }
    expect(compared).toBeGreaterThan(1000);
    expect(
      mismatches.length,
      `argv the guard decides differently from Playwright, e.g. ${JSON.stringify(mismatches.slice(0, 5))}`
    ).toBe(0);
    expect(rejected + compared).toBe(bundles.length * 4);
  });
});
