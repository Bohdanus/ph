import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { freezeCheckout, thawCheckout } from '../lib/landing/converge.mjs';
import { run } from '../repo-state-gate.mjs';

const script = fileURLToPath(new URL('../repo-state-gate.mjs', import.meta.url));

function withFleet(test) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ph-directed-landing-')));
  const main = join(root, 'main');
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
    const cli = (extra = [], cwd = source) =>
      spawnSync(
        process.execPath,
        [script, '--for-landing', 'task/source', '--source-worktree', source, '--json', ...extra],
        {
          cwd,
          env,
          encoding: 'utf8',
          timeout: 30_000,
          killSignal: 'SIGKILL',
        }
      );
    const direct = (
      overrides = {},
      scan = () => {
        throw new Error('global scanner must not be called');
      }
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
      expect(report.landing.blockers[0].path).toBe(source);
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
      expect(report.findings.some((finding) => finding.path === source && finding.unmerged.includes('file.txt'))).toBe(
        true
      );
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
});
