import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  analyzeSpecSource,
  checkE2eCorpus,
  checkSpecFiles,
  collectE2eFiles,
  collectSpecFiles,
  formatReport,
  main,
  roleOfFile,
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
    'a headless fixture function that passes a computed value': `export const t = test.extend({ headless: async ({}, use) => { await use(pick()); } });\n`,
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

describe('hostile forms are never clean', () => {
  const NS = `import * as pw from '@playwright/test';\nimport { test } from '@playwright/test';\ndeclare const other: any;\ndeclare const flag: boolean;\ndeclare function register(x: unknown): void;\ndeclare function mutate(x: unknown): void;\ndeclare function makeArgs(): string[];\ndeclare function makeIgnore(): string[];\ndeclare const fx: any;\ndeclare const key: string;\ndeclare const page: any;\ndeclare const app: any;\ndeclare function makeFixtures(): any;\ndeclare function tag(s: TemplateStringsArray, ...v: unknown[]): void;\n`;
  const H = '{ headless: false }';
  // [label, source after the NS preamble, verdict]. `violation`: a literal headed override is found.
  // `unresolved`: the checker cannot follow it and says so. No row may be clean.
  const rows = [
    // ---- the test object reached through an expression the checker follows ----
    ['test || x alias', `const t = test || other;\nt.use(${H});`, 'violation'],
    ['test ?? x alias', `const t = test ?? other;\nt.use(${H});`, 'violation'],
    ['(test || x).use', `(test || other).use(${H});`, 'violation'],
    ['(test ?? x).use', `(test ?? other).use(${H});`, 'violation'],
    ['conditional alias', `const t = flag ? test : other;\nt.use(${H});`, 'violation'],
    ['comma alias', `const t = (0, test);\nt.use(${H});`, 'violation'],
    ['&& alias', `const t = flag && test;\nt.use(${H});`, 'violation'],
    ['optional call chain', `test?.use?.(${H});`, 'violation'],
    ['.call with a null this', `test.use.call(null, ${H});`, 'violation'],
    ['extend chain', `const t = test.extend({}).extend({});\nt.use(${H});`, 'violation'],
    ['await import destructure', `const { test: t } = await import('@playwright/test');\nt.use(${H});`, 'violation'],
    ['literal false beside an unseen spread', `test.use({ headless: false, ...other });`, 'violation'],
    ['double negation of zero', `test.use({ headless: !!0 });`, 'violation'],
    ['spread of a parenthesised conditional', `test.use({ ...(flag ? ${H} : {}) });`, 'violation'],
    ['duplicate keys', `test.use({ headless: false, headless: true });`, 'violation'],
    [
      'headless fixture option on extend',
      `export const t = test.extend({}).extend({ headless: [false, { option: true }] });`,
      'violation',
    ],
    // ---- more test modules ----
    ['playwright/test', `import { test as pt } from 'playwright/test';\npt.use(${H});`, 'violation'],
    [
      'experimental-ct-react',
      `import { test as ct } from '@playwright/experimental-ct-react';\nct.use(${H});`,
      'violation',
    ],
    [
      'experimental-ct-vue',
      `import { test as ct } from '@playwright/experimental-ct-vue';\nct.use(${H});`,
      'violation',
    ],
    ['default as alias', `import { default as d } from '@playwright/test';\nd.use(${H});`, 'violation'],
    // ---- the browser shown another way ----
    ['ignoreDefaultArgs true', `test.use({ launchOptions: { ignoreDefaultArgs: true } });`, 'violation'],
    [
      'ignoreDefaultArgs --headless',
      `test.use({ launchOptions: { ignoreDefaultArgs: ['--headless'] } });`,
      'violation',
    ],
    [
      'ignoreDefaultArgs --headless=new',
      `test.use({ launchOptions: { ignoreDefaultArgs: ['--headless=new'] } });`,
      'violation',
    ],
    ['args --headed', `test.use({ launchOptions: { args: ['--no-sandbox', '--headed'] } });`, 'violation'],
    ['args --headless=false', `test.use({ launchOptions: { args: ['--headless=false'] } });`, 'violation'],
    ['args through a const', `const args = ['--headed'];\ntest.use({ launchOptions: { args } });`, 'violation'],
    ['launchOptions through a const', `const lo = { headless: false };\ntest.use({ launchOptions: lo });`, 'violation'],
    // ---- the test object escapes into code the checker does not read ----
    ['object holding test', `const h = { test };\nh.test.use(${H});`, 'unresolved'],
    ['destructure from an object holding test', `const { test: t } = { test };\nt.use(${H});`, 'unresolved'],
    ['array holding test', `[test][0].use(${H});`, 'unresolved'],
    ['assigned after declaration', `let t: any;\nt = test;\nt.use(${H});`, 'unresolved'],
    ['returned from an arrow', `const f = () => test;\nf().use(${H});`, 'unresolved'],
    ['forEach over [test]', `[test].forEach((t) => t.use(${H}));`, 'unresolved'],
    ['for-of over [test]', `for (const t of [test]) t.use(${H});`, 'unresolved'],
    ['class static field', `class Holder {\n  static t = test;\n}\nHolder.t.use(${H});`, 'unresolved'],
    ['Reflect.get', `Reflect.get(test, 'use')(${H});`, 'unresolved'],
    ['argument to a function', `register(test);`, 'unresolved'],
    ['default parameter value', `export function apply(t = test) {\n  t.use(${H});\n}`, 'unresolved'],
    ['returned from a function', `export default function pick() {\n  return test;\n}`, 'unresolved'],
    ['assigned to globalThis', `Object.assign(globalThis, { test });`, 'unresolved'],
    ['nested destructure of the namespace', `const { test: { use } } = pw;\nuse(${H});`, 'unresolved'],
    ['rest of the namespace', `const { test: t, ...rest } = pw;\nregister(rest);`, 'unresolved'],
    ['spread of the namespace', `const copy = { ...pw };\ncopy.test.use(${H});`, 'unresolved'],
    ['namespace values', `Object.values(pw).forEach(register);`, 'unresolved'],
    ['detached use passed to Reflect.apply', `const { use } = test;\nReflect.apply(use, test, [${H}]);`, 'unresolved'],
    ['use handed to a timer', `const u = test.use;\nsetTimeout(u, 0, ${H});`, 'unresolved'],
    ['Reflect.apply of test.use', `Reflect.apply(test.use, test, [${H}]);`, 'unresolved'],
    ['test.use.bind', `test.use.bind(test)(${H});`, 'unresolved'],
    ['extend read, not called', `const e = test.extend;\ne({ headless: [false, { option: true }] });`, 'unresolved'],
    ['computed member call', `const k = 'use';\ntest[k](${H});`, 'unresolved'],
    ['computed member read', `const k = 'use';\nconst fn = test[k];\nregister(fn);`, 'unresolved'],
    ['spread argument list', `test.use(...[${H}]);`, 'unresolved'],
    // ---- loading a test module dynamically ----
    ['import().then', `import('@playwright/test').then(({ test: t }) => t.use(${H}));`, 'unresolved'],
    ['require aliased', `const r = require;\nconst { test: t } = r('@playwright/test');\nt.use(${H});`, 'unresolved'],
    [
      'require of a non-literal',
      `const m = '@playwright/test';\nconst loaded = require(m);\nloaded.test.use(${H});`,
      'unresolved',
    ],
    [
      'import of a non-literal',
      `const m = '@playwright/test';\nconst loaded = await import(m);\nloaded.test.use(${H});`,
      'unresolved',
    ],
    ['module name as a bare string', `const name = '@playwright/test';\nregister(name);`, 'unresolved'],
    ['eval', `eval('test.use(${H})');`, 'unresolved'],
    ['new Function', `new Function('test', 'test.use(${H})')(test);`, 'unresolved'],
    ['Function call', `Function('return 1')();`, 'unresolved'],
    ['eval as a value', `const e = eval;\nregister(e);`, 'unresolved'],
    [
      'createRequire',
      `import { createRequire } from 'node:module';\nconst r = createRequire(import.meta.url);\nregister(r);`,
      'unresolved',
    ],
    // ---- a same-file options object changed before use ----
    ['property assigned', `const o = { headless: true };\no.headless = false;\ntest.use(o);`, 'unresolved'],
    ['element assigned', `const o = { headless: true };\no['headless'] = false;\ntest.use(o);`, 'unresolved'],
    [
      'nested property assigned',
      `const o = { launchOptions: { headless: true } };\no.launchOptions.headless = false;\ntest.use(o);`,
      'unresolved',
    ],
    ['compound assignment', `const o = { headless: true };\no.headless ||= false;\ntest.use(o);`, 'unresolved'],
    ['increment', `const o = { retries: 0 };\no.retries++;\ntest.use(o);`, 'unresolved'],
    ['delete', `const o: { headless?: boolean } = { headless: true };\ndelete o.headless;\ntest.use(o);`, 'unresolved'],
    ['Object.assign', `const o = { headless: true };\nObject.assign(o, ${H});\ntest.use(o);`, 'unresolved'],
    [
      'Object.defineProperty',
      `const o = { headless: true };\nObject.defineProperty(o, 'headless', { value: false });\ntest.use(o);`,
      'unresolved',
    ],
    ['Reflect.set', `const o = { headless: true };\nReflect.set(o, 'headless', false);\ntest.use(o);`, 'unresolved'],
    ['handed to another function', `const o = { headless: true };\nmutate(o);\ntest.use(o);`, 'unresolved'],
    [
      'launchOptions const mutated',
      `const lo = { headless: true };\nlo.headless = false;\ntest.use({ launchOptions: lo });`,
      'unresolved',
    ],
    [
      'args const mutated',
      `const args = ['--no-sandbox'];\nargs.push('--headed');\ntest.use({ launchOptions: { args } });`,
      'unresolved',
    ],

    // ---- test.extend fixtures that set the browser's headedness ----
    [
      'launchOptions fixture tuple',
      `export const t = test.extend({ launchOptions: [{ headless: false }, { option: true }] });`,
      'violation',
    ],
    [
      'launchOptions fixture plain',
      `export const t = test.extend({ launchOptions: { headless: false } });`,
      'violation',
    ],
    [
      'launchOptions fixture ignoreDefaultArgs',
      `export const t = test.extend({ launchOptions: [{ ignoreDefaultArgs: true }, { option: true }] });`,
      'violation',
    ],
    [
      'launchOptions fixture args --headed',
      `export const t = test.extend({ launchOptions: { args: ['--headed'] } });`,
      'violation',
    ],
    [
      'launchOptions fixture function',
      `export const t = test.extend({ launchOptions: async ({}, use) => { await use({ headless: false }); } });`,
      'violation',
    ],
    [
      'launchOptions fixture method',
      `export const t = test.extend({ async launchOptions({}, use) { await use({ headless: false }); } });`,
      'violation',
    ],
    [
      'headless fixture function',
      `export const t = test.extend({ headless: async ({}, use) => { await use(false); } });`,
      'violation',
    ],
    [
      'extend with a const fixture object',
      `const fixtures = { headless: [false, { option: true }] };\nexport const t = test.extend(fixtures);`,
      'violation',
    ],
    [
      'extend with a spread const fixture object',
      `const fixtures = { launchOptions: { headless: false } };\nexport const t = test.extend({ ...fixtures });`,
      'violation',
    ],
    [
      'browser fixture launch headless false',
      `export const t = test.extend({ browser: async ({ playwright }, use) => { const b = await playwright.chromium.launch({ headless: false }); await use(b); } });`,
      'violation',
    ],
    [
      'browser fixture launch --headed',
      `export const t = test.extend({ browser: async ({ playwright }, use) => { await use(await playwright.chromium.launch({ args: ['--headed'] })); } });`,
      'violation',
    ],
    [
      'browser fixture method',
      `export const t = test.extend({ async browser({ playwright }, use) { await use(await playwright.chromium.launch({ headless: false })); } });`,
      'violation',
    ],
    [
      'browser fixture tuple',
      `export const t = test.extend({ browser: [async ({ playwright }, use) => { await use(await playwright.chromium.launch({ headless: false })); }, { scope: 'worker' }] });`,
      'violation',
    ],
    ['extend with an unseen argument', `export const t = test.extend(fx);`, 'unresolved'],
    ['extend with an unseen spread', `export const t = test.extend({ ...fx });`, 'unresolved'],
    ['extend with a call result', `export const t = test.extend(makeFixtures());`, 'unresolved'],
    ['extend with a computed fixture name', `export const t = test.extend({ [key]: 1 });`, 'unresolved'],
    ['extend with a spread argument', `export const t = test.extend(...[{}]);`, 'unresolved'],
    ['launchOptions fixture from elsewhere', `export const t = test.extend({ launchOptions: fx });`, 'unresolved'],
    [
      'launchOptions fixture function without a value',
      `export const t = test.extend({ launchOptions: async ({}, use) => { await use(makeFixtures()); } });`,
      'unresolved',
    ],
    [
      'launchOptions fixture function without use',
      `export const t = test.extend({ launchOptions: async () => ({}) });`,
      'unresolved',
    ],
    [
      'browser fixture launch with a non-literal argument',
      `export const t = test.extend({ browser: async ({ playwright, launchOptions }, use) => { await use(await playwright.chromium.launch(launchOptions)); } });`,
      'unresolved',
    ],
    // ---- direct headed launches anywhere in the file ----
    [
      'chromium.launch headless false',
      `async function open() {\n  return pw.chromium.launch({ headless: false });\n}`,
      'violation',
    ],
    [
      'launchPersistentContext headless false',
      `async function open() {\n  return pw.chromium.launchPersistentContext('', { headless: false });\n}`,
      'violation',
    ],
    [
      'launchServer headless false in beforeAll',
      `test.beforeAll(async () => {\n  await pw.chromium.launchServer({ headless: false });\n});`,
      'violation',
    ],
    [
      'launch with args --headed',
      `async function open() {\n  return pw.chromium.launch({ args: ['--headed'] });\n}`,
      'violation',
    ],
    // ---- more spellings of the test module ----
    ['sibling ./extended-test', `import { test as e } from './extended-test';\ne.use(${H});`, 'violation'],
    ['extended-test.tsx', `import { test as e } from '../fixtures/extended-test.tsx';\ne.use(${H});`, 'violation'],
    ['@playwright/test/index', `import { test as e } from '@playwright/test/index';\ne.use(${H});`, 'violation'],
    ['playwright/test.js', `import { test as e } from 'playwright/test.js';\ne.use(${H});`, 'violation'],
    ['non-null assertion', `test!.use(${H});`, 'violation'],
    // ---- namespace members and extend results used as values ----
    ['pw.test as an argument', `register(pw.test);`, 'unresolved'],
    ['pw.default as an argument', `register(pw.default);`, 'unresolved'],
    ['pw.test in an object', `const holder = { t: pw.test };\nregister(holder);`, 'unresolved'],
    ['extend result as an argument', `register(test.extend({}));`, 'unresolved'],
    ['extend result in an object', `const holder = { t: test.extend({}) };\nregister(holder);`, 'unresolved'],
    ['extend result returned from an arrow', `const make = () => test.extend({});\nregister(make);`, 'unresolved'],
    // ---- options objects reached through more than a name-based write ----
    ['spread into an array passed on', `const o = { headless: true };\nmutate(...[o]);\ntest.use(o);`, 'unresolved'],
    ['array holding the options', `const o = { headless: true };\n[o].forEach(mutate);\ntest.use(o);`, 'unresolved'],
    ['object holding the options', `const o = { headless: true };\nmutate({ o });\ntest.use(o);`, 'unresolved'],
    [
      'object holding the options under another key',
      `const o = { headless: true };\nmutate({ keep: o });\ntest.use(o);`,
      'unresolved',
    ],
    [
      'tagged template with the options',
      `const o = { headless: true };\ntag\`${'$'}{o}\`;\ntest.use(o);`,
      'unresolved',
    ],
    [
      'alias then write',
      `const o = { headless: true };\nconst p = o;\np.headless = false;\ntest.use(o);`,
      'unresolved',
    ],
    [
      'alias used for the options',
      `const o = { headless: true };\nconst p = o;\np.headless = false;\ntest.use(p);`,
      'unresolved',
    ],
    [
      'nested alias then write',
      `const o = { launchOptions: { headless: true } };\nconst inner = o.launchOptions;\ninner.headless = false;\ntest.use(o);`,
      'unresolved',
    ],
    [
      'destructure then write',
      `const o = { launchOptions: { headless: true } };\nconst { launchOptions } = o;\nlaunchOptions.headless = false;\ntest.use(o);`,
      'unresolved',
    ],
    [
      'destructuring assignment target',
      `const o = { headless: true };\n({ a: o.headless } = { a: false });\ntest.use(o);`,
      'unresolved',
    ],
    [
      'array destructuring assignment target',
      `const o = { headless: true };\n[o.headless] = [false];\ntest.use(o);`,
      'unresolved',
    ],
    ['for-of write target', `const o = { headless: true };\nfor (o.headless of [false]);\ntest.use(o);`, 'unresolved'],
    ['for-in write target', `const o = { headless: true };\nfor (o.headless in { x: 1 });\ntest.use(o);`, 'unresolved'],
    [
      'method call on the options array',
      `const args = ['--no-sandbox'];\nargs.map(register);\ntest.use({ launchOptions: { args } });`,
      'unresolved',
    ],
    // ---- the browser-callback exemption is narrow ----
    [
      'eval inside a page callback',
      `test('x', async () => {\n  await page.evaluate(() => eval('1'));\n});`,
      'unresolved',
    ],
    [
      'require inside a page callback',
      `test('x', async () => {\n  await page.evaluate(() => require(key));\n});`,
      'unresolved',
    ],
    [
      'createRequire inside a page callback',
      `test('x', async () => {\n  await page.evaluate(() => createRequire('x'));\n});`,
      'unresolved',
    ],
    [
      'dynamic import in a callback of a non-page receiver',
      `test('x', async () => {\n  await app.evaluate(() => import(key));\n});`,
      'unresolved',
    ],
    // ---- values the checker cannot read ----
    ['args from elsewhere', `test.use({ launchOptions: { args: other } });`, 'unresolved'],
    ['args from a call result', `test.use({ launchOptions: { args: makeArgs() } });`, 'unresolved'],
    [
      'ignoreDefaultArgs from a call result',
      `test.use({ launchOptions: { ignoreDefaultArgs: makeIgnore() } });`,
      'unresolved',
    ],
    ['args with an unseen entry', `test.use({ launchOptions: { args: ['--x', other] } });`, 'unresolved'],
    ['ignoreDefaultArgs from elsewhere', `test.use({ launchOptions: { ignoreDefaultArgs: other } });`, 'unresolved'],
    ['null headless', `test.use({ headless: null as never });`, 'unresolved'],
    ['void 0 headless', `test.use({ headless: void 0 });`, 'unresolved'],
    ['numeric headless', `test.use({ headless: 0 as unknown as boolean });`, 'unresolved'],
    ['function headless', `test.use({ headless: () => false } as never);`, 'unresolved'],
  ];

  it.each(rows)('%s', (_label, body, verdict) => {
    const result = analyze(`${NS}${body}\n`);
    expect(result.clean, body).toBe(false);
    if (verdict === 'violation') {
      expect(result.violations.length, body).toBeGreaterThan(0);
    } else {
      expect(result.violations, body).toEqual([]);
      expect(result.unresolved.length, body).toBeGreaterThan(0);
    }
  });

  it('has at least 120 rows, every one clean-free by construction', () => {
    expect(rows.length).toBeGreaterThanOrEqual(120);
    expect(new Set(rows.map(([label]) => label)).size).toBe(rows.length);
  });

  it('does not report harmless uses of the test object', () => {
    const source = `${NS}
test.describe('a', () => {
  test.beforeEach(async ({ page }) => {});
  test.skip(flag, 'reason');
  test.setTimeout(5_000);
  test('x', async ({ page }) => {
    await test.step('s', async () => {});
    test.info().annotations.push({ type: 'a' });
  });
});
const t = test;
const { describe } = test;
const e = pw.test.extend({});
export { t };
export default test;
test.use.call(test, { headless: true });
if (!test) throw new Error('missing');
type T = typeof test;
`;
    const result = analyze(source);
    expect(result.unresolved).toEqual([]);
    expect(result.violations).toEqual([]);
  });

  it('leaves ordinary options objects and computed launch options alone', () => {
    const source = `${NS}
const o = { headless: true, viewport: { width: 1, height: 1 } };
const lo = { args: ['--no-sandbox'] };
if (o.headless) register(o.viewport.width === 1);
test.use(o);
test.use({ launchOptions: lo, ...o });
test.use.call(test, o);
async function open() {
  return pw.chromium.launch({ headless: flag });
}
export const t = test.extend({ launchOptions: [{ headless: true }, { option: true }] });
`;
    const result = analyze(source);
    expect(result.violations).toEqual([]);
    // `register(o.viewport.width === 1)` is a comparison, so `o` is not handed over; nothing else is diagnosed.
    expect(result.unresolved).toEqual([]);
  });

  it('does not diagnose a browser fixture that launches headless', () => {
    const source = `${NS}export const t = test.extend({ browser: async ({ playwright }, use) => { await use(await playwright.chromium.launch({ headless: true })); } });\n`;
    expect(analyze(source).clean).toBe(true);
  });

  it('does not diagnose dynamic imports and Function inside page callbacks, which run in the browser', () => {
    const source = `${NS}
test('x', async ({ page }) => {
  await page.evaluate(async (url) => {
    const m = await import(/* @vite-ignore */ url);
    const f = new Function('return 1');
    return [m, f];
  }, 'a');
});
`;
    expect(analyze(source).clean).toBe(true);
    const detachedFunction = `${NS}test('x', async () => {\n  await page.evaluate(() => {\n    const F = Function;\n    return F;\n  });\n});\n`;
    expect(analyze(detachedFunction).clean).toBe(true);
    expect(analyze(`${NS}const F = Function;\nregister(F);\n`).clean).toBe(false);
    const viaLocator = `${NS}test('x', async () => {\n  await page.locator('canvas').evaluate((el, url) => import(url));\n});\n`;
    expect(analyze(viaLocator).clean).toBe(true);
    // The same text outside a page callback runs in Node and is diagnosed.
    expect(analyze(`${NS}const m = await import(urlFromElsewhere);\n`).clean).toBe(false);
  });
});

describe('conditional arms, imports and tie-breaks', () => {
  it('reads both arms of a headless conditional', () => {
    expect(analyze(`${PW}test.use({ headless: process.env.X ? true : false });\n`).violations).toHaveLength(1);
    expect(analyze(`${PW}test.use({ headless: process.env.X ? false : true });\n`).violations).toHaveLength(1);
    expect(analyze(`${PW}test.use({ headless: process.env.X ? true : true });\n`).violations).toEqual([]);
  });

  it('reads both arms of a conditional options argument', () => {
    expect(analyze(`${PW}test.use(process.env.X ? {} : { headless: false });\n`).violations).toHaveLength(1);
    expect(analyze(`${PW}test.use(process.env.X ? { headless: false } : {});\n`).violations).toHaveLength(1);
  });

  it('reads both sides of || and ?? in an options argument, and only the right of &&', () => {
    expect(analyze(`${PW}test.use({ headless: true } || { headless: false });\n`).violations).toHaveLength(1);
    expect(analyze(`${PW}test.use({ headless: false } ?? {});\n`).violations).toHaveLength(1);
    expect(analyze(`${PW}test.use(process.env.X && { headless: false });\n`).violations).toHaveLength(1);
  });

  it('recognises `default as t` and the default import of the test modules', () => {
    expect(
      analyze(`import { default as t } from '@playwright/test';\nt.use({ headless: false });\n`).violations
    ).toHaveLength(1);
    expect(
      analyze(`import { default as t } from './fixtures/extended-test';\nt.use({ headless: false });\n`).violations
    ).toHaveLength(1);
  });

  it('lets a name that is the test object in one scope and the namespace in another count as the test object', () => {
    const source = [
      `import * as pw from '@playwright/test';`,
      `import { test } from '@playwright/test';`,
      `function a() {`,
      `  const x = test;`,
      `  x.use({ headless: false });`,
      `}`,
      `function b() {`,
      `  const x = pw;`,
      `  void x;`,
      `}`,
      ``,
    ].join('\n');
    expect(analyze(source).violations).toHaveLength(1);
    // And a name that is the test object's `use` in one scope and the namespace in another is `use`.
    const useSource = [
      `import * as pw from '@playwright/test';`,
      `import { test } from '@playwright/test';`,
      `function a() {`,
      `  const x = test.use;`,
      `  x({ headless: false });`,
      `}`,
      `function b() {`,
      `  const x = pw;`,
      `  void x;`,
      `}`,
      ``,
    ].join('\n');
    expect(analyze(useSource).violations).toHaveLength(1);
  });

  it('lets the test object outrank the namespace and `use` when two arms of a conditional differ', () => {
    const NSP = `import * as pw from '@playwright/test';\nimport { test } from '@playwright/test';\ndeclare const flag: boolean;\n`;
    expect(analyze(`${NSP}const t = flag ? pw : test;\nt.use({ headless: false });\n`).violations).toHaveLength(1);
    expect(analyze(`${NSP}const t = flag ? test : pw;\nt.use({ headless: false });\n`).violations).toHaveLength(1);
    expect(analyze(`${NSP}const u = flag ? pw : test.use;\nu({ headless: false });\n`).violations).toHaveLength(1);
  });

  it('does not treat the `this` handed to test.use.call as a leak', () => {
    expect(analyze(`${PW}test.use.call(test, { headless: true });\n`).clean).toBe(true);
  });
});

describe('command line exit codes', () => {
  const E2E = join(import.meta.dirname, '..', '..', 'e2e');
  const run = (check, argv = []) => {
    const out = [];
    const code = main(argv, (text) => out.push(text), { check });
    return { code, text: out.join('') };
  };
  const scan = (source, role) => () => checkSpecFiles([{ file: 'e2e/a.spec.ts', source, role }]);

  it('exits 0 for a clean scan and prints the summary', () => {
    const result = run(scan(`${PW}test.use({ headless: true });\n`));
    expect(result.code).toBe(0);
    expect(result.text).toMatch(/1 spec \+ 0 support modules scanned, 0 violations, 0 unresolved/);
  });

  it('exits 1 for a violation, even when unresolved diagnostics exist too', () => {
    expect(run(scan(`${PW}test.use({ headless: false });\n`)).code).toBe(1);
    expect(run(scan(`${PW}test.use({ headless: false, ...unknownOptions });\n`)).code).toBe(1);
  });

  it('exits 2 when only unresolved diagnostics remain', () => {
    const result = run(scan(`${PW}test.use({ headless: flag });\n`));
    expect(result.code).toBe(2);
    expect(result.text).toMatch(/unresolved:/);
  });

  it('exits 3, never 0, when nothing was scanned', () => {
    expect(run(() => checkSpecFiles([])).code).toBe(3);
    // Only support modules found: still no spec, still not a pass.
    expect(run(scan(`${PW}\n`, 'support')).code).toBe(3);
    expect(run(() => undefined).code).toBe(3);
  });

  it('exits 1, not 3, for a violation in a support module when no spec file exists', () => {
    const result = run(scan(`${PW}test.use({ headless: false });\n`, 'support'));
    expect(result.code).toBe(1);
    expect(result.text).toMatch(/violation:/);
  });

  it('exits 3 when the scan throws or the directory is missing or is not a directory', () => {
    const thrown = run(() => {
      throw new Error('EACCES: permission denied');
    });
    expect(thrown.code).toBe(3);
    expect(thrown.text).toMatch(/could not scan: EACCES/);
    const out = [];
    expect(main([join(E2E, 'definitely-not-here')], (text) => out.push(text))).toBe(3);
    expect(out.join('')).toMatch(/could not scan/);
    expect(main([join(E2E, 'README.md')], () => {})).toBe(3);
  });

  it('exits 0 on the real e2e directory', { timeout: 30_000 }, () => {
    const out = [];
    expect(main([E2E], (text) => out.push(text))).toBe(0);
    expect(out.join('')).toMatch(/0 violations, 0 unresolved/);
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
        if (entry.name === 'node_modules' || entry.name === '__tests__' || entry.name.endsWith('-snapshots')) continue;
        found.push(...walk(path));
      } else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !/\.d\.[cm]?ts$/.test(entry.name)) {
        const spec = /\.(spec|test)\.[cm]?[jt]sx?$/.test(entry.name) && !/\.unit\.(spec|test)\.ts$/.test(entry.name);
        found.push({ file: path, role: spec ? 'spec' : 'support' });
      }
    }
    return found.sort((a, b) => (a.file < b.file ? -1 : 1));
  }
  const specsOf = (files) => files.filter(({ role }) => role === 'spec').map(({ file }) => file);

  it('finds exactly the files an independent walk finds, and every spec Playwright would collect', () => {
    const expected = walk(E2E_DIRECTORY);
    expect(collectE2eFiles(E2E_DIRECTORY)).toEqual(expected);
    expect(collectSpecFiles(E2E_DIRECTORY)).toEqual(specsOf(expected));
    expect(collectSpecFiles(E2E_DIRECTORY).length).toBeGreaterThan(100);
  });

  it('classifies file names the way Playwright collects them', () => {
    for (const name of [
      'a.spec.ts',
      'a.test.ts',
      'a.spec.tsx',
      'a.test.mjs',
      'a.spec.cjs',
      'a.test.jsx',
      'a.spec.mts',
    ]) {
      expect(roleOfFile(name), name).toBe('spec');
    }
    // testIgnore: `*.unit.spec.ts` and `*.unit.test.ts` are never collected, so they are support files.
    for (const name of [
      'a.unit.spec.ts',
      'a.unit.test.ts',
      'helper.ts',
      'extended-test.ts',
      'global-setup.ts',
      'x.js',
    ]) {
      expect(roleOfFile(name), name).toBe('support');
    }
    for (const name of ['a.d.ts', 'a.d.mts', 'a.json', 'a.md', 'a.spec.ts.snap', 'a.png', 'a']) {
      expect(roleOfFile(name), name).toBeNull();
    }
  });

  it('includes the shared fixture module and excludes vitest unit directories', () => {
    const files = collectE2eFiles(E2E_DIRECTORY);
    const fixture = files.find(({ file }) => file.endsWith(join('fixtures', 'extended-test.ts')));
    expect(fixture?.role).toBe('support');
    expect(files.some(({ file }) => file.includes(`${join('e2e', 'helpers', '__tests__')}`))).toBe(false);
    expect(files.every(({ file }) => !file.split('/').includes('__tests__'))).toBe(true);
  });

  it('has no headed override and no unresolved diagnostic in any spec or support module', { timeout: 30_000 }, () => {
    const run = checkE2eCorpus(E2E_DIRECTORY);
    const expected = walk(E2E_DIRECTORY);
    expect(run.files, 'files scanned').toBe(expected.length);
    expect(run.specs, 'specs scanned').toBe(specsOf(expected).length);
    expect(run.support, 'support modules scanned').toBe(expected.length - specsOf(expected).length);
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
    let injected = 0;
    for (const file of specsOf(walk(E2E_DIRECTORY))) {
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

  it('catches a headed fixture injected into the shared fixture module', () => {
    const file = join(E2E_DIRECTORY, 'fixtures', 'extended-test.ts');
    const source = readFileSync(file, 'utf8');
    expect(analyze(source, file).clean).toBe(true);
    expect(
      analyze(`${source}\nexport const headed = test.extend({ headless: [false, { option: true }] });\n`, file)
        .violations
    ).toHaveLength(1);
    expect(analyze(`${source}\nbase.use({ headless: false });\n`, file).violations).toHaveLength(1);
  });

  it('reads only when the e2e directory exists', () => {
    expect(existsSync(E2E_DIRECTORY)).toBe(true);
  });
});
