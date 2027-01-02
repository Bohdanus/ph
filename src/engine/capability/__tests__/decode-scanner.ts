/**
 * Finds the places in application source where an image becomes 8-bit pixels (PEWORK-211, the
 * decode-entrypoint audit). A test helper: it reads the file system and the TypeScript compiler, so
 * nothing in the application imports it.
 *
 * It parses each file with the TypeScript compiler instead of matching text, so a primitive named in
 * a comment, a string or an error message is never a site, and the enclosing function comes from the
 * syntax tree instead of from indentation. What counts as a site:
 *
 *  - `new Image(...)`: an HTMLImageElement decode;
 *  - `new ImageDecoder(...)`: WebCodecs decode;
 *  - `createImageBitmap`, called or merely referenced (`const create = globalThis.createImageBitmap`);
 *  - `getImageData`: an 8-bit readback of a canvas;
 *  - the type name `HTMLImageElement`: a value that has already been through a browser decode;
 *  - `document.createElement('img')`;
 *  - an import (static, dynamic or re-export) of an image decoder or codec package.
 *
 * What it cannot see, and the audit document says so: a decoder written by hand in this repository
 * (tiff-utils.ts, bmp-utils.ts and ico-utils.ts each quantise samples to 8 bits themselves, with
 * arithmetic the scanner does not model), `<img>` in JSX (display, not pixels), and an image decoded
 * by a package that is not in the reviewed package list (which the import census catches instead).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import * as ts from 'typescript';

export type Primitive =
  | 'new-Image'
  | 'new-ImageDecoder'
  | 'createImageBitmap'
  | 'getImageData'
  | 'HTMLImageElement'
  | 'img-element'
  | 'decoder-import';

export type Site = {
  file: string;
  /** The nearest enclosing named function or method, or `<module>` at top level. */
  symbol: string;
  primitive: Primitive;
  /** For `decoder-import`: the module specifier. */
  specifier?: string;
};

export type ScanResult = {
  sites: Site[];
  /** Bare package names imported (static, dynamic, re-export), without a subpath. Relative and alias imports excluded. */
  packages: string[];
};

/** Packages that decode or encode image files. An import of one is a `decoder-import` site. */
const CODEC_PACKAGE =
  /^(?:@jsquash\/|ag-psd$|utif$|upng|pngjs|jpeg-js|jpeg-decode|omggif|gifuct|libheif|heic|pdfjs|tiff)/;

function scriptKindFor(file: string): ts.ScriptKind {
  return file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

/** The package a bare specifier belongs to, or null for a relative, alias or protocol import. */
export function packageOf(specifier: string): string | null {
  if (specifier.startsWith('.') || specifier.startsWith('@/') || specifier.startsWith('/') || specifier.includes(':')) {
    return null;
  }
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

export function enclosingSymbol(node: ts.Node): string {
  for (let current: ts.Node | undefined = node.parent; current; current = current.parent) {
    if (ts.isFunctionDeclaration(current) && current.name) return current.name.text;
    if ((ts.isMethodDeclaration(current) || ts.isGetAccessor(current) || ts.isSetAccessor(current)) && current.name) {
      return current.name.getText();
    }
    if (
      ts.isVariableDeclaration(current) &&
      ts.isIdentifier(current.name) &&
      current.initializer &&
      (ts.isArrowFunction(current.initializer) || ts.isFunctionExpression(current.initializer))
    ) {
      return current.name.text;
    }
  }
  return '<module>';
}

export function moduleSpecifierOf(node: ts.Node): string | null {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    const specifier = node.moduleSpecifier;
    return specifier && ts.isStringLiteralLike(specifier) ? specifier.text : null;
  }
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
    const first = node.arguments[0];
    return first && ts.isStringLiteralLike(first) ? first.text : null;
  }
  return null;
}

export function isCodecSpecifier(specifier: string): boolean {
  return CODEC_PACKAGE.test(specifier);
}

export function visitSourceSyntax(file: string, text: string, visitNode: (node: ts.Node) => void): void {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindFor(file));
  const visit = (node: ts.Node): void => {
    visitNode(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
}

/** Scans one file's text. `file` is only a label carried on the sites, and decides TS or TSX. */
export function scanSource(file: string, text: string): ScanResult {
  const sites: Site[] = [];
  const packages = new Set<string>();
  const add = (node: ts.Node, primitive: Primitive, specifier?: string) => {
    sites.push({ file, symbol: enclosingSymbol(node), primitive, ...(specifier ? { specifier } : {}) });
  };

  visitSourceSyntax(file, text, (node) => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
      if (node.expression.text === 'Image') add(node, 'new-Image');
      if (node.expression.text === 'ImageDecoder') add(node, 'new-ImageDecoder');
    } else if (ts.isIdentifier(node)) {
      if (node.text === 'createImageBitmap') add(node, 'createImageBitmap');
      else if (node.text === 'getImageData') add(node, 'getImageData');
      else if (node.text === 'HTMLImageElement') add(node, 'HTMLImageElement');
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'createElement' &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      node.arguments[0].text.toLowerCase() === 'img'
    ) {
      add(node, 'img-element');
    }

    const specifier = moduleSpecifierOf(node);
    if (specifier !== null) {
      const pkg = packageOf(specifier);
      if (pkg !== null) {
        packages.add(pkg);
        if (isCodecSpecifier(specifier)) add(node, 'decoder-import', specifier);
      }
    }
  });
  return { sites, packages: [...packages].sort() };
}

/** True for application source: not a test, a fixture, a test setup file or a declaration file. */
export function isProductionSourcePath(path: string): boolean {
  const normalised = path.replaceAll('\\', '/');
  if (!/\.tsx?$/.test(normalised) || normalised.endsWith('.d.ts')) return false;
  if (/(^|\/)__tests__\//.test(normalised) || /(^|\/)test\//.test(normalised)) return false;
  if (/\.(?:test|spec)\.tsx?$/.test(normalised)) return false;
  return true;
}

function walk(directory: string, found: string[]): void {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) walk(absolute, found);
    else if (entry.isFile()) found.push(absolute);
  }
}

/** Every production source file under `<root>/src`, as repository-relative paths, sorted. */
export function productionSourceFiles(root: string): string[] {
  const all: string[] = [];
  walk(join(root, 'src'), all);
  return all
    .map((absolute) => relative(root, absolute).replaceAll('\\', '/'))
    .filter(isProductionSourcePath)
    .sort();
}

export function scanTree(root: string): ScanResult {
  const sites: Site[] = [];
  const packages = new Set<string>();
  for (const file of productionSourceFiles(root)) {
    const text = readFileSync(join(root, file), 'utf8');
    const result = scanSource(file, text);
    sites.push(...result.sites);
    for (const pkg of result.packages) packages.add(pkg);
  }
  return { sites, packages: [...packages].sort() };
}
