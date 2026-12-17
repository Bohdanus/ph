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
 *   A Playwright test binding is a local name bound to the `test` export of `@playwright/test`
 *   (also `.../index`), `playwright/test` (also `.js`), `@playwright/experimental-ct-*` or the repo's
 *   `extended-test` re-export (`./extended-test`, `../fixtures/extended-test.tsx`), however it is spelled: a named import (`test`, `test as t`, `default as t`), the
 *   default import, a namespace import (`pw.test`), `import x = require`, `require()` /
 *   `await import()` results, a same-file `const`/`let` alias, destructuring, `a || b`, `a ?? b`,
 *   `c ? a : b` or `(0, a)` of any of those, and the result of `.extend(...)` on one. Wherever such
 *   a binding's `use` is CALLED, in any block of the file and through any of `test.use(...)`,
 *   `test['use'](...)`, `test?.use?.(...)`, `const { use } = test`, `const u = test.use` or
 *   `.call(...)`, the options argument is read:
 *     - `headless: false` (also `!1`, a same-file `const` that is false, `as const`, parentheses,
 *       a conditional with a false arm) is a VIOLATION;
 *     - the same under `launchOptions`, and a `headless` option fixture in `test.extend({...})`,
 *       are violations too;
 *     - `launchOptions` that put the browser in view another way are violations: `ignoreDefaultArgs`
 *       of `true` or an array holding a `--headless...` entry (the flag Playwright adds is dropped),
 *       and `args` holding `--headed` or `--headless=false|0|off|no`;
 *     - `test.extend({...})` fixtures are read too: `headless`, `launchOptions` and `browser`, as a
 *       value, as `[value, { option: true }]`, or as a fixture function / method (what it passes to
 *       `use(...)`). A `browser` fixture that calls `.launch(...)` with a headed option is a
 *       violation, with options it cannot read it is unresolved. An `extend` argument that is not
 *       an object literal or a same-file const object (`extend(fx)`, `extend(make())`, a spread
 *       or computed name it cannot see) is unresolved;
 *     - a literal headed option in any `.launch(...)`, `.launchPersistentContext(...)` or
 *       `.launchServer(...)` call anywhere in a file (`chromium.launch({ headless: false })` in a
 *       spec or a `beforeAll`) is a violation; a launch whose options are computed is NOT diagnosed
 *       (see LIMITS);
 *     - `headless: true` and options that never mention it are accepted.
 *   Comments, strings, templates and regular expressions are not code to a parser, so text that
 *   merely spells the override is ignored, as are `use` functions that are not a test binding's
 *   (`app.use`, a fixture callback's `use`, a binding imported from another module, a local
 *   object named `test`).
 *
 * WHAT IT REFUSES TO CALL CLEAN
 *   An override it cannot decide is an UNRESOLVED diagnostic, not a pass: `headless: someVariable`,
 *   a `let`, a call result, a spread of something it cannot see, a computed key, a getter or
 *   method, a non-literal options argument or `args` / `ignoreDefaultArgs` value, `test[name](...)`,
 *   `use.apply`, a `use` reference that escapes, a same-name `const` declared twice, and a file
 *   that does not parse. Four more families are UNRESOLVED by rule, because each hands the test
 *   object, or the options, to code the checker does not read:
 *     - ESCAPE: a test binding, a namespace of one, a namespace member (`pw.test`, `pw.default`),
 *       an `.extend(...)` result, or a detached `use` that appears anywhere
 *       except as the receiver of a static member (`test.describe`, `pw.test`), a call target, the
 *       tracked initialiser of a `const`/`let` alias or well-formed destructuring, an `export`, or a
 *       comparison/negation. That catches `{ test }`, `[test]`, `fn(test)`, `x = test`,
 *       `() => test`, `Reflect.get(test, 'use')`, `class { static t = test }`, `{ test: { use } } = pw`,
 *       `{ ...pw }`, `{ test, ...rest } = pw` and `test.extend` / `test[key]` that is not called.
 *     - DYNAMIC LOAD: a `require(...)` / `import(...)` of a test module whose result is not bound
 *       by a tracked declaration (`import('@playwright/test').then(...)`), a non-literal
 *       `require(x)` / `import(x)`, `require` used as a value (`const r = require`), `eval`,
 *       `Function(...)`, `new Function(...)`, `createRequire(...)`, and a string that names a test
 *       module anywhere other than an import, export-from, import type or tracked require. The one
 *       exemption: a non-literal `import(x)` and `Function` / `new Function` inside a function passed
 *       to `evaluate`, `evaluateHandle`, `evaluateAll`, `$eval`, `$$eval`, `waitForFunction` or
 *       `addInitScript` on a receiver whose NAME looks like page, frame, locator, handle, popup,
 *       worker, context or canvas (matched by name only; the receiver is not type-checked, so a user
 *       object with such a name gets the same exemption), because that code runs in the browser. The
 *       real corpus needs it in 25 files (24 with a non-literal `import()`, 2 with `Function`, one in
 *       both; mostly bench, filter and webgpu specs, among them capability-snapshot,
 *       render-worker-harness, selection-paint and gpu-harness-leak-audit). `require`,
 *       `createRequire` and `eval` get no exemption.
 *     - MUTATION: an options object or array resolved through a same-file const that is written to
 *       (`o.headless = false`, `o.a.b = 1`, `o.x++`, `delete o.x`, `o.x ||= y`, `args.push(...)`,
 *       a destructuring-assignment or for-in/of target, `Object.assign/defineProperty/...`,
 *       `Reflect.set/...`), or REFERENCED in any value position other than: the direct options
 *       argument of `test.use` (or `.call(this, o)`), the value of a `launchOptions` key, a spread,
 *       or a member read whose result is only compared or negated. So an alias (`const p = o`), a
 *       destructure, an argument to another call, an array/object literal holding it, a tagged
 *       template, a method call on it, or `o.launchOptions` bound elsewhere makes it UNSAFE. This is
 *       reported UNRESOLVED, not as a violation, because the order and value of the write are not
 *       evaluated.
 *   `clean` is true only with no violation and no unresolved diagnostic.
 *
 * FILE UNIVERSE (what `checkE2eCorpus` scans)
 *   Every `*.ts|tsx|js|jsx|mjs|cjs|mts|cts` file under `e2e/`, except `.d.ts`, `node_modules`,
 *   `*-snapshots` and `__tests__` directories. A file Playwright's default testMatch collects
 *   (`*.spec.*` or `*.test.*`) and the project's testIgnore keeps (not `*.unit.spec|test.ts`, not
 *   under `__tests__`) is a SPEC. Everything else under `e2e/` is a SUPPORT module, scanned the
 *   same way: that is what covers `e2e/fixtures/extended-test.ts`, where a `headless: false`
 *   fixture or `test.use` would apply to every spec, and the helpers and global-setup. Opt-in specs
 *   (the leak audit) are scanned although a default run leaves them out.
 *
 * LIMITS (stated so nobody reads "clean" as more than it is)
 *   - One file at a time. A helper module a spec passes `test` to is reported by the ESCAPE rule at
 *     the call, but what it does with it is not read. A `test` re-exported from some module other
 *     than the ones above (or a package that wraps Playwright, or a `export default test` /
 *     `export { test }` a spec exposes to another file) is not followed; extend `testModules` to
 *     name another recognised module. `export` forms are accepted silently for that reason.
 *   - Module recognition is by specifier. A path alias, a package or a wrapper module that
 *     re-exports Playwright's `test` (other than the names above) is not followed, and a `test`
 *     imported from an unrecognised module is treated as not Playwright's (clean).
 *     Namespace-in-namespace (`const { pw } = ns; pw.test`) is not followed.
 *   - Scope is by name across the whole file, not by lexical scope: a parameter or inner variable
 *     that shadows a binding is treated as the binding (a false positive, never a false negative),
 *     and a same-name `const` declared twice is reported unresolved instead of guessed.
 *   - The mutation and unsafe-reference rules are by NAME and by syntax: a write by that name
 *     anywhere in the file counts (a false positive when it is another variable), and a change the
 *     syntax does not show is invisible: a write through a getter or Proxy, through `with`, or by a
 *     function in another module that was handed the object only inside a value the rule treats as
 *     safe (for example `test.use({ launchOptions: o })` after the module that created `o` stored it).
 *   - Direct headed launches are flagged only when the headed option is a LITERAL in the call
 *     (`chromium.launch({ headless: false })`). `launch({ headless: flag })`, `launch(options)` with
 *     an unseen `options`, and a launch through a helper in another module are not diagnosed
 *     outside a `browser` fixture.
 *   - `globalThis.eval`, `window.Function` and similar member forms of the dynamic-code escapes
 *     are not recognised; only the bare identifiers are.
 *   - Not scanned: files outside `e2e/` (the config files, `scripts/`, `src/`), the Playwright
 *     CLI, environment variables such as `PWDEBUG`, and project `use` blocks. A headed run requested
 *     through the CLI or the config is `global-setup.ts`'s job, and `playwright.config.ts` is
 *     guarded by its own tests. A second `playwright*.config.ts` with another `testDir` would add
 *     files this walk does not see.
 *
 * EXIT CODES of the command line (`main`)
 *   0  every scanned file is clean
 *   1  at least one violation (a literal headed override), even when no spec file was found
 *   2  no violation, at least one unresolved diagnostic
 *   3  the scan did not happen: the directory is missing or unreadable, no spec file and no violation
 *      was found under it, or the scan threw. Never read as a pass.
 *
 * Nothing here writes a file, spawns a process or starts a browser.
 */

/** Module specifiers whose `test` export is the Playwright test object. */
export const DEFAULT_TEST_MODULES = [
  (specifier) => /^(?:@playwright|playwright)\/test(?:\/index)?(?:\.[cm]?js)?$/.test(specifier),
  (specifier) => /^@playwright\/experimental-ct-[\w-]+$/.test(specifier),
  // The repo's re-export, from any depth and from a sibling: `./extended-test`, `../fixtures/extended-test.tsx`.
  (specifier) => /(?:^|\/)extended-test(?:\.[cm]?[jt]sx?)?$/.test(specifier),
];

const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
/** Playwright's default testMatch, `**\/*.@(spec|test).?(c|m)[jt]s?(x)`. */
const TEST_MATCH = /\.(?:spec|test)\.[cm]?[jt]sx?$/;
/** The `*.unit.spec.ts` / `*.unit.test.ts` entries of playwright.config.ts's testIgnore. */
const UNIT_IGNORED = /\.unit\.(?:spec|test)\.ts$/;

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
  const addViolation = (node, via, detail = 'headless is false') =>
    violations.push({ kind: 'headless-false', via, detail, ...where(node) });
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
      return strongest(classify(node.whenTrue, visiting), classify(node.whenFalse, visiting));
    }
    if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.kind;
      if (operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.QuestionQuestionToken) {
        return strongest(classify(node.left, visiting), classify(node.right, visiting));
      }
      if (operator === ts.SyntaxKind.AmpersandAmpersandToken || operator === ts.SyntaxKind.CommaToken) {
        return classify(node.right, visiting);
      }
    }
    return null;
  }

  /** `test` outranks `use` outranks `namespace`: the conservative reading when two arms differ. */
  function strongest(a, b) {
    for (const kind of ['test', 'use', 'namespace']) if (a === kind || b === kind) return kind;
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

  // ---- mutation and hand-off of same-file objects ----
  // `rootName` of `a.b[c].d` is `a`. A write through any member chain, an Object/Reflect mutator on
  // the object, or passing it to some other call (which may write to it) means the literal that
  // `const a = {...}` shows is not necessarily what reaches `test.use`.
  const rootName = (expression) => {
    let node = unwrap(expression);
    while (isMemberAccess(node)) node = unwrap(node.expression);
    return ts.isIdentifier(node) ? node.text : null;
  };
  const OBJECT_MUTATORS = new Set(['assign', 'defineProperty', 'defineProperties', 'setPrototypeOf']);
  const REFLECT_MUTATORS = new Set(['set', 'defineProperty', 'deleteProperty', 'setPrototypeOf']);
  const ARRAY_MUTATORS = new Set([
    'push',
    'pop',
    'shift',
    'unshift',
    'splice',
    'sort',
    'reverse',
    'fill',
    'copyWithin',
  ]);
  const OBJECT_READERS = new Set(['keys', 'values', 'entries', 'freeze', 'isFrozen', 'hasOwn', 'getOwnPropertyNames']);
  const mutatedRoots = new Set();
  const unsafeNames = new Set();
  // Write targets inside a destructuring assignment or a for-in/of head: `({ a: o.headless } = x)`,
  // `[o.headless] = x`, `for (o.headless of xs)`.
  const collectPatternTargets = (expression) => {
    if (!expression || ts.isVariableDeclarationList(expression)) return;
    const node = unwrap(expression);
    if (isMemberAccess(node)) {
      const name = rootName(node);
      if (name !== null) mutatedRoots.add(name);
    } else if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (ts.isPropertyAssignment(property)) collectPatternTargets(property.initializer);
        else if (ts.isSpreadAssignment(property)) collectPatternTargets(property.expression);
      }
    } else if (ts.isArrayLiteralExpression(node)) {
      for (const element of node.elements) {
        collectPatternTargets(ts.isSpreadElement(element) ? element.expression : element);
      }
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      collectPatternTargets(node.left);
    }
  };
  const collectMutations = (node) => {
    const addRoot = (set, expression) => {
      const name = rootName(expression);
      if (name !== null) set.add(name);
    };
    if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.kind;
      const assigns = operator >= ts.SyntaxKind.FirstAssignment && operator <= ts.SyntaxKind.LastAssignment;
      if (assigns && isMemberAccess(unwrap(node.left))) addRoot(mutatedRoots, node.left);
      if (operator === ts.SyntaxKind.EqualsToken) collectPatternTargets(node.left);
    } else if (ts.isForInStatement(node) || ts.isForOfStatement(node)) {
      collectPatternTargets(node.initializer);
    } else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
      isMemberAccess(unwrap(node.operand))
    ) {
      addRoot(mutatedRoots, node.operand);
    } else if (ts.isDeleteExpression(node) && isMemberAccess(unwrap(node.expression))) {
      addRoot(mutatedRoots, node.expression);
    } else if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = unwrap(node.expression);
      const args = node.arguments ?? [];
      if (isMemberAccess(callee) && ARRAY_MUTATORS.has(memberOf(callee).name)) addRoot(mutatedRoots, callee.expression);
      if (ts.isCallExpression(node) && classify(callee) === 'use') return;
      if (ts.isCallExpression(node) && isMemberAccess(callee) && classify(callee.expression) === 'use') return;
      if (isMemberAccess(callee) && ts.isIdentifier(unwrap(callee.expression))) {
        const owner = unwrap(callee.expression).text;
        const member = memberOf(callee).name;
        if (
          (owner === 'Object' && OBJECT_MUTATORS.has(member)) ||
          (owner === 'Reflect' && REFLECT_MUTATORS.has(member))
        ) {
          if (args[0]) addRoot(mutatedRoots, args[0]);
          return;
        }
        if (owner === 'Object' && OBJECT_READERS.has(member)) return;
      }
    }
  };
  const collectAllMutations = (node) => {
    collectMutations(node);
    ts.forEachChild(node, collectAllMutations);
  };
  collectAllMutations(sourceFile);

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
      if (mutatedRoots.has(node.text) || unsafeNames.has(node.text)) {
        addUnresolved(
          node,
          `\`${node.text}\` is written to or handed to other code, so the literal it was declared with is not what reaches the browser`
        );
      }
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
    const inLaunchOptions = via === 'launchOptions';
    const interesting = inLaunchOptions ? ['headless', 'ignoreDefaultArgs', 'args'] : ['headless', 'launchOptions'];
    if (!interesting.includes(key)) return;
    if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) {
      return addUnresolved(property, `\`${key}\` is defined by a method or accessor, so its value is not a literal`);
    }
    const value = ts.isShorthandPropertyAssignment(property) ? property.name : property.initializer;
    if (key === 'headless') return judgeHeadless(value, property, via);
    if (key === 'launchOptions') return readOptions(value, 'launchOptions', visiting);
    if (key === 'ignoreDefaultArgs') return judgeIgnoreDefaultArgs(value, property);
    judgeLaunchArgs(value, property);
  };

  // The expression behind a same-file const name, or the expression itself; null when unresolvable.
  const resolveValue = (expression, reportNode) => {
    let node = unwrap(expression);
    const seen = new Set();
    while (ts.isIdentifier(node)) {
      if (seen.has(node.text)) return null;
      seen.add(node.text);
      const resolved = constDeclarationOf(node.text);
      if (resolved.reason) {
        addUnresolved(reportNode, resolved.reason);
        return null;
      }
      if (mutatedRoots.has(node.text) || unsafeNames.has(node.text)) {
        addUnresolved(reportNode, `\`${node.text}\` is written to or handed to other code before use`);
      }
      node = unwrap(resolved.expression);
    }
    return node;
  };

  const judgeIgnoreDefaultArgs = (expression, reportNode) => {
    const node = resolveValue(expression, reportNode);
    if (node === null) return;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return;
    if (node.kind === ts.SyntaxKind.TrueKeyword) {
      return addViolation(reportNode, 'launchOptions', 'ignoreDefaultArgs: true drops the --headless flag');
    }
    if (!ts.isArrayLiteralExpression(node)) {
      return addUnresolved(reportNode, `\`ignoreDefaultArgs\` is ${describeKind(node)}, so it may drop --headless`);
    }
    for (const element of node.elements) {
      const entry = unwrap(element);
      if (ts.isStringLiteral(entry) || ts.isNoSubstitutionTemplateLiteral(entry)) {
        if (/^--headless/.test(entry.text)) {
          addViolation(reportNode, 'launchOptions', 'ignoreDefaultArgs drops the --headless flag');
        }
      } else {
        addUnresolved(reportNode, '`ignoreDefaultArgs` has an entry that is not a string literal');
      }
    }
  };

  const judgeLaunchArgs = (expression, reportNode) => {
    const node = resolveValue(expression, reportNode);
    if (node === null) return;
    if (!ts.isArrayLiteralExpression(node)) {
      return addUnresolved(reportNode, `\`args\` is ${describeKind(node)}, so it may hold a headed flag`);
    }
    for (const element of node.elements) {
      const entry = unwrap(element);
      if (ts.isStringLiteral(entry) || ts.isNoSubstitutionTemplateLiteral(entry)) {
        if (/^--headed$/i.test(entry.text) || /^--headless=(?:false|0|off|no)$/i.test(entry.text)) {
          addViolation(reportNode, 'launchOptions', `args contains ${entry.text}`);
        }
      } else {
        addUnresolved(reportNode, '`args` has an entry that is not a string literal');
      }
    }
  };

  // ---- test.extend({ ... }) fixtures: `headless`, `launchOptions` and `browser` ----
  const LAUNCH_APIS = new Set(['launch', 'launchPersistentContext', 'launchServer']);
  const isFunctionLike = (node) =>
    ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node);
  const strictLaunchCalls = new Set();

  /** Calls inside `node`, in source order, for which `matches(call)` holds. */
  const callsWithin = (node, matches) => {
    const found = [];
    const walk = (current) => {
      if (ts.isCallExpression(current) && matches(current)) found.push(current);
      ts.forEachChild(current, walk);
    };
    ts.forEachChild(node, walk);
    return found;
  };

  /**
   * What a fixture can supply: its value, the first element of `[value, { option: true }]`, or what
   * a fixture function hands to `use(...)`. `unresolved` is set when no value can be named.
   */
  const fixtureValues = (property) => {
    let node = ts.isPropertyAssignment(property)
      ? unwrap(property.initializer)
      : ts.isShorthandPropertyAssignment(property)
        ? property.name
        : property;
    if (ts.isArrayLiteralExpression(node)) {
      if (node.elements.length === 0) return { values: [] };
      if (ts.isSpreadElement(node.elements[0])) return { values: [], unresolved: 'fixture tuple starts with a spread' };
      node = unwrap(node.elements[0]);
    }
    if (isFunctionLike(node)) {
      const useParameter = node.parameters[1];
      if (!useParameter || !ts.isIdentifier(useParameter.name)) {
        return { values: [], unresolved: 'fixture function has no `use` parameter to read the value from' };
      }
      const useName = useParameter.name.text;
      const calls = callsWithin(node, (call) => ts.isIdentifier(call.expression) && call.expression.text === useName);
      const values = calls.map((call) => call.arguments[0]).filter(Boolean);
      return values.length === 0
        ? { values: [], unresolved: 'fixture function never passes a value to `use`' }
        : { values };
    }
    return { values: [node], isFunction: false };
  };

  /** Read the arguments of a `.launch*(...)` call; `strict` diagnoses what it cannot read. */
  const readLaunchCall = (call, strict) => {
    for (const argument of call.arguments) {
      if (ts.isSpreadElement(argument)) {
        if (strict) addUnresolved(argument, 'spread into a launch call, so its options are not visible');
        continue;
      }
      const node = unwrap(argument);
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) continue;
      if (strict) {
        readOptions(node, 'launchOptions');
      } else {
        // Anywhere else only a literal `headless: false`-style option is reported: a launch whose
        // options are computed is common (`global-setup.ts`) and is not diagnosed.
        const kept = unresolved.length;
        readOptions(node, 'launchOptions');
        unresolved.splice(kept);
      }
    }
  };

  const readExtendFixtures = (argument, visiting = new Set()) => {
    if (!argument) return;
    if (ts.isSpreadElement(argument))
      return addUnresolved(argument, 'spread argument to extend, so fixtures are not visible');
    const node = unwrap(argument);
    if (ts.isIdentifier(node)) {
      const resolved = resolveValue(node, node);
      if (resolved === null) return;
      if (visiting.has(resolved)) return;
      visiting.add(resolved);
      return readExtendFixtures(resolved, visiting);
    }
    if (!ts.isObjectLiteralExpression(node)) {
      return addUnresolved(node, `extend argument is ${describeKind(node)}, so its fixtures cannot be read`);
    }
    for (const property of node.properties) {
      if (ts.isSpreadAssignment(property)) {
        readExtendFixtures(property.expression, visiting);
        continue;
      }
      const key = literalName(property.name);
      if (key === null) {
        addUnresolved(
          property,
          'computed fixture name in extend, so it could be `headless`, `launchOptions` or `browser`'
        );
        continue;
      }
      if (key !== 'headless' && key !== 'launchOptions' && key !== 'browser') continue;
      const { values, unresolved: reason } = fixtureValues(property);
      if (reason) addUnresolved(property, `\`${key}\` fixture: ${reason}`);
      for (const value of values) {
        if (key === 'headless') judgeHeadless(value, property, 'test.extend');
        else if (key === 'launchOptions') readOptions(value, 'launchOptions');
      }
      if (key === 'browser') {
        const source = ts.isPropertyAssignment(property) ? unwrap(property.initializer) : property;
        const body = ts.isArrayLiteralExpression(source) && source.elements[0] ? unwrap(source.elements[0]) : source;
        if (isFunctionLike(body)) {
          for (const call of callsWithin(body, (candidate) => {
            const callee = unwrap(candidate.expression);
            return isMemberAccess(callee) && LAUNCH_APIS.has(memberOf(callee).name ?? '');
          })) {
            strictLaunchCalls.add(call);
            readLaunchCall(call, true);
          }
        }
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

  // ---- ESCAPE, DYNAMIC LOAD and string rules ----
  const isTransparent = (node) =>
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isAwaitExpression(node);

  /** Is `node` (through parentheses and casts) the callee of a call? */
  const isCallee = (node) => {
    let child = node;
    let parent = node.parent;
    while (parent && isTransparent(parent) && !ts.isAwaitExpression(parent)) {
      child = parent;
      parent = parent.parent;
    }
    return Boolean(parent) && ts.isCallExpression(parent) && parent.expression === child;
  };

  /** Why a `const`/`let` initialiser's name pattern is not one the declarations table tracked, or null. */
  const declarationShapeProblem = (declaration) => {
    const name = declaration.name;
    if (ts.isIdentifier(name)) return null;
    if (!ts.isObjectBindingPattern(name)) return 'it is destructured as an array';
    for (const element of name.elements) {
      if (element.dotDotDotToken) return 'it is destructured with a rest element';
      if (!ts.isIdentifier(element.name)) return 'it is destructured into a nested pattern';
      if (element.propertyName && literalName(element.propertyName) === null)
        return 'it is destructured by a computed key';
    }
    return null;
  };

  /** True when `id` names a value, not a declaration, property name, label, export name or type. */
  const isValueReference = (id) => {
    const parent = id.parent;
    if (!parent) return false;
    if (ts.isExportSpecifier(parent) || ts.isImportSpecifier(parent) || ts.isNamespaceExport(parent)) return false;
    if (ts.isShorthandPropertyAssignment(parent)) return parent.name === id;
    if (ts.isBindingElement(parent) && (parent.propertyName === id || parent.name === id)) return false;
    if (parent.name === id) return false;
    if ((ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) && parent.label === id) return false;
    for (let ancestor = parent; ancestor; ancestor = ancestor.parent) {
      if (ts.isTypeNode(ancestor) && !ts.isExpressionWithTypeArguments(ancestor)) return false;
    }
    return true;
  };

  /** A reason this reference to a test binding leaves the analysis, or null when the checker follows it. */
  const escapeReason = (id, kind) => {
    let child = id;
    let parent = id.parent;
    for (;;) {
      if (!parent) return null;
      if (isTransparent(parent)) {
        child = parent;
        parent = parent.parent;
      } else if (ts.isConditionalExpression(parent)) {
        if (child === parent.condition) return null;
        child = parent;
        parent = parent.parent;
      } else if (ts.isBinaryExpression(parent)) {
        const operator = parent.operatorToken.kind;
        const isAssignment = operator >= ts.SyntaxKind.FirstAssignment && operator <= ts.SyntaxKind.LastAssignment;
        if (isAssignment) {
          return child === parent.left ? null : 'it is assigned to something the checker does not track';
        }
        const flows = operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.QuestionQuestionToken;
        const rightFlows = operator === ts.SyntaxKind.AmpersandAmpersandToken || operator === ts.SyntaxKind.CommaToken;
        if (flows || (rightFlows && child === parent.right)) {
          child = parent;
          parent = parent.parent;
        } else {
          return null;
        }
      } else {
        break;
      }
    }
    if (ts.isPrefixUnaryExpression(parent) || ts.isTypeOfExpression(parent) || ts.isVoidExpression(parent)) return null;
    if (ts.isExpressionStatement(parent) || ts.isExportAssignment(parent)) return null;
    if (isMemberAccess(parent) && parent.expression === child) {
      const member = memberOf(parent);
      if (member.dynamic) return isCallee(parent) ? null : 'a computed member of it is read, which could be `use`';
      if (kind === 'test' && member.name === 'extend')
        return isCallee(parent) ? null : '`extend` is read but not called';
      return null;
    }
    if (ts.isCallExpression(parent) && parent.expression === child) {
      return kind === 'namespace' ? 'the module namespace object is called' : null;
    }
    if (ts.isCallExpression(parent) && parent.arguments[0] === child) {
      // `test.use.call(test, options)`: the receiver handed to `use` as `this` is not a leak.
      const callee = unwrap(parent.expression);
      if (isMemberAccess(callee) && ['call', 'apply', 'bind'].includes(memberOf(callee).name ?? '')) {
        if (classify(callee.expression) === 'use') return null;
      }
    }
    if (ts.isVariableDeclaration(parent) && parent.initializer === child) {
      const problem = declarationShapeProblem(parent);
      return problem ? `it is bound by a declaration the checker does not track: ${problem}` : null;
    }
    return `it flows into a ${ts.SyntaxKind[parent.kind]}, which the checker does not follow`;
  };

  const loadProblem = (call) => {
    let child = call;
    let parent = call.parent;
    while (parent && isTransparent(parent)) {
      child = parent;
      parent = parent.parent;
    }
    if (!parent || ts.isExpressionStatement(parent)) return null;
    if (ts.isVariableDeclaration(parent) && parent.initializer === child) return declarationShapeProblem(parent);
    return `the loaded module flows into a ${ts.SyntaxKind[parent.kind]}, which the checker does not follow`;
  };

  // Code inside a function handed to a page-evaluation API runs in the browser, which has no Node
  // `require` and cannot load `@playwright/test`; dynamic loading there is not a route to a test object.
  const BROWSER_CALLBACK_APIS = new Set([
    'evaluate',
    'evaluateHandle',
    'evaluateAll',
    '$eval',
    '$$eval',
    'waitForFunction',
    'addInitScript',
  ]);
  // The receiver must look like a page, frame, locator, handle, worker or context, so `app.evaluate(...)`
  // or `helper.waitForFunction(...)` does not buy the exemption.
  const PAGE_LIKE_RECEIVER = /page|frame|locator|handle|popup|worker|context|canvas/i;
  const receiverName = (expression) => {
    const node = unwrap(expression);
    if (ts.isIdentifier(node)) return node.text;
    if (ts.isPropertyAccessExpression(node)) return node.name.text;
    if (ts.isCallExpression(node)) return receiverName(node.expression);
    return '';
  };
  const insideBrowserCallback = (node) => {
    for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
      if (!ts.isArrowFunction(ancestor) && !ts.isFunctionExpression(ancestor)) continue;
      let holder = ancestor.parent;
      while (holder && isTransparent(holder)) holder = holder.parent;
      if (holder && ts.isCallExpression(holder)) {
        const callee = unwrap(holder.expression);
        if (
          isMemberAccess(callee) &&
          BROWSER_CALLBACK_APIS.has(memberOf(callee).name) &&
          PAGE_LIKE_RECEIVER.test(receiverName(callee.expression))
        ) {
          return true;
        }
      }
    }
    return false;
  };

  /** `test.extend(...)`: a call whose result is a new test object. */
  const isExtendCall = (node) => {
    if (!ts.isCallExpression(node)) return false;
    const callee = unwrap(node.expression);
    return isMemberAccess(callee) && memberOf(callee).name === 'extend' && classify(callee.expression) === 'test';
  };

  const visitSpecial = (node) => {
    if (
      (isMemberAccess(node) && classify(node) === 'test' && classify(node.expression) === 'namespace') ||
      isExtendCall(node)
    ) {
      // `pw.test` / `pw.default` / `test.extend({...})` used as a value, not as a receiver, call target or alias.
      const reason = escapeReason(node, 'test');
      if (reason) {
        addUnresolved(
          node,
          `a Playwright test object (${isExtendCall(node) ? 'an `extend` result' : 'a namespace member'}) escapes: ${reason}`
        );
      }
    }
    if (ts.isIdentifier(node)) {
      const kind = classifyName(node.text, new Set());
      if (kind && isValueReference(node)) {
        const reason = escapeReason(node, kind);
        if (reason)
          addUnresolved(
            node,
            `\`${node.text}\` (a Playwright ${kind === 'namespace' ? 'module namespace' : kind === 'use' ? '`use` function' : 'test object'}) escapes: ${reason}`
          );
      }
      if (
        (node.text === 'require' || node.text === 'eval' || node.text === 'Function') &&
        isValueReference(node) &&
        !(node.text === 'Function' && insideBrowserCallback(node))
      ) {
        const parent = node.parent;
        const calledOrNew = (ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.expression === node;
        if (!calledOrNew && !ts.isTypeOfExpression(parent)) {
          addUnresolved(
            node,
            `\`${node.text}\` is used as a value, so a test module could be loaded or code run through it`
          );
        }
      }
    } else if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = node.expression;
      const isRequire = ts.isCallExpression(node) && ts.isIdentifier(callee) && callee.text === 'require';
      const isImportCall = ts.isCallExpression(node) && callee.kind === ts.SyntaxKind.ImportKeyword;
      if (isRequire || isImportCall) {
        const argument = node.arguments[0] ? unwrap(node.arguments[0]) : null;
        const literal = argument && (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument));
        if (!literal) {
          if (isImportCall && insideBrowserCallback(node)) return;
          addUnresolved(
            node,
            `${isRequire ? 'require' : 'import'}() with a specifier that is not a string literal can load a test module`
          );
        } else if (isTestModule(argument.text)) {
          const problem = loadProblem(node);
          if (problem) addUnresolved(node, `a Playwright test module is loaded and ${problem}`);
        }
      } else if (
        ts.isIdentifier(callee) &&
        ['eval', 'Function', 'createRequire'].includes(callee.text) &&
        !(callee.text === 'Function' && insideBrowserCallback(node))
      ) {
        addUnresolved(node, `\`${callee.text}\` can build or load code the checker cannot read`);
      }
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (isTestModule(node.text)) {
        const parent = node.parent;
        const call = ts.isCallExpression(parent) ? parent : null;
        const allowed =
          ts.isImportDeclaration(parent) ||
          ts.isExportDeclaration(parent) ||
          ts.isExternalModuleReference(parent) ||
          ts.isLiteralTypeNode(parent) ||
          (call !== null &&
            call.arguments[0] === node &&
            ((ts.isIdentifier(call.expression) && call.expression.text === 'require') ||
              call.expression.kind === ts.SyntaxKind.ImportKeyword));
        if (!allowed)
          addUnresolved(
            node,
            `the test module name "${node.text}" appears outside an import, so something may load it`
          );
      }
    }
  };

  // ---- which same-file object/array consts are used in a way the checker cannot follow ----
  // A reference is SAFE only as the direct options argument of `test.use` (or `.call(this, o)`), as
  // the value of a `launchOptions` key, in a spread, or as the receiver of a member read whose result
  // is only compared or negated. Anything else (an argument to another call, an array or object
  // literal, an alias, a destructure, a tagged template, a method call) may let other code write to
  // it, so a name used that way is UNSAFE and is reported where it reaches `test.use`.
  const isInertContext = (parent, child) => {
    if (ts.isPrefixUnaryExpression(parent) || ts.isTypeOfExpression(parent) || ts.isVoidExpression(parent)) return true;
    if (ts.isExpressionStatement(parent) || ts.isIfStatement(parent) || ts.isWhileStatement(parent)) return true;
    if (ts.isConditionalExpression(parent)) return child === parent.condition;
    if (ts.isBinaryExpression(parent)) {
      const operator = parent.operatorToken.kind;
      const assigns = operator >= ts.SyntaxKind.FirstAssignment && operator <= ts.SyntaxKind.LastAssignment;
      const logical =
        operator === ts.SyntaxKind.BarBarToken ||
        operator === ts.SyntaxKind.QuestionQuestionToken ||
        operator === ts.SyntaxKind.AmpersandAmpersandToken;
      return !assigns && !logical;
    }
    return false;
  };
  const isInertMemberRead = (member) => {
    let child = member;
    let parent = member.parent;
    while (parent && isTransparent(parent) && !ts.isAwaitExpression(parent)) {
      child = parent;
      parent = parent.parent;
    }
    if (!parent) return true;
    if (isMemberAccess(parent) && parent.expression === child) return isInertMemberRead(parent);
    return isInertContext(parent, child);
  };
  const isSafeReference = (id) => {
    let child = id;
    let parent = id.parent;
    while (parent && isTransparent(parent) && !ts.isAwaitExpression(parent)) {
      child = parent;
      parent = parent.parent;
    }
    if (!parent) return true;
    if (ts.isCallExpression(parent)) {
      const callee = unwrap(parent.expression);
      if (parent.arguments[0] === child && classify(callee) === 'use') return true;
      return (
        isMemberAccess(callee) &&
        memberOf(callee).name === 'call' &&
        classify(callee.expression) === 'use' &&
        parent.arguments[1] === child
      );
    }
    if (ts.isPropertyAssignment(parent) && parent.initializer === child)
      return literalName(parent.name) === 'launchOptions';
    if (ts.isShorthandPropertyAssignment(parent)) return id.text === 'launchOptions';
    if (ts.isSpreadAssignment(parent)) return true;
    if (isMemberAccess(parent) && parent.expression === child) return isInertMemberRead(parent);
    return isInertContext(parent, child);
  };
  const objectConsts = new Set();
  for (const [name, records] of declarations) {
    for (const record of records) {
      if (record.from !== 'expression') continue;
      const value = unwrap(record.expression);
      if (ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value)) objectConsts.add(name);
    }
  }
  const collectUnsafeReferences = (node) => {
    if (ts.isIdentifier(node) && objectConsts.has(node.text) && isValueReference(node) && !isSafeReference(node)) {
      unsafeNames.add(node.text);
    }
    ts.forEachChild(node, collectUnsafeReferences);
  };
  collectUnsafeReferences(sourceFile);

  const visit = (node) => {
    visitSpecial(node);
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
      if (isMemberAccess(callee) && LAUNCH_APIS.has(memberOf(callee).name ?? '') && !strictLaunchCalls.has(node)) {
        readLaunchCall(node, false);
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

/**
 * `spec` for a file Playwright's default testMatch collects and the project's testIgnore keeps,
 * `support` for any other source file, `null` for a file that is not source (or is a `.d.ts`).
 */
export function roleOfFile(name) {
  if (!SOURCE_FILE.test(name) || /\.d\.[cm]?ts$/.test(name)) return null;
  return TEST_MATCH.test(name) && !UNIT_IGNORED.test(name) ? 'spec' : 'support';
}

/**
 * Every source file under `root` a Playwright run could execute or import, sorted, as
 * `{ file, role }`. `role` is `spec` for what the default testMatch collects and testIgnore keeps,
 * else `support`. See FILE UNIVERSE in the header for the exclusions.
 */
export function collectE2eFiles(root) {
  const found = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        const skipped =
          entry.name === 'node_modules' || entry.name === '__tests__' || entry.name.endsWith('-snapshots');
        if (!skipped) walk(path);
      } else {
        const role = roleOfFile(entry.name);
        if (role !== null) found.push({ file: path, role });
      }
    }
  };
  walk(root);
  return found.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/** The spec files only, sorted. */
export function collectSpecFiles(root) {
  return collectE2eFiles(root)
    .filter(({ role }) => role === 'spec')
    .map(({ file }) => file);
}

/**
 * Analyse `[{ file, source, role? }]`; the run is `ok` only with no violation and no unresolved
 * diagnostic. `role` defaults to `spec`; `specs` and `support` count the two roles.
 */
export function checkSpecFiles(entries, options = {}) {
  const results = entries.map(({ file, source, role = 'spec' }) => ({
    ...analyzeSpecSource(source, file, options),
    role,
  }));
  const withFile = (key) =>
    results.flatMap((result) => result[key].map((entry) => ({ file: result.fileName, ...entry })));
  const violations = withFile('violations');
  const unresolved = withFile('unresolved');
  return {
    files: results.length,
    specs: results.filter((result) => result.role === 'spec').length,
    support: results.filter((result) => result.role !== 'spec').length,
    results,
    violations,
    unresolved,
    ok: violations.length === 0 && unresolved.length === 0,
  };
}

export function checkE2eCorpus(root = join(import.meta.dirname, '..', '..', 'e2e'), options = {}) {
  const entries = collectE2eFiles(root).map(({ file, role }) => ({ file, role, source: readFileSync(file, 'utf8') }));
  return checkSpecFiles(entries, options);
}

export function formatReport(run) {
  const lines = [];
  for (const entry of run.violations) {
    lines.push(
      `${entry.file}:${entry.line}:${entry.column} violation: ${entry.detail ?? 'headless is false'} (${entry.via}); specs must stay headless`
    );
  }
  for (const entry of run.unresolved) {
    lines.push(`${entry.file}:${entry.line}:${entry.column} unresolved: ${entry.reason}`);
  }
  const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const support = run.support === undefined ? '' : ` + ${count(run.support, 'support module')}`;
  lines.push(
    `e2e-spec-headless-policy: ${count(run.specs ?? run.files, 'spec')}${support} scanned, ${count(run.violations.length, 'violation')}, ${run.unresolved.length} unresolved`
  );
  return lines.join('\n');
}

/**
 * `node scripts/lib/e2e-spec-headless-policy.mjs [e2e-dir]`. Exit codes are in the header: 0 clean,
 * 1 violation, 2 unresolved only, 3 the scan did not happen (missing or unreadable directory, no
 * spec found, or the scan threw). `deps.check` replaces the scan, for tests.
 */
export function main(argv = process.argv.slice(2), write = (text) => process.stdout.write(text), deps = {}) {
  const check = deps.check ?? checkE2eCorpus;
  let run;
  try {
    run = check(argv[0] ?? undefined);
  } catch (error) {
    write(`e2e-spec-headless-policy: could not scan: ${error instanceof Error ? error.message : String(error)}\n`);
    return 3;
  }
  if (!run) {
    write('e2e-spec-headless-policy: no result\n');
    write('e2e-spec-headless-policy: no spec file was scanned, which is not a pass\n');
    return 3;
  }
  // A violation found in a support module still fails the run with 1, even when no spec file was found.
  if (!(run.specs > 0) && !(run.violations.length > 0)) {
    write(`${formatReport(run)}\n`);
    write('e2e-spec-headless-policy: no spec file was scanned, which is not a pass\n');
    return 3;
  }
  write(`${formatReport(run)}\n`);
  if (run.violations.length > 0) return 1;
  return run.unresolved.length > 0 ? 2 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
