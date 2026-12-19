import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  compareInventory,
  isDependencyPath,
  main,
  parseGitLsFilesZ,
  parseTscList,
} from '../check-ts-project-inventory.mjs';

// The suite spawns git/node children, so a test costs spawn count, not computation; the 5s default is a coin flip on a loaded runner.
vi.setConfig({ testTimeout: 30_000 });

const SCRIPT = join(import.meta.dirname, '..', 'check-ts-project-inventory.mjs');
const directories = [];
afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop(), { recursive: true, force: true });
});

function repository(files) {
  const root = mkdtempSync(join(tmpdir(), 'ts-inventory-'));
  directories.push(root);
  // The default configuration, so Git quotes non-ASCII names exactly as it does on a CI runner.
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { env });
  execFileSync('git', ['init', '-q', root], { env });
  for (const name of files) {
    const target = join(root, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'export {};\n');
  }
  git('add', '-A');
  return { root, git, env };
}

const tscLines = (root, names) => names.map((name) => `${root}/${name}`).join('\n') + '\n';

describe('reading tracked paths with NUL framing', () => {
  it('reads non-ASCII, spaces and an embedded newline without quoting', () => {
    const buffer = Buffer.from('src/café.ts\0src/with space.ts\0src/new\nline.ts\0', 'utf8');
    expect(parseGitLsFilesZ(buffer).paths).toEqual(['src/café.ts', 'src/with space.ts', 'src/new\nline.ts']);
  });

  it('refuses a stream that was cut short or holds an empty path, and reads the empty stream as no paths', () => {
    expect(() => parseGitLsFilesZ(Buffer.from('src/a.ts'))).toThrow(/NUL-terminated/);
    expect(() => parseGitLsFilesZ(Buffer.from('src/a.ts\0\0'))).toThrow(/empty path/);
    expect(parseGitLsFilesZ(Buffer.alloc(0))).toEqual({ paths: [], undecodable: [] });
  });
});

describe('names that are not valid UTF-8', () => {
  it('keeps two different invalid names apart instead of decoding both to the same text', () => {
    const buffer = Buffer.concat([
      Buffer.from('src/a'),
      Buffer.from([0xff]),
      Buffer.from('.ts\0src/a'),
      Buffer.from([0xfe]),
      Buffer.from('.ts\0src/ok.ts\0'),
    ]);
    const parsed = parseGitLsFilesZ(buffer);
    expect(parsed.paths).toEqual(['src/ok.ts']);
    expect(parsed.undecodable).toEqual(['7372632f61ff2e7473', '7372632f61fe2e7473']);
  });

  it('fails the entry point for such a tracked name even when tsc printed a replacement-character line', () => {
    const { root, git, env } = repository(['src/ok.ts']);
    // Some filesystems refuse such a name, so put it straight into the index with raw bytes.
    const blob = execFileSync('git', ['-C', root, 'hash-object', '-w', '--stdin'], { input: 'export {};\n', env })
      .toString()
      .trim();
    const entry = Buffer.concat([
      Buffer.from(`100644 ${blob}\t`),
      Buffer.from('src/bad'),
      Buffer.from([0xff]),
      Buffer.from('.ts\0'),
    ]);
    execFileSync('git', ['-C', root, 'update-index', '-z', '--add', '--index-info'], { input: entry, env });
    const listFile = join(root, 'tsc.txt');
    writeFileSync(listFile, `${root}/src/ok.ts\n${root}/src/bad\u{fffd}.ts\n`);
    const lines = [];
    const status = main(['--root', root, '--tsc-list', listFile], { log: () => {}, error: (line) => lines.push(line) });
    expect(status).toBe(1);
    expect(lines.join('\n')).toMatch(/not valid UTF-8/);
  });
});

describe('comparing exact repo-relative paths', () => {
  const root = '/work/repo';
  const check = (tracked, listed, options) => {
    const { included } = parseTscList(listed, root, options);
    return compareInventory({ tracked, included });
  };

  it('covers ASCII, spaces and non-ASCII paths', () => {
    const names = ['src/a.ts', 'src/with space.tsx', 'src/café.ts', 'src/日本.ts'];
    expect(check(names, tscLines(root, names))).toEqual({ uncovered: [], unsupported: [] });
  });

  it('does not fold Unicode: a path that only looks the same stays missing', () => {
    const composed = 'src/caf\u00e9.ts';
    const decomposed = 'src/cafe\u0301.ts';
    expect(check([composed], tscLines(root, [decomposed])).uncovered).toEqual([composed]);
    expect(check([decomposed], tscLines(root, [composed])).uncovered).toEqual([decomposed]);
  });

  it('does not fold case or trim', () => {
    expect(check(['src/A.ts'], tscLines(root, ['src/a.ts'])).uncovered).toEqual(['src/A.ts']);
    expect(check(['src/a.ts'], tscLines(root, ['src/a.ts '])).uncovered).toEqual(['src/a.ts']);
  });

  it('still fails a tracked file that no project includes', () => {
    expect(check(['src/a.ts', 'src/excluded.ts'], tscLines(root, ['src/a.ts'])).uncovered).toEqual(['src/excluded.ts']);
  });

  it('cannot be satisfied by a dependency, a file outside the repo, or a sibling directory that shares the prefix', () => {
    const listed = [
      '/work/repo/node_modules/pkg/src/a.ts',
      '/work/repo/node_modules/src/a.ts',
      '/elsewhere/src/a.ts',
      '/work/repo2/src/a.ts',
      '/work/repo-other/src/a.ts',
    ].join('\n');
    const parsed = parseTscList(listed, root);
    expect(parsed.included.size).toBe(0);
    expect(parsed.outside).toContain('/elsewhere/src/a.ts');
    expect(parsed.outside).toContain('/work/repo2/src/a.ts');
    expect(compareInventory({ tracked: ['src/a.ts'], included: parsed.included }).uncovered).toEqual(['src/a.ts']);
  });

  it('reads CRLF line endings, and only one trailing carriage return', () => {
    expect(check(['src/a.ts', 'src/b.ts'], '/work/repo/src/a.ts\r\n/work/repo/src/b.ts\r\n').uncovered).toEqual([]);
    expect(check(['src/a.ts'], '/work/repo/src/a.ts\r\r\n').uncovered).toEqual(['src/a.ts']);
  });

  it('treats a backslash as an ordinary character on posix and as a separator in windows mode', () => {
    expect(check(['src/a\\b.ts'], tscLines(root, ['src/a\\b.ts'])).uncovered).toEqual([]);
    expect(check(['src/a/b.ts'], tscLines(root, ['src/a\\b.ts'])).uncovered).toEqual(['src/a/b.ts']);
    const windowsList = 'C:/work/repo/src/a/b.ts\r\n';
    const included = parseTscList(windowsList, 'c:\\work\\repo', { pathMode: 'windows' }).included;
    expect(compareInventory({ tracked: ['src/a/b.ts'], included }).uncovered).toEqual([]);
    // The case folding stops at the root: the part after it is exact even on Windows.
    expect(compareInventory({ tracked: ['src/A/b.ts'], included }).uncovered).toEqual(['src/A/b.ts']);
    const upper = parseTscList('C:/work/repo/src/A/B.ts\n', 'C:/work/repo', { pathMode: 'windows' }).included;
    expect(compareInventory({ tracked: ['src/a/b.ts'], included: upper }).uncovered).toEqual(['src/a/b.ts']);
  });

  it('reports a path with a newline or carriage return as unsupported, never as covered', () => {
    const result = check(
      ['src/new\nline.ts', 'src/cr\r.ts', 'src/a.ts'],
      tscLines(root, ['src/a.ts', 'src/new', 'line.ts'])
    );
    expect(result.uncovered).toEqual([]);
    expect(result.unsupported.map((entry) => entry.path)).toEqual(['src/new\nline.ts', 'src/cr\r.ts']);
    expect(result.unsupported[0].reason).toMatch(/newline/);
  });

  it('has nothing to say for no tracked files', () => {
    expect(check([], '')).toEqual({ uncovered: [], unsupported: [] });
  });
});

describe('dependency paths under node_modules', () => {
  const root = '/work/repo';
  const parse = (lines, options) => parseTscList(lines.join('\n') + '\n', root, options);

  it('documents dropping, not returning, dependency lines, and the code agrees', () => {
    const source = readFileSync(SCRIPT, 'utf8');
    expect(source).not.toMatch(/returned separately/);
    expect(source).toMatch(/dropped/);
    const parsed = parse(['/work/repo/node_modules/pkg/index.d.ts', '/work/repo/src/a.ts']);
    expect([...parsed.included]).toEqual(['src/a.ts']);
    expect(parsed.outside).toEqual([]);
  });

  it('drops a node_modules path and a nested node_modules path', () => {
    const parsed = parse([
      '/work/repo/node_modules/pkg/a.ts',
      '/work/repo/packages/app/node_modules/pkg/a.ts',
      '/work/repo/node_modules/a/node_modules/b/a.ts',
      '/work/repo/src/a.ts',
    ]);
    expect([...parsed.included]).toEqual(['src/a.ts']);
    expect(parsed.outside).toEqual([]);
  });

  it('keeps a path that contains the text node_modules but not as a directory segment', () => {
    const names = ['my_node_modules_x/a.ts', 'src/node_modules_x/a.ts', 'src/x_node_modules/a.ts', 'src/node_modules'];
    expect([...parse(names.map((name) => `${root}/${name}`)).included]).toEqual(names);
    expect(isDependencyPath('my_node_modules_x/a.ts')).toBe(false);
    expect(isDependencyPath('a/node_modules/b.ts')).toBe(true);
    expect(isDependencyPath('node_modules/b.ts')).toBe(true);
    expect(isDependencyPath('a/node_modules')).toBe(false);
  });

  it('drops dependency paths written with Windows separators only in windows mode', () => {
    const lines = ['C:\\work\\repo\\node_modules\\pkg\\a.ts', 'C:/work/repo/src/a.ts', 'C:\\work\\repo\\src\\b.ts'];
    const windows = parseTscList(lines.join('\r\n') + '\r\n', 'C:\\work\\repo', { pathMode: 'windows' });
    expect([...windows.included]).toEqual(['src/a.ts', 'src/b.ts']);
    expect(windows.outside).toEqual([]);
    const posix = parseTscList('/work/repo/node_modules\\pkg\\a.ts\n', root);
    expect([...posix.included]).toEqual(['node_modules\\pkg\\a.ts']);
  });

  it('ignores blank and diagnostic-looking lines without treating them as files', () => {
    const parsed = parse(['', '   ', 'error TS2307: Cannot find module', '/work/repo/src/a.ts', '']);
    expect([...parsed.included]).toEqual(['src/a.ts']);
    expect(parsed.outside).toEqual(['   ', 'error TS2307: Cannot find module']);
  });

  it('keeps a symlinked workspace package, whose real path is not under node_modules', () => {
    const base = mkdtempSync(join(tmpdir(), 'ts-inventory-link-'));
    directories.push(base);
    const repo = join(base, 'repo');
    mkdirSync(join(repo, 'packages', 'pkg', 'src'), { recursive: true });
    mkdirSync(join(repo, 'node_modules'));
    writeFileSync(join(repo, 'packages', 'pkg', 'src', 'a.ts'), 'export {};\n');
    try {
      symlinkSync(join(repo, 'packages', 'pkg'), join(repo, 'node_modules', 'pkg'), 'junction');
    } catch (cause) {
      if (process.platform === 'win32') return; // creating a link may need a privilege there
      throw cause;
    }
    const printed = realpathSync(join(repo, 'node_modules', 'pkg', 'src', 'a.ts')).replace(/\\/g, '/');
    const repoPath = realpathSync(repo).replace(/\\/g, '/');
    expect(printed).toBe(`${repoPath}/packages/pkg/src/a.ts`);
    const parsed = parseTscList(`${printed}\n`, repoPath);
    expect([...parsed.included]).toEqual(['packages/pkg/src/a.ts']);
    // A workspace outside the root is reported, not dropped; a real dependency outside the root is not.
    const external = parseTscList('/elsewhere/pkg/src/a.ts\n/elsewhere/node_modules/dep/a.ts\n', repoPath);
    expect(external.outside).toEqual(['/elsewhere/pkg/src/a.ts', '/elsewhere/node_modules/dep/a.ts']);
    const lines = [];
    const listFile = join(base, 'tsc.txt');
    writeFileSync(listFile, '/elsewhere/pkg/src/a.ts\n/elsewhere/node_modules/dep/a.ts\n');
    main(['--root', repo, '--tsc-list', listFile], {
      log: () => {},
      error: (line) => lines.push(line),
      readTracked: () => ({ paths: [], undecodable: [] }),
    });
    expect(lines).toEqual(['!UNPREFIXED /elsewhere/pkg/src/a.ts']);
  });

  it('keeps a tracked file uncovered when tsc printed it only through a node_modules link', () => {
    const parsed = parse(['/work/repo/node_modules/pkg/src/a.ts']);
    expect(compareInventory({ tracked: ['packages/pkg/src/a.ts'], included: parsed.included }).uncovered).toEqual([
      'packages/pkg/src/a.ts',
    ]);
  });
});

describe('against a real repository and the old pipeline', () => {
  const names = ['src/a.ts', 'src/café.ts', 'src/with space.tsx', 'e2e/日本語.ts'];

  it('shows the old display-text comparison rejecting a non-ASCII path that tsc includes, and the helper accepting it', () => {
    const { root, git } = repository(names);
    const included = new Set(parseTscList(tscLines(root, names), root).included);
    // The old step: `comm -23 <(git ls-files '*.ts' '*.tsx' | sort -u) included`.
    const display = git('ls-files', '*.ts', '*.tsx').toString('utf8').split('\n').filter(Boolean);
    const oldUncovered = display.filter((line) => !included.has(line));
    expect(oldUncovered.length).toBeGreaterThan(0);
    expect(oldUncovered.some((line) => line.startsWith('"') && line.includes('\\303'))).toBe(true);
    // The helper, through its real entry point.
    const listFile = join(root, 'tsc.txt');
    writeFileSync(listFile, tscLines(root, names));
    const run = spawnSync(process.execPath, [SCRIPT, '--root', root, '--tsc-list', listFile], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toMatch(/All 4 tracked TypeScript files/);
  });

  it('fails the entry point for an excluded file, naming it exactly', () => {
    const { root } = repository(names);
    const listFile = join(root, 'tsc.txt');
    writeFileSync(
      listFile,
      tscLines(
        root,
        names.filter((name) => name !== 'src/café.ts')
      )
    );
    const run = spawnSync(process.execPath, [SCRIPT, '--root', root, '--tsc-list', listFile], { encoding: 'utf8' });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('src/café.ts');
    expect(run.stderr).not.toContain('src/a.ts\n');
  });

  // Windows cannot create a file whose name holds a newline (writing it fails with ENOENT), so this real-repository
  // case runs where the working tree can hold the name. The same refusal runs on every platform, from the bytes Git
  // would print, in the describe block after this one.
  it.skipIf(process.platform === 'win32')(
    'refuses a tracked path with a newline with a specific diagnostic and a failing status',
    () => {
      const { root } = repository(['src/a.ts', 'src/new\nline.ts']);
      const listFile = join(root, 'tsc.txt');
      writeFileSync(listFile, tscLines(root, ['src/a.ts', 'src/new', 'line.ts']));
      const lines = [];
      const status = main(['--root', root, '--tsc-list', listFile], {
        log: () => {},
        error: (line) => lines.push(line),
      });
      expect(status).toBe(1);
      expect(lines.join('\n')).toMatch(/cannot verify/);
      expect(lines.join('\n')).toContain(JSON.stringify('src/new\nline.ts'));
    }
  );

  it('fails with usage when arguments are missing', () => {
    const lines = [];
    expect(main([], { error: (line) => lines.push(line) })).toBe(2);
    expect(lines[0]).toMatch(/usage/);
  });
});

describe('a tracked path with a newline, on every platform', () => {
  // The bytes `git ls-files -z` prints, read through the real parser, so no file name has to exist on disk.
  const readerOf = (names) => () => parseGitLsFilesZ(Buffer.from(names.map((name) => `${name}\0`).join(''), 'utf8'));
  const included = ['src/a.ts', 'src/café.ts', 'src/with space.tsx'];
  const withNewline = [...included, 'src/new\nline.ts'];

  function run(trackedNames, listedNames) {
    const root = mkdtempSync(join(tmpdir(), 'ts-inventory-synthetic-'));
    directories.push(root);
    const listFile = join(root, 'tsc.txt');
    writeFileSync(listFile, tscLines(root, listedNames));
    const lines = [];
    const status = main(['--root', root, '--tsc-list', listFile], {
      log: (line) => lines.push(line),
      error: (line) => lines.push(line),
      readTracked: readerOf(trackedNames),
    });
    return { status, output: lines.join('\n') };
  }

  it('refuses it with a specific diagnostic and a failing status, and keeps the Unicode and space controls quiet', () => {
    // tsc prints the one tracked name as two lines, which is exactly why it cannot be proved covered.
    const { status, output } = run(withNewline, [...included, 'src/new', 'line.ts']);
    expect(status).toBe(1);
    expect(output).toMatch(/cannot verify/);
    expect(output).toContain(JSON.stringify('src/new\nline.ts'));
    expect(output).toMatch(/newline/);
    expect(output).not.toContain('café');
    expect(output).not.toContain('with space');
  });

  it('still reports an excluded file next to it, so the refusal does not hide a real gap', () => {
    const { status, output } = run(withNewline, ['src/a.ts', 'src/with space.tsx', 'src/new', 'line.ts']);
    expect(status).toBe(1);
    expect(output).toContain(JSON.stringify('src/new\nline.ts'));
    expect(output).toContain('Tracked TypeScript files that no tsconfig project includes:');
    expect(output).toContain('src/café.ts');
  });

  it('passes the same repository once the newline name is gone (native control)', () => {
    const { status, output } = run(included, included);
    expect(status).toBe(0);
    expect(output).toMatch(/All 3 tracked TypeScript files/);
  });

  it('is refused for a carriage return too, never read as covered', () => {
    const { status, output } = run(['src/a.ts', 'src/cr\r.ts'], ['src/a.ts', 'src/cr']);
    expect(status).toBe(1);
    expect(output).toContain(JSON.stringify('src/cr\r.ts'));
  });
});
