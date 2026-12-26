import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PUBLISH_GATE_COMMANDS, PUSH_GATE_COMMANDS, gateCommandsFor, runPushGate } from '../gate-push.mjs';
import { runCheck } from '../lib/push-gate-stamp-cli.mjs';
import {
  STAMP_DIRNAME,
  STAMP_MAX_AGE_MS,
  STAMP_PRUNE_AGE_MS,
  buildStamp,
  checkPush,
  gateDefinitionHash,
  gitCommonDir,
  judgeStamp,
  readStamp,
  recordPass,
  snapshotWorktree,
  stampEnvironment,
  treeOfCommit,
  verifyGateCheckout,
} from '../lib/push-gate-stamp.mjs';

// Spawn-bound: the git-backed and real-hook tests start git and node processes, and the
// slowest measured at 2.2s against Vitest's 5s default. scripts/__tests__/suite-budgets.test.mjs
// pins this declaration, so the number is held here and not tidied away.
vi.setConfig({ testTimeout: 30_000 });

const SCRIPTS = join(import.meta.dirname, '..');
const HOOK = join(import.meta.dirname, '../../.husky/pre-push');
const ZERO = '0'.repeat(40);
const GATE = gateDefinitionHash(PUSH_GATE_COMMANDS);
const ENV = { platform: 'darwin', arch: 'arm64', nodeMajor: 24 };
const NOW = 1_800_000_000_000;

const roots = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function makeRepo() {
  const dir = tempDir('ph-gate-stamp-');
  const git = (...args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Stamp Test');
  git('config', 'user.email', 'stamp@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'one');
  return { dir, git, head: () => git('rev-parse', 'HEAD') };
}

/** Records a pass the way the gate does: snapshot, (gate runs), record. */
function pass(repo, overrides = {}) {
  const before = snapshotWorktree(repo.dir);
  return recordPass({ cwd: repo.dir, before, gateHash: GATE, now: NOW, environment: ENV, ...overrides });
}

const check = (repo, shas, overrides = {}) =>
  checkPush({ cwd: repo.dir, shas, gateHash: GATE, now: NOW + 60_000, environment: ENV, env: {}, ...overrides });

describe('stampEnvironment', () => {
  it('reads the Node major version from a `v`-prefixed version string', () => {
    expect(stampEnvironment({ platform: 'linux', arch: 'x64', nodeVersion: 'v24.15.0' })).toEqual({
      platform: 'linux',
      arch: 'x64',
      nodeMajor: 24,
    });
  });
});

describe('gateDefinitionHash', () => {
  it('is stable and changes with any command', () => {
    expect(gateDefinitionHash(PUSH_GATE_COMMANDS)).toBe(gateDefinitionHash(structuredClone(PUSH_GATE_COMMANDS)));
    expect(gateDefinitionHash([...PUSH_GATE_COMMANDS, ['npm', ['run', 'extra']]])).not.toBe(GATE);
    expect(gateDefinitionHash(PUBLISH_GATE_COMMANDS)).not.toBe(GATE);
  });
});

describe('gateCommandsFor', () => {
  it.each([
    ['set to 1', { PH_HEAVY_REQUIRE_PROTECTION: '1' }, PUBLISH_GATE_COMMANDS],
    ['empty', { PH_HEAVY_REQUIRE_PROTECTION: '' }, PUSH_GATE_COMMANDS],
    ['unset', {}, PUSH_GATE_COMMANDS],
  ])('picks the list when the protection variable is %s', (_name, env, commands) => {
    expect(gateCommandsFor(env)).toBe(commands);
  });
});

describe('limits', () => {
  it('pins the documented lifetimes: a pass is reusable for two hours and stamps are kept for a day', () => {
    expect(STAMP_MAX_AGE_MS).toBe(2 * 60 * 60 * 1000);
    expect(STAMP_PRUNE_AGE_MS).toBe(24 * 60 * 60 * 1000);
  });
});

describe('judgeStamp', () => {
  const tree = 'a'.repeat(40);
  const stamp = buildStamp({ treeSha: tree, commitSha: 'b'.repeat(40), gateHash: GATE, now: NOW, environment: ENV });
  const want = { treeSha: tree, gateHash: GATE, now: NOW + 1000, environment: ENV };

  it('accepts a fresh stamp for the same tree, gate and environment, and reports its age', () => {
    expect(judgeStamp(stamp, want)).toEqual({ ok: true, ageMs: 1000 });
  });

  it('accepts a stamp read in the very millisecond it was written', () => {
    expect(judgeStamp(stamp, { ...want, now: NOW })).toEqual({ ok: true, ageMs: 0 });
  });

  it('accepts a stamp exactly at the age limit and refuses one a millisecond older', () => {
    expect(judgeStamp(stamp, { ...want, now: NOW + STAMP_MAX_AGE_MS }).ok).toBe(true);
    expect(judgeStamp(stamp, { ...want, now: NOW + STAMP_MAX_AGE_MS + 1 }).ok).toBe(false);
  });

  it.each([
    ['another tree', { treeSha: 'c'.repeat(40) }],
    ['another gate definition', { gateHash: 'd'.repeat(64) }],
    ['another platform', { environment: { ...ENV, platform: 'linux' } }],
    ['another architecture', { environment: { ...ENV, arch: 'x64' } }],
    ['another Node major', { environment: { ...ENV, nodeMajor: 22 } }],
    ['a clock set back before the stamp', { now: NOW - 1 }],
  ])('refuses %s', (_name, change) => {
    expect(judgeStamp(stamp, { ...want, ...change }).ok).toBe(false);
  });

  it.each([
    ['null', null],
    ['a string', 'ok'],
    ['another format version', { ...stamp, version: 2 }],
    ['no environment', { ...stamp, environment: null }],
    ['a non-numeric time', { ...stamp, writtenAtMs: 'yesterday' }],
    ['a missing time', { ...stamp, writtenAtMs: undefined }],
  ])('refuses a stamp with %s', (_name, bad) => {
    expect(judgeStamp(bad, want).ok).toBe(false);
  });
});

describe('treeOfCommit and snapshotWorktree', () => {
  it('reads a tree, and answers null for a deleted ref, a malformed id and an unknown object', () => {
    const repo = makeRepo();
    expect(treeOfCommit(repo.dir, repo.head())).toBe(repo.git('rev-parse', 'HEAD^{tree}'));
    expect(treeOfCommit(repo.dir, ZERO)).toBeNull();
    expect(treeOfCommit(repo.dir, 'not-a-sha')).toBeNull();
    expect(treeOfCommit(repo.dir, 'e'.repeat(40))).toBeNull();
    // Only a full object id counts: a short or over-long hex string never reaches git.
    expect(treeOfCommit(repo.dir, repo.head().slice(0, 39))).toBeNull();
    expect(treeOfCommit(repo.dir, `${repo.head()}0`)).toBeNull();
  });

  it('is clean for a committed checkout and dirty for a tracked change or an untracked file', () => {
    const repo = makeRepo();
    expect(snapshotWorktree(repo.dir)).toMatchObject({ clean: true, commitSha: repo.head() });
    writeFileSync(join(repo.dir, 'a.txt'), 'changed\n');
    expect(snapshotWorktree(repo.dir).clean).toBe(false);
    repo.git('checkout', '--', 'a.txt');
    expect(snapshotWorktree(repo.dir).clean).toBe(true);
    writeFileSync(join(repo.dir, 'new.txt'), 'x\n');
    expect(snapshotWorktree(repo.dir).clean).toBe(false);
  });

  it.each([
    ['assume-unchanged', '--assume-unchanged'],
    ['skip-worktree', '--skip-worktree'],
  ])('is not clean when a changed file is hidden from git with %s', (_name, flag) => {
    const repo = makeRepo();
    repo.git('update-index', flag, 'a.txt');
    writeFileSync(join(repo.dir, 'a.txt'), 'changed behind git back\n');
    expect(repo.git('status', '--porcelain')).toBe(''); // git itself says clean
    expect(snapshotWorktree(repo.dir).clean).toBe(false);
    // The gate would run over the hidden change, so no stamp may be written for it.
    expect(pass(repo).recorded).toBe(false);
  });

  it('is not clean with an unmerged entry', () => {
    const repo = makeRepo();
    repo.git('checkout', '-q', '-b', 'side');
    writeFileSync(join(repo.dir, 'a.txt'), 'side\n');
    repo.git('commit', '-qam', 'side');
    repo.git('checkout', '-q', 'main');
    writeFileSync(join(repo.dir, 'a.txt'), 'main\n');
    repo.git('commit', '-qam', 'main');
    expect(() => repo.git('merge', 'side')).toThrow();
    expect(snapshotWorktree(repo.dir).clean).toBe(false);
  });

  it('is null outside a repository', () => {
    expect(snapshotWorktree(tempDir('ph-gate-stamp-none-'))).toBeNull();
  });
});

describe('recordPass', () => {
  it('writes a stamp that vouches for the tree and for another commit with the same tree', () => {
    const repo = makeRepo();
    expect(pass(repo)).toEqual({ recorded: true, treeSha: repo.git('rev-parse', 'HEAD^{tree}') });
    expect(check(repo, [repo.head()])).toMatchObject({ reuse: true });
    const first = repo.head();
    repo.git('commit', '-q', '--allow-empty', '-m', 'same tree, new commit');
    expect(repo.head()).not.toBe(first);
    expect(check(repo, [repo.head()])).toMatchObject({ reuse: true });
  });

  it('does not vouch for a commit with another tree', () => {
    const repo = makeRepo();
    pass(repo);
    writeFileSync(join(repo.dir, 'a.txt'), 'two\n');
    repo.git('commit', '-qam', 'two');
    const verdict = check(repo, [repo.head()]);
    expect(verdict.reuse).toBe(false);
    expect(verdict.reason).toMatch(/no stamp for this tree/);
  });

  it('refuses to record when the checkout was dirty when the gate started', () => {
    const repo = makeRepo();
    writeFileSync(join(repo.dir, 'a.txt'), 'uncommitted\n');
    const before = snapshotWorktree(repo.dir);
    repo.git('checkout', '--', 'a.txt'); // clean again by the end: the start still disqualifies it
    const result = recordPass({ cwd: repo.dir, before, gateHash: GATE, now: NOW, environment: ENV });
    expect(result).toMatchObject({ recorded: false });
    expect(result.reason).toMatch(/uncommitted changes when the gate started/);
    expect(check(repo, [repo.head()]).reuse).toBe(false);
  });

  it('refuses to record when the gate left changes behind', () => {
    const repo = makeRepo();
    const before = snapshotWorktree(repo.dir);
    writeFileSync(join(repo.dir, 'a.txt'), 'rewritten by a test\n');
    const result = recordPass({ cwd: repo.dir, before, gateHash: GATE, now: NOW, environment: ENV });
    expect(result.recorded).toBe(false);
    expect(result.reason).toMatch(/left the checkout with changes/);
    expect(check(repo, [repo.head()]).reuse).toBe(false);
  });

  it('refuses to record when HEAD moved while the gate ran', () => {
    const repo = makeRepo();
    const before = snapshotWorktree(repo.dir);
    repo.git('commit', '-q', '--allow-empty', '-m', 'moved');
    const result = recordPass({ cwd: repo.dir, before, gateHash: GATE, now: NOW, environment: ENV });
    expect(result.recorded).toBe(false);
    expect(result.reason).toMatch(/HEAD moved/);
  });

  it('refuses to record when git could not be read at the start', () => {
    const repo = makeRepo();
    expect(recordPass({ cwd: repo.dir, before: null, gateHash: GATE, now: NOW, environment: ENV }).recorded).toBe(
      false
    );
  });

  it('removes stamps older than a day when it writes a new one, and keeps recent ones', () => {
    const repo = makeRepo();
    const dir = join(gitCommonDir(repo.dir), STAMP_DIRNAME);
    mkdirSync(dir, { recursive: true });
    const old = join(dir, `${'1'.repeat(40)}.json`);
    const recent = join(dir, `${'2'.repeat(40)}.json`);
    const leftover = join(dir, `${'3'.repeat(40)}.json.99999.tmp`);
    writeFileSync(old, JSON.stringify({ writtenAtMs: NOW - STAMP_PRUNE_AGE_MS - 60_000 }));
    writeFileSync(recent, JSON.stringify({ writtenAtMs: NOW - 60_000 }));
    writeFileSync(leftover, '{');
    const abandoned = new Date(Date.now() - STAMP_PRUNE_AGE_MS - 60_000);
    utimesSync(leftover, abandoned, abandoned);
    // A writer's staging file that is still fresh must survive: removing it would break a concurrent gate.
    const inFlight = join(dir, `${'4'.repeat(40)}.json.88888.tmp`);
    writeFileSync(inFlight, '{');
    const edge = join(dir, `${'5'.repeat(40)}.json`);
    writeFileSync(edge, JSON.stringify({ writtenAtMs: NOW - STAMP_PRUNE_AGE_MS }));
    pass(repo);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(leftover)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(inFlight)).toBe(true);
    expect(existsSync(edge)).toBe(true);
    expect(check(repo, [repo.head()]).reuse).toBe(true);
  });

  it('reports a write failure without throwing and leaves no stamp', () => {
    const repo = makeRepo();
    // A plain file where the stamp directory should be makes the directory impossible to create.
    writeFileSync(join(gitCommonDir(repo.dir), STAMP_DIRNAME), 'in the way');
    const result = pass(repo);
    expect(result.recorded).toBe(false);
    expect(result.reason).toMatch(/the stamp could not be written/);
    expect(check(repo, [repo.head()]).reuse).toBe(false);
  });

  it('shares the stamp between worktrees of one repository', () => {
    const repo = makeRepo();
    pass(repo);
    const other = join(tempDir('ph-gate-stamp-wt-'), 'second');
    repo.git('worktree', 'add', '-q', '-b', 'second', other);
    expect(gitCommonDir(other)).toBe(gitCommonDir(repo.dir));
    expect(
      checkPush({ cwd: other, shas: [repo.head()], gateHash: GATE, now: NOW + 1, environment: ENV, env: {} }).reuse
    ).toBe(true);
  });
});

describe('checkPush', () => {
  it('refuses once the stamp is older than the limit, for another gate definition, and in another environment', () => {
    const repo = makeRepo();
    pass(repo);
    expect(check(repo, [repo.head()], { now: NOW + STAMP_MAX_AGE_MS + 1 }).reuse).toBe(false);
    expect(check(repo, [repo.head()], { gateHash: gateDefinitionHash([['npm', ['run', 'other']]]) }).reuse).toBe(false);
    expect(check(repo, [repo.head()], { environment: { ...ENV, nodeMajor: 22 } }).reuse).toBe(false);
  });

  it('needs a stamp for EVERY pushed commit', () => {
    const repo = makeRepo();
    pass(repo);
    const stamped = repo.head();
    writeFileSync(join(repo.dir, 'a.txt'), 'two\n');
    repo.git('commit', '-qam', 'two');
    const unstamped = repo.head();
    expect(check(repo, [stamped, unstamped]).reuse).toBe(false);
    pass(repo);
    expect(check(repo, [stamped, unstamped])).toMatchObject({ reuse: true });
    expect(check(repo, [stamped, unstamped]).trees).toHaveLength(2);
  });

  it('reports the age of the OLDEST stamp among the pushed commits', () => {
    const repo = makeRepo();
    pass(repo, { now: NOW });
    const first = repo.head();
    writeFileSync(join(repo.dir, 'a.txt'), 'two\n');
    repo.git('commit', '-qam', 'two');
    pass(repo, { now: NOW + 30 * 60_000 });
    const verdict = check(repo, [first, repo.head()], { now: NOW + 60 * 60_000 });
    expect(verdict.oldestAgeMs).toBe(60 * 60_000);
    expect(check(repo, [first, repo.head()], { now: NOW }).reuse).toBe(false); // the second stamp is dated later
    expect(check(repo, [first], { now: NOW }).oldestAgeMs).toBe(0);
  });

  it('ignores deleted refs among stamped commits but never reuses a pass for deletions alone', () => {
    const repo = makeRepo();
    pass(repo);
    expect(check(repo, [ZERO, repo.head()]).reuse).toBe(true);
    expect(check(repo, [ZERO]).reuse).toBe(false);
    expect(check(repo, []).reuse).toBe(false);
  });

  it('does not let a replace ref make one commit read as another', () => {
    const repo = makeRepo();
    pass(repo);
    const stamped = repo.head();
    writeFileSync(join(repo.dir, 'evil.txt'), 'not gated\n');
    repo.git('add', 'evil.txt');
    repo.git('commit', '-qm', 'different tree');
    const other = repo.head();
    repo.git('replace', other, stamped);
    expect(repo.git('rev-parse', `${other}^{tree}`)).toBe(repo.git('rev-parse', `${stamped}^{tree}`)); // git is fooled
    expect(treeOfCommit(repo.dir, other)).toBe(repo.git('--no-replace-objects', 'rev-parse', `${other}^{tree}`));
    expect(check(repo, [other]).reuse).toBe(false);
    expect(check(repo, [stamped]).reuse).toBe(true);
  });

  it('refuses a push when any token is not a full object id, even next to a stamped one', () => {
    const repo = makeRepo();
    pass(repo);
    expect(check(repo, [repo.head(), 'garbage']).reuse).toBe(false);
    expect(check(repo, [repo.head(), '123abc']).reuse).toBe(false);
    expect(check(repo, [repo.head(), '']).reuse).toBe(false);
    expect(check(repo, [repo.head(), ZERO]).reuse).toBe(true);
  });

  it('refuses an unknown or malformed pushed id instead of throwing', () => {
    const repo = makeRepo();
    pass(repo);
    expect(check(repo, ['e'.repeat(40)]).reuse).toBe(false);
    expect(check(repo, ['', 'garbage', undefined]).reuse).toBe(false);
  });

  it('refuses when PH_PUSH_GATE_FORCE=1, and only for exactly that value', () => {
    const repo = makeRepo();
    pass(repo);
    expect(check(repo, [repo.head()], { env: { PH_PUSH_GATE_FORCE: '1' } }).reuse).toBe(false);
    expect(check(repo, [repo.head()], { env: { PH_PUSH_GATE_FORCE: '0' } }).reuse).toBe(true);
  });

  it('treats a damaged stamp file as no stamp', () => {
    const repo = makeRepo();
    pass(repo);
    const tree = repo.git('rev-parse', 'HEAD^{tree}');
    writeFileSync(join(gitCommonDir(repo.dir), STAMP_DIRNAME, `${tree}.json`), '{ not json');
    expect(readStamp(gitCommonDir(repo.dir), tree)).toBeNull();
    expect(check(repo, [repo.head()]).reuse).toBe(false);
  });

  it('answers no, without throwing, outside a repository', () => {
    const verdict = checkPush({
      cwd: tempDir('ph-gate-stamp-none-'),
      shas: ['a'.repeat(40)],
      gateHash: GATE,
      now: NOW,
      environment: ENV,
      env: {},
    });
    expect(verdict.reuse).toBe(false);
  });
});

describe('runPushGate', () => {
  const ok = async () => 0;

  it('refuses to gate a different pushed tree or a dirty checkout before running commands', async () => {
    const repo = makeRepo();
    const old = repo.head();
    writeFileSync(join(repo.dir, 'a.txt'), 'two\n');
    repo.git('add', 'a.txt');
    repo.git('commit', '-qm', 'two');
    const run = vi.fn(async () => 0);
    const gate = (sha) => runPushGate({ cwd: repo.dir, env: { PH_PUSHED_SHAS: sha }, run, write: () => {} });
    expect(await gate(old)).toBe(1);
    expect(run).not.toHaveBeenCalled();
    expect(verifyGateCheckout(repo.dir, [old, repo.head()]).ok).toBe(false);
    writeFileSync(join(repo.dir, 'a.txt'), 'dirty\n');
    expect(await gate(repo.head())).toBe(1);
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses a gate whose checkout moves while commands run', async () => {
    const repo = makeRepo();
    const sha = repo.head();
    const run = async () => {
      repo.git('commit', '--allow-empty', '-qm', 'move HEAD');
      return 0;
    };
    expect(await runPushGate({ cwd: repo.dir, env: { PH_PUSHED_SHAS: sha }, run, write: () => {} })).toBe(1);
    expect(checkPush({ cwd: repo.dir, shas: [sha], gateHash: GATE, env: {} }).reuse).toBe(false);
  });

  it('accepts a clean checkout of the pushed tree and rejects malformed ids', async () => {
    const repo = makeRepo();
    expect(verifyGateCheckout(repo.dir, [repo.head(), ZERO]).ok).toBe(true);
    expect(verifyGateCheckout(repo.dir, ['abc']).ok).toBe(false);
    expect(
      await runPushGate({
        cwd: repo.dir,
        env: { PH_PUSHED_SHAS: repo.head() },
        run: async () => 0,
        write: () => {},
      })
    ).toBe(0);
  });

  it('records a pass after every command passed, and returns 0', async () => {
    const repo = makeRepo();
    const lines = [];
    const ran = [];
    const status = await runPushGate({
      cwd: repo.dir,
      env: {},
      run: async (command, args) => (ran.push([command, args]), 0),
      write: (line) => lines.push(line),
    });
    expect(status).toBe(0);
    expect(ran).toEqual(PUSH_GATE_COMMANDS);
    expect(lines[0]).toMatch(/pass recorded for tree/);
    expect(checkPush({ cwd: repo.dir, shas: [repo.head()], gateHash: GATE, env: {} })).toMatchObject({ reuse: true });
  });

  it('runs the publication list for a push to main, and only its stamp vouches for such a push', async () => {
    const repo = makeRepo();
    const feature = { PH_HEAVY_REQUIRE_PROTECTION: '' };
    const publication = { PH_HEAVY_REQUIRE_PROTECTION: '1' };
    const gate = async (env) => {
      const ran = [];
      const run = async (command, args) => (ran.push([command, args]), 0);
      expect(await runPushGate({ cwd: repo.dir, env, run, write: () => {} })).toBe(0);
      return ran;
    };
    const reuse = (env) => runCheck([repo.head()], { cwd: repo.dir, env, write: () => {} });

    expect(await gate(feature)).toEqual(PUSH_GATE_COMMANDS);
    expect(reuse(publication)).toBe(1);
    expect(reuse(feature)).toBe(0);
    expect(await gate(publication)).toEqual(PUBLISH_GATE_COMMANDS);
    expect(reuse(publication)).toBe(0);
  });

  it('runs every command in the checkout it snapshots', async () => {
    const repo = makeRepo();
    const seen = [];
    await runPushGate({
      cwd: repo.dir,
      env: {},
      run: async (_c, _a, options) => (seen.push(options.cwd), 0),
      write: () => {},
    });
    expect(seen).toEqual(PUSH_GATE_COMMANDS.map(() => repo.dir));
  });

  it('records nothing and returns the failing status when a command fails, and does not run the rest', async () => {
    const repo = makeRepo();
    const ran = [];
    const status = await runPushGate({
      cwd: repo.dir,
      // The publication list, so there is a later command that must not run.
      env: { PH_HEAVY_REQUIRE_PROTECTION: '1' },
      run: async (command, args) => (ran.push(args), ran.length === 1 ? 7 : 0),
      write: () => {},
    });
    expect(status).toBe(7);
    expect(ran).toHaveLength(1);
    expect(checkPush({ cwd: repo.dir, shas: [repo.head()], gateHash: GATE, env: {} }).reuse).toBe(false);
  });

  it.each([[null], [undefined], [-1], [256], [1.5]])('maps an unusable exit status %s to 1', async (bad) => {
    const repo = makeRepo();
    expect(await runPushGate({ cwd: repo.dir, env: {}, run: async () => bad, write: () => {} })).toBe(1);
  });

  it('does not stamp a gate run over uncommitted changes, but still passes', async () => {
    const repo = makeRepo();
    writeFileSync(join(repo.dir, 'a.txt'), 'uncommitted\n');
    const lines = [];
    expect(await runPushGate({ cwd: repo.dir, env: {}, run: ok, write: (line) => lines.push(line) })).toBe(0);
    expect(lines[0]).toMatch(/not recorded .*uncommitted changes/);
    repo.git('checkout', '--', 'a.txt');
    expect(checkPush({ cwd: repo.dir, shas: [repo.head()], gateHash: GATE, env: {} }).reuse).toBe(false);
  });

  it('does not stamp a gate run that rewrote a tracked file', async () => {
    const repo = makeRepo();
    const lines = [];
    const status = await runPushGate({
      cwd: repo.dir,
      env: {},
      run: async () => (writeFileSync(join(repo.dir, 'a.txt'), 'rewritten\n'), 0),
      write: (line) => lines.push(line),
    });
    expect(status).toBe(0);
    expect(lines[0]).toMatch(/left the checkout with changes/);
  });
});

describe('push-gate-stamp check (CLI)', () => {
  const cli = (repo, args, env = {}) =>
    spawnSync(process.execPath, [join(SCRIPTS, 'push-gate-stamp.mjs'), ...args], {
      cwd: repo.dir,
      encoding: 'utf8',
      env: { ...process.env, PH_PUSH_GATE_FORCE: '', PH_HEAVY_REQUIRE_PROTECTION: '', ...env },
    });

  it('exits 0 and says so when the tree has a fresh stamp', () => {
    const repo = makeRepo();
    pass(repo, { now: Date.now(), environment: stampEnvironment() });
    const result = cli(repo, ['check', repo.head()]);
    expect(result.status).toBe(0);
    expect(result.stderr).toMatch(/already passed on tree [0-9a-f]{9} on this machine \d+ min ago; not re-running/);
  });

  it('exits 1 and names the reason when there is no stamp', () => {
    const repo = makeRepo();
    const result = cli(repo, ['check', repo.head()]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/no reusable gate pass \(no stamp for this tree/);
  });

  it('exits 1 for PH_PUSH_GATE_FORCE=1 even with a fresh stamp', () => {
    const repo = makeRepo();
    pass(repo, { now: Date.now(), environment: stampEnvironment() });
    expect(cli(repo, ['check', repo.head()], { PH_PUSH_GATE_FORCE: '1' }).status).toBe(1);
  });

  it('exits 1 with a usage line for any other command', () => {
    const repo = makeRepo();
    const result = cli(repo, ['record']);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/usage: node scripts\/push-gate-stamp\.mjs check/);
  });

  it('exits 1, never 0, when the module is merely imported with no command', () => {
    const repo = makeRepo();
    const entry = join(SCRIPTS, 'push-gate-stamp.mjs');
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `await import(${JSON.stringify(entry)})`],
      {
        cwd: repo.dir,
        encoding: 'utf8',
      }
    );
    expect(result.status).toBe(1);
  });

  it('runCheck answers 1 and says why when the stamp check itself throws', () => {
    const lines = [];
    const status = runCheck(['a'.repeat(40)], {
      env: {},
      write: (line) => lines.push(line),
      check: () => {
        throw new Error('boom');
      },
    });
    expect(status).toBe(1);
    expect(lines.join('\n')).toMatch(/the stamp check failed: boom/);
  });

  it('runCheck returns the exit code and prints through the injected writer', () => {
    const repo = makeRepo();
    const lines = [];
    expect(runCheck([repo.head()], { cwd: repo.dir, env: {}, write: (line) => lines.push(line) })).toBe(1);
    expect(lines).toHaveLength(1);
  });
});

describe('.husky/pre-push stamp check', () => {
  /** Runs the tracked hook with `node` and `npm` stubbed; `stampExit` is what the stamp check answers. */
  function runHook(stdin, stampExit, assertExit = 0, publicationExit = 3) {
    const dir = tempDir('ph-gate-stamp-hook-');
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const log = join(dir, 'log');
    writeFileSync(
      join(bin, 'node'),
      `#!/bin/sh\necho "node $*" >> ${JSON.stringify(log)}\ncase "$1" in *publication-push-check.mjs) cat >/dev/null; exit ${publicationExit};; *push-gate-stamp.mjs) exit ${stampExit};; *assert-worktree.mjs) exit ${assertExit};; esac\nexit 0\n`,
      { mode: 0o755 }
    );
    writeFileSync(join(bin, 'npm'), `#!/bin/sh\necho "npm $*" >> ${JSON.stringify(log)}\n`, { mode: 0o755 });
    const result = spawnSync('sh', [HOOK], {
      cwd: dir,
      input: stdin,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    return { status: result.status, calls: readFileSync(log, 'utf8').trim().split('\n') };
  }

  const PUSH = `refs/heads/main ${'a'.repeat(40)} refs/heads/main ${'b'.repeat(40)}\nrefs/heads/other ${'c'.repeat(40)} refs/heads/other ${ZERO}\n`;

  it('skips the gate when the stamp check passes, after the stale-branch check', () => {
    const { status, calls } = runHook(PUSH, 0);
    expect(status).toBe(0);
    expect(calls[0]).toBe('node scripts/stale-branch-files.mjs');
    expect(calls).not.toContain('npm run --silent gate:push');
    // The skipped gate's pregate step still runs: a push from the designated main checkout stays refused.
    expect(calls[3]).toBe('node scripts/assert-worktree.mjs');
    expect(calls).toHaveLength(4);
  });

  it('refuses the push when the worktree assertion fails, even with a reusable pass', () => {
    const { status, calls } = runHook(PUSH, 0, 1);
    expect(status).not.toBe(0);
    expect(calls).not.toContain('npm run --silent gate:push');
  });

  it('counts a last stdin line that has no newline', () => {
    const noNewline = `refs/heads/a ${'a'.repeat(40)} refs/heads/a ${ZERO}\nrefs/heads/b ${'d'.repeat(40)} refs/heads/b ${ZERO}`;
    const { calls } = runHook(noNewline, 1);
    expect(calls[1]).toBe(`node scripts/push-gate-stamp.mjs check ${'a'.repeat(40)} ${'d'.repeat(40)}`);
  });

  it('runs the gate when the stamp check fails', () => {
    const { calls } = runHook(PUSH, 1);
    expect(calls.at(-1)).toBe('npm run --silent gate:push');
  });

  it('hands every pushed local sha to the stamp check, in order', () => {
    const { calls } = runHook(PUSH, 1);
    expect(calls[2]).toBe(`node scripts/push-gate-stamp.mjs check ${'a'.repeat(40)} ${'c'.repeat(40)}`);
  });

  it('asks the publication check about a push to main, before any stamp or gate (PEWORK-410)', () => {
    const { calls } = runHook(PUSH, 1);
    expect(calls[1]).toMatch(/^node scripts\/publication-push-check\.mjs/);
  });

  it('a verified publication leg runs neither the stamp check nor the gate', () => {
    const { status, calls } = runHook(PUSH, 1, 0, 0);
    expect(status).toBe(0);
    expect(calls.slice(2)).toEqual(['node scripts/assert-worktree.mjs']);
  });

  it('a refused publication push stops there, whatever the stamp says', () => {
    const { status, calls } = runHook(PUSH, 0, 0, 1);
    expect(status).not.toBe(0);
    expect(calls).toHaveLength(2);
  });
});
