import path from 'node:path';

/**
 * Which production modules does nothing reach from the app's entry point? (PEWORK-270)
 *
 * "Has an importer" is not "wired": a module whose only importer is itself unreachable is as dead
 * as one with no importer (PEWORK-174 found clone-resample and lens-geometry that way). This walks
 * the import graph from the entry instead of counting direct importers.
 *
 * An edge is a runtime import: `import x from`, `import {a} from`, `import 'x'`, `export ... from`,
 * `import('x')` and `new URL('x', import.meta.url)` (how a Worker or an asset is started). A type-only import (`import type`, `export type ... from`, or a specifier list
 * made only of `type` specifiers) is erased by the build and is not an edge. Only relative
 * specifiers resolve; packages and aliases are outside the graph. Comments are blanked before
 * scanning, so a specifier quoted in a comment is not an edge. `import.meta.glob` is not followed
 * (the repository uses it only for SVG icons).
 *
 * Limits, all in the direction of reporting a live module as unreachable, so read a row before
 * acting on it: this is a text scanner, not a parser. It does not see `import x = require('y')`, an
 * `import()` whose specifier is not a plain string literal, or a specifier built at run time (see
 * `unfollowedImports`, which the command prints as warnings), and a regular-expression literal that
 * contains `/*` would blank the rest of its file as a comment.
 */

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs'];

/** `text` with comments replaced by spaces (same length), string and template contents kept. */
export function blankComments(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (c === '/' && n === '/') {
      while (i < text.length && text[i] !== '\n') {
        out += ' ';
        i += 1;
      }
    } else if (c === '/' && n === '*') {
      out += '  ';
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        out += text[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < text.length) {
        out += '  ';
        i += 2;
      }
    } else if (c === '"' || c === "'" || c === '`') {
      out += c;
      i += 1;
      while (i < text.length && text[i] !== c) {
        if (text[i] === '\\' && i + 1 < text.length) {
          out += text[i] + text[i + 1];
          i += 2;
        } else {
          out += text[i];
          i += 1;
        }
      }
      if (i < text.length) {
        out += c;
        i += 1;
      }
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

const FROM_RE = /\b(import|export)\s+(type\s+)?([^;'"`]*?)\bfrom\s*(['"])([^'"\n]+)\4/g;
const SIDE_EFFECT_RE = /\bimport\s*(['"])([^'"\n]+)\1/g;
const DYNAMIC_RE = /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*[,)]/g;
const URL_RE = /\bnew\s+URL\s*\(\s*(['"])([^'"\n]+)\1\s*,\s*import\.meta\.url\s*\)/g;

/** Whether a braced specifier list names only `type` specifiers (`{ type A, type B }`). */
function onlyTypeSpecifiers(clause) {
  const brace = clause.match(/^\s*\{([\s\S]*)\}\s*$/);
  if (!brace) return false;
  const items = brace[1]
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return items.length > 0 && items.every((item) => /^type\s+/.test(item));
}

/**
 * The import specifiers of one file's source text: `runtime` ones the build keeps, and `type` ones
 * it erases (`import type`, `export type ... from`, all-`type` specifier lists).
 */
export function importSpecifiers(source) {
  const text = blankComments(source);
  const runtime = [];
  const type = [];
  for (const match of text.matchAll(FROM_RE)) {
    const [, , typeKeyword, clause, , specifier] = match;
    (typeKeyword || onlyTypeSpecifiers(clause) ? type : runtime).push(specifier);
  }
  for (const match of text.matchAll(SIDE_EFFECT_RE)) runtime.push(match[2]);
  for (const match of text.matchAll(DYNAMIC_RE)) runtime.push(match[2]);
  for (const match of text.matchAll(URL_RE)) runtime.push(match[2]);
  return { runtime, type };
}

/** The runtime import specifiers of one file's source text. */
export const runtimeSpecifiers = (source) => importSpecifiers(source).runtime;

/** The file `specifier` names from `importer`, or null (a package, or a file not in `known`). */
export function resolveSpecifier(importer, rawSpecifier, known) {
  // A bundler suffix (`./w.ts?worker`, `./a.svg?url`, `#frag`) names the same file.
  const specifier = rawSpecifier.replace(/[?#].*$/, '');
  // `@/x` is `src/x`: tsconfig.app.json paths and the vite `@` alias say so.
  const aliased = specifier.startsWith('@/');
  if (!aliased && !specifier.startsWith('.')) return null;
  const base = aliased
    ? path.posix.normalize(`src/${specifier.slice(2)}`)
    : path.posix.normalize(path.posix.join(path.posix.dirname(importer), specifier));
  const candidates = [base];
  // `./a.js` written for a `./a.ts` source, as ESM TypeScript does.
  const jsLike = base.match(/^(.*)\.(m?js|jsx)$/);
  if (jsLike) candidates.push(`${jsLike[1]}.ts`, `${jsLike[1]}.tsx`, `${jsLike[1]}.mts`);
  for (const ext of SOURCE_EXTENSIONS) candidates.push(base + ext);
  for (const ext of SOURCE_EXTENSIONS) candidates.push(`${base}/index${ext}`);
  return candidates.find((candidate) => known.has(candidate)) ?? null;
}

/**
 * `files` maps a repository path to its source text. Returns the files reachable from `entry` by
 * runtime imports, the larger set reachable when type imports count too (a module in the second set
 * but not the first only supplies types), and every file's runtime importers.
 */
export function analyzeReachability(files, entry) {
  const known = new Set(files.keys());
  if (!known.has(entry)) throw new Error(`The entry ${entry} is not among the files.`);
  const runtimeEdges = new Map();
  const typeEdges = new Map();
  const importers = new Map([...known].map((file) => [file, new Set()]));
  for (const [file, source] of files) {
    const { runtime, type } = importSpecifiers(source);
    const resolve = (specifiers) =>
      new Set(specifiers.map((specifier) => resolveSpecifier(file, specifier, known)).filter((t) => t && t !== file));
    runtimeEdges.set(file, resolve(runtime));
    typeEdges.set(file, resolve(type));
    for (const target of runtimeEdges.get(file)) importers.get(target).add(file);
  }
  const walk = (edgeMaps) => {
    const seen = new Set([entry]);
    const stack = [entry];
    while (stack.length > 0) {
      const file = stack.pop();
      for (const edges of edgeMaps) {
        for (const target of edges.get(file)) {
          if (!seen.has(target)) {
            seen.add(target);
            stack.push(target);
          }
        }
      }
    }
    return seen;
  };
  return { reachable: walk([runtimeEdges]), typeReachable: walk([runtimeEdges, typeEdges]), importers };
}

/**
 * The files the runtime graph does not reach, each with its direct runtime importers and a kind:
 * `orphan` (no importer), `deadParent` (every importer is unreachable too), or `typeOnly` (reached
 * only through erased type imports, so it supplies types and is not dead code).
 */
export function unreachableModules(files, entry) {
  const { reachable, typeReachable, importers } = analyzeReachability(files, entry);
  return [...files.keys()]
    .filter((file) => !reachable.has(file))
    .sort()
    .map((file) => {
      const direct = [...importers.get(file)].sort();
      const kind = typeReachable.has(file) ? 'typeOnly' : direct.length === 0 ? 'orphan' : 'deadParent';
      return { file, importers: direct, kind };
    });
}

/** Whether `file` is a test, spec or fixture and so not a production module. */
export const isTestFile = (file) =>
  /(^|\/)__tests__\//.test(file) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(file) || /(^|\/)__fixtures__\//.test(file);

export const isSourceFile = (file) => SOURCE_EXTENSIONS.some((ext) => file.endsWith(ext)) && !file.endsWith('.d.ts');

/**
 * The syntax in `source` that makes a module's edges invisible to this scanner: a dynamic `import()`
 * whose specifier is not a plain string literal, and `import x = require(...)`.
 */
export function unfollowedImports(source) {
  const text = blankComments(source);
  const found = [];
  if (/\bimport\s*\(\s*[^'"\s)]/.test(text)) found.push('import() with a computed specifier');
  if (/\bimport\s+\w+\s*=\s*require\s*\(/.test(text)) found.push('import = require()');
  return found;
}
