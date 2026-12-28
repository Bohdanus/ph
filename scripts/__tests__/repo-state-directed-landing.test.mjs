import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { freezeCheckout, thawCheckout } from '../lib/landing/converge.mjs';
import { run } from '../repo-state-gate.mjs';

vi.setConfig({ testTimeout: 30_000 });

const script = resolve('scripts/repo-state-gate.mjs');

// Windows does not keep a trailing space in a directory name, so there the whitespace is at the front only.
const SPACED = process.platform === 'win32' ? ' spaced' : ' spaced ';
const SPACED_MAIN = process.platform === 'win32' ? ' main' : ' main ';

function withFleet(test, { mainName = 'main' } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ph-directed-landing-')));
  const main = join(root, mainName);
  const source = join(root, 'source');
  const unrelated = join(root, 'unrelated');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    GIT_CONFIG_GLOBAL: join(root, 'empty-global-config'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const git = (cwd, ...args) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  let mainGitDir;
  let frozen = false;
  try {
    git(root, 'init', '-q', '-b', 'main', main);
    git(main, 'config', 'user.name', 'Fixture');
    git(main, 'config', 'user.email', 'fixture@example.invalid');
    git(main, 'config', 'core.hooksPath', join(root, 'unused-hooks'));
    writeFileSync(join(main, 'file.txt'), 'base\n');
    git(main, 'add', 'file.txt');
    git(main, 'commit', '-qm', 'base');
    git(main, 'worktree', 'add', '-q', '-b', 'task/source', source);
    git(main, 'worktree', 'add', '-q', '--detach', unrelated);
    mainGitDir = git(main, 'rev-parse', '--absolute-git-dir');
    const sourceGitDir = git(source, 'rev-parse', '--absolute-git-dir');
    const unrelatedGitDir = git(unrelated, 'rev-parse', '--absolute-git-dir');
    const mainIdentity = 'fixture-main-identity';
    git(main, 'config', 'ph.mainWorktreePath', main);
    git(main, 'config', 'ph.mainWorktreeGitDir', mainGitDir);
    git(main, 'config', 'ph.mainWorktreeIdentity', mainIdentity);
    writeFileSync(join(mainGitDir, 'kilo-main-worktree-identity'), mainIdentity);
    freezeCheckout({ cwd: main, gitDir: mainGitDir, env });
    frozen = true;
    const thaw = () => {
      thawCheckout({ cwd: main, gitDir: mainGitDir, env });
      frozen = false;
    };
    const cli = (extra = [], cwd = source, inherited = {}) =>
      spawnSync(
        process.execPath,
        [script, '--for-landing', 'task/source', '--source-worktree', source, '--json', ...extra],
        {
          cwd,
          env: { ...env, ...inherited },
          encoding: 'utf8',
          timeout: 30_000,
          killSignal: 'SIGKILL',
        }
      );
    const direct = (
      overrides = {},
      scan = () => {
        throw new Error('global scanner must not be called');
      },
      inherited = undefined
    ) => {
      let output = '';
      const previousExit = process.exitCode;
      try {
        const result = run({
          cwd: source,
          json: true,
          out: {
            write: (text) => {
              output += text;
            },
          },
          err: { write: () => {} },
          landing: {
            sourceBranch: 'task/source',
            sourceWorktree: source,
            mainPath: main,
            mainGitDir,
            mainIdentity,
            ...overrides,
          },
          scan,
          ...(inherited ? { env: inherited } : {}),
        });
        return { result, json: JSON.parse(output) };
      } finally {
        process.exitCode = previousExit;
      }
    };
    test({ root, main, source, unrelated, mainGitDir, sourceGitDir, unrelatedGitDir, git, cli, direct, thaw, env });
  } finally {
    if (frozen) thawCheckout({ cwd: main, gitDir: mainGitDir, env });
    rmSync(root, { recursive: true, force: true });
  }
}

describe('explicit selected-path landing preflight', () => {
  it('does not need the global scanner and leaves a malformed unrelated checkout untouched', () => {
    withFleet(({ mainGitDir, sourceGitDir, unrelatedGitDir, direct, cli }) => {
      const badBacklink = join(unrelatedGitDir, 'gitdir');
      writeFileSync(badBacklink, 'not a valid worktree backlink\n');
      const mainIndex = readFileSync(join(mainGitDir, 'index'));
      const sourceIndex = readFileSync(join(sourceGitDir, 'index'));
      const r = direct();
      expect(r.result.code).toBe(0);
      expect(r.json.coverage).toBe('selected-only');
      expect(r.json.scanned).toBe(2);
      expect(r.json.landing.ready).toBe(true);
      const child = cli();
      expect(child.status, child.stderr).toBe(0);
      expect(JSON.parse(child.stdout).coverage).toBe('selected-only');
      expect(readFileSync(join(mainGitDir, 'index'))).toEqual(mainIndex);
      expect(readFileSync(join(sourceGitDir, 'index'))).toEqual(sourceIndex);
      expect(readFileSync(badBacklink, 'utf8')).toBe('not a valid worktree backlink\n');
    });
  });

  it('refuses the selected source operation and does not change it', () => {
    withFleet(({ source, sourceGitDir, git, cli }) => {
      const marker = join(sourceGitDir, 'MERGE_HEAD');
      const value = git(source, 'rev-parse', 'HEAD') + '\n';
      writeFileSync(marker, value);
      const child = cli();
      expect(child.status).toBe(1);
      const report = JSON.parse(child.stdout);
      expect(report.landing.ready).toBe(false);
      expect(realpathSync.native(report.landing.blockers[0].path)).toBe(realpathSync.native(source));
      expect(readFileSync(marker, 'utf8')).toBe(value);
    });
  });

  it('refuses unmerged index entries even without an operation marker', () => {
    withFleet(({ source, git, direct, env, sourceGitDir }) => {
      const oid = git(source, 'rev-parse', 'HEAD:file.txt');
      const zero = '0'.repeat(oid.length);
      const input = `0 ${zero}\tfile.txt\n100644 ${oid} 2\tfile.txt\n100644 ${oid} 3\tfile.txt\n`;
      // Use the fixture's Git routing, not anything inherited by a hook.
      const update = spawnSync('git', ['update-index', '--index-info'], { cwd: source, env, input, encoding: 'utf8' });
      expect(update.status, update.stderr).toBe(0);
      expect(git(source, 'ls-files', '--unmerged')).toContain('file.txt');
      const index = readFileSync(join(sourceGitDir, 'index'));
      const report = direct().json;
      expect(readFileSync(join(sourceGitDir, 'index'))).toEqual(index);
      expect(report.landing.ready).toBe(false);
      const unmerged = report.findings.filter((finding) => finding.unmerged.includes('file.txt'));
      expect(unmerged).toHaveLength(1);
      expect(realpathSync.native(unmerged[0].path)).toBe(realpathSync.native(source));
    });
  });

  it('refuses wrong source identity, a nested/foreign path and a detached candidate', () => {
    withFleet(({ root, source, git, direct }) => {
      expect(direct({ sourceBranch: 'task/wrong' }).result.code).toBe(1);
      mkdirSync(join(source, 'nested'));
      expect(direct({ sourceWorktree: join(source, 'nested') }).result.code).toBe(1);
      const foreign = join(root, 'foreign');
      git(root, 'init', '-q', '-b', 'task/source', foreign);
      expect(direct({ sourceWorktree: foreign }).result.code).toBe(1);
      git(source, 'switch', '-q', '--detach');
      expect(direct().result.code).toBe(1);
    });
  });

  it('refuses a copied .git pointer whose private backlink belongs to another root', () => {
    withFleet(({ root, source, sourceGitDir, git, direct }) => {
      const wrongRoot = join(root, 'misdirected');
      mkdirSync(wrongRoot);
      writeFileSync(join(wrongRoot, '.git'), readFileSync(join(source, '.git')));
      expect(git(wrongRoot, 'rev-parse', '--absolute-git-dir')).toBe(sourceGitDir);
      const result = direct({ sourceWorktree: wrongRoot });
      expect(result.result.code).toBe(1);
      expect(result.json.detail).toContain('backlink does not identify');
    });
  });

  it('refuses a missing selected index and a changed designated-main registration', () => {
    withFleet(({ main, sourceGitDir, git, cli, direct }) => {
      expect(direct({ mainIdentity: 'different-receipt' }).result.code).toBe(1);
      const index = join(sourceGitDir, 'index');
      const original = readFileSync(index);
      rmSync(index);
      expect(cli().status).toBe(1);
      writeFileSync(index, original);
      git(main, 'config', 'ph.mainWorktreeIdentity', 'not-the-marker');
      const child = cli();
      expect(child.status).toBe(1);
      expect(JSON.parse(child.stdout).reason).toBe('selected main registration unavailable');
    });
  });

  it('refuses a dirty designated main and keeps the global diagnostic strict', () => {
    withFleet(({ main, direct, cli, thaw }) => {
      thaw();
      writeFileSync(join(main, 'file.txt'), 'unpublished main edit\n');
      const child = cli();
      expect(child.status).toBe(1);
      expect(JSON.parse(child.stdout).landing.blockers.some((item) => item.name === 'main-checkout-dirty')).toBe(true);
      const failure = () => ({ ok: false, reason: 'roster unavailable', detail: 'test', worktrees: [] });
      const global = direct({ sourceWorktree: undefined }, failure);
      expect(global.result.code).toBe(1);
      expect(global.json.ok).toBe(false);
      expect(global.json.coverage).toBeUndefined();
      expect(readFileSync(join(main, 'file.txt'), 'utf8')).toBe('unpublished main edit\n');
    });
  });

  // PEWORK-1583: an inherited routing variable made a checkout with unresolved entries report ready.
  describe('with Git routing variables inherited from the caller', () => {
    const unmergeSource = (source, git, env) => {
      const oid = git(source, 'rev-parse', 'HEAD:file.txt');
      const zero = '0'.repeat(oid.length);
      const input = `0 ${zero}\tfile.txt\n100644 ${oid} 2\tfile.txt\n100644 ${oid} 3\tfile.txt\n`;
      const update = spawnSync('git', ['update-index', '--index-info'], { cwd: source, env, input, encoding: 'utf8' });
      expect(update.status, update.stderr).toBe(0);
    };

    it('does not let another checkout’s index stand in for the selected one', () => {
      withFleet(({ source, unrelatedGitDir, sourceGitDir, git, env, cli }) => {
        unmergeSource(source, git, env);
        const index = readFileSync(join(sourceGitDir, 'index'));
        const alternate = join(unrelatedGitDir, 'index');
        const alternateBytes = readFileSync(alternate);

        const plain = cli();
        expect(plain.status).toBe(1);
        expect(JSON.parse(plain.stdout).landing.ready).toBe(false);

        const redirected = cli([], source, { GIT_INDEX_FILE: alternate });
        expect(redirected.status).toBe(1);
        const report = JSON.parse(redirected.stdout);
        expect(report.ok).toBe(false);
        expect(report.reason).toBe('inherited Git routing environment');
        expect(report.detail).toContain('GIT_INDEX_FILE');
        expect(report.landing?.ready).not.toBe(true);
        expect(readFileSync(join(sourceGitDir, 'index'))).toEqual(index);
        expect(readFileSync(alternate)).toEqual(alternateBytes);
      });
    });

    it.each([
      'GIT_DIR',
      'GIT_WORK_TREE',
      'GIT_COMMON_DIR',
      'GIT_INDEX_FILE',
      'GIT_OBJECT_DIRECTORY',
      'GIT_ALTERNATE_OBJECT_DIRECTORIES',
      'GIT_NAMESPACE',
      'GIT_QUARANTINE_PATH',
      'GIT_SHALLOW_FILE',
      'GIT_REPLACE_REF_BASE',
      'GIT_PREFIX',
      'GIT_CONFIG',
      'GIT_CONFIG_PARAMETERS',
      'GIT_CONFIG_COUNT',
      'GIT_CONFIG_KEY_0',
      'GIT_CONFIG_VALUE_0',
      // Windows reads variable names without regard to case.
      'git_index_file',
    ])('refuses %s even on a clean selected pair, and names it', (name) => {
      withFleet(({ unrelatedGitDir, cli }) => {
        const child = cli([], undefined, { [name]: join(unrelatedGitDir, 'elsewhere') });
        expect(child.status).toBe(1);
        const report = JSON.parse(child.stdout);
        expect(report.coverage).toBe('selected-only');
        expect(report.reason).toBe('inherited Git routing environment');
        expect(report.detail).toContain(name);
      });
    });

    it('is not bothered by variables that do not route Git, and the global report is not affected', () => {
      withFleet(({ cli, direct }) => {
        const child = cli([], undefined, { GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'Someone', GIT_EDITOR: 'true' });
        expect(child.status, child.stderr).toBe(0);
        expect(JSON.parse(child.stdout).landing.ready).toBe(true);
        // The report that enumerates the roster is not the selected-path one: it ignores the variable.
        const global = direct({ sourceWorktree: undefined }, () => ({ ok: true, worktrees: [] }), {
          GIT_INDEX_FILE: '/nonexistent/index',
        });
        expect(global.json.reason).toBeUndefined();
      });
    });
  });

  it('keeps leading and trailing whitespace in the selected worktree path', () => {
    withFleet(({ root, main, git, direct }) => {
      const spaced = join(root, SPACED);
      git(main, 'worktree', 'add', '-q', '-b', 'task/spaced', spaced);
      const report = direct({ sourceBranch: 'task/spaced', sourceWorktree: spaced });
      expect(report.result.code, JSON.stringify(report.json)).toBe(0);
      expect(report.json.landing.ready).toBe(true);
      // A different directory that differs only by that whitespace is not the selected one.
      const plain = join(root, 'spaced');
      mkdirSync(plain);
      writeFileSync(join(plain, '.git'), readFileSync(join(spaced, '.git')));
      const impostor = direct({ sourceBranch: 'task/spaced', sourceWorktree: plain });
      expect(impostor.result.code).toBe(1);
    });
  });

  describe('with the designated main registered under a name that has whitespace around it', () => {
    const mainName = SPACED_MAIN;

    it('reads the registered path byte for byte, and the report names the real checkout', () => {
      withFleet(
        ({ main, mainGitDir, cli }) => {
          // The registered path must preserve the checkout name and its whitespace byte for byte.
          const raw = spawnSync('git', ['config', '--null', '--local', '--path', '--get', 'ph.mainWorktreePath'], {
            cwd: main,
            encoding: 'utf8',
          });
          expect(raw.stdout).toBe(`${main}\0`);
          expect(basename(main)).not.toBe(basename(main).trim());
          const child = cli();
          expect(child.status, child.stderr).toBe(0);
          const report = JSON.parse(child.stdout);
          expect(report.landing.ready).toBe(true);
          expect(realpathSync.native(report.landing.mainPath)).toBe(realpathSync.native(main));
          expect(realpathSync.native(mainGitDir)).toBe(realpathSync.native(join(main, '.git')));
        },
        { mainName }
      );
    });

    it('does not take a plain neighbour for the registered main, and leaves both bytes alone', () => {
      withFleet(
        ({ root, main, mainGitDir, cli }) => {
          const plain = join(root, 'main');
          mkdirSync(plain);
          writeFileSync(join(plain, 'neighbour.txt'), 'not the registered checkout\n');
          const mainIndex = readFileSync(join(mainGitDir, 'index'));
          const child = cli();
          expect(child.status, child.stderr).toBe(0);
          const { landing } = JSON.parse(child.stdout);
          expect(landing.ready).toBe(true);
          expect(readFileSync(join(mainGitDir, 'index'))).toEqual(mainIndex);
          expect(readFileSync(join(plain, 'neighbour.txt'), 'utf8')).toBe('not the registered checkout\n');
          const reportedMain = realpathSync.native(landing.mainPath);
          expect(reportedMain).toBe(realpathSync.native(main));
          expect(reportedMain).not.toBe(realpathSync.native(plain));
        },
        { mainName }
      );
    });
  });

  it('says which selected-path condition refused, for each condition', () => {
    withFleet(({ root, main, source, sourceGitDir, mainGitDir, git, direct }) => {
      const detail = (overrides) => {
        const report = direct(overrides);
        expect(report.result.code).toBe(1);
        return report.json.detail ?? JSON.stringify(report.json);
      };
      expect(detail({ sourceBranch: 'main' })).toContain('source branch must be non-main');
      expect(detail({ sourceBranch: '' })).toContain('source branch must be non-main');
      expect(detail({ sourceWorktree: 'relative-source' })).toContain('must be absolute');
      const notARepository = join(root, 'not-a-repository');
      mkdirSync(notARepository);
      expect(detail({ sourceWorktree: notARepository })).toContain('selected checkout git rev-parse failed');
      expect(detail({ mainGitDir: join(root, 'another-private-dir') })).toContain('private Git directory changed');

      // A linked worktree of a different repository, on the same branch name, with a valid backlink of its own.
      const foreignMain = join(root, 'foreign-main');
      git(root, 'init', '-q', '-b', 'main', foreignMain);
      git(foreignMain, 'config', 'user.name', 'Fixture');
      git(foreignMain, 'config', 'user.email', 'fixture@example.invalid');
      writeFileSync(join(foreignMain, 'file.txt'), 'foreign\n');
      git(foreignMain, 'add', 'file.txt');
      git(foreignMain, 'commit', '-qm', 'foreign');
      const foreign = join(root, 'foreign-source');
      git(foreignMain, 'worktree', 'add', '-q', '-b', 'task/source', foreign);
      expect(detail({ sourceWorktree: foreign })).toContain('another repository');

      // A marker that is not a file.
      const marker = join(sourceGitDir, 'MERGE_HEAD');
      mkdirSync(marker);
      expect(detail({})).toContain('not the expected file or directory');
      rmSync(marker, { recursive: true });
      expect(direct().result.code).toBe(0);

      // A branch whose commit cannot be read must not clear.
      const ref = join(mainGitDir, 'refs', 'heads', 'task', 'source');
      const tip = readFileSync(ref, 'utf8');
      writeFileSync(ref, 'a'.repeat(tip.trim().length) + '\n');
      expect(detail({})).toContain('selected checkout git rev-parse failed');
      writeFileSync(ref, tip);
      expect(direct().result.code, `${main} ${source}`).toBe(0);
    });
  });

  it('refuses a backlink with anything after its one line-feed terminator', () => {
    withFleet(({ sourceGitDir, direct }) => {
      const backlink = join(sourceGitDir, 'gitdir');
      const original = readFileSync(backlink, 'utf8');
      expect(original.endsWith('/.git\n')).toBe(true);
      const bare = original.slice(0, -1);
      for (const tail of ['\n\n', ' \n', '\r\n', ' ']) {
        writeFileSync(backlink, bare + tail);
        expect(direct().result.code, JSON.stringify(tail)).toBe(1);
      }
      writeFileSync(backlink, original);
      expect(direct().result.code).toBe(0);
    });
  });

  it('refuses a backlink that is not a small regular file without reading it', () => {
    withFleet(({ source, sourceGitDir, direct }) => {
      const backlink = join(sourceGitDir, 'gitdir');
      const original = readFileSync(backlink);
      rmSync(backlink);
      mkdirSync(backlink);
      expect(direct().result.code).toBe(1);
      rmSync(backlink, { recursive: true });
      writeFileSync(backlink, Buffer.concat([original, Buffer.alloc(16 * 1024, 'x')]));
      const oversized = direct();
      expect(oversized.result.code).toBe(1);
      expect(oversized.json.detail).toContain('backlink is invalid');
      writeFileSync(backlink, original);
      expect(direct().result.code, source).toBe(0);
    });
  });
});
