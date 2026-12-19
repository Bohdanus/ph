import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { main, parseTscList } from '../check-ts-project-inventory.mjs';

const directories = [];
afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop(), { recursive: true, force: true });
});

function runCli(listText, tracked, extraArgs = [], root = '/work/repo') {
  const dir = mkdtempSync(join(tmpdir(), 'ts-inventory-rev-'));
  directories.push(dir);
  const listFile = join(dir, 'tsc.txt');
  writeFileSync(listFile, listText);
  const lines = [];
  const status = main(['--root', root, '--tsc-list', listFile, ...extraArgs], {
    log: (line) => lines.push(line),
    error: (line) => lines.push(line),
    readTracked: () => ({ paths: tracked, undecodable: [] }),
  });
  return { status, lines };
}

describe('review gaps in the node_modules handling', () => {
  // A11: the predicate is applied to the part after the root, so a checkout that itself lives under a
  // directory named node_modules must not make every file a dependency.
  it('does not read a checkout root that sits under node_modules as a dependency', () => {
    const parsed = parseTscList('/home/u/node_modules/ph/src/a.ts\n', '/home/u/node_modules/ph');
    expect([...parsed.included]).toEqual(['src/a.ts']);
    expect(parsed.outside).toEqual([]);
  });

  // A25: the entry point must hand --path-mode to the parser, or a Windows list never matches its root.
  it('passes --path-mode windows through the entry point', () => {
    const list = 'C:\\work\\repo\\src\\a.ts\r\nC:\\work\\repo\\node_modules\\pkg\\b.ts\r\n';
    const withMode = runCli(list, ['src/a.ts'], ['--path-mode', 'windows'], 'C:\\work\\repo');
    expect(withMode.status).toBe(0);
    expect(withMode.lines).toEqual(['All 1 tracked TypeScript files are type-checked by some project.']);
    const withoutMode = runCli(list, ['src/a.ts'], [], 'C:\\work\\repo');
    expect(withoutMode.status).toBe(1);
  });

  // A16: characterisation of HEAD. tsc writes diagnostics to the same stdout as --listFiles, so the list file can
  // hold `node_modules/dep/index.d.ts(1,17): error ...`. HEAD drops such a line from the !UNPREFIXED report because
  // the predicate sees a node_modules directory segment; the previous `includes('/node_modules/')` test printed it.
  it('HEAD behaviour: a relative dependency diagnostic line is not echoed as !UNPREFIXED', () => {
    const { status, lines } = runCli(
      "node_modules/dep/index.d.ts(1,17): error TS2304: Cannot find name 'Foo'.\n/work/repo/src/a.ts\n",
      ['src/a.ts']
    );
    expect(status).toBe(0);
    expect(lines.some((line) => line.startsWith('!UNPREFIXED'))).toBe(false);
  });
});
