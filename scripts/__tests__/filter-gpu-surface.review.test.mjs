// Goes to: scripts/__tests__/filter-gpu-surface.review.test.mjs.
// Registration: a REVIEWED entry in scripts/__tests__/test-write-boundaries.test.mjs with `patterns: ''` (no write-shaped
// call; it only reads source files). No BUDGETED entry in suite-budgets.test.mjs (nothing is started) and no Windows
// skip-map entry (nothing is skipped on any platform).
// Review mutants of scripts/lib/filter-gpu-surface.mjs and of the source tree that these kill, none of which the existing
// surface tests kill: framing block L16; parser block L28 L30 L31 L35; directory pattern block L03 L05; pinned entries
// P10 P11 P12 P14 P18 P19 P24 P25 P26 P27 P30 P31 (a reviewed list member deleted); exempt-module block S1 S2 S3 S4
// (a new value import in draw.ts, rect.ts, canvas.ts or document-frame.ts). L24 is an equivalent mutant (the revision
// regular expression already refuses a leading dash).
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';

import ts from 'typescript';

import { describe, expect, it } from 'vitest';

import {
  computeSurfaceDigest,
  FILTER_GPU_SURFACE_PATTERNS,
  parseLsTree,
  patternSelects,
  selectSurface,
  SURFACE_DIGEST_SCHEMA,
} from '../lib/filter-gpu-surface.mjs';

/**
 * Independent-review additions for the filter GPU surface (PEWORK-1448 and the code it sits in).
 *
 * The existing tests drive the digest from a hand-written tree with the schema taken from the module itself,
 * and pin the pattern list only where an import closure reaches a member. These add what they leave open:
 * the digest framing pinned against a value computed outside this repository's code, the parser's refusals,
 * the two ways a directory pattern could over-select, the list members no closure pins, and the modules the
 * four exempt files hide.
 */

const ROOT = resolve(import.meta.dirname, '../..');
const oid = (digit) => digit.repeat(40);
const lsTree = (rows) => rows.map(([mode, type, id, path]) => `${mode} ${type} ${id}\t${path}\0`).join('');

describe('the digest framing, pinned against a SHA-256 computed outside this module', () => {
  // Computed with Python's hashlib over the text below, not with this module: the schema line, one `patterns` line
  // with the list as compact JSON, then one `mode type object-id "path"` line per selected entry in path byte order.
  const TEXT =
    'ph.filter-gpu-surface/1\n' +
    'patterns ["a/**","b/c.txt"]\n' +
    `100644 blob ${oid('1')} "a/x.ts"\n` +
    `100755 blob ${oid('2')} "a/y z.ts"\n` +
    `100644 blob ${oid('3')} "b/c.txt"\n`;
  const DIGEST = 'b2a0676c9ad248fbffb1240df87fe611fb570a1701e633f6e1dc6db6e940990c';

  it('gives the pinned digest for a fixed tree and pattern list, whatever order git lists it in', () => {
    const rows = [
      ['100644', 'blob', oid('3'), 'b/c.txt'],
      ['100644', 'blob', oid('9'), 'a/__tests__/x.test.ts'],
      ['100755', 'blob', oid('2'), 'a/y z.ts'],
      ['100644', 'blob', oid('8'), 'docs/readme.md'],
      ['100644', 'blob', oid('1'), 'a/x.ts'],
    ];
    const patterns = ['a/**', 'b/c.txt'];
    expect(computeSurfaceDigest(parseLsTree(lsTree(rows)), patterns).digest).toBe(DIGEST);
    expect(computeSurfaceDigest(parseLsTree(lsTree([...rows].reverse())), patterns).digest).toBe(DIGEST);
    expect(TEXT).toContain(`${SURFACE_DIGEST_SCHEMA}\n`);
  });

  it('keeps the schema name, so a new schema is a visible decision that retires every receipt', () => {
    expect(SURFACE_DIGEST_SCHEMA).toBe('ph.filter-gpu-surface/1');
  });
});

describe('parseLsTree refuses what git never prints', () => {
  const record = (id, path = 'a.ts', mode = '100644', type = 'blob') => `${mode} ${type} ${id}\t${path}\0`;

  it('reads SHA-1 and SHA-256 object ids and nothing else that merely looks like hex', () => {
    expect(parseLsTree(record(oid('a')))).toHaveLength(1);
    expect(parseLsTree(record('a'.repeat(64)))).toHaveLength(1);
    for (const bad of ['a'.repeat(7), 'a'.repeat(39), 'a'.repeat(41), 'a'.repeat(63), 'A'.repeat(40), 'g'.repeat(40)])
      expect(() => parseLsTree(record(bad)), bad).toThrow(/unexpected ls-tree record/);
  });

  it('refuses an absolute or empty path, and input that is not text', () => {
    expect(() => parseLsTree(record(oid('a'), '/etc/passwd'))).toThrow(/unexpected ls-tree path/);
    expect(() => parseLsTree(record(oid('a'), ''))).toThrow(/unexpected ls-tree/);
    for (const bad of [undefined, null, 12, {}, Buffer.from('')])
      expect(() => parseLsTree(bad)).toThrow('ls-tree output must be a string');
  });

  it('refuses a tree with more than half a million entries instead of hashing it', () => {
    const one = record(oid('a'), 'p');
    expect(parseLsTree(one.repeat(500_000))).toHaveLength(500_000);
    expect(() => parseLsTree(one.repeat(500_001))).toThrow('the tree has too many entries');
  });
});

describe('a directory pattern selects below its directory and nothing else', () => {
  it('does not match the directory anywhere but at the start of the path', () => {
    expect(patternSelects('src/filters/**', 'src/filters/a.ts')).toBe(true);
    expect(patternSelects('src/filters/**', 'vendor/src/filters/a.ts')).toBe(false);
    expect(patternSelects('src/filters/**', 'src/filtersX/a.ts')).toBe(false);
  });

  it('treats a pattern whose `**` is not preceded by a slash as one exact path', () => {
    expect(patternSelects('src/foo**', 'src/foobar/x.ts')).toBe(false);
    expect(patternSelects('src/foo**', 'src/foo/x.ts')).toBe(false);
    expect(patternSelects('src/foo**', 'src/foo**')).toBe(true);
  });

  it('selects every non-test file below the directory, however deep, and no `__tests__` file at any depth', () => {
    const rows = [
      ['100644', 'blob', oid('1'), 'src/filters/a.ts'],
      ['100644', 'blob', oid('2'), 'src/filters/deep/er/b.ts'],
      ['100644', 'blob', oid('3'), 'src/filters/deep/__tests__/c.test.ts'],
      ['100644', 'blob', oid('4'), 'src/filters/__tests__/d/e.ts'],
    ];
    const { entries } = selectSurface(parseLsTree(lsTree(rows)), ['src/filters/**']);
    expect(entries.map((entry) => entry.path)).toEqual(['src/filters/a.ts', 'src/filters/deep/er/b.ts']);
  });
});

describe('the reviewed entries that no import closure pins', () => {
  // The closure tests in filter-gpu-surface.test.mjs keep every module that src/filters imports, and every hook that
  // imports from src/filters, in the list. These members are reached by neither (they are ENTRIES, or the qualification
  // run itself), so deleting one by mistake is detected by nothing else. Removing one on purpose is a reviewed decision
  // that retires every receipt: change this list in the same commit.
  const PINNED_ENTRIES = {
    'src/tools/toolProcessors.ts': 'the processor table every tool runs through',
    'src/tools/sharpen.ts': 'the Sharpen processor',
    'src/tools/blur.ts': 'the Blur processor',
    'src/util/raster-filter-limit.ts': 'the pixel limit a filter run is admitted under',
    'src/hooks/filter-layer-raster.ts': 'the raster a filter is staged from',
    'src/hooks/raster-command-refusal.ts': 'the refusal a user sees for an over-limit layer',
    'src/components/FilterDialog/**': 'the dialog a user drives',
    'src/components/ToolbarsRight/FilterGallery/**': 'the gallery a user drives',
    'playwright.filters-gpu.config.ts': 'the qualification run configuration',
    'src/engine/verification/filter-qualification.ts': 'what the run executes and how it judges the renderer',
    'e2e/helpers/filter-gallery-layers.ts': 'the helper the filter specs build their layers with',
    'e2e/helpers/filter-processor-probe.ts': 'the helper the filter specs read processor output with',
  };

  it('still lists each of them', () => {
    expect(Object.keys(PINNED_ENTRIES).filter((pattern) => !FILTER_GPU_SURFACE_PATTERNS.includes(pattern))).toEqual([]);
  });

  it('lists the raster size limits once, as an exact path, beside the selection code that reads them', () => {
    expect(FILTER_GPU_SURFACE_PATTERNS.filter((pattern) => pattern === 'src/util/raster-limits.ts')).toHaveLength(1);
    expect(FILTER_GPU_SURFACE_PATTERNS).toContain('src/util/selection.ts');
    expect(
      FILTER_GPU_SURFACE_PATTERNS.some((pattern) => patternSelects(pattern, 'src/util/raster-limits.ts')),
      'the size limits are selected'
    ).toBe(true);
    // Not selected: the other size-limit modules a filter does not read, so an edit to them keeps receipts valid.
    expect(FILTER_GPU_SURFACE_PATTERNS.some((pattern) => patternSelects(pattern, 'src/util/zip.ts'))).toBe(false);
  });
});

describe('what the four exempt modules hide from the import closure', () => {
  // filter-gpu-surface.test.mjs does not follow the imports of draw.ts, rect.ts, canvas.ts and document-frame.ts
  // (selection.ts takes one helper from each). Anything they import is therefore outside both the surface and the
  // closure check. This pins that hidden set: a new import in one of the four turns this red, and the author then
  // either adds the module to the surface or adds it here with the reason it cannot change a filter's output.
  const EXEMPT = ['src/util/draw.ts', 'src/util/rect.ts', 'src/util/canvas.ts', 'src/contexts/document-frame.ts'];
  const HIDDEN = {
    'src/tools/brush.ts': 'imported by draw.ts for brush strokes, which selection.ts does not call',
    'src/tools/text.ts': 'imported by rect.ts',
    'src/util/brush-airbrush.ts': 'imported by draw.ts for brush strokes, which selection.ts does not call',
    'src/util/color.ts': 'imported by rect.ts',
    'src/util/constants.ts': 'imported by rect.ts',
    'src/util/release-canvas.ts':
      'imported by text.ts only to give back the private raster its creator made when creation throws (PEWORK-1623), and the error is rethrown: no canvas whose pixels are returned is passed',
    'src/util/string.ts': 'imported by text.ts',
  };

  const isFile = (path) => existsSync(join(ROOT, path)) && statSync(join(ROOT, path)).isFile();

  const resolveImport = (from, specifier) => {
    const alias = specifier.startsWith('@/');
    if (!alias && !specifier.startsWith('.')) return null;
    const base = alias ? `src/${specifier.slice(2)}` : posix.normalize(posix.join(posix.dirname(from), specifier));
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`])
      if (isFile(candidate)) return candidate;
    return `unresolved:${base}`;
  };

  const valueSpecifiers = (file) => {
    const source = ts.createSourceFile(file, readFileSync(join(ROOT, file), 'utf8'), ts.ScriptTarget.Latest, true);
    const found = [];
    for (const statement of source.statements) {
      const specifier = statement.moduleSpecifier;
      if (!specifier || !ts.isStringLiteral(specifier)) continue;
      if (ts.isImportDeclaration(statement)) {
        const clause = statement.importClause;
        if (clause?.isTypeOnly) continue;
        const named = clause?.namedBindings;
        if (clause && !clause.name && named && ts.isNamedImports(named) && named.elements.every((e) => e.isTypeOnly))
          continue;
      } else if (!ts.isExportDeclaration(statement) || statement.isTypeOnly) continue;
      found.push(specifier.text);
    }
    const dynamic = (node) => {
      const [first] =
        ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments : [];
      if (first && ts.isStringLiteral(first)) found.push(first.text);
      ts.forEachChild(node, dynamic);
    };
    dynamic(source);
    return found;
  };

  /** Every module reachable by value imports from `roots`, through any module, with the module that first reached it. */
  const reach = (roots) => {
    const seen = new Map(roots.map((root) => [root, null]));
    const queue = [...roots];
    while (queue.length > 0) {
      const file = queue.pop();
      if (file.startsWith('unresolved:')) continue;
      for (const specifier of valueSpecifiers(file)) {
        const target = resolveImport(file, specifier);
        if (target !== null && !seen.has(target)) {
          seen.set(target, file);
          queue.push(target);
        }
      }
    }
    return seen;
  };

  it('reaches no module that is neither in the surface nor named here, and nothing that cannot be resolved', () => {
    const covered = (file) => FILTER_GPU_SURFACE_PATTERNS.some((pattern) => patternSelects(pattern, file));
    const hidden = [...reach(EXEMPT)].map(([file]) => file).filter((file) => !EXEMPT.includes(file) && !covered(file));
    expect(hidden.filter((file) => file.startsWith('unresolved:'))).toEqual([]);
    expect(hidden.sort()).toEqual(Object.keys(HIDDEN).sort());
  });

  it('keeps release-canvas.ts outside the surface on purpose: no pattern selects it, so editing it leaves the digest alone', () => {
    const covered = (file) => FILTER_GPU_SURFACE_PATTERNS.some((pattern) => patternSelects(pattern, file));
    expect(covered('src/util/release-canvas.ts')).toBe(false);
    // selection.ts and invert.ts call it too and are in the surface, so what they pass it is covered by the digest.
    expect(covered('src/util/selection.ts')).toBe(true);
    const tree = (blob) =>
      lsTree([
        ['100644', 'blob', blob, 'src/util/release-canvas.ts'],
        ['100644', 'blob', oid('a'), 'src/util/selection.ts'],
      ]);
    expect(computeSurfaceDigest(parseLsTree(tree(oid('1')))).digest).toBe(
      computeSurfaceDigest(parseLsTree(tree(oid('2')))).digest
    );
    // The control: the same edit to a selected file does move the digest.
    const selected = (blob) => lsTree([['100644', 'blob', blob, 'src/util/selection.ts']]);
    expect(computeSurfaceDigest(parseLsTree(selected(oid('1')))).digest).not.toBe(
      computeSurfaceDigest(parseLsTree(selected(oid('2')))).digest
    );
  });

  it('text.ts calls releaseCanvas only inside a catch clause that rethrows, so the hidden import cannot change a returned raster', () => {
    const source = ts.createSourceFile(
      'src/tools/text.ts',
      readFileSync(join(ROOT, 'src/tools/text.ts'), 'utf8'),
      ts.ScriptTarget.Latest,
      true
    );
    const calls = [];
    const find = (node, kind) => {
      let found = false;
      const walk = (child) => {
        if (child.kind === kind) found = true;
        ts.forEachChild(child, walk);
      };
      walk(node);
      return found;
    };
    const visit = (node, catchClause) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'releaseCanvas')
        calls.push(
          catchClause !== null &&
            find(catchClause, ts.SyntaxKind.ThrowStatement) &&
            !find(catchClause, ts.SyntaxKind.ReturnStatement)
        );
      ts.forEachChild(node, (child) => visit(child, ts.isCatchClause(child) ? child : catchClause));
    };
    visit(source, null);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(Boolean)).toBe(true);
  });

  it('is looking at the right files: each exempt module exists and selection.ts still imports from each of them', () => {
    for (const file of EXEMPT) expect(isFile(file), file).toBe(true);
    const fromSelection = valueSpecifiers('src/util/selection.ts').map((s) =>
      resolveImport('src/util/selection.ts', s)
    );
    expect(fromSelection).toEqual(expect.arrayContaining(EXEMPT));
  });
});
