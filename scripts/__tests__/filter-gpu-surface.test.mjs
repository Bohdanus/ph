import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';

import ts from 'typescript';

import { describe, expect, it, vi } from 'vitest';

import {
  computeSurfaceDigest,
  diffSurface,
  FILTER_GPU_SURFACE_PATTERNS,
  isSafeRevision,
  parseLsTree,
  patternSelects,
  readTreeEntries,
  selectSurface,
  SURFACE_DIGEST_SCHEMA,
} from '../lib/filter-gpu-surface.mjs';

const ROOT = resolve(import.meta.dirname, '../..');
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

/** `git ls-tree -r -z` output written by hand. */
const lsTree = (rows) => rows.map(([mode, type, oid, path]) => `${mode} ${type} ${oid}\t${path}\0`).join('');

const TREE = [
  ['100644', 'blob', A, 'src/filters/gaussian.ts'],
  ['100644', 'blob', B, 'src/filters/__tests__/gaussian.test.ts'],
  ['100644', 'blob', C, 'src/tools/filter.ts'],
  ['100644', 'blob', A, 'src/tools/brush.ts'],
  ['100644', 'blob', B, 'qualification/filters/x.owner.json'],
];
const PATTERNS = ['src/filters/**', 'src/tools/filter.ts'];

describe('parseLsTree', () => {
  it('reads mode, type, object id and path, including paths with spaces and tabs', () => {
    const entries = parseLsTree(lsTree([...TREE, ['100755', 'blob', A, 'dir/with space\tand tab.sh']]));
    expect(entries).toHaveLength(6);
    expect(entries[0]).toEqual({ mode: '100644', type: 'blob', oid: A, path: 'src/filters/gaussian.ts' });
    expect(entries[5].path).toBe('dir/with space\tand tab.sh');
  });

  it('refuses a malformed record instead of hashing a half-read tree', () => {
    for (const bad of [
      '100644 blob xyz\tp\0',
      '100644 blob\tp\0',
      `100644 blob ${A}\t\0`,
      `10064 blob ${A}\tp\0`,
      `100644 tag ${A}\tp\0`,
    ])
      expect(() => parseLsTree(bad)).toThrow();
    expect(() => parseLsTree(7)).toThrow(TypeError);
  });
});

describe('selection', () => {
  it('a /** pattern selects below its directory except __tests__; others are exact paths', () => {
    expect(patternSelects('src/filters/**', 'src/filters/gaussian.ts')).toBe(true);
    expect(patternSelects('src/filters/**', 'src/filters/a/b.ts')).toBe(true);
    expect(patternSelects('src/filters/**', 'src/filters/__tests__/a.ts')).toBe(false);
    expect(patternSelects('src/filters/**', 'src/filters-extra/a.ts')).toBe(false);
    expect(patternSelects('src/filters/**', 'src/filters/')).toBe(false);
    expect(patternSelects('src/tools/filter.ts', 'src/tools/filter.ts')).toBe(true);
    expect(patternSelects('src/tools/filter.ts', 'src/tools/filter.tsx')).toBe(false);
  });

  it('reports a pattern that selects nothing', () => {
    expect(selectSurface(parseLsTree(lsTree(TREE)), [...PATTERNS, 'src/gone.ts']).unmatchedPatterns).toEqual([
      'src/gone.ts',
    ]);
  });
});

describe('computeSurfaceDigest', () => {
  const entries = () => parseLsTree(lsTree(TREE));

  it('equals a SHA-256 of the hand-written canonical text', () => {
    // Independent oracle: the framing written out literally, sorted by path.
    const text =
      `${SURFACE_DIGEST_SCHEMA}\n` +
      `patterns ["src/filters/**","src/tools/filter.ts"]\n` +
      `100644 blob ${A} "src/filters/gaussian.ts"\n` +
      `100644 blob ${C} "src/tools/filter.ts"\n`;
    const oracle = createHash('sha256').update(text, 'utf8').digest('hex');
    const result = computeSurfaceDigest(entries(), PATTERNS);
    expect(result.digest).toBe(oracle);
    expect(result.entries.map((e) => e.path)).toEqual(['src/filters/gaussian.ts', 'src/tools/filter.ts']);
    expect(result.unmatchedPatterns).toEqual([]);
  });

  it('does not depend on the order git lists entries in', () => {
    const reversed = parseLsTree(lsTree([...TREE].reverse()));
    expect(computeSurfaceDigest(reversed, PATTERNS).digest).toBe(computeSurfaceDigest(entries(), PATTERNS).digest);
  });

  it('changes when a selected file changes content, mode or name, or appears or disappears', () => {
    const base = computeSurfaceDigest(entries(), PATTERNS).digest;
    const variants = [
      TREE.map((row) => (row[3] === 'src/tools/filter.ts' ? [row[0], row[1], B, row[3]] : row)),
      TREE.map((row) => (row[3] === 'src/tools/filter.ts' ? ['100755', row[1], row[2], row[3]] : row)),
      TREE.map((row) =>
        row[3] === 'src/filters/gaussian.ts' ? [row[0], row[1], row[2], 'src/filters/gauss.ts'] : row
      ),
      [...TREE, ['100644', 'blob', C, 'src/filters/new.ts']],
      TREE.filter((row) => row[3] !== 'src/filters/gaussian.ts'),
    ];
    for (const variant of variants)
      expect(computeSurfaceDigest(parseLsTree(lsTree(variant)), PATTERNS).digest).not.toBe(base);
  });

  it('does not change for files outside the set, unit tests, or a committed receipt', () => {
    const base = computeSurfaceDigest(entries(), PATTERNS).digest;
    const variants = [
      TREE.map((row) => (row[3] === 'src/tools/brush.ts' ? [row[0], row[1], C, row[3]] : row)),
      TREE.map((row) => (row[3].includes('__tests__') ? [row[0], row[1], C, row[3]] : row)),
      [...TREE, ['100644', 'blob', C, 'qualification/filters/y.gpu-box-1.json']],
    ];
    for (const variant of variants)
      expect(computeSurfaceDigest(parseLsTree(lsTree(variant)), PATTERNS).digest).toBe(base);
  });

  it('changes when the pattern list itself changes', () => {
    expect(computeSurfaceDigest(entries(), [...PATTERNS, 'src/tools/brush.ts']).digest).not.toBe(
      computeSurfaceDigest(entries(), PATTERNS).digest
    );
  });

  it('refuses a tree that lists one path twice', () => {
    const doubled = parseLsTree(lsTree([...TREE, TREE[0]]));
    expect(() => computeSurfaceDigest(doubled, PATTERNS)).toThrow(/duplicate/);
  });
});

describe('diffSurface', () => {
  it('lists added, removed and modified paths, sorted', () => {
    const before = parseLsTree(
      lsTree([
        ['100644', 'blob', A, 'b'],
        ['100644', 'blob', A, 'c'],
        ['100644', 'blob', A, 'd'],
      ])
    );
    const after = parseLsTree(
      lsTree([
        ['100644', 'blob', B, 'b'],
        ['100644', 'blob', A, 'd'],
        ['100644', 'blob', A, 'a'],
      ])
    );
    expect(diffSurface(before, after)).toEqual([
      { path: 'a', change: 'added' },
      { path: 'b', change: 'modified' },
      { path: 'c', change: 'removed' },
    ]);
  });
});

describe('revisions and git', () => {
  it('passes only plain revisions to git', () => {
    for (const good of ['HEAD', A, 'abc1234', 'origin/main', 'task/x-1']) expect(isSafeRevision(good)).toBe(true);
    for (const bad of ['-n', '--output=x', 'a..b', 'HEAD~1', 'a b', '', 7, 'x'.repeat(201)])
      expect(isSafeRevision(bad)).toBe(false);
  });

  it('reads a tree through ls-tree with fixed arguments, and refuses an unsafe revision before running git', () => {
    const run = vi.fn(() => lsTree(TREE));
    expect(readTreeEntries('HEAD', { cwd: '/repo', run })).toHaveLength(TREE.length);
    expect(run).toHaveBeenCalledWith(
      'git',
      ['ls-tree', '-r', '-z', '--full-tree', 'HEAD'],
      expect.objectContaining({ cwd: '/repo' })
    );
    run.mockClear();
    expect(() => readTreeEntries('--output=/tmp/x', { run })).toThrow(/refusing/);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('the reviewed pattern list', () => {
  it('has no dead entry: every pattern names a file (or a non-empty directory) in this checkout', () => {
    for (const pattern of FILTER_GPU_SURFACE_PATTERNS) {
      if (pattern.endsWith('/**')) {
        const dir = join(ROOT, pattern.slice(0, -3));
        expect(existsSync(dir) && statSync(dir).isDirectory(), pattern).toBe(true);
        expect(
          readdirSync(dir).some((name) => name !== '__tests__'),
          pattern
        ).toBe(true);
      } else {
        expect(existsSync(join(ROOT, pattern)), pattern).toBe(true);
      }
    }
  });

  it('a change to the raster size limits changes the digest, so earlier receipts stop matching (PEWORK-1448)', () => {
    const tree = (limits, other) =>
      parseLsTree(
        lsTree([
          ['100644', 'blob', limits, 'src/util/raster-limits.ts'],
          ['100644', 'blob', other, 'src/util/zip.ts'],
        ])
      );
    const base = computeSurfaceDigest(tree(A, B)).digest;
    expect(computeSurfaceDigest(tree(C, B)).digest).not.toBe(base);
    expect(computeSurfaceDigest(tree(A, C)).digest).toBe(base);
  });

  it('a change to session acceptance invalidates the previous GPU receipt (PEWORK-1530)', () => {
    const tree = (session, other) =>
      parseLsTree(
        lsTree([
          ['100644', 'blob', session, 'src/engine/workspace/session-identity.ts'],
          ['100644', 'blob', other, 'src/util/zip.ts'],
        ])
      );
    const base = computeSurfaceDigest(tree(A, B)).digest;
    expect(computeSurfaceDigest(tree(C, B)).digest).not.toBe(base);
    expect(computeSurfaceDigest(tree(A, C)).digest).toBe(base);
  });

  it('includes the runner, the qualification definition and every qualification spec, and no unit test', () => {
    const list = [...FILTER_GPU_SURFACE_PATTERNS];
    expect(list).toContain('src/filters/**');
    expect(list).toContain('scripts/lib/filter-gpu-surface.mjs');
    expect(list).toContain('e2e/filters-gpu/renderer-probe.qualify.ts');
    expect(list.some((p) => p.includes('__tests__') || p.startsWith('qualification/'))).toBe(false);
    expect(Object.isFrozen(FILTER_GPU_SURFACE_PATTERNS)).toBe(true);
  });
});

describe('the surface contains what src/filters imports (static value-import closure)', () => {
  /**
   * Modules the closure reaches but does not follow or require, each with the reason it is not GPU filter
   * behaviour. A new import of anything else from src/filters (one or more hops) turns this test red until the
   * module is added to FILTER_GPU_SURFACE_PATTERNS or here, with a reason a reviewer can check.
   */
  const NOT_FOLLOWED = {
    'src/util/draw.ts': 'brush and path drawing; selection.ts takes only pointsBoundingPos (bounds of a path)',
    'src/util/rect.ts': 'rectangle arithmetic of selection bounds, not pixel values',
    'src/util/canvas.ts': 'resetOverlayAlpha for the on-screen selection overlay, not filter output',
    'src/util/release-canvas.ts':
      'gives back the backing store of a canvas the caller is done with; no canvas whose pixels are returned is passed',
    'src/contexts/document-frame.ts': 'document-to-canvas coordinate mapping of selection paths',
  };

  const walk = (dir) =>
    readdirSync(join(ROOT, dir)).flatMap((name) => {
      const rel = `${dir}/${name}`;
      if (statSync(join(ROOT, rel)).isDirectory()) return name === '__tests__' ? [] : walk(rel);
      return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [rel] : [];
    });

  const resolveImport = (from, specifier) => {
    const alias = specifier.startsWith('@/'); // `@` is `src` (tsconfig.app.json, vite.config.ts)
    if (!alias && !specifier.startsWith('.')) return null; // packages are pinned by the lockfile, not the surface
    const base = alias ? `src/${specifier.slice(2)}` : posix.normalize(posix.join(posix.dirname(from), specifier));
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`])
      if (existsSync(join(ROOT, candidate)) && statSync(join(ROOT, candidate)).isFile()) return candidate;
    return `unresolved:${base}`;
  };

  /** Relative imports and re-exports that bring a value (type-only ones are erased and run nothing). */
  const valueImports = (file) => {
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

  const closure = (roots) => {
    const seen = new Map(roots.map((root) => [root, null]));
    const queue = [...roots];
    while (queue.length > 0) {
      const file = queue.pop();
      if (file in NOT_FOLLOWED || file.startsWith('unresolved:')) continue;
      for (const specifier of valueImports(file)) {
        const target = resolveImport(file, specifier);
        if (target !== null && !seen.has(target)) {
          seen.set(target, file);
          queue.push(target);
        }
      }
    }
    return seen;
  };

  const ROOTS = [...walk('src/filters'), 'src/engine/verification/webgl-renderer-record.ts'];

  it('every module reached from src/filters and the classifier is in the surface or explained', () => {
    const reached = closure(ROOTS);
    const outside = [...reached]
      .filter(([file]) => !(file in NOT_FOLLOWED))
      .filter(([file]) => !FILTER_GPU_SURFACE_PATTERNS.some((pattern) => patternSelects(pattern, file)))
      .map(([file, via]) => `${file} (imported by ${via})`);
    expect(outside).toEqual([]);
    expect(ROOTS).toContain('src/filters/webgl2-filter-runner.ts');
  });

  // Admission, refusal and retry live in hooks: they decide whether a filter runs at all, so a receipt taken before
  // one of them changed must not stay valid (review follow-up of PEWORK-1029).
  it('every module under src/hooks that imports from src/filters is in the surface', () => {
    const hooks = walk('src/hooks').filter((file) =>
      valueImports(file).some((specifier) => resolveImport(file, specifier)?.startsWith('src/filters/'))
    );
    expect(hooks.filter((file) => !FILTER_GPU_SURFACE_PATTERNS.some((p) => patternSelects(p, file)))).toEqual([]);
    expect(hooks).toContain('src/hooks/useFilterDialog.ts');
  });

  it('explains only modules the closure actually reaches (no stale exclusions)', () => {
    const reached = closure(ROOTS);
    expect(Object.keys(NOT_FOLLOWED).filter((file) => !reached.has(file))).toEqual([]);
  });

  it('sees a value import added one hop away (control)', () => {
    // invert.ts -> selection.ts is a value import two hops from src/filters/filter-stack.ts.
    const reached = closure(['src/filters/filter-stack.ts']);
    expect(reached.get('src/tools/invert.ts')).toBe('src/filters/filter-stack.ts');
    expect(reached.get('src/util/selection.ts')).toBe('src/tools/invert.ts');
  });
});
