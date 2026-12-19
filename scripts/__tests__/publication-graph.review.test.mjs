// PEWORK-1052 review additions (independent review, 19 Dec): one forged object graph per call site of publication-graph, so that a
// call site rewritten to bypass `publicationGraphEnv` fails exactly one test. Real disposable repositories, a linked worktree, two local
// bare remotes and the tracked .husky/pre-push behind a recording wrapper. Skipped on Windows like publication-batch.test.mjs (POSIX hook).
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BATCH_FILE, currentGateHash, hashDestinations } from '../lib/publication-batch.mjs';
import { createPublicationGuard } from '../lib/publication-guard.mjs';
import { stampEnvironment } from '../lib/push-gate-stamp.mjs';
import { publishMain as publishMainOnHostDisk } from '../publish-main.mjs';

vi.setConfig({ testTimeout: 90_000 });

const REPOSITORY = path.resolve(import.meta.dirname, '../..');
const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const SENTINEL = `const fs = require('node:fs');
const path = require('node:path');
fs.appendFileSync(path.join(process.env.PH_TEST_STATE, 'gate-starts'), 'x');
process.exit(0);
`;

function copyPublicationScripts(work) {
  const seen = new Set();
  function copyModule(relative) {
    const source = path.resolve(REPOSITORY, relative);
    if (seen.has(source)) return;
    seen.add(source);
    const target = path.join(work, path.relative(REPOSITORY, source));
    mkdirSync(path.dirname(target), { recursive: true });
    cpSync(source, target);
    const contents = readFileSync(source, 'utf8');
    for (const match of contents.matchAll(/\b(?:from\s*|import\s*(?:\(\s*)?)['"]([.][^'"]+)['"]/g)) {
      copyModule(path.relative(REPOSITORY, path.resolve(path.dirname(source), match[1])));
    }
  }
  for (const entry of [
    'scripts/publish-main.mjs',
    'scripts/stale-branch-files.mjs',
    'scripts/publication-push-check.mjs',
    'scripts/assert-worktree.mjs',
    'scripts/push-gate-stamp.mjs',
  ])
    copyModule(entry);
}

function createFixture({ candidate: kind = 'fast-forward' } = {}) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'ph-publication-graph-review-')));
  roots.push(root);
  const state = path.join(root, 'state');
  const home = path.join(root, 'home');
  const hooks = path.join(root, 'hooks');
  for (const dir of [state, home, hooks]) mkdirSync(dir);
  writeFileSync(path.join(home, 'gitconfig'), '[user]\n\tname = F\n\temail = f@example.invalid\n');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GIT_|PH_|CI$|GITHUB_)/.test(key)));
  Object.assign(env, {
    HOME: home,
    GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    PH_TEST_STATE: state,
    PH_PUSH_GATE_FORCE: '1',
  });
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  const origin = path.join(root, 'origin.git');
  const mirror = path.join(root, 'mirror.git');
  const work = path.join(root, 'work');
  for (const bare of [origin, mirror]) git(root, 'init', '-q', '--bare', '-b', 'main', bare);
  git(root, 'init', '-q', '-b', 'main', work);
  copyPublicationScripts(work);
  mkdirSync(path.join(work, '.husky'));
  cpSync(path.join(REPOSITORY, '.husky/pre-push'), path.join(work, '.husky/pre-push'));
  writeFileSync(path.join(work, 'gate-sentinel.cjs'), SENTINEL);
  writeFileSync(
    path.join(work, 'package.json'),
    JSON.stringify({ private: true, scripts: { 'gate:push': 'node gate-sentinel.cjs' } })
  );
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'base');
  const base = git(work, 'rev-parse', 'HEAD');
  const baseTree = git(work, 'rev-parse', 'HEAD^{tree}');
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'remote', 'add', 'mirror', mirror);
  git(work, 'push', '-q', 'origin', 'main');
  git(work, 'push', '-q', 'mirror', 'main');
  // The wrapper records the graph variables every hook child inherits, then runs the tracked hook.
  writeFileSync(
    path.join(hooks, 'pre-push'),
    `#!/bin/sh\nprintf 'NO_REPLACE=%s GRAFT_SET=%s GRAFT=[%s]\\n' "\${GIT_NO_REPLACE_OBJECTS-unset}" "\${GIT_GRAFT_FILE+yes}" "\${GIT_GRAFT_FILE}" >> "${state}/hook-env"\nexec sh -e "$(git rev-parse --show-toplevel)/.husky/pre-push" "$@"\n`
  );
  chmodSync(path.join(hooks, 'pre-push'), 0o755);
  git(work, 'config', 'core.hooksPath', hooks);
  writeFileSync(path.join(work, 'change.txt'), 'reviewed\n');
  git(work, 'add', 'change.txt');
  git(work, 'commit', '-q', '-m', 'reviewed candidate');
  const fastForward = git(work, 'rev-parse', 'HEAD');
  git(work, 'reset', '-q', '--hard', base);
  const independent = git(work, 'commit-tree', baseTree, '-m', 'independent candidate');
  const candidate = kind === 'independent' ? independent : fastForward;
  const worktree = path.join(root, 'publish');
  git(work, 'worktree', 'add', '-q', '--detach', worktree, candidate);
  const commonDir = path.join(work, '.git');
  const guard = createPublicationGuard({
    gitCommonDir: commonDir,
    env: { PH_CI_GUARD_TIMEOUT_MS: '5000', PH_CI_GUARD_POLL_MS: '5', PH_CI_GUARD_QUIET_MS: '5' },
    read: () => async () => ({ registered: true, active: [] }),
  });
  const count = (name) =>
    existsSync(path.join(state, name)) ? readFileSync(path.join(state, name), 'utf8').length : 0;
  return {
    root,
    state,
    env,
    work,
    worktree,
    origin,
    mirror,
    base,
    baseTree,
    fastForward,
    independent,
    candidate,
    commonDir,
    git,
    tip: (bare) => git(root, '--git-dir', bare, 'rev-parse', 'main'),
    gateStarts: () => count('gate-starts'),
    hookEnv: () =>
      existsSync(path.join(state, 'hook-env'))
        ? readFileSync(path.join(state, 'hook-env'), 'utf8').trim().split('\n')
        : [],
    // `victim` now reads as a child of `parent`: a forged parent link, by replacement or by a legacy graft.
    forge(kind, victim, parent) {
      if (kind === 'replace') {
        git(
          work,
          'replace',
          victim,
          git(work, 'commit-tree', baseTree, '-p', parent, '-m', `forged ${victim.slice(0, 7)}`)
        );
      } else {
        writeFileSync(path.join(commonDir, 'info/grafts'), `${victim} ${parent}\n`, { flag: 'a' });
      }
    },
    publish(sha = candidate, options = {}) {
      return publishMainOnHostDisk(sha, {
        cwd: worktree,
        env,
        ...options,
        dependencies: { guard, tmpSpace: () => ({ ok: true }), ...options.dependencies },
      });
    },
  };
}

describe.skipIf(process.platform === 'win32')('every publication call site reads the stored graph', () => {
  it.each(['replace', 'graft'])(
    'refuses a candidate whose forged parent link makes it look like a child of origin/main (%s), before any gate or push',
    async (kind) => {
      // assertAncestor(origin, candidate): without protection the independent candidate would pass as a fast-forward.
      const f = createFixture({ candidate: 'independent' });
      f.forge(kind, f.independent, f.base);
      expect(
        spawnSync('git', ['merge-base', '--is-ancestor', f.base, f.independent], { cwd: f.work, env: f.env }).status
      ).toBe(0);
      await expect(f.publish()).rejects.toThrow(/origin\/main is not an ancestor of the reviewed commit/);
      expect(f.gateStarts()).toBe(0);
      expect([f.tip(f.origin), f.tip(f.mirror)]).toEqual([f.base, f.base]);
    }
  );

  it('refuses before any push when a forged link hides mirror-only history from the mirror/origin ancestry test', async () => {
    const f = createFixture();
    const mirrorOnly = f.git(f.work, 'commit-tree', f.baseTree, '-p', f.base, '-m', 'mirror-only');
    f.git(f.work, 'push', '-q', '--no-verify', 'mirror', `${mirrorOnly}:refs/heads/main`);
    f.forge('replace', f.base, mirrorOnly); // "origin/main descends from the mirror-only commit"
    await expect(f.publish()).rejects.toThrow(
      /mirror\/main contains commits that are in neither origin\/main nor the reviewed commit/
    );
    expect(f.gateStarts()).toBe(0);
    expect(f.tip(f.origin)).toBe(f.base);
    expect(f.tip(f.mirror)).toBe(mirrorOnly);
  });

  it.each(['replace', 'graft'])(
    'does not end a delivery wait on a landing commit that only a forged graph (%s) contains',
    async (kind) => {
      const f = createFixture();
      f.forge(kind, f.base, f.independent);
      const result = await f.publish(f.fastForward, { untilDelivered: { sha: f.independent, waitSec: 1 } });
      expect(result.outcome).toBe('PUBLISHED');
      expect([f.tip(f.origin), f.tip(f.mirror)]).toEqual([f.fastForward, f.fastForward]);
      expect(f.gateStarts()).toBe(1);
    }
  );

  it("does not let a forged graph retire another candidate's unresolved proof", async () => {
    const f = createFixture();
    f.forge('replace', f.base, f.independent);
    const urls = { origin: f.origin, mirror: f.mirror };
    writeFileSync(
      path.join(f.commonDir, BATCH_FILE),
      JSON.stringify({
        version: 2,
        id: 'other-candidate',
        sha: f.independent,
        tree: f.baseTree,
        destinations: Object.fromEntries(
          ['origin', 'mirror'].map((remote) => [remote, hashDestinations([urls[remote]])])
        ),
        gateHash: currentGateHash(),
        environment: stampEnvironment(),
        tips: { origin: f.base, mirror: f.base },
        passedAtMs: Date.now(),
        publisherPid: process.pid,
        ciReady: true,
        legs: { origin: { state: 'unknown' }, mirror: { state: 'pending' } },
      })
    );
    const result = await f.publish();
    expect(result).toMatchObject({ outcome: 'DEFERRED', disposition: 'UNKNOWN' });
    expect(result.reason).toMatch(/another candidate has an unresolved publication proof/);
    expect(f.gateStarts()).toBe(0);
    expect(JSON.parse(readFileSync(path.join(f.commonDir, BATCH_FILE), 'utf8')).sha).toBe(f.independent);
  });

  it('binds the proof to the stored tree of the candidate, not to a replacement tree', async () => {
    const f = createFixture();
    writeFileSync(path.join(f.work, 'other.txt'), 'other\n');
    f.git(f.work, 'add', 'other.txt');
    const otherTree = f.git(f.work, 'write-tree');
    f.git(f.work, 'reset', '-q', '--hard', f.base);
    // The candidate's replacement carries another tree; `candidate^{tree}` would answer with it unprotected.
    f.git(
      f.work,
      'replace',
      f.fastForward,
      f.git(f.work, 'commit-tree', otherTree, '-p', f.base, '-m', 'replacement tree')
    );
    const result = await f.publish();
    expect(result.outcome).toBe('PUBLISHED');
    expect([f.tip(f.origin), f.tip(f.mirror)]).toEqual([f.fastForward, f.fastForward]);
  });

  it('runs both pre-push hooks with replacement objects and grafts disabled in their environment', async () => {
    const f = createFixture();
    const result = await f.publish();
    expect(result.outcome).toBe('PUBLISHED');
    const seen = f.hookEnv();
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(new Set(seen)).toEqual(new Set(['NO_REPLACE=1 GRAFT_SET=yes GRAFT=[]']));
  });

  // Old code (parent of 5dabfbb02) answers this with the false refusal 'origin/main is not an ancestor of the reviewed
  // commit'; HEAD answers ALREADY-DELIVERED. It is a regression control: no mutant of the env plumbing alone flips it.
  it('still reports delivery when both remote tips are newer commits this clone never fetched, whatever refs/replace says about them', async () => {
    const f = createFixture();
    expect((await f.publish()).outcome).toBe('PUBLISHED');
    const other = path.join(f.root, 'other');
    f.git(f.root, 'clone', '-q', f.origin, other);
    f.git(other, 'remote', 'add', 'mirror', f.mirror);
    writeFileSync(path.join(other, 'later.txt'), 'later\n');
    f.git(other, 'add', 'later.txt');
    f.git(other, 'commit', '-q', '-m', 'later');
    const later = f.git(other, 'rev-parse', 'HEAD');
    f.git(other, 'push', '-q', '--no-verify', 'origin', 'main');
    f.git(other, 'push', '-q', '--no-verify', 'mirror', 'main');
    expect(spawnSync('git', ['cat-file', '-e', `${later}^{commit}`], { cwd: f.work, env: f.env }).status).not.toBe(0);
    // A replacement for an object this clone does not have must not make the fetch think it already has it.
    f.git(f.work, 'update-ref', `refs/replace/${later}`, f.independent);
    const result = await f.publish();
    expect(result.outcome).toBe('ALREADY-DELIVERED');
    expect(result.origin).toBe(later);
    expect(result.mirror).toBe(later);
    expect(f.gateStarts()).toBe(1);
  });
});

describe.skipIf(process.platform === 'win32')('ordinary publication is unchanged by unrelated forged refs', () => {
  const forgeUnrelated = (f) => {
    const unrelated = f.git(f.work, 'commit-tree', f.baseTree, '-m', 'unrelated');
    f.forge('replace', unrelated, f.base);
    f.forge('graft', unrelated, f.base);
  };

  it('fast-forwards origin then mirror with one gate run', async () => {
    const f = createFixture();
    forgeUnrelated(f);
    const result = await f.publish();
    expect(result).toMatchObject({ outcome: 'PUBLISHED', pushes: { origin: 1, mirror: 1 } });
    expect([f.tip(f.origin), f.tip(f.mirror)]).toEqual([f.fastForward, f.fastForward]);
    expect(f.gateStarts()).toBe(1);
  });

  it('recovers a half-delivered batch: the rerun pushes only the mirror leg and runs no second gate', async () => {
    const f = createFixture();
    forgeUnrelated(f);
    const reject = path.join(f.state, 'mirror-reject');
    const hook = path.join(f.mirror, 'hooks', 'pre-receive');
    writeFileSync(hook, `#!/bin/sh\n[ -f "${reject}" ] && exit 1\nexit 0\n`);
    chmodSync(hook, 0o755);
    writeFileSync(reject, '');
    const first = await f.publish();
    expect(first).toMatchObject({ outcome: 'MIRROR-PENDING', disposition: 'PARTIAL' });
    expect([f.tip(f.origin), f.tip(f.mirror)]).toEqual([f.fastForward, f.base]);
    rmSync(reject);
    const second = await f.publish();
    expect(second).toMatchObject({ outcome: 'PUBLISHED', pushes: { origin: 0, mirror: 1 } });
    expect([f.tip(f.origin), f.tip(f.mirror)]).toEqual([f.fastForward, f.fastForward]);
    expect(f.gateStarts()).toBe(1);
  });
});
