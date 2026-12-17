import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const DIRECTORY = join(import.meta.dirname, '..');
const SELF = basename(import.meta.filename);

function walk(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return walk(path);
    return /\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) ? [path] : [];
  });
}

const sources = walk(DIRECTORY)
  .filter((path) => basename(path) !== SELF)
  .map((path) => ({ name: relative(DIRECTORY, path), text: readFileSync(path, 'utf8') }));

/** Network, worker, code-loading and string-built global access: none of it belongs in this slice. */
const FORBIDDEN: readonly RegExp[] = [
  /\bfetch\s*\(/,
  /\bXMLHttpRequest\b/,
  /\bWebSocket\b/,
  /\bEventSource\b/,
  /\bsendBeacon\b/,
  /\bnew\s+(Shared)?Worker\s*\(/,
  /\bSharedWorker\b/,
  /\bimportScripts\b/,
  /\bimport\s*\(/,
  /\brequire\s*\(/,
  /\beval\s*\(/,
  /\bFunction\s*\(/,
  /\b(globalThis|self|window|navigator)\s*\[/,
  /\bReflect\.get\s*\(\s*(globalThis|self|window)/,
];

describe('face selection source boundaries', () => {
  it('scans every source file under the directory, tests and fixtures included', () => {
    const names = sources.map((s) => s.name);
    expect(names).toContain('session.ts');
    expect(names).toContain(join('__tests__', 'face-fixtures.ts'));
  });

  it('never fetches, opens a socket, spawns a worker, loads code or reaches a global by a built name', () => {
    for (const { name, text } of sources) {
      for (const pattern of FORBIDDEN) expect(pattern.test(text), `${name}: ${pattern}`).toBe(false);
    }
  });

  it('imports only files inside the face folder or on the allow-list, side-effect imports included', () => {
    for (const { name, text } of sources) {
      expect(importProblems(name, text), name).toEqual([]);
    }
  });

  it('resolves import targets, so a path that leaves the folder and comes back elsewhere is refused', () => {
    expect(importProblems('session.ts', "import { a } from './types.ts';")).toEqual([]);
    expect(importProblems('session.ts', "import { a } from './../../..';")).toEqual(['./../../..']);
    expect(importProblems('session.ts', "import { a } from '../../../ai-models/consent.ts';")).toEqual([
      '../../../ai-models/consent.ts',
    ]);
    expect(importProblems('session.ts', "import { a } from 'onnxruntime-web';")).toEqual(['onnxruntime-web']);
    expect(importProblems('session.ts', "import 'some-polyfill';\nexport {};")).toEqual(['some-polyfill']);
    expect(importProblems('session.ts', "  import './side-effect.ts';")).toEqual([]);
    expect(importProblems('session.ts', "export * from '../../../../util/model-vault.ts';")).toEqual([
      '../../../../util/model-vault.ts',
    ]);
    expect(importProblems('session.ts', "import { x } from 'vitest';")).toEqual(['vitest']); // tests only
    expect(importProblems(join('__tests__', 'a.test.ts'), "import { x } from 'vitest';")).toEqual([]);
    expect(importProblems(join('__tests__', 'a.test.ts'), "import { x } from '../session.ts';")).toEqual([]);
    expect(importProblems(join('__tests__', 'a.test.ts'), "import { x } from '../../face-other/x.ts';")).toEqual([
      '../../face-other/x.ts',
    ]);
  });
});

/** Files outside the face folder that any file here may import. */
const ALLOWED_FILES = new Set(
  ['contexts/general-types.ts', 'util/selection-mask.ts'].map((path) => join(DIRECTORY, '../../../..', path))
);
/** Packages only tests may import. */
const TEST_PACKAGES = new Set(['vitest', 'node:fs', 'node:path']);

/** Every import/export target of `text` (a file at `name`, relative to the face folder) that is not allowed. */
function importProblems(name: string, text: string): string[] {
  const targets = [
    ...[...text.matchAll(/\bfrom\s+'([^']+)'/g)].map((m) => m[1]!),
    ...[...text.matchAll(/^\s*import\s+'([^']+)'/gm)].map((m) => m[1]!),
  ];
  const isTest = name.startsWith('__tests__');
  return targets.filter((target) => {
    if (!target.startsWith('.')) return !(isTest && TEST_PACKAGES.has(target));
    const resolved = resolve(DIRECTORY, dirname(name), target);
    const inside = resolved.startsWith(DIRECTORY + sep) && resolved !== DIRECTORY;
    return !(inside || ALLOWED_FILES.has(resolved));
  });
}
