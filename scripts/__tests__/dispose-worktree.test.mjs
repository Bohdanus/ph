/**
 * `dispose-worktree.mjs` — the rule set, tested without a repository.
 *
 * WHY NO REPOSITORY, A BOOTSTRAP, OR A SESSION DATABASE
 * -----------------------------------------------------
 * Most effects in `dispose-worktree.mjs` are injected: the command runner, the
 * filesystem, the inventory document, the board rows and the session rows. The
 * unregistered-directory CLI refusal also gets an isolated Git-repository test
 * so both ordinary and dry-run command paths are covered end to end.
 *
 * That is not a stylistic preference. `scripts/__tests__/suite-budgets.test.mjs`
 * derives its list of process-spawning suites from a scan of this directory and
 * requires each one to be declared with a wall-clock budget, so a suite that
 * needed a real `git init` would add ~2s to every full-suite run to learn
 * something a table can say exactly.
 *
 * WHAT IS ASSERTED
 * ----------------
 * That each signal refuses ON ITS OWN. A test which passes all the signals at
 * once and asserts a single refusal proves only that the conjunction refuses;
 * the incident was a conjunction with one arm missing, so each arm gets its own
 * case with every other arm green.
 */

import { describe, expect, it, afterAll, afterEach, beforeEach, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { sep, join } from 'node:path';
import {
  KEEP_REF_PREFIX,
  MAX_INVENTORY_AGE_MS,
  PLACEHOLDER_BRANCHES,
  anchorRefFor,
  dispose as disposeWorktree,
  disposalExitCode,
  isRegenerableIgnored,
  locateInventory,
  inspectOrphanContent,
  orphanPreflight,
  orphanRemovalRefusal,
  preflight,
  protectedContentOnDisk,
  readInventory,
  REFUSALS,
  readGitState,
  readOperationState,
  rebuildCommand,
  resolveOrphanDirectory,
  resolveAvailability,
} from '../dispose-worktree.mjs';
import { SCHEMA_VERSION } from '../lib/worktree-inventory/assemble.mjs';

// The unit harness uses synthetic paths. Supply its operation check explicitly.
const dispose = (cwd, state, options) => disposeWorktree(cwd, state, { checkOperations: () => {}, ...options });

// Imported from its own module, not re-exported: the test asserts against the
// same constant objects the generator writes into WORKTREES.json, so a rename of
// an action value breaks these cases rather than silently agreeing with them.
import { ACTION, LIVE_WINDOW_MS } from '../lib/worktree-inventory/classify.mjs';

vi.setConfig({ testTimeout: 15_000 });

const NOW = 1_800_000_000_000;

/** Normalize a Unix-style path to the platform's native separator. */
const np = (p) => p.split('/').join(sep);

// Real files for the availability rule, which is about whether a path EXISTS —
// something no injected stub can express. Under the OS temp dir, never the repo.
const TMP = mkdtempSync(join(tmpdir(), 'dispose-worktree-availability-'));
const writeFixture = (name, body) => {
  const p = join(TMP, name);
  writeFileSync(p, body);
  return p;
};

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

/** A target that every gate is happy about. One gate is broken per test. */
function greenState(overrides = {}) {
  return {
    found: true,
    name: 'task',
    path: '/repo/.kilo/worktrees/task',
    absolutePath: '/repo/.kilo/worktrees/task',
    branch: 'fix/task',
    detached: false,
    locked: false,
    prunableReason: null,
    tip: 'abc1234',
    mainHead: 'base-sha',
    mainWorktreePath: '/repo',
    isPrimary: false,
    commonDir: '/repo/.git',
    modified: 0,
    untracked: 0,
    dirtyPaths: [],
    statusError: null,
    ignoredPaths: [],
    ignoredWork: [],
    ...overrides,
  };
}

function greenInventory(overrides = {}) {
  return {
    ok: true,
    reason: null,
    generatedAt: new Date(NOW - 60_000).toISOString(),
    generatedAtMs: NOW - 60_000,
    evaluationAt: new Date(NOW - 60_000).toISOString(),
    evaluationAtMs: NOW - 60_000,
    base: 'main',
    mainHead: 'base-sha',
    record: {
      action: ACTION.DISPOSE,
      prunable: true,
      mergedIntoMain: true,
      mergeResultMatchesBase: false,
      patchEquivalence: 'not-applicable',
      mustNotPrune: false,
      derivedLive: false,
      writeHistory: { derivedChatIds: [] },
    },
    ...overrides,
  };
}

const greenBoard = {
  available: true,
  dbPath: '/repo/.git/agent-board/board.db',
  error: null,
  claims: [],
  fileLocks: [],
  liveAgents: [],
};
const greenSessions = { available: true, dbPath: '/home/x/kilo.db', error: null, live: [] };

/**
 * A worktree git is not doing anything to.
 *
 * Supplied by `green()` rather than defaulted inside `preflight`, because the refusal
 * for an ABSENT signal is itself a case below: a helper that filled this in would
 * make that case unreachable, and the check it guards is the one whose absence is
 * unrecoverable if it is ever wrong.
 */
function greenOperationState(overrides = {}) {
  return { gitDir: '/repo/.git/worktrees/task', operations: [], unmerged: [], readError: null, ...overrides };
}

function green(overrides = {}) {
  return preflight({
    target: 'task',
    nowMs: NOW,
    gitState: greenState(),
    operationState: greenOperationState(),
    inventory: greenInventory(),
    board: greenBoard,
    sessions: greenSessions,
    codexOwnership: { status: 'not-applicable', chatIds: [], family: [], reason: null },
    codexOwnerAuditComplete: true,
    ...overrides,
  });
}

/** The codes a verdict refused on, for concise assertions. */
const codes = (v) => v.failures.map((f) => f.code).sort();

describe('dispose preflight', () => {
  it('permits a worktree the inventory calls dispose and nobody is using', () => {
    const verdict = green();
    expect(verdict.failures).toEqual([]);
    expect(verdict.ok).toBe(true);
  });

  it('refuses unless the Codex live-owner audit is explicitly complete', () => {
    const verdict = green({ codexOwnerAuditComplete: false });
    expect(codes(verdict)).toContain('codex-owner-audit-required');
    expect(verdict.ok).toBe(false);
  });

  it.each([
    [
      'unfinished Codex family',
      { status: 'active', chatIds: ['codex-root'], reason: 'unfinished child' },
      'codex-family-active',
    ],
    [
      'unresolved Codex family',
      { status: 'unproven', chatIds: ['codex-root'], reason: 'missing rollout' },
      'codex-owner-unverified',
    ],
    ['missing Codex evidence', null, 'codex-owner-unverified'],
  ])('refuses disposal for %s', (_label, codexOwnership, expected) => {
    const verdict = green({ codexOwnership });
    expect(codes(verdict)).toContain(expected);
    expect(verdict.ok).toBe(false);
  });

  it('permits a Codex-linked tip only when every family transcript is terminal', () => {
    const verdict = green({
      codexOwnership: { status: 'complete', chatIds: ['codex-root'], family: [], reason: null },
    });
    expect(verdict.failures).toEqual([]);
    expect(verdict.ok).toBe(true);
  });

  it.each(['main', 'refs/heads/main'])(
    'permits a net-no-op non-ancestor with a matching %s snapshot and recovery deletion proof',
    (base) => {
      const inventory = greenInventory({
        base,
        record: {
          action: ACTION.DISPOSE,
          prunable: true,
          mergedIntoMain: false,
          mergeResultMatchesBase: true,
          patchEquivalence: 'unmerged',
          mustNotPrune: false,
          derivedLive: false,
          writeHistory: { derivedChatIds: [] },
        },
      });
      const verdict = green({ inventory });
      expect(verdict.ok).toBe(true);
      expect(verdict.deleteUnmergedBranch).toBe(true);
      expect(verdict.deleteReason).toBe('merge-tree-no-op');
      expect(verdict.expectedBaseHead).toBe('base-sha');
    }
  );

  it.each(['main', 'refs/heads/main'])(
    'refuses a net-no-op deletion when %s advanced since the inventory snapshot',
    (base) => {
      const inventory = greenInventory({
        base,
        record: {
          action: ACTION.DISPOSE,
          prunable: true,
          mergedIntoMain: false,
          mergeResultMatchesBase: true,
          patchEquivalence: 'unmerged',
          mustNotPrune: false,
          derivedLive: false,
          writeHistory: { derivedChatIds: [] },
        },
      });
      const verdict = green({ inventory, gitState: greenState({ mainHead: 'advanced-main-sha' }) });
      expect(codes(verdict)).toContain('inventory-base-moved');
      expect(verdict.deleteUnmergedBranch).toBe(false);
    }
  );

  it('keeps patch-absorbed deletion independent of the no-op merge snapshot', () => {
    const inventory = greenInventory({
      mainHead: 'old-main-sha',
      record: {
        action: ACTION.DISPOSE,
        prunable: true,
        mergedIntoMain: false,
        mergeResultMatchesBase: true,
        patchEquivalence: 'absorbed',
        mustNotPrune: false,
        derivedLive: false,
        writeHistory: { derivedChatIds: [] },
      },
    });
    const verdict = green({ inventory, gitState: greenState({ mainHead: 'advanced-main-sha' }) });
    expect(codes(verdict)).not.toContain('inventory-base-moved');
    expect(verdict.deleteUnmergedBranch).toBe(true);
    expect(verdict.deleteReason).toBe('patch-absorbed');
  });

  it('permits an explicitly selected at-risk worktree while preserving its branch and dirty edits for salvage', () => {
    const verdict = green({
      preserveBranch: true,
      gitState: greenState({ modified: 1, untracked: 1, dirtyPaths: ['src/edit.ts', 'notes.txt'] }),
      inventory: greenInventory({
        record: {
          action: ACTION.AT_RISK,
          mustNotPrune: false,
          derivedLive: false,
          writeHistory: {},
        },
      }),
    });

    expect(verdict.failures).toEqual([]);
    expect(verdict.ok).toBe(true);
    expect(verdict.keepBranch).toBe(true);
  });

  it('refuses --keep-branch for a land worktree: landing must delete the branch, not preserve it', () => {
    const verdict = green({
      preserveBranch: true,
      gitState: greenState({ modified: 0, untracked: 0 }),
      inventory: greenInventory({
        record: {
          action: ACTION.LAND,
          mustNotPrune: false,
          derivedLive: false,
          writeHistory: {},
        },
      }),
    });

    expect(codes(verdict)).toContain('action-not-dispose');
    expect(verdict.ok).toBe(false);
  });

  it('does not let branch-preserving removal decide an undecided worktree', () => {
    const verdict = green({
      preserveBranch: true,
      inventory: greenInventory({
        record: {
          action: ACTION.UNDECIDED,
          mustNotPrune: false,
          derivedLive: false,
          writeHistory: {},
        },
      }),
    });

    expect(codes(verdict)).toContain('action-not-dispose');
    expect(verdict.ok).toBe(false);
  });

  it.each([
    [
      'a curated mustNotPrune claim',
      {
        inventory: greenInventory({
          record: { ...greenInventory().record, action: ACTION.AT_RISK, mustNotPrune: true },
        }),
      },
      'must-not-prune',
    ],
    ['a missing common Git directory', { gitState: greenState({ commonDir: '' }) }, 'main-worktree-path-unavailable'],
    ['ignored content', { gitState: greenState({ ignoredWork: ['.env.local'] }) }, 'ignored-content'],
    ['a live board claim', { board: { ...greenBoard, claims: [{ agentId: 'writer' }] } }, 'board-claim'],
    [
      'an operation in progress',
      { operationState: greenOperationState({ operations: [{ operation: 'merge', marker: 'MERGE_HEAD' }] }) },
      'operation-in-progress',
    ],
  ])('still refuses branch-preserving removal for %s', (_label, overrides, expected) => {
    const verdict = green({ preserveBranch: true, ...overrides });
    expect(codes(verdict)).toContain(expected);
    expect(verdict.ok).toBe(false);
  });

  describe('each signal refuses on its own, with every other signal green', () => {
    const cases = [
      ['the target is not a worktree at all', { gitState: { found: false } }, 'unknown-worktree'],
      ['it is the main checkout', { gitState: greenState({ isPrimary: true }) }, 'main-worktree'],
      [
        'Git cannot identify a registered main checkout for post-removal commands',
        { gitState: greenState({ mainWorktreePath: null }) },
        'main-worktree-path-unavailable',
      ],
      [
        'Git cannot identify the repository common directory for post-removal ref operations',
        { gitState: greenState({ commonDir: '' }) },
        'main-worktree-path-unavailable',
      ],
      [
        'it is the base branch in a linked worktree of a bare repository',
        { gitState: greenState({ branch: 'main' }) },
        'main-worktree',
      ],
      [
        'a merge is in progress in it',
        {
          operationState: greenOperationState({
            operations: [{ operation: 'merge', marker: 'MERGE_HEAD', value: 'deadbee' }],
          }),
        },
        'operation-in-progress',
      ],
      [
        'a rebase is in progress in it',
        {
          operationState: greenOperationState({
            operations: [{ operation: 'rebase', marker: 'rebase-merge', value: null }],
          }),
        },
        'operation-in-progress',
      ],
      [
        'its index holds unmerged paths and no operation marker',
        { operationState: greenOperationState({ unmerged: ['f.txt', 'g.ts'] }) },
        'operation-in-progress',
      ],
      [
        'its git state could not be read at all',
        { operationState: greenOperationState({ readError: 'exit 128' }) },
        'operation-state-unreadable',
      ],
      ['no git state was supplied for it', { operationState: undefined }, 'operation-state-absent'],
      [
        'a squash is in progress, which has no abandon command at all',
        {
          operationState: greenOperationState({
            operations: [{ operation: 'squash', marker: 'SQUASH_MSG', value: null }],
          }),
        },
        'operation-in-progress',
      ],
      ['HEAD is detached', { gitState: greenState({ detached: true, branch: '(detached)' }) }, 'detached'],
      ['there is no branch to delete', { gitState: greenState({ branch: '(unknown)' }) }, 'no-branch'],
      ['the inventory is absent', { inventory: { ok: false, reason: 'missing' } }, 'inventory-missing'],
      [
        'the inventory schema is from another disposer',
        { inventory: { ok: false, reason: 'version', version: 3 } },
        'inventory-version',
      ],
      ['the inventory has no entry for it', { inventory: greenInventory({ record: null }) }, 'not-in-inventory'],
      [
        'the inventory is older than the limit',
        { inventory: greenInventory({ generatedAtMs: NOW - MAX_INVENTORY_AGE_MS - 1 }) },
        'inventory-stale',
      ],
      [
        'the inventory calls it in-use, which is what it was',
        {
          inventory: greenInventory({
            record: { action: ACTION.IN_USE, mustNotPrune: false, derivedLive: false, writeHistory: {} },
          }),
        },
        'action-not-dispose',
      ],
      [
        'the inventory calls it land, not dispose',
        {
          inventory: greenInventory({
            record: { action: ACTION.LAND, mustNotPrune: false, derivedLive: false, writeHistory: {} },
          }),
        },
        'action-not-dispose',
      ],
      [
        'the inventory calls it at-risk, which needs a human',
        {
          inventory: greenInventory({
            record: { action: ACTION.AT_RISK, mustNotPrune: false, derivedLive: false, writeHistory: {} },
          }),
        },
        'action-not-dispose',
      ],
      [
        'the inventory cannot tell, so it must not be removed',
        {
          inventory: greenInventory({
            record: { action: ACTION.UNDECIDED, mustNotPrune: false, derivedLive: false, writeHistory: {} },
          }),
        },
        'action-not-dispose',
      ],
      [
        'a curated finding protects it',
        {
          inventory: greenInventory({
            record: { action: ACTION.DISPOSE, mustNotPrune: true, derivedLive: false, writeHistory: {} },
          }),
        },
        'must-not-prune',
      ],
      [
        'the inventory says derived-live, which under --no-live-writers means a suppression rather than a clearance',
        {
          inventory: greenInventory({
            record: {
              action: ACTION.DISPOSE,
              mustNotPrune: false,
              derivedLive: true,
              writeHistory: { derivedChatIds: ['ses_abc'] },
            },
          }),
        },
        'derived-live-writer',
      ],
      [
        'the record carries a write history even where derivedLive was suppressed',
        {
          inventory: greenInventory({
            record: {
              action: ACTION.DISPOSE,
              mustNotPrune: false,
              derivedLive: false,
              writeHistory: { derivedChatIds: ['ses_abc'] },
            },
          }),
        },
        'derived-live-writer',
      ],
      [
        'it is git-locked, so somebody marked it not-to-be-touched',
        { gitState: greenState({ locked: 'reason: in use' }) },
        'locked',
      ],
      [
        'its directory is gone but git still lists it',
        { gitState: greenState({ prunableReason: 'gitdir file points to non-existent location' }) },
        'prunable',
      ],
      [
        'git cannot read a tip for it, so there is nothing to anchor',
        { gitState: greenState({ tip: null }) },
        'no-tip',
      ],
      ['a live session is in it', { sessions: { available: true, live: [{ id: 's1' }] } }, 'live-session'],
      [
        'a board agent was seen in it',
        { board: { ...greenBoard, liveAgents: [{ agentId: 'a1' }] } },
        'board-agent-live',
      ],
      ['a board claim names it', { board: { ...greenBoard, claims: [{ agentId: 'a1' }] } }, 'board-claim'],
      ['a board file lock names it', { board: { ...greenBoard, fileLocks: [{ path: 'a.ts' }] } }, 'board-lock'],
      [
        'it went dirty after the inventory was written',
        { gitState: greenState({ modified: 1, untracked: 0, dirtyPaths: ['.skills/hard-merge.md'] }) },
        'dirty-tree',
      ],
      [
        'it gained an untracked file after the inventory was written',
        { gitState: greenState({ modified: 0, untracked: 1, dirtyPaths: ['notes.md'] }) },
        'dirty-tree',
      ],
    ];

    for (const [when, overrides, expected] of cases) {
      it(`refuses when ${when}`, () => {
        const verdict = green(overrides);
        expect(codes(verdict)).toContain(expected);
        expect(verdict.ok).toBe(false);
      });
    }
  });

  it('refuses the exact shape that destroyed the worktree: a clean tree, a live session, and a branch nobody read', () => {
    // `.kilo/worktrees/stale-citations` on `fix/stale-citations`, 30 minutes old,
    // `git status --porcelain` empty, and two unreleased file locks. Every signal
    // a cleanliness probe cannot produce.
    const verdict = preflight({
      target: 'stale-citations',
      nowMs: NOW,
      operationState: greenOperationState(),
      gitState: greenState({
        name: 'stale-citations',
        branch: 'fix/stale-citations',
        absolutePath: '/repo/.kilo/worktrees/stale-citations',
        tip: '201e985b',
        modified: 0,
        untracked: 0,
      }),
      inventory: greenInventory({ record: { action: ACTION.DISPOSE, prunable: true, mustNotPrune: false } }),
      board: {
        available: true,
        claims: [],
        liveAgents: [{ agentId: 'fix/stale-citations', live: true }],
        fileLocks: [
          { path: '.skills/hard-merge.md', agentId: 'fix/stale-citations' },
          { path: '.skills/photoshop-tool-creation.md', agentId: 'fix/stale-citations' },
        ],
      },
      sessions: { available: true, live: [{ id: 'ses_f0bd', title: 'Worktree Skills Review' }] },
      codexOwnership: { status: 'not-applicable', chatIds: [], family: [], reason: null },
      codexOwnerAuditComplete: true,
    });

    expect(verdict.ok).toBe(false);
    expect(codes(verdict)).toEqual(['board-agent-live', 'board-lock', 'live-session']);
    // The messages have to name the evidence, or an operator cannot act on them.
    const locks = verdict.failures.find((f) => f.code === 'board-lock');
    expect(locks.message).toContain('2 live file lock(s)');
    expect(locks.message).toContain('released by the agent that took them');
  });

  it('reports every failing gate, not just the first', () => {
    const verdict = preflight({
      target: 'task',
      nowMs: NOW,
      gitState: greenState({ isPrimary: true, modified: 2, dirtyPaths: ['a', 'b'] }),
      operationState: greenOperationState(),
      inventory: { ok: false, reason: 'missing' },
      board: { ...greenBoard, claims: [{ agentId: 'x' }] },
      sessions: { available: true, live: [{ id: 's' }] },
      codexOwnership: { status: 'not-applicable', chatIds: [], family: [], reason: null },
      codexOwnerAuditComplete: true,
    });
    expect(codes(verdict)).toEqual(['board-claim', 'dirty-tree', 'inventory-missing', 'live-session', 'main-worktree']);
  });

  it('gives every refusal a non-empty message', () => {
    const verdict = green({
      inventory: { ok: false, reason: 'missing' },
      sessions: { available: true, live: [{ id: 's' }] },
    });
    for (const failure of verdict.failures) {
      expect(failure.message.length).toBeGreaterThan(20);
      expect(failure.message).not.toMatch(/undefined|\[object Object\]/);
    }
  });

  it('refuses when the board is unreadable, because zero rows is not an unowned worktree', () => {
    // The regression test for the fail-open this change originally shipped.
    // `readBoard` degrades to empty rather than throwing — correct for the
    // generator — so a missing `board.db` produced zero rows, and zero rows was
    // indistinguishable from "nobody owns this". Verified before the fix: with
    // both databases absent and a valid `dispose` record present, the guard
    // printed "is clear to dispose", exited 0, and would have removed it.
    const verdict = green({
      board: {
        available: false,
        dbPath: '/repo/.git/agent-board/board.db',
        error: null,
        claims: [],
        fileLocks: [],
        liveAgents: [],
      },
    });
    expect(codes(verdict)).toEqual(['board-unavailable']);
    expect(verdict.failures[0].message).toContain('board.db');
    expect(verdict.failures[0].message).toContain('not an unowned worktree');
  });

  it('refuses when the session database is unreadable, and names THAT database', () => {
    const verdict = green({ sessions: { available: false, dbPath: '/home/x/kilo.db', error: null, live: [] } });
    expect(codes(verdict)).toEqual(['sessions-unavailable']);
    expect(verdict.failures[0].message).toContain('/home/x/kilo.db');
  });

  it('reports a dirty tree as well when both sources are unreadable', () => {
    const verdict = green({
      board: { available: false, dbPath: '/b.db', error: null, claims: [], fileLocks: [], liveAgents: [] },
      sessions: { available: false, dbPath: '/s.db', error: null, live: [] },
      gitState: greenState({ modified: 1, dirtyPaths: ['a'] }),
    });
    expect(codes(verdict)).toEqual(['board-unavailable', 'dirty-tree', 'sessions-unavailable']);
  });

  it('accepts a past inventory at the age limit but refuses any future timestamp', () => {
    expect(green({ inventory: greenInventory({ generatedAtMs: NOW - MAX_INVENTORY_AGE_MS }) }).ok).toBe(true);
    expect(green({ inventory: greenInventory({ generatedAtMs: NOW - MAX_INVENTORY_AGE_MS - 1 }) }).ok).toBe(false);
    expect(green({ inventory: greenInventory({ generatedAtMs: NOW + 1 }) }).ok).toBe(false);
  });

  it('refuses any future pinned evaluation clock even when generation is current', () => {
    const verdict = green({
      inventory: greenInventory({ evaluationAtMs: NOW + 1 }),
    });

    expect(codes(verdict)).toContain('inventory-evaluation-stale');
    expect(verdict.failures.find((failure) => failure.code === 'inventory-evaluation-stale').message).toContain(
      'without `--now`'
    );
  });

  it('refuses a future-dated inventory beyond the freshness limit', () => {
    const verdict = green({
      inventory: greenInventory({ generatedAtMs: NOW + MAX_INVENTORY_AGE_MS + 1 }),
    });
    expect(codes(verdict)).toContain('inventory-stale');
    expect(verdict.failures[0].message).toContain('generated in 15 min');
  });

  it('refuses an inventory whose generatedAt is unparseable rather than treating it as fresh', () => {
    const verdict = green({ inventory: greenInventory({ generatedAt: 'not-a-date', generatedAtMs: NaN }) });
    expect(codes(verdict)).toContain('inventory-stale');
  });
});

describe('inventory schema', () => {
  it.each([
    ['missing', { generatedAt: new Date(NOW).toISOString(), worktrees: [] }],
    ['unsupported', { schemaVersion: SCHEMA_VERSION - 1, generatedAt: new Date(NOW).toISOString(), worktrees: [] }],
  ])('refuses an inventory with a %s schema', (label, doc) => {
    const path = writeFixture(`schema-${label}.json`, JSON.stringify(doc));
    const inventory = readInventory('/repo', greenState(), { nowMs: NOW, path });
    expect(inventory).toMatchObject({ ok: false, reason: 'version', path });

    expect(codes(green({ inventory }))).toContain('inventory-version');
  });

  it('reads the current inventory schema', () => {
    const path = writeFixture(
      'schema-current.json',
      JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        generatedAt: new Date(NOW).toISOString(),
        base: 'main',
        mainHead: 'main-sha',
        ownership: { asOf: new Date(NOW).toISOString() },
        worktrees: [],
      })
    );
    expect(readInventory('/repo', greenState(), { nowMs: NOW, path })).toMatchObject({
      ok: true,
      reason: null,
      base: 'main',
      mainHead: 'main-sha',
      evaluationAtMs: NOW,
      record: null,
    });
  });
});

describe('ownership-source availability', () => {
  // The rule that keeps the fail-open closed without making the tool unusable.
  // Refusing on a board that has never existed would block every fresh clone,
  // since `board.mjs` documents a missing board as a normal state; refusing only
  // when rows exist behind an unreadable database is what closes the hole the
  // incident went through.
  it('treats a database that has never existed as available and empty', () => {
    const missing = join(TMP, 'no-such-dir', 'board.db');
    expect(resolveAvailability({ dbPath: missing, available: false })).toEqual({
      available: true,
      neverExisted: true,
      error: null,
    });
  });

  it('refuses a database that EXISTS but cannot be read', () => {
    const present = writeFixture('board.db', 'not a database at all');
    const verdict = resolveAvailability({ dbPath: present, available: false, error: 'file is not a database' });
    expect(verdict.available).toBe(false);
    expect(verdict.neverExisted).toBe(false);
    expect(verdict.error).toBe('file is not a database');
  });

  it('refuses a present database with no error text rather than inventing one', () => {
    const present = writeFixture('board.db', 'x');
    expect(resolveAvailability({ dbPath: present, available: false }).error).toBe('present but unreadable');
  });

  it('accepts a readable database whatever it returned, empty or not', () => {
    const present = writeFixture('board.db', 'x');
    expect(resolveAvailability({ dbPath: present, available: true, error: 'ignored' })).toEqual({
      available: true,
      neverExisted: false,
      error: null,
    });
  });

  it('refuses a null path that reported unavailable, since there is nothing to prove was absent', () => {
    expect(resolveAvailability({ dbPath: null, available: false }).available).toBe(false);
  });
});

describe('dispose execution', () => {
  /**
   * A runner that records what it was asked and answers from a table, paired
   * with a filesystem that records instead of writing. `dispose()` touches both,
   * so a test that injected only the runner would create `/repo/.git/...` on the
   * machine running the suite — which is why the pair is never separated here.
   */
  function harness(answers = {}) {
    const calls = [];
    const cwdCalls = [];
    const runOptions = [];
    const writes = [];
    const answerCounts = new Map();
    let simulatedBranchRefPresent = true;
    const run = (cwd, args, opts = {}) => {
      cwdCalls.push(cwd);
      calls.push(args);
      runOptions.push(opts);
      const key = args.join(' ');
      const answerKey = answers[key] === undefined ? `${args[0]} ${args[1]}` : key;
      const isBranchDeletion = args[0] === 'branch' && (args[1] === '-d' || args[1] === '-D');
      const isBranchRefCheck =
        args[0] === '--git-dir' &&
        args[2] === 'for-each-ref' &&
        args[3] === '--format=%(refname)' &&
        args[4] === '--' &&
        args[5]?.startsWith('refs/heads/');
      const defaultBranchRefAnswer = isBranchRefCheck ? (simulatedBranchRefPresent ? args[5] : '') : undefined;
      const configured = answers[answerKey] === undefined ? defaultBranchRefAnswer : answers[answerKey];
      const count = answerCounts.get(answerKey) ?? 0;
      answerCounts.set(answerKey, count + 1);
      const answer = Array.isArray(configured) ? configured[Math.min(count, configured.length - 1)] : configured;
      if (answer instanceof Error) throw answer;
      if (isBranchDeletion) simulatedBranchRefPresent = false;
      if (isBranchRefCheck && answers[answerKey] !== undefined) {
        simulatedBranchRefPresent =
          typeof answer === 'string' && answer.split('\n').some((entry) => entry.trim() === args[5]);
      }
      return { stdout: typeof answer === 'string' ? answer : '' };
    };
    const fs = {
      mkdirSync() {},
      writeFileSync(p, data) {
        writes.push({ p, bytes: data.length });
      },
    };
    return { run, fs, calls, cwdCalls, runOptions, writes };
  }

  it('anchors the tip before it removes anything, so no gc can make it unreachable', () => {
    const { run, fs, calls } = harness();
    dispose('/repo', greenState({ tip: 'deadbeef' }), { run, fs });

    const anchorAt = calls.findIndex((c) => c[0] === 'update-ref');
    const removeAt = calls.findIndex((c) => c[0] === 'worktree' && c[1] === 'remove');
    expect(anchorAt).toBeGreaterThanOrEqual(0);
    expect(removeAt).toBeGreaterThan(anchorAt);
    // The EMPTY OLD VALUE is the create-if-absent, and it is what makes this
    // atomic in git rather than a read-then-write in this process. Without it,
    // two concurrent disposals both read "free" and both wrote the bare ref.
    expect(calls[anchorAt]).toEqual(['update-ref', `${KEEP_REF_PREFIX}fix-task`, 'deadbeef', '']);
  });

  it('anchors under the BRANCH, slugged, and validates the ref before writing it', () => {
    // A worktree directory with a space used to produce
    // `fatal: update_ref failed for ref 'refs/keep/disposed/wt space'`, and a
    // crash in the guard is a bypass. The branch is the better source anyway:
    // it is what the anchor has to name.
    const { run, fs, calls } = harness();
    dispose('/repo', greenState({ branch: 'feat/space branch', name: 'wt space' }), { run, fs });
    expect(calls.find((c) => c[0] === 'update-ref')).toEqual([
      'update-ref',
      `${KEEP_REF_PREFIX}feat-space-branch`,
      'abc1234',
      '',
    ]);
    // `check-ref-format` must be asked BEFORE `update-ref`, not after it throws.
    expect(calls.findIndex((c) => c[0] === 'check-ref-format')).toBeLessThan(
      calls.findIndex((c) => c[0] === 'update-ref')
    );
  });

  it('writes no anchor when even the slugged ref is invalid', () => {
    const { run, fs, calls } = harness({ 'check-ref-format refs/keep/disposed/weird': new Error('bad name') });
    const result = dispose('/repo', greenState({ branch: '(weird)', name: '(weird)' }), { run, fs });
    expect(calls.some((c) => c[0] === 'update-ref')).toBe(false);
    expect(calls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false);
    expect(result.worktreeRemoved).toBe(false);
    expect(result.branchDeleted).toBe(false);
    expect(result.branchKept).toBeNull();
  });

  it('never passes --force or -f to worktree remove', () => {
    const { run, fs, calls } = harness();
    dispose('/repo', greenState(), { run, fs });
    for (const call of calls) {
      expect(call).not.toContain('--force');
      expect(call).not.toContain('-f');
    }
  });

  describe('a legacy worktree: the directory goes, the branch stays', () => {
    const legacyInventory = (record = {}) =>
      greenInventory({
        record: {
          action: ACTION.LEGACY,
          mustNotPrune: false,
          derivedLive: false,
          writeHistory: { derivedChatIds: [] },
          ...record,
        },
      });

    it('permits it, because a legacy worktree IS a disposal candidate', () => {
      // The asymmetry is the status: `dispose` means "remove this", and for a
      // legacy worktree what is removed is the directory. Refusing on `legacy`
      // would leave every such worktree exactly where a sweep found it.
      const verdict = green({ inventory: legacyInventory() });
      expect(verdict.failures).toEqual([]);
      expect(verdict.ok).toBe(true);
    });

    it('reports keepBranch, because that is what separates it from a disposal', () => {
      // Read from ONE place and handed to `dispose()`. Derived twice, the
      // inventory could be regenerated between the two reads and the branch
      // would go with the directory on a verdict that no longer applied.
      expect(green({ inventory: legacyInventory() }).keepBranch).toBe(true);
      expect(green().keepBranch).toBe(false);
      expect(green({ inventory: greenInventory({ record: null }) }).keepBranch).toBe(false);
    });

    it('still refuses every signal that protects a live, dirty or in-flight worktree', () => {
      // `legacy` must not become the soft `--force` this program does not have.
      // Each of these is the reason a sweep once destroyed live work, and a
      // status whose only effect is to skip `git branch -d` changes none of them.
      const cases = [
        ['dirty-tree', { gitState: greenState({ modified: 1, untracked: 0, dirtyPaths: ['a.ts'] }) }],
        ['dirty-tree', { gitState: greenState({ modified: 0, untracked: 2, dirtyPaths: ['b.ts'] }) }],
        ['live-session', { sessions: { available: true, live: [{ id: 's1' }] } }],
        ['board-claim', { board: { ...greenBoard, claims: [{ agentId: 'a1' }] } }],
        ['board-lock', { board: { ...greenBoard, fileLocks: [{ path: 'a.ts' }] } }],
        ['board-agent-live', { board: { ...greenBoard, liveAgents: [{ agentId: 'a1' }] } }],
        [
          'derived-live-writer',
          { inventory: legacyInventory({ derivedLive: true, writeHistory: { derivedChatIds: ['ses_abc'] } }) },
        ],
        [
          'operation-in-progress',
          {
            operationState: greenOperationState({
              operations: [{ operation: 'merge', marker: 'MERGE_HEAD', value: 'd' }],
            }),
          },
        ],
        ['ignored-content', { gitState: greenState({ ignoredWork: ['notes.log'] }) }],
      ];
      for (const [expected, overrides] of cases) {
        // The legacy inventory goes LAST so a case that supplies its own record —
        // `derived-live-writer` — is not overwritten by the default one. Written
        // the other way round the case would pass for the wrong reason: a green
        // default record refuses nothing, so the assertion would be vacuous.
        const verdict = green({ ...overrides, inventory: overrides.inventory ?? legacyInventory() });
        expect(codes(verdict), expected).toContain(expected);
        expect(verdict.ok).toBe(false);
      }
    });

    it('never lets a legacy claim override mustNotPrune, which protects content instead of a ref', () => {
      // One is a claim that the work is not accounted for; the other is a claim
      // that it is accounted for and will never be worked on. They are opposite
      // statements about the same tree, and the one about losing content wins.
      const verdict = green({
        inventory: greenInventory({
          record: {
            action: ACTION.LEGACY,
            mustNotPrune: true,
            derivedLive: false,
            writeHistory: {},
          },
        }),
      });
      expect(codes(verdict)).toContain('must-not-prune');
      expect(verdict.ok).toBe(false);
    });

    it('removes the worktree and skips git branch -d', () => {
      const { run, fs, calls } = harness();
      const result = dispose('/repo', greenState(), { run, fs, keepBranch: true });
      expect(result.branchKept).toBe(true);
      expect(result.branchDeleted).toBe(false);
      expect(result.worktreeRemoved).toBe(true);
      const removeAt = calls.findIndex((c) => c.join(' ') === 'worktree remove /repo/.kilo/worktrees/task');
      const verifyAt = calls.findIndex(
        (c) => c.join(' ') === '--git-dir /repo/.git for-each-ref --format=%(refname) -- refs/heads/fix/task'
      );
      expect(removeAt).toBeGreaterThanOrEqual(0);
      expect(verifyAt).toBeGreaterThan(removeAt);
      // The whole status in one assertion: the command that deletes the ref is
      // not run at all, so no `-D` fallback can reach it either.
      expect(calls.some((c) => c[0] === 'branch')).toBe(false);
    });

    it('fails when the retained branch ref disappears during worktree removal', () => {
      const h = harness({
        '--git-dir /repo/.git for-each-ref --format=%(refname) -- refs/heads/fix/task': '',
      });
      const result = dispose('/repo', greenState(), { run: h.run, fs: h.fs, keepBranch: true });

      expect(result).toMatchObject({ worktreeRemoved: true, branchDeleted: false, branchKept: false });
      expect(result.anchorRef).toBe(`${KEEP_REF_PREFIX}fix-task`);
      const anchorAt = h.calls.findIndex((args) => args[0] === 'update-ref');
      expect(anchorAt).toBeGreaterThanOrEqual(0);
      expect(h.calls[anchorAt]).toEqual(['update-ref', `${KEEP_REF_PREFIX}fix-task`, 'abc1234', '']);
      expect(result.steps.join('\n')).toContain('MISSING branch fix/task');
      expect(result.steps.join('\n')).toContain(`captured tip anchored at ${KEEP_REF_PREFIX}fix-task`);
      expect(disposalExitCode(result, { keepBranch: true })).toBe(2);
    });

    it('writes no anchor ref, because the surviving branch IS the copy', () => {
      // An anchor under `refs/keep/disposed/` records "this was removed and this
      // is the only copy". For a kept branch both halves are false, and the ref
      // would sit beside a branch that was never disposed, implying the opposite.
      const { run, fs, calls } = harness();
      const result = dispose('/repo', greenState({ tip: 'deadbeef' }), { run, fs, keepBranch: true });
      expect(calls.some((c) => c[0] === 'update-ref')).toBe(false);
      expect(result.anchorRef).toBeNull();
      expect(result.steps.join('\n')).toContain(`KEPT branch fix/task`);
    });

    it('names the status in the step report, so a reader knows the branch was deliberate', () => {
      const { run, fs } = harness();
      const result = dispose('/repo', greenState(), { run, fs, keepBranch: true });
      expect(result.steps.join('\n')).toContain('branch-preserving disposal mode');
    });

    it('still salvages before removing the directory', () => {
      // Ordering, not coverage: the salvage is the only thing standing between a
      // tree that turned out to hold something and its loss, and skipping it for
      // legacy would make the status a way to delete a worktree unexamined.
      const { run, fs, calls } = harness({
        'diff HEAD --binary': 'diff --git a/x.png b/x.png\n',
        'ls-files --others --exclude-standard -z': 'notes.md\0',
      });
      const tars = [];
      const result = dispose('/repo', greenState(), { run, fs, keepBranch: true, tar: (...a) => tars.push(a) });
      const salvageAt = calls.findIndex((c) => c[0] === 'diff');
      const removeAt = calls.findIndex((c) => c[0] === 'worktree' && c[1] === 'remove');
      expect(salvageAt).toBeGreaterThanOrEqual(0);
      expect(removeAt).toBeGreaterThan(salvageAt);
      expect(result.salvage.written.sort()).toEqual(['tracked.patch', 'untracked.tar']);
      expect(tars).toHaveLength(1);
    });

    it.each([1, 2, 3])('refuses destructive step %i when a Git operation appears late', (refusalAt) => {
      const h = harness({
        'diff HEAD --binary': 'diff --git a/x.png b/x.png\n',
        'ls-files --others --exclude-standard -z': 'notes.md\0',
      });
      let checks = 0;
      const result = dispose('/repo', greenState({ modified: 1, untracked: 1, dirtyPaths: ['x.png', 'notes.md'] }), {
        run: h.run,
        fs: h.fs,
        keepBranch: true,
        tar: () => {},
        checkOperations: () => {
          if (++checks === refusalAt) throw new Error('Git operation started');
        },
      });
      const destructive = h.calls.filter((args) => ['reset', 'clean', 'worktree'].includes(args[0]));
      expect(destructive.map((args) => args[0])).toEqual(['reset', 'clean', 'worktree'].slice(0, refusalAt - 1));
      expect(result.worktreeRemoved).toBe(false);
      expect(result.steps.join(' ')).toContain('Git operation started');
    });

    it('clears dirty files only after archiving them, then verifies cleanliness before removal', () => {
      const h = harness({
        'diff HEAD --binary': 'diff --git a/x.png b/x.png\n',
        'ls-files --others --exclude-standard -z': 'notes.md\0',
      });
      const tars = [];
      const result = dispose('/repo', greenState({ modified: 1, untracked: 1, dirtyPaths: ['x.png', 'notes.md'] }), {
        run: h.run,
        fs: h.fs,
        keepBranch: true,
        tar: (...args) => tars.push(args),
      });

      const archiveAt = h.calls.findIndex((call) => call[0] === 'diff');
      const resetAt = h.calls.findIndex((call) => call[0] === 'reset');
      const cleanAt = h.calls.findIndex((call) => call[0] === 'clean');
      const verifyAt = h.calls.findIndex((call) => call.join(' ') === 'status --porcelain');
      const removeAt = h.calls.findIndex((call) => call[0] === 'worktree' && call[1] === 'remove');
      expect(tars).toHaveLength(1);
      expect(archiveAt).toBeLessThan(resetAt);
      expect(resetAt).toBeLessThan(cleanAt);
      expect(cleanAt).toBeLessThan(verifyAt);
      expect(verifyAt).toBeLessThan(removeAt);
      expect(result.worktreeRemoved).toBe(true);
      expect(result.branchKept).toBe(true);
      expect(h.calls.some((call) => call[0] === 'branch')).toBe(false);
    });

    it('keeps the worktree and never resets when the archived patch does not reproduce the edits', () => {
      // The patch is the only copy once `reset --hard` runs. If reverse-applying it to the live
      // tree fails, it does not describe the edits, so nothing may be discarded.
      const h = harness({
        'diff HEAD --binary': 'diff --git a/latin1.txt b/latin1.txt\n',
        'apply --check': new Error('error: patch failed: latin1.txt:1'),
      });
      const result = dispose('/repo', greenState({ modified: 1, dirtyPaths: ['latin1.txt'] }), {
        run: h.run,
        fs: h.fs,
        keepBranch: true,
      });

      const checkAt = h.calls.findIndex((call) => call[0] === 'apply');
      expect(checkAt).toBeGreaterThanOrEqual(0);
      expect(h.calls[checkAt].slice(0, 3)).toEqual(['apply', '--check', '--reverse']);
      expect(h.calls[checkAt][3]).toMatch(/tracked\.patch$/);
      expect(h.calls.some((call) => call[0] === 'reset' || call[0] === 'clean')).toBe(false);
      expect(h.calls.some((call) => call[0] === 'worktree' && call[1] === 'remove')).toBe(false);
      expect(result.worktreeRemoved).toBe(false);
      expect(result.steps.join('\n')).toContain('unable to clear archived edits (error: patch failed');
    });

    it('keeps the branch even when git would have refused to delete it anyway', () => {
      // `git branch -d` refusing an unmerged branch is the guard on the last step
      // of an ordinary disposal. Legacy does not consult it, because the command
      // is not run — so the two halves of the program cannot be confused for each
      // other in the step report.
      const { run, fs, calls } = harness();
      const result = dispose('/repo', greenState(), { run, fs, keepBranch: true });
      expect(calls.some((c) => c[0] === 'branch')).toBe(false);
      expect(result.steps.join('\n')).toContain('branch-preserving disposal mode');
    });
  });

  it('deletes the branch with -d, and keeps it when git refuses', () => {
    const ok = harness();
    const kept = harness({
      'branch -d fix/task': new Error("error: the branch 'fix/task' is not fully merged"),
      '--git-dir /repo/.git for-each-ref --format=%(refname) -- refs/heads/fix/task': 'refs/heads/fix/task',
    });

    const deleted = dispose('/repo', greenState({ mainWorktreePath: '/foreign/reused-main' }), {
      run: ok.run,
      fs: ok.fs,
    });
    expect(deleted.branchDeleted).toBe(true);
    const deleteAt = ok.calls.findIndex((c) => c.join(' ') === 'branch -d fix/task');
    expect(deleteAt).toBeGreaterThanOrEqual(0);
    expect(ok.cwdCalls[deleteAt]).toBe('/foreign/reused-main');
    expect(ok.runOptions[deleteAt].env).toMatchObject({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'branch.fix/task.remote',
    });
    expect(ok.runOptions[deleteAt].env.GIT_CONFIG_VALUE_0).toMatch(/^codex-disposer-no-upstream-[0-9a-f-]{36}$/);
    expect(ok.calls.some((c) => c.includes('-D'))).toBe(false);

    const refused = dispose('/repo', greenState(), { run: kept.run, fs: kept.fs });
    expect(refused.branchDeleted).toBe(false);
    expect(refused.steps.join('\n')).toContain('KEPT branch fix/task');
    // The anchor is what makes a kept branch recoverable, so it must be reported.
    expect(refused.steps.join('\n')).toContain(KEEP_REF_PREFIX);
  });

  it('fails when a branch ref exists again after the deletion command succeeds', () => {
    const h = harness({
      '--git-dir /repo/.git for-each-ref --format=%(refname) -- refs/heads/fix/task': 'refs/heads/fix/task',
    });
    const result = dispose('/repo', greenState(), { run: h.run, fs: h.fs });

    expect(result).toMatchObject({ worktreeRemoved: true, branchDeleted: true, branchKept: true });
    expect(result.steps.join('\n')).toContain('exists after the deletion command');
    expect(disposalExitCode(result)).toBe(2);
  });

  it('fails when branch deletion succeeds but its resulting ref cannot be verified', () => {
    const h = harness({
      '--git-dir /repo/.git for-each-ref --format=%(refname) -- refs/heads/fix/task': new Error('spawnSync git ENOENT'),
    });
    const result = dispose('/repo', greenState(), { run: h.run, fs: h.fs });

    expect(result).toMatchObject({ worktreeRemoved: true, branchDeleted: true, branchKept: null });
    expect(disposalExitCode(result)).toBe(2);
    expect(result.steps.join('\n')).toContain('spawnSync git ENOENT');
  });

  it('uses guarded -D only for a verified absorbed branch after anchoring it', () => {
    const h = harness();
    const result = dispose('/repo', greenState(), {
      run: h.run,
      fs: h.fs,
      deleteUnmergedBranch: true,
      deleteReason: 'patch-absorbed',
    });
    const anchorAt = h.calls.findIndex((c) => c[0] === 'update-ref');
    const deleteAt = h.calls.findIndex((c) => c.join(' ') === 'branch -D fix/task');
    expect(anchorAt).toBeGreaterThanOrEqual(0);
    expect(deleteAt).toBeGreaterThan(anchorAt);
    expect(h.cwdCalls[deleteAt]).toBe(greenState().mainWorktreePath);
    expect(result.branchDeleted).toBe(true);
    expect(result.steps.join('\n')).toContain('after anchoring its recovery ref');
  });

  it('deletes a net-no-op merge branch with guarded -D after checking main and anchoring it', () => {
    const h = harness({
      '--git-dir /repo/.git rev-parse --verify main^{commit}': ['base-sha', 'base-sha', 'base-sha'],
    });
    const result = dispose('/repo', greenState(), {
      run: h.run,
      fs: h.fs,
      deleteUnmergedBranch: true,
      deleteReason: 'merge-tree-no-op',
      expectedBaseHead: 'base-sha',
    });
    const anchorAt = h.calls.findIndex((c) => c[0] === 'update-ref');
    const removeAt = h.calls.findIndex((c) => c[0] === 'worktree' && c[1] === 'remove');
    const deleteAt = h.calls.findIndex((c) => c.join(' ') === 'branch -D fix/task');
    expect(anchorAt).toBeGreaterThanOrEqual(0);
    expect(removeAt).toBeGreaterThan(anchorAt);
    expect(deleteAt).toBeGreaterThan(removeAt);
    expect(result.branchDeleted).toBe(true);
    expect(h.calls.filter((c) => c.join(' ') === '--git-dir /repo/.git rev-parse --verify main^{commit}')).toHaveLength(
      3
    );
    expect(result.steps.join('\n')).toContain('deleted net-no-op merge branch fix/task');
  });

  it('keeps the worktree when main advances before net-no-op disposal', () => {
    const h = harness({ '--git-dir /repo/.git rev-parse --verify main^{commit}': 'new-main-sha' });
    const result = dispose('/repo', greenState(), {
      run: h.run,
      fs: h.fs,
      deleteUnmergedBranch: true,
      deleteReason: 'merge-tree-no-op',
      expectedBaseHead: 'base-sha',
    });
    expect(result.worktreeRemoved).toBe(false);
    expect(result.branchDeleted).toBe(false);
    expect(h.calls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false);
    expect(result.steps.join('\n')).toContain('main moved or became unreadable');
  });

  it('keeps the branch anchored if main advances during net-no-op disposal', () => {
    const h = harness({
      '--git-dir /repo/.git rev-parse --verify main^{commit}': ['base-sha', 'base-sha', 'new-main-sha'],
    });
    const result = dispose('/repo', greenState(), {
      run: h.run,
      fs: h.fs,
      deleteUnmergedBranch: true,
      deleteReason: 'merge-tree-no-op',
      expectedBaseHead: 'base-sha',
    });
    expect(result.worktreeRemoved).toBe(true);
    expect(result.branchDeleted).toBe(false);
    expect(result.branchKept).toBe(true);
    expect(h.calls.some((c) => c.join(' ') === 'branch -D fix/task')).toBe(false);
    expect(result.steps.join('\n')).toContain('main moved or became unreadable after worktree removal');
    expect(result.anchorRef).toContain(KEEP_REF_PREFIX);
  });

  it('salvages a binary-safe patch and an untracked archive, and lists what it wrote', () => {
    const h = harness({
      'diff HEAD --binary': 'diff --git a/x.png b/x.png\n',
      'ls-files --others --exclude-standard -z': 'notes.md\0',
    });
    const tars = [];
    const result = dispose('/repo', greenState(), { run: h.run, fs: h.fs, tar: (...a) => tars.push(a) });

    expect(result.salvage.written.sort()).toEqual(['tracked.patch', 'untracked.tar']);
    expect(result.salvage.failed).toEqual([]);
    // Keyed by the SLUGGED FULL PATH plus the name, not by the bare basename:
    // two worktrees can share a basename here, and `mkdirSync(recursive: true)`
    // had the second overwrite the first's archive.
    const SALVAGE_DIR = np('/repo/.git/worktree-salvage/repo-.kilo-worktrees-task-task');
    expect(result.salvage.dir).toBe(SALVAGE_DIR);
    expect(h.writes.map((w) => w.p)).toEqual([`${SALVAGE_DIR}${sep}tracked.patch`]);
    // `tar`, never `git tar` — verified `git: 'tar' is not a git command`. The
    // swallowed failure made a partial salvage report itself as a success.
    expect(tars).toHaveLength(1);
    expect(tars[0][1]).toBe(`${SALVAGE_DIR}${sep}untracked.tar`);
    expect(h.calls.some((c) => c.includes('tar'))).toBe(false);
  });

  it('REPORTS the half of a salvage that failed instead of listing a partial success', () => {
    const h = harness({
      'diff HEAD --binary': 'diff --git a/x b/x\n',
      'ls-files --others --exclude-standard -z': 'notes.md\0',
    });
    const result = dispose('/repo', greenState(), {
      run: h.run,
      fs: h.fs,
      tar: () => {
        throw new Error('Command failed: tar\ntar: /nope: Cannot open: No such file or directory');
      },
    });
    expect(result.salvage.written).toEqual(['tracked.patch']);
    expect(result.salvage.failed).toHaveLength(1);
    expect(result.salvage.failed[0]).toContain('untracked.tar');
    // And the caller says so out loud rather than returning quietly.
    expect(result.steps.join('\n')).toContain('SALVAGE INCOMPLETE');
    expect(result.worktreeRemoved).toBe(false);
    expect(result.branchDeleted).toBe(false);
  });

  it('salvages nothing, and says so, when there is nothing uncommitted', () => {
    const h = harness({ 'diff HEAD --binary': '', 'ls-files --others --exclude-standard -z': '' });
    const tars = [];
    const result = dispose('/repo', greenState(), { run: h.run, fs: h.fs, tar: (...a) => tars.push(a) });
    expect(result.salvage).toBeNull();
    expect(h.writes).toEqual([]);
    expect(tars).toEqual([]);
  });

  it('reports a FAILED worktree removal as text instead of throwing, and deletes no branch', () => {
    // `git worktree remove` used to be called with no try/catch, so a locked
    // worktree produced an uncaught stack trace AFTER the anchor ref had been
    // written — and git's own message on that path reads "use 'remove -f -f' to
    // override", the flag this program exists to deny.
    const { run, fs } = harness({
      'worktree remove /repo/.kilo/worktrees/task': new Error(
        "Command failed: git worktree remove\nfatal: cannot remove a locked working tree;\nuse 'remove -f -f' to override or unlock first"
      ),
    });
    const result = dispose('/repo', greenState(), { run, fs });

    expect(result.worktreeRemoved).toBe(false);
    expect(result.branchDeleted).toBe(false);
    expect(result.branchKept).toBeNull();
    expect(result.steps.join('\n')).toContain('KEPT worktree');
    expect(result.steps.join('\n')).toContain('cannot remove a locked working tree');
    // No branch deletion was attempted, and the captured tip remains anchored.
    expect(result.steps.join('\n')).toContain(KEEP_REF_PREFIX);
  });

  it('skips the anchor when there is no tip to anchor', () => {
    const h = harness();
    const result = dispose('/repo', greenState({ tip: null }), { run: h.run, fs: h.fs });
    expect(h.calls.some((c) => c[0] === 'update-ref')).toBe(false);
    expect(result.anchorRef).toBeNull();
  });

  it('keeps the worktree without anchoring when the main cwd is unavailable', () => {
    const h = harness();
    const result = dispose('/repo', greenState({ mainWorktreePath: null }), { run: h.run, fs: h.fs });
    const message = result.steps.join('\n');

    expect(result).toMatchObject({
      worktreeRemoved: false,
      branchDeleted: false,
      anchorRef: null,
      branchKept: null,
    });
    expect(message).toContain('Git did not report the common directory and');
    expect(h.calls.some((args) => args[0] === 'update-ref' || args[0] === 'worktree')).toBe(false);
  });

  it('does not remove a branch-preserving worktree when its common Git directory is unknown', () => {
    const h = harness();
    const result = dispose('/repo', greenState({ commonDir: '' }), {
      run: h.run,
      fs: h.fs,
      keepBranch: true,
    });

    expect(result.worktreeRemoved).toBe(false);
    expect(result.branchKept).toBeNull();
    expect(h.calls.some((args) => args[0] === 'worktree' && args[1] === 'remove')).toBe(false);
  });

  it('checks a kept branch from the common Git directory after removing its worktree', () => {
    const target = '/repo/.kilo/worktrees/task';
    const h = harness();
    const result = dispose(target, greenState({ absolutePath: target, mainWorktreePath: null }), {
      run: h.run,
      fs: h.fs,
      keepBranch: true,
    });
    const verifyAt = h.calls.findIndex((args) => args[0] === '--git-dir' && args[2] === 'for-each-ref');

    expect(result).toMatchObject({ worktreeRemoved: true, branchDeleted: false, branchKept: true });
    expect(h.cwdCalls[verifyAt]).toBe('/repo/.git');
  });

  it('does not claim a retained branch when its ref check fails after worktree removal', () => {
    const h = harness({
      '--git-dir /repo/.git for-each-ref --format=%(refname) -- refs/heads/fix/task': new Error('EACCES'),
    });
    const result = dispose('/repo', greenState({ mainWorktreePath: null }), {
      run: h.run,
      fs: h.fs,
      keepBranch: true,
    });

    expect(result).toMatchObject({ worktreeRemoved: true, branchDeleted: false, branchKept: null });
    expect(disposalExitCode(result, { keepBranch: true })).toBe(2);
    expect(result.steps.join('\n')).toContain('UNVERIFIED branch fix/task');
    expect(result.steps.join('\n')).toContain('EACCES');
  });

  it('removes the worktree even when the branch deletion is refused, and reports both', () => {
    const h = harness({
      'branch -d fix/task': new Error('not fully merged'),
      '--git-dir /repo/.git rev-parse --verify --quiet refs/heads/fix/task^{commit}': 'abc1234',
    });
    const result = dispose('/repo', greenState(), { run: h.run, fs: h.fs });
    expect(h.calls.some((c) => c.join(' ') === 'worktree remove /repo/.kilo/worktrees/task')).toBe(true);
    expect(result.branchDeleted).toBe(false);
    expect(result.branchKept).toBe(true);
    expect(result.steps.join('\n')).toContain('could not delete it');
    expect(result.steps.join('\n')).not.toContain('so it is unmerged');
  });

  it('deletes the branch from the registered main worktree after removing the target cwd', () => {
    const target = '/repo/.kilo/worktrees/task';
    const main = '/repo/main';
    const h = harness();
    const result = dispose(target, greenState({ absolutePath: target, mainWorktreePath: main }), {
      run: h.run,
      fs: h.fs,
    });
    const removeAt = h.calls.findIndex((args) => args[0] === 'worktree' && args[1] === 'remove');
    const branchDeleteAt = h.calls.findIndex((args) => args.join(' ') === 'branch -d fix/task');

    expect(h.cwdCalls[removeAt]).toBe(target);
    expect(branchDeleteAt).toBeGreaterThan(removeAt);
    expect(h.cwdCalls[branchDeleteAt]).toBe(main);
    expect(result).toMatchObject({ worktreeRemoved: true, branchDeleted: true, branchKept: false });
  });

  it('ignores an unrelated configured upstream when deciding whether to delete a branch', () => {
    const repo = join(TMP, 'branch-upstream-override');
    mkdirSync(repo, { recursive: true });
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'disposer test',
      GIT_AUTHOR_EMAIL: 'disposer@example.invalid',
      GIT_COMMITTER_NAME: 'disposer test',
      GIT_COMMITTER_EMAIL: 'disposer@example.invalid',
    };
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env });

    git('init', '--quiet', '--initial-branch=main');
    writeFileSync(join(repo, 'base.txt'), 'main\n');
    git('add', 'base.txt');
    git('commit', '--quiet', '-m', 'main');
    const mainTip = git('rev-parse', 'HEAD').trim();
    git('switch', '--quiet', '-c', 'topic');
    writeFileSync(join(repo, 'topic.txt'), 'topic\n');
    git('add', 'topic.txt');
    git('commit', '--quiet', '-m', 'topic');
    const topicTip = git('rev-parse', 'HEAD').trim();
    git('switch', '--quiet', 'main');
    git('branch', 'upstream', topicTip);
    git('branch', '--set-upstream-to=upstream', 'topic');

    // Without the command-scoped override, -d accepts the topic because its
    // configured upstream contains it, even though local main does not.
    const ordinaryDelete = spawnSync('git', ['branch', '-d', 'topic'], { cwd: repo, encoding: 'utf8', env });
    expect(ordinaryDelete.status).toBe(0);

    git('branch', 'topic', topicTip);
    git('branch', '--set-upstream-to=upstream', 'topic');
    const guardEnv = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'branch.topic.remote',
      GIT_CONFIG_VALUE_0: 'codex-disposer-no-upstream-test',
    };
    const configuredUpstream = spawnSync('git', ['for-each-ref', '--format=%(upstream)', 'refs/heads/topic'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...env, ...guardEnv },
    });
    const guardedDelete = spawnSync('git', ['branch', '-d', 'topic'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...env, ...guardEnv },
    });

    expect(configuredUpstream.status).toBe(0);
    expect(configuredUpstream.stdout.trim()).toBe('');
    expect(guardedDelete.status).not.toBe(0);
    expect(guardedDelete.stderr).toMatch(/not fully merged/i);
    expect(git('show-ref', '--hash', '--verify', 'refs/heads/topic').trim()).toBe(topicTip);

    // Conversely, a stale upstream must not keep a candidate that really is
    // merged into the designated main worktree from being deleted.
    git('branch', '--force', 'upstream', mainTip);
    git('merge', '--ff-only', 'topic');
    const mergedDelete = spawnSync('git', ['branch', '-d', 'topic'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...env, ...guardEnv },
    });
    expect(mergedDelete.status).toBe(0);
    expect(git('branch', '--list', 'topic').trim()).toBe('');
  });

  it('reports a runner failure without labeling it an unmerged branch', () => {
    const h = harness({
      'branch -d fix/task': new Error('spawnSync git ENOENT'),
      '--git-dir /repo/.git for-each-ref --format=%(refname) -- refs/heads/fix/task': new Error('spawnSync git ENOENT'),
    });
    const result = dispose('/repo', greenState(), { run: h.run, fs: h.fs });
    const message = result.steps.join('\n');

    expect(result.worktreeRemoved).toBe(true);
    expect(result.branchDeleted).toBe(false);
    expect(result.branchKept).toBeNull();
    expect(message).toContain('spawnSync git ENOENT');
    expect(message).toContain('UNVERIFIED branch');
    expect(message).not.toContain('so it is unmerged');
  });

  it('reports an unknown branch when no worktree mapping is available', () => {
    const h = harness();
    const result = dispose('/repo', greenState({ found: false, mainWorktreePath: null, commonDir: '', branch: null }), {
      run: h.run,
      fs: h.fs,
    });

    expect(result).toMatchObject({
      worktreeRemoved: false,
      branchDeleted: false,
      branchKept: null,
    });
    expect(h.calls.some((args) => args[0] === 'worktree')).toBe(false);
  });
});

describe('disposal exit status', () => {
  it('fails when the worktree was not removed', () => {
    expect(disposalExitCode({ worktreeRemoved: false, branchDeleted: false, branchKept: true })).toBe(2);
  });

  it('succeeds after confirmed branch deletion', () => {
    expect(disposalExitCode({ worktreeRemoved: true, branchDeleted: true, branchKept: false })).toBe(0);
  });

  it('succeeds when legacy mode confirms the branch was retained', () => {
    expect(
      disposalExitCode({ worktreeRemoved: true, branchDeleted: false, branchKept: true }, { keepBranch: true })
    ).toBe(0);
  });

  it('fails when branch retention was requested but not confirmed', () => {
    expect(
      disposalExitCode({ worktreeRemoved: true, branchDeleted: false, branchKept: null }, { keepBranch: true })
    ).toBe(2);
  });

  it('fails when the retained branch is confirmed absent', () => {
    expect(
      disposalExitCode({ worktreeRemoved: true, branchDeleted: false, branchKept: false }, { keepBranch: true })
    ).toBe(2);
  });

  it('fails when ordinary disposal did not delete the branch', () => {
    expect(disposalExitCode({ worktreeRemoved: true, branchDeleted: false, branchKept: true })).toBe(2);
  });

  it('fails when branch deletion contradicts requested retention', () => {
    expect(
      disposalExitCode({ worktreeRemoved: true, branchDeleted: true, branchKept: false }, { keepBranch: true })
    ).toBe(2);
  });
});

/**
 * The four fail-open holes, each with the command that produced it.
 *
 * Every one of these was a direction where an ABSENT signal became an EMPTY one,
 * and empty is what "safe" looks like to the next gate.
 */
describe('a signal that could not be read is not an empty signal', () => {
  it('refuses when git status failed, rather than reading zero counts as clean', () => {
    // `statusError` was written at three places and read at none, so a status
    // call that failed for ANY reason left modified and untracked at 0 — and 0
    // is exactly what a clean tree reports. Nothing downstream could tell them
    // apart, because the only difference was in a field nobody looked at.
    const verdict = green({ gitState: greenState({ statusError: 'fatal: not a git repository' }) });
    expect(codes(verdict)).toContain('dirty-tree-unreadable');
    expect(verdict.ok).toBe(false);
    expect(verdict.failures.find((f) => f.code === 'dirty-tree-unreadable').message).toMatch(
      /UNKNOWN rather than clean/
    );
  });

  it('still permits a clean tree, so the unreadable rule is not a blanket refusal', () => {
    expect(green().ok).toBe(true);
    expect(codes(green({ gitState: greenState({ statusError: null }) }))).toEqual([]);
  });

  it('names no command to run when git has none, rather than naming a wrong one', () => {
    // Measured: `git merge --abort` answers "fatal: There is no merge to abort
    // (MERGE_HEAD missing)" during a squash, and `git squash` is not a command. An
    // earlier version substituted `git status` — a report, not a remedy — so the
    // refusal read "Finish or abandon it deliberately — git status".
    const squash = green({
      operationState: greenOperationState({ operations: [{ operation: 'squash', marker: 'SQUASH_MSG', value: null }] }),
    });
    const message = squash.failures.find((f) => f.code === 'operation-in-progress').message;
    expect(message).toMatch(/No safe abort command can be selected for a squash|No operation marker is set/);
    expect(message).not.toMatch(/git status/);
    expect(message).not.toMatch(/git squash --abort/);
  });

  it('names `git am --abort` for a rebase-apply, which `git rebase --abort` cannot do', () => {
    // Both rebase rows are operation `rebase`, and taking the operation NAME produced
    // `git rebase --abort` for `git am` — which fatals with "It looks like 'git am' is
    // in progress".
    const am = green({
      operationState: greenOperationState({
        operations: [{ operation: 'rebase', marker: 'rebase-apply', value: null }],
      }),
    });
    expect(am.failures.find((f) => f.code === 'operation-in-progress').message).toContain('git am --abort');
  });

  it('tells the operator who else is in the worktree before they read an abort command', () => {
    // The refusal names a command that DISCARDS work, and `preflight` already holds
    // the ownership facts. It used to run ahead of every ownership check and drop
    // them, so the advice to consider `git merge --abort` arrived with no hint that a
    // live session was mid-merge in it.
    const message = green({
      board: { ...greenBoard, claims: [{ agentId: 'x' }] },
      sessions: { available: true, dbPath: 'k', error: null, live: [{ id: 's' }] },
    }).failures.find((f) => f.code === 'operation-in-progress')?.message;
    // With no operation there is no refusal at all, which is the first thing to check.
    expect(message).toBeUndefined();

    const withMerge = green({
      operationState: greenOperationState({
        operations: [{ operation: 'merge', marker: 'MERGE_HEAD', value: 'deadbee' }],
      }),
      board: { ...greenBoard, claims: [{ agentId: 'x' }] },
      sessions: { available: true, dbPath: 'k', error: null, live: [{ id: 's' }] },
    }).failures.find((f) => f.code === 'operation-in-progress').message;
    expect(withMerge).toContain('1 board claim(s)');
    expect(withMerge).toContain('1 live session(s)');
    expect(withMerge).toMatch(/before you abort anything/);
  });

  it('adds no ownership sentence when nothing is live, because that is absence of evidence', () => {
    const message = green({
      operationState: greenOperationState({
        operations: [{ operation: 'merge', marker: 'MERGE_HEAD', value: 'deadbee' }],
      }),
    }).failures.find((f) => f.code === 'operation-in-progress').message;
    expect(message).not.toContain('Others are recorded');
    expect(message).toContain('deadbee');
  });

  it('reads an operation state as no-operation rather than as no-answer', () => {
    // The reader's whole contract with `preflight`: a worktree git is not touching
    // reads as an empty ANSWER, and only a read that actually failed reads as a
    // question. Conflating them would put the new refusal on every clean worktree,
    // which is how a guard gets switched off.
    const dir = join(TMP, 'op-state-clean');
    mkdirSync(dir, { recursive: true });
    expect(readOperationState(dir, { gitDirOf: () => dir, readOps: () => [], unmergedOf: () => [] })).toMatchObject({
      gitDir: dir,
      operations: [],
      unmerged: [],
      readError: null,
      unmergedError: null,
    });
  });

  it('records a failed read as readError instead of throwing, so the refusal can name it', () => {
    // `git diff` exiting non-zero has to arrive at `preflight` as a FIELD. A throw
    // here would escape `preflight`, which is a pure decision function with no
    // try/catch of its own, and the operator would see a stack trace instead of the
    // refusal that says which command failed.
    const dir = join(TMP, 'op-state-failed');
    mkdirSync(dir, { recursive: true });
    const boom = () => {
      throw new Error('Command failed: git diff');
    };
    const state = readOperationState(dir, { gitDirOf: () => dir, readOps: () => [], unmergedOf: boom });
    expect(state.readError).toMatch(/git diff/);
    expect(state.unmerged).toEqual([]);

    const verdict = green({ operationState: state });
    expect(codes(verdict)).toEqual(['operation-state-unreadable']);
    expect(verdict.failures[0].message).toMatch(/UNKNOWN rather than no/);
  });

  it('treats a worktree whose git directory cannot be resolved as unreadable, not clean', () => {
    // The shape that would otherwise pass every check: `gitDirOf` returns null, which
    // a `?? []` would read as "no operations". A disposal on that answer removes
    // `.git/worktrees/<name>/` and with it the only record of a merge.
    const state = readOperationState('/nowhere', { gitDirOf: () => null });
    expect(state.readError).toMatch(/absolute-git-dir/);
    expect(codes(green({ operationState: state }))).toEqual(['operation-state-unreadable']);
  });

  it('refuses on gitignored content that no command rebuilds', () => {
    // `git status --porcelain` honours .gitignore, and `ls-files --others
    // --exclude-standard` — which is what salvage() reads — honours it too. So a
    // worktree holding only a `.env` reported zero dirty paths, passed the gate,
    // and was archived by nothing, and `git worktree remove` deleted it.
    const verdict = green({ gitState: greenState({ ignoredWork: ['.env', 'notes.local'] }) });
    expect(codes(verdict)).toContain('ignored-content');
    expect(verdict.failures.find((f) => f.code === 'ignored-content').message).toMatch(
      /no commit, no ref and no reflog/
    );
  });

  it('permits a worktree holding only what a command rebuilds', () => {
    // THE CONSTRAINT THAT SHAPED THIS RULE. Measured on a real worktree in this
    // repository: 53 ignored entries, of which 33 under node_modules/ and 18
    // under dist/. A guard with no exceptions refuses every worktree, and an
    // earlier review here already shipped that mistake with the board database.
    const verdict = green({
      gitState: greenState({
        ignoredPaths: ['node_modules/vite/index.js', 'dist/assets/x.js', 'tsconfig.tsbuildinfo'],
        ignoredWork: [],
      }),
    });
    expect(verdict.ok).toBe(true);
  });
});

describe('the regenerable-ignored rule', () => {
  it('treats every ignore pattern it does not name as content', () => {
    // The allowlist is the exception, not the rule: an unlisted path is work.
    // `.serena/index.db` was here and is not any more — `.serena/` is allowlisted
    // now, because it held seven finished worktrees hostage on its own. The
    // memory subtree it must never swallow replaced it.
    for (const path of ['.vscode/settings.json', 'playwright/.auth/state.json', 'run.log', 'scratch.local']) {
      expect(isRegenerableIgnored(path), `${path} must not be treated as regenerable`).toBe(false);
    }
  });

  it('names a rebuild command for everything it does treat as regenerable', () => {
    for (const path of ['node_modules/a.js', 'dist/assets/x.css', 'coverage/lcov.info', 'tsconfig.tsbuildinfo']) {
      expect(isRegenerableIgnored(path)).toBe(true);
      expect(rebuildCommand(path), `${path} must name how it is rebuilt`).toBeTruthy();
    }
  });

  it('does not let a regenerable prefix cover a sibling that merely starts with it', () => {
    // `dist/` must not exempt `dist-secrets/`, or adding a dot to the prefix
    // would quietly widen what a disposal is allowed to destroy.
    expect(isRegenerableIgnored('dist-secrets/keys.txt')).toBe(false);
    expect(isRegenerableIgnored('node_modules/.cache/x')).toBe(true);
  });

  it('treats a protected subtree as content even though its parent is allowlisted', () => {
    // `.serena/` is regenerable — serena rewrites it on its next activation — and
    // `.serena/memories/` is not, because an agent's notes to itself exist on no
    // ref and no command reproduces them. The parent being allowed must not carry
    // the child with it.
    expect(isRegenerableIgnored('.serena/project.yml')).toBe(true);
    expect(isRegenerableIgnored('.serena/cache/typescript/document_symbols.pkl')).toBe(true);
    expect(isRegenerableIgnored('.serena/memories/')).toBe(false);
    expect(isRegenerableIgnored('.serena/memories/plan.md')).toBe(false);
    expect(rebuildCommand('.serena/memories/plan.md')).toBeNull();
  });

  it('does not treat nested worktrees as regenerable just because their parent is .kilo', () => {
    expect(isRegenerableIgnored('.kilo/worktrees/active/main.ts')).toBe(false);
  });
});

/**
 * The half of the `.serena` rule that cannot be a path test.
 *
 * `ls-files --others --ignored --exclude-standard --directory` collapses a fully
 * ignored directory to its own name, so on a worktree holding only what serena
 * writes it reports `.serena/` and never names a memory — verified on a real
 * worktree, with and without a file under `memories/`. So the exception cannot be
 * found in git's output and has to be looked for on disk, and THAT is the only
 * thing standing between a cleanup sweep and the only copy of a dead session's
 * notes. These run against a real temp directory for that reason.
 */
describe('a protected subtree inside a collapsed allowlisted directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'serena-protected-'));

  beforeEach(() => {
    mkdirSync(join(root, '.serena'), { recursive: true });
    writeFileSync(join(root, '.serena', 'project.yml'), 'project_name: "x"\n');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('finds nothing when the subtree is absent or empty', () => {
    expect(protectedContentOnDisk(root, ['.serena/'])).toEqual([]);
    mkdirSync(join(root, '.serena', 'memories'));
    expect(protectedContentOnDisk(root, ['.serena/'])).toEqual([]);
  });

  it('finds it when the subtree holds a file, which is what git did not report', () => {
    mkdirSync(join(root, '.serena', 'memories'));
    writeFileSync(join(root, '.serena', 'memories', 'plan.md'), 'notes\n');
    expect(protectedContentOnDisk(root, ['.serena/'])).toEqual(['.serena/memories/']);
  });

  it('ignores a reported FILE, which cannot hold a nested subtree', () => {
    writeFileSync(join(root, '.serena', 'project.yml'), 'project_name: "x"\n');
    mkdirSync(join(root, '.serena', 'memories'));
    writeFileSync(join(root, '.serena', 'memories', 'plan.md'), 'notes\n');
    expect(protectedContentOnDisk(root, ['.serena/project.yml'])).toEqual([]);
  });

  it('does not walk a directory the allowlist already covers elsewhere', () => {
    // `node_modules` is reported as one collapsed entry too. Nothing is exempt
    // beneath it, so the walk must not enumerate 18,901 files to learn that.
    expect(protectedContentOnDisk(root, ['node_modules/', 'coverage/', 'dist/'])).toEqual([]);
  });
});

describe('unregistered worktree directories', () => {
  let root;
  let worktreesRoot;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'dispose-orphan-'));
    worktreesRoot = join(root, '.kilo', 'worktrees');
    mkdirSync(worktreesRoot, { recursive: true });
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const resolveOrphan = (cwd, target) =>
    resolveOrphanDirectory(cwd, target, {
      run: () => ({ stdout: `worktree ${root}\nbranch refs/heads/main\n` }),
      realpath: (p) => {
        try {
          return realpathSync(p);
        } catch {
          return p;
        }
      },
    });

  it('resolves a bare name and an explicit path to one real direct child', () => {
    const target = join(worktreesRoot, 'stale-citations');
    mkdirSync(target);

    expect(resolveOrphan(root, 'stale-citations')).toMatchObject({ found: true, name: 'stale-citations' });
    expect(resolveOrphan(root, 'stale-citations').absolutePath).toBe(realpathSync(target));
    expect(resolveOrphan(root, target)).toMatchObject({ found: true, absolutePath: realpathSync(target) });
  });

  it('refuses missing, non-directory, outside, nested and symlink targets distinctly', () => {
    const file = join(worktreesRoot, 'not-a-directory');
    const outside = join(root, 'outside');
    const nested = join(worktreesRoot, 'parent', 'nested');
    const link = join(worktreesRoot, 'directory-link');
    writeFileSync(file, 'not a directory');
    mkdirSync(outside);
    mkdirSync(nested, { recursive: true });
    let symlinkCreated = false;
    try {
      symlinkSync(outside, link);
      symlinkCreated = true;
    } catch {
      // On Windows without developer mode, creating a symlink requires elevation.
      // The symlink-specific assertion is skipped below; the other four cases
      // still run and remain verifiable.
    }

    expect(resolveOrphan(root, worktreesRoot)).toMatchObject({ found: false, reason: 'not-direct-child' });
    expect(resolveOrphan(root, 'missing')).toMatchObject({ found: false, reason: 'missing' });
    expect(resolveOrphan(root, file)).toMatchObject({ found: false, reason: 'not-directory' });
    expect(resolveOrphan(root, outside)).toMatchObject({ found: false, reason: 'outside-worktrees' });
    expect(resolveOrphan(root, nested)).toMatchObject({ found: false, reason: 'not-direct-child' });
    if (symlinkCreated) {
      expect(resolveOrphan(root, link)).toMatchObject({ found: false, reason: 'not-directory' });
    }
  });

  it('reports regenerable output and refuses source, protected notes, or nested worktrees', () => {
    const orphan = join(worktreesRoot, 'stale-citations');
    mkdirSync(join(orphan, '.vite', 'vitest'), { recursive: true });
    mkdirSync(join(orphan, '.kilo', 'worktrees', 'nested'), { recursive: true });
    mkdirSync(join(orphan, '.serena', 'memories'), { recursive: true });
    mkdirSync(join(orphan, 'src'), { recursive: true });
    writeFileSync(join(orphan, '.kilo', 'e2e-last-run.json'), '{}\n');
    writeFileSync(join(orphan, '.serena', 'memories', 'plan.md'), 'keep\n');
    writeFileSync(join(orphan, 'src', 'keep.ts'), 'keep\n');

    const content = inspectOrphanContent(orphan);
    expect(content.regenerablePaths).toEqual(['.kilo/', '.serena/', '.vite/']);
    expect(content.protectedPaths).toEqual(['.kilo/worktrees/', '.serena/memories/', 'src/']);
    expect(
      orphanPreflight({
        ownership: {
          board: { available: true, claims: [], fileLocks: [], liveAgents: [] },
          sessions: { available: true, live: [] },
        },
        content,
      }).ok
    ).toBe(false);
  });

  it('refuses unreadable ownership sources and live owners even when contents are regenerable', () => {
    const content = { errors: [], protectedPaths: [], regenerablePaths: ['.vite/'] };
    const unreadable = orphanPreflight({
      ownership: {
        board: { available: false, error: 'board read failed' },
        sessions: { available: false, error: 'session read failed' },
      },
      content,
    });
    expect(unreadable.failures.map((failure) => failure.code)).toEqual(['board-unavailable', 'sessions-unavailable']);

    const live = orphanPreflight({
      ownership: {
        board: { available: true, claims: [], fileLocks: [], liveAgents: [{ agentId: 'active' }] },
        sessions: { available: true, live: [] },
      },
      content,
    });
    expect(live.failures.map((failure) => failure.code)).toEqual(['board-agent-live']);
  });

  it('refuses path-based removal after the repository root is swapped for a symlink', () => {
    const victim = join(worktreesRoot, 'victim');
    const outsideKilo = join(root, 'outside-kilo');
    const outsideVictim = join(outsideKilo, 'worktrees', 'victim');
    mkdirSync(join(victim, '.vite', 'vitest'), { recursive: true });
    mkdirSync(outsideVictim, { recursive: true });
    writeFileSync(join(victim, '.vite', 'vitest', 'cache.bin'), 'validated victim\n');
    writeFileSync(join(outsideVictim, 'keep.txt'), 'outside data\n');

    const orphan = resolveOrphan(root, 'victim');
    const ownership = {
      board: { available: true, claims: [], fileLocks: [], liveAgents: [] },
      sessions: { available: true, live: [] },
    };
    expect(orphan.found).toBe(true);
    expect(orphanPreflight({ ownership, content: inspectOrphanContent(victim) }).ok).toBe(true);

    const validatedKilo = join(root, '.kilo-validated');
    renameSync(join(root, '.kilo'), validatedKilo);
    symlinkSync(outsideKilo, join(root, '.kilo'), process.platform === 'win32' ? 'junction' : 'dir');

    expect(orphanRemovalRefusal(orphan)).toMatchObject({ removed: false, code: 'orphan-removal-unsupported' });
    expect(readFileSync(join(outsideVictim, 'keep.txt'), 'utf8')).toBe('outside data\n');
    expect(readFileSync(join(validatedKilo, 'worktrees', 'victim', '.vite', 'vitest', 'cache.bin'), 'utf8')).toBe(
      'validated victim\n'
    );
  });

  it('refuses path-based removal after the target name is replaced', () => {
    const victim = join(worktreesRoot, 'victim');
    const validatedVictim = join(worktreesRoot, 'victim-validated');
    mkdirSync(join(victim, '.vite', 'vitest'), { recursive: true });
    writeFileSync(join(victim, '.vite', 'vitest', 'cache.bin'), 'validated victim\n');

    const orphan = resolveOrphan(root, 'victim');
    const ownership = {
      board: { available: true, claims: [], fileLocks: [], liveAgents: [] },
      sessions: { available: true, live: [] },
    };
    expect(orphan.found).toBe(true);
    expect(orphanPreflight({ ownership, content: inspectOrphanContent(victim) }).ok).toBe(true);

    renameSync(victim, validatedVictim);
    mkdirSync(victim);
    writeFileSync(join(victim, 'replacement.txt'), 'replacement data\n');

    expect(orphanRemovalRefusal(orphan)).toMatchObject({ removed: false, code: 'orphan-removal-unsupported' });
    expect(readFileSync(join(victim, 'replacement.txt'), 'utf8')).toBe('replacement data\n');
    expect(readFileSync(join(validatedVictim, '.vite', 'vitest', 'cache.bin'), 'utf8')).toBe('validated victim\n');
  });

  it('refuses path-based removal when Git registers the target after preflight', () => {
    const victim = join(worktreesRoot, 'victim');
    mkdirSync(join(victim, '.vite', 'vitest'), { recursive: true });
    writeFileSync(join(victim, '.vite', 'vitest', 'cache.bin'), 'registered later\n');

    const orphan = resolveOrphan(root, 'victim');
    const ownership = {
      board: { available: true, claims: [], fileLocks: [], liveAgents: [] },
      sessions: { available: true, live: [] },
    };
    expect(orphanPreflight({ ownership, content: inspectOrphanContent(victim) }).ok).toBe(true);

    expect(
      readGitState(root, 'victim', {
        list: () => [{ path: victim, branch: 'fix/registered-after-preflight' }],
        run: () => ({ stdout: 'abc1234' }),
      }).found
    ).toBe(true);
    expect(orphanRemovalRefusal(orphan)).toMatchObject({ removed: false, code: 'orphan-removal-unsupported' });
    expect(readFileSync(join(victim, '.vite', 'vitest', 'cache.bin'), 'utf8')).toBe('registered later\n');
  });

  it.each([
    ['ordinary mode', []],
    ['dry-run mode', ['--dry-run']],
  ])('CLI %s refuses an unregistered directory and preserves it', (_label, flags) => {
    execFileSync('git', ['init', '--quiet', '--initial-branch=main', root], { stdio: 'ignore' });
    const victim = join(worktreesRoot, 'victim');
    mkdirSync(join(victim, '.vite', 'vitest'), { recursive: true });
    const cache = join(victim, '.vite', 'vitest', 'cache.bin');
    writeFileSync(cache, 'keep until supported safe removal exists\n');

    const cli = join(import.meta.dirname, '../dispose-worktree.mjs');
    const result = spawnSync(process.execPath, [cli, victim, ...flags], { cwd: root, encoding: 'utf8' });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('refusing unregistered directory');
    expect(result.stderr).toContain('Unregistered directory removal is disabled');
    expect(result.stderr).toContain('Nothing was changed.');
    expect(readFileSync(cache, 'utf8')).toBe('keep until supported safe removal exists\n');
  });
});

describe('a bare name that identifies two worktrees identifies neither', () => {
  it('refuses rather than disposing the first match', () => {
    // Git refuses two worktrees at the same PATH, so a path is unique; it says
    // nothing about a basename, and this repo registers worktrees under
    // .kilo/worktrees/ AND under the temp directory. `Array.find` returned the
    // first and printed "dispose: gamma disposed. EXIT=0" — the wrong worktree,
    // reported as success.
    const entries = [
      { path: '/private/tmp/vC/other/gamma', branch: 'c' },
      { path: '/repo/.kilo/worktrees/gamma', branch: 'fix/task' },
    ];
    const state = readGitState('/repo', 'gamma', {
      list: () => entries,
      run: () => ({ stdout: 'abc1234' }),
    });
    expect(state.found).toBe(false);
    expect(state.ambiguous).toBe(true);
    expect(state.candidates).toEqual(['/private/tmp/vC/other/gamma', '/repo/.kilo/worktrees/gamma']);
  });

  it('still resolves a bare name that identifies exactly one worktree', () => {
    const mainWorktreePath = join(TMP, 'main');
    mkdirSync(mainWorktreePath, { recursive: true });
    const state = readGitState('/repo', 'task', {
      list: () => [
        { path: mainWorktreePath, branch: 'main' },
        { path: '/repo/.kilo/worktrees/task', branch: 'fix/task' },
      ],
      run: (_cwd, args) => {
        if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) return { stdout: TMP };
        if (args[0] === 'rev-parse' && args.includes('--absolute-git-dir')) return { stdout: TMP };
        if (args[0] === 'symbolic-ref') return { stdout: 'main' };
        return { stdout: 'abc1234' };
      },
    });
    expect(state.found).toBe(true);
    expect(state.absolutePath).toBe('/repo/.kilo/worktrees/task');
    expect(state.mainWorktreePath).toBe(mainWorktreePath);
  });

  it('does not treat a missing main worktree directory as a surviving cwd', () => {
    const state = readGitState('/repo', 'task', {
      list: () => [
        { path: '/repo/missing-main', branch: 'main' },
        { path: '/repo/.kilo/worktrees/task', branch: 'fix/task' },
      ],
      run: () => ({ stdout: 'abc1234' }),
    });

    expect(state.found).toBe(true);
    expect(state.mainWorktreePath).toBeNull();
  });

  it('does not use an existing path for a prunable main worktree', () => {
    const state = readGitState('/repo', 'task', {
      list: () => [
        { path: TMP, branch: 'main', prunableReason: 'gitdir file points to a different worktree' },
        { path: '/repo/.kilo/worktrees/task', branch: 'fix/task' },
      ],
      run: () => ({ stdout: 'abc1234' }),
    });

    expect(state.found).toBe(true);
    expect(state.mainWorktreePath).toBeNull();
  });

  it('does not use a main path from another common Git directory', () => {
    const state = readGitState('/repo/.kilo/worktrees/task', 'task', {
      list: () => [
        { path: TMP, branch: 'main' },
        { path: '/repo/.kilo/worktrees/task', branch: 'fix/task' },
      ],
      run: (cwd, args) => {
        if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
          return { stdout: cwd === TMP ? join(TMP, 'foreign.git') : TMP };
        }
        if (args[0] === 'rev-parse' && args.includes('--absolute-git-dir')) return { stdout: TMP };
        if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: 'abc1234' };
        if (args[0] === 'rev-parse' && args[1] === '--verify') return { stdout: 'base-sha' };
        if (args[0] === 'symbolic-ref') return { stdout: 'main' };
        return { stdout: '' };
      },
    });

    expect(state.found).toBe(true);
    expect(state.mainWorktreePath).toBeNull();
  });

  it('does not treat a failed worktree listing as proof that a directory is orphaned', () => {
    const state = readGitState('/repo', 'orphan', {
      list: () => {
        throw new Error('git worktree list failed');
      },
    });
    expect(state).toMatchObject({ found: false, listError: 'git worktree list failed' });
    expect(readGitState('/repo', 'orphan', { list: () => [] })).toMatchObject({
      found: false,
      listError: 'git worktree list returned no worktrees',
    });
  });
});

describe('the disposer resolves the designated main when recovery leaves duplicate main entries', () => {
  function fixture({ registration = true, markerIdentity = 'replacement-identity' } = {}) {
    const root = join(TMP, 'duplicate-main', registration ? markerIdentity : 'unregistered');
    const primary = join(root, 'primary');
    const oldMain = join(root, 'landing-main-damaged');
    const replacementMain = join(root, 'landing-main-fresh');
    const taskPath = join(root, 'task');
    const commonDir = join(root, '.git');
    const replacementGitDir = join(commonDir, 'worktrees', 'landing-main-fresh');
    const taskGitDir = join(commonDir, 'worktrees', 'task');
    mkdirSync(primary, { recursive: true });
    mkdirSync(oldMain, { recursive: true });
    mkdirSync(replacementMain, { recursive: true });
    mkdirSync(taskPath, { recursive: true });
    mkdirSync(replacementGitDir, { recursive: true });
    mkdirSync(taskGitDir, { recursive: true });
    mkdirSync(commonDir, { recursive: true });
    writeFileSync(join(replacementGitDir, 'kilo-main-worktree-identity'), `${markerIdentity}\n`);

    const entries = [
      { path: primary, branch: 'feature' },
      { path: oldMain, branch: 'main' },
      { path: replacementMain, branch: 'main' },
      { path: taskPath, branch: 'fix/task' },
    ];
    const config = registration
      ? {
          'ph.mainWorktreeGitDir': replacementGitDir,
          'ph.mainWorktreePath': replacementMain,
          'ph.mainWorktreeIdentity': 'replacement-identity',
        }
      : {};
    const run = (cwd, args) => {
      if (args[0] === 'config') {
        const key = args.at(-1);
        if (Object.hasOwn(config, key)) return { stdout: config[key] };
        throw Object.assign(new Error('config key not found'), { status: 1 });
      }
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) return { stdout: commonDir };
      if (args[0] === 'rev-parse' && args.includes('--absolute-git-dir')) {
        if (realpathSync(cwd) === realpathSync(replacementMain)) return { stdout: replacementGitDir };
        if (realpathSync(cwd) === realpathSync(taskPath)) return { stdout: taskGitDir };
        return { stdout: commonDir };
      }
      if (args[0] === 'symbolic-ref') {
        return { stdout: realpathSync(cwd) === realpathSync(replacementMain) ? 'main' : 'feature' };
      }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: 'tip-sha' };
      if (args[0] === 'rev-parse' && args[1] === '--verify') return { stdout: 'base-sha' };
      return { stdout: '' };
    };

    return { entries, oldMain, replacementMain, taskPath, run };
  }

  it('uses the identity-verified replacement and leaves the damaged checkout registered', () => {
    const state = fixture();
    const result = readGitState(state.taskPath, state.taskPath, {
      list: () => state.entries,
      run: state.run,
    });

    expect(result.found).toBe(true);
    expect(result.mainWorktreePath).toBe(state.replacementMain);
    expect(existsSync(state.oldMain)).toBe(true);
  });

  it.each([
    ['without a saved identity', { registration: false }],
    ['with a stale identity marker', { markerIdentity: 'stale-identity' }],
  ])('fails closed %s', (_label, options) => {
    const state = fixture(options);
    const result = readGitState(state.taskPath, state.taskPath, {
      list: () => state.entries,
      run: state.run,
    });

    expect(result.found).toBe(true);
    expect(result.mainWorktreePath).toBeNull();
  });
});

describe('the anchor is the only recovery point, so it may not be overwritten', () => {
  const harness = (answers = {}) => {
    const calls = [];
    const run = (cwd, args) => {
      calls.push(args);
      const answer = answers[args.join(' ')] ?? '';
      if (answer instanceof Error) throw answer;
      return { stdout: typeof answer === 'string' ? answer : '' };
    };
    const fs = { mkdirSync() {}, writeFileSync() {} };
    return { run, fs, calls };
  };

  it('keeps the bare slug when the ref is free, so no written-down path moves', () => {
    const h = harness();
    dispose('/repo', greenState({ branch: 'feat/marble' }), { run: h.run, fs: h.fs });
    const written = h.calls.find((c) => c[0] === 'update-ref');
    expect(written[1]).toBe(`${KEEP_REF_PREFIX}feat-marble`);
  });

  it('disambiguates when a DIFFERENT branch already owns that slug', () => {
    // Different branch names can normalize to the same slug, so preserve the
    // existing ref and disambiguate the new tip.
    const occupied = 'a1b2c3d4e5';
    const h = harness({ [`rev-parse --verify --quiet ${KEEP_REF_PREFIX}feat-marble`]: occupied });
    dispose('/repo', greenState({ branch: 'feat-marble', tip: 'deadbeef' }), { run: h.run, fs: h.fs });
    const written = h.calls.find((c) => c[0] === 'update-ref');
    expect(written[1]).not.toBe(`${KEEP_REF_PREFIX}feat-marble`);
    expect(written[1]).toMatch(new RegExp(`^${KEEP_REF_PREFIX}feat-marble-g[0-9a-f]{9}$`));
    // And it did not silently move the existing one.
    expect(h.calls.some((c) => c[0] === 'update-ref' && c[1] === `${KEEP_REF_PREFIX}feat-marble`)).toBe(false);
  });

  it('refuses disposal rather than overwriting a colliding fallback ref', () => {
    const baseRef = `${KEEP_REF_PREFIX}feat-marble`;
    let fallbackRef = null;
    const calls = [];
    const run = (cwd, args) => {
      calls.push(args);
      if (args[0] === 'rev-parse' && args[3] === baseRef) return { stdout: '' };
      if (args[0] === 'update-ref' && args[1] === baseRef) throw new Error('base ref appeared after the read');
      if (args[0] === 'update-ref' && args[1] !== baseRef) {
        fallbackRef = args[1];
        throw new Error('fallback ref already exists');
      }
      if (args[0] === 'rev-parse' && args[3] === fallbackRef) return { stdout: 'different-tip' };
      return { stdout: '' };
    };

    const result = dispose('/repo', greenState({ branch: 'feat/marble', tip: 'deadbeef' }), {
      run,
      fs: { mkdirSync() {}, writeFileSync() {} },
    });

    expect(fallbackRef).toMatch(new RegExp(`^${baseRef}-g[0-9a-f]{9}$`));
    expect(calls.filter((c) => c[0] === 'update-ref')).toEqual([
      ['update-ref', baseRef, 'deadbeef', ''],
      ['update-ref', fallbackRef, 'deadbeef', ''],
    ]);
    expect(result).toMatchObject({ anchorRef: null, branchDeleted: false, worktreeRemoved: false });
    expect(calls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false);
  });

  it('reuses a fallback ref that already points to the same tip', () => {
    const baseRef = `${KEEP_REF_PREFIX}feat-marble`;
    let fallbackRef = null;
    const calls = [];
    const run = (cwd, args) => {
      calls.push(args);
      if (args[0] === 'rev-parse' && args[3] === baseRef) return { stdout: '' };
      if (args[0] === 'update-ref' && args[1] === baseRef) throw new Error('base ref appeared after the read');
      if (args[0] === 'update-ref' && args[1] !== baseRef) {
        fallbackRef = args[1];
        throw new Error('fallback ref already exists');
      }
      if (args[0] === 'rev-parse' && args[3] === fallbackRef) return { stdout: 'deadbeef' };
      return { stdout: '' };
    };

    const result = dispose('/repo', greenState({ branch: 'feat/marble', tip: 'deadbeef' }), {
      run,
      fs: { mkdirSync() {}, writeFileSync() {} },
    });

    expect(fallbackRef).toMatch(new RegExp(`^${baseRef}-g[0-9a-f]{9}$`));
    expect(result.anchorRef).toBe(fallbackRef);
    expect(result.worktreeRemoved).toBe(true);
    expect(calls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(true);
  });

  it('reuses an existing same-tip anchor without attempting a create-only update', () => {
    const baseRef = `${KEEP_REF_PREFIX}fix-task`;
    const h = harness({ [`rev-parse --verify --quiet ${baseRef}`]: 'abc1234' });
    const state = greenState({ branch: 'fix/task', tip: 'abc1234' });
    const dryRunRef = anchorRefFor(state, { run: h.run, cwd: '/repo' });
    const result = dispose('/repo', state, {
      run: h.run,
      fs: h.fs,
    });

    expect(dryRunRef).toBe(baseRef);
    expect(result.anchorRef).toBe(dryRunRef);
    expect(h.calls.some((c) => c[0] === 'update-ref')).toBe(false);
  });

  it('does not predict an anchor when the tip is unavailable', () => {
    const h = harness();

    expect(anchorRefFor(greenState({ tip: null }), { run: h.run, cwd: '/repo' })).toBeNull();
    expect(h.calls).toHaveLength(0);
  });

  it('reuses the primary anchor when another disposer creates it at the same tip', () => {
    const baseRef = `${KEEP_REF_PREFIX}fix-task`;
    let updateAttempted = false;
    const calls = [];
    const run = (cwd, args) => {
      calls.push(args);
      if (args[0] === 'rev-parse' && args[3] === baseRef) {
        return { stdout: updateAttempted ? 'abc1234' : '' };
      }
      if (args[0] === 'update-ref' && args[1] === baseRef) {
        updateAttempted = true;
        throw new Error('primary ref created concurrently');
      }
      return { stdout: '' };
    };
    const result = dispose('/repo', greenState({ branch: 'fix/task', tip: 'abc1234' }), {
      run,
      fs: { mkdirSync() {}, writeFileSync() {} },
    });

    expect(result.anchorRef).toBe(baseRef);
    expect(calls.filter((c) => c[0] === 'update-ref')).toEqual([['update-ref', baseRef, 'abc1234', '']]);
    expect(calls.some((c) => c[0] === 'update-ref' && c[1] !== baseRef)).toBe(false);
    expect(result.worktreeRemoved).toBe(true);
  });

  it('uses a hashed fallback when a different tip wins the primary-ref race', () => {
    const baseRef = `${KEEP_REF_PREFIX}fix-task`;
    let updateAttempted = false;
    let fallbackRef = null;
    const calls = [];
    const run = (cwd, args) => {
      calls.push(args);
      if (args[0] === 'rev-parse' && args[3] === baseRef) {
        return { stdout: updateAttempted ? 'different-tip' : '' };
      }
      if (args[0] === 'update-ref' && args[1] === baseRef) {
        updateAttempted = true;
        throw new Error('primary ref created concurrently at a different tip');
      }
      if (args[0] === 'update-ref' && args[1] !== baseRef) {
        fallbackRef = args[1];
      }
      return { stdout: '' };
    };
    const result = dispose('/repo', greenState({ branch: 'fix/task', tip: 'abc1234' }), {
      run,
      fs: { mkdirSync() {}, writeFileSync() {} },
    });

    expect(fallbackRef).toMatch(new RegExp(`^${baseRef}-g[0-9a-f]{9}$`));
    expect(result.anchorRef).toBe(fallbackRef);
    expect(calls.filter((c) => c[0] === 'update-ref')).toEqual([
      ['update-ref', baseRef, 'abc1234', ''],
      ['update-ref', fallbackRef, 'abc1234', ''],
    ]);
    expect(result.worktreeRemoved).toBe(true);
  });
});

/**
 * The ignored-file WIRING, through `readGitState` rather than around it.
 *
 * These exist because the first version of this rule had no test at all, and a
 * reviewer's mutation run proved why that mattered: eight mutants were tried and
 * four survived, including parsing the git output with the WRONG delimiter. Every
 * earlier case injected `ignoredWork` directly, so the code that turns git's
 * stdout into a list of paths was never executed by a single test — and it
 * returned ONE element where there were 394, so the gate consulted the
 * lexicographically first path and passed whenever that one happened to be
 * allowlisted. A guard that is only tested through a hand-built verdict is a
 * guard whose seam is untested.
 */
describe('readGitState reads the ignored content it is supposed to refuse on', () => {
  const stateWith = (lsFilesStdout) =>
    readGitState('/repo', 'task', {
      list: () => [{ path: '/repo/.kilo/worktrees/task', branch: 'fix/task' }],
      run: (cwd, args) => {
        if (args[0] === 'status') return { stdout: '' };
        if (args[0] === 'ls-files') return { stdout: lsFilesStdout };
        return { stdout: 'abc1234' };
      },
    });

  it('asks git for NUL-separated output, and passes --directory', () => {
    // Without `-z` git emits NEWLINE-separated paths, and a NUL split of that
    // is a single element containing every path joined by newlines. The gate then
    // tested one blob against the allowlist instead of 394 paths. `--directory`
    // collapses `node_modules/` to one entry, which is both correct for a nested
    // directory and the difference between 1000 lines and 1.
    const seen = [];
    readGitState('/repo', 'task', {
      list: () => [{ path: '/repo/.kilo/worktrees/task', branch: 'fix/task' }],
      run: (cwd, args) => {
        if (args[0] === 'ls-files') seen.push(args);
        return { stdout: args[0] === 'ls-files' ? '' : 'abc1234' };
      },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('-z');
    expect(seen[0]).toContain('--directory');
    expect(seen[0]).toContain('--ignored');
  });

  it('separates a real path list, not one joined blob', () => {
    // The exact shape that defeated the first version: the FIRST entry sorts
    // before the rest and is allowlisted, so a blob made the gate pass.
    const state = stateWith('coverage/lcov.info\0node_modules\0run.log\0');
    expect(state.ignoredPaths).toEqual(['coverage/lcov.info', 'node_modules', 'run.log']);
    // And the refusal is computed from that list.
    expect(state.ignoredWork).toEqual(['run.log']);
  });

  it('refuses the tree it just read, through preflight', () => {
    const state = stateWith('coverage/lcov.info\0node_modules\0run.log\0');
    const verdict = preflight({
      target: 'task',
      nowMs: NOW,
      gitState: state,
      operationState: greenOperationState(),
      inventory: greenInventory(),
      board: greenBoard,
      sessions: greenSessions,
      codexOwnership: { status: 'not-applicable', chatIds: [], family: [], reason: null },
      codexOwnerAuditComplete: true,
    });
    expect(codes(verdict)).toContain('ignored-content');
    const message = verdict.failures.find((f) => f.code === 'ignored-content').message;
    // Both halves of the count have to agree, or the operator is told "1 path"
    // and shown three.
    expect(message).toMatch(/^The working tree holds 1 gitignored path/);
    expect(message).toContain('run.log');
  });

  it('permits a tree whose ignored content a command rebuilds', () => {
    // The shape of every real worktree: node_modules and dist and a buildinfo.
    const state = stateWith('node_modules\0dist\0tsconfig.tsbuildinfo\0coverage\0.kilo/\0');
    expect(state.ignoredWork).toEqual([]);
    expect(state.ignoredPaths.length).toBe(5);
  });

  it('does not let a regenerable name cover a sibling that merely starts with it', () => {
    // `--directory` reports `dist-secrets/` as one entry. It is one character
    // away from the build output and is exactly where a secret would live.
    expect(stateWith('dist-secrets/\0').ignoredWork).toEqual(['dist-secrets/']);
    expect(stateWith('node_modules_backup/\0').ignoredWork).toEqual(['node_modules_backup/']);
    expect(stateWith('dist/\0').ignoredWork).toEqual([]);
  });

  it('recognises a nested path inside a regenerable directory', () => {
    // git matches these patterns at any depth, so a worktree's own
    // node_modules sits inside the checkout that contains it.
    expect(isRegenerableIgnored('packages/app/node_modules/react/index.js')).toBe(true);
    expect(isRegenerableIgnored('src/dist-secrets/keys.txt')).toBe(false);
  });
});

describe('the anchor survives two disposals of one branch name', () => {
  const runner = (existing) => {
    const calls = [];
    const run = (cwd, args) => {
      calls.push(args);
      if (args[0] === 'rev-parse' && args[1] === '--verify') return { stdout: existing ?? '' };
      return { stdout: '' };
    };
    return { run, fs: { mkdirSync() {}, writeFileSync() {} }, calls };
  };

  it('writes a DIFFERENT ref each time the same branch advances to a new tip', () => {
    // Reachable: `git branch -d` refuses an unmerged branch, so the branch
    // survives a disposal, gets more work, and is disposed again. Hashing the
    // branch NAME gave every one of those disposals the same suffix, so the
    // second overwrote the first's only recovery point.
    //
    // THREE disposals, not two, and that is the point: a two-disposal test
    // passes under a name-only hash by accident, because the FIRST disposal
    // finds a free slug and writes the bare name. The collision needs the slug
    // already taken, which is only true from the second disposal onward.
    const refsFor = (existing, tip) => {
      const r = runner(existing);
      dispose('/repo', greenState({ branch: 'feat/marble', tip }), r);
      return r.calls.find((c) => c[0] === 'update-ref')[1];
    };

    const first = refsFor('', '457bfd4');
    expect(first).toBe(`${KEEP_REF_PREFIX}feat-marble`);

    const second = refsFor(first === `${KEEP_REF_PREFIX}feat-marble` ? '457bfd4' : first, 'a4d9306');
    expect(second).toMatch(new RegExp(`^${KEEP_REF_PREFIX}feat-marble-g[0-9a-f]{9}$`));

    // The bare ref still points at the FIRST tip, so the third disposal also
    // finds the slug taken — and must not land on the second's ref.
    const third = refsFor('457bfd4', 'f8d779a');
    expect(third).not.toBe(second);
    expect(third).toMatch(new RegExp(`^${KEEP_REF_PREFIX}feat-marble-g[0-9a-f]{9}$`));
  });
});

/**
 * The salvage half of the ignored-content rule, which had no test at all.
 *
 * Deleting the entire `ignored.tar` block left all 67 tests green, because every
 * salvage case only ever produced `tracked.patch` and `untracked.tar` — nothing
 * fed a non-regenerable ignored path to `ls-files --ignored`, so the code that
 * archives a `.env` was never executed. The refusal in `preflight` is what makes
 * the loss impossible through the CLI; this covers the direct `dispose()` caller
 * that the refusal does not protect.
 *
 * It also pins the allowlist filter INSIDE `salvage`, which is a second,
 * independent copy of the rule from the one in `preflight`. Two copies of a
 * safety rule is one more than there should be, and neither was tested.
 */
describe('salvage archives the ignored content a rebuild cannot replace', () => {
  const harnessWith = (answers) => {
    const calls = [];
    const writes = [];
    const run = (cwd, args) => {
      calls.push(args);
      const answer = answers[args.join(' ')] ?? '';
      if (answer instanceof Error) throw answer;
      return { stdout: typeof answer === 'string' ? answer : '' };
    };
    const fs = {
      mkdirSync() {},
      writeFileSync(p, data) {
        writes.push({ p, bytes: data.length });
      },
    };
    return { run, fs, calls, writes };
  };

  it('tars the ignored paths that no command rebuilds, and skips the ones that are rebuilt', () => {
    const h = harnessWith({
      'diff HEAD --binary': '',
      'ls-files --others --exclude-standard -z': '',
      // `.serena/index.db` WAS the third entry here, and `.serena/` being
      // allowlisted is why it is not any more. The rule being pinned is the FILTER,
      // and it is still pinned by `.env` and `run.log`; the case below is the one
      // that has to survive the change.
      'ls-files --others --ignored --exclude-standard -z --directory':
        'node_modules\0dist\0.env\0.serena/index.db\0run.log\0',
    });
    const tars = [];
    const result = dispose('/repo', greenState(), { run: h.run, fs: h.fs, tar: (...a) => tars.push(a) });

    expect(result.salvage.written).toContain('ignored.tar');
    expect(result.salvage.failed).toEqual([]);
    // Exactly the two that matter: the regenerable entries are filtered here too,
    // and archiving 20k of node_modules would be its own problem. `.serena/` is in
    // the feed as a single collapsed path, is regenerable, and is correctly dropped.
    expect(tars).toHaveLength(1);
    const listed = tars[0][2].split('\0').filter(Boolean);
    expect(listed).toEqual(['.env', 'run.log']);
    // And the list is NUL-TERMINATED, which is what `tar --null -T -` needs.
    // A path containing a newline is why the delimiter is load-bearing at all.
    expect(tars[0][2].endsWith('\0')).toBe(true);
  });

  it('archives the protected subtree a collapsed allowlisted directory hides', () => {
    // The filter above is a second copy of the allowlist rule, and the copy that
    // would lose data if the rule alone were wrong: `preflight` refuses a tree
    // holding a memory, so through the CLI this never runs. Through the direct
    // `dispose()` caller it does, and the memory is then archived by nothing.
    const root = mkdtempSync(join(tmpdir(), 'serena-salvage-'));
    try {
      mkdirSync(join(root, '.serena', 'memories'), { recursive: true });
      writeFileSync(join(root, '.serena', 'memories', 'plan.md'), 'notes\n');
      const h = harnessWith({
        'diff HEAD --binary': '',
        'ls-files --others --exclude-standard -z': '',
        'ls-files --others --ignored --exclude-standard -z --directory': 'node_modules\0.serena/\0',
      });
      const tars = [];
      dispose(root, greenState({ absolutePath: root }), { run: h.run, fs: h.fs, tar: (...a) => tars.push(a) });

      expect(tars).toHaveLength(1);
      expect(tars[0][2].split('\0').filter(Boolean)).toEqual(['.serena/memories/']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports a failed ignored archive instead of reporting a partial salvage as success', () => {
    const h = harnessWith({
      'diff HEAD --binary': '',
      'ls-files --others --exclude-standard -z': '',
      'ls-files --others --ignored --exclude-standard -z --directory': '.env\0',
    });
    const result = dispose('/repo', greenState(), {
      run: h.run,
      fs: h.fs,
      tar: () => {
        throw new Error('tar: .env: Cannot stat: No such file or directory');
      },
    });
    expect(result.salvage.failed).toHaveLength(1);
    expect(result.salvage.failed[0]).toContain('ignored.tar');
    // AND the failure is reported in a form an operator can act on. `firstLine()`
    // used to drop the first line of the error, which is the line that said what
    // went wrong, so every single-line failure became `unknown error`.
    expect(result.salvage.failed[0]).toContain('Cannot stat');
    expect(result.salvage.failed[0]).not.toContain('unknown error');
    expect(result.steps.join('\n')).toContain('SALVAGE INCOMPLETE');
  });
});

/**
 * The inventory is read from the MAIN checkout, not from wherever this ran.
 *
 * There is exactly one canonical location: the checkout that has `main`
 * registered, resolved through the shared `location.mjs` module. A stale
 * task-local `WORKTREES.json` is the most dangerous state — it authorises a
 * disposal against a snapshot the generator has never seen — so the canonical
 * path is always returned, even when the file does not yet exist there.
 * `readInventory` then refuses `missing` rather than falling back.
 */
describe('locating the inventory', () => {
  const identityRealpath = (p) => p;
  const mainWorktreeRun = (cwd, args) => {
    if (args[0] === 'worktree') return { stdout: 'worktree /repo\nbranch refs/heads/main\n' };
    if (args[0] === 'config') throw Object.assign(new Error('config key not found'), { status: 1 });
    if (args[0] === 'symbolic-ref') return { stdout: 'main\n' };
    return { stdout: '/repo/.git\n' };
  };
  const bareRepoRun = (_cwd, args) => {
    if (args[0] === 'worktree') {
      return {
        stdout: 'worktree /repo\nbare\n\nworktree /repo/.kilo/worktrees/main\nHEAD abc123\nbranch refs/heads/main\n',
      };
    }
    if (args[0] === 'config') throw Object.assign(new Error('config key not found'), { status: 1 });
    if (args[0] === 'symbolic-ref') return { stdout: 'main\n' };
    return { stdout: '/repo/.git\n' };
  };

  it('resolves it in the main checkout, from a worktree', () => {
    const resolved = locateInventory('/repo/.kilo/worktrees/task', {
      run: mainWorktreeRun,
      realpath: identityRealpath,
    });
    expect(resolved).toBe(np('/repo/WORKTREES.json'));
  });

  it('resolves the linked main worktree, not the bare checkout that owns it', () => {
    const resolved = locateInventory('/repo/.kilo/worktrees/task', {
      run: bareRepoRun,
      realpath: identityRealpath,
    });
    expect(resolved).toBe(np('/repo/.kilo/worktrees/main/WORKTREES.json'));
  });

  it('returns the canonical path even when the file does not yet exist', () => {
    // A fresh clone, or a machine that has never run the generator. The canonical
    // path is still returned — readInventory refuses `missing` rather than
    // falling back to a stale task-local copy.
    const resolved = locateInventory('/repo/.kilo/worktrees/task', {
      run: mainWorktreeRun,
      realpath: identityRealpath,
    });
    expect(resolved).toBe(np('/repo/WORKTREES.json'));
  });

  it('refuses a stale task-local inventory instead of reading it', () => {
    const repositoryRoot = mkdtempSync(join(tmpdir(), 'dispose-inventory-root-'));
    const cwd = join(repositoryRoot, '.kilo', 'worktrees', 'task');
    // This fixture injects identityRealpath into readInventory, so its canonical
    // path stays in the same lexical form returned by mkdtempSync. Calling
    // realpathSync here would compare /private/var with /var on macOS.
    const canonicalPath = join(repositoryRoot, 'WORKTREES.json');
    mkdirSync(cwd, { recursive: true });
    writeFileSync(
      join(cwd, 'WORKTREES.json'),
      JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        generatedAt: new Date(NOW).toISOString(),
        ownership: { asOf: new Date(NOW).toISOString() },
        worktrees: [],
      })
    );

    try {
      const inventory = readInventory(cwd, greenState(), {
        nowMs: NOW,
        realpath: identityRealpath,
        run: (_cwd, args) => {
          if (args[0] === 'worktree') return { stdout: `worktree ${repositoryRoot}\nbranch refs/heads/main\n` };
          if (args[0] === 'config') throw Object.assign(new Error('config key not found'), { status: 1 });
          if (args[0] === 'symbolic-ref') return { stdout: 'main\n' };
          return { stdout: `${repositoryRoot}/.git\n` };
        },
      });
      expect(inventory).toEqual({ ok: false, reason: 'missing', path: canonicalPath });
    } finally {
      rmSync(repositoryRoot, { recursive: true, force: true });
    }
  });

  it('returns no path outside a repository rather than using a cwd-local copy', () => {
    const resolved = locateInventory('/somewhere', {
      run: () => {
        throw new Error('not a git repository');
      },
    });
    expect(resolved).toBeNull();
  });

  it('uses a unique main worktree and reads the primary roster only for inventory fallback', () => {
    const asked = [];
    const resolved = locateInventory('/repo/.kilo/worktrees/task', {
      run: mainWorktreeRun,
      realpath: identityRealpath,
    });
    // With a unique main roster entry, no repository-root fallback is needed.
    expect(resolved).toBe(np('/repo/WORKTREES.json'));

    // A bare primary entry supplies the fallback when no non-bare main exists.
    asked.length = 0;
    const fallbackRun = (cwd, args) => {
      asked.push(args);
      if (args[0] === 'config') throw Object.assign(new Error('config key not found'), { status: 1 });
      return { stdout: args[0] === 'worktree' ? 'worktree /repo\nbare\n' : '/repo/.git\n' };
    };
    const resolvedFallback = locateInventory('/repo/.kilo/worktrees/task', {
      run: fallbackRun,
      realpath: identityRealpath,
    });
    expect(resolvedFallback).toBe(np('/repo/WORKTREES.json'));
    expect(asked.filter((args) => args[0] === 'worktree')).toEqual([['worktree', 'list', '--porcelain']]);
  });

  it('does not fall back to the primary checkout when a registered main path is invalid', () => {
    const resolved = locateInventory('/repo/.kilo/worktrees/task', {
      run: (_cwd, args) => {
        if (args[0] === 'worktree') return { stdout: 'worktree /missing/main\nbranch refs/heads/main\n' };
        if (args[0] === 'config') throw Object.assign(new Error('config key not found'), { status: 1 });
        return { stdout: '/repo/.git\n' };
      },
      realpath: (p) => {
        if (p === '/repo/.git') return p;
        throw new Error('missing linked main checkout');
      },
    });
    expect(resolved).toBeNull();
  });
});

describe("the third review's findings, pinned on the disposal side", () => {
  it('reads the operation state of a worktree whose own directory is gone', () => {
    // The largest hole the third review found. `resolveGitDir` runs git INSIDE the
    // worktree, so for a worktree that has been removed by hand it answers null — and
    // the state was never read, while the `prunable` refusal told the operator there was
    // "nothing to salvage and no state to verify. Run `git worktree prune`". That is
    // precisely the state `prune` deletes, with no reflog entry and nothing for
    // `git fsck` to recover. So the git directory is matched by content when the
    // directory cannot be asked.
    const dir = join(TMP, 'gone-worktree');
    mkdirSync(dir, { recursive: true });
    const state = readOperationState('/nowhere', {
      gitDirOf: () => null,
      fallbackGitDir: '/repo/.git/worktrees/gone',
      readOps: (gitDir) => [{ operation: 'merge', marker: 'MERGE_HEAD', value: `sha-of-${gitDir}` }],
      unmergedOf: () => [],
    });
    expect(state.readError).toBeNull();
    expect(state.operations).toEqual([
      { operation: 'merge', marker: 'MERGE_HEAD', value: 'sha-of-/repo/.git/worktrees/gone' },
    ]);
    expect(codes(green({ operationState: state }))).toEqual(['operation-in-progress']);
  });

  it('still refuses when there is no fallback either, rather than reporting clean', () => {
    const state = readOperationState('/nowhere', { gitDirOf: () => null, fallbackGitDir: null });
    expect(state.readError).toMatch(/no administrative directory/);
    expect(codes(green({ operationState: state }))).toEqual(['operation-state-unreadable']);
  });

  it('reports an unmerged read that failed only when the operations were empty', () => {
    // A merge whose index cannot be diffed because its directory is gone is still a
    // merge in progress. Reporting only the read failure would hide the finding.
    const boom = () => {
      throw new Error('spawnSync git ENOENT');
    };
    expect(
      readOperationState('/w', {
        gitDirOf: () => '/d',
        readOps: () => [{ operation: 'merge', marker: 'MERGE_HEAD' }],
        unmergedOf: boom,
      })
    ).toMatchObject({
      readError: null,
      unmergedError: expect.stringMatching(/ENOENT/),
    });
    expect(readOperationState('/w', { gitDirOf: () => '/d', readOps: () => [], unmergedOf: boom }).readError).toMatch(
      /ENOENT/
    );
  });

  it('guards the operations reader too, because preflight has no try/catch of its own', () => {
    const boom = () => {
      throw new Error('EACCES');
    };
    const state = readOperationState('/w', { gitDirOf: () => '/d', readOps: boom, unmergedOf: () => [] });
    expect(state.readError).toMatch(/EACCES/);
    expect(codes(green({ operationState: state }))).toEqual(['operation-state-unreadable']);
  });

  it('leaves no empty slot where a command would be, when one operation has no remedy', () => {
    // `.filter(Boolean)` on the remedy list was unpinned: removing it failed zero tests
    // and printed "Finish or abandon it deliberately —  / git merge --abort". A squash
    // beside a merge is what produces the null, so that is the shape asserted here.
    const message = green({
      operationState: greenOperationState({
        operations: [
          { operation: 'squash', marker: 'SQUASH_MSG', value: null },
          { operation: 'merge', marker: 'MERGE_HEAD', value: 'deadbee' },
        ],
      }),
    }).failures.find((f) => f.code === 'operation-in-progress').message;
    expect(message).toMatch(/— git merge --abort —/);
    expect(message).not.toMatch(/—\s+\/|—\s+—|\/\s+\//);
  });

  it('names the operation git cannot abandon, instead of claiming no marker is set', () => {
    // The self-contradicting sentence: a refusal whose own detail read
    // "squash (SQUASH_MSG)" and which then said "No operation marker is set".
    const message = green({
      operationState: greenOperationState({
        operations: [{ operation: 'squash', marker: 'SQUASH_MSG', value: null }],
        unmerged: ['f.txt'],
      }),
    }).failures.find((f) => f.code === 'operation-in-progress').message;
    expect(message).toContain('SQUASH_MSG');
    expect(message).toMatch(/No safe abort command can be selected for a squash/);
    expect(message).not.toContain('No operation marker is set');
  });

  it('reports an unpaired AUTO_MERGE marker without claiming the operation is known or active', () => {
    const message = green({
      operationState: greenOperationState({
        operations: [{ operation: null, marker: 'AUTO_MERGE', value: null }],
      }),
    }).failures.find((f) => f.code === 'operation-in-progress').message;
    expect(message).toContain('AUTO_MERGE marker without a primary operation marker');
    expect(message).toContain('unpaired AUTO_MERGE marker, which does not identify an operation');
    expect(message).toContain('owner-checked recovery procedure');
    expect(message).not.toMatch(/\bnull\b|A git operation is in progress/);
  });

  it('still says no marker is set when there is genuinely no marker', () => {
    const message = green({
      operationState: greenOperationState({ unmerged: ['f.txt'] }),
    }).failures.find((f) => f.code === 'operation-in-progress').message;
    expect(message).toContain('No operation marker is set');
  });

  it('states the recency window instead of claiming the sessions are there right now', () => {
    // Every one of these sources is a window, so "RIGHT NOW" asserted a strength the
    // data does not have, and the refusal printed beside it stated the same fact
    // correctly.
    const message = green({
      operationState: greenOperationState({
        operations: [{ operation: 'merge', marker: 'MERGE_HEAD', value: 'deadbee' }],
      }),
      board: { ...greenBoard, liveAgents: [{ id: 'a' }] },
      sessions: { available: true, dbPath: 'k', error: null, live: [{ id: 's' }] },
    }).failures.find((f) => f.code === 'operation-in-progress').message;
    expect(message).not.toContain('RIGHT NOW');
    expect(message).toContain(`inside the last ${LIVE_WINDOW_MS / 60000} min`);
  });

  it('no longer tells the operator to prune a worktree whose state may still exist', () => {
    // `git worktree prune` deletes `.git/worktrees/<name>/`, which is where a merge's
    // state lives. The refusal recommended it unconditionally, in the same run that
    // could not rule out a merge being there.
    expect(REFUSALS.prunable('')).toMatch(/repo:state/);
    expect(REFUSALS.prunable('')).toMatch(/DELETES it with no reflog entry/);
  });
});
