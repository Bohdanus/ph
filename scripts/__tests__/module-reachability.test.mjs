import { describe, expect, it } from 'vitest';

import {
  blankComments,
  importSpecifiers,
  isSourceFile,
  isTestFile,
  resolveSpecifier,
  unfollowedImports,
  unreachableModules,
} from '../lib/module-reachability.mjs';

/** A tree from `{ path: 'source' }`, with a main entry that imports what a test says it imports. */
const tree = (files) => new Map(Object.entries(files));
const unreachable = (files) =>
  Object.fromEntries(unreachableModules(tree(files), 'src/main.tsx').map((r) => [r.file, r.kind]));

describe('importSpecifiers', () => {
  it('reads static, side-effect, re-export, dynamic and new URL imports as runtime edges', () => {
    const source = `
      import a from './a';
      import { b, c } from "./b";
      import './side';
      export * from './star';
      export { d } from './d';
      const lazy = () => import('./lazy');
      const worker = new Worker(new URL('./worker.ts', import.meta.url));
      import x, { type Y } from './mixed';
    `;
    expect(importSpecifiers(source)).toEqual({
      runtime: ['./a', './b', './star', './d', './mixed', './side', './lazy', './worker.ts'],
      type: [],
    });
  });

  it('keeps type-only imports apart: import type, export type from, and all-type specifier lists', () => {
    const source = `
      import type { A } from './a';
      import type B from './b';
      import { type C, type D } from './cd';
      export type { E } from './e';
      import { f, type G } from './fg';
    `;
    expect(importSpecifiers(source)).toEqual({ runtime: ['./fg'], type: ['./a', './b', './cd', './e'] });
  });

  it('reads multi-line import clauses', () => {
    expect(importSpecifiers(`import {\n  a,\n  b,\n} from './multi';`).runtime).toEqual(['./multi']);
  });

  it('ignores an import written in a comment, and keeps one after a URL in a string', () => {
    const source = `
      // import nope from './line';
      /* import nope from './block'; */
      const url = 'https://example.com/a//b';
      import real from './real';
    `;
    expect(importSpecifiers(source).runtime).toEqual(['./real']);
  });

  it('does not take a word that merely starts with type for the type keyword', () => {
    expect(importSpecifiers(`import typeOf from './t';`).runtime).toEqual(['./t']);
  });
});

describe('blankComments', () => {
  it('keeps the length and the line breaks', () => {
    const text = 'a // c\nb /* x\ny */ c';
    const blank = blankComments(text);
    expect(blank).toHaveLength(text.length);
    expect(blank.split('\n')).toHaveLength(3);
    // Only the code survives: `a`, `b` and the final `c`; the comment letters c, x, y are blanked.
    expect(blank.replace(/\s/g, '')).toBe('abc');
  });

  it('leaves comment markers inside strings alone', () => {
    expect(blankComments(`const a = "// not a comment"; const b = '/* nor this */';`)).toContain('// not a comment');
  });
});

describe('resolveSpecifier', () => {
  const known = new Set(['src/a.ts', 'src/b.tsx', 'src/dir/index.ts', 'src/c.mts', 'src/util/d.ts']);

  it('resolves extensions, index files and a .js name written for a .ts source', () => {
    expect(resolveSpecifier('src/main.tsx', './a', known)).toBe('src/a.ts');
    expect(resolveSpecifier('src/main.tsx', './b', known)).toBe('src/b.tsx');
    expect(resolveSpecifier('src/main.tsx', './dir', known)).toBe('src/dir/index.ts');
    expect(resolveSpecifier('src/main.tsx', './a.js', known)).toBe('src/a.ts');
    expect(resolveSpecifier('src/util/x.ts', '../a.ts', known)).toBe('src/a.ts');
  });

  it('does not resolve a package, an unknown alias, or a missing file', () => {
    expect(resolveSpecifier('src/main.tsx', 'react', known)).toBeNull();
    expect(resolveSpecifier('src/main.tsx', '@scope/pkg', known)).toBeNull();
    expect(resolveSpecifier('src/main.tsx', '@/nope', known)).toBeNull();
    expect(resolveSpecifier('src/main.tsx', './nope', known)).toBeNull();
  });

  // PEWORK-325 (review of PEWORK-270): both forms are real runtime imports in this repository's build, and used to
  // leave their target looking like an orphan with no importers.
  it('resolves the "@/" alias (tsconfig and vite map it to src) and drops a ?worker / ?url / #hash suffix', () => {
    expect(resolveSpecifier('src/deep/x.ts', '@/a', known)).toBe('src/a.ts');
    expect(resolveSpecifier('src/deep/x.ts', '@/util/d.ts', known)).toBe('src/util/d.ts');
    expect(resolveSpecifier('src/deep/x.ts', '@/dir', known)).toBe('src/dir/index.ts');
    expect(resolveSpecifier('src/main.tsx', './a?worker', known)).toBe('src/a.ts');
    expect(resolveSpecifier('src/main.tsx', './a.ts?url#frag', known)).toBe('src/a.ts');
    expect(resolveSpecifier('src/main.tsx', '@/a?worker', known)).toBe('src/a.ts');
    expect(resolveSpecifier('src/main.tsx', 'react?raw', known)).toBeNull();
  });
});

describe('unreachableModules', () => {
  it('finds nothing when everything hangs off the entry', () => {
    expect(unreachable({ 'src/main.tsx': `import './a'`, 'src/a.ts': `import './b'`, 'src/b.ts': '' })).toEqual({});
  });

  it('flags an orphan', () => {
    expect(unreachable({ 'src/main.tsx': '', 'src/lonely.ts': '' })).toEqual({ 'src/lonely.ts': 'orphan' });
  });

  it('flags a module whose only importer is unreachable as a dead parent, down a whole chain', () => {
    const result = unreachable({
      'src/main.tsx': '',
      'src/top.ts': `import './mid'`,
      'src/mid.ts': `import './leaf'`,
      'src/leaf.ts': '',
    });
    expect(result).toEqual({ 'src/top.ts': 'orphan', 'src/mid.ts': 'deadParent', 'src/leaf.ts': 'deadParent' });
  });

  it('does not count a dead parent as an importer: the card’s clone-resample case', () => {
    const rows = unreachableModules(
      tree({ 'src/main.tsx': '', 'src/liquify.ts': `import './resample'`, 'src/resample.ts': '' }),
      'src/main.tsx'
    );
    expect(rows.find((r) => r.file === 'src/resample.ts')).toEqual({
      file: 'src/resample.ts',
      importers: ['src/liquify.ts'],
      kind: 'deadParent',
    });
  });

  it('treats a module imported by one live and one dead file as reachable', () => {
    expect(
      unreachable({
        'src/main.tsx': `import './live'`,
        'src/live.ts': `import './shared'`,
        'src/dead.ts': `import './shared'`,
        'src/shared.ts': '',
      })
    ).toEqual({ 'src/dead.ts': 'orphan' });
  });

  it('handles a cycle among unreachable modules, and one reachable from the entry', () => {
    expect(
      unreachable({
        'src/main.tsx': `import './x'`,
        'src/x.ts': `import './y'`,
        'src/y.ts': `import './x'`,
        'src/p.ts': `import './q'`,
        'src/q.ts': `import './p'`,
      })
    ).toEqual({ 'src/p.ts': 'deadParent', 'src/q.ts': 'deadParent' });
  });

  it('reaches through re-exports, dynamic imports, index files, .tsx and new URL', () => {
    expect(
      unreachable({
        'src/main.tsx': `export * from './barrel'; const l = () => import('./lazy'); new Worker(new URL('./w.ts', import.meta.url));`,
        'src/barrel/index.ts': `export { v } from './v'`,
        'src/barrel/v.ts': '',
        'src/lazy.tsx': '',
        'src/w.ts': '',
      })
    ).toEqual({});
  });

  it('classifies a module reached only by type imports as typeOnly, not dead', () => {
    expect(
      unreachable({
        'src/main.tsx': `import type { T } from './types'; import { x } from './impl'`,
        'src/types.ts': `export type T = number`,
        'src/impl.ts': `import type { U } from './more-types'`,
        'src/more-types.ts': '',
      })
    ).toEqual({ 'src/types.ts': 'typeOnly', 'src/more-types.ts': 'typeOnly' });
  });

  it('does not count a type-only import as an importer, so a type-only dead parent leaves its child unreachable', () => {
    expect(
      unreachable({
        'src/main.tsx': '',
        'src/dead.ts': `import type { T } from './child'`,
        'src/child.ts': '',
      })
    ).toEqual({ 'src/dead.ts': 'orphan', 'src/child.ts': 'orphan' });
  });

  it('ignores a package import, and an import in a comment', () => {
    expect(
      unreachable({ 'src/main.tsx': `import React from 'react'; // import './ghost'`, 'src/ghost.ts': '' })
    ).toEqual({ 'src/ghost.ts': 'orphan' });
  });

  it('does not take a package named like a local file for that file', () => {
    expect(
      unreachable({ 'src/main.tsx': `import React from 'react'`, 'src/react.ts': '', 'src/react/index.ts': '' })
    ).toEqual({ 'src/react.ts': 'orphan', 'src/react/index.ts': 'orphan' });
  });

  it('ignores a file importing itself', () => {
    expect(unreachable({ 'src/main.tsx': '', 'src/self.ts': `import './self'` })).toEqual({ 'src/self.ts': 'orphan' });
  });

  it('lists importers sorted, and throws when the entry is missing', () => {
    const rows = unreachableModules(
      tree({ 'src/main.tsx': '', 'src/b.ts': `import './t'`, 'src/a.ts': `import './t'`, 'src/t.ts': '' }),
      'src/main.tsx'
    );
    expect(rows.find((r) => r.file === 'src/t.ts').importers).toEqual(['src/a.ts', 'src/b.ts']);
    expect(() => unreachableModules(tree({ 'src/a.ts': '' }), 'src/main.tsx')).toThrow('not among the files');
  });
});

describe('unfollowedImports', () => {
  it('names a computed dynamic import and an import-equals, and nothing for the followed forms', () => {
    expect(unfollowedImports('const m = await import(`./live-${locale}`);')).toEqual([
      'import() with a computed specifier',
    ]);
    expect(unfollowedImports('const m = import(name);')).toEqual(['import() with a computed specifier']);
    expect(unfollowedImports("import Live = require('./live');")).toEqual(['import = require()']);
    expect(unfollowedImports("const m = import('./literal'); import a from './a'; // import(x)")).toEqual([]);
  });
});

describe('file filters', () => {
  it('tells tests, specs and declarations from production sources', () => {
    expect(isTestFile('src/a/__tests__/x.ts')).toBe(true);
    expect(isTestFile('src/a.test.tsx')).toBe(true);
    expect(isTestFile('src/a.spec.ts')).toBe(true);
    expect(isTestFile('src/a.ts')).toBe(false);
    expect(isSourceFile('src/a.ts')).toBe(true);
    expect(isSourceFile('src/a.d.ts')).toBe(false);
    expect(isSourceFile('src/a.css')).toBe(false);
  });
});
