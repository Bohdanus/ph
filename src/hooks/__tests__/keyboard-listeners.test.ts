import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

// Keep native listeners reviewable. The provider handles ordinary shortcuts.
// A new capture or bubble consumer must be classified here and in the matrix
// in keyboard-ownership.test.tsx. Release handlers must work across surfaces.
const commands = [
  'hooks/useKeyboardEvents.tsx document keydown handleKeyDown',
  'hooks/useDialogFocusContainment.ts document keydown onDocumentKeyDown',
  'hooks/useDockDrag.ts document keydown onKeyDown',
  'hooks/keyboard-ownership.ts window keydown onKey',
  'components/Mobile/useModalA11y.ts document keydown handleKeyDown',
  'components/Main/CropToolArea.tsx window keydown handleKeyDown',
  'components/Main/Main.tsx window keydown handleKeyDown',
  'components/Main/RulerToolArea.tsx window keydown onKeyDown',
  'components/Main/ViewToolArea.tsx document keydown handleSpaceKeyDown',
  'components/ToolbarsRight/Transform/Transform.tsx window keydown onKeyDown',
];
const modifiers = [
  'components/Main/CloneStampToolArea.tsx window keydown onKeyDown',
  'components/Main/MoveToolArea.tsx window keydown handleKey',
  'components/Main/ShapeToolArea.tsx window keydown onKeyDown',
];
const observation = 'hooks/keyboard-ownership.ts window keydown observe';
const cleanup = [
  'hooks/keyboard-ownership.ts window keyup release',
  'components/Main/CloneStampToolArea.tsx window keyup onKeyUp',
  'components/Main/Main.tsx window keyup handleKeyUp',
  'components/Main/MoveToolArea.tsx window keyup handleKey',
  'components/Main/ShapeToolArea.tsx window keyup onKeyUp',
  'components/Main/ViewToolArea.tsx document keyup handleSpaceKeyUp',
];

it('routes every global command and modifier and keeps keyup cleanup in capture', () => {
  const root = resolve(import.meta.dirname, '../..');
  const found: string[] = [];
  for (const relative of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    const file = relative.replaceAll('\\', '/');
    if (!/\.[jt]sx?$/.test(file) || /(__tests__|\.test\.|\.spec\.)/.test(file)) continue;
    const source = readFileSync(join(root, file), 'utf8');
    if (!/key(up|down)/.test(source)) continue;
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const handlers = new Map<string, string>();
    function visit(node: ts.Node) {
      if (ts.isVariableDeclaration(node) && node.initializer)
        handlers.set(node.name.getText(tree), node.initializer.getText(tree));
      if (ts.isFunctionDeclaration(node) && node.name) handlers.set(node.name.text, node.getText(tree));
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        /^(window|document|globalThis).*onkey(down|up)/.test(node.left.getText(tree))
      )
        found.push(file + ' ' + node.getText(tree));
      if (ts.isCallExpression(node)) {
        const [key, listener, capture] = node.arguments;
        const call = node.expression.getText(tree);
        if (key && ts.isStringLiteralLike(key) && /^(keydown|keyup)$/.test(key.text) && /addEventListener/.test(call)) {
          const target = call === 'addEventListener' ? 'window' : call.replace(/\.addEventListener$/, '');
          const name = listener?.getText(tree) ?? '';
          const id = [file, target, key.text, name].join(' ');
          found.push(id);
          if (key.text === 'keyup') expect(capture?.getText(tree), id).toBe('true');
          else if (id === observation) {
            expect(capture?.getText(tree), id).toBe('true');
            expect(handlers.get(name), id).toMatch(/\bkeyboardContext\s*\(/);
          } else expect(handlers.get(name), id).toMatch(/\b(canvasKey|keyboardContext)\s*\(/);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
  }
  expect(found.sort()).toEqual([...commands, ...modifiers, observation, ...cleanup].sort());
});
