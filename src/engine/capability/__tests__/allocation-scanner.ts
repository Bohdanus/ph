import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as ts from 'typescript';

import {
  enclosingSymbol,
  isCodecSpecifier,
  moduleSpecifierOf,
  packageOf,
  productionSourceFiles,
  visitSourceSyntax,
} from './decode-scanner.ts';

export type AllocationPrimitive =
  | 'canvas-constructor'
  | 'canvas-element'
  | 'dimension-write-candidate'
  | 'bitmap'
  | 'image-data'
  | 'image-readback'
  | 'native-decoder'
  | 'codec-import'
  | 'typed-storage'
  | 'gpu-storage-candidate'
  | 'worker'
  | 'allocation-alias';

export type AllocationSite = {
  file: string;
  symbol: string;
  primitive: AllocationPrimitive;
  line: number;
  column: number;
};

const GLOBALS = new Set(['globalThis', 'window', 'self']);
const DECODERS = new Set(['Image', 'ImageDecoder']);
const TYPED_STORAGE =
  /^(?:ArrayBuffer|SharedArrayBuffer|DataView|(?:Uint(?:8Clamped|8|16|32)|Int(?:8|16|32)|Float(?:16|32|64)|BigUint64|BigInt64)Array)$/;
const DIMENSIONS = new Set(['width', 'height']);
const GPU_STORAGE = new Set([
  'createTexture',
  'createBuffer',
  'createRenderbuffer',
  'bufferData',
  'texImage2D',
  'texImage3D',
  'texStorage2D',
  'texStorage3D',
  'renderbufferStorage',
  'renderbufferStorageMultisample',
]);

function memberName(expression: ts.Expression): string | undefined {
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isElementAccessExpression(expression) && ts.isStringLiteralLike(expression.argumentExpression)) {
    return expression.argumentExpression.text;
  }
  return undefined;
}

function globalName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (
    (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) &&
    ts.isIdentifier(expression.expression) &&
    GLOBALS.has(expression.expression.text)
  ) {
    return memberName(expression);
  }
  return undefined;
}

function constructorPrimitive(name: string | undefined): AllocationPrimitive | undefined {
  if (name === 'OffscreenCanvas') return 'canvas-constructor';
  if (name === 'ImageData') return 'image-data';
  if (name !== undefined && DECODERS.has(name)) return 'native-decoder';
  if (name !== undefined && TYPED_STORAGE.test(name)) return 'typed-storage';
  if (name === 'Worker' || name === 'SharedWorker') return 'worker';
  return undefined;
}

function callPrimitive(call: ts.CallExpression): AllocationPrimitive | undefined {
  const name = memberName(call.expression);
  const arg = call.arguments[0];
  if (name === 'createElement' && arg && ts.isStringLiteralLike(arg)) {
    if (arg.text.toLowerCase() === 'canvas') return 'canvas-element';
    if (arg.text.toLowerCase() === 'img') return 'native-decoder';
  }
  if (globalName(call.expression) === 'createImageBitmap' || name === 'transferToImageBitmap') return 'bitmap';
  if (name === 'createImageData') return 'image-data';
  if (name === 'getImageData') return 'image-readback';
  if (name !== undefined && GPU_STORAGE.has(name)) return 'gpu-storage-candidate';
  return undefined;
}

function allocationPrimitive(node: ts.Node): AllocationPrimitive | undefined {
  const specifier = moduleSpecifierOf(node);
  if (
    (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly) ||
    (ts.isExportDeclaration(node) && node.isTypeOnly)
  ) {
    return undefined;
  }
  if (specifier !== null && packageOf(specifier) !== null && isCodecSpecifier(specifier)) return 'codec-import';
  if (ts.isNewExpression(node)) return constructorPrimitive(globalName(node.expression));
  if (ts.isCallExpression(node)) return callPrimitive(node);
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
    DIMENSIONS.has(memberName(node.left) ?? '')
  ) {
    return 'dimension-write-candidate';
  }
  if (
    (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
    (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
    DIMENSIONS.has(memberName(node.operand) ?? '')
  ) {
    return 'dimension-write-candidate';
  }
  if (ts.isVariableDeclaration(node) && node.initializer) {
    const initializer = node.initializer;
    if (
      globalName(initializer) === 'createImageBitmap' ||
      constructorPrimitive(globalName(initializer)) !== undefined ||
      ['createImageData', 'getImageData', 'transferToImageBitmap'].includes(memberName(initializer) ?? '')
    ) {
      return 'allocation-alias';
    }
  }
  return undefined;
}

/** Syntax candidates only. Receiver types, dynamic keys and alias calls require separate review. */
export function scanAllocationSource(file: string, text: string): AllocationSite[] {
  const sites: AllocationSite[] = [];
  visitSourceSyntax(file, text, (node) => {
    const primitive = allocationPrimitive(node);
    if (!primitive) return;
    const source = node.getSourceFile();
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    sites.push({
      file: file.replaceAll('\\', '/'),
      symbol: enclosingSymbol(node),
      primitive,
      line: line + 1,
      column: character + 1,
    });
  });
  return sites;
}

export function scanAllocationTree(root: string): AllocationSite[] {
  return productionSourceFiles(root).flatMap((file) =>
    scanAllocationSource(file, readFileSync(join(root, file), 'utf8'))
  );
}
