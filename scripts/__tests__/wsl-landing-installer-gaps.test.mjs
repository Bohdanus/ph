// Review follow-up for the WSL landing and registration preflight (PEWORK-1501): what the landing command and the hook
// installer hand to the helper, run from a copy of the scripts whose helper records how it is called.
//   - the landing command asks for the directory it was started in, without the roster, before anything else;
//   - the installer asks about the saved path and then the saved Git directory, for a forced duplicate of main and for a
//     detached main alike;
//   - the installer checks the siblings in a step of its own, and only a landing that sets the refresh switch to "1" may
//     go on without them.
//
// Review mutant ids killed: R9 R10 M21 M23 M40 M42 M43 M46.
// Deterministic: fixed fixtures, no clock, no randomness. Git and the copied scripts run only inside unique OS temporary
// directories that are removed afterwards; the landing command runs with an empty PATH. Skipped on Windows, where this
// check never runs.

import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Every case starts a Node process; under a loaded machine that is spawn cost, not computation.
vi.setConfig({ testTimeout: 30_000 });

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'CI']) delete env[name];

let root;
let counter = 0;
const git = (repo, ...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
const configured = (repo, key) => {
  try {
    return git(repo, 'config', '--local', '--get', key);
  } catch {
    return null;
  }
};
const save = (repo, { path, gitDir, identity }) => {
  git(repo, 'config', '--local', 'ph.mainWorktreePath', path);
  git(repo, 'config', '--local', 'ph.mainWorktreeGitDir', gitDir);
  git(repo, 'config', '--local', 'ph.mainWorktreeIdentity', identity);
};

const STAND_IN = `
import { appendFileSync } from 'node:fs';
export * from './wsl-real.mjs';
const log = (name, args) => process.env.WSL_STAND_IN_LOG && appendFileSync(process.env.WSL_STAND_IN_LOG, JSON.stringify([name, ...args]) + '\\n');
const stop = (name) => { if ((process.env.WSL_STAND_IN_REFUSE ?? '').split(',').includes(name)) throw new Error('stand-in refuses ' + name); };
export function assertNativeWslCheckout(...args) { log('checkout', args); stop('checkout'); }
export function assertNativeWslRoster(...args) { log('roster', args); stop('roster'); }
export function assertNativeWslDesignation(...args) { log('designation', args); stop('designation'); }
`;

describe.skipIf(process.platform === 'win32')(
  'what the landing command and the hook installer ask of the helper',
  () => {
    let copy;

    beforeAll(() => {
      root = realpathSync(mkdtempSync(join(tmpdir(), 'wsl-asks-')));
      copy = join(root, 'copy');
      cpSync(join(import.meta.dirname, '..'), join(copy, 'scripts'), {
        recursive: true,
        filter: (source) => !source.includes('__tests__'),
      });
      writeFileSync(join(copy, 'package.json'), '{"type":"module"}');
      const lib = join(copy, 'scripts', 'lib');
      cpSync(join(lib, 'wsl-task-fleet.mjs'), join(lib, 'wsl-real.mjs'));
      writeFileSync(join(lib, 'wsl-task-fleet.mjs'), STAND_IN);
    });
    afterAll(() => rmSync(root, { recursive: true, force: true }));

    const calls = (log) =>
      existsSync(log)
        ? readFileSync(log, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [];

    const newLog = () => join(root, `log-${++counter}`);

    it('hands the landing command the directory it was started in, without the roster', () => {
      const log = newLog();
      const cwd = join(root, `start-${counter}`);
      mkdirSync(cwd, { recursive: true });
      const nothing = join(root, 'no-bin');
      const landed = spawnSync(process.execPath, [join(copy, 'scripts', 'main-landing.mjs'), 'status'], {
        cwd,
        encoding: 'utf8',
        env: { ...env, PATH: nothing, Path: nothing, WSL_STAND_IN_LOG: log, WSL_STAND_IN_REFUSE: 'checkout' },
      });

      expect(landed.status).toBe(1);
      expect(landed.stderr).toContain('stand-in refuses checkout');
      expect(calls(log)[0]).toEqual(['checkout', realpathSync(cwd), { roster: false }]);
    });

    describe('the installer', () => {
      // A repository of its own under the temporary directory; only the installer's own copy of the scripts is used.
      const install = ({ refuse: refusals = '', extra = {}, setup = () => {} }) => {
        const repo = join(root, `installed-${++counter}`);
        execFileSync('git', ['init', '-b', 'main', repo], { env });
        git(repo, 'commit', '--allow-empty', '-m', 'initial');
        setup(repo);
        const log = newLog();
        const run = spawnSync(process.execPath, [join(copy, 'scripts', 'install-git-hooks.js')], {
          cwd: repo,
          encoding: 'utf8',
          env: { ...env, WSL_STAND_IN_LOG: log, WSL_STAND_IN_REFUSE: refusals, ...extra },
        });
        return { repo, run, calls: calls(log), hook: existsSync(join(repo, '.git', 'hooks-gate', 'pre-commit')) };
      };

      it('asks the helper about the saved path and the saved Git directory, in that order, before using either', () => {
        // Two worktrees that both have main checked out leave only the saved registration to choose between them.
        const { run, calls: asked } = install({
          refuse: 'designation',
          setup: (repo) => {
            git(repo, 'worktree', 'add', '--force', join(root, `second-${counter}`), 'main');
            save(repo, { path: '/saved/main', gitDir: '/saved/main/.git', identity: 'token' });
          },
        });

        expect(run.status).not.toBe(0);
        expect(run.stderr).toContain(
          'multiple main worktrees exist but the saved designated-main identity is unavailable'
        );
        expect(asked.filter(([name]) => name === 'designation')).toEqual([
          ['designation', '/saved/main', '/saved/main/.git'],
        ]);
      });

      it('asks the helper about the saved path and the saved Git directory, in that order, when main is detached', () => {
        const { run, calls: asked } = install({
          refuse: 'designation',
          setup: (repo) => {
            git(repo, 'checkout', '--detach');
            save(repo, { path: '/saved/main', gitDir: '/saved/main/.git', identity: 'token' });
          },
        });

        expect(run.status).not.toBe(0);
        expect(run.stderr).toContain('stand-in refuses designation');
        expect(asked.filter(([name]) => name === 'designation')).toEqual([
          ['designation', '/saved/main', '/saved/main/.git'],
        ]);
      });

      it('checks the siblings in a step of its own, and refuses on one unless a landing asked only for the dispatchers', () => {
        const refused = install({ refuse: 'roster' });
        expect(refused.run.status).not.toBe(0);
        expect(refused.run.stderr).toContain('stand-in refuses roster');
        expect(refused.hook).toBe(false);

        const refreshed = install({ refuse: 'roster', extra: { KILO_MAIN_LANDING_HOOK_REFRESH: '1' } });
        expect(refreshed.run.status).toBe(0);
        expect(refreshed.run.stderr).toContain('Refreshing the hook dispatchers only.');
        expect(refreshed.hook).toBe(true);
        expect(configured(refreshed.repo, 'ph.mainWorktreePath')).toBeNull();
        // The first check was told not to look at them either, so it is the second one that was refused.
        expect(refreshed.calls[0]).toEqual(['checkout', realpathSync(refreshed.repo), { roster: false }]);
      });

      it('treats anything but "1" as no landing, so a stray 0 does not switch the roster check off', () => {
        const stray = install({ refuse: 'roster', extra: { KILO_MAIN_LANDING_HOOK_REFRESH: '0' } });
        expect(stray.run.status).not.toBe(0);
        expect(stray.hook).toBe(false);
        expect(stray.calls[0]).toEqual(['checkout', realpathSync(stray.repo), { roster: true }]);
      });
    });
  }
);
