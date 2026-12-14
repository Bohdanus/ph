import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as ts from 'typescript';

/**
 * Spec-level headed-override tripwire (PEWORK-345, CI-SPEC-HEADLESS1).
 *
 * WHY THIS EXISTS
 *   `e2e/global-setup.ts` refuses a headed run by reading the Playwright CLI and each project's
 *   resolved `use`. A spec file can still say `test.use({ headless: false })`; Playwright merges
 *   that per file, after global setup has looked, so the guard cannot see it. No spec does that
 *   today (PEWORK-343), so this is preventive: a parser-based check that fails the day one does.
 *
 * WHAT IT RECOGNISES (AST, never text)
 *   A Playwright test binding is a local name bound to the `test` export of `@playwright/test` or
 *   of the repo's `fixtures/extended-test` re-export, however it is spelled: a named import, an
 *   alias (`test as t`), the default import, a namespace import (`pw.test`), `import x = require`,
 *   `require()` / `await import()` results, a same-file `const` alias or destructuring of any of
 *   those, and the result of `.extend(...)` on one. Wherever such a binding's `use` is CALLED, in
 *   any block of the file and through any of `test.use(...)`, `test['use'](...)`,
 *   `const { use } = test`, `const u = test.use` or `.call(...)`, the options argument is read:
 *     - `headless: false` (also `!1`, a same-file `const` that is false, `as const`, parentheses,
 *       a conditional with a false branch) is a VIOLATION;
 *     - the same under `launchOptions`, and a `headless` option fixture in `test.extend({...})`,
 *       are violations too;
 *     - `headless: true` and options that never mention it are accepted.
 *   Comments, strings, templates and regular expressions are not code to a parser, so text that
 *   merely spells the override is ignored, as are `use` functions that are not a test binding's
 *   (`app.use`, a fixture callback's `use`, a binding imported from another module, a local
 *   object named `test`).
 *
 * WHAT IT REFUSES TO CALL CLEAN
 *   An override it cannot decide is an UNRESOLVED diagnostic, not a pass: `headless: someVariable`,
 *   a `let`, a call result, a spread of something it cannot see, a computed key, a getter or
 *   method, a non-literal options argument, `test[name](...)`, `use.apply`, a `use` reference that
 *   escapes into other code, a same-name `const` declared twice, and a file that does not parse.
 *   `clean` is true only with no violation and no unresolved diagnostic.
 *
 * LIMITS (stated so nobody reads "clean" as more than it is)
 *   - One file at a time. A helper module that a spec passes `test` to, or a `test` re-exported
 *     from a module other than the two above, is not followed; extend `testModules` to add one.
 *   - Scope is by name across the whole file, not by lexical scope: a parameter or inner variable
 *     that shadows a binding is treated as the binding (a false positive, never a false negative),
 *     and a same-name `const` declared twice is reported unresolved instead of guessed.
 *   - It checks the source, not the run: a headed run requested through the CLI or the project
 *     config is `global-setup.ts`'s job.
 *
 * Nothing here writes a file, spawns a process or starts a browser.
 */

/** Module specifiers whose `test` export is the Playwright test object. */
export const DEFAULT_TEST_MODULES = [
  (specifier) => specifier === '@playwright/test',
  (specifier) => /(?:^|\/)fixtures\/extended-test(?:\.[cm]?[jt]s)?$/.test(specifier),
];

const SPEC_FILE = /\.spec\.[cm]?[jt]sx?$/;

function scriptKindFor(fileName) {
  if (fileName.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (/\.[cm]?ts$/.test(fileName)) return ts.ScriptKind.TS;
  if (fileName.endsWith('.jsx')) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

/** The expression with parentheses, type assertions, `as`, `satisfies` and `!` peeled off. */
function unwrap(node) {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isAwaitExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/** A string for a literal-ish property name or member name, else null (a computed, dynamic one). */
function literalName(nameNode) {
  if (ts.isIdentifier(nameNode) || ts.isPrivateIdentifier(nameNode)) return nameNode.text;
  if (ts.isStringLiteral(nameNode) || ts.isNoSubstitutionTemplateLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  if (ts.isComputedPropertyName(nameNode)) {
    const inner = unwrap(nameNode.expression);
    if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) return inner.text;
    return null;
  }
  return null;
}

/** `{ name, dynamic }` for the member a property or element access reads. */
function memberOf(node) {
  if (ts.isPropertyAccessExpression(node)) return { name: node.name.text, dynamic: false };
  const argument = unwrap(node.argumentExpression);
  if (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) {
    return { name: argument.text, dynamic: false };
  }
  return { name: null, dynamic: true };
}

const isMemberAccess = (node) => ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node);

export function analyzeSpecSource(source, fileName = 'spec.ts', options = {}) {
  const testModules = options.testModules ?? DEFAULT_TEST_MODULES;
  const isTestModule = (specifier) => testModules.some((matches) => matches(specifier));

  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKindFor(fileName));
  const violations = [];
  const unresolved = [];
  const where = (node) => {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    return { line: line + 1, column: character + 1 };
  };
  const addViolation = (node, via) => violations.push({ kind: 'headless-false', via, ...where(node) });
  const addUnresolved = (node, reason) => unresolved.push({ reason, ...where(node) });
  const finish = (testBindingCount) => ({
    fileName,
    testBindingCount,
    violations,
    unresolved,
    clean: violations.length === 0 && unresolved.length === 0,
  });

  if (sourceFile.parseDiagnostics.length > 0) {
    const first = sourceFile.parseDiagnostics[0];
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(first.start ?? 0);
    unresolved.push({
      reason: `syntax error, file not analysed: ${ts.flattenDiagnosticMessageText(first.messageText, ' ')}`,
      line: line + 1,
      column: character + 1,
    });
    return finish(0);
  }

  // ---- declarations: every name the file binds that could lead to a Playwright test object ----
  // Each record: { local, from: 'import-test' | 'import-namespace' | 'expression' | 'destructure', ... }
  /** @type {Map<string, Array<object>>} */
  const declarations = new Map();
  const declare = (record) => {
    const list = declarations.get(record.local) ?? [];
    list.push(record);
    declarations.set(record.local, list);
  };

  const moduleSpecifierOfCall = (expression) => {
    const call = unwrap(expression);
    if (!ts.isCallExpression(call) || call.arguments.length < 1) return null;
    const argument = unwrap(call.arguments[0]);
    if (!ts.isStringLiteral(argument) && !ts.isNoSubstitutionTemplateLiteral(argument)) return null;
    const callee = call.expression;
    const isRequire = ts.isIdentifier(callee) && callee.text === 'require';
    const isDynamicImport = callee.kind === ts.SyntaxKind.ImportKeyword;
    return isRequire || isDynamicImport ? argument.text : null;
  };

  const collectDeclarations = (node) => {
    if (ts.isImportDeclaration(node) && node.importClause && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      if (!clause.isTypeOnly && isTestModule(node.moduleSpecifier.text)) {
        if (clause.name) declare({ local: clause.name.text, from: 'import-test', node: clause.name });
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) {
          declare({ local: bindings.name.text, from: 'import-namespace', node: bindings.name });
        } else if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            if (element.isTypeOnly) continue;
            const imported = (element.propertyName ?? element.name).text;
            if (imported === 'test' || imported === 'default') {
              declare({ local: element.name.text, from: 'import-test', node: element.name });
            }
          }
        }
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression) &&
      isTestModule(node.moduleReference.expression.text)
    ) {
      declare({ local: node.name.text, from: 'import-namespace', node: node.name });
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      const isConst = (ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) !== 0;
      if (ts.isIdentifier(node.name)) {
        declare({ local: node.name.text, from: 'expression', expression: node.initializer, isConst, node });
      } else if (ts.isObjectBindingPattern(node.name)) {
        for (const element of node.name.elements) {
          if (element.dotDotDotToken || !ts.isIdentifier(element.name)) continue;
          const key = element.propertyName ? literalName(element.propertyName) : element.name.text;
          if (key === null) continue;
          declare({
            local: element.name.text,
            from: 'destructure',
            expression: node.initializer,
            key,
            isConst,
            node: element,
          });
        }
      }
    }
    ts.forEachChild(node, collectDeclarations);
  };
  collectDeclarations(sourceFile);

  // ---- classification: is this expression a test object, a namespace of one, or its `use`? ----
  const classifyCache = new Map();
  const classifyName = (name, visiting) => {
    if (visiting.has(name)) return null;
    if (classifyCache.has(name)) return classifyCache.get(name);
    const found = new Set();
    visiting.add(name);
    for (const record of declarations.get(name) ?? []) {
      if (record.from === 'import-test') found.add('test');
      else if (record.from === 'import-namespace') found.add('namespace');
      else if (record.from === 'expression') {
        const kind = classify(record.expression, visiting);
        if (kind) found.add(kind);
      } else {
        const source = classify(record.expression, visiting);
        if (source === 'namespace' && (record.key === 'test' || record.key === 'default')) found.add('test');
        else if (source === 'test' && record.key === 'use') found.add('use');
      }
    }
    visiting.delete(name);
    // `test` wins a tie: the conservative reading is that the name may be the test object.
    const result = found.has('test') ? 'test' : found.has('use') ? 'use' : found.has('namespace') ? 'namespace' : null;
    if (visiting.size === 0) classifyCache.set(name, result);
    return result;
  };

  function classify(expression, visiting = new Set()) {
    const node = unwrap(expression);
    if (ts.isIdentifier(node)) return classifyName(node.text, visiting);
    if (isMemberAccess(node)) {
      const receiver = classify(node.expression, visiting);
      const { name } = memberOf(node);
      if (receiver === 'namespace' && (name === 'test' || name === 'default')) return 'test';
      if (receiver === 'test' && name === 'use') return 'use';
      return null;
    }
    if (ts.isCallExpression(node)) {
      const specifier = moduleSpecifierOfCall(node);
      if (specifier !== null) return isTestModule(specifier) ? 'namespace' : null;
      const callee = unwrap(node.expression);
      if (
        isMemberAccess(callee) &&
        classify(callee.expression, visiting) === 'test' &&
        memberOf(callee).name === 'extend'
      ) {
        return 'test';
      }
      return null;
    }
    if (ts.isConditionalExpression(node)) {
      const whenTrue = classify(node.whenTrue, visiting);
      const whenFalse = classify(node.whenFalse, visiting);
      return whenTrue === 'test' || whenFalse === 'test' ? 'test' : (whenTrue ?? whenFalse);
    }
    return null;
  }

  let testBindingCount = 0;
  for (const name of declarations.keys()) {
    for (const record of declarations.get(name)) {
      if (record.from === 'import-test') testBindingCount += 1;
      else if (record.from === 'expression' && classify(record.expression) === 'test') testBindingCount += 1;
      else if (record.from === 'destructure') {
        const source = classify(record.expression);
        if (source === 'namespace' && (record.key === 'test' || record.key === 'default')) testBindingCount += 1;
      }
    }
  }

  // ---- evaluating a `headless` value ----
  // An outcome list: 'true', 'false', or { unknown: reason }. A conditional contributes both arms.
  const constDeclarationOf = (name) => {
    const records = (declarations.get(name) ?? []).filter((record) => record.from === 'expression');
    const all = declarations.get(name) ?? [];
    if (all.length !== 1 || records.length !== 1) {
      return {
        reason:
          all.length > 1
            ? `\`${name}\` is declared more than once, so which one applies is ambiguous`
            : `\`${name}\` is not a same-file const initialised in place`,
      };
    }
    if (!records[0].isConst) return { reason: `\`${name}\` is not a const, so its value at the call is not known` };
    return { expression: records[0].expression };
  };

  const evalBoolean = (expression, visiting = new Set()) => {
    const node = unwrap(expression);
    if (node.kind === ts.SyntaxKind.TrueKeyword) return ['true'];
    if (node.kind === ts.SyntaxKind.FalseKeyword) return ['false'];
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
      const operand = unwrap(node.operand);
      if (ts.isNumericLiteral(operand)) return [Number(operand.text) === 0 ? 'true' : 'false'];
      return evalBoolean(operand, visiting).map((outcome) =>
        outcome === 'true' ? 'false' : outcome === 'false' ? 'true' : outcome
      );
    }
    if (ts.isConditionalExpression(node)) {
      return [...evalBoolean(node.whenTrue, visiting), ...evalBoolean(node.whenFalse, visiting)];
    }
    if (ts.isIdentifier(node)) {
      if (visiting.has(node.text)) return [{ unknown: `\`${node.text}\` refers to itself` }];
      const resolved = constDeclarationOf(node.text);
      if (resolved.reason) return [{ unknown: resolved.reason }];
      visiting.add(node.text);
      const outcomes = evalBoolean(resolved.expression, visiting);
      visiting.delete(node.text);
      return outcomes;
    }
    return [{ unknown: `\`headless\` is ${describeKind(node)}, not a boolean literal` }];
  };

  const describeKind = (node) => {
    if (ts.isCallExpression(node)) return 'a call result';
    if (ts.isIdentifier(node)) return `the name \`${node.text}\``;
    if (isMemberAccess(node)) return 'a member read';
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return 'a string';
    if (ts.isNumericLiteral(node)) return 'a number';
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return 'a function';
    return `a ${ts.SyntaxKind[node.kind]}`;
  };

  const judgeHeadless = (valueNode, reportNode, via, expressionToEvaluate = valueNode) => {
    const outcomes = evalBoolean(expressionToEvaluate);
    if (outcomes.includes('false')) addViolation(reportNode, via);
    for (const outcome of outcomes) {
      if (typeof outcome === 'object') addUnresolved(reportNode, outcome.unknown);
    }
  };

  // ---- reading the options argument of test.use(...) ----
  const readOptions = (expression, via, visiting = new Set()) => {
    const node = unwrap(expression);
    if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) readProperty(property, via, visiting);
      return;
    }
    if (ts.isIdentifier(node)) {
      if (node.text === 'undefined') return;
      if (visiting.has(node.text)) return addUnresolved(node, `\`${node.text}\` refers to itself`);
      const resolved = constDeclarationOf(node.text);
      if (resolved.reason) return addUnresolved(node, `options argument: ${resolved.reason}`);
      visiting.add(node.text);
      readOptions(resolved.expression, via, visiting);
      visiting.delete(node.text);
      return;
    }
    if (ts.isConditionalExpression(node)) {
      readOptions(node.whenTrue, via, visiting);
      readOptions(node.whenFalse, via, visiting);
      return;
    }
    if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.kind;
      if (operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.QuestionQuestionToken) {
        readOptions(node.left, via, visiting);
        readOptions(node.right, via, visiting);
        return;
      }
      if (operator === ts.SyntaxKind.AmpersandAmpersandToken) return readOptions(node.right, via, visiting);
    }
    addUnresolved(node, `options argument is ${describeKind(node)}, so \`headless\` cannot be read`);
  };

  const readProperty = (property, via, visiting) => {
    if (ts.isSpreadAssignment(property)) {
      const target = unwrap(property.expression);
      if (ts.isObjectLiteralExpression(target) || ts.isIdentifier(target) || ts.isConditionalExpression(target)) {
        return readOptions(target, via, visiting);
      }
      return addUnresolved(property, `spread of ${describeKind(target)}, so \`headless\` cannot be ruled out`);
    }
    const key = literalName(property.name);
    if (key === null) {
      return addUnresolved(property, 'computed property key, so it could be `headless`');
    }
    if (key !== 'headless' && key !== 'launchOptions') return;
    if (ts.isShorthandPropertyAssignment(property)) {
      if (key === 'headless') return judgeHeadless(property.name, property, via);
      return readOptions(property.name, 'launchOptions', visiting);
    }
    if (!ts.isPropertyAssignment(property)) {
      return addUnresolved(property, `\`${key}\` is defined by a method or accessor, so its value is not a literal`);
    }
    if (key === 'headless') return judgeHeadless(property.initializer, property, via);
    readOptions(property.initializer, 'launchOptions', visiting);
  };

  const readExtendFixtures = (argument) => {
    const node = argument ? unwrap(argument) : null;
    if (!node || !ts.isObjectLiteralExpression(node)) return;
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) continue;
      const key = literalName(property.name);
      if (key !== 'headless') continue;
      if (!ts.isPropertyAssignment(property)) {
        addUnresolved(property, '`headless` fixture is defined by a method or accessor');
        continue;
      }
      const value = unwrap(property.initializer);
      if (ts.isArrayLiteralExpression(value)) {
        if (value.elements.length === 0) continue;
        judgeHeadless(value.elements[0], property, 'test.extend');
      } else {
        judgeHeadless(value, property, 'test.extend');
      }
    }
  };

  const readUseCall = (call, argumentsToRead) => {
    if (argumentsToRead.length === 0) return;
    const [first] = argumentsToRead;
    if (ts.isSpreadElement(first)) return addUnresolved(first, 'spread argument list, so the options are not visible');
    readOptions(first, 'test.use');
  };

  // The parent, looking through wrappers that do not change what the node is used for.
  const effectiveParent = (node) => {
    let child = node;
    let parent = node.parent;
    while (
      parent &&
      (ts.isParenthesizedExpression(parent) ||
        ts.isAsExpression(parent) ||
        ts.isSatisfiesExpression(parent) ||
        ts.isNonNullExpression(parent) ||
        ts.isTypeAssertionExpression(parent))
    ) {
      child = parent;
      parent = parent.parent;
    }
    return { parent, child };
  };

  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      const calleeKind = classify(callee);
      if (isMemberAccess(callee)) {
        const receiverKind = classify(callee.expression);
        const member = memberOf(callee);
        if (receiverKind === 'test' && member.dynamic) {
          addUnresolved(callee, 'computed member call on a test binding, so it could be `use`');
        } else if (receiverKind === 'test' && member.name === 'extend') {
          readExtendFixtures(node.arguments[0]);
        } else if (calleeKind === 'use') {
          readUseCall(node, node.arguments);
        } else if (classify(callee.expression) === 'use') {
          // test.use.call(this, options) / .apply / .bind
          if (member.name === 'call') readUseCall(node, node.arguments.slice(1));
          else addUnresolved(callee, `\`use\` invoked indirectly through \`${member.name ?? '<computed>'}\``);
        }
      } else if (calleeKind === 'use') {
        readUseCall(node, node.arguments);
      }
    } else if (isMemberAccess(node) && classify(node.expression) === 'test' && memberOf(node).name === 'use') {
      // A reference to test.use that is not simply called, aliased or `.call`ed escapes the analysis.
      const { parent, child } = effectiveParent(node);
      const called = ts.isCallExpression(parent) && unwrap(parent.expression) === unwrap(child);
      const indirect = isMemberAccess(parent) && unwrap(parent.expression) === unwrap(child);
      const aliased =
        ts.isVariableDeclaration(parent) && parent.initializer && unwrap(parent.initializer) === unwrap(child);
      if (!called && !indirect && !aliased) {
        addUnresolved(node, 'a reference to `test.use` that is not called here escapes the analysis');
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  return finish(testBindingCount);
}

/** Spec files under `root`, sorted: `*.spec.{ts,tsx,js,jsx,mjs,cjs}`, skipping node_modules and snapshot folders. */
export function collectSpecFiles(root) {
  const found = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && !entry.name.endsWith('-snapshots')) walk(path);
      } else if (SPEC_FILE.test(entry.name)) {
        found.push(path);
      }
    }
  };
  walk(root);
  return found.sort();
}

/** Analyse `[{ file, source }]`; the run is `ok` only with no violation and no unresolved diagnostic. */
export function checkSpecFiles(entries, options = {}) {
  const results = entries.map(({ file, source }) => analyzeSpecSource(source, file, options));
  const withFile = (key) =>
    results.flatMap((result) => result[key].map((entry) => ({ file: result.fileName, ...entry })));
  const violations = withFile('violations');
  const unresolved = withFile('unresolved');
  return {
    files: results.length,
    results,
    violations,
    unresolved,
    ok: violations.length === 0 && unresolved.length === 0,
  };
}

export function checkE2eCorpus(root = join(import.meta.dirname, '..', '..', 'e2e'), options = {}) {
  const entries = collectSpecFiles(root).map((file) => ({ file, source: readFileSync(file, 'utf8') }));
  return checkSpecFiles(entries, options);
}

export function formatReport(run) {
  const lines = [];
  for (const entry of run.violations) {
    lines.push(
      `${entry.file}:${entry.line}:${entry.column} violation: headless is false (${entry.via}); specs must stay headless`
    );
  }
  for (const entry of run.unresolved) {
    lines.push(`${entry.file}:${entry.line}:${entry.column} unresolved: ${entry.reason}`);
  }
  const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  lines.push(
    `e2e-spec-headless-policy: ${count(run.files, 'spec')} scanned, ${count(run.violations.length, 'violation')}, ${run.unresolved.length} unresolved`
  );
  return lines.join('\n');
}

/** `node scripts/lib/e2e-spec-headless-policy.mjs [e2e-dir]`: exit 0 clean, 1 violation, 2 unresolved only. */
export function main(argv = process.argv.slice(2), write = (text) => process.stdout.write(text)) {
  const run = checkE2eCorpus(argv[0] ?? undefined);
  write(`${formatReport(run)}\n`);
  if (run.violations.length > 0) return 1;
  return run.unresolved.length > 0 ? 2 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
