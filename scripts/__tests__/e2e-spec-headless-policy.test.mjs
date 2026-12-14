import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  analyzeSpecSource,
  checkE2eCorpus,
  checkSpecFiles,
  collectSpecFiles,
  formatReport,
} from '../lib/e2e-spec-headless-policy.mjs';

/**
 * PEWORK-345: a spec-level `test.use({ headless: false })` is invisible to `e2e/global-setup.ts`
 * (the CLI and the project's resolved `use` are guarded there; a per-file override is merged in
 * later, per worker). This file pins the standalone AST checker that sees it.
 *
 * Every case is an inline source string. Nothing here writes a file, spawns a process or opens a
 * browser; the one filesystem touch is the read-only corpus control at the bottom.
 */

const PW = `import { test, expect } from '@playwright/test';\n`;
const EXT = `import { test, expect } from './fixtures/extended-test';\n`;

const analyze = (source, fileName = 'sample.spec.ts') => analyzeSpecSource(source, fileName);
const violationLines = (source) => analyze(source).violations.map((violation) => violation.line);

describe('spec-level headed overrides are rejected', () => {
  it('rejects test.use({ headless: false }) from @playwright/test', () => {
    const result = analyze(`${PW}test.use({ headless: false });\n`);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0]).toMatchObject({ kind: 'headless-false', line: 2 });
    expect(result.unresolved).toEqual([]);
    expect(result.clean).toBe(false);
  });

  it.each([
    ['./fixtures/extended-test'],
    ['../fixtures/extended-test'],
    ['../../fixtures/extended-test'],
    ['./fixtures/extended-test.ts'],
    ['../fixtures/extended-test.js'],
  ])('rejects the same call through the repo fixture re-export %s', (specifier) => {
    const result = analyze(`import { test } from '${specifier}';\ntest.use({ headless: false });\n`);
    expect(result.violations).toHaveLength(1);
  });

  it('rejects an aliased named import', () => {
    expect(violationLines(`import { test as t } from '@playwright/test';\nt.use({ headless: false });\n`)).toEqual([2]);
    expect(
      violationLines(`import { test as base } from './fixtures/extended-test';\nbase.use({ headless: false });\n`)
    ).toEqual([2]);
  });

  it('rejects the default import of @playwright/test', () => {
    expect(violationLines(`import pwTest from '@playwright/test';\npwTest.use({ headless: false });\n`)).toEqual([2]);
  });

  it('rejects a namespace import, for both module specifiers', () => {
    expect(violationLines(`import * as pw from '@playwright/test';\npw.test.use({ headless: false });\n`)).toEqual([2]);
    expect(
      violationLines(`import * as ext from '../../fixtures/extended-test';\next.test.use({ headless: false });\n`)
    ).toEqual([2]);
  });

  it('rejects import-equals and require forms', () => {
    expect(violationLines(`import pw = require('@playwright/test');\npw.test.use({ headless: false });\n`)).toEqual([
      2,
    ]);
    expect(violationLines(`const { test: t } = require('@playwright/test');\nt.use({ headless: false });\n`)).toEqual([
      2,
    ]);
    expect(violationLines(`const pw = await import('@playwright/test');\npw.test.use({ headless: false });\n`)).toEqual(
      [2]
    );
  });

  it('rejects bindings reached through const aliases, destructuring and test.extend', () => {
    expect(violationLines(`${PW}const t = test;\nconst u = t;\nu.use({ headless: false });\n`)).toEqual([4]);
    expect(
      violationLines(`import * as pw from '@playwright/test';\nconst { test: t } = pw;\nt.use({ headless: false });\n`)
    ).toEqual([3]);
    expect(
      violationLines(`${PW}const t = test.extend<{ a: number }>({ a: 1 });\nt.use({ headless: false });\n`)
    ).toEqual([3]);
    expect(
      violationLines(`${PW}export const headed = (test as typeof test).extend({});\nheaded.use({ headless: false });\n`)
    ).toEqual([3]);
  });

  it('rejects calls to a detached use function', () => {
    expect(violationLines(`${PW}const { use } = test;\nuse({ headless: false });\n`)).toEqual([3]);
    expect(violationLines(`${PW}const u = test.use;\nu({ headless: false });\n`)).toEqual([3]);
    expect(violationLines(`${PW}test.use.call(test, { headless: false });\n`)).toEqual([2]);
    expect(violationLines(`${PW}test['use']({ headless: false });\n`)).toEqual([2]);
  });

  it('rejects the override anywhere in the file, not only at top level', () => {
    const source = [
      `import { test } from '@playwright/test';`,
      `test.describe('headed block', () => {`,
      `  test.use({ headless: false });`,
      `  test('x', async ({ page }) => {});`,
      `});`,
      ``,
    ].join('\n');
    expect(violationLines(source)).toEqual([3]);
  });

  it('rejects multi-line objects with other options, comments, quoted and computed-literal keys', () => {
    const multi = `${PW}test.use({\n  viewport: { width: 800, height: 600 },\n  // keep it visible\n  headless:\n    false,\n  colorScheme: 'dark',\n});\n`;
    const result = analyze(multi);
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0].line).toBe(5);
    expect(violationLines(`${PW}test.use({ 'headless': false });\n`)).toEqual([2]);
    expect(violationLines(`${PW}test.use({ ['headless']: false });\n`)).toEqual([2]);
  });

  it('rejects wrapped literals: parentheses, as const, satisfies and negated numbers', () => {
    expect(violationLines(`${PW}test.use({ headless: (false) });\n`)).toEqual([2]);
    expect(violationLines(`${PW}test.use({ headless: false as const });\n`)).toEqual([2]);
    expect(violationLines(`${PW}test.use({ headless: !1 });\n`)).toEqual([2]);
    expect(violationLines(`${PW}test.use({ headless: false } satisfies Record<string, unknown>);\n`)).toEqual([2]);
    expect(violationLines(`${PW}test.use(({ headless: false }) as never);\n`)).toEqual([2]);
  });

  it('resolves same-file consts, spreads of literals and conditional arguments', () => {
    expect(violationLines(`${PW}const opts = { headless: false };\ntest.use(opts);\n`)).toEqual([2]);
    expect(violationLines(`${PW}const headed = false;\ntest.use({ headless: headed });\n`)).toEqual([3]);
    expect(violationLines(`${PW}test.use({ ...{ headless: false } });\n`)).toEqual([2]);
    expect(violationLines(`${PW}const base = { headless: false };\ntest.use({ ...base, locale: 'en' });\n`)).toEqual([
      2,
    ]);
    expect(violationLines(`${PW}test.use(process.env.X ? { headless: false } : {});\n`)).toEqual([2]);
    expect(violationLines(`${PW}test.use({ headless: process.env.X ? false : true });\n`)).toEqual([2]);
  });

  it('rejects launchOptions.headless and a headless option fixture set to false', () => {
    const viaLaunch = analyze(`${PW}test.use({ launchOptions: { headless: false, args: [] } });\n`);
    expect(viaLaunch.violations).toHaveLength(1);
    expect(viaLaunch.violations[0].via).toBe('launchOptions');
    const viaExtend = analyze(`${PW}export const t = test.extend({ headless: [false, { option: true }] });\n`);
    expect(viaExtend.violations).toHaveLength(1);
    expect(viaExtend.violations[0].via).toBe('test.extend');
    expect(analyze(`${PW}export const t = test.extend({ headless: false });\n`).violations).toHaveLength(1);
  });

  it('counts every offending call separately and reports its line and column', () => {
    const result = analyze(
      `${PW}test.use({ headless: false });\ntest.use({ headless: true });\ntest.use({ headless: false });\n`
    );
    expect(result.violations.map((violation) => violation.line)).toEqual([2, 4]);
    expect(result.violations[0].column).toBeGreaterThan(0);
  });
});

describe('legitimate spec source is accepted', () => {
  it('accepts headless true and options that do not touch it', () => {
    for (const body of [
      `test.use({ headless: true });`,
      `test.use({ headless: !0 });`,
      `test.use({ headless: true, viewport: { width: 1, height: 1 } });`,
      `test.use({ viewport: { width: 1, height: 1 }, colorScheme: 'dark' });`,
      `test.use({});`,
      `test.use();`,
      `test.use({ launchOptions: { args: ['--x'] } });`,
      `test.describe.configure({ mode: 'serial' });`,
      `const headless = true;\ntest.use({ headless });`,
    ]) {
      const result = analyze(`${PW}${body}\n`);
      expect(result.violations, body).toEqual([]);
      expect(result.unresolved, body).toEqual([]);
      expect(result.clean, body).toBe(true);
    }
  });

  it('ignores comments and string, template and regex text that merely spells the override', () => {
    const source = [
      PW,
      '// test.use({ headless: false });\n',
      '/* test.use({ headless: false }); */\n',
      '/**\n * Do not write test.use({ headless: false }) here.\n */\n',
      "const a = 'test.use({ headless: false })';\n",
      'const b = `test.use({ headless: false })`;\n',
      'const c = "test.use({ headless: false })";\n',
      'const d = /test\\.use\\(\\{ headless: false \\}\\)/;\n',
      'test(`headless: false`, async () => {});\n',
    ].join('');
    const result = analyze(source);
    expect(result.violations).toEqual([]);
    expect(result.unresolved).toEqual([]);
    expect(result.clean).toBe(true);
  });

  it('ignores unrelated functions and objects named use', () => {
    const source = [
      PW,
      `declare function use(options: unknown): void;\n`,
      `use({ headless: false });\n`,
      `const app = { use(_: unknown) {} };\n`,
      `app.use({ headless: false });\n`,
      `const fixtures = { async page({}, use) { await use(false); } };\n`,
      `export const t = test.extend({ page: async ({ page }, use) => { await use(page); } });\n`,
    ].join('');
    const result = analyze(source);
    expect(result.violations).toEqual([]);
    expect(result.unresolved).toEqual([]);
  });

  it('does not treat a binding from some other module, or a type-only import, as a Playwright test', () => {
    expect(analyze(`import { test } from 'vitest';\ntest.use({ headless: false });\n`).clean).toBe(true);
    expect(analyze(`import { test } from './helpers/other';\ntest.use({ headless: false });\n`).clean).toBe(true);
    expect(analyze(`import type { test } from '@playwright/test';\ntest.use({ headless: false });\n`).clean).toBe(true);
    expect(analyze(`import { type test } from '@playwright/test';\ntest.use({ headless: false });\n`).clean).toBe(true);
    expect(analyze(`const test = { use(_: unknown) {} };\ntest.use({ headless: false });\n`).clean).toBe(true);
    expect(
      analyze(`import { expect } from '@playwright/test';\nconst t = expect;\nt.use({ headless: false });\n`).clean
    ).toBe(true);
  });

  it('does not recognise a use call on a namespace member that is not test', () => {
    expect(
      analyze(
        `import * as pw from '@playwright/test';\npw.expect.use({ headless: false });\npw.request.use({ headless: false });\n`
      ).clean
    ).toBe(true);
  });
});

describe('dynamic overrides are diagnosed as unresolved, never clean', () => {
  const cases = {
    'a variable that is not a same-file const': `import { opt } from './x';\ntest.use({ headless: opt });\n`,
    'a function parameter': `export function f(h: boolean) {\n  test.use({ headless: h });\n}\n`,
    'an environment expression': `test.use({ headless: process.env.HEADED !== '1' });\n`,
    'a call result': `test.use({ headless: pick() });\n`,
    'shorthand of an unresolved name': `import { headless } from './x';\ntest.use({ headless });\n`,
    'a let that can be reassigned': `let headless = false;\nheadless = true;\ntest.use({ headless });\n`,
    'a spread of an unresolved object': `import { shared } from './x';\ntest.use({ ...shared });\n`,
    'a spread of a call': `test.use({ ...make() });\n`,
    'a computed key': `const key = 'headless';\ntest.use({ [key]: false });\n`,
    'a template computed key with substitution': 'test.use({ [`head${"less"}`]: false });\n',
    'an unresolved argument identifier': `import { options } from './x';\ntest.use(options);\n`,
    'a call result as the whole argument': `test.use(buildOptions());\n`,
    'a spread argument list': `const args = [{ headless: false }];\ntest.use(...args);\n`,
    'a getter named headless': `test.use({ get headless() { return false; } });\n`,
    'a method named headless': `test.use({ headless() { return false; } });\n`,
    'a non-boolean headless value': `test.use({ headless: 'false' });\n`,
    undefined: `test.use({ headless: undefined });\n`,
    'launchOptions that is not a literal': `import { launch } from './x';\ntest.use({ launchOptions: launch });\n`,
    'an ambiguous same-name const': `const o = { headless: true };\nfunction f() {\n  const o = { headless: true };\n  return o;\n}\ntest.use(o);\n`,
    'a computed member call on the test binding': `const m = 'use';\ntest[m]({ headless: false });\n`,
    'a use reference that escapes': `[{ headless: false }].forEach(test.use);\n`,
    'use.apply': `test.use.apply(test, [{ headless: false }]);\n`,
    'a headless fixture function in test.extend': `export const t = test.extend({ headless: async ({}, use) => { await use(false); } });\n`,
    'a self-referential const chain': `const a = b;\nconst b = a;\ntest.use({ headless: a });\n`,
  };

  it.each(Object.entries(cases))('diagnoses %s', (_label, body) => {
    const result = analyze(`${PW}${body}`);
    expect(result.unresolved.length, body).toBeGreaterThan(0);
    expect(result.clean, body).toBe(false);
    for (const entry of result.unresolved) {
      expect(entry.reason).toEqual(expect.any(String));
      expect(entry.line).toBeGreaterThan(0);
    }
  });

  it('reports a literal false and an unresolved spread in one call as both', () => {
    const result = analyze(`${PW}import { shared } from './x';\ntest.use({ headless: false, ...shared });\n`);
    expect(result.violations).toHaveLength(1);
    expect(result.unresolved).toHaveLength(1);
  });

  it('diagnoses an unparseable file instead of calling it clean', () => {
    const result = analyze(`${PW}test.use({ headless: false \n`);
    expect(result.clean).toBe(false);
    expect(result.unresolved.some((entry) => /syntax|parse/i.test(entry.reason))).toBe(true);
  });

  it('does not diagnose a clean file as unresolved just because it has other dynamic expressions', () => {
    const result = analyze(
      `${PW}const n = compute();\ntest('x', async ({ page }) => { await page.waitForTimeout(n); });\n`
    );
    expect(result.clean).toBe(true);
  });
});

describe('result shape and report', () => {
  it('counts recognised bindings so a checker that sees no imports cannot pass vacuously', () => {
    expect(analyze(`${PW}test('x', async () => {});\n`).testBindingCount).toBe(1);
    expect(analyze(`import { test as a } from '@playwright/test';\nconst b = a;\n`).testBindingCount).toBe(2);
    expect(analyze(`const test = 1;\n`).testBindingCount).toBe(0);
  });

  it('reads TSX and JavaScript sources by extension', () => {
    expect(analyze(`${PW}test.use({ headless: false });\n`, 'a.spec.tsx').violations).toHaveLength(1);
    expect(
      analyze(`import { test } from '@playwright/test';\ntest.use({ headless: false });\n`, 'a.spec.mjs').violations
    ).toHaveLength(1);
  });

  it('formats a report naming the file, line and reason, and a clean summary otherwise', () => {
    const bad = checkSpecFiles([{ file: 'e2e/a.spec.ts', source: `${PW}test.use({ headless: false });\n` }], {});
    const text = formatReport(bad);
    expect(text).toContain('e2e/a.spec.ts:2');
    expect(text).toMatch(/1 violation/);
    expect(bad.ok).toBe(false);
    const good = checkSpecFiles([{ file: 'e2e/b.spec.ts', source: `${PW}test.use({ headless: true });\n` }], {});
    expect(good.ok).toBe(true);
    expect(formatReport(good)).toMatch(/0 violations, 0 unresolved/);
  });

  it('is not clean when unresolved diagnostics exist, and says so in the report', () => {
    const run = checkSpecFiles([{ file: 'e2e/c.spec.ts', source: `${PW}test.use({ headless: flag });\n` }], {});
    expect(run.ok).toBe(false);
    expect(run.unresolved).toHaveLength(1);
    expect(run.unresolved[0].file).toBe('e2e/c.spec.ts');
    expect(formatReport(run)).toMatch(/unresolved/);
  });
});

describe('real e2e corpus control', () => {
  const E2E_DIRECTORY = join(import.meta.dirname, '..', '..', 'e2e');

  /** An independent walk, so the discovery under test is not compared with itself. */
  function walk(directory) {
    const found = [];
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && !entry.name.endsWith('-snapshots')) found.push(...walk(path));
      } else if (/\.spec\.[cm]?[jt]sx?$/.test(entry.name)) {
        found.push(path);
      }
    }
    return found.sort();
  }

  it('finds exactly the spec files an independent walk finds', () => {
    expect(collectSpecFiles(E2E_DIRECTORY)).toEqual(walk(E2E_DIRECTORY));
    expect(collectSpecFiles(E2E_DIRECTORY).length).toBeGreaterThan(100);
  });

  it('has no headed override and no unresolved dynamic override in any spec', { timeout: 30_000 }, () => {
    const run = checkE2eCorpus(E2E_DIRECTORY);
    expect(run.files, 'spec files scanned').toBe(walk(E2E_DIRECTORY).length);
    expect(run.violations, formatReport(run)).toEqual([]);
    expect(run.unresolved, formatReport(run)).toEqual([]);
    expect(run.ok).toBe(true);
  });

  it('recognises a Playwright test binding in every spec that defines tests', { timeout: 30_000 }, () => {
    // Without this a checker that failed to resolve the repo's real import forms would call the
    // whole corpus clean because it never saw a single `test`.
    const run = checkE2eCorpus(E2E_DIRECTORY);
    const blind = [];
    for (const result of run.results) {
      const source = readFileSync(result.fileName, 'utf8');
      if (/^\s*(?:test|it)(?:\.\w+)*\s*\(/m.test(source) && result.testBindingCount === 0) blind.push(result.fileName);
    }
    expect(blind).toEqual([]);
    expect(run.results.filter((result) => result.testBindingCount > 0).length).toBeGreaterThan(100);
  });

  it('catches an override injected into every real spec import form', { timeout: 30_000 }, () => {
    // Takes real corpus files, appends the offending call under the binding the file imports, and
    // requires exactly one violation, so the control proves the checker bites on the repo's imports.
    const specs = walk(E2E_DIRECTORY);
    let injected = 0;
    for (const file of specs) {
      const source = readFileSync(file, 'utf8');
      const named = source.match(
        /import\s*\{[^}]*\btest\b(?:\s+as\s+(\w+))?[^}]*\}\s*from\s*'(?:@playwright\/test|[./]+\/fixtures\/extended-test)'/
      );
      if (!named) continue;
      const local = named[1] ?? 'test';
      const result = analyze(`${source}\n${local}.use({ headless: false });\n`, file);
      expect(result.violations.length, file).toBe(analyze(source, file).violations.length + 1);
      injected += 1;
    }
    expect(injected).toBeGreaterThan(100);
  });

  it('reads only when the e2e directory exists', () => {
    expect(existsSync(E2E_DIRECTORY)).toBe(true);
  });
});
