// PEWORK-1030 review additions (independent review, 19 Dec): the dangling-import control for `scan` (S13), the ban on
// dynamic import(), require(), globalThis/self/window and a bare Date or crypto in a scanned module (P7, P8), each marked REVIEW.
// The ban has no exception list: none of the scanned modules uses any of them today.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * PEWORK-1030 (audit C slice SCAN-ALL, finding L2): the determinism rule of `filter-registry.ts`
 * ("IEEE basic operations only in anything that decides stored pixels"), enforced by a source scan
 * over EVERY module in `src/filters` and every module outside it that one of them imports for a
 * value (the CPU kernels in `src/tools` and `src/util` the registry entries run). The module list
 * is DERIVED from the directory and the imports, so a new filter module, or a new kernel a filter
 * module imports, is scanned without anyone remembering to add it. It replaces the hand-written
 * list that `filter-registry.test.ts` scanned before, which missed Mosaic, Offset, Min/Max, Custom
 * Kernel and Fade.
 *
 * One hop only, deliberately: `util/selection.ts` (reached through `tools/invert.ts`) builds the
 * selection coverage mask and uses `Math.sqrt`, `Math.PI` and `toBlob`; it decides which pixels a
 * filter replaces, not a filter's bytes, and the coverage step itself (`replaceByCoverage`) is in
 * `filter-contract.ts`, which is scanned. Scanning the kernels' own imports would reach most of the
 * app.
 *
 * Banned in code. Comments are removed first (the rule is written down in them) by the TypeScript
 * printer, not by a regular expression, so `//` inside a string and `/*` inside a line comment are
 * read as what they are:
 * - any `Math` member outside `EXACT_MATH` (library transcendentals such as `Math.exp`, `Math.sqrt`,
 *   `Math.hypot`, and `Math.random`), `Math` used any other way (`Math[name]`, an alias), and `**`:
 *   ECMAScript lets engines approximate them, so their last bits differ between engines;
 * - `Date.now`, `new Date`, `Date(...)`, `performance.now`: time must not decide a pixel;
 * - `crypto.getRandomValues` / `crypto.randomUUID`: randomness must come from a stored seed;
 * - an assignment to `.filter` (a canvas `ctx.filter`, also `+=`, `??=`, `||=`, `&&=`),
 *   `toDataURL` and `toBlob`: browser-defined bytes, different between engines and GPUs;
 * - the same members by bracket name (`x['now']`, `x['filter']`, ...), and `eval` and
 *   `new Function`, which would hide any of the above from a source scan;
 * - `Intl`, `toLocaleString`, `toLocale*` and `localeCompare`: locale-dependent results.
 *
 * Exceptions are listed in `ALLOWED`, each with its reason and its EXACT count, so a second use of
 * an allowed call, or an allowed call moving to another module, fails here. A new exception is a
 * deliberate edit of that table, reviewed like any change to stored arithmetic.
 */

/** `Math` functions that are exact on every engine (no rounding is involved, or IEEE fixes it). */
const EXACT_MATH = new Set(['floor', 'ceil', 'round', 'trunc', 'abs', 'min', 'max', 'sign', 'imul', 'clz32', 'fround']);

/**
 * `Math` constants, allowed: ECMAScript defines each as one specific Number value (the double
 * nearest pi, e, ln 2, ...), so every engine holds the same bits. Computing WITH them is ordinary
 * IEEE arithmetic. None is used by a scanned module today (`deterministic-math.ts` writes pi out).
 */
const MATH_CONSTANTS = new Set(['PI', 'E', 'LN2', 'LN10', 'LOG2E', 'LOG10E', 'SQRT2', 'SQRT1_2']);

/** One banned pattern: a name for the failure message and a global regular expression over code. */
const BANNED: readonly { name: string; pattern: RegExp }[] = [
  { name: 'library Math', pattern: /\bMath\s*\.\s*(\w+)/g },
  { name: 'Math used other than as Math.member', pattern: /\bMath\b(?!\s*\.\s*\w)/g },
  { name: '**', pattern: /\*\*/g },
  { name: 'Date.now', pattern: /\bDate\s*\.\s*now\b/g },
  { name: 'new Date', pattern: /\bnew\s+Date\b/g },
  { name: 'Date()', pattern: /(?<!\bnew\s+)\bDate\s*\(/g },
  { name: 'performance.now', pattern: /\bperformance\s*\.\s*now\b/g },
  { name: 'crypto randomness', pattern: /\bcrypto\s*\.\s*(getRandomValues|randomUUID)\b/g },
  { name: 'ctx.filter assignment', pattern: /\.\s*filter\s*(?:\+|\?\?|\|\||&&)?=(?![=>])/g },
  { name: 'bracket member', pattern: /\[\s*['"`](now|getRandomValues|randomUUID|filter)['"`]\s*\]/g },
  { name: 'eval', pattern: /\beval\b/g },
  { name: 'new Function', pattern: /\bnew\s+Function\b/g },
  { name: 'toDataURL', pattern: /\btoDataURL\b/g },
  { name: 'toBlob', pattern: /\btoBlob\b/g },
  { name: 'Intl', pattern: /\bIntl\b/g },
  { name: 'toLocale*', pattern: /\btoLocale\w*/g },
  { name: 'localeCompare', pattern: /\blocaleCompare\b/g },
];

/**
 * The documented exceptions: module (relative to the repository root) -> token -> count, and why.
 * A token is what `violations` reports: `Math.<member>` for library Math, the banned name otherwise.
 */
const ALLOWED: Readonly<Record<string, { counts: Readonly<Record<string, number>>; reason: string }>> = {
  'src/filters/sliced-runner.ts': {
    counts: { 'performance.now': 1, 'Date.now': 1 },
    reason:
      'The sliced runner reads the clock to decide when a slice has used its time budget and must yield to the ' +
      'event loop. Time decides WHEN a unit runs, never what it computes: the joined result equals `cpu` byte for ' +
      'byte whatever the slice size (`filter-registry.test.ts`, "the sliced form joins to exactly what cpu returns").',
  },
  'src/filters/webgl2-filter-runner.ts': {
    counts: { 'performance.now': 1, 'Date.now': 1 },
    reason:
      'The runner’s default clock (`performance.now`, else `Date.now`) feeds the GPU lifecycle, which uses it only ' +
      'to schedule context re-creation: the creation budget window and the retry backoff (PEWORK-1027). The clock ' +
      'decides WHETHER and WHEN a context is created, never a pixel: a run either succeeds on the GPU or is refused.',
  },
  'src/util/studio-filters.ts': {
    counts: { 'Math.sqrt': 1, '**': 1 },
    reason:
      "Surface Blur's tent weights take one `Math.sqrt` of a small integer (IEEE 754 rounds square root correctly " +
      'and every targeted engine uses it; pinned by `filter-registry.test.ts`, "the util’s only library ' +
      'transcendental"); the one `**` is in the memory estimate, never in a pixel.',
  },
  'src/util/blend-mode-registry.ts': {
    counts: { 'Math.sqrt': 1 },
    reason:
      'Soft Light’s D(b) uses one `Math.sqrt` (a correctly rounded IEEE operation); Fade reaches it through the ' +
      'blend registry and documents it (`fade.ts` header). Fade has no caller and no stored algo yet.',
  },
};

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const FILTERS_DIR = join(REPO_ROOT, 'src/filters');

const PRINTER = ts.createPrinter({ removeComments: true });

const parse = (source: string) => ts.createSourceFile('scanned.ts', source, ts.ScriptTarget.Latest, false);

/** Code only: the module re-printed by the TypeScript printer without its comments. */
const stripComments = (source: string): string => PRINTER.printFile(parse(source));

/** Every banned use in `code`, as tokens (`Math.exp`, `**`, `Date.now`, ...). */
const violations = (code: string): string[] => {
  const found: string[] = [];
  for (const { name, pattern } of BANNED) {
    for (const match of code.matchAll(pattern)) {
      if (name === 'library Math') {
        if (!EXACT_MATH.has(match[1]) && !MATH_CONSTANTS.has(match[1])) found.push(`Math.${match[1]}`);
      } else {
        found.push(name);
      }
    }
  }
  return found;
};

const counts = (tokens: readonly string[]) => {
  const result: Record<string, number> = {};
  for (const token of tokens) result[token] = (result[token] ?? 0) + 1;
  return result;
};

/**
 * REVIEW: what the one-hop import derivation and the named patterns cannot see: `import()` and `require()` load a module
 * the scan never reads; `globalThis`, `self` and `window` reach any API by a computed name; a bare `Date` (an alias such as
 * `const D = Date; D.now()`) or `crypto` hides the member the BANNED patterns look for. The allowed `Date.now` calls
 * (ALLOWED: sliced-runner, webgl2-filter-runner) are removed first. None of these occurs in any scanned module today.
 */
const indirections = (code: string): string[] => [
  ...(code.match(/\bimport\s*\(|\brequire\s*\(|\bglobalThis\b|\bself\b|\bwindow\b/g) ?? []),
  ...(code.replace(/\bDate\s*\.\s*now\b/g, '').match(/\bDate\b/g) ?? []),
  ...(code.match(/\bcrypto\b/g) ?? []),
];

/** The relative modules `source` imports or re-exports for a value (type-only ones skipped). */
const valueImports = (source: string): string[] => {
  const found: string[] = [];
  for (const statement of parse(source).statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (clause?.isTypeOnly) continue;
      const bindings = clause?.namedBindings;
      const onlyTypes =
        clause !== undefined &&
        clause.name === undefined &&
        bindings !== undefined &&
        ts.isNamedImports(bindings) &&
        bindings.elements.length > 0 &&
        bindings.elements.every((element) => element.isTypeOnly);
      if (onlyTypes) continue;
    } else if (!ts.isExportDeclaration(statement) || statement.isTypeOnly || !statement.moduleSpecifier) {
      continue;
    }
    const specifier = (statement.moduleSpecifier as ts.StringLiteral).text;
    if (specifier.startsWith('./') || specifier.startsWith('../')) found.push(specifier);
  }
  return found;
};

const isFile = (path: string) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/** A relative import as the bundler resolves it: as written, then with `.ts`, `.tsx`, `/index.ts`. */
const resolveImport = (from: string, specifier: string): string | null => {
  const target = resolve(dirname(from), specifier);
  return [target, `${target}.ts`, `${target}.tsx`, join(target, 'index.ts')].find(isFile) ?? null;
};

/**
 * Every non-test `.ts` module in `src/filters`, plus every module outside it that one of them
 * imports for a value (one hop: the kernels a filter calls, not those kernels' own helpers; see the
 * header), and every relative import that resolves to no file, which must be none: an import the
 * scan cannot follow would silently leave its module unscanned.
 */
const scan = (
  read: (file: string) => string = (file) => readFileSync(file, 'utf8') // REVIEW: injectable so the dangling-import path can be tested
): { modules: string[]; unresolved: string[] } => {
  const own = readdirSync(FILTERS_DIR)
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts'))
    .map((name) => join(FILTERS_DIR, name));
  const outside = new Set<string>();
  const unresolved: string[] = [];
  for (const file of own) {
    for (const specifier of valueImports(read(file))) {
      const target = resolveImport(file, specifier);
      if (target === null) unresolved.push(`${relative(REPO_ROOT, file)}: ${specifier}`);
      else if (!target.startsWith(FILTERS_DIR + '/')) outside.add(target);
    }
  }
  return { modules: [...own, ...outside].map((file) => relative(REPO_ROOT, file)).sort(), unresolved };
};

/** The processor that runs the registry on layers: not imported by `src/filters`, scanned all the same. */
const ALSO_SCANNED = ['src/tools/filter.ts'];

describe('the filter determinism scan (every module, derived)', () => {
  const { modules: derived, unresolved } = scan();
  const modules = [...derived, ...ALSO_SCANNED];

  it('follows every relative import of a filter module to a file', () => {
    expect(unresolved).toEqual([]);
  });

  it('scans every filter module and the kernels they import: the derived list, pinned so a change is seen', () => {
    // Pinned, not trusted: if a filter module starts importing a new kernel, this fails and the new
    // module is looked at (it is scanned either way, because the list is derived).
    expect(modules).toEqual([
      'src/engine/memory/architecture-workspace-memory-ledger.ts',
      'src/engine/workspace/session-identity.ts',
      'src/filters/box-blur.ts',
      'src/filters/custom-kernel.ts',
      'src/filters/defringe-int.ts',
      'src/filters/deterministic-math.ts',
      'src/filters/fade.ts',
      'src/filters/filter-admission.ts',
      'src/filters/filter-budget-profile.ts',
      'src/filters/filter-budget-startup.ts',
      'src/filters/filter-contract.ts',
      'src/filters/filter-gallery-catalog.ts',
      'src/filters/filter-memory-plan.ts',
      'src/filters/filter-registry.ts',
      'src/filters/filter-stack.ts',
      'src/filters/gaussian.ts',
      'src/filters/gpu-filter-dispatch.ts',
      'src/filters/gpu-runner-lifecycle.ts',
      'src/filters/min-max.ts',
      'src/filters/mosaic.ts',
      'src/filters/offset.ts',
      'src/filters/precomputed-filter-result.ts',
      'src/filters/reduce-color-fringing.ts',
      'src/filters/replay-cost.ts',
      'src/filters/sliced-runner.ts',
      'src/filters/studio-bands.ts',
      'src/filters/unsharp-mask.ts',
      'src/filters/webgl2-defringe.ts',
      'src/filters/webgl2-filter-runner.ts',
      'src/tools/invert.ts',
      'src/util/blend-mode-registry.ts',
      'src/util/defringe.ts',
      'src/util/sha256.ts',
      'src/util/studio-filters.ts',
      'src/tools/filter.ts',
    ]);
    for (const module of Object.keys(ALLOWED)) expect(modules, `allowed but not scanned: ${module}`).toContain(module);
  });

  it.each(modules)('%s: no non-deterministic or device-dependent API outside the documented exceptions', (module) => {
    const code = stripComments(readFileSync(join(REPO_ROOT, module), 'utf8'));
    expect(counts(violations(code)), module).toEqual(ALLOWED[module]?.counts ?? {});
  });

  it('every exception states its reason', () => {
    for (const [module, { reason, counts: allowed }] of Object.entries(ALLOWED)) {
      expect(reason.length, module).toBeGreaterThan(40);
      expect(Object.keys(allowed).length, module).toBeGreaterThan(0);
    }
  });

  // REVIEW additions.
  it.each(modules)('%s: no dynamic import, require, global-object access, or Date/crypto alias', (module) => {
    const code = stripComments(readFileSync(join(REPO_ROOT, module), 'utf8'));
    expect(indirections(code), module).toEqual([]);
  });

  it('scan() collects a relative import that resolves to no file (a dangling import in a filter module)', () => {
    const dangling = scan((file) =>
      file.endsWith('/src/filters/box-blur.ts')
        ? "import { x } from './no-such-module.ts';"
        : readFileSync(file, 'utf8')
    );
    expect(dangling.unresolved).toEqual(['src/filters/box-blur.ts: ./no-such-module.ts']);
    // And the unmodified tree has none.
    expect(scan().unresolved).toEqual([]);
  });
});

describe('the scan bites', () => {
  // Each line holds one banned use, as a mutation of a scanned module would add it.
  const BITES: readonly [string, string][] = [
    ['const w = Math.exp(-x);', 'Math.exp'],
    ['const r = Math.random();', 'Math.random'],
    ['const s = Math.sqrt(d2);', 'Math.sqrt'],
    ['const h = Math.hypot(a, b);', 'Math.hypot'],
    ['const p = Math.pow(a, 2);', 'Math.pow'],
    ['const l = Math . log2(x);', 'Math.log2'],
    ["const f = Math['exp'];", 'Math used other than as Math.member'],
    ['const M = Math;', 'Math used other than as Math.member'],
    ['const q = a ** 2;', '**'],
    ['const t = Date.now();', 'Date.now'],
    ['const d = new Date();', 'new Date'],
    ['const t = performance.now();', 'performance.now'],
    ['crypto.getRandomValues(bytes);', 'crypto randomness'],
    ["ctx.filter = 'blur(2px)';", 'ctx.filter assignment'],
    ['const url = canvas.toDataURL();', 'toDataURL'],
    ['canvas.toBlob(done);', 'toBlob'],
    ['const f = new Intl.NumberFormat();', 'Intl'],
    ['const s = value.toLocaleString();', 'toLocale*'],
    ['names.sort((a, b) => a.localeCompare(b));', 'localeCompare'],
    ['const v = eval(source);', 'eval'],
    ["const f = new Function('return 1');", 'new Function'],
    ['const d = Date();', 'Date()'],
    ["const t = performance['now']();", 'bracket member'],
    ["crypto['getRandomValues'](bytes);", 'bracket member'],
    ["ctx['filter'] = 'blur(2px)';", 'bracket member'],
    ["ctx.filter += ' blur(2px)';", 'ctx.filter assignment'],
    ["ctx.filter ??= 'blur(2px)';", 'ctx.filter assignment'],
    ["ctx.filter ||= 'blur(2px)';", 'ctx.filter assignment'],
  ];

  it.each(BITES)('%s is reported as %s', (line, token) => {
    expect(violations(stripComments(line))).toEqual([token]);
  });

  it('allows the exact Math members, comparisons and array filtering', () => {
    const code = stripComments(
      [
        'const a = Math.floor(x) + Math.ceil(x) + Math.round(x) + Math.trunc(x) + Math.abs(x);',
        'const b = Math.min(1, 2) + Math.max(1, 2) + Math.sign(x) + Math.imul(3, 4) + Math.clz32(1) + Math.fround(x);',
        'const kept = list.filter((v) => v > 0); if (a.filter === b.filter) kept.push(1);',
        '// Math.exp in a comment is the rule written down, not a use: Date.now(), ctx.filter = x',
        "const url = 'http://example.test/path';",
      ].join('\n')
    );
    expect(violations(code)).toEqual([]);
  });

  it('allows the Math constants, which the specification fixes to one value each', () => {
    expect(violations(stripComments('const c = Math.PI * Math.E + Math.LN2 + Math.SQRT1_2;'))).toEqual([]);
  });

  it('a `//` inside a string does not hide the rest of its line', () => {
    expect(violations(stripComments("const u = 'http://x.test/'; const w = Math.exp(1);"))).toEqual(['Math.exp']);
    expect(violations(stripComments('const u = `a//b`; const t = Date.now();'))).toEqual(['Date.now']);
  });

  it('a `/*` inside a line comment does not swallow the code after it', () => {
    const code = stripComments(['// see /* here', 'const w = Math.exp(1);', '// and */ there'].join('\n'));
    expect(violations(code)).toEqual(['Math.exp']);
  });

  it('a `//` inside a regular expression literal is code, not a comment', () => {
    expect(violations(stripComments('const r = /\\/\\//g; const w = Math.cbrt(8);'))).toEqual(['Math.cbrt']);
  });

  it.each([
    ["const m = () => import('../util/x.ts');", 'import('],
    ["const r = require('../util/x.ts');", 'require('],
    ["globalThis['Ma' + 'th'].random();", 'globalThis'],
    ['const D = Date; const t = D.now();', 'Date'],
    ['const C = crypto; C.getRandomValues(b);', 'crypto'],
  ])('REVIEW: %s is an indirection', (line, token) => {
    expect(indirections(stripComments(line))).toContain(token);
  });

  it('REVIEW: the exact Date.now allowance and plain code are not indirections', () => {
    expect(
      indirections(stripComments('const t = Date.now(); const u = performance.now(); const x = Math.floor(1);'))
    ).toEqual([]);
  });

  it('a second use of an allowed call fails its module (counts are exact)', () => {
    const module = 'src/util/studio-filters.ts';
    const code = stripComments(readFileSync(join(REPO_ROOT, module), 'utf8')) + '\nconst extra = Math.sqrt(2);';
    expect(counts(violations(code))).not.toEqual(ALLOWED[module].counts);
  });

  it('derives value imports and skips type-only ones', () => {
    const source = [
      "import { a, type B } from './kernel.ts';",
      "import type { C } from '../types.ts';",
      "import { type D, type E } from '../only-types.ts';",
      "import {\n  f,\n  g,\n} from '../util/multi-line.ts';",
      "export { h } from './re-export.ts';",
      "import { i } from 'node:fs';",
    ].join('\n');
    expect(valueImports(source)).toEqual(['./kernel.ts', '../util/multi-line.ts', './re-export.ts']);
    // Extensionless and default imports count; `export type` does not.
    expect(
      valueImports(
        ["import k from '../util/kernel';", "export type { T } from './t.ts';", "import * as ns from './ns';"].join(
          '\n'
        )
      )
    ).toEqual(['../util/kernel', './ns']);
  });

  it('resolves imports as the bundler does, and reports one that resolves to nothing', () => {
    const from = join(FILTERS_DIR, 'filter-registry.ts');
    expect(resolveImport(from, '../tools/invert.ts')).toBe(join(REPO_ROOT, 'src/tools/invert.ts'));
    expect(resolveImport(from, '../tools/invert')).toBe(join(REPO_ROOT, 'src/tools/invert.ts'));
    expect(resolveImport(from, './no-such-module')).toBeNull();
  });
});
