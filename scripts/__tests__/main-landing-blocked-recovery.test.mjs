import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';

import {
  BLOCK_KINDS,
  BLOCKED_ATTEMPT_FRESH_MS,
  FAST_RECOVERY_WINDOW_MS,
  RECOVERABLE_NOTE_INTERVAL_MS,
  RECOVERY_WINDOW_MS,
  classifyMergeBlock,
  evaluateRecoveryWindow,
  fastWindowProof,
  isOrderedObservation,
  mayPostRecoverableNote,
  observeSignature,
  recoveryCommand,
  summarizeFullStatus,
  summarizeStatusEntries,
} from '../lib/landing/blocked-recovery.mjs';
import {
  MainRefreezeError,
  canRecoverOrphanAutoMerge,
  formatBlockedRecovery,
  heartbeat,
  land,
  landedState,
  main,
  newOwner,
  notifyIfDue,
  observeOrphanAutoMerge,
  recoverBlocked,
  reportBlockedRecovery,
  watch,
  withWritableMainMirror,
} from '../main-landing.mjs';
import { main as mainFreeze } from '../main-freeze.mjs';
import { registerMainWorktree } from '../main-worktree-guard.mjs';
import { samePath } from '../lib/path-identity.mjs';
import { freezeStatus, thawCheckout } from '../lib/landing/converge.mjs';
import { processRuntimeScopeToken, processStartToken } from '../lib/process-identity.mjs';

vi.setConfig({ testTimeout: 90_000 });

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const LEASE = '0a1b2c3d-1111-4222-8333-444455556666';
const CHAT = 'ses_0123456789ABCDEF0123456789';
const MIN = 60_000;
const GAP = 90_000;
const HEARTBEAT = 30_000;
const fixtures = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of fixtures.splice(0)) {
    // Recovery freezes clean replacements. Restore their recorded modes before
    // removing this test-owned fixture, including when an assertion failed.
    const managed = join(dir, '.kilo', 'worktrees');
    for (const entry of readdirSync(managed, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('main-landing-recovery-')) continue;
      thawFixtureReplacement(join(managed, entry.name), dir);
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd, args, { allowFailure = false } = {}) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0 && !allowFailure) throw new Error('git ' + args.join(' ') + ': ' + result.stderr);
  return result.stdout.trim();
}

function thawFixtureReplacement(cwd, fixture) {
  const gitDir = git(cwd, ['rev-parse', '--absolute-git-dir']);
  if (!samePath(resolve(gitDir, '..'), join(fixture, '.git', 'worktrees'))) {
    throw new Error('replacement Git directory is outside the temporary fixture');
  }
  const manifestPath = join(gitDir, 'ph-freeze.json');
  if (!existsSync(manifestPath)) return;
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (!samePath(cwd, manifest.worktreePath)) {
    throw new Error('replacement freeze manifest identifies a different checkout');
  }
  // Git and Node can spell the same Windows path differently. Pass the
  // verified recorded spelling to thawCheckout, which checks its own manifest.
  thawCheckout({ cwd: manifest.worktreePath, gitDir });
}

/**
 * A real repository whose designated main checkout holds a prepared merge, with a fabricated lease.
 * kind: clean (prepared merge), conflict (merge with conflicts), none (no merge, clean main).
 */
function makeFixture({ kind = 'clean', stagedFiles = 1, conflictFile = 'base.txt', specialNames = false } = {}) {
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'main-landing-blocked-')));
  fixtures.push(fixture);
  mkdirSync(join(fixture, '.kilo', 'worktrees'), { recursive: true });
  writeFileSync(join(fixture, 'AGENTS.md'), '# test project\n');
  writeFileSync(join(fixture, '.kilo', 'marker'), 'test project\n');
  writeFileSync(join(fixture, '.gitignore'), '.kilo/worktrees/\n');
  writeFileSync(join(fixture, 'base.txt'), 'base\n');
  // A conflict in a path that sorts after every staged file, so the conflicted row is past a display cap.
  if (conflictFile !== 'base.txt') writeFileSync(join(fixture, conflictFile), 'base\n');
  if (specialNames) writeFileSync(join(fixture, 'old-name.txt'), 'content that git will see as renamed\n');
  git(fixture, ['init', '-q', '-b', 'main']);
  git(fixture, ['config', 'user.name', 'Blocked Recovery Test']);
  git(fixture, ['config', 'user.email', 'blocked-recovery@example.invalid']);
  git(fixture, ['add', '-A']);
  git(fixture, ['commit', '-qm', 'base']);
  git(fixture, ['switch', '-qc', 'feature-lane']);
  if (stagedFiles === 1) {
    writeFileSync(join(fixture, kind === 'conflict' ? conflictFile : 'feature.txt'), 'reviewed feature\n');
  } else {
    // Many staged paths: the feature adds `stagedFiles` files, zero-padded so porcelain order is stable.
    mkdirSync(join(fixture, 'lane'));
    const names = Array.from({ length: stagedFiles }, (_, i) => `lane/f${String(i + 1).padStart(3, '0')}.txt`);
    if (specialNames) {
      // Paths Git quotes onto one porcelain line: a space, and (where the file system allows) a tab and a newline.
      names.splice(
        0,
        3,
        'lane/with space.txt',
        ...(process.platform === 'win32' ? [] : ['lane/tab\there.txt', 'lane/new\nline.txt'])
      );
    }
    for (const name of names) writeFileSync(join(fixture, name), 'reviewed feature ' + name + '\n');
    if (kind === 'conflict') writeFileSync(join(fixture, conflictFile), 'reviewed feature\n');
    if (specialNames) git(fixture, ['mv', 'old-name.txt', 'lane/renamed.txt']);
  }
  git(fixture, ['add', '-A']);
  git(fixture, ['commit', '-qm', 'feature']);
  const incomingSha = git(fixture, ['rev-parse', 'HEAD']);
  git(fixture, ['switch', '-q', 'main']);
  if (kind === 'conflict') {
    writeFileSync(join(fixture, conflictFile), 'main side\n');
    git(fixture, ['add', '-A']);
    git(fixture, ['commit', '-qm', 'main side']);
  }
  git(fixture, ['switch', '-qc', 'task/root']);
  const mainSha = git(fixture, ['rev-parse', 'main']);
  const mergeTree = spawnSync('git', ['merge-tree', '--write-tree', '--merge-base=' + mainSha, mainSha, incomingSha], {
    cwd: fixture,
    encoding: 'utf8',
  });
  const treeSha =
    kind === 'conflict' ? git(fixture, ['rev-parse', mainSha + '^{tree}']) : mergeTree.stdout.trim().split(/\s+/)[0];
  const mainPath = join(fixture, '.kilo', 'worktrees', 'landing-main-original');
  git(fixture, ['worktree', 'add', mainPath, 'main']);
  expect(registerMainWorktree(mainPath, { required: true })).toBe(true);
  if (kind !== 'none') {
    git(mainPath, ['merge', '--no-commit', '--no-ff', '--no-edit', incomingSha], { allowFailure: kind === 'conflict' });
  }
  const commonDir = resolve(fixture, git(fixture, ['rev-parse', '--git-common-dir']));
  const mainGitDir = realpathSync(git(mainPath, ['rev-parse', '--absolute-git-dir']));
  const paths = {
    cwd: mainPath,
    commonDir,
    mainGitDir,
    mainPath,
    lockDir: join(commonDir, 'main-landing-occupancy'),
    archiveDir: join(commonDir, 'main-landing-archive'),
  };
  mkdirSync(paths.lockDir);
  const f = { fixture, paths, mainSha, incomingSha, treeSha, mainPath };
  f.signature = mainSha + ':' + incomingSha + ':' + treeSha;
  f.writeOwner = (extra = {}, base = Date.now()) => {
    const record = ownerRecord(f, base, extra);
    writeFileSync(join(paths.lockDir, 'owner.json'), JSON.stringify(record, null, 2) + '\n');
    return record;
  };
  f.read = () => JSON.parse(readFileSync(join(paths.lockDir, 'owner.json'), 'utf8'));
  return f;
}

const iso = (ms) => new Date(ms).toISOString();

function ownerRecord(f, base, extra) {
  return {
    version: 1,
    leaseId: LEASE,
    mode: 'landing',
    occupiedSince: iso(base - 3 * 60 * MIN),
    ownerSince: iso(base - 3 * 60 * MIN),
    startedAt: iso(base - 3 * 60 * MIN),
    heartbeatAt: iso(base - 10_000),
    ownerHeartbeatAt: iso(base - 5 * MIN),
    step: 'committing reviewed landing',
    mainSha: f.mainSha,
    incomingSha: f.incomingSha,
    treeSha: f.treeSha,
    originalMainPath: f.mainPath,
    owner: {
      branch: 'feature-lane',
      chatId: CHAT,
      pid: 0x7fffffff,
      pidStartToken: 'recorded-token',
      runtimeScopeToken: processRuntimeScopeToken(),
      childPid: null,
      childStartToken: null,
      host: hostname(),
      platform: process.platform,
      script: 'scripts/main-landing.mjs',
      scriptPath: null,
    },
    ...extra,
  };
}

/** Observation of the merge-head signature, `minutes` long, last refreshed 10 seconds ago. */
const observing = (f, base, minutes) => ({
  mergeHeadSignature: f.signature,
  mergeHeadObservedSince: iso(base - minutes * MIN),
  mergeHeadLastObservedAt: iso(base - 10_000),
});

function snapshot(...dirs) {
  const out = {};
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'worktrees' && dir.endsWith('.git')) continue;
        walk(path);
      } else out[path] = createHash('sha256').update(readFileSync(path)).digest('hex');
    }
  };
  for (const dir of dirs) walk(dir);
  return out;
}

const stoppedPids = () => ({ owner: false, child: null });

function recoveryDeps(f, base, extra = {}) {
  const notes = [];
  const landed = [];
  return {
    notes,
    landed,
    deps: {
      now: () => base,
      pidStates: stoppedPids,
      startHeartbeat: () => null,
      note: (_paths, message) => {
        notes.push(message);
        return true;
      },
      runLanding: async (replacement, _owner, pins) => {
        landed.push({ path: replacement.mainPath, pins });
      },
      run: async (command, args, options) => {
        const child = spawnSync(command, args, { cwd: options.cwd, env: options.env, encoding: 'utf8' });
        options.onPid?.(null);
        return { code: child.status ?? 1, stderr: child.stderr };
      },
      ...extra,
    },
  };
}

const attestation = { chat: CHAT, model: 'gpt-6-luna', reasoning: 'xhigh' };
const confirmed = { flags: new Set(['confirm-owner-stopped', 'confirm-paid-actor']), token: LEASE, ...attestation };

describe('windows (pure)', () => {
  const owner = (extra = {}) => ({
    mode: 'landing',
    mainSha: 'a'.repeat(40),
    incomingSha: 'b'.repeat(40),
    treeSha: 'c'.repeat(40),
    mergeHeadSignature: 'sig',
    mergeHeadObservedSince: iso(0),
    mergeHeadLastObservedAt: iso(0),
    ownerHeartbeatAt: iso(0),
    owner: { branch: 'b', chatId: CHAT, pid: 1, pidStartToken: 'tok', childPid: null },
    ...extra,
  });
  const timing = { heartbeatMs: HEARTBEAT, observationGapMs: GAP };
  const at = (record, now, pids = { owner: false, child: null }) =>
    evaluateRecoveryWindow(
      { ...record, mergeHeadLastObservedAt: iso(now - 1000) },
      BLOCK_KINDS.CLEAN_MERGE_HEAD,
      now,
      pids,
      timing
    );

  it('uses a 15 minute default window and a 5 minute fast window', () => {
    expect(RECOVERY_WINDOW_MS).toBe(15 * MIN);
    expect(FAST_RECOVERY_WINDOW_MS).toBe(5 * MIN);
  });

  it('is not satisfied at 14:59 and satisfied at 15:00', () => {
    expect(at(owner(), 15 * MIN - 1000).eligible).toBe(false);
    expect(at(owner(), 15 * MIN - 1000).windowMs).toBe(15 * MIN);
    expect(at(owner(), 15 * MIN).eligible).toBe(true);
    expect(at(owner(), 15 * MIN).fast).toBe(false);
  });

  const allSignals = (now) => ({ landingBlockedAt: iso(now - MIN), ownerHeartbeatAt: iso(now - 3 * MIN) });

  it('shortens to the fast window only when every dead-owner signal and a fresh blocked attempt hold', () => {
    const now = 5 * MIN;
    const full = owner(allSignals(now));
    expect(fastWindowProof(full, now, { owner: false, child: null }, HEARTBEAT).all).toBe(true);
    expect(at(full, now - 1000).eligible).toBe(false);
    const ready = at(full, now);
    expect(ready).toMatchObject({ eligible: true, fast: true, windowMs: FAST_RECOVERY_WINDOW_MS });
  });

  it.each([
    ['owner pid still alive', (o) => o, { owner: true, child: null }],
    ['owner liveness unknown', (o) => o, { owner: null, child: null }],
    [
      'no recorded start token',
      (o) => ({ ...o, owner: { ...o.owner, pidStartToken: null } }),
      { owner: false, child: null },
    ],
    ['live child', (o) => ({ ...o, owner: { ...o.owner, childPid: 9 } }), { owner: false, child: true }],
    ['unproven child', (o) => ({ ...o, owner: { ...o.owner, childPid: 9 } }), { owner: false, child: null }],
    [
      'heartbeat renewed recently',
      (o) => ({ ...o, ownerHeartbeatAt: iso(5 * MIN - 59_000) }),
      { owner: false, child: null },
    ],
    ['heartbeat never recorded', (o) => ({ ...o, ownerHeartbeatAt: undefined }), { owner: false, child: null }],
    ['no blocked attempt', (o) => ({ ...o, landingBlockedAt: undefined }), { owner: false, child: null }],
    [
      'stale blocked attempt',
      (o) => ({ ...o, landingBlockedAt: iso(5 * MIN - BLOCKED_ATTEMPT_FRESH_MS - 1000) }),
      { owner: false, child: null },
    ],
    [
      'blocked attempt dated in the future',
      (o) => ({ ...o, landingBlockedAt: iso(5 * MIN + 5000) }),
      { owner: false, child: null },
    ],
  ])('keeps the 15 minute window on partial proof: %s', (_name, mutate, pids) => {
    const now = 5 * MIN;
    const record = mutate(owner(allSignals(now)));
    const result = at(record, now, pids);
    expect(result.fast).toBe(false);
    expect(result.windowMs).toBe(15 * MIN);
    expect(result.eligible).toBe(false);
  });

  it('requires the blocked attempt to be newer than the owner heartbeat', () => {
    const now = 5 * MIN;
    const base = owner({ ownerHeartbeatAt: iso(now - 3 * MIN) });
    const proof = (blockedAgo) =>
      fastWindowProof(
        { ...base, landingBlockedAt: iso(now - blockedAgo) },
        now,
        { owner: false, child: null },
        HEARTBEAT
      );
    expect(proof(3 * MIN - 1000).all).toBe(true);
    expect(proof(3 * MIN).blockedFresh).toBe(false);
    expect(proof(4 * MIN).blockedFresh).toBe(false);
  });

  it('accepts exactly two missed heartbeat periods and rejects fewer', () => {
    const now = 5 * MIN;
    const base = owner({ landingBlockedAt: iso(now - MIN) });
    const proof = (heartbeatAgo) =>
      fastWindowProof(
        { ...base, ownerHeartbeatAt: iso(now - heartbeatAgo) },
        now,
        { owner: false, child: null },
        HEARTBEAT
      );
    expect(proof(2 * HEARTBEAT - 1).heartbeatStale).toBe(false);
    expect(proof(2 * HEARTBEAT).heartbeatStale).toBe(true);
  });

  it('refuses a live owner, a live child, an unproven owner and an unrelated lease', () => {
    const ready = owner();
    expect(at(ready, 15 * MIN, { owner: true, child: null }).eligible).toBe(false);
    expect(at(ready, 15 * MIN, { owner: null, child: null }).eligible).toBe(false);
    const withChild = owner({ owner: { ...ready.owner, childPid: 7 } });
    expect(at(withChild, 15 * MIN, { owner: false, child: true }).eligible).toBe(false);
    expect(at(withChild, 15 * MIN, { owner: false, child: null }).eligible).toBe(false);
    expect(at(owner({ mode: 'recovery' }), 15 * MIN).eligible).toBe(false);
    expect(at(owner({ autoMergeFailoverAttempted: true }), 15 * MIN).eligible).toBe(false);
    expect(at(owner({ blockedRecoveryStartedAt: iso(1) }), 15 * MIN).eligible).toBe(false);
    expect(at(owner({ treeSha: 'nope' }), 15 * MIN).eligible).toBe(false);
  });

  it('requires the recorded observation to be for the current signature', () => {
    const result = evaluateRecoveryWindow(
      { ...owner(), mergeHeadLastObservedAt: iso(15 * MIN - 1000) },
      BLOCK_KINDS.CLEAN_MERGE_HEAD,
      15 * MIN,
      { owner: false, child: null },
      { ...timing, currentSignature: 'another-signature' }
    );
    expect(result.eligible).toBe(false);
    expect(result.reason).toContain('different blocked state');
  });

  it('refuses when the last observation is older than the continuity gap', () => {
    const result = evaluateRecoveryWindow(
      { ...owner(), mergeHeadLastObservedAt: iso(15 * MIN - GAP - 1) },
      BLOCK_KINDS.CLEAN_MERGE_HEAD,
      15 * MIN,
      { owner: false, child: null },
      timing
    );
    expect(result.eligible).toBe(false);
    expect(result.reason).toContain('not continuous');
  });

  it('keeps the unattended AUTO_MERGE failover on the default 15 minute window only', () => {
    const record = {
      mode: 'landing',
      autoMergeRecoveryReady: true,
      mainSha: 'a'.repeat(40),
      incomingSha: 'b'.repeat(40),
      treeSha: 'c'.repeat(40),
      autoMergeSignature: 's',
      autoMergeObservedSince: iso(0),
      autoMergeLastObservedAt: iso(0),
      landingBlockedAt: iso(5 * MIN - 1000),
      ownerHeartbeatAt: iso(0),
      owner: { branch: 'b', chatId: CHAT, pid: 1, pidStartToken: 't', childPid: null },
    };
    const live = (now) => ({ ...record, autoMergeLastObservedAt: iso(now) });
    expect(canRecoverOrphanAutoMerge(live(5 * MIN), 5 * MIN, { owner: false, child: null })).toBe(false);
    expect(canRecoverOrphanAutoMerge(live(15 * MIN - 1000), 15 * MIN - 1000, { owner: false, child: null })).toBe(
      false
    );
    expect(canRecoverOrphanAutoMerge(live(15 * MIN), 15 * MIN, { owner: false, child: null })).toBe(true);
    // A lease that records a landed commit is never an orphan merge to recover, whatever else it says.
    const landed = { ...live(15 * MIN), blockedRecoveryLandedSha: 'd'.repeat(40) };
    expect(canRecoverOrphanAutoMerge(landed, 15 * MIN, { owner: false, child: null })).toBe(false);
    // So is one whose landing could not be read back: main may already have moved.
    const unverified = { ...live(15 * MIN), landingUnverified: true };
    expect(canRecoverOrphanAutoMerge(unverified, 15 * MIN, { owner: false, child: null })).toBe(false);
  });
});

describe('continuity and classification (pure)', () => {
  const keys = { signature: 'sig', since: 'since', last: 'last' };

  it('keeps the window for an unchanged signature and resets on a change or a gap', () => {
    const first = observeSignature({}, keys, 's1', 0, GAP);
    const same = observeSignature(first, keys, 's1', 60_000, GAP);
    expect(same.since).toBe(first.since);
    expect(observeSignature(same, keys, 's2', 61_000, GAP).since).toBe(iso(61_000));
    expect(observeSignature(same, keys, 's1', 60_000 + GAP, GAP).since).toBe(first.since);
    expect(observeSignature(same, keys, 's1', 60_000 + GAP + 1, GAP).since).toBe(iso(60_000 + GAP + 1));
    expect(observeSignature(same, keys, null, 61_000, GAP)).not.toHaveProperty('since');
  });

  const pins = { mainSha: 'a'.repeat(40), incomingSha: 'b'.repeat(40), treeSha: 'c'.repeat(40) };
  const mergeState = (extra = {}) => ({
    branch: 'main',
    operations: [{ operation: 'merge', marker: 'MERGE_HEAD' }],
    dirty: true,
    statusEntries: ['M  feature.txt', 'A  other.txt'],
    statusEntryCount: 2,
    unmerged: [],
    ...extra,
  });
  const facts = { head: pins.mainSha, mergeHeads: [pins.incomingSha], indexMatchesTree: true };

  it('recognises a clean prepared merge only when every recorded pin matches', () => {
    const clean = classifyMergeBlock(mergeState(), facts, pins);
    expect(clean).toMatchObject({ kind: BLOCK_KINDS.CLEAN_MERGE_HEAD, recoverable: true });
    expect(clean.signature).toBe(pins.mainSha + ':' + pins.incomingSha + ':' + pins.treeSha);
    for (const bad of [
      { ...facts, head: 'd'.repeat(40) },
      { ...facts, mergeHeads: ['d'.repeat(40)] },
      { ...facts, mergeHeads: [pins.incomingSha, 'd'.repeat(40)] },
      { ...facts, mergeHeads: [] },
      { ...facts, indexMatchesTree: false },
    ]) {
      const result = classifyMergeBlock(mergeState(), bad, pins);
      expect(result).toMatchObject({ kind: BLOCK_KINDS.MERGE_PIN_MISMATCH, recoverable: false, signature: null });
    }
    expect(classifyMergeBlock(mergeState(), facts, { ...pins, treeSha: 'short' }).recoverable).toBe(false);
  });

  it('reports conflicts and dirty tracked files without ever marking them recoverable', () => {
    const conflicted = classifyMergeBlock(
      mergeState({ unmerged: ['base.txt'], statusEntries: ['UU base.txt'] }),
      facts,
      pins
    );
    expect(conflicted).toMatchObject({ kind: BLOCK_KINDS.CONFLICTED_MERGE, recoverable: false, signature: null });
    expect(conflicted.detail).toContain('1 unmerged');
    expect(classifyMergeBlock(mergeState({ statusEntries: ['AA x.txt'] }), facts, pins).kind).toBe(
      BLOCK_KINDS.CONFLICTED_MERGE
    );
    const dirty = classifyMergeBlock(mergeState({ statusEntries: ['M  a.txt', ' M b.txt'] }), facts, pins);
    expect(dirty).toMatchObject({ kind: BLOCK_KINDS.DIRTY_MERGE, recoverable: false, signature: null });
    expect(dirty.detail).toContain('1 tracked');
    expect(classifyMergeBlock(mergeState({ statusEntries: ['M  a.txt', '?? junk'] }), facts, pins).kind).toBe(
      BLOCK_KINDS.DIRTY_MERGE
    );
    expect(classifyMergeBlock(mergeState({ statusEntries: ['MM a.txt'] }), facts, pins).kind).toBe(
      BLOCK_KINDS.DIRTY_MERGE
    );
    expect(classifyMergeBlock(mergeState({ statusEntryCount: 500 }), facts, pins).kind).toBe(BLOCK_KINDS.DIRTY_MERGE);
  });

  // PEWORK-1405: a clean prepared merge with more staged paths than the 100-entry display must still be
  // judged on ALL of its paths. These build the state exactly as `mainGitState` does: the summary comes
  // from the whole list, then the display is capped.
  const stagedRows = (count) =>
    Array.from({ length: count }, (_, index) => `M  lane/f${String(index + 1).padStart(3, '0')}.txt`);
  const cappedState = (rows, extra = {}) =>
    mergeState({
      statusEntries: rows.slice(0, 100),
      statusEntryCount: rows.length,
      statusSummary: summarizeFullStatus(rows),
      ...extra,
    });

  it('summarises the whole porcelain list before any display cap and freezes the result', () => {
    const rows = [...stagedRows(137), ' M tail.txt', '?? stray.txt', 'UU conflict.txt', 'R  old.txt -> new.txt'];
    const summary = summarizeFullStatus(rows);
    expect(summary).toEqual({ complete: true, total: 141, conflicts: 1, dirtyTracked: 1, untracked: 1 });
    expect(Object.isFrozen(summary)).toBe(true);
    // Quoted names and renames stay one entry each: classification reads only the two status columns.
    expect(
      summarizeFullStatus([
        'A  "tab\\there.txt"',
        'A  "new\\nline.txt"',
        'R  "old name.txt" -> "new name.txt"',
        '?? "a b"',
      ])
    ).toEqual({ complete: true, total: 4, conflicts: 0, dirtyTracked: 0, untracked: 1 });
  });

  it.each([1, 99, 100, 101, 137, 5000])(
    'recognises a clean prepared merge of %i staged paths whatever the display cap',
    (count) => {
      const rows = stagedRows(count);
      const state = cappedState(rows);
      expect(state.statusEntries.length).toBe(Math.min(count, 100));
      const clean = classifyMergeBlock(state, facts, pins);
      expect(clean).toMatchObject({ kind: BLOCK_KINDS.CLEAN_MERGE_HEAD, recoverable: true });
      expect(clean.signature).toBe(pins.mainSha + ':' + pins.incomingSha + ':' + pins.treeSha);
    }
  );

  it.each([
    ['an unstaged change to a tracked file', ' M lane/f137.txt', BLOCK_KINDS.DIRTY_MERGE, '1 tracked'],
    ['a staged file that was edited again', 'MM lane/f137.txt', BLOCK_KINDS.DIRTY_MERGE, '1 tracked'],
    ['an untracked file', '?? stray.txt', BLOCK_KINDS.DIRTY_MERGE, '1 untracked'],
    ['a deleted tracked file', ' D lane/f137.txt', BLOCK_KINDS.DIRTY_MERGE, '1 tracked'],
    ['a staged add that was deleted again', 'AD lane/f137.txt', BLOCK_KINDS.DIRTY_MERGE, '1 tracked'],
    ['a rename that was edited again', 'RM old.txt -> lane/f137.txt', BLOCK_KINDS.DIRTY_MERGE, '1 tracked'],
    ['a type change in the work tree', ' T lane/f137.txt', BLOCK_KINDS.DIRTY_MERGE, '1 tracked'],
    ['an unmerged path the probe did not list', 'UU lane/f137.txt', BLOCK_KINDS.CONFLICTED_MERGE, '1 unmerged'],
  ])('refuses %s that sits past the display cap', (_name, tailRow, kind, detail) => {
    const rows = [...stagedRows(136), tailRow];
    const state = cappedState(rows);
    // The offending row is NOT on display: only the summary can know about it.
    expect(state.statusEntries).not.toContain(tailRow);
    const result = classifyMergeBlock(state, facts, pins);
    expect(result).toMatchObject({ kind, recoverable: false, signature: null });
    expect(result.detail).toContain(detail);
  });

  it.each(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'])(
    'refuses the %s conflict code past the display cap through the summary alone',
    (code) => {
      const rows = [...stagedRows(136), `${code} lane/f137.txt`];
      const state = cappedState(rows);
      expect(state.unmerged).toEqual([]);
      expect(state.statusEntries).not.toContain(rows.at(-1));
      expect(classifyMergeBlock(state, facts, pins)).toMatchObject({
        kind: BLOCK_KINDS.CONFLICTED_MERGE,
        recoverable: false,
        signature: null,
      });
    }
  );

  it('never fills in a status summary: every missing, malformed or inconsistent one fails closed', () => {
    const rows = stagedRows(137);
    const good = summarizeFullStatus(rows);
    const refused = (extra) => {
      const result = classifyMergeBlock(cappedState(rows, extra), facts, pins);
      expect(result, JSON.stringify(extra)).toMatchObject({ recoverable: false, signature: null });
      expect(result.kind, JSON.stringify(extra)).not.toBe(BLOCK_KINDS.CLEAN_MERGE_HEAD);
      return result;
    };
    // Old shape, count above the entries on display: truncated, so not provably clean.
    expect(refused({ statusSummary: undefined })).toMatchObject({ kind: BLOCK_KINDS.DIRTY_MERGE });
    expect(refused({ statusSummary: undefined }).detail).toContain('truncated');
    for (const statusSummary of [
      null,
      'complete',
      [],
      {},
      { ...good, complete: false },
      { ...good, complete: 'true' },
      { ...good, total: '137' },
      { ...good, total: Number.NaN },
      { ...good, total: Number.POSITIVE_INFINITY },
      { ...good, total: -1 },
      { ...good, total: 137.5 },
      { ...good, total: 136 },
      { ...good, total: 138 },
      { ...good, conflicts: '0' },
      { ...good, dirtyTracked: undefined },
      { ...good, untracked: null },
      { ...good, conflicts: 200 },
      { ...good, dirtyTracked: -1 },
    ]) {
      expect(refused({ statusSummary }).kind).toBe(BLOCK_KINDS.OTHER);
    }
    // The count is not coerced either, and a missing count is not zero.
    for (const statusEntryCount of ['137', 137.5, Number.NaN, -1, null, undefined, 136, 138]) {
      expect(refused({ statusEntryCount }).kind).toBe(BLOCK_KINDS.OTHER);
    }
    // A summary cannot vouch for entries on display that say otherwise, and the display cannot outgrow it.
    expect(refused({ statusEntries: [...rows.slice(0, 99), ' M lane/f100.txt'] }).kind).toBe(BLOCK_KINDS.DIRTY_MERGE);
    const whole = stagedRows(50);
    const lying = mergeState({
      statusEntries: whole,
      statusEntryCount: 50,
      statusSummary: { complete: true, total: 50, conflicts: 0, dirtyTracked: 1, untracked: 0 },
    });
    expect(classifyMergeBlock(lying, facts, pins)).toMatchObject({ kind: BLOCK_KINDS.OTHER, recoverable: false });
    expect(
      classifyMergeBlock(
        mergeState({
          statusEntries: whole,
          statusEntryCount: 50,
          statusSummary: { ...summarizeFullStatus(whole), total: 40 },
        }),
        facts,
        pins
      ).recoverable
    ).toBe(false);
    // A display longer than the whole list is inconsistent even when the recorded count agrees with the summary.
    const longDisplay = mergeState({
      statusEntries: stagedRows(50),
      statusEntryCount: 40,
      statusSummary: { complete: true, total: 40, conflicts: 0, dirtyTracked: 0, untracked: 0 },
    });
    expect(classifyMergeBlock(longDisplay, facts, pins)).toMatchObject({ kind: BLOCK_KINDS.OTHER, recoverable: false });
    // An entry that is not a string is refused even when it would stringify like a clean row.
    expect(refused({ statusEntries: [...rows.slice(0, 99), ['A  x']] }).kind).toBe(BLOCK_KINDS.OTHER);
    // Missing or malformed entry lists and probe answers are unknown, never "empty".
    for (const extra of [
      { statusEntries: undefined },
      { statusEntries: 'M  a.txt' },
      { statusEntries: [...rows.slice(0, 99), 7] },
      { unmerged: undefined },
      { unmerged: null },
      { unmerged: 'none' },
    ]) {
      refused(extra);
    }
  });

  it('still trusts an untruncated state from before the summary existed, and only that', () => {
    expect(classifyMergeBlock(mergeState(), facts, pins).recoverable).toBe(true);
    expect(classifyMergeBlock(mergeState({ statusEntryCount: 1 }), facts, pins).recoverable).toBe(false);
    expect(classifyMergeBlock(mergeState({ statusEntryCount: '2' }), facts, pins).recoverable).toBe(false);
    expect(classifyMergeBlock(mergeState({ statusEntryCount: undefined }), facts, pins).recoverable).toBe(false);
  });

  it('does not treat other operations or another branch as a prepared merge', () => {
    expect(classifyMergeBlock(mergeState({ branch: 'feature' }), facts, pins).kind).toBe(BLOCK_KINDS.OTHER);
    expect(classifyMergeBlock(mergeState({ operations: [] }), facts, pins).kind).toBe(BLOCK_KINDS.OTHER);
    expect(
      classifyMergeBlock(
        mergeState({
          operations: [
            { operation: 'merge', marker: 'MERGE_HEAD' },
            { operation: 'rebase', marker: 'rebase-merge' },
          ],
        }),
        facts,
        pins
      ).kind
    ).toBe(BLOCK_KINDS.OTHER);
    expect(summarizeStatusEntries(['M  a', 'A  b', 'R  c -> d'])).toEqual({
      conflicts: 0,
      dirtyTracked: 0,
      untracked: 0,
    });
  });

  it('rate limits the note per signature and names the one-command recovery', () => {
    const record = { recoverableNote: { signature: 's', at: iso(1000) } };
    expect(mayPostRecoverableNote({}, 's', 5)).toBe(true);
    expect(mayPostRecoverableNote(record, 's', 1000 + RECOVERABLE_NOTE_INTERVAL_MS - 1)).toBe(false);
    expect(mayPostRecoverableNote(record, 's', 1000 + RECOVERABLE_NOTE_INTERVAL_MS)).toBe(true);
    expect(mayPostRecoverableNote(record, 'other', 1001)).toBe(true);
    expect(recoveryCommand(LEASE)).toBe('npm run main:landing -- recover-blocked --token ' + LEASE);
  });
});

describe('detection and reporting on a real prepared merge', () => {
  it('reports a clean MERGE_HEAD, observes it continuously and posts one rate limited note', () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 20), base);
    const posted = [];
    const post = (_paths, message) => {
      posted.push(message);
      return true;
    };
    const before = snapshot(f.mainPath, f.paths.mainGitDir);

    const report = (options) =>
      reportBlockedRecovery(f.paths, { ...options, selfProcessStartTokenImpl: () => 'fixture-token' });
    const first = report({ now: base, post });
    expect(first).toMatchObject({ kind: BLOCK_KINDS.CLEAN_MERGE_HEAD, recoverable: true, eligible: true, fast: false });
    expect(first.command).toBe(recoveryCommand(LEASE));
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain('recover-blocked action');
    expect(posted[0]).toContain(LEASE);
    // Like the four-hour alert, the note does not print confirmation flags as a copy-paste default.
    expect(posted[0]).not.toContain('--');
    expect(posted[0]).toContain('paid, confirmed agent');
    expect(posted[0]).toContain('Free agents: observe and report only');
    expect(f.read().mergeHeadLastObservedAt).toBe(iso(base));
    expect(f.read().mergeHeadObservedSince).toBe(iso(base - 20 * MIN));

    report({ now: base + 30_000, post });
    report({ now: base + RECOVERABLE_NOTE_INTERVAL_MS - 1000, post });
    expect(posted).toHaveLength(1);
    // Keep the observation continuous across the interval, as the watcher's polling does.
    const later = base + RECOVERABLE_NOTE_INTERVAL_MS;
    writeFileSync(
      join(f.paths.lockDir, 'owner.json'),
      JSON.stringify({
        ...f.read(),
        mergeHeadObservedSince: iso(later - 20 * MIN),
        mergeHeadLastObservedAt: iso(later - 10_000),
      })
    );
    report({ now: later, post });
    expect(posted).toHaveLength(2);
    // Detection is read only: the damaged checkout and its Git administration are untouched.
    expect(snapshot(f.mainPath, f.paths.mainGitDir)).toEqual(before);
    expect(git(f.fixture, ['worktree', 'list']).split('\n')).toHaveLength(2);
  });

  it('starts a fresh observation after a gap longer than the continuity rule', () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner({ ...observing(f, base, 20), mergeHeadLastObservedAt: iso(base - GAP - 1) }, base);
    const report = reportBlockedRecovery(f.paths, { now: base, post: () => true });
    expect(f.read().mergeHeadObservedSince).toBe(iso(base));
    expect(report.eligible).toBe(false);
    expect(report.reason).toContain('observed 0s');
  });

  it('does not post while the window is open, the owner is alive, or the owner is unknown', () => {
    const f = makeFixture();
    const base = Date.now();
    const post = vi.fn(() => true);
    f.writeOwner(observing(f, base, 14), base);
    expect(reportBlockedRecovery(f.paths, { now: base, post }).eligible).toBe(false);
    f.writeOwner(
      {
        ...observing(f, base, 20),
        owner: { ...ownerRecord(f, base, {}).owner, pid: process.pid, pidStartToken: null },
      },
      base
    );
    expect(reportBlockedRecovery(f.paths, { now: base, post }).ownerProcess).toBe('alive');
    f.writeOwner(
      { ...observing(f, base, 20), owner: { ...ownerRecord(f, base, {}).owner, host: 'another-host.invalid' } },
      base
    );
    expect(reportBlockedRecovery(f.paths, { now: base, post }).ownerProcess).toBe('unknown');
    expect(post).not.toHaveBeenCalled();
  });

  it('reports a conflicted merge with its exact state and never marks it recoverable', async () => {
    const f = makeFixture({ kind: 'conflict' });
    const base = Date.now();
    f.writeOwner({}, base);
    const posted = [];
    const report = reportBlockedRecovery(f.paths, {
      now: base,
      post: (_paths, message) => posted.push(message) > 0,
    });
    expect(report).toMatchObject({
      kind: BLOCK_KINDS.CONFLICTED_MERGE,
      recoverable: false,
      eligible: false,
      command: null,
    });
    expect(report.detail).toContain('unmerged');
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain('REPORT ONLY');
    expect(posted[0]).not.toContain('recover-blocked');
    const before = snapshot(f.mainPath, f.paths.mainGitDir);
    await expect(recoverBlocked(f.paths, confirmed, recoveryDeps(f, base).deps)).rejects.toThrow(
      /never recovers.*conflicted-merge/
    );
    expect(snapshot(f.mainPath, f.paths.mainGitDir)).toEqual(before);
  });

  it('reports dirty tracked files and untracked files without recovering', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 30), base);
    writeFileSync(join(f.mainPath, 'feature.txt'), 'edited after the merge was prepared\n');
    const dirty = reportBlockedRecovery(f.paths, { now: base, post: () => true });
    expect(dirty).toMatchObject({ kind: BLOCK_KINDS.DIRTY_MERGE, recoverable: false });
    await expect(recoverBlocked(f.paths, confirmed, recoveryDeps(f, base).deps)).rejects.toThrow(/dirty-merge/);

    git(f.mainPath, ['checkout', '--', 'feature.txt']);
    writeFileSync(join(f.mainPath, 'stray.txt'), 'untracked\n');
    expect(reportBlockedRecovery(f.paths, { now: base, post: () => true }).kind).toBe(BLOCK_KINDS.DIRTY_MERGE);
    expect(existsSync(join(f.mainPath, 'stray.txt'))).toBe(true);
  });

  it('reports a prepared merge whose recorded pins do not match', async () => {
    const f = makeFixture();
    const base = Date.now();
    for (const key of ['mainSha', 'incomingSha', 'treeSha']) {
      f.writeOwner({ ...observing(f, base, 30), [key]: 'e'.repeat(40) }, base);
      const report = reportBlockedRecovery(f.paths, { now: base, post: () => true });
      expect(report.kind).toBe(BLOCK_KINDS.MERGE_PIN_MISMATCH);
      await expect(recoverBlocked(f.paths, confirmed, recoveryDeps(f, base).deps)).rejects.toThrow(
        /merge-pin-mismatch/
      );
    }
  });

  it('clears the merge-head observation when the state is no longer a recoverable merge', () => {
    const f = makeFixture({ kind: 'none' });
    const base = Date.now();
    f.writeOwner(observing(f, base, 30), base);
    expect(reportBlockedRecovery(f.paths, { now: base, post: () => true })).toBeNull();
    expect(f.read()).not.toHaveProperty('mergeHeadSignature');
    expect(f.read()).not.toHaveProperty('mergeHeadObservedSince');
  });

  it('records the blocked landing attempt that a refused land leaves on the lease', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 20), base);
    const options = {
      'main-sha': f.mainSha,
      'incoming-sha': f.incomingSha,
      'tree-sha': f.treeSha,
      branch: 'feature-lane',
      chat: CHAT,
    };
    const before = Date.now();
    await expect(
      land(f.paths, options, f.mainPath, {
        watcherStarter: async () => {},
        acquireLock: async () => ({ protected: true, release: async () => {} }),
      })
    ).rejects.toThrow(/designated main is blocked/);
    const marker = Date.parse(f.read().landingBlockedAt);
    expect(marker).toBeGreaterThanOrEqual(before);
    expect(marker).toBeLessThanOrEqual(Date.now());
    const proof = fastWindowProof(f.read(), Date.now(), { owner: false, child: null }, HEARTBEAT);
    expect(proof.blockedFresh).toBe(true);
  });

  it('lets the owner heartbeat renew its own timestamp and keep the blocked marker and observation', () => {
    const f = makeFixture({ kind: 'none' });
    const base = Date.now();
    const record = f.writeOwner({ landingBlockedAt: iso(base - 1000), ...observing(f, base, 3) }, base);
    const live = { ...ownerRecord(f, base, {}) };
    delete live.mergeHeadSignature;
    heartbeat(f.paths, live, 'still working', null);
    const written = f.read();
    expect(Date.parse(written.ownerHeartbeatAt)).toBeGreaterThan(Date.parse(record.ownerHeartbeatAt));
    expect(written.ownerHeartbeatAt).toBe(written.heartbeatAt);
    expect(written.landingBlockedAt).toBe(record.landingBlockedAt);
    expect(written.mergeHeadSignature).toBe(f.signature);
  });

  it('observes and reports in the detached watcher but never recovers a merge head', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner({}, base);
    let polls = 0;
    const acquireLandLock = vi.fn();
    const canRecover = vi.fn(() => true);
    await expect(
      watch(f.paths, LEASE, {
        sleep: async () => {
          polls += 1;
          if (polls > 2) throw new Error('stop the watcher fixture');
        },
        now: () => base + polls * 30_000,
        notifyIfDueImpl: () => {},
        canRecoverOrphanAutoMergeImpl: canRecover,
        recoveryOptions: { acquireLandLock },
      })
    ).rejects.toThrow('stop the watcher fixture');
    expect(f.read().mergeHeadSignature).toBe(f.signature);
    expect(f.read().mergeHeadObservedSince).toBeTruthy();
    expect(f.read().autoMergeFailoverAttempted).not.toBe(true);
    expect(acquireLandLock).not.toHaveBeenCalled();
    expect(canRecover).not.toHaveBeenCalled();
    expect(git(f.fixture, ['worktree', 'list']).split('\n')).toHaveLength(2);
  });

  it('shows the blocked recovery state in status --json', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 3), base);
    const chunks = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    const code = await main(['status', '--json'], { cwd: f.mainPath });
    vi.restoreAllMocks();
    expect(code).toBe(0);
    const summary = JSON.parse(chunks.join(''));
    expect(summary.blockedRecovery).toMatchObject({
      kind: BLOCK_KINDS.CLEAN_MERGE_HEAD,
      recoverable: true,
      eligible: false,
    });
  });
});

describe('a prepared merge with more staged paths than the status display (PEWORK-1405)', () => {
  const observedFor = (f, base) => f.writeOwner(observing(f, base, 20), base);
  const porcelain = (f) =>
    git(f.mainPath, ['status', '--porcelain=v1', '--untracked-files=all']).split('\n').filter(Boolean);
  const report = (f, base) =>
    reportBlockedRecovery(f.paths, { now: base, post: () => true, selfProcessStartTokenImpl: () => 'fixture-token' });

  it.each([100, 101, 137])('is recoverable for %i clean staged paths and changes nothing on disk', (count) => {
    const f = makeFixture({ stagedFiles: count });
    const base = Date.now();
    observedFor(f, base);
    expect(porcelain(f)).toHaveLength(count);
    expect(porcelain(f).every((row) => row.startsWith('A  '))).toBe(true);
    const before = snapshot(f.mainPath, f.paths.mainGitDir);
    const result = report(f, base);
    expect(result).toMatchObject({ kind: BLOCK_KINDS.CLEAN_MERGE_HEAD, recoverable: true, eligible: true });
    expect(result.command).toBe(recoveryCommand(LEASE));
    // Detection stays read only, however many paths it classified.
    expect(snapshot(f.mainPath, f.paths.mainGitDir)).toEqual(before);
  });

  it('keeps names with spaces, tabs, newlines and a rename on one entry each', () => {
    const f = makeFixture({ stagedFiles: 137, specialNames: true });
    const base = Date.now();
    observedFor(f, base);
    const rows = porcelain(f);
    expect(rows.length).toBeGreaterThan(100);
    expect(rows.some((row) => row.startsWith('R  old-name.txt -> lane/renamed.txt'))).toBe(true);
    if (process.platform !== 'win32') expect(rows.some((row) => row.includes('\\n'))).toBe(true);
    expect(report(f, base)).toMatchObject({ kind: BLOCK_KINDS.CLEAN_MERGE_HEAD, recoverable: true, eligible: true });
  });

  it.each([
    [
      'an unstaged edit to a tracked file',
      (f) => writeFileSync(join(f.mainPath, 'lane/f137.txt'), 'edited after the merge was prepared\n'),
      BLOCK_KINDS.DIRTY_MERGE,
      /1 tracked/,
    ],
    [
      'an untracked file',
      (f) => writeFileSync(join(f.mainPath, 'zz-stray.txt'), 'untracked\n'),
      BLOCK_KINDS.DIRTY_MERGE,
      /1 untracked/,
    ],
  ])('refuses %s after row 100 and never recovers it', async (_name, dirty, kind, detail) => {
    const f = makeFixture({ stagedFiles: 137 });
    const base = Date.now();
    observedFor(f, base);
    dirty(f);
    const rows = porcelain(f);
    expect(rows.length).toBeGreaterThan(100);
    expect(rows.slice(0, 100).every((row) => row.startsWith('A  '))).toBe(true);
    const result = report(f, base);
    expect(result).toMatchObject({ kind, recoverable: false, command: null });
    expect(result.detail).toMatch(detail);
    await expect(recoverBlocked(f.paths, confirmed, recoveryDeps(f, base).deps)).rejects.toThrow(new RegExp(kind));
  });

  // The independent unmerged-path probe is what refuses this real conflict; the summary's own conflict path is
  // pinned by the pure `refuses the <code> conflict code past the display cap through the summary alone` cases.
  it('refuses a conflict in the last row (via the unmerged probe) and a prepared merge whose index no longer matches', async () => {
    const f = makeFixture({ kind: 'conflict', stagedFiles: 137, conflictFile: 'zz-tail.txt' });
    const base = Date.now();
    observedFor(f, base);
    expect(porcelain(f).length).toBeGreaterThan(100);
    expect(report(f, base)).toMatchObject({ kind: BLOCK_KINDS.CONFLICTED_MERGE, recoverable: false });

    const g = makeFixture({ stagedFiles: 137 });
    g.writeOwner({ ...observing(g, base, 20), treeSha: 'e'.repeat(40) }, base);
    expect(report(g, base)).toMatchObject({ kind: BLOCK_KINDS.MERGE_PIN_MISMATCH, recoverable: false });
    await expect(recoverBlocked(g.paths, confirmed, recoveryDeps(g, base).deps)).rejects.toThrow(/merge-pin-mismatch/);
  });

  it('keeps exactly the first 100 rows on display, the exact count and the whole summary for 137 staged paths', async () => {
    const f = makeFixture({ stagedFiles: 137 });
    observedFor(f, Date.now());
    const chunks = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    const code = await main(['status', '--json'], { cwd: f.mainPath });
    vi.restoreAllMocks();
    expect(code).toBe(0);
    const { gitState } = JSON.parse(chunks.join(''));
    expect(gitState.statusEntries).toEqual(porcelain(f).slice(0, 100));
    expect(gitState.statusEntryCount).toBe(137);
    expect(gitState.statusSummary).toEqual({ complete: true, total: 137, conflicts: 0, dirtyTracked: 0, untracked: 0 });
  });

  it('reads a prepared merge without rewriting the index, even when every staged file looks touched', () => {
    const f = makeFixture({ stagedFiles: 137 });
    const base = Date.now();
    observedFor(f, base);
    // A newer modification time makes a plain `git status` want to refresh and rewrite the index; the read must not.
    const touched = new Date(base + 3_600_000);
    for (const row of porcelain(f)) utimesSync(join(f.mainPath, row.slice(3)), touched, touched);
    const index = join(f.paths.mainGitDir, 'index');
    const before = readFileSync(index);
    expect(report(f, base)).toMatchObject({ kind: BLOCK_KINDS.CLEAN_MERGE_HEAD, recoverable: true });
    expect(readFileSync(index).equals(before)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('never reads a failed git status as an empty, clean list', () => {
    const f = makeFixture({ stagedFiles: 137 });
    const base = Date.now();
    observedFor(f, base);
    // A `git` ahead of the real one on PATH that dies on `status` (as a killed or crashed git does) while the flag exists.
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    const standIn = join(f.fixture, 'git-stand-in');
    mkdirSync(standIn);
    const flag = join(standIn, 'fail-status');
    writeFileSync(
      join(standIn, 'git'),
      [
        '#!/bin/sh',
        `if [ -f "${flag}" ]; then for arg in "$@"; do [ "$arg" = "status" ] && exit 128; done; fi`,
        `exec "${realGit}" "$@"`,
        '',
      ].join('\n')
    );
    chmodSync(join(standIn, 'git'), 0o755);
    vi.stubEnv('PATH', standIn + ':' + process.env.PATH);
    expect(report(f, base)).toMatchObject({ kind: BLOCK_KINDS.CLEAN_MERGE_HEAD }); // the stand-in is transparent
    writeFileSync(flag, 'x');
    expect(() => report(f, base)).toThrow(/status/);
  });
});

describe('recover-blocked (paid, confirmed actor)', () => {
  it.each([
    ['both flags', { flags: new Set(), token: LEASE, ...attestation }],
    ['the owner-stopped flag', { flags: new Set(['confirm-paid-actor']), token: LEASE, ...attestation }],
    ['the paid-actor flag', { flags: new Set(['confirm-owner-stopped']), token: LEASE, ...attestation }],
  ])('refuses without %s and changes nothing', async (_name, options) => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 30), base);
    const before = snapshot(f.mainPath, f.paths.mainGitDir);
    const lease = readFileSync(join(f.paths.lockDir, 'owner.json'), 'utf8');
    await expect(recoverBlocked(f.paths, options, recoveryDeps(f, base).deps)).rejects.toThrow(
      /requires --confirm-owner-stopped/
    );
    expect(snapshot(f.mainPath, f.paths.mainGitDir)).toEqual(before);
    expect(readFileSync(join(f.paths.lockDir, 'owner.json'), 'utf8')).toBe(lease);
  });

  it('refuses a token for another lease and a lease that is not a landing lease', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 30), base);
    await expect(
      recoverBlocked(f.paths, { ...confirmed, token: 'another-lease' }, recoveryDeps(f, base).deps)
    ).rejects.toThrow('lease token does not match');
    f.writeOwner({ ...observing(f, base, 30), mode: 'recovery' }, base);
    await expect(recoverBlocked(f.paths, confirmed, recoveryDeps(f, base).deps)).rejects.toThrow('recovery-owned');
  });

  it.each([
    ['live owner', { owner: true, child: null }],
    ['unproven owner', { owner: null, child: null }],
  ])('refuses a %s and leaves the checkout and lease unchanged', async (_name, pids) => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 30), base);
    const before = snapshot(f.mainPath, f.paths.mainGitDir);
    const { deps } = recoveryDeps(f, base, { pidStates: () => pids });
    await expect(recoverBlocked(f.paths, confirmed, deps)).rejects.toThrow(/live or cannot be proven stopped/);
    expect(snapshot(f.mainPath, f.paths.mainGitDir)).toEqual(before);
    expect(f.read().autoMergeFailoverAttempted).not.toBe(true);
    expect(git(f.fixture, ['worktree', 'list']).split('\n')).toHaveLength(2);
  });

  it('refuses a live child', async () => {
    const f = makeFixture();
    const base = Date.now();
    const record = ownerRecord(f, base, observing(f, base, 30));
    f.writeOwner(
      { owner: { ...record.owner, childPid: 424242, childStartToken: 'c' }, ...observing(f, base, 30) },
      base
    );
    const { deps } = recoveryDeps(f, base, { pidStates: () => ({ owner: false, child: true }) });
    await expect(recoverBlocked(f.paths, confirmed, deps)).rejects.toThrow(/child process is live/);
  });

  it('refuses at 14:59 of continuous observation and recovers at exactly 15:00', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner({ ...observing(f, base, 15), mergeHeadObservedSince: iso(base - 15 * MIN + 1) }, base);
    await expect(recoverBlocked(f.paths, confirmed, recoveryDeps(f, base).deps)).rejects.toThrow(
      /not allowed yet.*default window/
    );
    expect(f.read().autoMergeFailoverAttempted).not.toBe(true);

    f.writeOwner(observing(f, base, 15), base);
    const { deps, landed } = recoveryDeps(f, base);
    const quiet = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await expect(recoverBlocked(f.paths, confirmed, deps)).resolves.toBe(0);
    quiet.mockRestore();
    expect(landed).toHaveLength(1);
  });

  it('uses the fast window only with every signal, and a partial proof keeps 15 minutes', async () => {
    const f = makeFixture();
    const base = Date.now();
    const fast = { landingBlockedAt: iso(base - 60_000), ownerHeartbeatAt: iso(base - 3 * MIN) };
    f.writeOwner({ ...fast, ...observing(f, base, 5), mergeHeadObservedSince: iso(base - 5 * MIN + 1) }, base);
    await expect(recoverBlocked(f.paths, confirmed, recoveryDeps(f, base).deps)).rejects.toThrow(
      /not allowed yet.*\(fast window\)/
    );

    // Same 5 minutes of observation but no blocked landing attempt: still the 15 minute window.
    f.writeOwner({ ...observing(f, base, 5), ownerHeartbeatAt: fast.ownerHeartbeatAt }, base);
    await expect(recoverBlocked(f.paths, confirmed, recoveryDeps(f, base).deps)).rejects.toThrow(/default window/);

    f.writeOwner({ ...fast, ...observing(f, base, 5) }, base);
    const { deps, landed } = recoveryDeps(f, base);
    const quiet = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await expect(recoverBlocked(f.paths, confirmed, deps)).resolves.toBe(0);
    quiet.mockRestore();
    expect(landed).toHaveLength(1);
  });

  it('restarts the window after a continuity gap instead of trusting the old observation', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner({ ...observing(f, base, 30), mergeHeadLastObservedAt: iso(base - GAP - 1) }, base);
    await expect(recoverBlocked(f.paths, confirmed, recoveryDeps(f, base).deps)).rejects.toThrow(/observed 0s/);
    expect(f.read().mergeHeadObservedSince).toBe(iso(base));
  });

  it('recovers into a replacement worktree, leaves the damaged checkout byte for byte, and is idempotent', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 20), base);
    const before = snapshot(f.mainPath, f.paths.mainGitDir);
    const { deps, landed, notes } = recoveryDeps(f, base);
    const chunks = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });

    await expect(recoverBlocked(f.paths, confirmed, deps)).resolves.toBe(0);
    write.mockRestore();

    expect(snapshot(f.mainPath, f.paths.mainGitDir)).toEqual(before);
    expect(existsSync(join(f.mainPath, '.git'))).toBe(true);
    expect(readFileSync(join(f.paths.mainGitDir, 'MERGE_HEAD'), 'utf8').trim()).toBe(f.incomingSha);
    expect(landed).toHaveLength(1);
    const replacementPath = landed[0].path;
    expect(existsSync(replacementPath)).toBe(true);
    // Compare real paths: on Windows git reports forward slashes, another drive-letter case or an 8.3 short name,
    // so a raw string prefix of the fixture path is not a portable test of "inside the managed worktrees directory".
    const managed = realpathSync.native(join(f.fixture, '.kilo', 'worktrees'));
    const replacement = realpathSync.native(replacementPath);
    const insideManaged = relative(managed, replacement);
    expect(insideManaged).toBe(basename(replacement));
    expect(insideManaged).toMatch(/^main-landing-recovery-/);
    expect(git(replacementPath, ['status', '--porcelain'])).toBe('');
    expect(git(replacementPath, ['rev-parse', 'HEAD'])).toBe(f.mainSha);
    expect(landed[0].pins).toEqual({
      mainSha: f.mainSha,
      incomingSha: f.incomingSha,
      treeSha: f.treeSha,
      branch: 'feature-lane',
      chatId: CHAT,
    });
    // The lease is released and the previous owner record is archived.
    expect(existsSync(f.paths.lockDir)).toBe(false);
    expect(existsSync(join(f.paths.archiveDir, LEASE + '.recover-blocked.json'))).toBe(true);
    expect(notes).toHaveLength(1);
    const receipt = chunks.join('');
    expect(receipt).toContain('recover-blocked receipt');
    expect(receipt).toContain('actor: chat ' + CHAT + ', model gpt-6-luna xhigh');
    expect(receipt).toContain('found: clean-merge-head');
    expect(receipt).toContain('created: replacement main worktree ' + replacementPath);
    expect(receipt).toContain('untouched: damaged checkout ' + f.mainPath);
    expect(receipt).toContain('roll back:');

    // A second run finds no lease and changes nothing.
    const again = recoveryDeps(f, base);
    const second = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await expect(recoverBlocked(f.paths, confirmed, again.deps)).resolves.toBe(0);
    second.mockRestore();
    expect(again.landed).toHaveLength(0);
    expect(git(f.fixture, ['worktree', 'list']).split('\n')).toHaveLength(3);
  });

  it('restores the lease and allows a retry when no replacement worktree could be created', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 20), base);
    const before = snapshot(f.mainPath, f.paths.mainGitDir);
    const failing = recoveryDeps(f, base, {
      run: async (command, args, options) => {
        options.onPid?.(null);
        if (command === 'git' && args.includes('worktree')) return { code: 1 };
        return { code: 0 };
      },
    });
    await expect(recoverBlocked(f.paths, confirmed, failing.deps)).rejects.toThrow(/before any replacement existed/);
    const lease = f.read();
    expect(lease.autoMergeFailoverAttempted).toBeFalsy();
    expect(lease).not.toHaveProperty('previousOwner');
    expect(lease).not.toHaveProperty('blockedRecoveryStartedAt');
    expect(lease.owner.pid).toBe(0x7fffffff);
    // The claim's heartbeat is rolled back so the attempt does not look like a sign of life.
    expect(lease.ownerHeartbeatAt).toBe(iso(base - 5 * MIN));
    expect(lease).not.toHaveProperty('blockedRecoveryActor');
    expect(lease).not.toHaveProperty('blockedRecoveryPreviousHeartbeat');
    expect(snapshot(f.mainPath, f.paths.mainGitDir)).toEqual(before);

    f.writeOwner(observing(f, base, 20), base);
    const retry = recoveryDeps(f, base);
    const quiet = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await expect(recoverBlocked(f.paths, confirmed, retry.deps)).resolves.toBe(0);
    quiet.mockRestore();
  });

  it('keeps the lease and both checkouts when the landing fails after the replacement exists, and refuses a second replacement', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 20), base);
    const before = snapshot(f.mainPath, f.paths.mainGitDir);
    const failing = recoveryDeps(f, base, {
      runLanding: async () => {
        throw new Error('hooks rejected the reviewed commit');
      },
    });
    await expect(recoverBlocked(f.paths, confirmed, failing.deps)).rejects.toThrow(
      /failed after creating replacement.*hooks rejected/
    );
    expect(existsSync(f.paths.lockDir)).toBe(true);
    expect(f.read().owner.pid).toBe(0x7fffffff);
    expect(f.read().step).toContain('recover-blocked failed after creating a replacement');
    // The watcher keys off this flag, so it must stay set once a replacement exists.
    expect(f.read().autoMergeFailoverAttempted).toBe(true);
    expect(f.read().blockedRecoveryActor).toEqual({ chatId: CHAT, model: 'gpt-6-luna', reasoning: 'xhigh' });
    expect(snapshot(f.mainPath, f.paths.mainGitDir)).toEqual(before);
    const worktrees = git(f.fixture, ['worktree', 'list']).split('\n').length;

    await expect(recoverBlocked(f.paths, confirmed, recoveryDeps(f, base).deps)).rejects.toThrow(/already started/);
    expect(git(f.fixture, ['worktree', 'list']).split('\n')).toHaveLength(worktrees);
  });
});

describe('a paid recovery agent on any model (PEWORK-1511)', () => {
  const HAIKU = 'claude-haiku-5-5';
  const haiku = {
    flags: new Set(['confirm-owner-stopped', 'confirm-paid-actor']),
    token: LEASE,
    chat: CHAT,
    model: HAIKU,
  };

  it('recover-blocked accepts a Haiku actor that states no reasoning level, and records exactly what it said', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 20), base);
    const failing = recoveryDeps(f, base, {
      runLanding: async () => {
        throw new Error('hooks rejected the reviewed commit');
      },
    });

    await expect(recoverBlocked(f.paths, haiku, failing.deps)).rejects.toThrow(/failed after creating replacement/);

    expect(f.read().blockedRecoveryActor).toEqual({ chatId: CHAT, model: HAIKU, reasoning: null });
  });

  it('recover-blocked prints the model without a reasoning level it was not given', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 20), base);
    const { deps } = recoveryDeps(f, base);
    const chunks = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });

    try {
      await expect(recoverBlocked(f.paths, haiku, deps)).resolves.toBe(0);
    } finally {
      write.mockRestore();
    }

    expect(chunks.join('')).toContain('actor: chat ' + CHAT + ', model ' + HAIKU + ' (self-attested)');
    expect(chunks.join('')).not.toMatch(/null|undefined/);
  });

  it('recover-blocked keeps a stated reasoning level for any model', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 20), base);
    const { deps } = recoveryDeps(f, base);
    const chunks = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });

    try {
      await expect(recoverBlocked(f.paths, { ...haiku, reasoning: 'medium' }, deps)).resolves.toBe(0);
    } finally {
      write.mockRestore();
    }

    expect(chunks.join('')).toContain('model ' + HAIKU + ' medium (self-attested)');
  });

  it('recover-blocked prints no control characters from the model or reasoning text', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 20), base);
    const { deps } = recoveryDeps(f, base);
    const chunks = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });

    try {
      await expect(
        recoverBlocked(f.paths, { ...haiku, model: 'haiku\u001b[2J', reasoning: 'low\tfast' }, deps)
      ).resolves.toBe(0);
    } finally {
      write.mockRestore();
    }

    const receipt = chunks.join('');
    expect(receipt).toContain('model haiku [2J low fast (self-attested)');
    expect(receipt).not.toContain('\u001b');
  });

  it('recover-blocked still refuses a Haiku actor without the paid-actor confirmation and changes nothing', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 30), base);
    const before = snapshot(f.mainPath, f.paths.mainGitDir);
    const lease = readFileSync(join(f.paths.lockDir, 'owner.json'), 'utf8');
    const options = { ...haiku, flags: new Set(['confirm-owner-stopped']) };

    await expect(recoverBlocked(f.paths, options, recoveryDeps(f, base).deps)).rejects.toThrow(/--confirm-paid-actor/);

    expect(snapshot(f.mainPath, f.paths.mainGitDir)).toEqual(before);
    expect(readFileSync(join(f.paths.lockDir, 'owner.json'), 'utf8')).toBe(lease);
  });
});

describe('free-agent observation never disturbs a live owner', () => {
  const liveRecord = (f, base, extra = {}) => {
    const record = ownerRecord(f, base, { ...observing(f, base, 20), ...extra });
    record.owner = { ...record.owner, pid: process.pid, pidStartToken: processStartToken(process.pid) };
    writeFileSync(join(f.paths.lockDir, 'owner.json'), JSON.stringify(record, null, 2) + '\n');
  };
  const leaseBytes = (f) => readFileSync(join(f.paths.lockDir, 'owner.json'), 'utf8');
  const landOptions = (f) => ({
    'main-sha': f.mainSha,
    'incoming-sha': f.incomingSha,
    'tree-sha': f.treeSha,
    branch: 'feature-lane',
    chat: CHAT,
  });
  const refusedLand = (f) =>
    land(f.paths, landOptions(f), f.mainPath, {
      watcherStarter: async () => {},
      acquireLock: async () => ({ protected: true, release: async () => {} }),
    });

  it('writes nothing to the lease for a report, a status or a refused land against a live owner', async () => {
    const f = makeFixture();
    const base = Date.now();
    liveRecord(f, base);
    const before = leaseBytes(f);

    reportBlockedRecovery(f.paths, { now: base, post: vi.fn(() => true) });
    expect(leaseBytes(f)).toBe(before);

    const quiet = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await main(['status', '--json'], { cwd: f.mainPath });
    quiet.mockRestore();
    expect(leaseBytes(f)).toBe(before);

    await expect(refusedLand(f)).rejects.toThrow(/designated main is blocked/);
    expect(leaseBytes(f)).toBe(before);
    expect(readdirSync(f.paths.lockDir).filter((name) => name.includes('owner-control'))).toEqual([]);
  });

  it('also writes nothing when the owner liveness is unknown (another host)', async () => {
    const f = makeFixture();
    const base = Date.now();
    const record = ownerRecord(f, base, observing(f, base, 20));
    record.owner = { ...record.owner, host: 'another-host.invalid' };
    writeFileSync(join(f.paths.lockDir, 'owner.json'), JSON.stringify(record));
    const before = leaseBytes(f);
    reportBlockedRecovery(f.paths, { now: base, post: vi.fn(() => true) });
    await expect(refusedLand(f)).rejects.toThrow(/designated main is blocked/);
    expect(leaseBytes(f)).toBe(before);
  });

  it('writes the blocked marker for a dead owner at most once per minute', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 3), base);
    await expect(refusedLand(f)).rejects.toThrow(/designated main is blocked/);
    const first = f.read().landingBlockedAt;
    expect(first).toBeTruthy();
    await expect(refusedLand(f)).rejects.toThrow(/designated main is blocked/);
    expect(f.read().landingBlockedAt).toBe(first);

    writeFileSync(
      join(f.paths.lockDir, 'owner.json'),
      JSON.stringify({ ...f.read(), landingBlockedAt: iso(Date.now() - 61_000) })
    );
    await expect(refusedLand(f)).rejects.toThrow(/designated main is blocked/);
    expect(Date.parse(f.read().landingBlockedAt)).toBeGreaterThan(Date.now() - 30_000);
  });

  const busyLock = (f, pid = process.pid) =>
    writeFileSync(
      join(f.paths.lockDir, 'owner-control.lock'),
      JSON.stringify({
        leaseId: LEASE,
        pid,
        pidStartToken: processStartToken(pid),
        runtimeScopeToken: processRuntimeScopeToken(),
        host: hostname(),
        platform: process.platform,
        startedAt: new Date().toISOString(),
      })
    );

  it('lets the owner heartbeat ride out a brief owner-control lock collision', () => {
    const f = makeFixture({ kind: 'none' });
    const base = Date.now();
    f.writeOwner({}, base);
    busyLock(f);
    let sleeps = 0;
    const retry = {
      attempts: 5,
      delayMs: 20,
      sleep: () => {
        sleeps += 1;
        if (sleeps === 2) rmSync(join(f.paths.lockDir, 'owner-control.lock'));
      },
    };
    expect(() => heartbeat(f.paths, ownerRecord(f, base, {}), 'still working', null, { retry })).not.toThrow();
    expect(sleeps).toBe(2);
    expect(f.read().step).toBe('still working');
  });

  it('still fails a heartbeat whose lock stays busy, after a bounded number of tries', () => {
    const f = makeFixture({ kind: 'none' });
    const base = Date.now();
    f.writeOwner({}, base);
    busyLock(f);
    const sleep = vi.fn();
    expect(() =>
      heartbeat(f.paths, ownerRecord(f, base, {}), 'x', null, { retry: { attempts: 5, delayMs: 20, sleep } })
    ).toThrow(/owner-control lock is held/);
    expect(sleep).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledWith(20);
    expect(f.read().step).toBe('committing reviewed landing');
  });
});

describe('recover-blocked attestation and time-of-check races', () => {
  it.each([
    ['no chat', { chat: undefined }, /--chat must be a native/],
    ['a descriptive chat label', { chat: 'my-chat' }, /--chat must be a native/],
    ['no model', { model: undefined }, /--model must be a non-empty single-line value/],
    ['an empty model', { model: '  ' }, /--model must be a non-empty single-line value/],
    ['a multi-line model', { model: 'haiku\nsonnet' }, /--model must be a non-empty single-line value/],
    ['an empty reasoning level', { reasoning: '' }, /--reasoning must be a non-empty single-line value/],
    ['a multi-line reasoning level', { reasoning: 'low\nhigh' }, /--reasoning must be a non-empty single-line value/],
  ])('refuses without the takeover attestation: %s', async (_name, patch, message) => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 30), base);
    const before = readFileSync(join(f.paths.lockDir, 'owner.json'), 'utf8');
    const options = { ...confirmed, ...patch };
    for (const name of ['chat', 'model']) if (options[name] === undefined) delete options[name];
    await expect(recoverBlocked(f.paths, options, recoveryDeps(f, base).deps)).rejects.toThrow(message);
    expect(readFileSync(join(f.paths.lockDir, 'owner.json'), 'utf8')).toBe(before);
  });

  const noReplacement = (f) =>
    readdirSync(join(f.fixture, '.kilo', 'worktrees')).filter((name) => name.startsWith('main-landing-recovery'));
  const claimed = (f) => existsSync(join(f.paths.archiveDir, LEASE + '.recover-blocked.json'));

  it('re-verifies the reviewed pins at the claim: a branch tip that moves after the first check stops the recovery', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 30), base);
    const { deps, landed } = recoveryDeps(f, base);
    let calls = 0;
    deps.pidStates = () => {
      calls += 1;
      // The first call is the first eligibility evaluation, after the first pin check.
      if (calls === 1) git(f.fixture, ['branch', '-f', 'feature-lane', f.mainSha]);
      return { owner: false, child: null };
    };
    await expect(recoverBlocked(f.paths, confirmed, deps)).rejects.toThrow(/source branch no longer points/);
    expect(claimed(f)).toBe(false);
    expect(f.read().autoMergeFailoverAttempted).not.toBe(true);
    expect(f.read()).not.toHaveProperty('blockedRecoveryStartedAt');
    expect(landed).toHaveLength(0);
    expect(noReplacement(f)).toEqual([]);
  });

  it('re-checks eligibility at the claim: an owner that looks live by then stops the recovery', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 30), base);
    const { deps, landed } = recoveryDeps(f, base);
    let calls = 0;
    deps.pidStates = () => {
      calls += 1;
      return { owner: calls === 1 ? false : true, child: null };
    };
    await expect(recoverBlocked(f.paths, confirmed, deps)).rejects.toThrow(/no longer allowed/);
    expect(claimed(f)).toBe(false);
    expect(f.read()).not.toHaveProperty('blockedRecoveryStartedAt');
    expect(landed).toHaveLength(0);
    expect(noReplacement(f)).toEqual([]);
  });

  it('re-verifies the blocked signature before creating the worktree: a file staged after the claim stops it and restores the lease', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 30), base);
    const { deps, landed } = recoveryDeps(f, base);
    let calls = 0;
    deps.pidStates = () => {
      calls += 1;
      // The second call is the eligibility re-check inside the claim; staging here lands after the
      // claim's own state check and before the replacement is created.
      if (calls === 2) {
        writeFileSync(join(f.mainPath, 'extra.txt'), 'staged late\n');
        git(f.mainPath, ['add', 'extra.txt']);
      }
      return { owner: false, child: null };
    };
    await expect(recoverBlocked(f.paths, confirmed, deps)).rejects.toThrow(
      /before any replacement existed.*blocked state changed before replacement creation/
    );
    expect(landed).toHaveLength(0);
    expect(noReplacement(f)).toEqual([]);
    const lease = f.read();
    expect(lease.autoMergeFailoverAttempted).toBeFalsy();
    expect(lease.owner.pid).toBe(0x7fffffff);
    expect(lease).not.toHaveProperty('blockedRecoveryStartedAt');
    expect(git(f.fixture, ['worktree', 'list']).split('\n')).toHaveLength(2);
  });
});

describe('recovery checkout refreezing', () => {
  it.each([
    ['confirmed', 'success'],
    ['confirmed', 'clean failure'],
    ['confirmed', 'dirty failure'],
    ['confirmed', 'operation failure'],
    ['watcher', 'success'],
    ['watcher', 'clean failure'],
    ['watcher', 'dirty failure'],
    ['watcher', 'operation failure'],
  ])('%s recovery preserves the correct permissions on %s', async (entry, outcome) => {
    const f = makeFixture({ kind: entry === 'watcher' ? 'none' : 'clean' });
    const base = Date.now();
    let replacement;
    let gitDir;
    if (entry === 'watcher') {
      const tree = git(f.mainPath, ['rev-parse', 'HEAD^{tree}']);
      writeFileSync(join(f.paths.mainGitDir, 'AUTO_MERGE'), tree + '\n');
      f.writeOwner(
        {
          autoMergeRecoveryReady: true,
          autoMergeSignature: f.mainSha + ':' + tree,
          autoMergeObservedSince: iso(base - 20 * MIN),
          autoMergeLastObservedAt: iso(base - 10_000),
        },
        base
      );
    } else {
      f.writeOwner(observing(f, base, 20), base);
    }
    const before = snapshot(f.mainPath, f.paths.mainGitDir);
    const landing = async (paths) => {
      replacement = paths.mainPath;
      gitDir = paths.mainGitDir;
      expect(freezeStatus({ cwd: replacement, gitDir })).toBe('thawed');
      if (outcome === 'dirty failure') writeFileSync(join(replacement, 'unresolved.txt'), 'preserve me\n');
      if (outcome === 'operation failure') {
        const tree = git(replacement, ['rev-parse', 'HEAD^{tree}']);
        writeFileSync(join(gitDir, 'AUTO_MERGE'), tree + '\n');
      }
      if (outcome !== 'success') throw new Error('injected landing failure');
    };
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    if (entry === 'confirmed') {
      const { deps } = recoveryDeps(f, base, { runLanding: landing });
      const result = recoverBlocked(f.paths, confirmed, deps);
      if (outcome === 'success') await expect(result).resolves.toBe(0);
      else await expect(result).rejects.toThrow(/failed after creating replacement/);
    } else {
      let polls = 0;
      const result = watch(f.paths, LEASE, {
        sleep: async () => {
          if (++polls > 1) throw new Error('stop watcher fixture');
        },
        now: () => base,
        notifyIfDueImpl: () => {},
        recoveryOptions: {
          isDetachedWatcher: () => true,
          acquireLandLock: async () => ({
            protected: true,
            registerGroup: async () => true,
            release: async () => {},
          }),
          startHeartbeat: () => null,
          note: () => true,
          run: recoveryDeps(f, base).deps.run,
          runLanding: landing,
        },
      });
      if (outcome === 'success') await expect(result).resolves.toBe(0);
      else await expect(result).rejects.toThrow('stop watcher fixture');
    }
    expect(replacement).toBeTruthy();
    expect(snapshot(f.mainPath, f.paths.mainGitDir)).toEqual(before);
    expect(freezeStatus({ cwd: replacement, gitDir })).toBe(
      outcome.endsWith('failure') && outcome !== 'clean failure' ? 'thawed' : 'frozen'
    );
    expect(existsSync(f.paths.lockDir)).toBe(outcome !== 'success');
    if (outcome === 'dirty failure')
      expect(readFileSync(join(replacement, 'unresolved.txt'), 'utf8')).toBe('preserve me\n');
    if (outcome === 'operation failure') {
      expect(git(replacement, ['status', '--porcelain'])).toBe('');
      expect(readFileSync(join(gitDir, 'AUTO_MERGE'), 'utf8').trim()).toBe(
        git(replacement, ['rev-parse', 'HEAD^{tree}'])
      );
    }
    // Windows paths are case-insensitive, while Git and Node can preserve
    // different spellings. Exercise the cleanup with an alternate spelling.
    const cleanupPath =
      process.platform === 'win32'
        ? join(resolve(replacement, '..'), basename(replacement).toUpperCase())
        : replacement;
    thawFixtureReplacement(cleanupPath, f.fixture);
    expect(freezeStatus({ cwd: replacement, gitDir })).toBe('thawed');
  });
});

describe('observation clock consistency', () => {
  const NOW = 20 * MIN;
  const times = [
    ['a last-observed time in the future', 0, NOW + 1],
    ['a first-observed time after the last one', NOW - 1000, NOW - 2000],
    ['both times in the future', NOW + 1000, NOW + 2000],
    ['an unreadable first-observed time', Number.NaN, NOW - 1000],
    ['an unreadable last-observed time', 0, Number.NaN],
  ];
  const stamp = (ms) => (Number.isNaN(ms) ? 'not a date' : iso(ms));
  const record = (since, last, extra = {}) => ({
    mode: 'landing',
    autoMergeRecoveryReady: true,
    mainSha: 'a'.repeat(40),
    incomingSha: 'b'.repeat(40),
    treeSha: 'c'.repeat(40),
    mergeHeadSignature: 's',
    mergeHeadObservedSince: stamp(since),
    mergeHeadLastObservedAt: stamp(last),
    autoMergeSignature: 's',
    autoMergeObservedSince: stamp(since),
    autoMergeLastObservedAt: stamp(last),
    owner: { branch: 'b', chatId: CHAT, pid: 1, pidStartToken: 't', childPid: null },
    ...extra,
  });
  const timing = { heartbeatMs: HEARTBEAT, observationGapMs: GAP };
  const judge = (value) =>
    evaluateRecoveryWindow(value, BLOCK_KINDS.CLEAN_MERGE_HEAD, NOW, { owner: false, child: null }, timing);
  const orphan = (value) => canRecoverOrphanAutoMerge(value, NOW, { owner: false, child: null });

  it.each(times)('never makes either recovery eligible with %s', (_name, since, last) => {
    expect(judge(record(since, last)).eligible).toBe(false);
    expect(orphan(record(since, last))).toBe(false);
  });

  it.each(times)('restarts the observation with %s', (_name, since, last) => {
    const keys = { signature: 'mergeHeadSignature', since: 'mergeHeadObservedSince', last: 'mergeHeadLastObservedAt' };
    const next = observeSignature(record(since, last), keys, 's', NOW, GAP);
    expect(next.mergeHeadObservedSince).toBe(iso(NOW));
    expect(next.mergeHeadLastObservedAt).toBe(iso(NOW));
    const orphanState = { branch: 'main', operations: [{ operation: null, marker: 'AUTO_MERGE' }] };
    const watched = observeOrphanAutoMerge(record(since, last), orphanState, 's', NOW);
    expect(watched.autoMergeObservedSince).toBe(iso(NOW));
    expect(watched.autoMergeLastObservedAt).toBe(iso(NOW));
  });

  it('accepts the inclusive edges: no gap, the largest gap and the exact window', () => {
    for (const last of [NOW, NOW - GAP]) {
      expect(judge(record(NOW - 15 * MIN, last)).eligible).toBe(true);
      expect(orphan(record(NOW - 15 * MIN, last))).toBe(true);
    }
    expect(judge(record(NOW - GAP - 1, NOW - GAP - 1)).eligible).toBe(false);
    expect(orphan(record(NOW - 20 * MIN, NOW - GAP - 1))).toBe(false);
    expect(judge(record(NOW - 15 * MIN + 1, NOW)).eligible).toBe(false);
    expect(orphan(record(NOW - 15 * MIN + 1, NOW))).toBe(false);
    const fast = { landingBlockedAt: iso(NOW - 1000), ownerHeartbeatAt: iso(NOW - 3 * MIN) };
    expect(judge(record(NOW - 5 * MIN, NOW, fast))).toMatchObject({ eligible: true, fast: true });
    expect(judge(record(NOW - 5 * MIN + 1, NOW, fast))).toMatchObject({ eligible: false, fast: true });
  });

  it('keeps the default window when a fast-window timestamp is in the future', () => {
    const fast = (extra) => fastWindowProof(record(0, NOW, extra), NOW, { owner: false, child: null }, HEARTBEAT);
    expect(fast({ landingBlockedAt: iso(NOW + 1), ownerHeartbeatAt: iso(NOW - 3 * MIN) }).all).toBe(false);
    expect(fast({ landingBlockedAt: iso(NOW + 2), ownerHeartbeatAt: iso(NOW + 1) }).all).toBe(false);
  });

  it('restarts a persisted future observation instead of recovering', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner({ ...observing(f, base, 30), mergeHeadLastObservedAt: iso(base + 60 * MIN) }, base);
    const { deps, landed } = recoveryDeps(f, base);
    await expect(recoverBlocked(f.paths, confirmed, deps)).rejects.toThrow(/not allowed yet/);
    expect(landed).toHaveLength(0);
    expect(f.read().mergeHeadObservedSince).toBe(iso(base));
    expect(f.read().mergeHeadLastObservedAt).toBe(iso(base));
  });

  it('does not treat an observation written while this observer was reading Git as a clock rollback', () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 3), base);
    let clock = base;
    const report = reportBlockedRecovery(f.paths, {
      now: () => clock,
      post: () => true,
      selfProcessStartTokenImpl: (pid) => {
        // Another observer records its poll just before this one takes the owner-control lock.
        if (clock === base) {
          clock = base + 2000;
          f.writeOwner({ ...observing(f, base, 3), mergeHeadLastObservedAt: iso(base + 1000) }, base);
        }
        return processStartToken(pid);
      },
    });
    expect(report.reason).toContain('of the');
    expect(f.read().mergeHeadObservedSince).toBe(iso(base - 3 * MIN));
  });
});

describe('landed commit with a failed refreeze', () => {
  const commitLanding = (f) => (paths) => {
    git(paths.mainPath, [
      '-c',
      'core.hooksPath=' + join(f.fixture, 'no-hooks'),
      'merge',
      '--no-ff',
      '--no-edit',
      f.incomingSha,
    ]);
  };
  // freezeCheckout refuses a manifest it did not write, so this fails the refreeze for real.
  const breakFreeze = (paths) => writeFileSync(join(paths.mainGitDir, 'ph-freeze.json'), '{"schema":9}\n');
  const mainSha = (f) => git(f.fixture, ['rev-parse', 'refs/heads/main']);
  const worktreeCount = (f) => git(f.fixture, ['worktree', 'list']).split('\n').length;

  async function failure(promise) {
    try {
      await promise;
    } catch (error) {
      return error.message;
    }
    throw new Error('expected the recovery to reject');
  }

  async function landThenFail(afterCommit) {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 20), base);
    const before = snapshot(f.mainPath, f.paths.mainGitDir);
    let replacement;
    const { deps } = recoveryDeps(f, base, {
      runLanding: async (paths) => {
        replacement = paths;
        commitLanding(f)(paths);
        afterCommit(paths);
      },
    });
    const message = await failure(recoverBlocked(f.paths, confirmed, deps));
    return { f, base, before, replacement, message };
  }

  it('reports the landed sha, keeps custody and names the next action', async () => {
    const { f, base, before, replacement, message } = await landThenFail(breakFreeze);
    const landedSha = mainSha(f);
    expect(landedSha).not.toBe(f.mainSha);
    expect(git(f.fixture, ['rev-list', '--parents', '-n', '1', landedSha])).toBe(
      [landedSha, f.mainSha, f.incomingSha].join(' ')
    );
    expect(message).toContain('LANDED as ' + landedSha);
    expect(message).toContain('only refreezing');
    expect(message).toContain('release-stale --token ' + LEASE + ' --confirm-owner-stopped');
    expect(message).toContain('npm run main:freeze');
    expect(message).toContain('Do not run recover-blocked');
    expect(message).not.toMatch(/recover-blocked failed|four-hour/);
    expect(freezeStatus({ cwd: replacement.mainPath, gitDir: replacement.mainGitDir })).toBe('partial');
    expect(snapshot(f.mainPath, f.paths.mainGitDir)).toEqual(before);

    const lease = f.read();
    expect(lease.leaseId).toBe(LEASE);
    expect(lease.blockedRecoveryLandedSha).toBe(landedSha);
    expect(lease.autoMergeFailoverAttempted).toBe(true);
    expect(lease.blockedRecoveryStartedAt).toBeTruthy();
    expect(lease.owner.pid).toBe(0x7fffffff);
    expect(lease.step).toContain('LANDED as ' + landedSha);
    expect(existsSync(join(f.paths.lockDir, 'owner-control.lock'))).toBe(false);

    const worktrees = worktreeCount(f);
    const again = recoveryDeps(f, base);
    const second = await failure(recoverBlocked(f.paths, confirmed, again.deps));
    expect(second).toContain('LANDED as ' + landedSha);
    expect(second).toContain('release-stale --token ' + LEASE);
    expect(again.landed).toHaveLength(0);
    expect(worktreeCount(f)).toBe(worktrees);
    expect(mainSha(f)).toBe(landedSha);
    expect(f.read()).toEqual(lease);

    const chunks = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    expect(await main(['status', '--json'], { cwd: replacement.mainPath })).toBe(0);
    expect(JSON.parse(chunks.join('')).landedCommit).toBe(landedSha);
    chunks.length = 0;
    expect(await main(['status'], { cwd: replacement.mainPath })).toBe(0);
    expect(chunks.join('')).toContain('LANDED as ' + landedSha);

    // The advised actions, in the advised order, clear the lease and freeze the landed checkout.
    rmSync(join(replacement.mainGitDir, 'ph-freeze.json'));
    const options = ['release-stale', '--token', LEASE, '--confirm-owner-stopped'];
    expect(await main(options, { cwd: replacement.mainPath })).toBe(0);
    expect(existsSync(f.paths.lockDir)).toBe(false);
    const acquireLock = async () => ({ protected: true, release: async () => {} });
    expect(await mainFreeze(['freeze'], { cwd: replacement.mainPath, acquireLock })).toBe(0);
    write.mockRestore();
    expect(freezeStatus({ cwd: replacement.mainPath, gitDir: replacement.mainGitDir })).toBe('frozen');
  });

  it('reports the landed sha without blaming the refreeze when a later landing step failed', async () => {
    const { f, message } = await landThenFail(() => {
      throw new Error('injected post-commit failure');
    });
    expect(message).toContain('LANDED as ' + mainSha(f));
    expect(message).toContain('injected post-commit failure');
    expect(message).not.toContain('only refreezing');
    expect(message).not.toMatch(/recover-blocked failed/);
    expect(f.read().blockedRecoveryLandedSha).toBe(mainSha(f));
  });

  it('does not claim a landing when the refreeze fails and main never moved', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 20), base);
    let replacement;
    const { deps } = recoveryDeps(f, base, {
      runLanding: async (paths) => {
        replacement = paths;
        breakFreeze(paths);
      },
    });
    const message = await failure(recoverBlocked(f.paths, confirmed, deps));
    expect(message).toContain('failed after creating replacement');
    expect(message).not.toContain('LANDED');
    expect(f.read()).not.toHaveProperty('blockedRecoveryLandedSha');
    rmSync(join(replacement.mainGitDir, 'ph-freeze.json'));
  });

  it('reports the landed sha from the detached watcher too, and releases its land lock', async () => {
    const f = makeFixture({ kind: 'none' });
    const base = Date.now();
    const tree = git(f.mainPath, ['rev-parse', 'HEAD^{tree}']);
    writeFileSync(join(f.paths.mainGitDir, 'AUTO_MERGE'), tree + '\n');
    f.writeOwner(
      {
        autoMergeRecoveryReady: true,
        autoMergeSignature: f.mainSha + ':' + tree,
        autoMergeObservedSince: iso(base - 20 * MIN),
        autoMergeLastObservedAt: iso(base - 10_000),
      },
      base
    );
    const notes = [];
    const release = vi.fn(async () => {});
    let replacement;
    let polls = 0;
    await expect(
      watch(f.paths, LEASE, {
        sleep: async () => {
          if (++polls > 1) throw new Error('stop watcher fixture');
        },
        now: () => base,
        notifyIfDueImpl: () => {},
        recoveryOptions: {
          isDetachedWatcher: () => true,
          acquireLandLock: async () => ({ protected: true, registerGroup: async () => true, release }),
          startHeartbeat: () => null,
          note: (_paths, text) => notes.push(text),
          run: recoveryDeps(f, base).deps.run,
          runLanding: async (paths) => {
            replacement = paths;
            commitLanding(f)(paths);
            breakFreeze(paths);
          },
        },
      })
    ).rejects.toThrow('stop watcher fixture');
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('LANDED as ' + mainSha(f));
    expect(notes[0]).not.toMatch(/failover failed/);
    expect(release).toHaveBeenCalledTimes(1);
    expect(f.read().blockedRecoveryLandedSha).toBe(mainSha(f));
    expect(f.read().autoMergeFailoverAttempted).toBe(true);
    expect(f.read().step).toContain('LANDED as');
    rmSync(join(replacement.mainGitDir, 'ph-freeze.json'));
  });
});

describe('the watcher replacement keeps the lease when main moved and Git cannot say to what (PEWORK-1409)', () => {
  /** The detached watcher creates its replacement; the landing there moves main to an unexpected commit, then the refreeze fails. */
  async function replacementThatMovesMainElsewhere({ replaceLease = false } = {}) {
    const f = makeFixture({ kind: 'none' });
    const base = Date.now();
    const tree = git(f.mainPath, ['rev-parse', 'HEAD^{tree}']);
    writeFileSync(join(f.paths.mainGitDir, 'AUTO_MERGE'), tree + '\n');
    f.writeOwner(
      {
        autoMergeRecoveryReady: true,
        autoMergeSignature: f.mainSha + ':' + tree,
        autoMergeObservedSince: iso(base - 20 * MIN),
        autoMergeLastObservedAt: iso(base - 10_000),
      },
      base
    );
    const notes = [];
    let replacement;
    let polls = 0;
    const outcome = await watch(f.paths, LEASE, {
      sleep: async () => {
        if (++polls > 1) throw new Error('stop watcher fixture');
      },
      now: () => base,
      notifyIfDueImpl: () => {},
      recoveryOptions: {
        isDetachedWatcher: () => true,
        acquireLandLock: async () => ({ protected: true, registerGroup: async () => true, release: async () => {} }),
        startHeartbeat: () => null,
        note: (_paths, text) => notes.push(text),
        run: recoveryDeps(f, base).deps.run,
        runLanding: async (paths) => {
          replacement = paths;
          // Main moves to a commit that is not the reviewed landing, and the refreeze then fails.
          git(paths.mainPath, [
            '-c',
            'core.hooksPath=' + join(f.fixture, 'no-hooks'),
            'reset',
            '--hard',
            '-q',
            git(f.fixture, ['commit-tree', f.treeSha, '-p', f.mainSha, '-m', 'not the landing']),
          ]);
          corruptFreezeManifest(paths.mainGitDir);
          if (replaceLease) {
            // Another lease takes the directory, so recording this one as unverified cannot succeed.
            const file = join(f.paths.lockDir, 'owner.json');
            const lease = JSON.parse(readFileSync(file, 'utf8'));
            writeFileSync(file, JSON.stringify({ ...lease, leaseId: '9f9f9f9f-1111-4222-8333-444455556666' }) + '\n');
          }
        },
      },
    }).then(
      (code) => ({ code }),
      (error) => ({ error: error.message })
    );
    rmSync(join(replacement.mainGitDir, 'ph-freeze.json'), { force: true });
    return { f, notes, outcome };
  }

  it('marks the lease unverified and says main may have moved, instead of "failed, retry"', async () => {
    const { f, notes, outcome } = await replacementThatMovesMainElsewhere();
    expect(outcome).toEqual({ error: 'stop watcher fixture' });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('main may have moved');
    expect(notes[0]).toContain('refreezing the replacement main checkout failed');
    expect(notes[0]).toContain('from the replacement checkout');
    expect(notes[0]).not.toContain('could not be updated');
    expect(notes[0]).toContain([f.mainSha, f.incomingSha, f.treeSha].join(' '));
    expect(notes[0]).not.toContain('LANDED');
    expect(f.read().landingUnverified).toBe(true);
    expect(f.read()).not.toHaveProperty('blockedRecoveryLandedSha');
  });

  it('still says so, and that the lease could not be updated, when the lease cannot be marked', async () => {
    const { notes, outcome } = await replacementThatMovesMainElsewhere({ replaceLease: true });
    // The lease the watcher was watching is gone, so the watcher ends; the note is what an operator still gets.
    expect(outcome).toEqual({ code: 0 });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('main may have moved');
    expect(notes[0]).toContain('the lease could not be updated to say so');
  });
});

const corruptFreezeManifest = (gitDir) => writeFileSync(join(gitDir, 'ph-freeze.json'), '{"schema":9}\n');

describe('observation clock rules, exhaustively (PEWORK-1408 review)', () => {
  const NOW = Date.parse('2026-12-24T12:00:00.000Z');
  const stamps = [
    iso(NOW),
    iso(NOW - 10_000),
    iso(NOW - GAP),
    iso(NOW - GAP - 1),
    iso(NOW + 1),
    iso(NOW + 60 * MIN),
    iso(NOW - 5 * MIN),
    iso(NOW - 15 * MIN),
    iso(NOW - 15 * MIN + 1),
    iso(NOW - 20 * MIN),
    iso(NOW - 180 * MIN),
    '1970-01-01T00:00:00.000Z',
    '+275760-09-13T00:00:00.000Z',
    '-000001-01-01T00:00:00Z',
    '+275761-01-01T00:00:00.000Z',
    '2026-12-24',
    'not a date',
    'Infinity',
    '',
    null,
    undefined,
    0,
    '0',
    NOW,
    String(NOW),
    {},
    [],
    true,
  ];
  const label = (value) => (value === undefined ? 'undefined' : JSON.stringify(value));
  const readable = (value) => Date.parse(value ?? '');
  const keys = { signature: 'mergeHeadSignature', since: 'mergeHeadObservedSince', last: 'mergeHeadLastObservedAt' };
  const row = (since, last) => ({
    mode: 'landing',
    autoMergeRecoveryReady: true,
    mainSha: 'a'.repeat(40),
    incomingSha: 'b'.repeat(40),
    treeSha: 'c'.repeat(40),
    mergeHeadSignature: 's',
    mergeHeadObservedSince: since,
    mergeHeadLastObservedAt: last,
    autoMergeSignature: 's',
    autoMergeObservedSince: since,
    autoMergeLastObservedAt: last,
    owner: { branch: 'b', chatId: CHAT, pid: 1, pidStartToken: 't', childPid: null },
  });
  const stopped = { owner: false, child: null };
  const timing = { heartbeatMs: HEARTBEAT, observationGapMs: GAP };

  it('tells ordered, readable, not-future observation times apart from everything else', () => {
    const ok = [
      [0, 0, 0],
      [1, 1, 1],
      [1, 2, 2],
      [0, 5, Number.MAX_SAFE_INTEGER],
      [-1000, -500, 0],
    ];
    for (const [since, last, now] of ok)
      expect(isOrderedObservation(since, last, now), `${since} ${last} ${now}`).toBe(true);
    const bad = [
      [2, 1, 3],
      [1, 4, 3],
      [4, 5, 3],
      [Number.NaN, 1, 3],
      [1, Number.NaN, 3],
      [1, 2, Number.NaN],
      [Number.NEGATIVE_INFINITY, 1, 3],
      [1, Number.POSITIVE_INFINITY, 3],
      [undefined, 1, 3],
      [1, null, 3],
      ['1', 2, 3],
      [1, '2', 3],
    ];
    for (const [since, last, now] of bad)
      expect(isOrderedObservation(since, last, now), `${since} ${last} ${now}`).toBe(false);
  });

  it('keeps an observation going exactly while the gap is within the limit and the times are ordered', () => {
    const at = (since, last) =>
      observeSignature(row(iso(since), iso(last)), keys, 's', NOW, GAP).mergeHeadObservedSince;
    expect(at(NOW - 20 * MIN, NOW - GAP)).toBe(iso(NOW - 20 * MIN));
    expect(at(NOW - 20 * MIN, NOW)).toBe(iso(NOW - 20 * MIN));
    expect(at(NOW - 20 * MIN, NOW - GAP - 1)).toBe(iso(NOW));
    expect(at(NOW - 20 * MIN, NOW + 1)).toBe(iso(NOW));
    expect(at(NOW - 1000, NOW - 1001)).toBe(iso(NOW));
    expect(at(NOW - 1000, NOW - 1000)).toBe(iso(NOW - 1000));
  });

  it('reports why inconsistent times are not trusted, with no observed time and the whole window still to wait', () => {
    const inconsistent = (since, last) =>
      evaluateRecoveryWindow(row(iso(since), iso(last)), BLOCK_KINDS.CLEAN_MERGE_HEAD, NOW, stopped, timing);
    for (const verdict of [inconsistent(NOW - 20 * MIN, NOW + 1), inconsistent(NOW - 1000, NOW - 2000)]) {
      expect(verdict).toMatchObject({ eligible: false, observedMs: 0, remainingMs: RECOVERY_WINDOW_MS });
      expect(verdict.reason).toContain('inconsistent with the clock');
    }
    // A merely stale observation, and an unreadable one, keep their own, different reasons.
    expect(inconsistent(NOW - 20 * MIN, NOW - GAP - 1).reason).toContain('not continuous');
    const unreadable = evaluateRecoveryWindow(
      row('not a date', iso(NOW)),
      BLOCK_KINDS.CLEAN_MERGE_HEAD,
      NOW,
      stopped,
      timing
    );
    expect(unreadable).toMatchObject({ eligible: false });
    expect(unreadable.reason).toContain('has not been observed');
  });

  it('judges every combination of readable, unreadable, ordered and future times the same way on all three paths', () => {
    for (const since of stamps) {
      for (const last of stamps) {
        const name = `since ${label(since)}, last ${label(last)}`;
        const s = readable(since);
        const l = readable(last);
        const ordered = Number.isFinite(s) && Number.isFinite(l) && s <= l && l <= NOW;
        const continuous = ordered && NOW - l <= GAP;
        const recovered = continuous && NOW - s >= RECOVERY_WINDOW_MS;
        const record = row(since, last);
        expect(evaluateRecoveryWindow(record, BLOCK_KINDS.CLEAN_MERGE_HEAD, NOW, stopped, timing).eligible, name).toBe(
          recovered
        );
        expect(canRecoverOrphanAutoMerge(record, NOW, stopped), name).toBe(recovered);
        const next = observeSignature(record, keys, 's', NOW, GAP);
        expect(next.mergeHeadObservedSince, name).toBe(continuous ? iso(s) : iso(NOW));
        expect(next.mergeHeadLastObservedAt, name).toBe(iso(NOW));
      }
    }
  });

  it('reads the default clock at each use, so an observer that wrote while this one read Git is not a rollback', () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 3), base);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(base);
      let moved = false;
      const report = reportBlockedRecovery(f.paths, {
        post: () => true,
        selfProcessStartTokenImpl: (pid) => {
          if (!moved) {
            moved = true;
            vi.setSystemTime(base + 2000);
            f.writeOwner({ ...observing(f, base, 3), mergeHeadLastObservedAt: iso(base + 1000) }, base);
          }
          return processStartToken(pid);
        },
      });
      expect(moved).toBe(true);
      expect(report.reason).toContain('of the');
      expect(f.read().mergeHeadObservedSince).toBe(iso(base - 3 * MIN));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a landed commit is recognised by its pinned parents and tree only (PEWORK-1408 review)', () => {
  const failure = async (promise) => {
    try {
      await promise;
    } catch (error) {
      return error.message;
    }
    throw new Error('expected the recovery to reject');
  };
  const breakFreeze = (paths) => corruptFreezeManifest(paths.mainGitDir);

  async function moveMainThenFailRefreeze(makeCommit) {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 20), base);
    let replacement;
    const { deps } = recoveryDeps(f, base, {
      runLanding: async (paths) => {
        replacement = paths;
        // Move main inside the replacement checkout, so the checkout stays clean and a refreeze is attempted.
        git(paths.mainPath, [
          '-c',
          'core.hooksPath=' + join(f.fixture, 'no-hooks'),
          'reset',
          '--hard',
          '-q',
          makeCommit(f),
        ]);
        breakFreeze(paths);
      },
    });
    const message = await failure(recoverBlocked(f.paths, confirmed, deps));
    rmSync(join(replacement.mainGitDir, 'ph-freeze.json'), { force: true });
    return { f, message };
  }

  it.each([
    [
      'the pinned tree but only one of the pinned parents',
      (f) => git(f.fixture, ['commit-tree', f.treeSha, '-p', f.mainSha, '-m', 'squash-like']),
    ],
    [
      'the pinned parents but another tree',
      (f) =>
        git(f.fixture, [
          'commit-tree',
          git(f.fixture, ['rev-parse', f.mainSha + '^{tree}']),
          '-p',
          f.mainSha,
          '-p',
          f.incomingSha,
          '-m',
          'merge with another tree',
        ]),
    ],
  ])('does not claim a landing for a commit with %s', async (_name, makeCommit) => {
    const { f, message } = await moveMainThenFailRefreeze(makeCommit);
    expect(git(f.fixture, ['rev-parse', 'refs/heads/main'])).not.toBe(f.mainSha);
    // Main moved, but not to the reviewed landing: nothing is claimed, and nothing says "failed, retry" either.
    expect(message).not.toContain('LANDED');
    expect(message).toContain('main may have moved');
    expect(message).toContain('refreezing the replacement main checkout failed');
    expect(message).toContain('Do not run recover-blocked or the landing again');
    expect(message).toContain('from the replacement checkout');
    expect(message).toContain([f.mainSha, f.incomingSha, f.treeSha].join(' '));
    expect(f.read()).not.toHaveProperty('blockedRecoveryLandedSha');
    expect(f.read().landingUnverified).toBe(true);
  });

  it('says the landing stopped with an error when the failure is not the refreeze and main moved somewhere unexpected', async () => {
    const f = makeFixture();
    const base = Date.now();
    f.writeOwner(observing(f, base, 20), base);
    const { deps } = recoveryDeps(f, base, {
      runLanding: async (paths) => {
        git(paths.mainPath, [
          '-c',
          'core.hooksPath=' + join(f.fixture, 'no-hooks'),
          'reset',
          '--hard',
          '-q',
          git(f.fixture, ['commit-tree', f.treeSha, '-p', f.mainSha, '-m', 'not the landing']),
        ]);
        throw new Error('injected landing failure');
      },
    });
    const message = await failure(recoverBlocked(f.paths, confirmed, deps));
    expect(message).toContain('the landing stopped with an error (injected landing failure)');
    expect(message).toContain('Git could not confirm what refs/heads/main holds');
    expect(message).not.toContain('LANDED');
    expect(f.read().landingUnverified).toBe(true);
    // A second attempt is refused, and the way out is named from the replacement checkout, not the damaged original.
    const again = await failure(recoverBlocked(f.paths, confirmed, deps));
    expect(again).toContain('nothing to recover');
    expect(again).toContain('from the replacement checkout');
    const chunks = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    expect(await main(['status'], { cwd: f.mainPath })).toBe(0);
    write.mockRestore();
    expect(chunks.join('')).toContain('from the replacement checkout');
  });

  it('leaves no half-finished recovery state on the lease it keeps after a landing', async () => {
    const { f, message } = await moveMainThenFailRefreeze((fixture) =>
      git(fixture.fixture, [
        'commit-tree',
        fixture.treeSha,
        '-p',
        fixture.mainSha,
        '-p',
        fixture.incomingSha,
        '-m',
        'landing',
      ])
    );
    const lease = f.read();
    expect(message).toContain('LANDED as ' + git(f.fixture, ['rev-parse', 'refs/heads/main']));
    expect(lease).not.toHaveProperty('previousOwner');
    expect(lease.owner).toMatchObject({ pid: 0x7fffffff, childPid: null, childStartToken: null });
    expect(lease.step).toMatch(/^LANDED as [0-9a-f]{40}; /);
  });

  it('shows the landed commit and the next action in the status text of a lease that kept custody', async () => {
    const f = makeFixture({ kind: 'none' });
    const landedSha = f.mainSha;
    f.writeOwner({
      blockedRecoveryLandedSha: landedSha,
      step: 'LANDED as ' + landedSha + '; recovery could not finish',
    });
    const chunks = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    expect(await main(['status'], { cwd: f.mainPath })).toBe(0);
    const text = chunks.join('');
    expect(text).toContain('the pinned landing commit already LANDED as ' + landedSha);
    expect(text).toContain('Do not run recover-blocked');
    expect(text).toContain('release-stale --token ' + LEASE + ' --confirm-owner-stopped');
  });
});

describe('the main mirror helper refreezes only a clean checkout once its action succeeded (PEWORK-1408 review)', () => {
  async function runMirror(isClean, action) {
    const f = makeFixture({ kind: 'none' });
    const paths = { mainPath: f.mainPath, mainGitDir: f.paths.mainGitDir };
    try {
      return {
        f,
        result: await withWritableMainMirror(paths, action, { isClean }),
        status: freezeStatus({ cwd: paths.mainPath, gitDir: paths.mainGitDir }),
      };
    } finally {
      rmSync(join(paths.mainGitDir, 'ph-freeze.json'), { force: true });
    }
  }

  it('hands the action result back and refreezes a clean checkout', async () => {
    const f = makeFixture({ kind: 'none' });
    const paths = { mainPath: f.mainPath, mainGitDir: f.paths.mainGitDir };
    const result = await withWritableMainMirror(paths, async () => 'the action result', { isClean: () => true });
    expect(result).toBe('the action result');
    expect(freezeStatus({ cwd: paths.mainPath, gitDir: paths.mainGitDir })).toBe('frozen');
    thawCheckout({ cwd: paths.mainPath, gitDir: paths.mainGitDir });
  });

  it('leaves a checkout that is not clean writable after a successful action, with no error', async () => {
    const { status, result } = await runMirror(
      () => false,
      async () => 'done'
    );
    expect(result).toBe('done');
    expect(status).toBe('thawed');
  });

  it('wraps a failed refreeze after a successful action, keeping the cause', async () => {
    const f = makeFixture({ kind: 'none' });
    const paths = { mainPath: f.mainPath, mainGitDir: f.paths.mainGitDir };
    let caught;
    try {
      await withWritableMainMirror(paths, async () => corruptFreezeManifest(paths.mainGitDir), { isClean: () => true });
    } catch (error) {
      caught = error;
    } finally {
      rmSync(join(paths.mainGitDir, 'ph-freeze.json'), { force: true });
    }
    expect(caught).toBeInstanceOf(MainRefreezeError);
    expect(caught.message).toContain('refreezing the main checkout failed');
    expect(caught.cause).toBeInstanceOf(Error);
  });
});

describe('an ordinary landing whose refreeze fails after the commit (PEWORK-1409)', () => {
  const commitMerge = (f) => (paths) => {
    git(paths.mainPath, [
      '-c',
      'core.hooksPath=' + join(f.fixture, 'no-hooks'),
      'merge',
      '--no-ff',
      '--no-edit',
      f.incomingSha,
    ]);
  };
  // freezeCheckout refuses a manifest it did not write, so this fails the refreeze for real.
  const breakFreeze = (paths) => writeFileSync(join(paths.mainGitDir, 'ph-freeze.json'), '{"schema":9}\n');
  const mainSha = (f) => git(f.fixture, ['rev-parse', 'refs/heads/main']);
  const options = (f) => ({
    'main-sha': f.mainSha,
    'incoming-sha': f.incomingSha,
    'tree-sha': f.treeSha,
    branch: 'feature-lane',
    chat: CHAT,
  });

  /** Runs the ordinary land path on a clean main, with `inside` standing in for the pinned landing. */
  async function landWith(inside, extra = {}) {
    const f = makeFixture({ kind: 'none' });
    // The fixture pre-creates an empty lease directory; the ordinary path creates its own.
    rmSync(f.paths.lockDir, { recursive: true });
    // The ordinary legacy path, whatever the host environment says.
    vi.stubEnv('PH_LANDING_MODE', 'legacy');
    vi.stubEnv('PH_LANDING_REQUIRE_FENCE', '');
    const stderr = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    const code = await land(f.paths, options(f), f.mainPath, {
      watcherStarter: async () => {},
      acquireLock: async () => ({ protected: true, release: async () => {} }),
      runLanding: async (paths) => inside(f, paths),
      ...extra,
    });
    return { f, code, stderr: stderr.join('') };
  }

  it('says the commit landed, keeps the lease and names the next action', async () => {
    const { f, code, stderr } = await landWith((fixture, paths) => {
      commitMerge(fixture)(paths);
      breakFreeze(paths);
    });
    const landedSha = mainSha(f);
    expect(code).toBe(1);
    expect(landedSha).not.toBe(f.mainSha);
    expect(git(f.fixture, ['rev-list', '--parents', '-n', '1', landedSha])).toBe(
      [landedSha, f.mainSha, f.incomingSha].join(' ')
    );

    const lease = f.read();
    expect(stderr).toContain('LANDED as ' + landedSha);
    expect(stderr).toContain('only refreezing the main checkout failed');
    expect(stderr).toContain('release-stale --token ' + lease.leaseId + ' --confirm-owner-stopped');
    expect(stderr).toContain('npm run main:freeze');
    expect(stderr).toContain('Do not run the landing again');
    expect(stderr).toContain('The landing lease is retained');
    // This is the normal land path: nothing here is about a recover-blocked replacement.
    expect(stderr).not.toMatch(/recover-blocked|replacement/);
    expect(stderr).not.toContain('owner lease released');
    // One cause, said once: not "only refreezing the main checkout failed: refreezing the main checkout failed: ...".
    expect(stderr).not.toContain('failed: refreezing');

    // Custody: the lease stays, records the landed commit, and says not to repeat the landing.
    expect(existsSync(f.paths.lockDir)).toBe(true);
    expect(lease.blockedRecoveryLandedSha).toBe(landedSha);
    expect(lease.landedByOrdinaryLanding).toBe(true);
    // Nothing here is an AUTO_MERGE recovery, so the lease does not claim one.
    expect(lease.autoMergeFailoverAttempted).toBeFalsy();
    expect(lease.step).toContain('LANDED as ' + landedSha);
    expect(lease.owner.pid).toBe(process.pid);
    expect(lease.owner.childPid).toBeNull();

    // A second landing is refused by the retained lease and changes nothing.
    const landAgain = vi.fn();
    await expect(
      land(f.paths, options(f), f.mainPath, {
        watcherStarter: async () => {},
        acquireLock: async () => ({ protected: true, release: async () => {} }),
        runLanding: landAgain,
      })
    ).rejects.toThrow(/LANDED as/);
    expect(landAgain).not.toHaveBeenCalled();
    expect(mainSha(f)).toBe(landedSha);
    expect(f.read()).toEqual(lease);

    // `status` tells the same story, in the same words.
    const chunks = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    expect(await main(['status', '--json'], { cwd: f.mainPath })).toBe(0);
    expect(JSON.parse(chunks.join('')).landedCommit).toBe(landedSha);
    chunks.length = 0;
    expect(await main(['status'], { cwd: f.mainPath })).toBe(0);
    expect(chunks.join('')).toContain('LANDED as ' + landedSha);
    expect(chunks.join('')).toContain('Do not run the landing again');
    expect(chunks.join('')).not.toContain('recover-blocked');
    expect(chunks.join('')).not.toContain('AUTO_MERGE');

    // recover-blocked says the same thing, in the same words, for this lease.
    const refused = await recoverBlocked(
      f.paths,
      { ...confirmed, token: lease.leaseId },
      recoveryDeps(f, Date.now()).deps
    ).then(
      () => '',
      (error) => error.message
    );
    expect(refused).toContain('LANDED as ' + landedSha);
    expect(refused).toContain('Do not run the landing again');
    expect(refused).not.toContain('replacement checkout');

    // The advised actions, in the advised order. The landing process has exited, so its pid no longer runs.
    const acquireLock = async () => ({ protected: true, release: async () => {} });
    // main:freeze refuses while the lease exists, which is why release-stale comes first. The broken manifest that made
    // the refreeze fail is cleared first, so the refusal can only be about the lease.
    rmSync(join(f.paths.mainGitDir, 'ph-freeze.json'));
    const refusal = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      refusal.push(String(chunk));
      return true;
    });
    expect(await mainFreeze(['freeze'], { cwd: f.mainPath, acquireLock })).toBe(1);
    stderrSpy.mockRestore();
    expect(refusal.join('')).toContain('landing owner state exists');
    expect(existsSync(f.paths.lockDir)).toBe(true);
    writeFileSync(
      join(f.paths.lockDir, 'owner.json'),
      JSON.stringify({ ...lease, owner: { ...lease.owner, pid: 0x7fffffff, pidStartToken: 'recorded-token' } }) + '\n'
    );
    const release = ['release-stale', '--token', lease.leaseId, '--confirm-owner-stopped'];
    expect(await main(release, { cwd: f.mainPath })).toBe(0);
    expect(existsSync(f.paths.lockDir)).toBe(false);
    expect(await mainFreeze(['freeze'], { cwd: f.mainPath, acquireLock })).toBe(0);
    write.mockRestore();
    expect(freezeStatus({ cwd: f.mainPath, gitDir: f.paths.mainGitDir })).toBe('frozen');
    thawCheckout({ cwd: f.mainPath, gitDir: f.paths.mainGitDir });
  });

  it('says so when the lease could not be updated to record the landing', async () => {
    const { f, code, stderr } = await landWith((fixture, paths) => {
      commitMerge(fixture)(paths);
      breakFreeze(paths);
      // The lease is replaced under the landing, so recording the commit on it must be refused.
      const file = join(paths.lockDir, 'owner.json');
      const lease = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(file, JSON.stringify({ ...lease, leaseId: '9f9f9f9f-1111-4222-8333-444455556666' }) + '\n');
    });
    expect(code).toBe(1);
    expect(stderr).toContain('LANDED as ' + mainSha(f));
    expect(stderr).toContain('the lease could not be updated');
    expect(f.read()).not.toHaveProperty('blockedRecoveryLandedSha');
    rmSync(join(f.paths.mainGitDir, 'ph-freeze.json'));
  });

  it.each([
    ['a landed lease', { landedByOrdinaryLanding: true, blockedRecoveryLandedSha: 'd'.repeat(40) }],
    ['an unverified landing', { landingUnverified: true }],
  ])('keeps the watcher away from %s, even with an orphan AUTO_MERGE on the checkout', async (_name, marker) => {
    const f = makeFixture({ kind: 'none' });
    const base = Date.now();
    const tree = git(f.mainPath, ['rev-parse', 'HEAD^{tree}']);
    writeFileSync(join(f.paths.mainGitDir, 'AUTO_MERGE'), tree + '\n');
    f.writeOwner(
      {
        ...marker,
        autoMergeRecoveryReady: true,
        autoMergeSignature: f.mainSha + ':' + tree,
        autoMergeObservedSince: iso(base - 20 * MIN),
        autoMergeLastObservedAt: iso(base - 10_000),
      },
      base
    );
    const before = f.read();
    const notes = [];
    const runLanding = vi.fn(async () => {});
    let polls = 0;
    await expect(
      watch(f.paths, LEASE, {
        sleep: async () => {
          if (++polls > 1) throw new Error('stop watcher fixture');
        },
        now: () => base,
        notifyIfDueImpl: () => {},
        recoveryOptions: {
          isDetachedWatcher: () => true,
          acquireLandLock: async () => ({ protected: true, registerGroup: async () => true, release: async () => {} }),
          startHeartbeat: () => null,
          note: (_paths, text) => notes.push(text),
          run: recoveryDeps(f, base).deps.run,
          runLanding,
        },
      })
    ).rejects.toThrow('stop watcher fixture');
    expect(runLanding).not.toHaveBeenCalled();
    expect(notes).toEqual([]);
    const after = f.read();
    expect(after.blockedRecoveryLandedSha).toBe(before.blockedRecoveryLandedSha);
    expect(after.landingUnverified).toBe(before.landingUnverified);
    expect(after.autoMergeFailoverAttempted).toBeFalsy();
    expect(after.autoMergeObservedSince).toBe(before.autoMergeObservedSince);
    expect(existsSync(f.paths.lockDir)).toBe(true);
  });

  it('leaves a failure that is not the refreeze to the ordinary handling, even after the commit', async () => {
    const { f, code, stderr } = await landWith((fixture, paths) => {
      commitMerge(fixture)(paths);
      throw new Error('injected post-commit failure');
    });
    expect(code).toBe(1);
    expect(mainSha(f)).not.toBe(f.mainSha);
    expect(stderr).toContain('injected post-commit failure');
    expect(stderr).not.toContain('LANDED');
    expect(existsSync(f.paths.lockDir)).toBe(false);
    // The action failed, so the wrapper put the checkout back to read-only; the fixture must be removable.
    thawCheckout({ cwd: f.mainPath, gitDir: f.paths.mainGitDir });
  });

  it('does not claim a landing when the refreeze fails and main never moved', async () => {
    const { f, code, stderr } = await landWith((_fixture, paths) => breakFreeze(paths));
    expect(code).toBe(1);
    expect(mainSha(f)).toBe(f.mainSha);
    expect(stderr).toContain('refreezing the main checkout failed');
    expect(stderr).not.toContain('LANDED');
    // Nothing landed, so nothing is held back: the lease is released as before.
    expect(existsSync(f.paths.lockDir)).toBe(false);
    rmSync(join(f.paths.mainGitDir, 'ph-freeze.json'));
  });

  it('does not release a landed lease when the AUTO_MERGE the watcher was observing has cleared', async () => {
    const f = makeFixture({ kind: 'none' });
    const base = Date.now();
    const landedSha = 'd'.repeat(40);
    f.writeOwner(
      {
        landedByOrdinaryLanding: true,
        blockedRecoveryLandedSha: landedSha,
        autoMergeRecoveryReady: true,
        autoMergeSignature: f.mainSha + ':' + f.treeSha,
        autoMergeObservedSince: iso(base - 20 * MIN),
        autoMergeLastObservedAt: iso(base - 10_000),
      },
      base
    );
    // Main is clean and carries no AUTO_MERGE marker: the state in which the watcher releases a lease it was observing.
    let polls = 0;
    await expect(
      watch(f.paths, LEASE, {
        sleep: async () => {
          if (++polls > 1) throw new Error('stop watcher fixture');
        },
        now: () => base,
        notifyIfDueImpl: () => {},
      })
    ).rejects.toThrow('stop watcher fixture');
    expect(existsSync(f.paths.lockDir)).toBe(true);
    expect(f.read().blockedRecoveryLandedSha).toBe(landedSha);
  });

  it('clears the child process from the retained lease and words its step as a landing, not a recovery', async () => {
    const { f, stderr } = await landWith((fixture, paths) => {
      commitMerge(fixture)(paths);
      breakFreeze(paths);
      // The pinned landing runs a child; its pid is on the lease when the refreeze fails.
      const file = join(paths.lockDir, 'owner.json');
      const lease = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(
        file,
        JSON.stringify({ ...lease, owner: { ...lease.owner, childPid: 424242, childStartToken: 'child-token' } }) + '\n'
      );
    });
    const lease = f.read();
    // The lease WAS updated, so the report must not say it could not be.
    expect(stderr).toContain('LANDED as ' + mainSha(f));
    expect(stderr).not.toContain('could not be updated');
    expect(lease.owner.childPid).toBeNull();
    expect(lease.owner.childStartToken).toBeNull();
    expect(lease.step).toBe('LANDED as ' + mainSha(f) + '; landing could not finish, do not repeat it');
    rmSync(join(f.paths.mainGitDir, 'ph-freeze.json'));
  });

  it('still reports the landing when neither the lease nor the failure log can be written', async () => {
    const { f, code, stderr } = await landWith((fixture, paths) => {
      commitMerge(fixture)(paths);
      breakFreeze(paths);
      const file = join(paths.lockDir, 'owner.json');
      const lease = JSON.parse(readFileSync(file, 'utf8'));
      writeFileSync(file, JSON.stringify({ ...lease, leaseId: '9f9f9f9f-1111-4222-8333-444455556666' }) + '\n');
      // A directory where the failure log should be a regular file, so appending to it throws too.
      mkdirSync(join(paths.lockDir, 'alert-failures.log'));
    });
    expect(code).toBe(1);
    expect(stderr).toContain('LANDED as ' + mainSha(f));
    expect(stderr).toContain('the lease could not be updated');
    rmSync(join(f.paths.mainGitDir, 'ph-freeze.json'));
  });

  it.each([
    ['Git answers that it cannot say', () => ({ state: 'unknown' })],
    [
      'the read-back throws',
      () => {
        throw new Error('injected read-back failure');
      },
    ],
  ])('keeps the lease and says main may have moved when the refreeze fails and %s', async (_name, readLanded) => {
    // The commit really is on main; only the read-back is unavailable. A clean checkout is what a landing leaves
    // behind, so releasing on "clean" would drop the lease while main may have moved.
    const { f, code, stderr } = await landWith(
      (fixture, paths) => {
        commitMerge(fixture)(paths);
        breakFreeze(paths);
      },
      { readLanded }
    );
    expect(code).toBe(1);
    expect(mainSha(f)).not.toBe(f.mainSha);

    const lease = f.read();
    expect(stderr).toContain('main may have moved');
    expect(stderr).toContain('could not confirm what refs/heads/main holds');
    expect(stderr).toContain('git show -s --format="%P %T" refs/heads/main');
    expect(stderr).toContain([f.mainSha, f.incomingSha, f.treeSha].join(' '));
    expect(stderr).toContain('Do not run the landing again');
    expect(stderr).toContain('The landing lease is retained');
    expect(stderr).toContain('release-stale --token ' + lease.leaseId + ' --confirm-owner-stopped');
    // It does not claim a commit it could not see, and does not say the lease was released.
    expect(stderr).not.toContain('LANDED as');
    expect(stderr).not.toContain('owner lease released');

    expect(existsSync(f.paths.lockDir)).toBe(true);
    expect(lease.landingUnverified).toBe(true);
    expect(lease).not.toHaveProperty('blockedRecoveryLandedSha');
    expect(lease.step).toContain('LANDING UNVERIFIED');
    expect(lease.owner.pid).toBe(process.pid);
    expect(lease.owner.childPid).toBeNull();

    // A second landing is refused by the retained lease and changes nothing.
    const landAgain = vi.fn();
    await expect(
      land(f.paths, options(f), f.mainPath, {
        watcherStarter: async () => {},
        acquireLock: async () => ({ protected: true, release: async () => {} }),
        runLanding: landAgain,
      })
    ).rejects.toThrow(/LANDING UNVERIFIED/);
    expect(landAgain).not.toHaveBeenCalled();
    expect(f.read()).toEqual(lease);

    // `status` tells the same story, and recover-blocked refuses in the same words.
    const chunks = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    expect(await main(['status', '--json'], { cwd: f.mainPath })).toBe(0);
    expect(JSON.parse(chunks.join('')).landingUnverified).toBe(true);
    chunks.length = 0;
    expect(await main(['status'], { cwd: f.mainPath })).toBe(0);
    // The status sentence itself, not only the lease's step text that status also prints.
    expect(chunks.join('')).toContain('a landing may have happened and Git could not confirm what main holds');
    expect(chunks.join('')).toContain([f.mainSha, f.incomingSha, f.treeSha].join(' '));
    expect(chunks.join('')).toContain('Do not run the landing again');
    write.mockRestore();
    const refused = await recoverBlocked(
      f.paths,
      { ...confirmed, token: lease.leaseId },
      recoveryDeps(f, Date.now()).deps
    ).then(
      () => '',
      (error) => error.message
    );
    expect(refused).toContain('main may have moved');
    expect(refused).toContain([f.mainSha, f.incomingSha, f.treeSha].join(' '));
    expect(refused).toContain('Do not run the landing again');

    // The owner-confirmed release stays available.
    rmSync(join(f.paths.mainGitDir, 'ph-freeze.json'));
    writeFileSync(
      join(f.paths.lockDir, 'owner.json'),
      JSON.stringify({ ...lease, owner: { ...lease.owner, pid: 0x7fffffff, pidStartToken: 'recorded-token' } }) + '\n'
    );
    expect(
      await main(['release-stale', '--token', lease.leaseId, '--confirm-owner-stopped'], { cwd: f.mainPath })
    ).toBe(0);
    expect(existsSync(f.paths.lockDir)).toBe(false);
  });

  it('answers unknown, not not-landed, when Git cannot read main at all', () => {
    // No injection: the real classifier is pointed at a directory that is not a repository, and at one that is missing.
    // The directory is fresh, with Git's own upward search stopped at its parent and no inherited repository variables,
    // so the answer cannot depend on where the host's temporary directory happens to live.
    const f = makeFixture({ kind: 'none' });
    const pins = { mainSha: f.mainSha, incomingSha: f.incomingSha, treeSha: f.treeSha };
    const plain = mkdtempSync(join(tmpdir(), 'main-landing-plain-'));
    try {
      vi.stubEnv('GIT_CEILING_DIRECTORIES', tmpdir());
      for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) vi.stubEnv(name, undefined);
      expect(landedState({ mainPath: plain }, pins)).toEqual({ state: 'unknown' });
      expect(landedState({ mainPath: join(plain, 'does-not-exist') }, pins)).toEqual({ state: 'unknown' });
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('tells a landed commit from one that is not there, by the pinned tip, parents and tree', () => {
    const f = makeFixture({ kind: 'none' });
    const pins = { mainSha: f.mainSha, incomingSha: f.incomingSha, treeSha: f.treeSha };
    // Main is still at the reviewed tip: the landing did not happen.
    expect(landedState(f.paths, pins)).toEqual({ state: 'not-landed' });
    commitMerge(f)(f.paths);
    const landedSha = mainSha(f);
    expect(landedState(f.paths, pins)).toEqual({ state: 'landed', sha: landedSha });
    // The same tip under other pins is neither the reviewed tip nor the reviewed landing: not something to release on.
    expect(landedState(f.paths, { ...pins, treeSha: f.mainSha })).toEqual({ state: 'unknown' });
    // The landing commit with something after it is not "exactly the landing" either.
    git(f.mainPath, [
      '-c',
      'core.hooksPath=' + join(f.fixture, 'no-hooks'),
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'later',
    ]);
    expect(mainSha(f)).not.toBe(landedSha);
    expect(landedState(f.paths, pins)).toEqual({ state: 'unknown' });
  });

  /**
   * A `git` ahead of the real one on PATH. While `flag` exists it fails the legacy path's read of `HEAD^{commit}` (the
   * first step after the landing action returned), and, while `flagMain` exists, the read-back of refs/heads/main too.
   */
  function failingGit(f) {
    const dir = join(f.fixture, 'git-after-action');
    mkdirSync(dir);
    const flag = join(dir, 'fail-head-read');
    const flagMain = join(dir, 'fail-main-read');
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    writeFileSync(
      join(dir, 'git'),
      [
        '#!/bin/sh',
        'for arg in "$@"; do',
        `  if [ -f "${flag}" ] && [ "$arg" = "HEAD^{commit}" ]; then echo "fatal: injected failure" >&2; exit 128; fi`,
        `  if [ -f "${flagMain}" ] && [ "$arg" = "refs/heads/main^{commit}" ]; then echo "fatal: injected failure" >&2; exit 128; fi`,
        'done',
        `exec "${realGit}" "$@"`,
        '',
      ].join('\n')
    );
    chmodSync(join(dir, 'git'), 0o755);
    vi.stubEnv('PATH', dir + ':' + process.env.PATH);
    return { flag, flagMain };
  }

  it.skipIf(process.platform === 'win32').each([[false], [true]])(
    'reads Git back after a step that fails once the landing action has returned, not only a failed refreeze (main unreadable: %s)',
    async (alsoMain) => {
      // landWith builds the fixture inside the call, so the stand-in is installed from the action itself.
      let flags;
      const out = await landWith((fixture, paths) => {
        flags = failingGit(fixture);
        commitMerge(fixture)(paths);
        writeFileSync(flags.flag, 'x');
        if (alsoMain) writeFileSync(flags.flagMain, 'x');
      });
      const { f, code, stderr } = out;
      // The refreeze worked this time, so the checkout is read-only again; thaw it so the fixture can be removed.
      expect(freezeStatus({ cwd: f.mainPath, gitDir: f.paths.mainGitDir })).toBe('frozen');
      thawCheckout({ cwd: f.mainPath, gitDir: f.paths.mainGitDir });
      expect(code).toBe(1);
      expect(mainSha(f)).not.toBe(f.mainSha);
      expect(stderr).not.toContain('refreezing the main checkout failed');
      expect(stderr).not.toContain('owner lease released');
      expect(existsSync(f.paths.lockDir)).toBe(true);
      if (alsoMain) {
        expect(stderr).toContain('the landing action finished but a later step failed');
        expect(stderr).toContain('could not confirm what refs/heads/main holds');
        expect(f.read().landingUnverified).toBe(true);
      } else {
        expect(stderr).toContain('LANDED as ' + mainSha(f));
        expect(stderr).toContain('a later step failed');
        expect(f.read().blockedRecoveryLandedSha).toBe(mainSha(f));
      }
    }
  );

  it.each([
    ['nothing', undefined],
    ['a landed answer with no commit', { state: 'landed' }],
    ['an answer of an unknown kind', { state: 'maybe' }],
  ])('treats %s from the read-back as unknown and keeps the lease', async (_name, answer) => {
    const { f, code } = await landWith(
      (fixture, paths) => {
        commitMerge(fixture)(paths);
        breakFreeze(paths);
      },
      { readLanded: () => answer }
    );
    expect(code).toBe(1);
    expect(f.read().landingUnverified).toBe(true);
    expect(existsSync(f.paths.lockDir)).toBe(true);
    rmSync(join(f.paths.mainGitDir, 'ph-freeze.json'));
  });
});

describe('the watcher never releases a lease that records a landing (PEWORK-1409 review)', () => {
  /**
   * One poll of the watcher over a lease it has been observing with an orphan AUTO_MERGE that has since cleared. The
   * Git read that decides "the orphan cleared" (`cleanMainImpl`) is where an ordinary landing that has just landed
   * records itself on the lease, so the watcher's own copy of the lease is older than the lease on disk.
   */
  async function pollWhileLanding(marker, { landerAlive = false, beforePoll = null } = {}) {
    const f = makeFixture({ kind: 'none' });
    const base = Date.now();
    const self = { pid: process.pid, pidStartToken: processStartToken(process.pid) };
    const recorded = ownerRecord(f, base, {}).owner;
    // false: the recorded lander is gone. true: it is this process. 'child': the lander is gone but the child it
    // started is this process. 'other-host': it is this process, recorded on a host this one cannot probe.
    const lander =
      landerAlive === true
        ? { owner: { ...recorded, ...self } }
        : landerAlive === 'child'
          ? { owner: { ...recorded, childPid: self.pid, childStartToken: self.pidStartToken } }
          : landerAlive === 'other-host'
            ? { owner: { ...recorded, ...self, host: 'another-host.invalid' } }
            : {};
    f.writeOwner(
      { autoMergeObservedSince: iso(base - 5 * MIN), autoMergeLastObservedAt: iso(base - 10_000), ...lander },
      base
    );
    // The watcher posts its retry note through the repository's board script; this stand-in records each note it is
    // asked to post, so "no retry note" is something the test can see.
    const boardLog = join(f.fixture, 'board-notes.log');
    mkdirSync(join(f.fixture, 'scripts'));
    writeFileSync(
      join(f.fixture, 'scripts', 'agent-board.mjs'),
      "import { appendFileSync } from 'node:fs';\nappendFileSync(new URL('../board-notes.log', import.meta.url), process.argv[3] + '\\n');\n"
    );
    const notes = [];
    const runLanding = vi.fn(async () => {});
    let polls = 0;
    const result = await watch(f.paths, LEASE, {
      sleep: async () => {
        if (++polls > 2) throw new Error('stop watcher fixture');
        beforePoll?.(f, polls);
      },
      now: () => base,
      notifyIfDueImpl: () => {},
      cleanMainImpl: () => {
        if (marker) f.writeOwner({ ...marker }, base);
        return true;
      },
      recoveryOptions: {
        isDetachedWatcher: () => true,
        acquireLandLock: async () => ({ protected: true, registerGroup: async () => true, release: async () => {} }),
        startHeartbeat: () => null,
        note: (_paths, text) => notes.push(text),
        run: recoveryDeps(f, base).deps.run,
        runLanding,
      },
    }).then(
      (code) => ({ code }),
      (error) => ({ error: error.message })
    );
    return { f, result, runLanding, polls, boardLog };
  }

  it('releases an orphan that cleared on its own, as before', async () => {
    const { f, result, boardLog } = await pollWhileLanding(null);
    expect(result).toEqual({ code: 0 });
    expect(existsSync(f.paths.lockDir)).toBe(false);
    expect(readFileSync(boardLog, 'utf8')).toContain('The landing lease was released; retry the same pinned landing');
  });

  it('leaves a lease alone while the lander that owns it is still running, even with no marker yet', async () => {
    // A landing that has just committed looks like "an orphan that cleared": clean checkout, no AUTO_MERGE. The lander
    // may be about to record itself, so the watcher does not release the lease under it and posts no retry note.
    const { f, result, runLanding, boardLog } = await pollWhileLanding(null, { landerAlive: true });
    expect(result).toEqual({ error: 'stop watcher fixture' });
    expect(existsSync(f.paths.lockDir)).toBe(true);
    expect(f.read().owner.pid).toBe(process.pid);
    expect(runLanding).not.toHaveBeenCalled();
    expect(existsSync(boardLog)).toBe(false);
  });

  it('releases it on a later poll once the lander that held it has stopped', async () => {
    // The first poll clears the orphan observation and declines the release; the observation must be put back, or no
    // later poll would look again and the lease would outlive its lander.
    const { f, result } = await pollWhileLanding(null, {
      landerAlive: true,
      beforePoll: (fixture, poll) => {
        if (poll !== 2) return;
        const file = join(fixture.paths.lockDir, 'owner.json');
        const lease = JSON.parse(readFileSync(file, 'utf8'));
        writeFileSync(file, JSON.stringify({ ...lease, owner: { ...lease.owner, pid: 0x7fffffff } }) + '\n');
      },
    });
    expect(result).toEqual({ code: 0 });
    expect(existsSync(f.paths.lockDir)).toBe(false);
  });

  it('also holds it while only the child the lander started is still running', async () => {
    const { f, result, boardLog } = await pollWhileLanding(null, { landerAlive: 'child' });
    expect(result).toEqual({ error: 'stop watcher fixture' });
    expect(existsSync(f.paths.lockDir)).toBe(true);
    expect(existsSync(boardLog)).toBe(false);
  });

  it.each([
    ['has stopped', false],
    ['is recorded on a host this one cannot probe', 'other-host'],
  ])('still releases an orphan that cleared once the lander %s, as before', async (_name, landerAlive) => {
    // Only a lander that is positively running holds the lease: a stopped or unprobeable one does not.
    const { f, result } = await pollWhileLanding(null, { landerAlive });
    expect(result).toEqual({ code: 0 });
    expect(existsSync(f.paths.lockDir)).toBe(false);
  });

  it.each([
    ['a landed commit', { landedByOrdinaryLanding: true, blockedRecoveryLandedSha: 'd'.repeat(40) }],
    ['an unverified landing', { landingUnverified: true }],
  ])('leaves the lease alone when %s was recorded while the poll was reading Git', async (_name, marker) => {
    const { f, result, runLanding, boardLog } = await pollWhileLanding(marker);
    // The watcher is still alive and watching (it stopped only because the fixture's clock ran out), not finished.
    expect(result).toEqual({ error: 'stop watcher fixture' });
    expect(existsSync(f.paths.lockDir)).toBe(true);
    const after = f.read();
    expect(after.blockedRecoveryLandedSha ?? null).toBe(marker.blockedRecoveryLandedSha ?? null);
    expect(after.landingUnverified === true).toBe(marker.landingUnverified === true);
    expect(runLanding).not.toHaveBeenCalled();
    // No "retry the same pinned landing" note for a landing that already happened, or may have.
    expect(existsSync(boardLog)).toBe(false);
  });
});

describe('the owner-confirmed ends and the alerts say what a lease records about a landing (PEWORK-1409)', () => {
  const landedSha = 'd'.repeat(40);
  const CASES = [
    ['a landed lease', { landedByOrdinaryLanding: true, blockedRecoveryLandedSha: landedSha }],
    ['an unverified landing', { landingUnverified: true }],
  ];

  /** The repository's board script, replaced by one that records each note it is asked to post. */
  function boardLogFor(f) {
    const boardLog = join(f.fixture, 'board-notes.log');
    mkdirSync(join(f.fixture, 'scripts'));
    writeFileSync(
      join(f.fixture, 'scripts', 'agent-board.mjs'),
      "import { appendFileSync } from 'node:fs';\nappendFileSync(new URL('../board-notes.log', import.meta.url), process.argv[3] + '\\n');\n"
    );
    return boardLog;
  }

  async function runMain(f, argv) {
    const chunks = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      chunks.push(String(chunk));
      return true;
    });
    try {
      const code = await main(argv, { cwd: f.mainPath });
      return { code, out: chunks.join('') };
    } finally {
      write.mockRestore();
    }
  }

  const landedWords = 'LANDED as ' + landedSha;
  const unverifiedWords = 'Git could not confirm, so main may have moved';
  /** What the owner-confirmed end of the lease tells the operator to do next, with the pinned values spelled out. */
  const nextAfterEnding = (f, marker) =>
    marker.landingUnverified
      ? 'Before any new landing, check that refs/heads/main is still ' +
        f.mainSha +
        ' (nothing landed) or that its parents and tree read "' +
        [f.mainSha, f.incomingSha, f.treeSha].join(' ') +
        '" (it landed), then run `npm run main:freeze`.'
      : 'Run `npm run main:freeze` next; do not repeat the landing.';

  it.each(CASES)(
    'release-stale names the landing %s records, in its output, its board note and its archive',
    async (_name, marker) => {
      const f = makeFixture({ kind: 'none' });
      f.writeOwner(marker);
      const boardLog = boardLogFor(f);
      const { code, out } = await runMain(f, ['release-stale', '--token', LEASE, '--confirm-owner-stopped']);
      expect(code).toBe(0);
      expect(existsSync(f.paths.lockDir)).toBe(false);
      const note = readFileSync(boardLog, 'utf8');
      const words = marker.landingUnverified ? unverifiedWords : landedWords;
      for (const text of [out, note]) {
        expect(text).toContain(words);
        expect(text).toContain('npm run main:freeze');
      }
      expect(out).toContain(nextAfterEnding(f, marker));
      // The note's record is a sentence of its own, not run into the archive path.
      expect(note).toMatch(/archived record: \S+\. The lease records/);
      // The archived lease still holds the marker itself.
      const archived = JSON.parse(readFileSync(join(f.paths.archiveDir, LEASE + '.json'), 'utf8'));
      expect(archived).toMatchObject(marker);
    }
  );

  it('release-stale of a lease that records no landing says nothing more than before', async () => {
    const f = makeFixture({ kind: 'none' });
    f.writeOwner();
    const boardLog = boardLogFor(f);
    const { code, out } = await runMain(f, ['release-stale', '--token', LEASE, '--confirm-owner-stopped']);
    expect(code).toBe(0);
    expect(out).toBe('stale landing lease released; main was clean and the owner record was archived.\n');
    expect(readFileSync(boardLog, 'utf8')).not.toMatch(/LANDED|could not confirm|main:freeze/);
  });

  it.each(CASES)(
    'a takeover of the lease of %s carries the record to the recovery lease and says so',
    async (_name, marker) => {
      const f = makeFixture({ kind: 'none' });
      const base = Date.now();
      f.writeOwner({ ...marker, occupiedSince: iso(base - 5 * 60 * MIN) }, base);
      const boardLog = boardLogFor(f);
      const words = marker.landingUnverified ? unverifiedWords : landedWords;
      const takeover = await runMain(f, [
        'takeover',
        '--token',
        LEASE,
        '--branch',
        'recovery-lane',
        '--chat',
        CHAT,
        '--model',
        'gpt-6-luna',
        '--reasoning',
        'xhigh',
        '--confirm-owner-stopped',
        '--confirm-chat-dead',
        '--confirm-paid-actor',
      ]);
      expect(takeover.code).toBe(0);
      const replacement = f.read();
      expect(replacement.mode).toBe('recovery');
      expect(replacement).toMatchObject(marker);
      for (const text of [takeover.out, readFileSync(boardLog, 'utf8')]) {
        expect(text).toContain(words);
        expect(text).toContain(
          marker.landingUnverified
            ? 'Do not repeat the landing before refs/heads/main has been checked against the pinned values'
            : 'Do not repeat the landing; end the recovery lease with the release action'
        );
        expect(text).toContain('npm run main:freeze');
      }

      // `status` names the action that works on a taken-over lease: release-stale refuses it.
      const status = await runMain(f, ['status']);
      expect(status.out).toContain('npm run main:landing -- release --token ' + replacement.leaseId);
      expect(status.out).not.toContain('release-stale --token');
      await expect(
        main(['release-stale', '--token', replacement.leaseId, '--confirm-owner-stopped'], { cwd: f.mainPath })
      ).rejects.toThrow('not match a landing lease eligible for stale release');

      // Ending the recovery lease says the same.
      const released = await runMain(f, ['release', '--token', replacement.leaseId]);
      expect(released.code).toBe(0);
      expect(existsSync(f.paths.lockDir)).toBe(false);
      expect(released.out).toContain('recovery lease released; main is clean and has no operation markers.');
      expect(released.out).toContain(words);
      expect(released.out).toContain(nextAfterEnding(f, marker));
    }
  );

  it('a takeover and a release of a lease that records no landing say nothing more than before', async () => {
    const f = makeFixture({ kind: 'none' });
    const base = Date.now();
    f.writeOwner({ occupiedSince: iso(base - 5 * 60 * MIN) }, base);
    const boardLog = boardLogFor(f);
    const takeover = await runMain(f, [
      'takeover',
      '--token',
      LEASE,
      '--branch',
      'recovery-lane',
      '--chat',
      CHAT,
      '--model',
      'gpt-6-luna',
      '--reasoning',
      'xhigh',
      '--confirm-owner-stopped',
      '--confirm-chat-dead',
      '--confirm-paid-actor',
    ]);
    expect(takeover.code).toBe(0);
    expect(takeover.out).toMatch(/before any reset, abort, detach, or replacement\.\n$/);
    const released = await runMain(f, ['release', '--token', f.read().leaseId]);
    expect(released.out).toBe('recovery lease released; main is clean and has no operation markers.\n');
    expect(readFileSync(boardLog, 'utf8')).not.toMatch(/LANDED|could not confirm|main:freeze/);
  });

  const HAIKU = 'claude-haiku-5-5';

  const takeoverArgs = (extra = []) => [
    'takeover',
    '--token',
    LEASE,
    '--branch',
    'recovery-lane',
    '--chat',
    CHAT,
    '--model',
    HAIKU,
    '--confirm-owner-stopped',
    '--confirm-chat-dead',
    ...extra,
  ];

  it('takeover accepts a Haiku actor with the paid-actor confirmation and records its model without a level', async () => {
    const f = makeFixture({ kind: 'none' });
    const base = Date.now();
    f.writeOwner({ occupiedSince: iso(base - 5 * 60 * MIN) }, base);
    const boardLog = boardLogFor(f);

    const takeover = await runMain(f, takeoverArgs(['--confirm-paid-actor']));

    expect(takeover.code).toBe(0);
    const replacement = f.read();
    expect(replacement.mode).toBe('recovery');
    expect(replacement.owner).toMatchObject({
      script: 'paid recovery agent',
      model: HAIKU,
      reasoning: null,
      chatId: CHAT,
    });
    const note = readFileSync(boardLog, 'utf8');
    expect(note).toContain('transferred to a paid recovery agent (' + HAIKU + ')');
    expect(note).not.toMatch(/Luna|null|undefined/);
  });

  it('takeover refuses without the paid-actor confirmation and leaves the lease alone', async () => {
    const f = makeFixture({ kind: 'none' });
    const base = Date.now();
    f.writeOwner({ occupiedSince: iso(base - 5 * 60 * MIN) }, base);
    const before = readFileSync(join(f.paths.lockDir, 'owner.json'), 'utf8');

    await expect(main(takeoverArgs(), { cwd: f.mainPath })).rejects.toThrow(/takeover requires --confirm-paid-actor/);

    expect(readFileSync(join(f.paths.lockDir, 'owner.json'), 'utf8')).toBe(before);
  });

  it('takeover refuses a missing model and leaves the lease alone', async () => {
    const f = makeFixture({ kind: 'none' });
    const base = Date.now();
    f.writeOwner({ occupiedSince: iso(base - 5 * 60 * MIN) }, base);
    const before = readFileSync(join(f.paths.lockDir, 'owner.json'), 'utf8');
    const args = takeoverArgs(['--confirm-paid-actor']);
    args.splice(args.indexOf('--model'), 2);

    await expect(main(args, { cwd: f.mainPath })).rejects.toThrow(/--model must be a non-empty single-line value/);

    expect(readFileSync(join(f.paths.lockDir, 'owner.json'), 'utf8')).toBe(before);
  });

  it('a recovery-mode owner record names a paid recovery agent, not one model', () => {
    const { owner } = newOwner({ chatId: CHAT, branch: 'recovery-lane' }, 'recovery', null);

    expect(owner).toMatchObject({ script: 'paid recovery agent', scriptPath: null, pid: null });
  });

  it('the usage names no one model for either paid command', async () => {
    const f = makeFixture({ kind: 'none' });

    const usage = await runMain(f, ['--help']);

    expect(usage.code).toBe(0);
    expect(usage.out).toContain('takeover --token ID --branch BRANCH --chat ID --model MODEL');
    expect(usage.out).toContain('recover-blocked --token ID --chat ID --model MODEL');
    expect(usage.out).not.toMatch(/gpt-6-luna|xhigh/);
  });

  /** Both thresholds' alert texts for a lease that has been occupied for five hours. */
  function alertsFor(marker) {
    const f = makeFixture({ kind: 'none' });
    const base = Date.now();
    const owner = ownerRecord(f, base, { ...marker, occupiedSince: iso(base - 5 * 60 * MIN) });
    const posted = [];
    notifyIfDue(f.paths, owner, base, (_paths, message) => {
      posted.push(message);
      return true;
    });
    expect(posted).toHaveLength(2);
    return {
      fifteen: posted.find((m) => m.includes('at least 15 minutes')),
      four: posted.find((m) => m.includes('at least 4 hours')),
    };
  }

  it.each(CASES)(
    'the alerts for %s warn against a recovery or a repeat, and do not offer a recovery agent',
    (_name, marker) => {
      const { fifteen, four } = alertsFor(marker);
      const words = marker.landingUnverified ? unverifiedWords : landedWords;
      for (const text of [fifteen, four]) {
        expect(text).toContain(words);
        expect(text).not.toContain('--');
      }
      expect(fifteen).toContain('do not wait or take over');
      expect(four).toContain(
        marker.landingUnverified
          ? 'Do not run recover-blocked, and do not repeat the landing before refs/heads/main has been checked'
          : 'Do not run recover-blocked or the landing again'
      );
      if (marker.landingUnverified) expect(four).toContain('reads back as the pinned tip or as the landing commit');
      expect(four).toContain('release-stale');
      expect(four).toContain('main:freeze');
      expect(four).toContain('Age alone grants no takeover');
      expect(four).not.toContain('launch a paid recovery agent');
    }
  );

  it('the alerts for a lease that records no landing are unchanged', () => {
    const { fifteen, four } = alertsFor({});
    expect(fifteen).toMatch(/lease=0a1b2c3d-1111-4222-8333-444455556666\. Other agents should report the blocker/);
    expect(four).toContain('launch a paid recovery agent (a free agent only observes and reports)');
    for (const text of [fifteen, four])
      expect(text).not.toMatch(/LANDED|could not confirm|recover-blocked|main:freeze/);
  });

  it('release-stale reports the lease as it is under the control lock, not as it was read first', async () => {
    // The lease is read once before the control lock is taken and again under it. A landing that records itself in
    // between (the first read is followed by a process-state probe, which this stand-in uses as its moment) must be
    // the lease whose record the output quotes.
    const f = makeFixture({ kind: 'none' });
    f.writeOwner();
    const boardLog = boardLogFor(f);
    const realKill = process.kill;
    let fired = false;
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === 0x7fffffff && signal === 0) {
        if (!fired) {
          fired = true;
          f.writeOwner({ landingUnverified: true });
        }
        const error = new Error('no such process');
        error.code = 'ESRCH';
        throw error;
      }
      return realKill.call(process, pid, signal);
    });
    try {
      const { code, out } = await runMain(f, ['release-stale', '--token', LEASE, '--confirm-owner-stopped']);
      expect(code).toBe(0);
      expect(fired).toBe(true);
      expect(out).toContain(unverifiedWords);
      expect(readFileSync(boardLog, 'utf8')).toContain(unverifiedWords);
    } finally {
      kill.mockRestore();
    }
  });

  it.each(CASES)(
    'a prepared merge on the lease of %s is reported, and noted, as report only, never as recoverable',
    (_name, marker) => {
      const f = makeFixture();
      const base = Date.now();
      // Every condition that would make a lease without a record recoverable: observed 20 minutes, owner stopped.
      f.writeOwner({ ...observing(f, base, 20), ...marker }, base);
      const posted = [];
      const report = reportBlockedRecovery(f.paths, {
        now: base,
        post: (_paths, message) => {
          posted.push(message);
          return true;
        },
        selfProcessStartTokenImpl: () => 'fixture-token',
      });
      expect(report).toMatchObject({ kind: BLOCK_KINDS.CLEAN_MERGE_HEAD, recoverable: false, eligible: false });
      expect(report.command).toBeNull();
      expect(report.landingRecord).toContain(marker.landingUnverified ? 'could not confirm' : landedSha);
      expect(posted).toHaveLength(1);
      expect(posted[0]).toContain('LANDING BLOCKED, REPORT ONLY');
      expect(posted[0]).toContain(marker.landingUnverified ? 'could not confirm' : landedSha);
      expect(posted[0]).toContain('recover-blocked refuses it');
      expect(posted[0]).not.toContain('RECOVERABLE');
      expect(posted[0]).not.toContain('four-hour takeover path');
      expect(formatBlockedRecovery(report)).toContain('recover-blocked refuses this lease');
    }
  );
});
