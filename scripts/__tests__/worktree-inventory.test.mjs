/**
 * Tests for the worktree inventory generator.
 *
 * The properties worth pinning are not "does it produce JSON" but the two rules
 * the whole tool exists to enforce, both of which this repository has already
 * been bitten by:
 *
 *   1. A worktree reporting 0 commits ahead of main and being an ancestor of
 *      main is NOT prunable while its working tree holds changes. This is the
 *      "0 ahead is not a safety test" case, and it is the shape of every
 *      worktree here that looks disposable and is not. Synthetic facts cover
 *      dirty primary and merged worktrees, so the guard does not depend on which
 *      worktrees happen to exist on this machine.
 *   2. A paid-model launch that died at zero tokens is classified as a
 *      failure, not as a finished session that happened to be quiet.
 *
 * The suite runs under the root jsdom project per AGENTS.md. Tests of git helpers
 * use throwaway repositories; inventory-protection tests do not enumerate the
 * operator's live worktree fleet.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

import { classify, riskScore, ACTION, RECOMMENDATION, STATUS } from '../lib/worktree-inventory/classify.mjs';
import { classifySession, summariseChats, isUnfinished, isDead } from '../lib/worktree-inventory/chats.mjs';
import { buildInventory, serialise, formatCanonical, SCHEMA_VERSION } from '../lib/worktree-inventory/assemble.mjs';
import {
  formatActivityHistory,
  formatSummary,
  inventoryTarget,
  parseArgs,
  validatePinnedNow,
} from '../worktree-inventory.mjs';
import { CURATED, curatedFor } from '../lib/worktree-inventory/curated.mjs';
import { parseHandoffDoc } from '../lib/agent-board/handoff-import.mjs';
import {
  __testables,
  collectWorktrees,
  collectWorktreesSync,
  findMissingWorktrees,
  historicalNameCollisions,
  listBranchOnlyRefs,
  listWorktrees,
  mergeConflict,
  PATCH_EQUIVALENCE,
  BRANCH_ONLY_REF_CATEGORY,
  baseRefName,
  resolveBaseRef,
  sameWorktreeRoster,
} from '../lib/worktree-inventory/git.mjs';
import { resolveBoardDb, readBoard } from '../lib/worktree-inventory/board.mjs';
import {
  parseWorktreeListing,
  resolveInventoryPath,
  resolveMainWorktreeRoot,
  resolveRepositoryRoot,
} from '../lib/worktree-inventory/location.mjs';
import {
  auditWrites,
  buildPathIndex,
  buildCallRecords,
  emptyWriteHistory,
  patchTargetPaths,
  rootSessionId,
  summariseReads,
  summariseShell,
  summariseWrites,
  worktreeNameFromPath,
} from '../lib/worktree-inventory/writes.mjs';
import { MAX_SESSION_DB_WINDOW_MS } from '../lib/worktree-inventory/session-audit-limits.mjs';
import { resolveReadsReleasedBefore } from '../worktree-inventory.mjs';
import { loadChatAudit, auditVerdict, isReadUnfinished, READ_STATE } from '../lib/worktree-inventory/chat-audit.mjs';
import { Board } from '../lib/agent-board/db.mjs';

/**
 * Git integration tests use temporary repositories; inventory classification
 * uses synthetic worktree records and never enumerates the operator's fleet.
 * Windows full-suite Git cases can take over 35s, so allow a minute without
 * changing their assertions.
 */
vi.setConfig({ testTimeout: 60_000 });

const NOW = 1_790_000_000_000;

/** The curated table's SOURCE, for the checks that a JS object cannot answer. */
const CURATED_PATH = resolve(import.meta.dirname, '../lib/worktree-inventory/curated.mjs');
const OPEN_PROBLEMS_PATH = resolve(import.meta.dirname, '../../e2e/OPEN_PROBLEMS.md');

/**
 * Remove JS comments from a source line, respecting string literals.
 *
 * A `line.split('//')[0]` is wrong in both directions here: it eats the rest of
 * a summary that contains a URL, and — on the line it was written for — it does
 * not fire at all, because a `//` comment after a key still matches a regex
 * anchored at the start of the line only if the comment IS the line. Both
 * failures are about the same thing: deciding what is code without knowing what
 * is a comment.
 *
 * Returns the code with comments blanked to the same length, so column
 * positions still mean what they did.
 */
function stripComments(line, inBlockComment) {
  let out = '';
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    const next = line[i + 1];
    if (inBlockComment) {
      out += ' ';
      if (c === '*' && next === '/') {
        out += ' ';
        i++;
        inBlockComment = false;
      }
      continue;
    }
    if (quote) {
      out += c;
      if (c === '\\') out += next ?? '';
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && next === '/') {
      out += ' '.repeat(line.length - i);
      break;
    }
    if (c === '/' && next === '*') {
      out += '  ';
      i++;
      inBlockComment = true;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c;
      out += c;
      continue;
    }
    out += c;
  }
  return { code: out, inBlockComment };
}

/**
 * Read the key declarations at the top level of the `CURATED` object literal,
 * in source order. Fails CLOSED.
 *
 * Returns `{ keys, unreadable }`. `keys` is every declaration the reader
 * positively recognised. `unreadable` names every line at an entry's
 * indentation that was NOT a plain key declaration — a computed key, a spread,
 * a property shorthand, a method, a getter. Those are reported rather than
 * skipped, because they are precisely the shapes a duplicate can hide inside and
 * a reader that skips what it does not understand reports green on a file it
 * could not see.
 *
 * The entry indentation is MEASURED from the first declaration after the
 * literal opens, not hard-coded to two spaces, and the key is read with any
 * quote style. Both were fixed in the reader's first version, which matched one
 * quote at one indent and so passed on a duplicate written in double quotes and
 * on a duplicate indented four spaces.
 */
function readCuratedKeys(source) {
  const keys = [];
  const unreadable = [];
  let inBlockComment = false;
  let entryIndent = null;
  let depth = null;

  for (const [i, raw] of source.split('\n').entries()) {
    const { code, inBlockComment: wasIn } = stripComments(raw, inBlockComment);
    inBlockComment = wasIn;
    const line = code.trim();
    if (!line) continue;

    if (depth === null) {
      // Still looking for the literal. `export const CURATED = {` is the anchor;
      // requiring the brace to end the line means an inline `{` cannot be
      // mistaken for it.
      const open = /^(?:export\s+)?const\s+CURATED\s*(?::[^=]+)?=\s*\{\s*$/.exec(line);
      if (open) depth = 1;
      continue;
    }

    // A closing brace, in every form a property or the literal itself can take.
    // Checked BEFORE the opening-brace increment, or `},` and `};` would both be
    // missed and the reader would walk straight out of the literal and start
    // reporting the code after it.
    if (/^\}[,;]?$/.test(line)) {
      depth--;
      if (depth === 0) break;
      continue;
    }
    if (line.endsWith('{')) depth++;

    const indent = code.length - code.trimStart().length;

    // A key declaration is read at ANY indentation, because a duplicate
    // indented four spaces is a duplicate: the previous reader matched exactly
    // two spaces and reported green on it. Inside this object literal the only
    // nested objects are the `issues` arrays, whose properties are scalars, so
    // there is nothing for the wider match to pick up by accident — and the scan
    // stops at the literal's closing brace regardless.
    const plain = /^(?:'([^']+)'|"([^"]+)"|`([^`]+)`|([A-Za-z_$][\w$]*))\s*:\s*\{\s*$/.exec(line);
    if (plain) {
      // The entry indentation is MEASURED from the first declaration, not
      // hard-coded and not taken from whatever line happens to come next: the
      // first thing after a declaration is a `summary:` field, and measuring
      // from that would make every field the thing being checked.
      if (entryIndent === null && indent > 0) entryIndent = indent;
      keys.push(plain[1] ?? plain[2] ?? plain[3] ?? plain[4]);
      continue;
    }

    if (entryIndent === null) {
      if (indent === 0) continue; // still in the header comment or the export
      entryIndent = indent;
    }
    // Only the ENTRY indentation is checked for shapes this reader cannot
    // interpret. Deeper lines are the fields of an entry — a summary, a note, an
    // `issues` array — and are not declarations, so they are not reported.
    if (indent !== entryIndent) continue;

    unreadable.push(`line ${i + 1}: ${raw.trim()}`);
  }

  return { keys, unreadable };
}

const count = (list, value) => list.filter((x) => x === value).length;

/**
 * A throwaway git repository with a known ahead/behind shape.
 *
 * main has 3 commits, the side branch adds 2 of its own and does not see main's
 * 3rd, so the answer is behind=1 ahead=2 — two different numbers that a
 * transposed destructuring would still render plausibly.
 */
function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'wtinv-git-'));
  const g = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  g('init', '--initial-branch=main', '--quiet');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  for (const n of ['one', 'two', 'three']) {
    writeFileSync(join(dir, `${n}.txt`), n);
    g('add', '.');
    g('commit', '--quiet', '-m', n);
  }
  g('checkout', '--quiet', '-b', 'side');
  for (const n of ['four', 'five']) {
    writeFileSync(join(dir, `${n}.txt`), n);
    g('add', '.');
    g('commit', '--quiet', '-m', n);
  }
  g('checkout', '--quiet', 'main');
  writeFileSync(join(dir, 'six.txt'), 'six');
  g('add', '.');
  g('commit', '--quiet', '-m', 'six');
  return dir;
}

function addSyncedCandidate(dir) {
  const g = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  g('checkout', '--quiet', '-b', 'sync-candidate', 'main');
  writeFileSync(join(dir, 'candidate-only.txt'), 'candidate');
  g('add', 'candidate-only.txt');
  g('commit', '--quiet', '-m', 'candidate work');
  g('checkout', '--quiet', 'main');
  writeFileSync(join(dir, 'main-only.txt'), 'main');
  g('add', 'main-only.txt');
  g('commit', '--quiet', '-m', 'advance main');
  const mainTree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: dir, encoding: 'utf8' }).trim();
  g('checkout', '--quiet', 'sync-candidate');
  g('merge', '--quiet', '--no-ff', '--no-edit', 'main');
  const candidateTree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: dir, encoding: 'utf8' }).trim();
  return { mainTree, candidateTree };
}

function branchRefRecord(cwd, name) {
  const format = '%(refname:strip=2)%00%(objectname)%00%(subject)%00%(committerdate:iso-strict)%00%(authorname)%00';
  const output = execFileSync('git', ['for-each-ref', `--format=${format}`, `refs/heads/${name}`], {
    cwd,
    encoding: 'utf8',
  });
  const fields = output.replace(/\0\n/g, '\0').split('\0');
  if (fields.at(-1) === '') fields.pop();
  if (fields.length !== 5) throw new Error(`expected one branch ref record for ${name}`);
  const [refName, sha, subject, date, author] = fields;
  return { name: refName, sha, subject, date, author };
}

/** A worktree shaped like the ones this repository actually has. */
function wt(overrides = {}) {
  return {
    name: 'example',
    path: '/repo/.kilo/worktrees/example',
    branch: 'feat/example',
    head: 'abc',
    isPrimary: false,
    tip: { sha: 'abc', subject: 'feat: something', date: '2026-09-28T00:00:00Z', author: 'kilo' },
    ahead: 1,
    behind: 2,
    mergedIntoBase: false,
    workingTree: { modified: 0, untracked: 0, paths: [] },
    commitsAhead: [],
    ...overrides,
  };
}

const noChats = { count: 0, lastActivity: null };
const noSessions = [];

function protectionWorktreeFacts() {
  return {
    mainPath: '/repo',
    worktrees: [
      wt({
        name: 'ph',
        path: '/repo',
        branch: 'main',
        isPrimary: true,
        ahead: 0,
        behind: 0,
        mergedIntoBase: true,
        workingTree: { modified: 1, untracked: 1, paths: ['modified.txt', 'untracked.txt'] },
      }),
      wt({
        name: 'inventory-fixture-dirty-merged',
        path: '/repo/.kilo/worktrees/inventory-fixture-dirty-merged',
        branch: 'fix/dirty-merged',
        ahead: 0,
        behind: 0,
        mergedIntoBase: true,
        workingTree: { modified: 1, untracked: 0, paths: ['src/change.ts'] },
      }),
    ],
  };
}

function protectionInventory(facts = protectionWorktreeFacts()) {
  const { mainPath, worktrees } = facts;
  return buildInventory({
    worktrees,
    root: mainPath,
    base: 'main',
    mainHead: 'fixture-main-head',
    board: { available: false, dbPath: null, claims: new Map(), fileLocks: new Map(), agents: new Map(), issues: [] },
    chatAudit: { available: false, dbPath: null, byDirectory: new Map(), total: 0, newestSessionAt: 0 },
    nowMs: NOW,
  });
}

/**
 * The shape the curated table used to have to be told about by hand, read off a
 * GENERATED record rather than a fixture: a branch git already calls disposable
 * (0 ahead of main, already on it) whose working tree holds the work anyway.
 *
 * This is `STATUS.UNCOMMITTED_ONLY` expressed over the fields the inventory
 * prints, and it is the only shape for which a hand-written `mustNotPrune` ever
 * earned its keep. Everything else in the curated table is either a branch git
 * can see (so it is protected by being a branch) or prose.
 */
const holdsWorkGitCannotSee = (r) => r.ahead === 0 && r.mergedIntoMain === true && r.dirty + r.untracked > 0;

describe('git.mjs against a real repository', () => {
  it('keeps tip commit details when the branch has no commits ahead', async () => {
    const dir = makeRepo();
    try {
      writeFileSync(join(dir, 'one.txt'), 'modified');
      const [worktree] = await collectWorktrees(dir, { base: 'main' });
      const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

      expect(worktree.ahead).toBe(0);
      expect(worktree.tip.sha).toBe(head);
      expect(worktree.mergedIntoBase).toBe(true);
      expect(worktree.workingTree.modified).toBe(1);
      expect(worktree.workingTree.notOnBase).toBe(1);

      execFileSync('git', ['checkout', '--quiet', 'side'], { cwd: dir, stdio: 'ignore' });
      const [side] = await collectWorktrees(dir, { base: 'main' });
      expect(side.ahead).toBe(2);
      expect(side.mergedIntoBase).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the base branch name out of collision advisories when history uses a pinned SHA', () => {
    const dir = makeRepo();
    try {
      execFileSync('git', ['commit', '--allow-empty', '--quiet', '-m', "Merge branch 'main' into topic"], {
        cwd: dir,
        stdio: 'ignore',
      });
      const mainHead = execFileSync('git', ['rev-parse', 'main'], { cwd: dir, encoding: 'utf8' }).trim();
      const collisions = historicalNameCollisions(dir, mainHead, 'main');

      expect(collisions.has('main')).toBe(false);
      expect(collisions.has('topic')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not label a patch-absorbed branch as a merge-result proof', async () => {
    const dir = makeRepo();
    try {
      const absorbedCommits = execFileSync('git', ['rev-list', '--reverse', 'main..side'], {
        cwd: dir,
        encoding: 'utf8',
      })
        .trim()
        .split('\n');
      execFileSync('git', ['checkout', '--quiet', 'main'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['cherry-pick', '--quiet', ...absorbedCommits], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['checkout', '--quiet', 'side'], { cwd: dir, stdio: 'ignore' });

      const [worktree] = await collectWorktrees(dir, { base: 'main' });
      expect(worktree.ahead).toBe(2);
      expect(worktree.patchEquivalence).toBe(PATCH_EQUIVALENCE.ABSORBED);
      expect(worktree.merge.conflict).toBe(null);
      expect(worktree.mergeResultMatchesBase).toBe(null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bounds concurrent tasks while preserving input order', async () => {
    let active = 0;
    let peak = 0;
    const doubled = await __testables.mapConcurrent(
      [1, 2, 3, 4, 5],
      async (value) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active -= 1;
        return value * 2;
      },
      2
    );

    expect(peak).toBe(2);
    expect(doubled).toEqual([2, 4, 6, 8, 10]);
  });

  it('maps rev-list --left-right --count to behind=left, ahead=right', () => {
    const dir = makeRepo();
    try {
      execFileSync('git', ['checkout', '--quiet', 'side'], { cwd: dir, stdio: 'ignore' });
      const raw = execFileSync('git', ['rev-list', '--left-right', '--count', 'main...HEAD'], {
        cwd: dir,
        encoding: 'utf8',
      }).trim();
      // Pin the raw shape first: if git ever changes the order, this fails
      // with the actual string rather than a mysterious assertion failure.
      expect(raw).toBe('1\t2');

      const { ahead, behind } = __testables.aheadBehind(dir, 'main');
      expect(behind).toBe(1);
      expect(ahead).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recognises a branch whose non-merge patches were cherry-picked onto the base', () => {
    const dir = makeRepo();
    try {
      const g = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
      g('checkout', '--quiet', 'side');
      const commits = execFileSync('git', ['rev-list', '--reverse', 'main..HEAD'], { cwd: dir, encoding: 'utf8' })
        .trim()
        .split('\n');
      g('checkout', '--quiet', 'main');
      g('cherry-pick', '--quiet', ...commits);
      g('branch', 'absorbed', 'side');
      g('checkout', '--quiet', 'absorbed');
      const result = __testables.patchEquivalence(dir, 'main', 2);
      expect(result).toEqual({ status: PATCH_EQUIVALENCE.ABSORBED, reason: expect.any(String) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats merge commits as unknown rather than letting git cherry hide them', () => {
    const dir = makeRepo();
    try {
      const g = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
      g('branch', 'base', 'main');
      g('checkout', '--quiet', '-b', 'merge-side', 'base');
      writeFileSync(join(dir, 'merge.txt'), 'merge');
      g('add', '.');
      g('commit', '--quiet', '-m', 'merge-side');
      g('checkout', '--quiet', '-b', 'merge-result', 'base');
      g('merge', '--quiet', '--no-ff', '-m', 'merge merge-side', 'merge-side');
      const result = __testables.patchEquivalence(dir, 'base', 2);
      expect(result.status).toBe(PATCH_EQUIVALENCE.UNKNOWN);
      expect(result.reason).toMatch(/merge commit/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a branch that main does not contain as NOT merged', () => {
    const dir = makeRepo();
    try {
      // `makeRepo` leaves HEAD on main, where the question is trivially true.
      // The interesting case is a branch main has not seen.
      execFileSync('git', ['checkout', '--quiet', 'side'], { cwd: dir, stdio: 'ignore' });
      expect(__testables.isMergedInto(dir, 'main')).toBe(false);
      execFileSync('git', ['checkout', '--quiet', 'main'], { cwd: dir, stdio: 'ignore' });
      expect(__testables.isMergedInto(dir, 'main')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads a leading-space porcelain status without eating the first path character', () => {
    const dir = makeRepo();
    try {
      writeFileSync(join(dir, 'one.txt'), 'edited');
      execFileSync('git', ['checkout', '--quiet', 'side'], { cwd: dir, stdio: 'ignore' });
      writeFileSync(join(dir, 'dirty.txt'), 'untracked');

      const tree = __testables.workingTreeState(dir);
      expect(tree.modified).toBe(1);
      expect(tree.untracked).toBe(1);
      // The first porcelain line is " M one.txt" with a leading space. A
      // `.trim()` on the whole output turns that into "M one.txt", and
      // `slice(3)` then yields "ne.txt" — a path that resolves to nothing.
      expect(tree.paths).toContain('one.txt');
      expect(tree.paths).toContain('dirty.txt');
      for (const p of tree.paths) {
        expect(existsSync(join(dir, p)), `${p} does not resolve inside the worktree`).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('separates "the branch is behind" from "this content is on no ref"', () => {
    const dir = makeRepo();
    try {
      const g = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
      // The shape that produced the false alarm: main moves `one.txt` on to
      // content the side branch has never seen, and then the side worktree is
      // given those same bytes. `one.txt` is `modified` — side's tip still
      // holds the old ones — while the content on disk is exactly what main
      // already has. Deleting that worktree loses nothing, and reporting it as
      // uncommitted work at risk is wrong by the only measure that matters.
      writeFileSync(join(dir, 'one.txt'), 'same-on-both');
      g('commit', '--quiet', '-am', 'main moves one');
      g('checkout', '--quiet', 'side');
      writeFileSync(join(dir, 'one.txt'), 'same-on-both');

      const behind = __testables.workingTreeState(dir, 'main');
      expect(behind.modified).toBe(1);
      expect(behind.paths).toEqual(['one.txt']);
      // The point of the field: main already holds these exact bytes.
      expect(behind.notOnBase).toBe(0);

      // An edit main does NOT have is content no commit anywhere holds.
      writeFileSync(join(dir, 'two.txt'), 'only-on-side');
      const real = __testables.workingTreeState(dir, 'main');
      expect(real.modified).toBe(2);
      expect(real.notOnBase).toBe(1);

      // An untracked file cannot be on the base branch by definition: the
      // branch never tracked it. It is the shape `remove --force` destroys.
      writeFileSync(join(dir, 'loose.txt'), 'untracked');
      const withUntracked = __testables.workingTreeState(dir, 'main');
      expect(withUntracked.untracked).toBe(1);
      expect(withUntracked.notOnBase).toBe(2);

      // A path the base branch does not have AT ALL counts as not-on-base:
      // side added `four.txt`, main never did, and it is in side's tip so it
      // is not even reported as modified — the risk is `main` deleting nothing
      // here, and this asserts the field does not claim otherwise.
      expect(withUntracked.notOnBase).toBeLessThanOrEqual(withUntracked.modified + withUntracked.untracked);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts a base branch that cannot be resolved as not-on-base rather than as clean', () => {
    const dir = makeRepo();
    try {
      writeFileSync(join(dir, 'one.txt'), 'edited');
      // The direction to be wrong in is the one that keeps the work: an
      // unresolvable base cannot prove anything is on it.
      const tree = __testables.workingTreeState(dir, 'no-such-branch');
      expect(tree.modified).toBe(1);
      expect(tree.notOnBase).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('batches large modified-path comparisons for both inventory paths', async () => {
    const dir = makeRepo();
    const paths = Array.from(
      { length: 320 },
      (_, index) => `bulk-${String(index).padStart(3, '0')}-${'x'.repeat(120)}.txt`
    );
    try {
      const g = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
      g('checkout', '--quiet', 'main');
      for (const [index, path] of paths.entries()) writeFileSync(join(dir, path), `base-${index}`);
      g('add', '.');
      g('commit', '--quiet', '-m', 'add bulk paths to base');

      g('checkout', '--quiet', 'side');
      for (const [index, path] of paths.entries()) writeFileSync(join(dir, path), `side-${index}`);
      g('add', '.');
      g('commit', '--quiet', '-m', 'track bulk paths on side');
      const offBasePaths = paths.filter((_, index) => index % 7 === 0);
      for (const [index, path] of paths.entries()) {
        writeFileSync(join(dir, path), index % 7 === 0 ? `only-side-${index}` : `base-${index}`);
      }

      const batches = __testables.batchPathArguments(['git', 'ls-tree', 'main', '--'], paths);
      expect(batches.length).toBeGreaterThan(1);
      expect(batches.flat()).toEqual(paths);
      expect(__testables.batchPathArguments(['git', 'ls-tree', 'main', '--'], ['x'.repeat(8_000)])).toBe(null);

      const syncTree = __testables.workingTreeState(dir, 'main');
      expect(syncTree.modified).toBe(paths.length);
      expect(syncTree.notOnBase).toBe(offBasePaths.length);

      const [asyncWorktree] = await collectWorktrees(dir, { base: 'main' });
      expect(asyncWorktree.workingTree.modified).toBe(paths.length);
      expect(asyncWorktree.workingTree.notOnBase).toBe(offBasePaths.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports whether the commit list was cut off at the cap', () => {
    const dir = makeRepo();
    try {
      execFileSync('git', ['checkout', '--quiet', 'side'], { cwd: dir, stdio: 'ignore' });
      const full = __testables.commitsAhead(dir, 'main', 2);
      expect(full.commits).toHaveLength(2);
      expect(full.truncated).toBe(false);

      const capped = __testables.commitsAhead(dir, 'main', 2, 1);
      expect(capped.commits).toHaveLength(1);
      // ahead=2 with one commit listed is a SAMPLE, and a reader must be able
      // to tell that from a complete list.
      expect(capped.truncated).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('finds a worktree whose directory was deleted, by path', () => {
    const dir = makeRepo();
    try {
      execFileSync('git', ['worktree', 'add', '--quiet', join(dir, 'wt-gone'), 'side'], {
        cwd: dir,
        stdio: 'ignore',
      });
      expect(findMissingWorktrees(dir)).toHaveLength(0);

      rmSync(join(dir, 'wt-gone'), { recursive: true, force: true });
      const missing = findMissingWorktrees(dir);
      expect(missing).toHaveLength(1);
      // By PATH, and compared after resolving symlinks: on macOS `mkdtemp`
      // hands back `/var/…` while git reports the same directory as
      // `/private/var/…`, so a raw string comparison fails on the prefix.
      // Comparing PATH SEGMENTS is what the production code does.
      expect(missing[0].path.endsWith('wt-gone')).toBe(true);
      expect(existsSync(missing[0].path)).toBe(false);
      expect(listWorktrees(dir).map((w) => w.path)).toContain(missing[0].path);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveBoardDb', () => {
  it('returns an absolute path, so it resolves the same from any worktree', () => {
    const dir = makeRepo();
    try {
      const p = resolveBoardDb(dir);
      expect(isAbsolute(p)).toBe(true);
      // The failure this pins: plain `git rev-parse --git-common-dir` answers
      // the RELATIVE string ".git", which DatabaseSync then resolves against
      // process.cwd() — a different directory in every worktree.
      expect(p).not.toMatch(/^\.git/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('readBoard: liveness of claims and locks', () => {
  /**
   * The CURRENT schema, hand-written — and the DDL is COPIED FROM THE PRODUCT
   * (`db.mjs`, `CREATE TABLE IF NOT EXISTS`), constraints and all, because a
   * loose hand-written schema is the same defect wearing a different hat.
   *
   * It used to declare `file_locks` with a v1 `issue_id` column, which made every
   * test below pass against a board the product stopped creating — the one shape
   * in which the lock query does not throw. `file_locks` has carried no `issue_id`
   * since schema v2: attribution moved to the `issue_locks` pairing table, and
   * `migrateFileLockAttribution` copies rows into it without ever dropping the
   * old column, so every board created before v2 still carries it and every board
   * created AT v2 does not — which is why selecting it worked on the only
   * database anyone tested against and threw `no such column: issue_id` on every
   * fresh clone. A fixture must be the shape a real new database has, or it
   * certifies the bug.
   *
   * The tests that must run against a board the PRODUCT creates, rather than one
   * this file describes, use `Board` itself — see "readBoard against a board the
   * product creates" below.
   */
  const CURRENT_SCHEMA = `
    CREATE TABLE issues (id TEXT, title TEXT, scope TEXT, status TEXT, priority TEXT, origin TEXT);
    CREATE TABLE claims (issue_id TEXT, agent_id TEXT, worktree TEXT, branch TEXT,
                         lease_until TEXT, released_at TEXT);
    CREATE TABLE file_locks (path TEXT NOT NULL, agent_id TEXT NOT NULL, worktree TEXT,
                             acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL,
                             released_at TEXT, PRIMARY KEY (path, agent_id));
    CREATE TABLE issue_locks (issue_id TEXT NOT NULL, path TEXT NOT NULL, agent_id TEXT NOT NULL,
                              created_at TEXT NOT NULL, PRIMARY KEY (issue_id, path));
    CREATE TABLE agents (agent_id TEXT, kind TEXT, worktree TEXT, branch TEXT,
                        session_id TEXT, last_seen TEXT);`;

  const iso = (ms) => new Date(ms).toISOString();

  /** A board database with the real schema and one row of each kind. */
  function makeBoard({ leaseUntil, releasedAt = null, expiresAt }) {
    const dir = mkdtempSync(join(tmpdir(), 'wtinv-board-'));
    const db = new DatabaseSync(join(dir, 'board.db'));
    db.exec(CURRENT_SCHEMA);
    db.prepare('INSERT INTO issues VALUES (?,?,?,?,?,?)').run('ph-1', 'an issue', 'prod', 'open', 'high', 'x');
    db.prepare('INSERT INTO claims VALUES (?,?,?,?,?,?)').run(
      'ph-1',
      'agent-a',
      '/repo/.kilo/worktrees/x',
      'feat/x',
      leaseUntil,
      releasedAt
    );
    db.prepare('INSERT INTO file_locks VALUES (?,?,?,?,?,?)').run(
      'src/a.ts',
      'agent-a',
      '/repo/.kilo/worktrees/x',
      iso(NOW),
      expiresAt,
      releasedAt
    );
    // The pairing, in the table that holds it — a second insert with the same
    // column count in a different order would be the v1 bug wearing a costume.
    if (releasedAt === null) {
      db.prepare('INSERT INTO issue_locks VALUES (?,?,?,?)').run('ph-1', 'src/a.ts', 'agent-a', iso(NOW));
    }
    db.close();
    return { dir, dbPath: join(dir, 'board.db') };
  }

  it('keeps a claim whose ISO-8601 lease has not expired', () => {
    // `lease_until` is TEXT. A bare `Number(x) > nowMs` is `NaN > n` — false
    // for every row — so this filter once dropped every claim and every lock
    // in the repository, and the board half reported zero contention.
    const { dir, dbPath } = makeBoard({ leaseUntil: iso(NOW + 600_000), expiresAt: iso(NOW + 600_000) });
    try {
      const board = readBoard(process.cwd(), { nowMs: NOW, dbPath });
      expect(board.available).toBe(true);
      expect(board.issues).toHaveLength(1);
      expect([...board.claims.values()].flat()).toHaveLength(1);
      expect([...board.fileLocks.values()].flat()).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops a claim whose lease has run out, and one that was released', () => {
    const expired = makeBoard({ leaseUntil: iso(NOW - 600_000), expiresAt: iso(NOW - 600_000) });
    try {
      const board = readBoard(process.cwd(), { nowMs: NOW, dbPath: expired.dbPath });
      expect([...board.claims.values()].flat()).toHaveLength(0);
    } finally {
      rmSync(expired.dir, { recursive: true, force: true });
    }

    const released = makeBoard({ leaseUntil: iso(NOW + 600_000), expiresAt: iso(NOW + 600_000), releasedAt: iso(NOW) });
    try {
      const board = readBoard(process.cwd(), { nowMs: NOW, dbPath: released.dbPath });
      expect([...board.claims.values()].flat()).toHaveLength(0);
    } finally {
      rmSync(released.dir, { recursive: true, force: true });
    }
  });

  it('treats an unparseable timestamp as live rather than hiding the claim', () => {
    const { dir, dbPath } = makeBoard({ leaseUntil: 'not-a-date', expiresAt: 'not-a-date' });
    try {
      const board = readBoard(process.cwd(), { nowMs: NOW, dbPath });
      expect([...board.claims.values()].flat()).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('marks an agent live inside the 30-minute window, by worktree', () => {
    // The session database is blind to a session opened in the main checkout
    // and then driven into a task worktree: its `directory` never changes, so
    // that worktree reads as prunable while it is being actively used. The
    // board records the worktree, so it is the only signal that covers it.
    const dir = mkdtempSync(join(tmpdir(), 'wtinv-board-'));
    const db = new DatabaseSync(join(dir, 'board.db'));
    try {
      db.exec(CURRENT_SCHEMA);
      db.prepare('INSERT INTO agents VALUES (?,?,?,?,?,?)').run(
        'chore/x',
        'kilo',
        '/wt',
        'chore/x',
        'sid',
        new Date(NOW - 60_000).toISOString()
      );
      db.prepare('INSERT INTO agents VALUES (?,?,?,?,?,?)').run(
        'old/y',
        'kilo',
        '/wt',
        'old/y',
        'sid',
        new Date(NOW - 6 * 3600_000).toISOString()
      );
      db.prepare('INSERT INTO agents VALUES (?,?,?,?,?,?)').run(
        'unknown/z',
        'kilo',
        '/wt',
        'unknown/z',
        null,
        new Date(NOW - 6 * 3600_000).toISOString()
      );
      db.prepare('INSERT INTO agents VALUES (?,?,?,?,?,?)').run(
        'empty/e',
        'kilo',
        '/wt',
        'empty/e',
        '',
        new Date(NOW - 6 * 3600_000).toISOString()
      );
      db.close();

      const board = readBoard(process.cwd(), { nowMs: NOW, dbPath: join(dir, 'board.db') });
      const agents = board.agents.get('/wt');
      expect(agents).toHaveLength(4);
      expect(Object.fromEntries(agents.map((a) => [a.agentId, a.firstKiloRunId]))).toEqual({
        'chore/x': 'sid',
        'old/y': 'sid',
        'unknown/z': null,
        'empty/e': null,
      });
      expect(agents.filter((a) => a.live).map((a) => a.agentId)).toEqual(['chore/x']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('makes a worktree in-use from the board record even with no chat in it', () => {
    const v = classify(wt({ ahead: 0, mergedIntoBase: true }), {
      chatSummary: noChats,
      chatSessions: noSessions,
      curated: null,
      nowMs: NOW,
      boardAgents: [{ agentId: 'chore/x', lastSeenMs: NOW - 30_000, live: true }],
    });
    expect(v.recommendation).toBe(RECOMMENDATION.IN_USE);
    expect(v.prunable).toBe(false);
    expect(v.reasons.join(' ')).toContain('chore/x');
  });

  it('still prunes when the board agent is stale', () => {
    const v = classify(wt({ ahead: 0, mergedIntoBase: true }), {
      chatSummary: noChats,
      chatSessions: noSessions,
      curated: null,
      nowMs: NOW,
      boardAgents: [{ agentId: 'chore/x', lastSeenMs: NOW - 6 * 3600_000, live: false }],
    });
    expect(v.prunable).toBe(true);
  });

  it('degrades to an empty board, not a crash, when the database is absent', () => {
    const board = readBoard(process.cwd(), { nowMs: NOW, dbPath: '/nonexistent/board.db' });
    expect(board.available).toBe(false);
    expect(board.claims.size).toBe(0);
    expect(board.issues).toEqual([]);
  });
});

/**
 * The board half of the inventory, against a board the PRODUCT creates.
 *
 * Everything above hand-writes its schema, which is exactly how the defect this
 * block exists for survived: the fixture declared the v1 `file_locks.issue_id`
 * that schema v2 removed, so the suite was green against the only board shape on
 * which the query cannot fail, while a real fresh board threw `no such column`
 * out of a command AGENTS.md makes mandatory. A hand-written schema is a claim
 * about the product that nothing checks; `Board` is the product.
 */
describe('readBoard against a board the product creates', () => {
  let dir;
  let worktree;
  let board;

  const identity = (agentId) => ({
    agentId,
    kind: 'kilo',
    worktree,
    branch: `feat/${agentId}`,
    sessionId: `run-${agentId}`,
    pid: 4242,
    meta: {},
  });

  const openBoard = (agentId) => new Board({ dir, identity: identity(agentId) }).open();

  /** `readBoard` on the board just written, with the worktree's own path. */
  const read = (nowMs) => readBoard(process.cwd(), { nowMs, dbPath: join(dir, 'board.db') });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wtinv-real-board-'));
    worktree = join(dir, 'wt-a');
    board = openBoard('agent-a');
  });

  afterEach(() => {
    board.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads a lock taken with an issue off a board the current schema created', () => {
    // The failing case, restated as a test: on a board the current code creates,
    // `file_locks` has no `issue_id`, and selecting it throws out of an
    // un-guarded `readBoard` in a command with one caller and no catch.
    const { id } = board.createIssue({ title: 'paired' });
    board.holdFiles(['src/a.ts'], { issueId: id });

    const result = read(Date.now());

    expect(result.available).toBe(true);
    expect(result.lockIssueAttribution).toBe('issue_locks');
    const locks = result.fileLocks.get(worktree);
    expect(locks).toHaveLength(1);
    expect(locks[0].path).toBe('src/a.ts');
    expect(locks[0].agentId).toBe('agent-a');
    expect(locks[0].issueIds).toEqual([id]);
  });

  it('reads a lock taken with NO issue as no attribution, not as a crash', () => {
    // `hold <path>` with no `--issue` is the form AGENTS.md prescribes, and it
    // writes no `issue_locks` row at all. Reporting an issue here would be a
    // guess, so the answer is an empty set and the reader still says where the
    // attribution came from.
    board.holdFiles(['src/unpaired.ts']);

    const result = read(Date.now());

    expect(result.lockIssueAttribution).toBe('issue_locks');
    const locks = result.fileLocks.get(worktree);
    expect(locks).toHaveLength(1);
    expect(locks[0].path).toBe('src/unpaired.ts');
    expect(locks[0].issueIds).toEqual([]);
  });

  it('reports every issue one lock is being used for', () => {
    // `issue_locks` is keyed (issue_id, path), so ONE lock can serve as many
    // issues as there are legitimate uses of it — which is the whole reason the
    // attribution moved out of a column. A single-valued field has no honest
    // answer here: it must drop one of these or name the wrong one, and the
    // inventory is what a human reads to decide who is in which file.
    const first = board.createIssue({ title: 'first' });
    const second = board.createIssue({ title: 'second' });
    board.holdFiles(['src/shared.ts'], { issueId: first.id });
    board.holdFiles(['src/shared.ts'], { issueId: second.id });

    const result = read(Date.now());

    const locks = result.fileLocks.get(worktree);
    // ONE lock, not two rows: the unit is the lock, and a join that multiplied
    // the lock by its pairings would report the same file held twice.
    expect(locks).toHaveLength(1);
    expect(locks[0].issueIds).toEqual([first.id, second.id]);
  });

  it("does not attribute another agent's issue to this agent's lock on the same path", () => {
    // Attribution is keyed (path, agent): two agents may hold the same file, and
    // a key of path alone would hand each of them the other's issue.
    const other = new Board({ dir, identity: { ...identity('agent-b'), worktree } }).open();
    try {
      const { id } = board.createIssue({ title: 'mine' });
      board.holdFiles(['src/contended.ts'], { issueId: id });
      other.holdFiles(['src/contended.ts'], { force: true });

      const result = read(Date.now());
      const locks = result.fileLocks.get(worktree);

      expect(locks.map((l) => l.agentId).sort()).toEqual(['agent-a', 'agent-b']);
      expect(locks.find((l) => l.agentId === 'agent-a').issueIds).toEqual([id]);
      expect(locks.find((l) => l.agentId === 'agent-b').issueIds).toEqual([]);
    } finally {
      other.close();
    }
  });

  it("reports a v1 board's unreadable attribution instead of throwing or faking it", () => {
    // The third on-disk shape, and the one the read-only open makes reachable:
    // `readBoard` never migrates, so a v1 board file that nothing has opened
    // since the upgrade still has the v1 column and NO `issue_locks` table. The
    // query for attribution throws there, and an unguarded throw on a board this
    // old would be a defect introduced by the fix. The payload has to say so,
    // because "this lock has no issue" and "this lock's issue could not be read"
    // are different answers and only one of them is true.
    const v1Dir = mkdtempSync(join(tmpdir(), 'wtinv-v1-board-'));
    try {
      const db = new DatabaseSync(join(v1Dir, 'board.db'));
      db.exec(`CREATE TABLE issues (id TEXT, title TEXT, scope TEXT, status TEXT, priority TEXT, origin TEXT);
               CREATE TABLE claims (issue_id TEXT, agent_id TEXT, worktree TEXT, branch TEXT,
                                    lease_until TEXT, released_at TEXT);
               CREATE TABLE file_locks (path TEXT, agent_id TEXT, issue_id TEXT, worktree TEXT,
                                       acquired_at TEXT, expires_at TEXT, released_at TEXT,
                                       PRIMARY KEY (path, agent_id));
               CREATE TABLE agents (agent_id TEXT, kind TEXT, worktree TEXT, branch TEXT,
                                   session_id TEXT, last_seen TEXT);`);
      db.prepare('INSERT INTO issues VALUES (?,?,?,?,?,?)').run('ph-1', 'an issue', 'prod', 'open', 'high', null);
      const at = Date.now();
      db.prepare('INSERT INTO file_locks VALUES (?,?,?,?,?,?,?)').run(
        'src/legacy.ts',
        'agent-a',
        'ph-1',
        worktree,
        new Date(at).toISOString(),
        new Date(at + 600_000).toISOString(),
        null
      );
      db.close();

      const result = readBoard(process.cwd(), { nowMs: at, dbPath: join(v1Dir, 'board.db') });

      expect(result.available).toBe(true);
      expect(result.lockIssueAttribution).toBe('unavailable');
      const locks = result.fileLocks.get(worktree);
      expect(locks).toHaveLength(1);
      expect(locks[0].path).toBe('src/legacy.ts');
      expect(locks[0].issueIds).toEqual([]);
    } finally {
      rmSync(v1Dir, { recursive: true, force: true });
    }
  });
});

describe('blocked-question detection', () => {
  /**
   * The real shape: the message sits inside a JSON string, so its quotes are
   * escaped, and the same row also carries a `questionID` JSON KEY whose value
   * is the placeholder `"/"`.
   */
  const payload = JSON.stringify({
    type: 'tool',
    tool: 'agent_manager',
    state: { status: 'error' },
    input: { questionID: '/', replyTo: '/' },
    error:
      'The managed session ses_x ("a title") is waiting for input. ' +
      // BARE quotes here: `JSON.stringify` is what escapes them, exactly as the
      // runtime did when it stored the row. Escaping them twice, as an earlier
      // draft of this fixture did, produces `\\\"` and the test then proves
      // nothing about the real payload.
      'Pending question requests: questionID "que_0e49a9650001UM8oJl32u9X3ko"',
  });

  it('extracts the latest question id without changing the database schema', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wtinv-blk-'));
    const dbPath = join(dir, 'kilo.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TABLE session (id TEXT, directory TEXT, title TEXT, parent_id TEXT, agent TEXT,
                 slug TEXT, tokens_output INTEGER, tokens_input INTEGER, time_created INTEGER,
                 time_updated INTEGER, time_archived INTEGER);
               CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER,
                 time_updated INTEGER, data TEXT);`);
      db.prepare('INSERT INTO session VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
        'ses_x',
        '/wt',
        'a title',
        null,
        'code',
        's',
        100,
        10,
        NOW - 7200_000,
        NOW - 7200_000,
        null
      );
      db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)').run('p1', 'm1', 'ses_x', NOW - 100, NOW - 100, payload);
      db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)').run(
        'p2',
        'm2',
        'ses_x',
        NOW - 50,
        NOW - 50,
        payload.replace('que_0e49a9650001UM8oJl32u9X3ko', 'que_latest0001UM8oJl32u9X3ko')
      );
      db.close();

      const { auditChats } = await_import();
      const audit = auditChats({ dbPath, sinceMs: NOW - 4 * 3600_000, nowMs: NOW, existingPaths: new Set(['/wt']) });
      const [s] = audit.byDirectory.get('/wt');
      expect(s.state).toBe('blocked');
      // Not the `"/"` placeholder from the input JSON — that occurrence is
      // skipped because it is followed by a quote rather than a space.
      expect(s.blockedOn).toBe('que_latest0001UM8oJl32u9X3ko');
      expect(s.reasons.join(' ')).toContain('waiting for input');

      const verify = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const indexes = verify
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_part_%'")
          .all();
        expect(indexes).toEqual([]);
      } finally {
        verify.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** Audit one disposable session whose parts are `[id, msBeforeNow, data]`. */
  function auditCaller(parts, { tokensOutput = 100, idleMs = 7200_000, exists = true } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'wtinv-question-'));
    const dbPath = join(dir, 'kilo.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TABLE session (id TEXT, directory TEXT, title TEXT, parent_id TEXT, agent TEXT,
                 slug TEXT, tokens_output INTEGER, tokens_input INTEGER, time_created INTEGER,
                 time_updated INTEGER, time_archived INTEGER);
               CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER,
                 time_updated INTEGER, data TEXT);`);
      const at = NOW - idleMs;
      db.prepare('INSERT INTO session VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
        ...['ses_caller', '/wt', 'caller', null, 'code', 's', tokensOutput, 10, at, at, null]
      );
      const insert = db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)');
      for (const [id, ago, data] of parts) {
        insert.run(id, 'm', 'ses_caller', NOW - ago, NOW - ago, JSON.stringify(data));
      }
      db.close();
      const { auditChats } = await_import();
      return auditChats({
        dbPath,
        sinceMs: NOW - 4 * 3600_000,
        nowMs: NOW,
        existingPaths: new Set(exists ? ['/wt'] : []),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const auditParts = (parts, options) => auditCaller(parts, options).byDirectory.get('/wt')[0];

  const waiting = (...ids) => ({
    type: 'tool',
    tool: 'agent_manager',
    state: {
      status: 'error',
      input: { questionID: '/' },
      error: `The managed session ses_x ("t") is waiting for input. Pending question requests: ${ids
        .map((id) => `questionID "${id}"`)
        .join(', ')}`,
    },
  });
  const answer = (questionID, status = 'completed') => ({
    type: 'tool',
    tool: 'agent_manager',
    state: { status, input: { questionID } },
  });
  const finish = (reason) => ({ type: 'step-finish', reason });

  it('keeps an unanswered question blocked when the turn that met it merely stopped', () => {
    // The caller reads the error, reports it, and stops. That is what a chat
    // waiting on an answer looks like, so the stop resolves nothing.
    const s = auditParts([
      ['p1', 900, waiting('que_a')],
      ['p2', 800, finish('tool-calls')],
      ['p3', 700, finish('stop')],
    ]);
    expect(s).toMatchObject({ state: 'blocked', blockedOn: 'que_a' });
  });

  it.each(['tool-calls', 'unknown', 'length', undefined])(
    'does not take a step that finished with %s for the end of the turn',
    (reason) => {
      const s = auditParts([
        ['p1', 900, waiting('que_a')],
        ['p2', 800, finish(reason)],
        ['p3', 700, { type: 'step-start' }],
        ['p4', 600, finish('stop')],
      ]);
      expect(s).toMatchObject({ state: 'blocked', blockedOn: 'que_a' });
    }
  );

  it('carries a left-behind question into the assembled inventory without blocking the chat', () => {
    const assemble = (...later) =>
      buildInventory({
        worktrees: [wt({ path: '/wt' })],
        root: '/repo',
        base: 'main',
        mainHead: 'deadbeef',
        board: { available: true, dbPath: 'b', claims: new Map(), fileLocks: new Map(), issues: [] },
        chatAudit: auditCaller([['p1', 900, waiting('que_a')], ['p2', 800, finish('stop')], ...later]),
        nowMs: NOW,
      }).worktrees[0].chats;

    const leftBehind = assemble(['p3', 700, { type: 'step-start' }], ['p4', 600, finish('stop')]);
    expect(leftBehind.unverifiedQuestions).toEqual([
      { id: 'ses_caller', title: 'caller', state: 'finished', questionId: 'que_a' },
    ]);
    expect(leftBehind.unfinished).toEqual([]);
    expect(leftBehind.byState).toEqual({ finished: 1 });

    const answered = assemble(['p3', 700, answer('que_a')], ['p4', 600, finish('stop')]);
    expect(answered.unverifiedQuestions).toEqual([]);
    const open = assemble();
    expect(open.unverifiedQuestions).toEqual([]);
    expect(open.unfinished).toMatchObject([{ state: 'blocked', blockedOn: 'que_a' }]);
  });

  it('is not blocked once a later call answered that exact question', () => {
    const s = auditParts([
      ['p1', 900, waiting('que_a')],
      ['p2', 800, answer('que_a')],
      ['p3', 700, finish('stop')],
    ]);
    expect(s.state).toBe('finished');
    expect(s.blockedOn).toBeUndefined();
    expect(s.reasons.join(' ')).not.toContain('que_a');
  });

  it('does not accept a failed answer, or an answer to another question', () => {
    const s = auditParts([
      ['p1', 900, waiting('que_a')],
      ['p2', 800, answer('que_a', 'error')],
      ['p3', 700, answer('que_b')],
      ['p4', 600, finish('stop')],
    ]);
    expect(s).toMatchObject({ state: 'blocked', blockedOn: 'que_a' });
  });

  it('reports a question left behind by a later turn as unverified, not as blocked', () => {
    const s = auditParts([
      ['p1', 900, waiting('que_a')],
      ['p2', 800, finish('stop')],
      ['p3', 700, { type: 'tool', tool: 'read', state: { status: 'completed', input: {} } }],
      ['p4', 600, finish('stop')],
    ]);
    expect(s.state).toBe('finished');
    expect(s.blockedOn).toBeUndefined();
    expect(s.reasons.join(' ')).toMatch(/que_a.*not verified/);
  });

  it('reports the newer distinct question after an older one was answered or left behind', () => {
    for (const between of [answer('que_a'), finish('stop')]) {
      const s = auditParts([
        ['p1', 900, waiting('que_a')],
        ['p2', 800, between],
        ['p3', 700, waiting('que_b')],
        ['p4', 600, finish('stop')],
      ]);
      expect(s).toMatchObject({ state: 'blocked', blockedOn: 'que_b' });
    }
  });

  it('stays blocked on whichever question of the current turn is still unanswered', () => {
    expect(auditParts([['p1', 900, waiting('que_a', 'que_b')]]).blockedOn).toBe('que_a');
    for (const asked of [[waiting('que_a', 'que_b')], [waiting('que_b'), waiting('que_a')]]) {
      const s = auditParts([
        ...asked.map((data, i) => [`p${i}`, 900 - i, data]),
        ['p8', 800, answer('que_a')],
        ['p9', 700, finish('stop')],
      ]);
      expect(s).toMatchObject({ state: 'blocked', blockedOn: 'que_b' });
    }
  });

  it('orders equal timestamps by part id, whatever order the rows were stored in', () => {
    const answeredLast = [
      ['p3', 900, finish('stop')],
      ['p2', 900, answer('que_a')],
      ['p1', 900, waiting('que_a')],
    ];
    const askedLast = [
      ['p3', 900, finish('tool-calls')],
      ['p2', 900, waiting('que_a')],
      ['p1', 900, answer('que_a')],
    ];
    for (const order of [(rows) => rows, (rows) => rows.toReversed()]) {
      expect(auditParts(order(answeredLast)).state).toBe('finished');
      expect(auditParts(order(askedLast))).toMatchObject({ state: 'blocked', lastTurnReason: 'tool-calls' });
    }
  });

  it('never replaces active, orphaned or died evidence with blocked', () => {
    const parts = [['p1', 900, waiting('que_a')]];
    expect(auditParts(parts, { idleMs: 1000 }).state).toBe('active');
    expect(auditParts(parts, { exists: false }).state).toBe('orphaned');
    expect(auditParts(parts, { tokensOutput: 0 }).state).toBe('died-at-birth');
  });
});

describe('argument parsing', () => {
  it('leaves the base unset by default and requires an explicit value when --base is used', () => {
    expect(parseArgs([]).base).toBeUndefined();
    expect(parseArgs(['--base', 'refs/heads/feature/ref']).base).toBe('refs/heads/feature/ref');
    expect(() => parseArgs(['--base'])).toThrow('--base requires a non-empty ref');
    expect(() => parseArgs(['--base', '--stdout'])).toThrow('--base requires a non-empty ref');
  });
});

describe('the pinned clock', () => {
  it('rejects a future or invalid pinned clock before it can affect liveness', () => {
    expect(() => validatePinnedNow(NOW + 1, NOW)).toThrow('--now cannot be in the future');
    expect(() => validatePinnedNow(Number.NaN, NOW)).toThrow('--now must be a finite millisecond timestamp');
    expect(() => validatePinnedNow(NOW - 1, NOW)).not.toThrow();
    expect(() => parseArgs(['--now', String(Date.now() + 60_000)])).toThrow('--now cannot be in the future');
    expect(() => parseArgs(['--now', 'not-a-number'])).toThrow('--now must be a finite millisecond timestamp');
  });

  it('does not let --now in the past reclassify worktrees as in-use', () => {
    const board = { available: true, dbPath: 'b', claims: new Map(), fileLocks: new Map(), issues: [] };
    const lastActivity = NOW;
    const byDirectory = new Map([
      ['/repo/.kilo/worktrees/x', [{ id: 's1', state: 'finished', timeUpdated: lastActivity, subagentCount: 0 }]],
    ]);
    const chatAudit = { available: true, dbPath: 'k', byDirectory, total: 1, newestSessionAt: lastActivity };

    // nowMs is a day BEHIND the newest session the audit knows about. A
    // negative idle time passes the liveness test, which once flipped a dozen
    // worktrees from salvage to in-use under this flag.
    const inv = buildInventory({
      worktrees: [wt({ name: 'x', ahead: 2, mergedIntoBase: false })],
      root: '/repo',
      base: 'main',
      mainHead: 'deadbeef',
      board,
      chatAudit,
      nowMs: NOW - 86_400_000,
    });
    expect(inv.worktrees[0].recommendation).toBe(RECOMMENDATION.SALVAGE);
  });

  it('keeps the wall-clock generation stamp separate from the pinned evaluation time', () => {
    const pinnedNow = NOW + 5 * 60 * 60_000;
    const inv = buildInventory({
      worktrees: [wt({ name: 'x', ahead: 2, mergedIntoBase: false })],
      root: '/repo',
      base: 'main',
      mainHead: 'deadbeef',
      board: { available: true, dbPath: 'b', claims: new Map(), fileLocks: new Map(), issues: [] },
      chatAudit: { available: true, dbPath: 'k', byDirectory: new Map(), total: 0, newestSessionAt: 0 },
      nowMs: pinnedNow,
      generatedAtMs: NOW,
    });

    expect(inv.generatedAt).toBe(new Date(NOW).toISOString());
    expect(inv.ownership.asOf).toBe(new Date(pinnedNow).toISOString());
  });

  it('still marks a genuinely live session in-use', () => {
    const board = { available: true, dbPath: 'b', claims: new Map(), fileLocks: new Map(), issues: [] };
    // The map key MUST be the worktree's own path: `buildInventory` looks
    // sessions up by `wt.path`, and a key that does not match silently
    // produces an empty chat set — which reads as "no live session".
    const byDirectory = new Map([
      ['/repo/.kilo/worktrees/example', [{ id: 's1', state: 'active', timeUpdated: NOW - 60_000, subagentCount: 0 }]],
    ]);
    const inv = buildInventory({
      worktrees: [wt({ ahead: 2, mergedIntoBase: false })],
      root: '/repo',
      base: 'main',
      mainHead: 'deadbeef',
      board,
      chatAudit: { available: true, dbPath: 'k', byDirectory, total: 1, newestSessionAt: NOW - 60_000 },
      nowMs: NOW,
    });
    expect(inv.worktrees[0].chats.count).toBe(1);
    expect(inv.worktrees[0].recommendation).toBe(RECOMMENDATION.IN_USE);
  });
});

describe('the inventory output target', () => {
  const repo = resolve('/repo');
  const linkedMain = join(repo, '.kilo', 'worktrees', 'main');

  it('requires a resolvable canonical path for the default output', () => {
    expect(() => inventoryTarget(repo, undefined)).toThrow(/canonical inventory path/);
    expect(inventoryTarget(repo, 'reports/WORKTREES.json')).toBe(resolve(repo, 'reports/WORKTREES.json'));
    expect(inventoryTarget(repo, resolve('/tmp', 'WORKTREES.json'))).toBe(resolve('/tmp', 'WORKTREES.json'));
  });

  it('writes the default inventory beside linked main, not beside the primary checkout', () => {
    const run = (_cwd, args) => {
      if (args[0] === 'worktree') {
        return {
          stdout: `worktree ${repo}\nbranch refs/heads/feature\n\nworktree ${linkedMain}\nbranch refs/heads/main\n`,
        };
      }
      if (args[0] === 'config') throw Object.assign(new Error('config key not found'), { status: 1 });
      return { stdout: args[0] === 'symbolic-ref' ? 'main\n' : `${join(repo, '.git')}\n` };
    };
    expect(inventoryTarget(repo, undefined, { run, realpath: (p) => p })).toBe(join(linkedMain, 'WORKTREES.json'));
  });

  it('uses the primary checkout only when a readable roster confirms no main worktree', () => {
    const run = (_cwd, args) => {
      if (args[0] === 'worktree') return { stdout: `worktree ${repo}\nbare\n` };
      if (args[0] === 'config') throw Object.assign(new Error('config key not found'), { status: 1 });
      return { stdout: `${join(repo, '.git')}\n` };
    };
    expect(inventoryTarget(repo, null, { run, realpath: (p) => p })).toBe(join(repo, 'WORKTREES.json'));
  });

  it('rejects an empty output path before attempting to write', () => {
    expect(() => parseArgs(['--out'])).toThrow('--out requires a non-empty path');
    expect(() => parseArgs(['--out', '   '])).toThrow('--out requires a non-empty path');
  });

  it('uses the root-relative target at the CLI write boundary', () => {
    const source = readFileSync(resolve(import.meta.dirname, '../worktree-inventory.mjs'), 'utf8');

    expect(source).toContain('const target = inventoryTarget(root, opts.out);');
  });

  it('pins merge calculations to the same base commit that the inventory records', () => {
    const source = readFileSync(resolve(import.meta.dirname, '../worktree-inventory.mjs'), 'utf8');
    const resolveMain = source.indexOf("const mainHead = execFileSync('git', ['rev-parse', '--verify'");
    const collect = source.indexOf('collectWorktrees(root, {');

    expect(resolveMain).toBeGreaterThanOrEqual(0);
    expect(collect).toBeGreaterThan(resolveMain);
    expect(source).toContain('const worktreeRoster = listWorktrees(root);');
    expect(source).toContain('baseName: baseRefName(root, opts.base)');
    expect(source).toContain('findMissingWorktrees(root, worktreeRoster)');
    expect(source).toContain('listBranchOnlyRefs(root, { base: mainHead, worktreeRoster })');
    expect(source).toContain('sameWorktreeRoster(worktreeRoster, listWorktrees(root))');
  });
});

describe('mergeConflict, against a real repository', () => {
  /** `repo` has main at 3 commits; `side` adds 2 and never sees main\'s 3rd. */
  function repo() {
    return makeRepo();
  }

  it('reports no conflict for a branch that merges cleanly', () => {
    const dir = repo();
    try {
      execFileSync('git', ['checkout', '--quiet', 'side'], { cwd: dir, stdio: 'ignore' });
      const result = mergeConflict(dir, 'main');
      expect(result).toMatchObject({ conflict: false, files: [] });
      expect(result.mergeTree).toMatch(/^(?:[a-f\d]{40}|[a-f\d]{64})$/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('computes the candidate tree when the base is a non-first parent', () => {
    const dir = repo();
    try {
      const { mainTree, candidateTree } = addSyncedCandidate(dir);
      const result = mergeConflict(dir, 'main');

      expect(result).toMatchObject({ conflict: false, mergeTree: candidateTree });
      expect(candidateTree).not.toBe(mainTree);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exposes the base tree when a conflict-free merge has no net tree change', () => {
    const dir = repo();
    try {
      execFileSync('git', ['checkout', '--quiet', '-b', 'net-no-op', 'main'], { cwd: dir, stdio: 'ignore' });
      writeFileSync(join(dir, 'temporary.txt'), 'temporary');
      execFileSync('git', ['add', 'temporary.txt'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '--quiet', '-m', 'add temporary file'], { cwd: dir, stdio: 'ignore' });
      rmSync(join(dir, 'temporary.txt'));
      execFileSync('git', ['add', '-u'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '--quiet', '-m', 'remove temporary file'], { cwd: dir, stdio: 'ignore' });

      const baseTree = execFileSync('git', ['rev-parse', 'main^{tree}'], { cwd: dir, encoding: 'utf8' }).trim();
      const ahead = execFileSync('git', ['rev-list', '--count', 'main..HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
      const result = mergeConflict(dir, 'main');

      expect(ahead).toBe('2');
      expect(result).toMatchObject({ conflict: false, mergeTree: baseTree });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('marks an unmerged worktree as net-no-op only when the computed merge tree equals the base tree', async () => {
    const dir = repo();
    try {
      execFileSync('git', ['checkout', '--quiet', '-b', 'net-no-op', 'main'], { cwd: dir, stdio: 'ignore' });
      writeFileSync(join(dir, 'temporary.txt'), 'temporary');
      execFileSync('git', ['add', 'temporary.txt'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '--quiet', '-m', 'add temporary file'], { cwd: dir, stdio: 'ignore' });
      rmSync(join(dir, 'temporary.txt'));
      execFileSync('git', ['add', '-u'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '--quiet', '-m', 'remove temporary file'], { cwd: dir, stdio: 'ignore' });

      const [worktree] = await collectWorktrees(dir, { base: 'main' });
      expect(worktree.ahead).toBe(2);
      expect(worktree.mergeResultMatchesBase).toBe(true);
      expect(worktree.merge.conflict).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not classify a synced candidate as a net-no-op when main is its second parent', async () => {
    const dir = repo();
    try {
      const { mainTree, candidateTree } = addSyncedCandidate(dir);
      const [worktree] = await collectWorktrees(dir, { base: 'main' });

      expect(worktree.branch).toBe('sync-candidate');
      expect(worktree.merge).toMatchObject({ conflict: false, mergeTree: candidateTree });
      expect(worktree.mergeResultMatchesBase).toBe(false);
      expect(mainTree).not.toBe(candidateTree);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a conflict when both sides changed the same line', () => {
    const dir = repo();
    try {
      // Make the branch and main edit the SAME line of the SAME file, from
      // their shared ancestor, so the three-way merge genuinely conflicts.
      const root = execFileSync('git', ['rev-list', '--max-parents=0', 'main'], {
        cwd: dir,
        encoding: 'utf8',
      }).trim();
      execFileSync('git', ['checkout', '--quiet', '-b', 'clash', root], { cwd: dir, stdio: 'ignore' });
      writeFileSync(join(dir, 'one.txt'), 'BASE-SIDE\n');
      execFileSync('git', ['commit', '-qam', 'side edit'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['checkout', '--quiet', 'main'], { cwd: dir, stdio: 'ignore' });
      writeFileSync(join(dir, 'one.txt'), 'BASE-MAIN\n');
      execFileSync('git', ['commit', '-qam', 'main edit'], { cwd: dir, stdio: 'ignore' });

      execFileSync('git', ['checkout', '--quiet', 'clash'], { cwd: dir, stdio: 'ignore' });
      const r = mergeConflict(dir, 'main');
      expect(r.conflict).toBe(true);
      // The files are the actionable part: "it conflicts" sends somebody to
      // investigate, "it conflicts in these two files" is the work.
      expect(r.files).toContain('one.txt');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'pins base and HEAD before refs can move during conflict analysis',
    async () => {
      const dir = repo();
      const pathBefore = process.env.PATH;
      try {
        const root = execFileSync('git', ['rev-list', '--max-parents=0', 'main'], {
          cwd: dir,
          encoding: 'utf8',
        }).trim();
        execFileSync('git', ['checkout', '--quiet', '-b', 'clash', root], { cwd: dir, stdio: 'ignore' });
        writeFileSync(join(dir, 'one.txt'), 'BASE-SIDE\n');
        execFileSync('git', ['commit', '-qam', 'side edit'], { cwd: dir, stdio: 'ignore' });
        execFileSync('git', ['checkout', '--quiet', 'main'], { cwd: dir, stdio: 'ignore' });
        writeFileSync(join(dir, 'one.txt'), 'BASE-MAIN\n');
        execFileSync('git', ['commit', '-qam', 'main edit'], { cwd: dir, stdio: 'ignore' });
        execFileSync('git', ['checkout', '--quiet', 'clash'], { cwd: dir, stdio: 'ignore' });

        const realGit = pathBefore
          ?.split(delimiter)
          .map((directory) => join(directory, 'git'))
          .find(existsSync);
        if (!pathBefore || !realGit) throw new Error('Git executable not found on PATH');

        const bin = join(dir, 'git-bin');
        const wrapper = join(bin, 'git');
        const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
        mkdirSync(bin);
        writeFileSync(
          wrapper,
          `#!/bin/sh
if { [ "$1" = "rev-parse" ] && [ "$2" = "--revs-only" ] && [ "$3" = "--end-of-options" ] && [ "$4" = "main^{commit}" ] && [ "$5" = "HEAD^{commit}" ]; } || { [ "$1" = "merge-base" ] && [ "$2" = "--is-ancestor" ]; }; then
  ${shellQuote(realGit)} "$@"
  status=$?
  ${shellQuote(realGit)} update-ref refs/heads/main ${shellQuote(root)}
  exit "$status"
fi
exec ${shellQuote(realGit)} "$@"
`
        );
        chmodSync(wrapper, 0o755);

        process.env.PATH = bin;
        const [worktree] = await collectWorktrees(dir, { base: 'main' });

        expect(execFileSync(realGit, ['rev-parse', 'refs/heads/main'], { cwd: dir, encoding: 'utf8' }).trim()).toBe(
          root
        );
        expect(worktree.merge.conflict).toBe(true);
        expect(worktree.merge.files).toContain('one.txt');
      } finally {
        if (pathBefore !== undefined) process.env.PATH = pathBefore;
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  it('returns null, not false, when the merge cannot be attempted', () => {
    // A wrong `false` is a licence to land, so an unknown answer must never
    // be reported as a clean merge.
    const dir = repo();
    try {
      const r = mergeConflict(dir, 'no-such-branch');
      expect(r.conflict).toBeNull();
      expect(r.files).toEqual([]);
      expect(typeof r.reason).toBe('string');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves no ref, index or worktree behind', () => {
    // The generator runs this across every worktree, so it must be inert.
    const dir = repo();
    try {
      execFileSync('git', ['checkout', '--quiet', 'side'], { cwd: dir, stdio: 'ignore' });
      const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' });
      const statusBefore = execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' });
      mergeConflict(dir, 'main');
      expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' })).toBe(headBefore);
      expect(execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' })).toBe(statusBefore);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('land vs at-risk: the split that salvage used to hide', () => {
  const unmergedClean = (over = {}) =>
    wt({ ahead: 3, behind: 40, mergedIntoBase: false, merge: { conflict: false }, ...over });
  const args = (over) => ({ chatSummary: noChats, chatSessions: noSessions, curated: null, nowMs: NOW, ...over });

  it('calls a clean, unmerged, conflict-free branch ready-to-land, not salvage', () => {
    const v = classify(unmergedClean(), args());
    expect(v.recommendation).toBe(RECOMMENDATION.READY_TO_LAND);
    expect(v.action).toBe(ACTION.LAND);
    expect(v.prunable).toBe(false);
  });

  it('keeps a CONFLICTING branch out of ready-to-land', () => {
    const v = classify(unmergedClean({ merge: { conflict: true } }), args());
    expect(v.recommendation).toBe(RECOMMENDATION.SALVAGE);
    expect(v.action).toBe(ACTION.AT_RISK);
    expect(v.reasons.join(' ')).toContain('conflicts');
  });

  it('keeps a branch whose merge cannot be checked out of ready-to-land', () => {
    // The dangerous case: an unknown must not read as "no conflicts".
    const v = classify(unmergedClean({ merge: { conflict: null, reason: 'nope' } }), args());
    expect(v.recommendation).toBe(RECOMMENDATION.SALVAGE);
    expect(v.action).toBe(ACTION.AT_RISK);
  });

  it('never calls a worktree with uncommitted work ready to land', () => {
    const v = classify(unmergedClean({ workingTree: { modified: 2, untracked: 0, paths: [] } }), args());
    expect(v.recommendation).toBe(RECOMMENDATION.SALVAGE);
    expect(v.action).toBe(ACTION.AT_RISK);
  });

  it('calls a landed, clean worktree a disposal candidate', () => {
    const v = classify(wt({ ahead: 0, mergedIntoBase: true }), args());
    expect(v.recommendation).toBe(RECOMMENDATION.PRUNE);
    expect(v.action).toBe(ACTION.DISPOSE);
    expect(v.prunable).toBe(true);
  });

  it('calls a clean branch whose patches are already on main a disposal candidate', () => {
    const v = classify(wt({ ahead: 2, mergedIntoBase: false, patchEquivalence: PATCH_EQUIVALENCE.ABSORBED }), {
      chatSummary: noChats,
      chatSessions: noSessions,
      curated: null,
      nowMs: NOW,
    });
    expect(v.status).toBe(STATUS.LANDED);
    expect(v.recommendation).toBe(RECOMMENDATION.PRUNE);
    expect(v.action).toBe(ACTION.DISPOSE);
    expect(v.prunable).toBe(true);
  });

  it('calls a clean branch with a conflict-free merge result equal to main a disposal candidate', () => {
    const v = classify(
      unmergedClean({
        patchEquivalence: PATCH_EQUIVALENCE.UNMERGED,
        mergeResultMatchesBase: true,
      }),
      args()
    );
    expect(v.status).toBe(STATUS.LANDED);
    expect(v.patchEquivalence).toBe(PATCH_EQUIVALENCE.UNMERGED);
    expect(v.mergeResultMatchesBase).toBe(true);
    expect(v.recommendation).toBe(RECOMMENDATION.PRUNE);
    expect(v.action).toBe(ACTION.DISPOSE);
    expect(v.prunable).toBe(true);
  });

  it('does not trust a base-tree flag when the merge check itself was not clean', () => {
    const v = classify(
      unmergedClean({
        merge: { conflict: null },
        mergeResultMatchesBase: true,
      }),
      args()
    );
    expect(v.mergeResultMatchesBase).toBe(null);
    expect(v.status).toBe(STATUS.UNMERGED_WORK);
    expect(v.action).toBe(ACTION.AT_RISK);
    expect(v.prunable).toBe(false);
  });

  it('does not dispose a net-no-op branch whose working tree is dirty', () => {
    const v = classify(
      unmergedClean({
        mergeResultMatchesBase: true,
        workingTree: { modified: 1, untracked: 0, paths: ['changed.txt'] },
      }),
      args()
    );
    expect(v.status).toBe(STATUS.UNMERGED_WORK);
    expect(v.action).toBe(ACTION.AT_RISK);
    expect(v.prunable).toBe(false);
  });

  it('keeps an unreadable working-tree status out of every destructive verdict', () => {
    const v = classify(
      wt({
        ahead: 0,
        mergedIntoBase: true,
        workingTree: { modified: 0, untracked: 0, paths: [], statusError: 'status failed' },
      }),
      { chatSummary: noChats, chatSessions: noSessions, curated: null, nowMs: NOW }
    );
    expect(v.status).toBe(STATUS.UNREADABLE);
    expect(v.recommendation).toBe(RECOMMENDATION.UNKNOWN);
    expect(v.action).toBe(ACTION.UNDECIDED);
    expect(v.prunable).toBe(false);
  });

  it('keeps git-protected worktrees out of destructive verdicts', () => {
    const v = classify(wt({ ahead: 0, mergedIntoBase: true, locked: true }), {
      chatSummary: noChats,
      chatSessions: noSessions,
      curated: null,
      nowMs: NOW,
    });
    expect(v.recommendation).toBe(RECOMMENDATION.UNKNOWN);
    expect(v.action).toBe(ACTION.UNDECIDED);
    expect(v.prunable).toBe(false);
  });

  it('does not call unknown branch facts landed', () => {
    const v = classify(wt({ ahead: null, behind: null, mergedIntoBase: null }), {
      chatSummary: noChats,
      chatSessions: noSessions,
      curated: null,
      nowMs: NOW,
    });
    expect(v.status).toBe(STATUS.UNREADABLE);
    expect(v.action).toBe(ACTION.UNDECIDED);
    expect(v.prunable).toBe(false);
  });

  it('derives the action from the recommendation, and covers every value', () => {
    // Each case builds inputs that actually PRODUCE that recommendation.
    // An earlier version fed one default worktree and asserted seven
    // mappings, which tested only the two the default could ever reach.
    const cases = [
      [RECOMMENDATION.PRUNE, wt({ ahead: 0, mergedIntoBase: true }), {}],
      [
        RECOMMENDATION.READY_TO_LAND,
        wt({ ahead: 3, behind: 40, mergedIntoBase: false, merge: { conflict: false } }),
        {},
      ],
      [RECOMMENDATION.SALVAGE, wt({ ahead: 3, mergedIntoBase: false, merge: { conflict: true } }), {}],
      [
        RECOMMENDATION.SALVAGE,
        wt({ ahead: 0, mergedIntoBase: true, workingTree: { modified: 1, untracked: 0, paths: [] } }),
        {},
      ],
      // Never checked at all: absent, not null. Must not read as a licence.
      [RECOMMENDATION.SALVAGE, wt({ ahead: 3, mergedIntoBase: false }), {}],
      [RECOMMENDATION.REVIEW_RESIDUE, wt({ ahead: 0, mergedIntoBase: true }), { curated: { mustNotPrune: true } }],
      [RECOMMENDATION.IN_USE, wt({ ahead: 0, mergedIntoBase: true }), { boardAgents: [{ live: true, agentId: 'a' }] }],
      [RECOMMENDATION.KEEP, wt({ isPrimary: true }), {}],
      [RECOMMENDATION.KEEP, wt({ branch: 'main' }), {}],
      [RECOMMENDATION.KEEP, wt({ branch: 'trunk' }), { base: 'trunk' }],
      // A curated `legacy` on a branch git already calls disposable. The shape is
      // the ordinary one so the ONLY thing producing the verdict is the flag.
      [
        RECOMMENDATION.LEGACY,
        wt({ ahead: 0, mergedIntoBase: true }),
        { curated: { legacy: true, note: 'kept for the off chance' } },
      ],
      // And the same flag on a branch that would otherwise be offered for merge:
      // `legacy` says do not merge it either, which is why it cannot sit below
      // `ready-to-land` in the ladder.
      [
        RECOMMENDATION.LEGACY,
        wt({ ahead: 3, mergedIntoBase: false, merge: { conflict: false } }),
        { curated: { legacy: true, note: 'kept for the off chance' } },
      ],
      // Detached and not in use: there is no branch identity to report, so
      // nothing can be decided about it. With a live agent it would be
      // `in-use` first, which is correct but not what this case is about.
      [RECOMMENDATION.UNKNOWN, wt({ detached: true, ahead: 0, mergedIntoBase: true }), {}],
    ];
    const expected = {
      [RECOMMENDATION.PRUNE]: ACTION.DISPOSE,
      [RECOMMENDATION.READY_TO_LAND]: ACTION.LAND,
      [RECOMMENDATION.SALVAGE]: ACTION.AT_RISK,
      [RECOMMENDATION.REVIEW_RESIDUE]: ACTION.AT_RISK,
      [RECOMMENDATION.IN_USE]: ACTION.IN_USE,
      [RECOMMENDATION.KEEP]: ACTION.KEEP,
      [RECOMMENDATION.LEGACY]: ACTION.LEGACY,
      [RECOMMENDATION.UNKNOWN]: ACTION.UNDECIDED,
    };
    const seen = new Set();
    for (const [wantRec, worktree, extra] of cases) {
      const v = classify(worktree, args(extra));
      seen.add(v.recommendation);
      expect(v.recommendation, 'case setup no longer produces the intended recommendation').toBe(wantRec);
      expect(v.action).toBe(expected[wantRec]);
    }
    // Every recommendation value is exercised, so a new one cannot arrive
    // without a mapping and without a test noticing.
    expect([...seen].sort()).toEqual(Object.keys(expected).sort());
  });

  it('ranks ready-to-land below at-risk, since nothing is at risk there', () => {
    expect(riskScore({ recommendation: RECOMMENDATION.READY_TO_LAND })).toBeGreaterThan(
      riskScore({ recommendation: RECOMMENDATION.PRUNE })
    );
    expect(riskScore({ recommendation: RECOMMENDATION.READY_TO_LAND })).toBeLessThan(
      riskScore({ recommendation: RECOMMENDATION.SALVAGE })
    );
  });
});

describe('classify: a curated legacy claim', () => {
  const LEGACY = { legacy: true, note: 'kept for the off chance' };
  const of = (worktree, curated) =>
    classify(worktree, { chatSummary: noChats, chatSessions: noSessions, curated, nowMs: NOW });

  it('marks a clean branch git would otherwise dispose legacy', () => {
    const v = of(wt({ ahead: 0, mergedIntoBase: true }), LEGACY);
    expect(v.action).toBe(ACTION.LEGACY);
    // The two halves must not be read from one field. `legacy` says the
    // DIRECTORY may go and the BRANCH may not, and `prunable` asserts both at
    // once, so a record where `action === DISPOSE` is the only truth is the one
    // where `npm run dispose` would have deleted the ref.
    expect(v.prunable).toBe(false);
    expect(v.reasons.join(' ')).toContain('legacy');
  });

  it('preserves the history timing sample ref indefinitely without offering it for merge', () => {
    const curated = curatedFor('history-timing-samples-20261202');
    expect(curated).toMatchObject({
      summary: expect.stringContaining('ancestor of origin/main'),
      legacy: true,
      note: expect.stringContaining('fix/history-timing-samples-wsl-20261202'),
    });
    const v = of(wt({ ahead: 0, mergedIntoBase: true }), curated);
    expect(v.action).toBe(ACTION.LEGACY);
    expect(v.prunable).toBe(false);
  });

  it('keeps the specifically protected checkout non-prunable while dirty', () => {
    const curated = curatedFor('history-timing-samples-20261202');
    const v = of(
      wt({
        ahead: 0,
        mergedIntoBase: true,
        workingTree: { modified: 1, untracked: 0, paths: ['src/unsaved.ts'] },
      }),
      curated
    );
    expect(v.action).toBe(ACTION.AT_RISK);
    expect(v.prunable).toBe(false);
  });

  it('suppresses a clean merge verdict, because legacy means do not merge it either', () => {
    const v = of(wt({ ahead: 3, mergedIntoBase: false, merge: { conflict: false } }), LEGACY);
    expect(v.action).toBe(ACTION.LEGACY);
    expect(v.reasons.join(' ')).toContain('kept on the branch and not proposed for merge');
  });

  it('is ignored for a DIRTY tree, because that directory is the only copy of the files', () => {
    // The load-bearing case. `legacy` authorises removing a worktree, and
    // uncommitted changes exist in no commit and no ref — so a claim about the
    // BRANCH says nothing about them, and honouring it here would let a prose
    // field authorise the loss this whole program exists to prevent. It has to
    // stay `at-risk`, which is where a human is required.
    const v = of(wt({ ahead: 0, mergedIntoBase: true, workingTree: { modified: 2, untracked: 0, paths: [] } }), LEGACY);
    expect(v.action).toBe(ACTION.AT_RISK);
    expect(v.prunable).toBe(false);
  });

  it('is ignored for a detached worktree, because there is no branch to keep', () => {
    const v = of(wt({ detached: true, ahead: 0, mergedIntoBase: true }), LEGACY);
    expect(v.action).toBe(ACTION.UNDECIDED);
  });

  it.each([
    ['an unknown branch identity', wt({ branch: null, ahead: 0, mergedIntoBase: true }), 'worktree branch identity'],
    [
      'an unreadable working-tree status',
      wt({
        ahead: 0,
        mergedIntoBase: true,
        workingTree: { modified: 0, untracked: 0, paths: [], statusError: 'status failed' },
      }),
      'status failed',
    ],
    [
      'an unresolved branch relationship',
      wt({ ahead: null, behind: null, mergedIntoBase: null }),
      'branch relationship to the base',
    ],
  ])('refuses a legacy verdict with %s', (_description, worktree, reason) => {
    const v = of(worktree, LEGACY);
    expect(v.status).toBe(STATUS.UNREADABLE);
    expect(v.recommendation).toBe(RECOMMENDATION.UNKNOWN);
    expect(v.action).toBe(ACTION.UNDECIDED);
    expect(v.prunable).toBe(false);
    expect(v.reasons.join(' ')).toContain(reason);
  });

  it('loses to a live agent, because somebody is working here right now', () => {
    const v = classify(wt({ ahead: 0, mergedIntoBase: true }), {
      chatSummary: noChats,
      chatSessions: noSessions,
      curated: LEGACY,
      boardAgents: [{ live: true, agentId: 'a' }],
      nowMs: NOW,
    });
    expect(v.action).toBe(ACTION.IN_USE);
  });

  it('ranks below every other verdict, because nothing about it is work', () => {
    // The sort order IS the triage order: `legacy` is the least work in the
    // repository, and a status with a 1% chance of mattering belongs last.
    expect(riskScore({ recommendation: RECOMMENDATION.LEGACY })).toBeLessThan(
      riskScore({ recommendation: RECOMMENDATION.PRUNE })
    );
    expect(riskScore({ recommendation: RECOMMENDATION.LEGACY })).toBeLessThan(
      riskScore({ recommendation: RECOMMENDATION.READY_TO_LAND })
    );
  });

  it('changes nothing when the branch is already disposable and no flag is set', () => {
    // Guards the negative direction: adding a field to `classify` must not make
    // every clean merged branch legacy by accident.
    const v = of(wt({ ahead: 0, mergedIntoBase: true }), null);
    expect(v.action).toBe(ACTION.DISPOSE);
  });
});

describe('classify: the 0-ahead trap', () => {
  it('calls a branch at an old main commit with no commits of its own UNCOMMITTED_ONLY, not landed', () => {
    const v = classify(
      wt({ ahead: 0, mergedIntoBase: true, head: 'main-old', workingTree: { modified: 3, untracked: 2, paths: [] } }),
      { chatSummary: noChats, chatSessions: noSessions, curated: null, nowMs: NOW }
    );
    expect(v.status).toBe(STATUS.UNCOMMITTED_ONLY);
    expect(v.recommendation).toBe(RECOMMENDATION.SALVAGE);
    expect(v.prunable).toBe(false);
  });

  it('never marks a worktree prunable while it holds uncommitted work, whatever git says', () => {
    for (const tree of [
      { modified: 1, untracked: 0, paths: [] },
      { modified: 0, untracked: 1, paths: [] },
      { modified: 9, untracked: 9, paths: [] },
    ]) {
      const v = classify(wt({ ahead: 0, behind: 40, mergedIntoBase: true, workingTree: tree }), {
        chatSummary: noChats,
        chatSessions: noSessions,
        curated: null,
        nowMs: NOW,
      });
      expect(v.prunable).toBe(false);
      expect(v.recommendation).not.toBe(RECOMMENDATION.PRUNE);
    }
  });

  it('marks a landed, clean worktree prunable', () => {
    const v = classify(wt({ ahead: 0, mergedIntoBase: true }), {
      chatSummary: noChats,
      chatSessions: noSessions,
      curated: null,
      nowMs: NOW,
    });
    expect(v.status).toBe(STATUS.LANDED);
    expect(v.recommendation).toBe(RECOMMENDATION.PRUNE);
    expect(v.prunable).toBe(true);
  });

  it('refuses to prune a landed, clean worktree that a curated finding protects', () => {
    const v = classify(wt({ ahead: 0, mergedIntoBase: true }), {
      chatSummary: noChats,
      chatSessions: noSessions,
      curated: { mustNotPrune: true },
      nowMs: NOW,
    });
    expect(v.prunable).toBe(false);
    expect(v.recommendation).toBe(RECOMMENDATION.REVIEW_RESIDUE);
  });

  it('treats a live session as in-use even when the branch is prunable on git alone', () => {
    const v = classify(wt({ ahead: 0, mergedIntoBase: true }), {
      chatSummary: { count: 1, lastActivity: NOW - 60_000 },
      chatSessions: [{ state: 'active' }],
      curated: null,
      nowMs: NOW,
    });
    expect(v.recommendation).toBe(RECOMMENDATION.IN_USE);
    expect(v.prunable).toBe(false);
  });

  it('reports unmerged commits as unmerged-work, and separates waiting from at-risk', () => {
    // This used to assert `salvage` for every unmerged branch, which is the
    // conflation this change removes: a clean branch that merges cleanly is
    // not salvage, it is just waiting.
    const waiting = classify(wt({ ahead: 3, merge: { conflict: false } }), {
      chatSummary: noChats,
      chatSessions: noSessions,
      curated: null,
      nowMs: NOW,
    });
    expect(waiting.status).toBe(STATUS.UNMERGED_WORK);
    expect(waiting.recommendation).toBe(RECOMMENDATION.READY_TO_LAND);

    const atRisk = classify(wt({ ahead: 3, merge: { conflict: true } }), {
      chatSummary: noChats,
      chatSessions: noSessions,
      curated: null,
      nowMs: NOW,
    });
    expect(atRisk.status).toBe(STATUS.UNMERGED_WORK);
    expect(atRisk.recommendation).toBe(RECOMMENDATION.SALVAGE);
  });

  it('reports a dirty tree on a merged branch as uncommitted-only, not landed', () => {
    const v = classify(
      wt({ ahead: 0, mergedIntoBase: true, workingTree: { modified: 1, untracked: 0, paths: ['a.ts'] } }),
      { chatSummary: noChats, chatSessions: noSessions, curated: null, nowMs: NOW }
    );
    expect(v.status).toBe(STATUS.UNCOMMITTED_ONLY);
    expect(v.prunable).toBe(false);
  });

  it('never marks the MAIN worktree prunable, whatever git reports about it', () => {
    // The main checkout is the landing site and the place the operator works.
    // `isPrimary` short-circuits the status ladder, so without an explicit
    // guard a clean main reports `recommendation: "prune"` — a file that says
    // "safe to remove now, with or without --force", about the main checkout.
    for (const facts of [
      { ahead: 0, behind: 0, mergedIntoBase: true },
      { ahead: 7, behind: 0, mergedIntoBase: false },
      { ahead: 3, behind: 9, mergedIntoBase: true },
    ]) {
      const v = classify(wt({ name: 'ph', isPrimary: true, ...facts }), {
        chatSummary: noChats,
        chatSessions: noSessions,
        curated: null,
        nowMs: NOW,
      });
      expect(v.prunable, `main with ${JSON.stringify(facts)} was called prunable`).toBe(false);
      expect(v.recommendation).not.toBe(RECOMMENDATION.PRUNE);
    }
  });

  it.each(['main', 'refs/heads/main', 'refs/heads/release', 'refs/remotes/origin/main'])(
    'protects linked main when the comparison base is %s',
    (base) => {
      const v = classify(wt({ branch: 'main', isPrimary: false, ahead: 0, mergedIntoBase: true }), {
        chatSummary: noChats,
        chatSessions: noSessions,
        curated: { legacy: true },
        nowMs: NOW,
        base,
      });
      expect(v.action).toBe(ACTION.KEEP);
      expect(v.prunable).toBe(false);
    }
  );

  it('protects a linked comparison branch named by its fully qualified local ref', () => {
    const v = classify(wt({ branch: 'release', ahead: 0, mergedIntoBase: true }), {
      chatSummary: noChats,
      chatSessions: noSessions,
      curated: null,
      nowMs: NOW,
      base: 'refs/heads/release',
    });
    expect(v.action).toBe(ACTION.KEEP);
    expect(v.prunable).toBe(false);
  });

  it('does not confuse a remote comparison ref with a same-suffix local branch', () => {
    const v = classify(wt({ branch: 'release', ahead: 0, mergedIntoBase: true }), {
      chatSummary: noChats,
      chatSessions: noSessions,
      curated: null,
      nowMs: NOW,
      base: 'refs/remotes/origin/release',
    });
    expect(v.action).toBe(ACTION.DISPOSE);
    expect(v.prunable).toBe(true);
  });

  it('reports the MAIN worktree as in-use when a session is live in it', () => {
    // `wt.live` was read instead of the local `live`, and the input record
    // never carries that property — so the main worktree could never report
    // `in-use`, and the only thing standing between it and `keep` while
    // someone worked in it was a coincidence.
    const v = classify(wt({ name: 'ph', isPrimary: true, ahead: 0, mergedIntoBase: true }), {
      chatSummary: { count: 1, lastActivity: NOW - 60_000 },
      chatSessions: [{ state: 'active' }],
      curated: null,
      nowMs: NOW,
    });
    expect(v.recommendation).toBe(RECOMMENDATION.IN_USE);
    expect(v.prunable).toBe(false);
  });

  it('reports uncommitted main-worktree content as at-risk, not merely kept', () => {
    const v = classify(
      wt({
        name: 'ph',
        isPrimary: true,
        ahead: 0,
        mergedIntoBase: true,
        workingTree: { modified: 3, untracked: 1, paths: [] },
      }),
      { chatSummary: noChats, chatSessions: noSessions, curated: null, nowMs: NOW }
    );
    expect(v.status).toBe(STATUS.UNCOMMITTED_ONLY);
    expect(v.recommendation).toBe(RECOMMENDATION.SALVAGE);
    expect(v.action).toBe(ACTION.AT_RISK);
    expect(v.prunable).toBe(false);
    expect(v.uncommitted).toBe(true);
  });

  it('reports a detached HEAD as UNREADABLE, because there is no branch identity to compare', () => {
    const v = classify(wt({ detached: true, branch: '(detached)', ahead: 0, mergedIntoBase: true }), {
      chatSummary: noChats,
      chatSessions: noSessions,
      curated: null,
      nowMs: NOW,
    });
    expect(v.status).toBe(STATUS.UNREADABLE);
    // A detached worktree at a commit main contains is NOT prunable: the
    // inventory never records which branch it was on, so "safe to delete"
    // would be a claim about a ref the file does not show.
    expect(v.prunable).toBe(false);
  });

  it('ranks salvage above prune, so the worst work sorts first', () => {
    expect(riskScore({ recommendation: RECOMMENDATION.SALVAGE })).toBeGreaterThan(
      riskScore({ recommendation: RECOMMENDATION.PRUNE })
    );
  });
});

describe('classifySession: dead and unfinished agents', () => {
  const base = {
    id: 'ses_x',
    title: 'a task',
    agent: 'code',
    directory: '/repo',
    timeCreated: NOW - 1000,
    timeUpdated: NOW - 1000,
    tokensOutput: 500,
  };

  // Past the 30-minute liveness window, so an assertion about the last turn's
  // shape is not silently an assertion about recency instead.
  const stale = { ...base, timeUpdated: NOW - 5 * 3600_000 };

  it('classifies a paid-model launch that died at zero tokens as rejected-credits', () => {
    const s = classifySession(
      { ...base, tokensOutput: 0 },
      { creditsFailures: 1, toolErrors: 1 },
      { nowMs: NOW, exists: true }
    );
    expect(s.state).toBe('rejected-credits');
    expect(s.creditsFailures).toBe(1);
  });

  it('classifies a session whose worktree was deleted as orphaned', () => {
    const s = classifySession(base, { lastReason: 'stop' }, { nowMs: NOW, exists: false });
    expect(s.state).toBe('orphaned');
  });

  it('classifies a stale turn that ended on a tool call as abandoned-midflight', () => {
    const s = classifySession(stale, { lastReason: 'tool-calls' }, { nowMs: NOW, exists: true });
    expect(s.state).toBe('abandoned-midflight');
  });

  it('classifies a turn cut off by the token limit as abandoned too', () => {
    expect(classifySession(stale, { lastReason: 'length' }, { nowMs: NOW, exists: true }).state).toBe(
      'abandoned-midflight'
    );
  });

  it('classifies a stale completed stop as finished', () => {
    expect(classifySession(stale, { lastReason: 'stop' }, { nowMs: NOW, exists: true }).state).toBe('finished');
  });

  it('prefers active over abandoned for a recent session, so a live machine is never cried up as stuck', () => {
    expect(classifySession(base, { lastReason: 'tool-calls' }, { nowMs: NOW, exists: true }).state).toBe('active');
  });

  it('separates a live session from a completed one by recency alone', () => {
    expect(classifySession(base, { lastReason: 'stop' }, { nowMs: NOW, exists: true }).state).toBe('active');
    expect(classifySession(stale, { lastReason: 'stop' }, { nowMs: NOW, exists: true }).state).toBe('finished');
  });

  it('has no fourth state, so a finished agent is never reported as still-open', () => {
    // An earlier draft had an `idle` state that swallowed `finished`, which made
    // the `unfinished` array a list of every completed agent. The states below
    // are the whole vocabulary, and a stale completed session must land on
    // `finished` rather than on anything that reads as unresolved.
    const observed = new Set();
    for (const [session, outcome] of [
      [base, { lastReason: 'stop' }],
      [stale, { lastReason: 'stop' }],
      [stale, { lastReason: 'tool-calls' }],
      [{ ...base, tokensOutput: 0 }, { creditsFailures: 1 }],
    ]) {
      observed.add(classifySession(session, outcome, { nowMs: NOW, exists: true }).state);
    }
    expect([...observed].sort()).toEqual(['abandoned-midflight', 'active', 'finished', 'rejected-credits']);
    expect(observed.has('idle')).toBe(false);
  });
});

describe('summariseChats', () => {
  it('counts states, collects chat ids and separates unfinished from finished', () => {
    const s = summariseChats([
      { id: 'a', state: 'active', timeUpdated: NOW, subagentCount: 2 },
      { id: 'b', state: 'abandoned-midflight', timeUpdated: NOW - 1, subagentCount: 0 },
      { id: 'c', state: 'finished', timeUpdated: NOW - 2, subagentCount: 1 },
      { id: 'd', state: 'died-at-birth', timeUpdated: NOW - 3, subagentCount: 0 },
    ]);
    expect(s.count).toBe(4);
    expect(s.chatIds).toEqual(['a', 'b', 'c', 'd']);
    expect(s.subagentCount).toBe(3);
    expect(s.activeChatIds).toEqual(['a']);
    expect(s.unfinishedChatIds).toEqual(expect.arrayContaining(['a', 'b', 'd']));
    expect(s.unfinishedChatIds).not.toContain('c');
    expect(s.lastActivity).toBe(NOW);
  });
});

describe('auditChats against a real session database', () => {
  it('counts the subagent sessions each top-level session spawned (PEWORK-1437)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wtinv-subagents-'));
    const dbPath = join(dir, 'kilo.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TABLE session (id TEXT, directory TEXT, title TEXT, parent_id TEXT, agent TEXT,
                 slug TEXT, tokens_output INTEGER, tokens_input INTEGER, time_created INTEGER,
                 time_updated INTEGER, time_archived INTEGER)`);
      db.exec(`CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER,
                 time_updated INTEGER, data TEXT)`);
      const ins = db.prepare('INSERT INTO session VALUES (?,?,?,?,?,?,?,?,?,?,?)');
      ins.run('ses_parent', '/wt', 'parent', null, 'code', 's', 100, 10, NOW - 7200_000, NOW - 7200_000, null);
      ins.run('ses_sub_1', '/wt', 'sub', 'ses_parent', 'code', 's', 1, 1, NOW - 7000_000, NOW - 7000_000, null);
      ins.run('ses_sub_2', '/wt', 'sub', 'ses_parent', 'code', 's', 1, 1, NOW - 6900_000, NOW - 6900_000, null);
      db.close();
      chmodSync(dbPath, 0o444);

      const { auditChats } = await_import();
      const audit = auditChats({
        dbPath,
        sinceMs: NOW - 4 * 3600_000,
        nowMs: NOW,
        existingPaths: new Set(['/wt']),
      });
      const sessions = audit.byDirectory.get('/wt');
      expect(sessions).toHaveLength(1);
      expect(sessions[0].id).toBe('ses_parent');
      expect(sessions[0].subagentCount).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads the LAST step-finish per session from a read-only database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wtinv-'));
    const dbPath = join(dir, 'kilo.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TABLE session (id TEXT, directory TEXT, title TEXT, parent_id TEXT, agent TEXT,
                 slug TEXT, tokens_output INTEGER, tokens_input INTEGER, time_created INTEGER,
                 time_updated INTEGER, time_archived INTEGER)`);
      db.exec(`CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER,
                 time_updated INTEGER, data TEXT)`);
      db.prepare('INSERT INTO session VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
        // Stale enough to be past the 30-minute liveness window, so the
        // assertion below is about the finish reason and not about recency.
        'ses_one',
        '/wt',
        'first turn ends badly',
        null,
        'code',
        's',
        100,
        10,
        NOW - 7200_000,
        NOW - 7200_000,
        null
      );
      const ins = db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)');
      // An early tool-calls turn, then a later proper stop. Reading the first
      // row here misclassifies the session as abandoned.
      ins.run(
        'p1',
        'm1',
        'ses_one',
        NOW - 900,
        NOW - 900,
        JSON.stringify({ type: 'step-finish', reason: 'tool-calls' })
      );
      ins.run('p2', 'm2', 'ses_one', NOW - 800, NOW - 800, JSON.stringify({ type: 'step-finish', reason: 'stop' }));

      db.close();
      chmodSync(dbPath, 0o444);

      const { auditChats } = await_import();
      const audit = auditChats({
        dbPath,
        // The window must reach back past the session's own timestamp: it is
        // two hours old, and a 10s window filters it out before the turn
        // reasons are ever read.
        sinceMs: NOW - 4 * 3600_000,
        nowMs: NOW,
        existingPaths: new Set(['/wt']),
      });

      expect(audit.available).toBe(true);
      const sessions = audit.byDirectory.get('/wt');
      expect(sessions).toHaveLength(1);
      expect(sessions[0].lastTurnReason).toBe('stop');
      expect(sessions[0].state).toBe('finished');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('caps an over-wide chat window at three days', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wtinv-window-'));
    const dbPath = join(dir, 'kilo.db');
    const db = new DatabaseSync(dbPath);
    const old = NOW - MAX_SESSION_DB_WINDOW_MS - 1;
    try {
      db.exec(`CREATE TABLE session (id TEXT, directory TEXT, title TEXT, parent_id TEXT, agent TEXT,
                 slug TEXT, tokens_output INTEGER, tokens_input INTEGER, time_created INTEGER,
                 time_updated INTEGER, time_archived INTEGER);
               CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER,
                 time_updated INTEGER, data TEXT);`);
      db.prepare('INSERT INTO session VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
        'old',
        '/wt',
        'old session',
        null,
        'code',
        's',
        100,
        10,
        old,
        old,
        null
      );
      db.close();

      const { auditChats } = await_import();
      const audit = auditChats({ dbPath, sinceMs: 0, nowMs: NOW, existingPaths: new Set(['/wt']) });
      expect(audit.available).toBe(true);
      expect(audit.total).toBe(0);
      expect(audit.byDirectory.size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('degrades to an empty audit when the database is absent', () => {
    const { auditChats } = await_import();
    const audit = auditChats({ dbPath: '/nonexistent/kilo.db', sinceMs: 0, nowMs: NOW });
    expect(audit.available).toBe(false);
    expect(audit.byDirectory.size).toBe(0);
  });
});

// Imported lazily so the module-level `node:sqlite` import is not a hard
// dependency of the pure-function tests above.
function await_import() {
  // eslint-disable-next-line
  return chatsModule;
}

describe('buildInventory', () => {
  const board = { available: true, dbPath: 'b', claims: new Map(), fileLocks: new Map(), issues: [] };
  const chatAudit = { available: true, dbPath: 'k', byDirectory: new Map(), total: 0 };

  it('emits a document with counts that agree with the records it contains', () => {
    const inv = buildInventory({
      branchOnlyRefs: [
        { name: 'ancestor', category: 'ancestor', isAncestor: true, cherryPlusCount: null },
        { name: 'unmatched', category: 'unmatched-patches', isAncestor: false, cherryPlusCount: 2 },
        { name: 'zero-cherry', category: 'zero-cherry-patches', isAncestor: false, cherryPlusCount: 0 },
        { name: 'unknown', category: 'unknown', isAncestor: null, cherryPlusCount: null },
      ],
      worktrees: [
        wt({ name: 'a', ahead: 0, mergedIntoBase: true }),
        wt({ name: 'b', ahead: 2, mergedIntoBase: false, workingTree: { modified: 1, untracked: 0, paths: [] } }),
        wt({ name: 'main', isPrimary: true, ahead: 0, mergedIntoBase: true }),
      ],
      root: '/repo',
      base: 'main',
      mainHead: 'deadbeef',
      board,
      chatAudit,
      nowMs: NOW,
    });

    expect(inv.schemaVersion).toBe(SCHEMA_VERSION);
    expect(inv.worktrees).toHaveLength(3);
    expect(inv.totals.worktrees).toBe(3);
    // The counts must be derived from the records, not maintained by hand.
    const summed = Object.values(inv.totals.byStatus).reduce((a, b) => a + b, 0);
    expect(summed).toBe(3);
    const byRec = inv.totals.byRecommendation;
    expect(Object.values(byRec).reduce((a, b) => a + b, 0)).toBe(3);
    expect(inv.totals.prunable).toBe(inv.worktrees.filter((w) => w.prunable).length);
    const branchOnlyCategoryTotal =
      inv.totals.branchOnlyAncestor +
      inv.totals.branchOnlyUnmatchedPatches +
      inv.totals.branchOnlyZeroCherryPatches +
      inv.totals.branchOnlyUnknown;
    expect(branchOnlyCategoryTotal).toBe(inv.totals.branchOnlyRefs);
    expect(formatSummary(inv)).toContain('1 ancestor · 1 unknown');
  });

  it('serializes board run IDs under the current inventory schema', () => {
    const worktree = wt();
    const inv = buildInventory({
      worktrees: [worktree],
      root: '/repo',
      base: 'main',
      mainHead: 'deadbeef',
      board: {
        ...board,
        agents: new Map([
          [
            worktree.path,
            [
              {
                agentId: 'feat/example',
                branch: 'feat/example',
                firstKiloRunId: 'run-id',
                lastSeenMs: NOW,
                live: true,
              },
            ],
          ],
        ]),
      },
      chatAudit,
      nowMs: NOW,
    });
    const serialized = JSON.parse(JSON.stringify(inv));

    expect(serialized.schemaVersion).toBe(8);
    expect(serialized.worktrees[0].board.agents[0].firstKiloRunId).toBe('run-id');
    expect(serialized.worktrees[0].board.agents[0]).not.toHaveProperty('firstSessionId');
  });

  it('publishes the exact-base merge proof needed by the guarded disposer', () => {
    const inv = buildInventory({
      worktrees: [
        wt({
          ahead: 2,
          mergedIntoBase: false,
          patchEquivalence: PATCH_EQUIVALENCE.UNMERGED,
          merge: { conflict: false },
          mergeResultMatchesBase: true,
        }),
      ],
      root: '/repo',
      base: 'main',
      mainHead: 'fixture-main-head',
      board,
      chatAudit,
      nowMs: NOW,
    });

    expect(inv.worktrees[0]).toMatchObject({
      mergeResultMatchesBase: true,
      action: ACTION.DISPOSE,
      prunable: true,
    });
  });

  it('sorts the highest-risk worktree first, so the list opens with what is at risk', () => {
    const inv = buildInventory({
      worktrees: [
        wt({ name: 'safe', ahead: 0, mergedIntoBase: true }),
        wt({ name: 'risky', ahead: 0, mergedIntoBase: true, workingTree: { modified: 4, untracked: 0, paths: [] } }),
      ],
      root: '/repo',
      base: 'main',
      mainHead: 'deadbeef',
      board,
      chatAudit,
      nowMs: NOW,
    });
    expect(inv.worktrees[0].name).toBe('risky');
  });

  it('keeps every record addressable by name and unique', () => {
    const inv = buildInventory({
      worktrees: [wt({ name: 'x' }), wt({ name: 'x', path: '/repo/.kilo/worktrees/x2' })],
      root: '/repo',
      base: 'main',
      mainHead: 'deadbeef',
      board,
      chatAudit,
      nowMs: NOW,
    });
    const keys = inv.worktrees.map((w) => `${w.name}:${w.absolutePath}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('surfaces unfinished and dead chats as separate arrays on the worktree', () => {
    const byDirectory = new Map([
      [
        '/repo/.kilo/worktrees/example',
        [
          {
            id: 's1',
            title: 'stuck',
            state: 'abandoned-midflight',
            idleMs: 1000,
            reasons: [],
            toolErrors: 3,
            creditsFailures: 0,
            timeUpdated: NOW - 1,
          },
          {
            id: 's2',
            title: 'dead',
            state: 'rejected-credits',
            idleMs: 2000,
            reasons: [],
            toolErrors: 1,
            creditsFailures: 1,
            timeUpdated: NOW - 2,
          },
          {
            id: 's3',
            title: 'done',
            state: 'finished',
            idleMs: 3000,
            reasons: [],
            toolErrors: 0,
            creditsFailures: 0,
            timeUpdated: NOW - 3,
          },
        ],
      ],
    ]);
    const inv = buildInventory({
      worktrees: [wt()],
      root: '/repo',
      base: 'main',
      mainHead: 'deadbeef',
      board,
      chatAudit: { ...chatAudit, byDirectory },
      nowMs: NOW,
    });
    const w = inv.worktrees[0];
    expect(w.chats.count).toBe(3);
    expect(w.chats.unfinished.map((c) => c.id)).toEqual(['s1', 's2']);
    expect(w.chats.dead.map((c) => c.id)).toEqual(['s2']);
    expect(w.chats.chatIds).toEqual(['s1', 's2', 's3']);
  });

  it('records a null summary rather than inventing one', () => {
    const inv = buildInventory({
      worktrees: [wt({ name: 'not-in-curated' })],
      root: '/repo',
      base: 'main',
      mainHead: 'deadbeef',
      board,
      chatAudit,
      nowMs: NOW,
    });
    expect(inv.worktrees[0].summary).toBeNull();
    expect(inv.worktrees[0].summarySource).toBe('none');
    expect(inv.totals.withoutSummary).toBe(1);
  });
});

describe('the headline lists and totals', () => {
  const board = {
    available: true,
    dbPath: 'b',
    claims: new Map(),
    fileLocks: new Map(),
    agents: new Map(),
    issues: [],
  };
  const emptyChats = { available: true, dbPath: 'k', byDirectory: new Map(), total: 0, newestSessionAt: 0 };

  /** A spread covering every action, so each list has a known membership. */
  const worktrees = [
    wt({ name: 'landable', ahead: 2, mergedIntoBase: false, merge: { conflict: false } }),
    wt({ name: 'conflicting', ahead: 1, mergedIntoBase: false, merge: { conflict: true, files: ['a.ts'] } }),
    wt({ name: 'uncommitted', ahead: 0, mergedIntoBase: true, workingTree: { modified: 2, untracked: 0, paths: [] } }),
    wt({ name: 'disposable', ahead: 0, mergedIntoBase: true }),
    wt({ name: 'primary', isPrimary: true, ahead: 0, mergedIntoBase: true }),
  ];

  const build = () =>
    buildInventory({
      worktrees,
      root: '/repo',
      base: 'main',
      mainHead: 'deadbeef',
      board,
      chatAudit: emptyChats,
      nowMs: NOW,
    });

  it('puts every record in exactly the list its action names', () => {
    const inv = build();
    for (const action of [ACTION.LAND, ACTION.DISPOSE, ACTION.AT_RISK, ACTION.LEGACY]) {
      const expected = worktrees
        .map((w) => w.name)
        .filter((n) => inv.worktrees.find((r) => r.name === n).action === action);
      const actual =
        inv[
          action === ACTION.LAND
            ? 'readyToLand'
            : action === ACTION.DISPOSE
              ? 'disposalCandidates'
              : action === ACTION.AT_RISK
                ? 'atRisk'
                : 'legacy'
        ];
      expect(actual, `list for ${action}`).toEqual(expected);
    }
  });

  it('lists a legacy worktree under legacy and under nothing else', () => {
    // A legacy record is disposable AND worth keeping, and one `action` field can
    // only say one of those. `disposalCandidates` must therefore NOT hold it —
    // `npm run dispose` reads that list, and an operator reading it would delete
    // the ref that is the entire reason the status exists.
    const inv = buildInventory({
      worktrees: [wt({ name: 'old-branch', ahead: 0, mergedIntoBase: true })],
      root: '/repo',
      base: 'main',
      mainHead: 'deadbeef',
      board,
      chatAudit: emptyChats,
      nowMs: NOW,
      curatedOf: (name) =>
        name === 'old-branch'
          ? { legacy: true, summary: 'kept for the off chance', note: 'why it is kept' }
          : undefined,
    });
    expect(inv.legacy).toEqual(['old-branch']);
    expect(inv.disposalCandidates).toEqual([]);
    expect(inv.atRisk).toEqual([]);
    expect(inv.readyToLand).toEqual([]);
    expect(inv.totals.legacy).toBe(1);
  });

  it('recomputes every total from the records it contains', () => {
    const inv = build();
    const t = inv.totals;
    const n = inv.worktrees.length;
    expect(t.worktrees).toBe(n);
    expect(t.readyToLand).toBe(inv.readyToLand.length);
    expect(t.disposalCandidates).toBe(inv.disposalCandidates.length);
    expect(t.atRisk).toBe(inv.atRisk.length);
    expect(t.prunable).toBe(inv.worktrees.filter((w) => w.prunable).length);
    expect(t.salvage).toBe(inv.worktrees.filter((w) => w.recommendation === 'salvage').length);
    expect(t.inUse).toBe(inv.worktrees.filter((w) => w.recommendation === 'in-use').length);
    expect(t.holdingUncommittedWork).toBe(inv.worktrees.filter((w) => w.dirty + w.untracked > 0).length);
    expect(t.withoutSummary).toBe(inv.worktrees.filter((w) => !w.summary).length);
    expect(Object.values(t.byAction).reduce((a, b) => a + b, 0)).toBe(n);
    expect(Object.values(t.byRecommendation).reduce((a, b) => a + b, 0)).toBe(n);
    expect(Object.values(t.byStatus).reduce((a, b) => a + b, 0)).toBe(n);
  });

  it('counts prunable and dispose identically, because dispose IS prunable', () => {
    // `action: dispose` is read from the `prunable` expression rather than
    // restated, so the two cannot drift. Assert the equivalence anyway, over
    // every shape that reaches either value.
    const shapes = [
      wt({ name: 'a', ahead: 0, mergedIntoBase: true }),
      wt({ name: 'b', ahead: 0, mergedIntoBase: false, merge: { conflict: false } }),
      wt({ name: 'c', ahead: 0, mergedIntoBase: true, workingTree: { modified: 1, untracked: 0, paths: [] } }),
      wt({ name: 'd', isPrimary: true, ahead: 0, mergedIntoBase: true }),
      wt({ name: 'e', ahead: 3, mergedIntoBase: false, merge: { conflict: true } }),
      wt({ name: 'f', detached: true, ahead: 0, mergedIntoBase: true }),
    ];
    for (const s of shapes) {
      const v = classify(s, {
        chatSummary: { count: 0, lastActivity: null },
        chatSessions: [],
        curated: null,
        nowMs: NOW,
      });
      expect(v.action === ACTION.DISPOSE, `${s.name}: action dispose`).toBe(v.prunable);
    }
  });

  it('never calls a DETACHED worktree ready to land, even with a clean merge', () => {
    // Detached means there is no branch identity, so "merges cleanly" is a
    // statement about HEAD with nothing to attach it to. Verified against a
    // real detached worktree: it is `unreadable` -> `undecided`.
    const v = classify(wt({ detached: true, ahead: 3, mergedIntoBase: false, merge: { conflict: false } }), {
      chatSummary: noChats,
      chatSessions: noSessions,
      curated: null,
      nowMs: NOW,
    });
    expect(v.action).not.toBe(ACTION.LAND);
    expect(v.status).toBe(STATUS.UNREADABLE);
    expect(v.prunable).toBe(false);
  });

  it('does not offer a curated mustNotPrune worktree as land', () => {
    // `fix-spray-cr` was filed under READY TO LAND while its own curated note
    // called the colour-replacement work "the salvage target".
    const v = classify(wt({ ahead: 4, mergedIntoBase: false, merge: { conflict: false } }), {
      chatSummary: noChats,
      chatSessions: noSessions,
      curated: { mustNotPrune: true, note: 'the salvage target' },
      nowMs: NOW,
    });
    expect(v.action).toBe(ACTION.AT_RISK);
    expect(v.reasons.join(' ')).toContain('curated finding');
  });

  it('reports whether the merge was actually checked', () => {
    // `mergeConflict: null` alone is ambiguous between "not checked" and
    // "checked and could not answer".
    const inv = build();
    const landable = inv.worktrees.find((w) => w.name === 'landable');
    expect(landable.mergeChecked).toBe(true);
    expect(landable.mergeConflict).toBe(false);
    expect(landable.mergeConflictFiles).toEqual([]);
  });
});

describe('the transcript read audit', () => {
  // Resolved from cwd, not `import.meta.url`: under the root jsdom project
  // `import.meta.url` is an http URL and `fileURLToPath` throws on it.
  const dataPath = resolve(process.cwd(), 'scripts/lib/worktree-inventory/chat-audit.data.json');

  it('loads the real audit and stamps when it was taken', () => {
    const a = loadChatAudit(dataPath);
    expect(a.available).toBe(true);
    expect(a.records.length).toBeGreaterThan(50);
    // Without `asOf` a stale "on no ref" reads as a current fact, which is the
    // one mistake this exercise exists to prevent.
    expect(a.asOf).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(a.windowHours).toBeGreaterThan(0);
  });

  it('is stamped in the PAST, never the future', () => {
    // A hand-typed stamp was wrong once already: local 23:20 written with a "Z"
    // suffix, which put it 91 minutes ahead. Every consumer that computes
    // `now - asOf` then concludes the audit is FRESH, so a future stamp defeats
    // the only guard the file has.
    expect(Date.parse(loadChatAudit(dataPath).asOf)).toBeLessThanOrEqual(Date.now());
  });

  it('names every record that is really a top-level session, with nothing invented', () => {
    // The falsifiable part of "all 105 sessions were read". Exact window
    // membership is NOT reproducible — `time_updated` keeps moving on a live
    // session — so this pins what is actually checkable: every id exists, is
    // top-level, and falls after the documented window start. The session DB is
    // deliberately bounded to MAX_SESSION_DB_WINDOW_MS, so an older hand-read
    // audit is historical evidence rather than a claim that those ids remain
    // queryable today.
    const a = loadChatAudit(dataPath);
    const auditAge = Date.now() - Date.parse(a.asOf);
    if (auditAge > MAX_SESSION_DB_WINDOW_MS) {
      expect(auditAge, 'the hand-read audit is outside the session DB retention window').toBeGreaterThan(
        MAX_SESSION_DB_WINDOW_MS
      );
      return;
    }
    const startMs = Date.parse(a.windowStart);
    let db;
    try {
      db = new DatabaseSync(resolve(process.env.HOME, '.local/share/kilo/kilo.db'), { readOnly: true });
    } catch {
      return; // no session database on this machine
    }
    try {
      const rows = db
        .prepare(
          `SELECT id, parent_id, time_updated FROM session
            WHERE id IN (${a.records.map(() => '?').join(',')})`
        )
        .all(...a.records.map((r) => r.id));
      expect(rows.length, 'a record names a session that does not exist').toBe(a.records.length);
      for (const row of rows) {
        expect(row.parent_id, `${row.id} is a SUBAGENT, not a top-level session`).toBeNull();
        expect(row.time_updated).toBeGreaterThanOrEqual(startMs);
      }
    } finally {
      db.close();
    }
  });

  it('keeps `sessions` in step with `records.length`', () => {
    // A top-level count the loader never reads and nothing kept in sync.
    const raw = JSON.parse(readFileSync(dataPath, 'utf8'));
    expect(raw.sessions).toBe(raw.records.length);
    expect(raw.records.length).toBe(loadChatAudit(dataPath).records.length);
  });

  it('carries only verdicts about sessions, never their contents', () => {
    // A transcript body in this file would grow without bound and would leak
    // whatever was said in it.
    const a = loadChatAudit(dataPath);
    for (const r of a.records) {
      expect(Object.keys(r).sort()).toEqual(
        [
          'commitsAheadOfMain',
          'deadSubagents',
          'directory',
          'id',
          'modifiedFiles',
          'note',
          'readRisk',
          'readState',
          'toolErrors',
          'untrackedFiles',
          'worktreeGone',
        ].sort()
      );
    }
  });

  it('uses only the states it documents', () => {
    const known = new Set(Object.values(READ_STATE));
    for (const r of loadChatAudit(dataPath).records) {
      expect(known.has(r.readState), `unknown read state ${r.readState}`).toBe(true);
    }
  });

  it('treats every state except finished as something to go and look at', () => {
    expect(isReadUnfinished(READ_STATE.FINISHED)).toBe(false);
    for (const s of [
      READ_STATE.STRUGGLING,
      READ_STATE.BLOCKED,
      READ_STATE.ABANDONED,
      READ_STATE.FAILED,
      READ_STATE.UNKNOWN,
    ]) {
      expect(isReadUnfinished(s), `${s} should be unfinished`).toBe(true);
    }
  });

  it('computes workOnNoRef from the same rule the file describes', () => {
    // untracked, OR modified with 0 ahead. Ahead>0 means a commit holds it.
    expect(auditVerdict({ id: 'a', untrackedFiles: 1, modifiedFiles: 0, commitsAheadOfMain: 0 }).workOnNoRef).toBe(
      true
    );
    expect(auditVerdict({ id: 'b', untrackedFiles: 0, modifiedFiles: 3, commitsAheadOfMain: 0 }).workOnNoRef).toBe(
      true
    );
    expect(auditVerdict({ id: 'c', untrackedFiles: 0, modifiedFiles: 3, commitsAheadOfMain: 1 }).workOnNoRef).toBe(
      false
    );
    expect(auditVerdict({ id: 'd', untrackedFiles: 0, modifiedFiles: 0, commitsAheadOfMain: 0 }).workOnNoRef).toBe(
      false
    );
  });

  it('passes the worktree-gone signal through, which no heuristic can produce', () => {
    const v = auditVerdict(
      { id: 'e', untrackedFiles: 0, modifiedFiles: 0, commitsAheadOfMain: 0 },
      { worktreeGone: true }
    );
    expect(v.worktreeGone).toBe(true);
  });

  it('emits the deleted-worktree case, which the per-worktree loop cannot reach', () => {
    // It was previously a field on the worktree record, where it was
    // structurally always false: the loop only visits sessions whose directory
    // still exists, so every worktreeGone session was unreachable and two of
    // the three lost-work findings were in no output at all.
    const board = {
      available: true,
      dbPath: 'b',
      claims: new Map(),
      fileLocks: new Map(),
      agents: new Map(),
      issues: [],
    };
    const goneRecord = {
      id: 's9',
      directory: 'vanished',
      readState: 'finished',
      readRisk: 'high',
      note: 'its worktree was deleted',
      worktreeGone: true,
      untrackedFiles: null,
      modifiedFiles: null,
      commitsAheadOfMain: null,
      deadSubagents: 0,
      toolErrors: 0,
    };
    const inv = buildInventory({
      worktrees: [wt()],
      root: '/repo',
      base: 'main',
      mainHead: 'deadbeef',
      board,
      chatAudit: { available: true, dbPath: 'k', byDirectory: new Map(), total: 0, newestSessionAt: 0 },
      readAudit: {
        available: true,
        asOf: '2026-01-01T00:00:00Z',
        windowHours: 30,
        records: [goneRecord],
        byId: new Map(),
      },
      nowMs: NOW,
    });
    expect(inv.readLostWorktree.map((r) => r.id)).toEqual(['s9']);
    expect(inv.readLostWorktreeHighRisk).toBe(1);
    expect(JSON.stringify(inv)).toContain('vanished');
    // And it must not be on a worktree record, where it is a constant.
    expect(JSON.stringify(inv.worktrees)).not.toContain('worktreeGone');
  });

  it('re-checks a read-derived no-ref claim against the live tree', () => {
    // Every entry said "on no ref" at asOf and had committed within the hour.
    // Repeating the claim un-cross-checked prints a stale fact beside a
    // contradicting `dirty=0` for the same worktree.
    const board = {
      available: true,
      dbPath: 'b',
      claims: new Map(),
      fileLocks: new Map(),
      agents: new Map(),
      issues: [],
    };
    const rec = {
      id: 's1',
      directory: 'w',
      readState: 'finished',
      readRisk: 'medium',
      note: null,
      worktreeGone: false,
      untrackedFiles: 0,
      modifiedFiles: 11,
      commitsAheadOfMain: 0,
      deadSubagents: 0,
      toolErrors: 0,
    };
    // `w` is the fixture's worktree name, so live state is available.
    const inv = buildInventory({
      worktrees: [wt({ name: 'w', ahead: 1, mergedIntoBase: false })],
      root: '/repo',
      base: 'main',
      mainHead: 'deadbeef',
      board,
      chatAudit: { available: true, dbPath: 'k', byDirectory: new Map(), total: 0, newestSessionAt: 0 },
      readAudit: {
        available: true,
        asOf: '2026-01-01T00:00:00Z',
        windowHours: 30,
        records: [rec],
        byId: new Map([['s1', rec]]),
      },
      nowMs: NOW,
    });
    expect(inv.workOnNoRef[0].stillOnNoRef).toBe(false);
    expect(inv.workOnNoRef[0].liveDirty).toBe(0);
    expect(inv.workOnNoRef[0].asOf).toBe('2026-01-01T00:00:00Z');
  });

  it('reports a corrupt audit file differently from a missing one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wtinv-bad-'));
    const bad = join(dir, 'chat-audit.data.json');
    writeFileSync(bad, '{ "asOf": "2026-01-01T00:00:00Z", "records": [ TRUNCATED');
    try {
      const a = loadChatAudit(bad);
      expect(a.available).toBe(false);
      // The bug: one bad hand-edit used to report "not found", so the entire
      // safety signal vanished while claiming it had never been there.
      expect(a.corrupt).toBe(true);
      expect(a.reason).toMatch(/unreadable/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('degrades to an empty audit rather than refusing to generate', () => {
    const a = loadChatAudit('/nonexistent/chat-audit.data.json');
    expect(a.available).toBe(false);
    expect(a.records).toEqual([]);
    expect(a.asOf).toBeNull();
  });
});

describe('the read and computed chat views together', () => {
  it('emits both, and never reconciles them', () => {
    // The whole value is that they disagree sometimes. A computed "finished"
    // beside a read "struggling" is the finding, not a bug to smooth over.
    const board = {
      available: true,
      dbPath: 'b',
      claims: new Map(),
      fileLocks: new Map(),
      agents: new Map(),
      issues: [],
    };
    const byDirectory = new Map([
      [
        '/repo/.kilo/worktrees/example',
        [
          {
            id: 's1',
            state: 'finished',
            idleMs: 9e9,
            subagentCount: 0,
            timeUpdated: NOW - 9e9,
            toolErrors: 0,
            creditsFailures: 0,
            lastTurnReason: 'stop',
          },
        ],
      ],
    ]);
    const readAudit = {
      available: true,
      asOf: '2026-01-01T00:00:00Z',
      windowHours: 30,
      records: [
        {
          id: 's1',
          directory: 'example',
          readState: 'struggling',
          readRisk: 'high',
          note: 'never committed',
          worktreeGone: false,
          untrackedFiles: 0,
          modifiedFiles: 4,
          commitsAheadOfMain: 0,
          deadSubagents: 0,
          toolErrors: 0,
        },
      ],
      byId: new Map([
        [
          's1',
          {
            id: 's1',
            directory: 'example',
            readState: 'struggling',
            readRisk: 'high',
            note: 'never committed',
            worktreeGone: false,
            untrackedFiles: 0,
            modifiedFiles: 4,
            commitsAheadOfMain: 0,
            deadSubagents: 0,
            toolErrors: 0,
          },
        ],
      ]),
    };
    const inv = buildInventory({
      worktrees: [wt({ ahead: 0, mergedIntoBase: true, workingTree: { modified: 4, untracked: 0, paths: [] } })],
      root: '/repo',
      base: 'main',
      mainHead: 'deadbeef',
      board,
      chatAudit: { available: true, dbPath: 'k', byDirectory, total: 1, newestSessionAt: NOW - 9e9 },
      readAudit,
      nowMs: NOW,
    });
    const w = inv.worktrees[0];
    expect(w.chats.byState.finished).toBe(1);
    expect(w.read[0].readState).toBe('struggling');
    expect(w.read[0].workOnNoRef).toBe(true);
    expect(inv.readUnfinished.map((r) => r.id)).toEqual(['s1']);
    expect(inv.dataSources.readAudit.asOf).toBe('2026-01-01T00:00:00Z');
  });
});

describe('the curated table', () => {
  // WHY THERE IS NO "EVERY WORKTREE HAS AN ENTRY" RULE HERE
  // ---------------------------------------------------------
  // There was one, and it was the recurring red. It demanded a curated entry for
  // every live in-repo worktree holding work — which is what an in-flight task
  // looks like for the whole of its life, from an agent's first edit to its
  // merge — so it was red from the first minute of every task, in every OTHER
  // checkout too, because the list it read is the repository's and not the
  // caller's. Narrowing it from "exists" to "holds work" moved the red from the
  // first minute of a task to every minute of it. The table was re-derived by
  // hand four times in one session for exactly that reason.
  //
  // It could not be fixed by data entry, because it compares a COMMITTED file
  // against LIVE machine state. Nothing an agent can do at session end makes the
  // table agree with a fleet that keeps moving, and the entry it would have to
  // write is prose about work that has not happened yet. Measured while this was
  // being fixed: 160 curated keys against 102 live in-repo worktrees, 26 of
  // which had no entry and 8 of those holding work on no ref. The table was an
  // accumulating log of past tasks, not an index of the present one.
  //
  // So the rule is the RISK, not the existence, and it is asserted where the risk
  // is derived: `describe('work git cannot see: derived from the worktrees,
  // never curated')` below pins it over the real repository with the curated
  // entry REMOVED — the state most of those worktrees are actually in — and pins
  // that only the explicit safety fields (`mustNotPrune` and `legacy`) can move a verdict.
  //
  // What is left for a human is a judgement git cannot make about a tree it
  // already calls disposable, and that is `mustNotPrune` on a clean merged
  // branch. No entry sets it today.

  it('gives every entry a summary, because the inventory is read as prose', () => {
    for (const [name, entry] of Object.entries(CURATED)) {
      expect(typeof entry.summary, `${name} has no summary`).toBe('string');
      expect(entry.summary.length, `${name} has an empty summary`).toBeGreaterThan(20);
    }
  });

  it('contains no bare count in any summary, because a number in prose goes stale silently', () => {
    // Seven entries asserted counts ("32 paths uncommitted", "12 commits
    // behind", "four files and a new test"). Every one was wrong within hours
    // and nothing could catch it, because prose is not checkable. The
    // generated record already carries dirty/untracked/ahead/behind.
    const offenders = [];
    for (const [name, entry] of Object.entries(CURATED)) {
      for (const field of ['summary', 'note']) {
        const text = entry[field];
        if (!text) continue;
        // A number that counts files, commits or paths. Years, part numbers and
        // commit shas are not what this is about — and ZERO is not, because
        // "0 ahead of main" is the invariant this whole tool exists to refuse
        // to read as safety. It is a structural fact of a merged branch, not a
        // measurement that drifts.
        const m = /\b(\d+)\s+(path|file|commit|spec|dirty|untracked|behind|ahead)/i.exec(text);
        if (m && Number(m[1]) > 0) offenders.push(`${name}.${field}: "${m[0]}"`);
      }
    }
    expect(
      offenders,
      `curated prose contains counts that will drift: ${offenders.join('; ')}. ` +
        'Describe what is there; read dirty/untracked/ahead/behind from the record.'
    ).toEqual([]);
  });

  it('agrees with git about every `landed: true` claim, so the two cannot contradict', () => {
    // `landed` is a curator's assertion. It was previously read by nothing, so
    // a worktree could claim it was landed while git reported the opposite and
    // no test objected.
    const cwd = process.cwd();
    const live = listWorktrees(cwd);
    const claimed = Object.entries(CURATED)
      .filter(([, e]) => e.landed === true)
      .map(([n]) => n);

    expect(claimed.length).toBeGreaterThan(0);

    const contradictions = [];
    for (const name of claimed) {
      const w = live.find((x) => x.name === name);
      if (!w) continue; // the worktree is gone; nothing to contradict
      if (!__testables.isMergedInto(w.path, 'main')) {
        contradictions.push(`${name}: curated says landed, git says the branch is not on main`);
      }
      if (w.branch === '(detached)') {
        contradictions.push(`${name}: curated says landed, but the worktree is detached`);
      }
    }
    expect(contradictions, contradictions.join('\n')).toEqual([]);
  });

  it('marks no detached worktree as landed', () => {
    for (const [name, entry] of Object.entries(CURATED)) {
      if (entry.landed) {
        const w = listWorktrees(process.cwd()).find((x) => x.name === name);
        if (w) expect(w.branch, `${name} claims landed but is detached`).not.toBe('(detached)');
      }
    }
  });

  it('gives every `legacy` entry a note, because the reason IS the entry', () => {
    // `legacy` is the only field here that authorises deleting a directory while
    // promising the branch survives, and what it promises is a claim about the
    // future: this branch, kept for this reason, worth revisiting if that happens.
    // An entry carrying only `legacy: true` asserts an indefinite hold on a ref
    // and gives a later reader no way to tell a decision from a leftover — which
    // is the failure mode the `landed` assertion exists to prevent.
    const silent = Object.entries(CURATED)
      .filter(([, e]) => e.legacy === true && !(typeof e.note === 'string' && e.note.trim().length > 20))
      .map(([n]) => n);
    expect(
      silent,
      `these entries mark a branch legacy with no note saying why it is kept: ${silent.join(', ')}`
    ).toEqual([]);
  });

  it('marks no dirty worktree legacy, because the directory is the only copy', () => {
    // The same condition `classify` enforces, asserted over the REAL table rather
    // than over the shape `classify` is handed. A unit test proves the branch in
    // `classify`; this proves no entry in `curated.mjs` relies on the branch not
    // existing — a dirty legacy worktree would be at-risk, so an entry could hold
    // the flag and get the wrong answer without anything here noticing.
    const live = listWorktrees(process.cwd());
    const dirty = Object.entries(CURATED)
      .filter(([name]) => CURATED[name].legacy === true)
      .map(([name]) => name)
      .filter((name) => {
        const w = live.find((x) => x.name === name);
        if (!w) return false;
        const workingTree = __testables.workingTreeState(w.path);
        expect(workingTree.statusError, `${name}: git status must be readable`).toBeNull();
        return workingTree.modified + workingTree.untracked > 0;
      });
    expect(dirty, `these entries are legacy but their worktree holds uncommitted work: ${dirty.join(', ')}`).toEqual(
      []
    );
  });

  it('keeps the main worktree and this one out of the curated table on purpose', () => {
    // `ph` is described in AGENTS.md, not per-worktree, and this worktree is
    // this change's own scratch space.
    expect(CURATED.ph).toBeUndefined();
    expect(CURATED['worktree-inventory']).toBeUndefined();
  });

  it('requires a curated mustNotPrune entry to say WHY, because the flag alone is unfalsifiable', () => {
    // The flag is a human claim about a tree git already calls disposable, so it
    // is unfalsifiable by anything except prose. No entry sets it today — the
    // case it was written for is derived, in the describe block below — and this
    // rule is what the next entry that genuinely needs a veto has to satisfy.
    for (const [name, entry] of Object.entries(CURATED)) {
      if (entry.mustNotPrune) {
        expect(
          typeof entry.note === 'string' && entry.note.length > 30,
          `${name} sets mustNotPrune without a note explaining what would be lost`
        ).toBe(true);
      }
    }
  });

  it('never asks the table to protect a worktree whose protection is derived', () => {
    // What the flag used to cost. It was a name on a hand-written list, and the
    // list was re-derived by hand three times in one session: agents commit, so
    // the flag goes stale; agents dispose worktrees, so a name refers to nothing
    // and the guard fails on its own premise; agents create worktrees, so the
    // table has no entry for a worktree that is genuinely holding work on no
    // ref. It was stale in BOTH directions the last time it was read:
    // `skill-handoff-cites` was listed and its worktree was gone, while
    // `chat-damage-followup` and `layers-panel-spec` held uncommitted work on a
    // main commit and carried no flag at all.
    //
    // So the flag is not how this case is expressed any more. `classify` already
    // refuses to prune a working tree that holds anything, so a flag on a
    // worktree of this shape protected nothing while asserting a claim that went
    // out of date on its own. The rule itself is the describe block below; this
    // test is the tripwire against the flag coming back for it.
    const derived = protectionInventory()
      .worktrees.filter((r) => r.inRepo && holdsWorkGitCannotSee(r))
      .map((r) => r.name)
      .sort();
    expect(derived).toEqual(['inventory-fixture-dirty-merged', 'ph']);
    const flagged = derived.filter((name) => CURATED[name]?.mustNotPrune);
    expect(
      flagged,
      `these entries hold work git cannot see and are flagged mustNotPrune: ${flagged.join(', ')}. ` +
        'The generator derives that protection, so the flag is a claim that goes stale the moment the ' +
        'owner commits — delete the field and keep the note.'
    ).toEqual([]);
  });

  it('declares no key twice, because a duplicate key silently discards a curation change', () => {
    // Five keys were declared twice: a rich entry written deliberately near the
    // top, and a terse one-liner appended near the bottom. `Object.keys()`
    // cannot see the first — a JS object literal is last-wins, so the detailed
    // summary and its `note` were unreachable dead code, and every test that
    // checked the table still passed because the entry EXISTED. A committed
    // curation change was a no-op.
    //
    // So this reads the SOURCE rather than the imported object: the duplicate
    // exists only in the text. `readCuratedKeys` is the reader, and it fails
    // CLOSED — anything at the entry indentation it does not positively
    // recognise is reported as unreadable rather than skipped, because a reader
    // that skips what it does not understand reports green on a file it could
    // not see. That was the defect in the first version of this test, whose
    // regex matched exactly one quote style at exactly one indentation: a
    // duplicate in double quotes, a duplicate at a deeper indent, and a computed
    // key or a spread all slipped past it, while a key-shaped line in a `//`
    // comment — which is what you write after "removed the terse declarations" —
    // failed it.
    const { keys, unreadable } = readCuratedKeys(readFileSync(CURATED_PATH, 'utf8'));

    // The reader must have understood the file. This is the assertion that turns
    // a parse failure from silence into a failure, and it comes FIRST so a green
    // run can never mean "the regex matched nothing".
    expect(
      unreadable,
      `curated.mjs contains declarations this reader does not understand, so the duplicate-key ` +
        `check cannot see the file and would report green on it: ${unreadable.join('; ')}. A ` +
        `computed key, a spread, a shorthand property or a method at an entry's indentation are ` +
        `all shapes a duplicate can hide inside — teach the reader this one, or write the entry ` +
        `as a plain key.`
    ).toEqual([]);

    const seen = new Set();
    const duplicates = [];
    for (const name of keys) {
      if (seen.has(name)) duplicates.push(`'${name}'`);
      else seen.add(name);
    }

    expect(
      duplicates,
      `curated.mjs declares these keys more than once, so the last declaration silently ` +
        `replaces the first and the earlier curation is dead code: ${duplicates.join('; ')}. ` +
        'Object.keys() cannot see this — the check has to read the source.'
    ).toEqual([]);

    // The parse must find exactly the keys the imported object has, and as MANY
    // of them. The set comparison alone is what let four silent shapes through:
    // when the declaration the reader could not see was a key `Object.keys()`
    // already held, both sets stayed equal and the test passed. The duplicate
    // assertion above is named first and is the one that should fire for a
    // duplicate — a guard that reported "the parse is broken" about the very
    // defect it exists to name teaches the next agent to ignore it — so this
    // LENGTH comparison is a backstop for a reader that under-counted, not the
    // primary signal.
    expect([...new Set(keys)].sort()).toEqual([...Object.keys(CURATED)].sort());
    expect(keys.length, 'the reader saw fewer declarations than the object has keys').toBe(Object.keys(CURATED).length);
  });

  describe('the duplicate-key reader, proven against injected shapes', () => {
    const real = readFileSync(CURATED_PATH, 'utf8');
    // Inject at the start of a known entry, which is the same place the original
    // defect was: a declaration added near a declaration.
    //
    // Every injected block is BRACE-BALANCED and its comments are CLOSED. That
    // is not tidiness: the reader counts braces to find where the object literal
    // ends, so an unbalanced injection walks it out of the literal and it starts
    // reporting the code after it — which fails the case for the wrong reason,
    // exactly as a guard that fires for the wrong reason teaches people to
    // ignore it.
    const inject = (...lines) => real.replace(/^  'e2e-shell': \{$/m, `  'e2e-shell': {\n${lines.join('\n')}`);
    const entry = (head) => [head, "    summary: 'injected.',", '  },'];

    const DUPLICATE_CASES = [
      ['the same quoting and indent as every other entry', entry("  'e2e-shell': {")],
      ['double quotes', entry('  "e2e-shell": {')],
      ['four-space indentation', entry("    'e2e-shell': {")],
      ['eight-space indentation', entry("        'e2e-shell': {")],
      ['a template-literal key', entry('  `e2e-shell`: {')],
      ['no space before the colon', entry("  'e2e-shell':{")],
      ['spaces around the colon', entry("  'e2e-shell'   :   {")],
      ['a trailing comment on the same line', entry("  'e2e-shell': { // and this is not it")],
    ];

    for (const [what, lines] of DUPLICATE_CASES) {
      it(`sees a duplicate declared with ${what}`, () => {
        const { keys, unreadable } = readCuratedKeys(inject(...lines));
        expect(unreadable).toEqual([]);
        expect(count(keys, 'e2e-shell')).toBe(2);
      });
    }

    it('sees the declaration behind a trailing comment, because the comment is not the line', () => {
      // The complement of the comment cases below: stripping `// this is not it`
      // must not also throw away the `e2e-shell` in front of it. The comment
      // is discarded and the declaration survives, so this IS a duplicate.
      const { keys, unreadable } = readCuratedKeys(inject("  'e2e-shell': {", "    summary: 'injected.',", '  },'));
      expect(unreadable).toEqual([]);
      expect(count(keys, 'e2e-shell')).toBe(2);
    });

    for (const [what, lines] of DUPLICATE_CASES) {
      it(`sees a duplicate declared with ${what}`, () => {
        const { keys, unreadable } = readCuratedKeys(inject(...lines));
        expect(unreadable).toEqual([]);
        expect(count(keys, 'e2e-shell')).toBe(2);
      });
    }

    it('reads an entry declared with a bare identifier key', () => {
      // `e2eShell` is a legal identifier and `e2e-shell` is not, so this cannot
      // duplicate anything — it is here to prove the identifier form is still
      // recognised rather than reported as unreadable.
      const { keys, unreadable } = readCuratedKeys(inject(...entry('  e2eShell: {')));
      expect(keys).toContain('e2eShell');
      expect(unreadable).toEqual([]);
    });

    // [what to call it, the injected lines, a token the failure message must quote]
    const UNREADABLE_CASES = [
      ['a computed key', entry("  ['e2e-shell']: {"), "['e2e-shell']"],
      ['a computed key built by a template', entry('  [`e2e-shell`]: {'), '[`e2e-shell`]'],
      ['a spread of an object literal', ["  ...{ 'e2e-shell': { summary: 'injected.' } },", '  },'], '...{'],
      ['a property shorthand', ['  e2eShell,'], 'e2eShell,'],
      ['a method', entry('  e2eShell() {'), 'e2eShell()'],
      ['a getter', entry('  get e2eShell() {'), 'get e2eShell()'],
      ['a name that is not a legal identifier', entry('  e2e-shell: {'), 'e2e-shell:'],
    ];

    for (const [what, lines, token] of UNREADABLE_CASES) {
      it(`refuses to guess at ${what}, rather than skipping it`, () => {
        const { unreadable } = readCuratedKeys(inject(...lines));
        expect(
          unreadable.length,
          `a reader that skipped this line would report green on a declaration it could not see`
        ).toBeGreaterThan(0);
        expect(unreadable.join('\\n')).toContain(token);
      });
    }

    // Each comment here must CLOSE. An unterminated `/*` legitimately swallows
    // the rest of the file, so a case built that way would pass for the wrong
    // reason — the reader would be right to see nothing.
    const COMMENT_CASES = [
      ['a line comment', ["  // 'e2e-shell': {"]],
      ['a single-line block comment', ["  /* 'e2e-shell': { */"]],
      ['a multi-line block comment', ['  /*', "   'e2e-shell': {", '  */']],
      ['a block comment holding a whole entry', ['  /*', "  'e2e-shell': {", '  },', '  */']],
    ];

    for (const [what, lines] of COMMENT_CASES) {
      it(`ignores a key-shaped line inside ${what}, because a comment is not a declaration`, () => {
        const { keys, unreadable } = readCuratedKeys(inject(...lines));
        expect(unreadable).toEqual([]);
        expect(count(keys, 'e2e-shell')).toBe(1);
      });
    }

    it('ignores a key-shaped string inside an entry’s own prose', () => {
      const { keys, unreadable } = readCuratedKeys(
        inject("    note: 'see also: e2e-shell: { for the responsive shell, and https://example.com/x',")
      );
      expect(count(keys, 'e2e-shell')).toBe(1);
      expect(unreadable).toEqual([]);
    });

    it('ignores a key-shaped line nested inside an entry', () => {
      const { keys, unreadable } = readCuratedKeys(inject("    issues: [{ ref: 'HANDOFF.md#1', title: 't' }],"));
      expect(keys).not.toContain('nested-thing');
      expect(unreadable).toEqual([]);
    });

    it('reads the real file, and reads every key in it', () => {
      const { keys, unreadable } = readCuratedKeys(real);
      expect(unreadable).toEqual([]);
      expect(new Set(keys)).toEqual(new Set(Object.keys(CURATED)));
      expect(keys.length).toBe(Object.keys(CURATED).length);
      expect(keys.length).toBeGreaterThan(50);
    });
  });

  it('gives every issue a ref and a title, because a ref with no title is unreadable', () => {
    for (const [name, entry] of Object.entries(CURATED)) {
      for (const issue of entry.issues ?? []) {
        expect(issue.ref, `${name} has an issue with no ref`).toBeTruthy();
        expect(issue.title, `${name} has an issue with no title`).toBeTruthy();
      }
    }
  });

  it('keeps imported P-level E2E references aligned with live ledger origins', () => {
    const parsed = parseHandoffDoc({
      file: 'e2e/OPEN_PROBLEMS.md',
      text: readFileSync(OPEN_PROBLEMS_PATH, 'utf8'),
    });
    expect(parsed.scope).toBe('e2e');

    // The importer owns this origin grammar and slug limit. Reuse it instead of
    // maintaining a second Markdown slugger that can drift from board imports.
    const liveOrigins = new Set(parsed.items.map(({ origin }) => `e2e/${origin}`));
    const references = Object.entries(CURATED).flatMap(([name, entry]) =>
      (entry.issues ?? [])
        .filter(({ ref }) => /^e2e\/OPEN_PROBLEMS\.md#p\d+-/i.test(ref))
        .map(({ ref }) => ({ name, ref }))
    );
    expect(references.length, 'the curated table should exercise E2E ledger origin validation').toBeGreaterThan(0);

    const stale = references.filter(({ ref }) => !liveOrigins.has(ref));
    expect(stale, stale.map(({ name, ref }) => `${name}: ${ref}`).join('\n')).toEqual([]);
  });
});

describe('work git cannot see: derived from the worktrees, never curated', () => {
  /**
   * A board and a chat audit with nothing in them, for a synthetic build.
   *
   * An in-use worktree is protected by liveness, so a guard that left liveness in
   * would pass for the wrong reason. Every assertion in this block is about what
   * git's own facts derive.
   */
  const silent = () => ({
    board: { available: false, dbPath: null, claims: new Map(), fileLocks: new Map(), agents: new Map(), issues: [] },
    chatAudit: { available: false, dbPath: null, byDirectory: new Map(), total: 0, newestSessionAt: 0 },
  });

  it('never offers a worktree that holds uncommitted work on no ref for disposal', () => {
    // These synthetic facts cover the dirty primary and merged-worktree shapes.
    // Keeping the cases explicit makes the safety assertion independent of the
    // operator's current worktree fleet.
    const inv = protectionInventory();
    const inRepo = inv.worktrees.filter((r) => r.inRepo);
    const holdingWork = inRepo.filter((r) => holdsWorkGitCannotSee(r));
    expect(holdingWork.map((r) => r.name).sort()).toEqual(['inventory-fixture-dirty-merged', 'ph']);
    const primary = inv.worktrees.find((r) => r.isPrimary);
    expect(primary).toBeDefined();
    expect(primary).toMatchObject({
      status: STATUS.UNCOMMITTED_ONLY,
      recommendation: RECOMMENDATION.SALVAGE,
      action: ACTION.AT_RISK,
      prunable: false,
    });

    // The fixture must provide the facts needed to derive the set. An `ahead`
    // that is `null` means the fact is unreadable, and an empty result would not
    // establish that no work is at risk.
    const unread = inRepo.filter((r) => typeof r.ahead !== 'number' || typeof r.mergedIntoMain !== 'boolean');
    expect(
      unread.map((r) => `${r.name} (ahead=${r.ahead} onMain=${r.mergedIntoMain})`),
      'the fixture did not provide readable git facts for these worktrees, so the derived set below ' +
        'would be empty for a reason that has nothing to do with whether any work is at risk'
    ).toEqual([]);

    // Three ways to lose, not one. `prunable` and the disposal list are what an
    // operator acts on, but they are not the only thing that has to hold: a
    // generator that stopped reading the working tree at all still refuses to
    // prune a dirty tree, because the clean-tree clause is inside `prunable`
    // itself — and it would do that while printing `status: landed` and
    // `recommendation: prune` for the one copy of the work. The disposal verdict
    // is asserted through all three signals, and the message says which failed.
    const exposed = holdingWork.filter(
      (r) => r.prunable || inv.disposalCandidates.includes(r.name) || r.recommendation === RECOMMENDATION.PRUNE
    );
    expect(
      exposed.map(
        (r) =>
          `${r.name}: ahead=${r.ahead} onMain=${r.mergedIntoMain} dirty=${r.dirty} untracked=${r.untracked} ` +
          `status=${r.status} recommendation=${r.recommendation} action=${r.action} prunable=${r.prunable}`
      ),
      'these worktrees are 0 ahead of main, already on it, and hold uncommitted work that is in no ' +
        'commit on the branch — so the only copy of it is the working tree, and the generator is ' +
        'calling it disposable'
    ).toEqual([]);
  });

  it('protects that shape in a worktree NOBODY has written anything down about', () => {
    // The guard above builds the document WITH the curated table, so a curated
    // entry is standing behind every verdict it checks. This one takes the entry
    // away, which is the state the deleted coverage rule used to make impossible
    // to reach: the fixture includes unlisted worktrees holding work on no ref.
    // If protection came from the table, those fixtures would be disposable.
    //
    // So this is the coverage rule's actual subject — "a preservation branch gets
    // mistaken for a disposable one" — asserted as the invariant it needed,
    // against `classify` on worktree facts and nothing else. The primary checkout is
    // never a disposal candidate: `dispose` refuses it outright, so its dirty
    // state must not affect this check for disposable preservation branches.
    const facts = protectionWorktreeFacts();
    const inv = protectionInventory(facts);
    const { worktrees } = facts;
    const inRepo = inv.worktrees.filter((r) => r.inRepo && !r.isPrimary);
    const holdingWork = inRepo.filter((r) => holdsWorkGitCannotSee(r));
    expect(holdingWork.map((r) => r.name)).toEqual(['inventory-fixture-dirty-merged']);

    // Non-vacuity, and it comes first so a green run cannot mean the fixture
    // failed to provide readable facts for a reason unrelated to risk.
    expect(
      inRepo
        .filter((r) => typeof r.ahead !== 'number' || typeof r.mergedIntoMain !== 'boolean')
        .map((r) => `${r.name} (ahead=${r.ahead} onMain=${r.mergedIntoMain})`),
      'the fixture did not provide readable git facts for these worktrees, so the set below would be ' +
        'empty for a reason that has nothing to do with whether any work is at risk'
    ).toEqual([]);

    // The same three signals `buildInventory` would pass here, with the curated
    // entry removed. Liveness is deliberately empty, so the only difference
    // between this call and the record it is compared against is the curation.
    const exposed = [];
    const silent = [];
    for (const r of holdingWork) {
      const worktreeFacts = worktrees.find((x) => x.path === r.absolutePath);
      expect(worktreeFacts, `raw worktree facts missing for ${r.absolutePath}`).toBeDefined();
      const bare = classify(worktreeFacts, {
        chatSummary: noChats,
        chatSessions: noSessions,
        curated: null,
        nowMs: NOW,
      });
      const where =
        `${r.name} (curated: ${CURATED[r.name] ? 'yes' : 'NONE'}): ahead=${r.ahead} onMain=${r.mergedIntoMain} ` +
        `dirty=${r.dirty} untracked=${r.untracked} -> status=${bare.status} recommendation=${bare.recommendation} ` +
        `action=${bare.action} prunable=${bare.prunable}`;
      // The three ways to lose, which is what the sibling guard checks. `undecided`
      // is not one of them: an unreadable head or a detached one yields it, and
      // `classify` reaches it precisely so the worktree is not removed.
      if (bare.prunable || bare.recommendation === RECOMMENDATION.PRUNE || bare.action === ACTION.DISPOSE) {
        exposed.push(where);
      } else if (worktreeFacts.tip === null || worktreeFacts.detached) {
        // The fixture cannot name a tip, so the shape is not classifiable and
        // `undecided` is the honest answer. Reported rather than skipped, because
        // "the guard had nothing to check" and "the guard checked nothing" look
        // identical in a green run otherwise.
        silent.push(`${where} (tip unreadable or detached)`);
      } else if (bare.action !== ACTION.AT_RISK) {
        // Everything git could answer, it answered, and the work is on no ref.
        // Anything other than at-risk here means the record does not point an
        // operator at the only copy of it.
        exposed.push(`${where} — readable, so this must be reported as at-risk, not as anything else`);
      }
    }
    expect(silent, 'every synthetic target must have a readable tip and branch identity').toEqual([]);
    expect(
      exposed,
      'these worktrees hold work that is in no commit on any branch, so the working tree is the only ' +
        'copy, and with nothing curated about them classify does not report them as at risk: ' +
        exposed.join('; ') +
        // Named rather than dropped, so a green run cannot be read as "the guard
        // checked everything" when it could not classify something.
        (silent.length ? ` (skipped as unclassifiable: ${silent.join('; ')})` : '')
    ).toEqual([]);
  });

  it('lets the curated table move a verdict only by vetoing a disposal or marking a branch legacy', () => {
    // The reason the coverage rule could not simply be dropped: a curated entry
    // that changed a verdict would be a hand-written claim overriding git, and
    // `curated.mjs` is prose maintained by agents under time pressure. `classify`
    // reads the explicit safety fields, `mustNotPrune` and `legacy`; they can only
    // make a worktree less destructive or deliberately keep its branch. Everything else — `summary`, `note`,
    // `liveNote`, `issues`, `landed` — is documentation, and documentation that
    // moves a verdict is a lie the generator cannot detect.
    //
    // Both directions of the verdict are covered, because the two live in
    // different branches of `classify`: a clean merged branch (`LANDED` ->
    // `prune`, which is where a curated veto has something to bite on) and a
    // clean unmerged one (`UNMERGED_WORK` -> `ready-to-land`, the verdict
    // `mustNotPrune` is documented as also vetoing).
    const LANDABLE = wt({ name: 'landable', ahead: 0, mergedIntoBase: true });
    const TO_LAND = wt({ name: 'to-land', ahead: 4, mergedIntoBase: false, merge: { conflict: false } });
    const verdictOf = (w, curated) => {
      const v = classify(w, { chatSummary: noChats, chatSessions: noSessions, curated, nowMs: NOW });
      return `${v.status}/${v.recommendation}/${v.action}/prunable=${v.prunable}`;
    };

    // Real field values, each taken from whichever entry actually carries it,
    // so a field that exists in this table is covered by this loop.
    const all = Object.values(CURATED);
    const carrying = (field) => all.find((e) => e[field] !== undefined && e[field] !== null);
    const PROSE = {
      summary: carrying('summary').summary,
      note: carrying('note').note,
      liveNote: carrying('liveNote').liveNote,
      issues: carrying('issues').issues,
      landed: carrying('landed').landed,
    };
    expect(
      Object.keys(PROSE),
      'a curated field this table uses has no entry carrying it, so the loop below probes a value ' +
        'nothing in the table actually holds'
    ).toEqual(['summary', 'note', 'liveNote', 'issues', 'landed']);

    for (const shape of [LANDABLE, TO_LAND]) {
      const bare = verdictOf(shape, null);
      for (const [field, value] of Object.entries(PROSE)) {
        expect(
          verdictOf(shape, { [field]: value }),
          `curated.${field} changed the verdict for ${shape.name} (${bare}) — a prose field must never move it`
        ).toBe(bare);
      }
      // And the one field that may: if this stopped differing, the loop above
      // would be asserting inertness over a table whose veto had been disabled.
      expect(
        verdictOf(shape, { mustNotPrune: true, note: PROSE.note }),
        `curated.mustNotPrune no longer changes the verdict for ${shape.name} (${bare}), so the assertions above ` +
          'prove nothing: the table has stopped being able to veto anything'
      ).not.toBe(bare);
      // The SECOND field that may, and it moves the verdict the other way:
      // `mustNotPrune` says this work is unaccounted for and must be saved, while
      // `legacy` says it is accounted for and will never be worked on again.
      // Both are claims about intent that git cannot make, so both are allowed to
      // move a verdict — and both are pinned in `describe('classify: a curated
      // legacy claim')` for what they do.
      expect(
        verdictOf(shape, { legacy: true, note: PROSE.note }),
        `curated.legacy no longer changes the verdict for ${shape.name} (${bare}), so the prose assertions ` +
          'above no longer describe the whole table'
      ).not.toBe(bare);
    }
  });

  it('refuses to dispose of that shape even with nothing but a dirty tree behind it', () => {
    // The live set above can legitimately be EMPTY — every worktree of this shape
    // may have committed or been disposed, which is the GOOD outcome and must not
    // turn this guard red. So the rule is pinned here as well, on a worktree that
    // cannot drift: no curated entry, no board agent, no chat, no branch of its
    // own, nothing but `ahead: 0`, already on main, and files in the tree.
    //
    // `classify` is pinned for the same shape one level down ('never marks a
    // worktree prunable while it holds uncommitted work'); this case is the
    // assembled document and the `disposalCandidates` list an operator reads,
    // which is a different surface and can disagree with `classify` without any
    // test noticing.
    const inv = buildInventory({
      worktrees: [
        wt({
          name: 'derived-shape',
          ahead: 0,
          behind: 0,
          mergedIntoBase: true,
          workingTree: { modified: 2, untracked: 1, paths: [] },
        }),
      ],
      root: '/repo',
      base: 'main',
      mainHead: 'deadbeef',
      ...silent(),
      nowMs: NOW,
    });
    const [record] = inv.worktrees;
    expect(record.status).toBe(STATUS.UNCOMMITTED_ONLY);
    expect(record.prunable).toBe(false);
    expect(inv.disposalCandidates).toEqual([]);
    // And the same worktree with a clean tree IS offered, so the assertion above
    // is about the dirty tree and not about a list that is always empty.
    const clean = buildInventory({
      worktrees: [wt({ name: 'derived-shape', ahead: 0, behind: 0, mergedIntoBase: true })],
      root: '/repo',
      base: 'main',
      mainHead: 'deadbeef',
      ...silent(),
      nowMs: NOW,
    });
    expect(clean.disposalCandidates).toEqual(['derived-shape']);
  });

  it('withholds land and dispose recommendations when ownership sources are unavailable', () => {
    const inventory = buildInventory({
      worktrees: [
        wt({ name: 'clean-candidate', ahead: 0, behind: 0, mergedIntoBase: true }),
        wt({
          name: 'land-candidate',
          ahead: 1,
          behind: 0,
          mergedIntoBase: false,
          patchEquivalence: PATCH_EQUIVALENCE.UNMERGED,
          merge: { conflict: false, files: [] },
        }),
      ],
      root: '/repo',
      base: 'main',
      mainHead: 'fixture-main-head',
      ...silent(),
      writeAudit: { available: false, dbPath: null, reason: 'session database unavailable' },
      ownershipAvailable: false,
      nowMs: NOW,
    });
    const records = new Map(inventory.worktrees.map((record) => [record.name, record]));

    expect(records.get('clean-candidate')).toMatchObject({
      status: STATUS.LANDED,
      recommendation: RECOMMENDATION.UNKNOWN,
      action: ACTION.UNDECIDED,
      prunable: false,
    });
    expect(records.get('land-candidate')).toMatchObject({
      recommendation: RECOMMENDATION.UNKNOWN,
      action: ACTION.UNDECIDED,
    });
    expect(records.get('clean-candidate')?.statusReasons).toContain(
      'live ownership sources are unavailable, so landing or removing this worktree cannot be verified'
    );
    expect(inventory.readyToLand).toEqual([]);
    expect(inventory.disposalCandidates).toEqual([]);
  });
});

import * as chatsModule from '../lib/worktree-inventory/chats.mjs';

describe('resolveSessionDb', () => {
  function withEnv(values, run) {
    const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try {
      run();
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  it('prefers an explicit KILO_DB path', () => {
    withEnv(
      {
        KILO_DB: 'C:/custom/kilo.db',
        XDG_DATA_HOME: 'C:/xdg',
        APPDATA: undefined,
        LOCALAPPDATA: undefined,
        USERPROFILE: undefined,
        HOME: undefined,
      },
      () => expect(chatsModule.resolveSessionDb('C:/fallback')).toBe('C:/custom/kilo.db')
    );
  });

  it('uses XDG_DATA_HOME when it is set', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kilo-xdg-'));
    const database = join(directory, 'kilo', 'kilo.db');
    mkdirSync(join(directory, 'kilo'));
    writeFileSync(database, '');
    try {
      withEnv(
        {
          KILO_DB: undefined,
          XDG_DATA_HOME: directory,
          APPDATA: undefined,
          LOCALAPPDATA: undefined,
          USERPROFILE: undefined,
          HOME: undefined,
        },
        () => expect(chatsModule.resolveSessionDb('C:/fallback')).toBe(database)
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('falls back to the supplied home directory and then to the platform home', () => {
    withEnv(
      {
        KILO_DB: undefined,
        XDG_DATA_HOME: undefined,
        APPDATA: undefined,
        LOCALAPPDATA: undefined,
        USERPROFILE: undefined,
        HOME: undefined,
      },
      () => {
        expect(chatsModule.resolveSessionDb('C:/profile')).toBe(
          join('C:/profile', '.local', 'share', 'kilo', 'kilo.db')
        );
        expect(chatsModule.resolveSessionDb()).toBe(join(homedir(), '.local', 'share', 'kilo', 'kilo.db'));
      }
    );
  });

  it.skipIf(process.platform !== 'win32')('uses Windows application-data databases in order', () => {
    const appData = mkdtempSync(join(tmpdir(), 'kilo-roaming-'));
    const localAppData = mkdtempSync(join(tmpdir(), 'kilo-local-'));
    const roamingDatabase = join(appData, 'kilo', 'kilo.db');
    const localDatabase = join(localAppData, 'kilo', 'kilo.db');
    mkdirSync(join(appData, 'kilo'));
    mkdirSync(join(localAppData, 'kilo'));
    writeFileSync(roamingDatabase, '');
    writeFileSync(localDatabase, '');

    try {
      withEnv(
        {
          KILO_DB: undefined,
          XDG_DATA_HOME: undefined,
          APPDATA: appData,
          LOCALAPPDATA: localAppData,
          USERPROFILE: undefined,
          HOME: undefined,
        },
        () => {
          expect(chatsModule.resolveSessionDb()).toBe(roamingDatabase);
          rmSync(roamingDatabase);
          expect(chatsModule.resolveSessionDb()).toBe(localDatabase);
        }
      );
    } finally {
      rmSync(appData, { recursive: true, force: true });
      rmSync(localAppData, { recursive: true, force: true });
    }
  });
});

describe('the CLI staleness check', () => {
  const { equivalent, describeDrift } = await_import_cli();

  const doc = (over = {}) =>
    JSON.stringify({
      generatedAt: '2026-01-01T00:00:00.000Z',
      ownership: { asOf: '2026-01-01T00:00:00.000Z' },
      totals: { worktrees: 2 },
      worktrees: [],
      ...over,
    });

  it('ignores generation and evaluation timestamps', () => {
    // This file is a live snapshot of a repository where agents message
    // continuously, so these clocks move while the verdict being checked can
    // remain unchanged. Every verdict and per-worktree field is still compared.
    expect(
      equivalent(
        doc(),
        doc({
          generatedAt: '2026-09-28T21:00:00.000Z',
          ownership: { asOf: '2026-09-28T21:00:00.000Z' },
        })
      )
    ).toBe(true);
  });

  it('ignores elapsed chat-age telemetry while preserving chat classification', () => {
    const chatSnapshot = (idleMs, hours) =>
      doc({
        worktrees: [
          {
            name: 'ph',
            chats: {
              unfinished: [
                {
                  id: 'ses_example',
                  state: 'abandoned-midflight',
                  idleMs,
                  reasons: [`idle for ${hours}h and the last turn ended on "tool-calls", not a completed stop`],
                  toolErrors: 4,
                  creditsFailures: 0,
                  blockedOn: null,
                },
              ],
              dead: [],
            },
          },
        ],
      });

    expect(equivalent(chatSnapshot(32_400_000, 9), chatSnapshot(36_000_000, 10))).toBe(true);
    expect(
      equivalent(chatSnapshot(32_400_000, 9), chatSnapshot(32_400_000, 9).replace('tool-calls', 'turn-complete'))
    ).toBe(false);
    expect(
      equivalent(
        chatSnapshot(32_400_000, 9),
        chatSnapshot(32_400_000, 9)
          .replace('abandoned-midflight', 'active')
          .replace('idle for 9h', 'last message 1m ago')
      )
    ).toBe(false);
    expect(
      equivalent(
        chatSnapshot(32_400_000, 9).replace('idle for', 'audit note: idle for'),
        chatSnapshot(36_000_000, 10).replace('idle for', 'audit note: idle for')
      )
    ).toBe(false);
  });

  it('normalizes active-session minute ages and omits age-only chat drift', () => {
    const activeSnapshot = (idleMs, minutes) =>
      doc({
        worktrees: [
          {
            name: 'ph',
            chats: {
              unfinished: [
                {
                  id: 'ses_active',
                  state: 'active',
                  idleMs,
                  reasons: [`last message ${minutes}m ago`],
                  toolErrors: 0,
                  creditsFailures: 0,
                  blockedOn: null,
                },
              ],
              dead: [],
            },
          },
        ],
      });
    const previous = activeSnapshot(60_000, 1);
    const current = activeSnapshot(120_000, 2);

    expect(equivalent(previous, current)).toBe(true);
    expect(describeDrift(previous, current)).toBe('  (no per-worktree field changed)\n');
  });

  it('reports meaningful chat evidence changes without showing unchanged summaries', () => {
    const snapshot = (toolErrors) =>
      doc({
        worktrees: [
          {
            name: 'ph',
            chats: {
              unfinished: [
                {
                  id: 'ses_example',
                  state: 'abandoned-midflight',
                  idleMs: 32_400_000,
                  reasons: ['idle for 9h and the last turn ended on "tool-calls", not a completed stop'],
                  toolErrors,
                  creditsFailures: 0,
                  blockedOn: null,
                },
              ],
              dead: [],
            },
          },
        ],
      });

    const drift = describeDrift(snapshot(1), snapshot(2));
    expect(drift).toContain('~ ph: chats ');
    expect(drift).toContain('"toolErrors":1');
    expect(drift).toContain('"toolErrors":2');
    expect(drift).not.toContain('idleMs');
  });

  it('names an unverified question that appeared between two snapshots', () => {
    const snapshot = (unverifiedQuestions) =>
      doc({ worktrees: [{ name: 'ph', chats: { unfinished: [], dead: [], unverifiedQuestions } }] });
    const drift = describeDrift(snapshot([]), snapshot([{ id: 'ses_example', questionId: 'que_a' }]));
    expect(drift).toContain('"questionId":"que_a"');
  });

  it('keeps malformed chat structures fail-closed and reports omitted details without throwing', () => {
    const snapshot = (version) =>
      doc({
        worktrees: [
          {
            name: 'ph',
            chats: {
              unfinished: 'unexpected scalar',
              dead: null,
              readUnfinished: [null],
              metadata: { version },
            },
          },
        ],
      });

    const previous = snapshot(1);
    const current = snapshot(2);
    expect(equivalent(previous, current)).toBe(false);
    expect(() => describeDrift(previous, current)).not.toThrow();
    expect(describeDrift(previous, current)).toContain('chats changed (details omitted)');
    expect(() => describeDrift(doc({ worktrees: [{ name: 'ph', chats: null }] }), current)).not.toThrow();
  });

  it('still fails on a real change', () => {
    expect(equivalent(doc(), doc({ totals: { worktrees: 3 } }))).toBe(false);
    const a = doc({ worktrees: [{ name: 'x', prunable: true }] });
    const b = doc({ worktrees: [{ name: 'x', prunable: false }] });
    expect(equivalent(a, b)).toBe(false);
  });

  it('treats unparseable input as different rather than equal', () => {
    expect(equivalent('not json', doc())).toBe(false);
  });
});

// Imported lazily so the CLI module's top-level `main()` side effects are not
// triggered by the pure-function tests above.
function await_import_cli() {
  return cliModule;
}

import * as cliModule from '../worktree-inventory.mjs';

describe('the generated file is already formatted', () => {
  it('is byte-identical to what Prettier would produce', () => {
    // Otherwise every regeneration produces a file `lint-staged
    // --fail-on-changes` refuses and un-stages, and the only ways out are a
    // .prettierignore or dropping .json from the linted set — both of which
    // weaken a gate to accommodate a generator.
    //
    // That gate no longer reaches this file: `lint:check` runs over
    // `git ls-files`, and the inventory is untracked. This test is now the only
    // thing keeping the output formatted, which is worth more than the check it
    // replaced — an unformatted generated file is still read by a human deciding
    // whether to delete a worktree.
    const board = { available: true, dbPath: 'b', claims: new Map(), fileLocks: new Map(), issues: [] };
    const inv = buildInventory({
      worktrees: [wt({ name: 'a', issues: [] })],
      root: '/repo',
      base: 'main',
      mainHead: 'deadbeef',
      board,
      chatAudit: { available: true, dbPath: 'k', byDirectory: new Map(), total: 0, newestSessionAt: 0 },
      nowMs: NOW,
    });
    const formatted = formatCanonical(serialise(inv));
    // Idempotent: formatting an already-formatted document changes nothing.
    expect(formatCanonical(formatted)).toBe(formatted);
    expect(formatted.endsWith('\n')).toBe(true);
    // Still valid JSON with every field intact after the reflow.
    expect(JSON.parse(formatted).worktrees).toHaveLength(1);
  });
});

describe('the generated inventory is untracked, and stays that way', () => {
  const INVENTORY = 'WORKTREES.json';

  // The worktree root, resolved rather than assumed. This suite is run from a task
  // worktree as often as from the root checkout, and `check-ignore` resolves its
  // argument against the cwd: from `scripts/`, the probe path would become
  // `scripts/WORKTREES.json`, the anchored `/WORKTREES.json` would not match it,
  // and the assertion below would report a hard rule as broken while the
  // `ls-files` one stopped describing a file that exists anywhere.
  //
  // Resolving it with git also removes a vacuity path. `gitSucceeds` swallows
  // every throw, so a missing or broken git leaves an assertion that expects
  // `false` passing without having asked anything; this call throws instead, and
  // takes all three cases down with it rather than two.
  const REPO = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();

  // One fact per `it`, and one gate per fact. `check-ignore` and `ls-files` can
  // both be satisfied by a file that is tracked AND ignored, so asserting only
  // the first would let a re-added inventory pass as a rule that still holds.
  // The two injections that prove which gate is which are recorded with the
  // change that introduced them.
  const gitSucceeds = (args) => {
    try {
      execFileSync('git', args, { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
      return true;
    } catch {
      return false;
    }
  };

  it('is not tracked, so a regeneration cannot become a commit', () => {
    // Injection: `git add -f WORKTREES.json` turns this red and leaves the
    // test below green — this is the gate that decides "untracked", and the
    // other is not a redundant restatement of it.
    expect(gitSucceeds(['ls-files', '--error-unmatch', INVENTORY])).toBe(false);
  });

  it('is ignored by a rule that is still in .gitignore', () => {
    // `--no-index` or this assertion is worthless: without it git declines to
    // report a rule for a path the index still tracks, so the same
    // `git add -f` that reds the test above would decide this one too, and
    // deleting the .gitignore line would be invisible here.
    // Injection: removing the `/WORKTREES.json` line from .gitignore turns this
    // red and leaves the test above green.
    //
    // This must not depend on the file existing. A fresh checkout has no
    // inventory until something generates one, and `check-ignore` reads
    // patterns rather than the filesystem, so the assertion holds there too.
    expect(gitSucceeds(['check-ignore', '--no-index', INVENTORY])).toBe(true);
  });

  it('reaches neither the generator nor the curated table', () => {
    // The guard is that the rule cannot be broadened into the tracked source it
    // sits beside. `curated.mjs` is hand-written source that the suite imports,
    // and losing it to an ignore rule would delete the findings that stop a
    // worktree being pruned — so `scripts/**` in `.gitignore` is the injection
    // that reds this alone, with the two above green.
    //
    // What this does NOT establish, and an earlier version of this comment
    // claimed it did: that the leading slash stops the rule reaching a worktree's
    // own `WORKTREES.json`. `.kilo` already ignores those, so that path is green
    // with or without the anchor — the anchor has no observable behaviour in this
    // repository, and there is nothing here to test.
    for (const source of ['scripts/worktree-inventory.mjs', 'scripts/lib/worktree-inventory/curated.mjs']) {
      expect(gitSucceeds(['check-ignore', '--no-index', source]), `${source} must stay tracked`).toBe(false);
    }
  });
});

/**
 * Call history: who wrote in each worktree, who read it, who ran commands in it
 * during the database safety window, and which of those may be released.
 *
 * The property under test is ATTRIBUTION plus COMPLETENESS, and they pull against
 * each other. `chats.mjs` attributes a chat to a worktree by the directory the
 * chat OPENED in, which is wrong in both directions at once: a chat opened in the
 * main checkout and then driven into a task worktree is recorded against main for
 * its whole life, and a chat whose worktree was deleted points at a directory
 * that no longer exists. So the tests below are about WHICH DIRECTORY a call lands
 * in and about whether an unplaceable call is admitted rather than dropped.
 *
 * Every bug these pin was found by running against the real 428k-row database,
 * not by reading the code. Two of them — the missing path separator and the
 * project filter — were invisible to a single-project fixture, which is why the
 * fixture below deliberately does NOT list the repository root in
 * `project_directory`, exactly as the live database does not.
 */
describe('the call history', () => {
  const ROOT = '/repo';

  /**
   * A session/part database shaped like the real one.
   *
   * `project_directory` holds whatever `rows.projectDirectories` says, and the
   * default registers the root under `p1`. A test that needs the project filter
   * to be ABLE to match omits it — which is the live shape, since the real
   * `project_directory` stores `/Users/bkalynovskyi/ph` while a macOS-normalised
   * lookup asks for `/private/Users/bkalynovskyi/ph` and matches nothing.
   */
  function makeSessionDb(rows) {
    const dir = mkdtempSync(join(tmpdir(), 'wtinv-calls-'));
    const dbPath = join(dir, 'kilo.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE project_directory (project_id TEXT, directory TEXT, type TEXT);
             CREATE TABLE session (id TEXT, project_id TEXT, parent_id TEXT, directory TEXT, title TEXT,
               agent TEXT, time_created INTEGER, time_updated INTEGER);
             CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER,
               time_updated INTEGER, data TEXT);`);
    for (const pd of rows.projectDirectories ?? [['p1', ROOT, 'primary']]) {
      db.prepare('INSERT INTO project_directory VALUES (?,?,?)').run(...pd);
    }
    const addSession = db.prepare(
      'INSERT INTO session (id, project_id, parent_id, directory, title, agent, time_created, time_updated) VALUES (?,?,?,?,?,?,?,?)'
    );
    const addPart = db.prepare(
      'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?,?)'
    );
    for (const s of rows.sessions ?? []) {
      addSession.run(
        s.id,
        s.projectId ?? 'p1',
        s.parentId ?? null,
        s.directory,
        s.title ?? s.id,
        s.agent ?? 'code',
        s.at,
        s.at
      );
    }
    for (const [i, w] of (rows.calls ?? []).entries()) {
      addPart.run(`p${i}`, `m${i}`, w.sessionId, w.at, w.at, JSON.stringify(w.data));
    }
    db.close();
    return { dir, dbPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  const tool = (name, input, status = 'completed') => ({ type: 'tool', tool: name, state: { status, input } });

  const run = (dbPath, extra = {}) =>
    auditWrites({
      dbPath,
      root: ROOT,
      worktreePaths: [],
      nowMs: NOW,
      liveWindowMs: 30 * 60 * 1000,
      ...extra,
    });

  it('reads the session database without write access or query indexes', () => {
    const fx = makeSessionDb({});
    try {
      chmodSync(fx.dbPath, 0o444);
      expect(run(fx.dbPath).available).toBe(true);
      const verify = new DatabaseSync(fx.dbPath, { readOnly: true });
      try {
        const indexes = verify
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_part_%'")
          .all();
        expect(indexes).toEqual([]);
      } finally {
        verify.close();
      }
    } finally {
      fx.cleanup();
    }
  });

  it('reads the worktree name out of a path, and only out of a worktree path', () => {
    // The separator is the whole test. The root arrives with no trailing slash,
    // and concatenating the segment onto it built `<root>.kilo/worktrees/` —
    // which matches nothing, so every call to a deleted worktree was silently
    // filed under the main checkout instead.
    expect(worktreeNameFromPath(`${ROOT}/.kilo/worktrees/gone-one/src/a.ts`, ROOT)).toBe('gone-one');
    expect(worktreeNameFromPath(`${ROOT}/src/a.ts`, ROOT)).toBeNull();
    expect(worktreeNameFromPath('/somewhere/else/.kilo/worktrees/x/src/a.ts', ROOT)).toBeNull();
  });

  it("attributes to the most specific worktree, and returns the caller's spelling of it", () => {
    const index = buildPathIndex(ROOT, [`${ROOT}/.kilo/worktrees/x`]);
    // The main checkout contains every worktree, so a match that did not prefer
    // the longer path would file every worktree's calls under main.
    expect(index.match(`${ROOT}/.kilo/worktrees/x/src/a.ts`)).toBe(`${ROOT}/.kilo/worktrees/x`);
    expect(index.match(`${ROOT}/src/a.ts`)).toBe(ROOT);
    // Both results are the path as the CALLER spelled it, un-normalised, because
    // callers look records up by the worktree path `git worktree list` printed.
    // Returning macOS's `/private` form instead misses every in-repo worktree at
    // once — which is exactly the 10,074-vs-3,480 misattribution.
    for (const hit of [index.match(`${ROOT}/src/a.ts`), index.match(`${ROOT}/.kilo/worktrees/x/src/a.ts`)]) {
      expect(hit.startsWith('/private/')).toBe(false);
    }
  });

  it('finds the files an apply_patch names, and not the ones its body mentions', () => {
    const patch = [
      '*** Begin Patch',
      `*** Update File: ${ROOT}/src/real.ts`,
      `*** Add File: ${ROOT}/src/added.ts`,
      `*** Delete File: ${ROOT}/src/gone.ts`,
      `*** Move to: ${ROOT}/src/moved.ts`,
      '@@',
      ' const seen = "*** Update File: not/a/target.ts";',
      '*** End Patch',
    ].join('\n');
    // The body line is a CONTEXT line that happens to contain the header text.
    // Anchoring only on the text would count a file that was never written.
    expect(patchTargetPaths(patch)).toEqual([
      `${ROOT}/src/real.ts`,
      `${ROOT}/src/added.ts`,
      `${ROOT}/src/gone.ts`,
      `${ROOT}/src/moved.ts`,
    ]);
    expect(patchTargetPaths(null)).toEqual([]);
  });

  it("rolls a subagent's call up to the chat a human opened", () => {
    const byId = new Map([
      ['child', { id: 'child', parentId: 'parent' }],
      ['parent', { id: 'parent', parentId: null }],
    ]);
    expect(rootSessionId('child', byId)).toBe('parent');
    // A cycle must terminate rather than hang the generator.
    const cyclic = new Map([
      ['a', { id: 'a', parentId: 'b' }],
      ['b', { id: 'b', parentId: 'a' }],
    ]);
    expect(rootSessionId('a', cyclic)).toBeTruthy();
  });

  it('keeps a writer whose session belongs to a different project', () => {
    // THE test for the project filter. The filter this replaced looked the
    // project up with a macOS-normalised root, `project_directory` stores the
    // unprefixed spelling, the lookup matched zero rows — and the branch that
    // scoped on it was live code that would have dropped this write the day
    // someone "fixed" the path spelling. On the real database that is 30 sessions
    // and 774 completed writes.
    const fx = makeSessionDb({
      projectDirectories: [['p2', '/some/other/project', 'primary']],
      sessions: [
        { id: 'other', projectId: 'p2', directory: '/some/other/project', at: NOW - 10_000 },
        { id: 'mine', projectId: 'p1', directory: ROOT, at: NOW - 10_000 },
      ],
      calls: [
        { sessionId: 'other', at: NOW - 10_000, data: tool('edit', { filePath: `${ROOT}/src/a.ts` }) },
        { sessionId: 'mine', at: NOW - 9_000, data: tool('edit', { filePath: `${ROOT}/src/b.ts` }) },
      ],
    });
    try {
      const audit = run(fx.dbPath);
      // Both writers are present, and the cross-project one is a chat id that can
      // be acted on rather than a number that quietly went down.
      expect(audit.byWorktree.get(ROOT).write.calls).toBe(2);
      expect([...audit.byWorktree.get(ROOT).write.chats.keys()].sort()).toEqual(['mine', 'other']);
    } finally {
      fx.cleanup();
    }
  });

  it('keeps a subagent of a cross-project chat, rolled up to its parent', () => {
    // The family walk must read the whole session table rather than any filtered
    // subset, or a subagent whose parent lives under another project is recorded
    // as a chat of its own — an id no human can act on.
    const fx = makeSessionDb({
      projectDirectories: [['p2', '/some/other/project', 'primary']],
      sessions: [
        { id: 'parent', projectId: 'p2', directory: '/some/other/project', at: NOW - 10_000 },
        { id: 'child', projectId: 'p1', parentId: 'parent', directory: `${ROOT}/.kilo/worktrees/x`, at: NOW - 9_000 },
      ],
      calls: [
        { sessionId: 'child', at: NOW - 9_000, data: tool('edit', { filePath: `${ROOT}/.kilo/worktrees/x/src/a.ts` }) },
      ],
    });
    try {
      const audit = run(fx.dbPath, { worktreePaths: [`${ROOT}/.kilo/worktrees/x`] });
      const rec = audit.byWorktree.get(`${ROOT}/.kilo/worktrees/x`);
      expect([...rec.write.chats.keys()]).toEqual(['parent']);
      // The subagent's work is counted as subagent work on the parent, so the
      // owner list has one entry and the reader can see it was delegated.
      expect(rec.write.subagentCalls).toBe(1);
    } finally {
      fx.cleanup();
    }
  });

  it('limits call history to three days while retaining an older parent for attribution', () => {
    const old = NOW - MAX_SESSION_DB_WINDOW_MS - 1;
    const fx = makeSessionDb({
      sessions: [
        { id: 'parent', projectId: 'p2', directory: ROOT, at: old },
        { id: 'child', projectId: 'p1', parentId: 'parent', directory: `${ROOT}/.kilo/worktrees/x`, at: NOW - 10_000 },
      ],
      calls: [
        { sessionId: 'parent', at: old, data: tool('edit', { filePath: `${ROOT}/src/old.ts` }) },
        {
          sessionId: 'child',
          at: NOW - 10_000,
          data: tool('edit', { filePath: `${ROOT}/.kilo/worktrees/x/src/current.ts` }),
        },
      ],
    });
    try {
      const audit = run(fx.dbPath, { worktreePaths: [`${ROOT}/.kilo/worktrees/x`], sinceMs: 0 });
      const record = audit.byWorktree.get(`${ROOT}/.kilo/worktrees/x`);
      expect(record.write.calls).toBe(1);
      expect([...record.write.chats.keys()]).toEqual(['parent']);
      expect(record.write.subagentCalls).toBe(1);
      expect(audit.byWorktree.has(ROOT)).toBe(false);
    } finally {
      fx.cleanup();
    }
  });

  it('covers a session with recent `part.time_updated` but old `time_created`', () => {
    const old = NOW - MAX_SESSION_DB_WINDOW_MS - 1;
    const recent = NOW - 10_000;
    const dir = mkdtempSync(join(tmpdir(), 'wtinv-part-updated-'));
    const dbPath = join(dir, 'kilo.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`CREATE TABLE project_directory (project_id TEXT, directory TEXT, type TEXT);
               INSERT INTO project_directory VALUES ('p2', '${ROOT.replace(/'/g, "''")}', 'primary');
               CREATE TABLE session (id TEXT, project_id TEXT, parent_id TEXT, directory TEXT, title TEXT,
                 agent TEXT, time_created INTEGER, time_updated INTEGER);
               CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER,
                 time_updated INTEGER, data TEXT);`);
      db.prepare(
        'INSERT INTO session (id, project_id, parent_id, directory, title, agent, time_created, time_updated) VALUES (?,?,?,?,?,?,?,?)'
      ).run('parent', 'p2', null, ROOT, 'parent', 'code', old, old);
      db.prepare(
        'INSERT INTO session (id, project_id, parent_id, directory, title, agent, time_created, time_updated) VALUES (?,?,?,?,?,?,?,?)'
      ).run('child', 'p1', 'parent', `${ROOT}/.kilo/worktrees/x`, 'child', 'code', old, old);
      db.prepare(
        'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?,?)'
      ).run('p1', 'm1', 'parent', old, old, JSON.stringify({ type: 'message', role: 'assistant', content: 'x' }));
      // A child call created before the window but edited since. The session is
      // retained because part.time_updated is recent, and the call is attributed.
      db.prepare(
        'INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?,?,?,?,?,?)'
      ).run(
        'p2',
        'm2',
        'child',
        old,
        recent,
        JSON.stringify(tool('edit', { filePath: `${ROOT}/.kilo/worktrees/x/src/a.ts` }))
      );
      db.close();

      const audit = run(dbPath, { worktreePaths: [`${ROOT}/.kilo/worktrees/x`], sinceMs: 0 });
      const record = audit.byWorktree.get(`${ROOT}/.kilo/worktrees/x`);
      expect(record.write.calls).toBe(1);
      expect([...record.write.chats.keys()]).toEqual(['parent']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts only calls that completed', () => {
    const fx = makeSessionDb({
      sessions: [{ id: 's1', directory: ROOT, at: NOW - 10_000 }],
      calls: [
        { sessionId: 's1', at: NOW - 10_000, data: tool('edit', { filePath: `${ROOT}/src/ok.ts` }) },
        { sessionId: 's1', at: NOW - 9_000, data: tool('edit', { filePath: `${ROOT}/src/bad.ts` }, 'error') },
      ],
    });
    try {
      const audit = run(fx.dbPath);
      // The errored edit changed nothing. Counting it would put a number in the
      // file that overstates what was written, and the number is what is trusted.
      expect(audit.byWorktree.get(ROOT).write.calls).toBe(1);
      const chat = [...audit.byWorktree.get(ROOT).write.chats.values()][0];
      expect(chat.files.has(`${ROOT}/src/bad.ts`)).toBe(false);
    } finally {
      fx.cleanup();
    }
  });

  it("keeps a deleted worktree's writers attached to it instead of the main checkout", () => {
    const fx = makeSessionDb({
      sessions: [{ id: 's1', directory: `${ROOT}/.kilo/worktrees/deleted`, at: NOW - 10_000 }],
      calls: [
        {
          sessionId: 's1',
          at: NOW - 10_000,
          data: tool('edit', { filePath: `${ROOT}/.kilo/worktrees/deleted/src/a.ts` }),
        },
        {
          sessionId: 's1',
          at: NOW - 9_000,
          data: tool('edit', { filePath: `${ROOT}/.kilo/worktrees/deleted/src/b.ts` }),
        },
      ],
    });
    try {
      const audit = run(fx.dbPath, { worktreePaths: [`${ROOT}/.kilo/worktrees/live`] });
      // The registry lost the worktree, but the path remembers it. Longest-prefix
      // matching would have handed both calls to the main checkout, which
      // contains every worktree.
      expect(audit.byWorktree.get('gone:deleted').write.calls).toBe(2);
      expect(audit.byWorktree.has(ROOT)).toBe(false);
      expect(audit.goneWorktrees[0]).toEqual(
        expect.objectContaining({
          name: 'deleted',
          writeCalls: 2,
          chatCount: 1,
          chatIds: ['s1'],
          readCalls: 0,
          readerChatIds: [],
          shellCalls: 0,
          shellChatIds: [],
        })
      );
    } finally {
      fx.cleanup();
    }
  });

  it('keeps read-only and shell-only histories for deleted worktrees distinct from writes', () => {
    const fx = makeSessionDb({
      sessions: [
        { id: 'reader', directory: `${ROOT}/.kilo/worktrees/deleted-read`, at: NOW - 10_000 },
        { id: 'sheller', directory: `${ROOT}/.kilo/worktrees/deleted-shell`, at: NOW - 9_000 },
      ],
      calls: [
        {
          sessionId: 'reader',
          at: NOW - 10_000,
          data: tool('read', { filePath: `${ROOT}/.kilo/worktrees/deleted-read/src/a.ts` }),
        },
        { sessionId: 'sheller', at: NOW - 9_000, data: tool('bash', { command: 'npm test' }) },
      ],
    });
    try {
      const audit = run(fx.dbPath);
      const readOnly = audit.goneWorktrees.find((worktree) => worktree.name === 'deleted-read');
      const shellOnly = audit.goneWorktrees.find((worktree) => worktree.name === 'deleted-shell');

      expect(readOnly).toEqual(
        expect.objectContaining({
          writeCalls: 0,
          chatCount: 0,
          lastWriteAt: null,
          readCalls: 1,
          readerChatIds: ['reader'],
          shellCalls: 0,
          shellChatIds: [],
        })
      );
      expect(shellOnly).toEqual(
        expect.objectContaining({
          writeCalls: 0,
          chatCount: 0,
          lastWriteAt: null,
          readCalls: 0,
          readerChatIds: [],
          shellCalls: 1,
          shellChatIds: ['sheller'],
        })
      );
    } finally {
      fx.cleanup();
    }
  });

  it('resolves a relative path against the session directory, and marks that it did', () => {
    const fx = makeSessionDb({
      sessions: [{ id: 's1', directory: `${ROOT}/.kilo/worktrees/x`, at: NOW - 10_000 }],
      calls: [{ sessionId: 's1', at: NOW - 10_000, data: tool('edit', { filePath: 'src/a.ts' }) }],
    });
    try {
      const audit = run(fx.dbPath, { worktreePaths: [`${ROOT}/.kilo/worktrees/x`] });
      const summary = summariseWrites(audit.byWorktree.get(`${ROOT}/.kilo/worktrees/x`).write, {
        nowMs: NOW,
        liveWindowMs: 30 * 60 * 1000,
      });
      // The working directory is the only thing that gives a relative path a
      // location, and it is not in the call — so the resolution is recorded as
      // what it is, different evidence from a recorded absolute path.
      expect(summary.chats[0].assumedCwdPaths).toBe(1);
      expect(summary.chats[0].files).toEqual([`${ROOT}/.kilo/worktrees/x/src/a.ts`]);
    } finally {
      fx.cleanup();
    }
  });

  it('keeps a relative path with no session directory out of the path index', () => {
    const fx = makeSessionDb({
      sessions: [{ id: 's1', directory: null, at: NOW - 10_000 }],
      calls: [{ sessionId: 's1', at: NOW - 10_000, data: tool('edit', { filePath: 'src/a.ts' }) }],
    });
    try {
      const audit = run(fx.dbPath);
      // `src/a.ts` read as root-relative would be filed under the main
      // checkout, which is a plausible-looking lie about a 2-character path.
      expect(audit.byWorktree.has(ROOT)).toBe(false);
      expect(audit.byWorktree.has('relative:src/a.ts')).toBe(true);
    } finally {
      fx.cleanup();
    }
  });

  it('counts reads in their own structure, and never as writes', () => {
    const fx = makeSessionDb({
      sessions: [{ id: 's1', directory: ROOT, at: NOW - 10_000 }],
      calls: [
        { sessionId: 's1', at: NOW - 10_000, data: tool('edit', { filePath: `${ROOT}/src/a.ts` }) },
        { sessionId: 's1', at: NOW - 9_000, data: tool('read', { filePath: `${ROOT}/src/b.ts` }) },
        { sessionId: 's1', at: NOW - 8_000, data: tool('grep', { pattern: 'x', path: `${ROOT}/src` }) },
        { sessionId: 's1', at: NOW - 7_000, data: tool('glob', { pattern: '**/*.ts', path: `${ROOT}/src` }) },
      ],
    });
    try {
      const audit = run(fx.dbPath);
      const rec = audit.byWorktree.get(ROOT);
      // Reading a file is interest, not authorship. Merging the two lists is what
      // would make a release have to remember which entry was which, forever.
      expect(rec.write.calls).toBe(1);
      expect(rec.read.calls).toBe(3);
      expect(audit.totalWriteCalls).toBe(1);
      expect(audit.totalReadCalls).toBe(3);
    } finally {
      fx.cleanup();
    }
  });

  it('counts a read that named no path, rather than dropping it', () => {
    const fx = makeSessionDb({
      sessions: [{ id: 's1', directory: ROOT, at: NOW - 10_000 }],
      calls: [
        { sessionId: 's1', at: NOW - 10_000, data: tool('glob', { pattern: '**/AGENTS.md' }) },
        { sessionId: 's1', at: NOW - 9_000, data: tool('grep', { pattern: 'undo' }) },
      ],
    });
    try {
      const audit = run(fx.dbPath);
      // 4% of greps and 66% of globs record no path, because they defaulted to
      // the working directory. They are real reads with no location, and
      // omitting them makes the read count a lie.
      expect(audit.totalReadCalls).toBe(2);
      const unlocated = [...audit.byWorktree.values()].find((r) => r.read.unlocatedCalls === 2);
      expect(unlocated).toBeTruthy();
    } finally {
      fx.cleanup();
    }
  });

  it('reports shell traffic separately, and says it is not a write count', () => {
    const fx = makeSessionDb({
      sessions: [{ id: 's1', directory: `${ROOT}/.kilo/worktrees/x`, at: NOW - 10_000 }],
      calls: [
        { sessionId: 's1', at: NOW - 10_000, data: tool('edit', { filePath: `${ROOT}/.kilo/worktrees/x/src/a.ts` }) },
        { sessionId: 's1', at: NOW - 9_000, data: tool('bash', { command: 'sed -i s/a/b/ src/a.ts' }) },
      ],
    });
    try {
      const audit = run(fx.dbPath, { worktreePaths: [`${ROOT}/.kilo/worktrees/x`] });
      const rec = audit.byWorktree.get(`${ROOT}/.kilo/worktrees/x`);
      // A `sed -i` changes a file and leaves no filePath anywhere, so
      // `writeCalls: 1` alongside a shell command is a number that reads as
      // complete when it is not. The shell structure exists to name the gap.
      expect(rec.write.calls).toBe(1);
      expect(rec.shell.calls).toBe(1);
      expect(summariseShell(rec.shell, { nowMs: NOW, liveWindowMs: 1 }).writeCapableCalls).toBe(1);
    } finally {
      fx.cleanup();
    }
  });

  it('resolves a shell call with no workdir against the session directory', () => {
    const fx = makeSessionDb({
      sessions: [{ id: 's1', directory: `${ROOT}/.kilo/worktrees/x`, at: NOW - 10_000 }],
      calls: [{ sessionId: 's1', at: NOW - 10_000, data: tool('bash', { command: 'npm test' }) }],
    });
    try {
      const audit = run(fx.dbPath, { worktreePaths: [`${ROOT}/.kilo/worktrees/x`] });
      // 40,658 calls on the real database recorded no workdir, and the session's
      // own directory was sitting in the table the whole time.
      expect(audit.byWorktree.get(`${ROOT}/.kilo/worktrees/x`).shell.calls).toBe(1);
      expect(audit.unmapped.shell).toBe(0);
    } finally {
      fx.cleanup();
    }
  });

  it('counts unplaceable calls per kind, and never mixes them into a total', () => {
    const fx = makeSessionDb({
      sessions: [{ id: 's1', directory: ROOT, at: NOW - 10_000 }],
      calls: [
        { sessionId: 's1', at: NOW - 10_000, data: tool('edit', { filePath: '/elsewhere/project/src/a.ts' }) },
        { sessionId: 's1', at: NOW - 9_000, data: tool('read', { filePath: '/elsewhere/project/src/b.ts' }) },
        { sessionId: 's1', at: NOW - 8_000, data: tool('bash', { command: 'ls', workdir: '/elsewhere/project' }) },
      ],
    });
    try {
      const audit = run(fx.dbPath);
      // One mixed counter made the write total meaningless the moment a second
      // kind existed: `attributed + unmapped` silently summed three different
      // things and produced a plausible wrong number.
      expect(audit.unmapped).toEqual({ write: 1, read: 1, shell: 1 });
      expect(audit.attributedWriteCalls).toBe(0);
      expect(audit.totalWriteCalls).toBe(1);
      expect(audit.totalReadCalls).toBe(1);
      expect(audit.totalShellCalls).toBe(1);
      // Per kind, not one shared list.
      const kinds = new Set(audit.unmappedBuckets.map((b) => b.bucket.split(':')[0]));
      expect([...kinds].sort()).toEqual(['read', 'shell', 'write']);
    } finally {
      fx.cleanup();
    }
  });

  it('reports an unavailable database as empty rather than throwing', () => {
    const audit = auditWrites({ dbPath: join(tmpdir(), 'definitely-not-a.db'), root: ROOT, nowMs: NOW });
    expect(audit.available).toBe(false);
    expect(audit.byWorktree.size).toBe(0);
    expect(audit.unmapped).toEqual({ write: 0, read: 0, shell: 0 });
    expect(emptyWriteHistory({ nowMs: NOW, liveWindowMs: 1 }).activeNow).toBe(false);
  });

  it('keeps the evidence a suppression overrode, so the override is auditable', () => {
    const kind = {
      calls: 3,
      subagentCalls: 0,
      unlocatedCalls: 0,
      chats: new Map([
        [
          's1',
          {
            id: 's1',
            title: 'a chat',
            agent: 'code',
            openedIn: ROOT,
            openedHere: true,
            calls: 3,
            subagentCalls: 0,
            assumedCwd: 0,
            firstAt: NOW - 60_000,
            lastAt: NOW - 60_000,
            files: new Set([`${ROOT}/src/a.ts`]),
          },
        ],
      ]),
    };
    const live = summariseWrites(kind, { nowMs: NOW, liveWindowMs: 30 * 60 * 1000 });
    expect(live.activeNow).toBe(true);
    expect(live.currentChatIds).toEqual(['s1']);

    const suppressed = summariseWrites(kind, { nowMs: NOW, liveWindowMs: 30 * 60 * 1000, suppressed: true });
    // The override empties the claim and keeps the derivation. A file that says
    // "nobody is writing" with no record of what it overrode cannot be told
    // apart from a bug in the generator.
    expect(suppressed.activeNow).toBe(false);
    expect(suppressed.currentChatIds).toEqual([]);
    expect(suppressed.derivedChatIds).toEqual(['s1']);
    // The archaeology half survives suppression.
    expect(suppressed.lastAt).toBe(new Date(NOW - 60_000).toISOString());
  });

  it('releases readers below the watermark and keeps every writer', () => {
    const old = Date.parse('2026-01-01T00:00:00Z');
    const recent = NOW - 60_000;
    const kind = (lastAt) => ({
      calls: 1,
      subagentCalls: 0,
      unlocatedCalls: 0,
      chats: new Map([
        [
          lastAt === old ? 'stale' : 'fresh',
          {
            id: lastAt === old ? 'stale' : 'fresh',
            title: 't',
            agent: 'code',
            openedIn: ROOT,
            openedHere: true,
            calls: 1,
            subagentCalls: 0,
            assumedCwd: 0,
            firstAt: lastAt,
            lastAt,
            files: new Set(),
          },
        ],
      ]),
    });
    const stale = kind(old);
    const fresh = kind(recent);
    const released = summariseReads(stale, { nowMs: NOW, liveWindowMs: 1, releasedBeforeMs: NOW - 3_600_000 });
    expect(released.chatCount).toBe(0);
    expect(released.lastAtMs).toBeNull();
    expect(released.releasedBefore).toBe(new Date(NOW - 3_600_000).toISOString());
    // A reader newer than the mark is not released.
    expect(summariseReads(fresh, { nowMs: NOW, liveWindowMs: 1, releasedBeforeMs: NOW - 3_600_000 }).chatCount).toBe(1);
    // The call total is untouched: a release hides WHO, never HOW MUCH, so the
    // fact that reads happened survives the release.
    expect(released.calls).toBe(1);

    // Writers are a different structure with no watermark parameter at all, so
    // a release cannot reach them.
    expect(summariseWrites(stale, { nowMs: NOW, liveWindowMs: 1 }).chatCount).toBe(1);
  });

  it('moves the release mark forward only, and carries it across runs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wtinv-release-'));
    const target = join(dir, 'WORKTREES.json');
    const write = (mark) => writeFileSync(target, JSON.stringify({ ownership: { readsReleasedBefore: mark } }), 'utf8');
    try {
      // No file yet: no release has happened, which is the correct first state.
      expect(resolveReadsReleasedBefore(target, null, NOW)).toBe(0);
      write('2026-01-01T00:00:00.000Z');
      expect(resolveReadsReleasedBefore(target, null, NOW)).toBe(Date.parse('2026-01-01T00:00:00.000Z'));
      // A later release advances it.
      expect(resolveReadsReleasedBefore(target, 'now', NOW)).toBe(NOW);
      write(new Date(NOW).toISOString());
      // A release asked for with a cut-off in the PAST cannot un-release readers
      // a later release already removed. Those rows are gone from the document and
      // the mark is the only memory of them.
      expect(resolveReadsReleasedBefore(target, '2020-01-01T00:00:00Z', NOW)).toBe(NOW);
      // An unparseable cut-off is an error, not a silent "now".
      expect(() => resolveReadsReleasedBefore(target, 'last tuesday', NOW)).toThrow(/ISO/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('makes a recent WRITE a stronger liveness claim than a recent message', () => {
    const chatSummary = { ...noChats, lastActivity: null };
    // `derivedChatIds`, not `activeNow`: the classifier reads the signal as it
    // was BEFORE any declared hard state, so an override cannot erase the
    // evidence that justified it.
    const verdict = classify(wt({ ahead: 0, mergedIntoBase: true }), {
      chatSummary,
      chatSessions: [],
      nowMs: NOW,
      writeHistory: { activeNow: true, derivedChatIds: ['s1'] },
    });
    expect(verdict.live).toBe(true);
    expect(verdict.reasons.join(' ')).toContain('wrote a file');
  });

  it('calls a worktree live on recent command I/O alone, with no session and no board record', () => {
    // The case this exists for: an agent opened in the MAIN checkout drove into
    // this worktree and ran commands there. Its `session.directory` is the main
    // checkout, so `chatSummary` cannot see it, and the board is keyed on the
    // branch, so it cannot see it either. Every git fact about the worktree can
    // be correct — clean, merged, nothing ahead — and it is still occupied.
    const verdict = classify(wt({ ahead: 0, mergedIntoBase: true, workingTree: { modified: 0, untracked: 0 } }), {
      chatSummary: { count: 0, lastActivity: null },
      chatSessions: [],
      nowMs: NOW,
      shellHistory: { lastAtMs: NOW - 40 * 60_000, derivedChatIds: [], activeNow: false },
    });
    expect(verdict.live).toBe(true);
    expect(verdict.derivedLive).toBe(true);
    expect(verdict.liveSignals.io).toBe(true);
    expect(verdict.liveSignals.chat).toBe(false);
    expect(verdict.liveSignals.board).toBe(false);
    // The reason has to name the timestamp, because "in-use" with no stated cause
    // is what a reader cannot act on.
    expect(verdict.reasons.join(' ')).toContain('a command ran inside this worktree');
  });

  it('uses the two-hour recent-I/O window for stale-candidate classification', () => {
    const recent = classify(wt({ ahead: 0, mergedIntoBase: true }), {
      chatSummary: { count: 0, lastActivity: null },
      chatSessions: [],
      nowMs: NOW,
      shellHistory: { lastAtMs: NOW - (2 * 60 - 1) * 60_000, derivedChatIds: [] },
    });
    expect(recent.derivedLive).toBe(true);
    expect(recent.liveSignals.io).toBe(true);

    const stale = classify(wt({ ahead: 0, mergedIntoBase: true }), {
      chatSummary: { count: 0, lastActivity: null },
      chatSessions: [],
      nowMs: NOW,
      shellHistory: { lastAtMs: NOW - (2 * 60 + 1) * 60_000, derivedChatIds: [] },
    });
    expect(stale.derivedLive).toBe(false);
    expect(stale.liveSignals.io).toBe(false);
  });

  it('tracks readers without treating inspection as ownership, and honours the read release', () => {
    // Read history is retained separately for audit and can be released, but a
    // reviewer opening a stale worktree must not block its disposal merely by
    // inspecting it.
    const reading = classify(wt({ ahead: 0, mergedIntoBase: true }), {
      chatSummary: { count: 0, lastActivity: null },
      chatSessions: [],
      nowMs: NOW,
      readHistory: { lastAtMs: NOW - 90 * 60_000 },
    });
    expect(reading.live).toBe(false);
    expect(reading.liveSignals.io).toBe(false);

    // A released reader must read as no signal rather than as a standing claim,
    // or every worktree any agent ever inspected becomes permanently in-use.
    const released = classify(wt({ ahead: 0, mergedIntoBase: true }), {
      chatSummary: { count: 0, lastActivity: null },
      chatSessions: [],
      nowMs: NOW,
      readHistory: { lastAtMs: null, releasedBefore: NOW - 60_000 },
    });
    expect(released.derivedLive).toBe(false);
  });

  it('does not let the wide shell-I/O window extend the write liveness window', () => {
    const verdict = classify(wt({ ahead: 0, mergedIntoBase: true }), {
      chatSummary: { count: 0, lastActivity: null },
      chatSessions: [],
      nowMs: NOW,
      writeHistory: { lastAtMs: NOW - 2 * 60 * 60_000, derivedChatIds: [] },
    });
    expect(verdict.live).toBe(false);
    expect(verdict.liveSignals.write).toBe(false);
    expect(verdict.liveSignals.io).toBe(false);
  });

  it('stops calling a worktree live once its I/O falls outside the window', () => {
    const stale = classify(wt({ ahead: 0, mergedIntoBase: true }), {
      chatSummary: { count: 0, lastActivity: null },
      chatSessions: [],
      nowMs: NOW,
      shellHistory: { lastAtMs: NOW - 5 * 60 * 60_000, derivedChatIds: [] },
    });
    expect(stale.derivedLive).toBe(false);
    expect(stale.liveSignals.io).toBe(false);

    // `prunable` must not become reachable through this. A worktree with
    // uncommitted work stays un-prunable whatever its I/O looks like.
    const held = classify(wt({ ahead: 0, mergedIntoBase: true, workingTree: { modified: 3, untracked: 0 } }), {
      chatSummary: { count: 0, lastActivity: null },
      chatSessions: [],
      nowMs: NOW,
      shellHistory: { lastAtMs: NOW - 60_000 },
    });
    expect(held.prunable).toBe(false);
  });

  it('lets a declared hard state outrank every liveness signal, and says so', () => {
    const liveSignal = { count: 1, lastActivity: NOW - 60_000 };
    expect(classify(wt({}), { chatSummary: liveSignal, chatSessions: [], nowMs: NOW }).live).toBe(true);

    const verdict = classify(wt({}), {
      chatSummary: liveSignal,
      chatSessions: [],
      nowMs: NOW,
      boardAgents: [{ agentId: 'feat/x', live: true }],
      liveWritersSuppressed: 'the editor restarted',
    });
    expect(verdict.live).toBe(false);
    expect(verdict.liveSuppressed).toBe(true);
    // Both recency signals are retained, so the file records that something was
    // overridden and what it overrode rather than silently disagreeing.
    expect(verdict.derivedLive).toBe(true);
    expect(verdict.reasons.join(' ')).toContain('the editor restarted');
  });

  it('publishes three histories and the release mark in the document', () => {
    const board = { available: true, dbPath: 'b', claims: new Map(), fileLocks: new Map(), issues: [] };
    const chatAudit = { available: true, dbPath: 'k', byDirectory: new Map(), total: 0, newestSessionAt: 0 };
    const chat = (id, lastAt) => ({
      id,
      title: 't',
      agent: 'code',
      openedIn: '/repo/.kilo/worktrees/example',
      openedHere: true,
      calls: 1,
      subagentCalls: 0,
      assumedCwd: 0,
      firstAt: lastAt,
      lastAt,
      files: new Set(['/repo/.kilo/worktrees/example/src/a.ts']),
    });
    const kind = (id, lastAt) => ({
      calls: 1,
      subagentCalls: 0,
      unlocatedCalls: 0,
      chats: new Map([[id, chat(id, lastAt)]]),
    });
    const writeAudit = {
      available: true,
      dbPath: 'k',
      byWorktree: new Map([
        [
          '/repo/.kilo/worktrees/example',
          {
            key: '/repo/.kilo/worktrees/example',
            path: '/repo/.kilo/worktrees/example',
            write: kind('writer', NOW - 60_000),
            read: kind('reader', NOW - 60_000),
            shell: kind('sheller', NOW - 60_000),
          },
        ],
      ]),
      goneWorktrees: [
        {
          name: 'deleted-one',
          writeCalls: 9,
          chatCount: 1,
          chatIds: ['s2'],
          lastWriteAt: null,
          readCalls: 0,
          readerChatIds: [],
          shellCalls: 0,
          shellChatIds: [],
        },
        {
          name: 'deleted-read-only',
          writeCalls: 0,
          chatCount: 0,
          chatIds: [],
          lastWriteAt: null,
          readCalls: 26,
          readerChatIds: ['r1', 'r2'],
          shellCalls: 0,
          shellChatIds: [],
        },
        {
          name: 'deleted-shell-only',
          writeCalls: 0,
          chatCount: 0,
          chatIds: [],
          lastWriteAt: null,
          readCalls: 0,
          readerChatIds: [],
          shellCalls: 2,
          shellChatIds: ['s3'],
        },
      ],
      attributedWriteCalls: 1,
      totalWriteCalls: 2,
      totalReadCalls: 3,
      totalShellCalls: 4,
      unmapped: { write: 1, read: 2, shell: 3 },
      unmappedBuckets: [{ bucket: 'write:/elsewhere', calls: 1 }],
    };

    const inv = buildInventory({
      worktrees: [wt({ name: 'example' })],
      root: ROOT,
      base: 'main',
      mainHead: 'deadbeef',
      board,
      chatAudit,
      writeAudit,
      nowMs: NOW,
      liveWritersSuppressed: 'the editor restarted',
      readsReleasedBeforeMs: 0,
    });

    const w = inv.worktrees[0];
    // Three structures, and the reader is its own — the release reaches it alone.
    expect(w.writeHistory.chats.map((c) => c.id)).toEqual(['writer']);
    expect(w.readHistory.chats.map((c) => c.id)).toEqual(['reader']);
    expect(w.shellHistory.writeCapableCalls).toBe(1);
    expect(w.writeHistory.derivedChatIds).toEqual(['writer']);
    expect(w.liveSuppressed).toBe(true);

    // A file reporting zero live writers is ambiguous between "nobody is writing"
    // and "every writer is dead", and those two demand opposite responses, so the
    // reason travels with the count.
    expect(inv.ownership.liveWriterCount).toBe(0);
    expect(inv.ownership.suppressed).toBe(true);
    expect(inv.ownership.reason).toBe('the editor restarted');
    expect(inv.ownership.readsReleasedBefore).toBeNull();

    // No `sessions` key any more: it reported every session on the machine,
    // including the ones that never wrote, under a key that said `writes`.
    expect(inv.dataSources.calls.write).toEqual({ total: 2, attributed: 1, unmapped: 1 });
    expect(inv.dataSources.calls.read.unmapped).toBe(2);
    expect(inv.dataSources.calls.shell.unmapped).toBe(3);
    expect(inv.dataSources.calls.sessions).toBeUndefined();
    expect(inv.goneWorktrees).toEqual(writeAudit.goneWorktrees);
    expect(inv.totals.goneWorktreesWithWrites).toBe(1);
    expect(inv.totals.totalShellCalls).toBe(4);

    const summary = formatActivityHistory(inv);
    expect(summary).toContain('1 DELETED worktree(s) with recorded file-write calls');
    expect(summary).toContain(
      'WITH RECORDED ACTIVITY (file writes, reads, and shell calls; 3, sorted by file-write calls)'
    );
    expect(summary).toContain(
      '0 file-write calls · 0 writer chat(s) · 26 read calls · 2 reader chat(s) · 0 shell calls (may write)'
    );
    expect(summary).toContain(
      '0 file-write calls · 0 writer chat(s) · 0 read calls · 0 reader chat(s) · 2 shell calls (may write) · 1 shell chat(s)'
    );
  });
});

describe('shared inventory-path resolver', () => {
  const identityRealpath = (p) => p;
  const repo = resolve('/repo');
  const taskWorktree = join(repo, '.kilo', 'worktrees', 'task');
  const linkedMain = join(repo, '.kilo', 'worktrees', 'main');

  it('parseWorktreeListing: splits porcelain output into records', () => {
    const porcelain = [
      'worktree /repo',
      'HEAD abc123',
      'branch refs/heads/main',
      '',
      'worktree /repo/.kilo/worktrees/task',
      'HEAD def456',
      'branch refs/heads/fix/task',
      '',
      'worktree /repo/.kilo/worktrees/detached',
      'HEAD ghi789',
      'detached',
    ].join('\n');

    const records = parseWorktreeListing(porcelain);
    expect(records).toHaveLength(3);
    expect(records[0]).toEqual({ path: '/repo', branch: 'main', bare: false });
    expect(records[1]).toEqual({ path: '/repo/.kilo/worktrees/task', branch: 'fix/task', bare: false });
    expect(records[2]).toEqual({ path: '/repo/.kilo/worktrees/detached', branch: '(detached)', bare: false });
  });

  it('parseWorktreeListing: marks bare repositories', () => {
    const records = parseWorktreeListing('worktree /repo\nbare\n');
    expect(records).toEqual([{ path: '/repo', branch: '(unknown)', bare: true }]);
  });

  it('parseWorktreeListing: retains a prunable worktree reason', () => {
    const records = parseWorktreeListing(
      'worktree /repo/reused-main\nbranch refs/heads/main\nprunable gitdir file points to a different worktree\n'
    );
    expect(records).toEqual([
      {
        path: '/repo/reused-main',
        branch: 'main',
        bare: false,
        prunableReason: 'gitdir file points to a different worktree',
      },
    ]);
  });

  it('resolveMainWorktreeRoot: returns the main checkout path', () => {
    const run = (cwd, args) => {
      if (args[0] === 'worktree') {
        return { stdout: 'worktree /repo\nbranch refs/heads/main\n' };
      }
      if (args[0] === 'config') throw Object.assign(new Error('config key not found'), { status: 1 });
      if (args[0] === 'rev-parse') return { stdout: '/repo/.git' };
      if (args[0] === 'symbolic-ref') return { stdout: 'main' };
      return { stdout: '' };
    };
    expect(resolveMainWorktreeRoot('/repo/.kilo/worktrees/task', { run, realpath: identityRealpath })).toBe('/repo');
  });

  it('resolveMainWorktreeRoot: selects the registered replacement when recovery preserves duplicate main worktrees', () => {
    const oldMain = '/repo/.kilo/worktrees/landing-main-damaged';
    const replacementMain = '/repo/.kilo/worktrees/landing-main-fresh';
    const replacementGitDir = '/repo/.git/worktrees/landing-main-fresh';
    const identityPath = join(replacementGitDir, 'kilo-main-worktree-identity');
    const run = (cwd, args) => {
      if (args[0] === 'worktree') {
        return {
          stdout: `worktree ${oldMain}\nbranch refs/heads/main\n\nworktree ${replacementMain}\nbranch refs/heads/main\n`,
        };
      }
      if (args[0] === 'config') {
        const values = {
          'ph.mainWorktreeGitDir': replacementGitDir,
          'ph.mainWorktreePath': replacementMain,
          'ph.mainWorktreeIdentity': 'replacement-identity',
        };
        return { stdout: values[args[3]] ?? '' };
      }
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) return { stdout: '/repo/.git' };
      if (args[0] === 'rev-parse' && args.includes('--absolute-git-dir')) {
        return { stdout: cwd === replacementMain ? replacementGitDir : '/repo/.git/worktrees/landing-main-damaged' };
      }
      if (args[0] === 'symbolic-ref') return { stdout: 'main' };
      return { stdout: '' };
    };
    const options = {
      run,
      realpath: identityRealpath,
      readFile: (path) => (path === identityPath ? 'replacement-identity\n' : ''),
    };

    expect(resolveMainWorktreeRoot('/repo/.kilo/worktrees/task', options)).toBe(replacementMain);
    expect(resolveInventoryPath('/repo/.kilo/worktrees/task', options)).toBe(join(replacementMain, 'WORKTREES.json'));
  });

  it('resolveMainWorktreeRoot: fails closed when the registered replacement identity does not match', () => {
    const replacementMain = '/repo/.kilo/worktrees/landing-main-fresh';
    const replacementGitDir = '/repo/.git/worktrees/landing-main-fresh';
    const run = (cwd, args) => {
      if (args[0] === 'worktree') {
        return {
          stdout: `worktree /repo/.kilo/worktrees/landing-main-damaged\nbranch refs/heads/main\n\nworktree ${replacementMain}\nbranch refs/heads/main\n`,
        };
      }
      if (args[0] === 'config') {
        const values = {
          'ph.mainWorktreeGitDir': replacementGitDir,
          'ph.mainWorktreePath': replacementMain,
          'ph.mainWorktreeIdentity': 'expected-identity',
        };
        return { stdout: values[args[3]] ?? '' };
      }
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) return { stdout: '/repo/.git' };
      if (args[0] === 'rev-parse' && args.includes('--absolute-git-dir')) return { stdout: replacementGitDir };
      if (args[0] === 'symbolic-ref') return { stdout: 'main' };
      return { stdout: '' };
    };
    const options = { run, realpath: identityRealpath, readFile: () => 'stale-identity\n' };

    expect(resolveMainWorktreeRoot('/repo/.kilo/worktrees/task', options)).toBeNull();
    expect(resolveInventoryPath('/repo/.kilo/worktrees/task', options)).toBeNull();
  });

  it('resolveMainWorktreeRoot: refuses to guess when a saved main identity is partial', () => {
    const run = (_cwd, args) => {
      if (args[0] === 'worktree') return { stdout: 'worktree /repo\nbranch refs/heads/main\n' };
      if (args[0] === 'config' && args[3] === 'ph.mainWorktreePath') return { stdout: '/repo' };
      if (args[0] === 'config') throw Object.assign(new Error('config key not found'), { status: 1 });
      return { stdout: '' };
    };

    expect(resolveMainWorktreeRoot('/repo/.kilo/worktrees/task', { run, realpath: identityRealpath })).toBeNull();
    expect(resolveInventoryPath('/repo/.kilo/worktrees/task', { run, realpath: identityRealpath })).toBeNull();
  });

  it('resolveMainWorktreeRoot: fails closed when main identity config cannot be read', () => {
    const run = (_cwd, args) => {
      if (args[0] === 'worktree') return { stdout: 'worktree /repo\nbranch refs/heads/main\n' };
      if (args[0] === 'config') throw Object.assign(new Error('config file is unreadable'), { status: 128 });
      return { stdout: '/repo/.git' };
    };

    expect(resolveMainWorktreeRoot('/repo/.kilo/worktrees/task', { run, realpath: identityRealpath })).toBeNull();
    expect(resolveInventoryPath('/repo/.kilo/worktrees/task', { run, realpath: identityRealpath })).toBeNull();
  });

  it('resolveMainWorktreeRoot: fails closed when saved identity keys exist but are empty', () => {
    const run = (_cwd, args) => {
      if (args[0] === 'worktree') return { stdout: 'worktree /repo\nbranch refs/heads/main\n' };
      if (args[0] === 'config') return { stdout: '' };
      return { stdout: '/repo/.git' };
    };

    expect(resolveMainWorktreeRoot('/repo/.kilo/worktrees/task', { run, realpath: identityRealpath })).toBeNull();
    expect(resolveInventoryPath('/repo/.kilo/worktrees/task', { run, realpath: identityRealpath })).toBeNull();
  });

  it('resolveMainWorktreeRoot: accepts a detached checkout with a matching registered identity', () => {
    const detachedMain = '/repo/.kilo/worktrees/landing-main-detached';
    const mainGitDir = '/repo/.git/worktrees/landing-main-detached';
    const identityPath = join(mainGitDir, 'kilo-main-worktree-identity');
    const run = (cwd, args) => {
      if (args[0] === 'worktree') return { stdout: `worktree ${detachedMain}\nHEAD abc123\ndetached\n` };
      if (args[0] === 'config') {
        const values = {
          'ph.mainWorktreeGitDir': mainGitDir,
          'ph.mainWorktreePath': detachedMain,
          'ph.mainWorktreeIdentity': 'detached-identity',
        };
        return { stdout: values[args[3]] ?? '' };
      }
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) return { stdout: '/repo/.git' };
      if (args[0] === 'rev-parse' && args.includes('--absolute-git-dir')) return { stdout: mainGitDir };
      if (args[0] === 'symbolic-ref') throw Object.assign(new Error('detached HEAD'), { status: 1 });
      return { stdout: '' };
    };
    const options = {
      run,
      realpath: identityRealpath,
      readFile: (path) => (path === identityPath ? 'detached-identity\n' : ''),
    };

    expect(resolveMainWorktreeRoot('/repo/.kilo/worktrees/task', options)).toBe(detachedMain);
    expect(resolveInventoryPath('/repo/.kilo/worktrees/task', options)).toBe(join(detachedMain, 'WORKTREES.json'));
  });

  it('resolveMainWorktreeRoot: rejects a prunable main even when its path resolves', () => {
    const run = (_cwd, args) => {
      if (args[0] === 'worktree') {
        return {
          stdout:
            'worktree /repo/reused-main\nbranch refs/heads/main\nprunable gitdir file points to a different worktree\n',
        };
      }
      if (args[0] === 'config') throw Object.assign(new Error('config key not found'), { status: 1 });
      return { stdout: '' };
    };
    expect(resolveMainWorktreeRoot('/repo/.kilo/worktrees/task', { run, realpath: identityRealpath })).toBeNull();
  });

  it('resolveMainWorktreeRoot: rejects an unmarked main path reused by another repository', () => {
    const reusedMain = '/repo/reused-main';
    const run = (cwd, args) => {
      if (args[0] === 'worktree') {
        return {
          stdout: `worktree /repo\nbranch refs/heads/feature\n\nworktree ${reusedMain}\nbranch refs/heads/main\n`,
        };
      }
      if (args[0] === 'config') throw Object.assign(new Error('config key not found'), { status: 1 });
      if (args[0] === 'rev-parse') {
        return { stdout: cwd === reusedMain ? '/foreign/.git' : '/repo/.git' };
      }
      if (args[0] === 'symbolic-ref') return { stdout: 'main' };
      return { stdout: '' };
    };
    const options = { run, realpath: identityRealpath };

    expect(resolveMainWorktreeRoot('/repo/.kilo/worktrees/task', options)).toBeNull();
    expect(resolveInventoryPath('/repo/.kilo/worktrees/task', options)).toBeNull();
  });

  it.each([
    ['a different repository common directory', { mainCommonDir: '/other/.git' }],
    [
      'a registered path absent from the worktree roster',
      { roster: 'worktree /repo/.kilo/worktrees/landing-main-damaged\nbranch refs/heads/main\n' },
    ],
    ['a designated checkout on a different branch', { mainBranch: 'feature' }],
    ['a relative registered path', { config: { 'ph.mainWorktreePath': 'relative/main' } }],
    [
      'an unavailable private identity marker',
      { identityReadError: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) },
    ],
    [
      'a failed symbolic-ref command other than detached HEAD',
      { symbolicRefError: Object.assign(new Error('corrupt repository'), { status: 128 }) },
    ],
  ])('resolveMainWorktreeRoot: fails closed for %s', (_label, overrides) => {
    const mainPath = '/repo/.kilo/worktrees/landing-main-fresh';
    const gitDir = '/repo/.git/worktrees/landing-main-fresh';
    const values = {
      'ph.mainWorktreeGitDir': gitDir,
      'ph.mainWorktreePath': mainPath,
      'ph.mainWorktreeIdentity': 'registered-identity',
      ...overrides.config,
    };
    const run = (cwd, args) => {
      if (args[0] === 'worktree') {
        return {
          stdout: overrides.roster ?? `worktree ${mainPath}\nbranch refs/heads/main\n`,
        };
      }
      if (args[0] === 'config') return { stdout: values[args[3]] ?? '' };
      if (args[0] === 'rev-parse' && args.includes('--git-common-dir')) {
        return { stdout: cwd === mainPath ? (overrides.mainCommonDir ?? '/repo/.git') : '/repo/.git' };
      }
      if (args[0] === 'rev-parse' && args.includes('--absolute-git-dir')) return { stdout: gitDir };
      if (args[0] === 'symbolic-ref') {
        if (overrides.symbolicRefError) throw overrides.symbolicRefError;
        return { stdout: overrides.mainBranch ?? 'main' };
      }
      return { stdout: '' };
    };
    const options = {
      run,
      realpath: identityRealpath,
      readFile: () => {
        if (overrides.identityReadError) throw overrides.identityReadError;
        return 'registered-identity\n';
      },
    };

    expect(resolveMainWorktreeRoot('/repo/.kilo/worktrees/task', options)).toBeNull();
    expect(resolveInventoryPath('/repo/.kilo/worktrees/task', options)).toBeNull();
  });

  it('resolveMainWorktreeRoot: returns null when no main worktree exists', () => {
    const run = (_cwd, args) => {
      if (args[0] === 'worktree') return { stdout: 'worktree /repo\nbranch refs/heads/feature\n' };
      if (args[0] === 'config') throw Object.assign(new Error('config key not found'), { status: 1 });
      return { stdout: '' };
    };
    expect(resolveMainWorktreeRoot('/repo', { run, realpath: identityRealpath })).toBeNull();
  });

  it.each([
    ['missing', 'worktree /missing/main\nbranch refs/heads/main\n'],
    ['ambiguous', 'worktree /repo/main-a\nbranch refs/heads/main\n\nworktree /repo/main-b\nbranch refs/heads/main\n'],
    [
      'prunable',
      'worktree /repo/reused-main\nbranch refs/heads/main\nprunable gitdir file points to a different worktree\n',
    ],
  ])('resolveInventoryPath: refuses a %s main worktree rather than falling back', (label, worktreeListing) => {
    const asked = [];
    const run = (_cwd, args) => {
      asked.push(args);
      if (args[0] === 'worktree') return { stdout: worktreeListing };
      if (args[0] === 'config') throw Object.assign(new Error('config key not found'), { status: 1 });
      if (args[0] === 'rev-parse') return { stdout: '/repo/.git\n' };
      if (args[0] === 'symbolic-ref') return { stdout: 'main\n' };
      return { stdout: '' };
    };
    const realpath = (p) => {
      if (p === '/repo/.git') return p;
      if (label === 'missing') throw new Error('main checkout does not exist');
      return p;
    };

    expect(resolveInventoryPath('/repo/.kilo/worktrees/task', { run, realpath })).toBeNull();
    expect(asked.filter((args) => args[0] === 'worktree')).toEqual([['worktree', 'list', '--porcelain']]);
  });

  it('resolveInventoryPath: returns the main checkout path', () => {
    const run = (_cwd, args) => {
      if (args[0] === 'worktree') return { stdout: `worktree ${repo}\nbranch refs/heads/main\n` };
      if (args[0] === 'config') throw Object.assign(new Error('config key not found'), { status: 1 });
      if (args[0] === 'rev-parse') return { stdout: join(repo, '.git') };
      if (args[0] === 'symbolic-ref') return { stdout: 'main' };
      return { stdout: '' };
    };
    expect(resolveInventoryPath(taskWorktree, { run, realpath: identityRealpath })).toBe(join(repo, 'WORKTREES.json'));
  });

  it('resolveInventoryPath: returns the linked main worktree when main is not the primary', () => {
    const run = (_cwd, args) => {
      if (args[0] === 'worktree') {
        return {
          stdout: `worktree ${repo}\nbranch refs/heads/feature\n\nworktree ${linkedMain}\nbranch refs/heads/main\n`,
        };
      }
      if (args[0] === 'config') throw Object.assign(new Error('config key not found'), { status: 1 });
      if (args[0] === 'rev-parse') return { stdout: join(repo, '.git') };
      if (args[0] === 'symbolic-ref') return { stdout: 'main' };
      return { stdout: '' };
    };
    expect(resolveInventoryPath(taskWorktree, { run, realpath: identityRealpath })).toBe(
      join(linkedMain, 'WORKTREES.json')
    );
  });

  it('resolveInventoryPath: bases fallback and main lookup on one roster snapshot', () => {
    let rosterCalls = 0;
    const run = (_cwd, args) => {
      if (args[0] === 'worktree') {
        rosterCalls += 1;
        return {
          stdout:
            rosterCalls === 1
              ? `worktree ${repo}\nbranch refs/heads/feature\n`
              : `worktree ${repo}\nbranch refs/heads/feature\n\nworktree ${linkedMain}\nbranch refs/heads/main\n`,
        };
      }
      if (args[0] === 'config') throw Object.assign(new Error('config key not found'), { status: 1 });
      if (args[0] === 'rev-parse') return { stdout: join(repo, '.git') };
      if (args[0] === 'symbolic-ref') return { stdout: 'main' };
      return { stdout: '' };
    };

    expect(resolveInventoryPath(taskWorktree, { run, realpath: identityRealpath })).toBe(join(repo, 'WORKTREES.json'));
    expect(rosterCalls).toBe(1);
  });

  it('resolveRepositoryRoot: keeps storage rooted at the primary checkout with linked main', () => {
    const run = (_cwd, args) => ({
      stdout:
        args[0] === 'worktree'
          ? 'worktree /repo\nbranch refs/heads/feature\n\nworktree /repo/.kilo/worktrees/main\nbranch refs/heads/main\n'
          : '/repo/.git\n',
    });
    expect(resolveRepositoryRoot('/repo/.kilo/worktrees/task', { run, realpath: identityRealpath })).toBe('/repo');
  });

  it('resolveRepositoryRoot: uses the primary checkout with an external common directory', () => {
    const run = (_cwd, args) => ({
      stdout: args[0] === 'worktree' ? 'worktree /repo/project\nbranch refs/heads/main\n' : '/metadata/project\n',
    });
    expect(resolveRepositoryRoot('/repo/project', { run, realpath: identityRealpath })).toBe('/repo/project');
  });

  it('resolveRepositoryRoot: uses the bare repository path for a bare primary entry', () => {
    const run = () => ({ stdout: 'worktree /repo/project.git\nbare\n' });
    expect(resolveRepositoryRoot('/repo/project.git', { run, realpath: identityRealpath })).toBe('/repo/project.git');
  });

  it('resolveInventoryPath: returns null outside a repository', () => {
    const run = () => {
      throw new Error('not a git repository');
    };
    expect(resolveInventoryPath('/somewhere', { run, realpath: identityRealpath })).toBeNull();
  });
});

describe('readBoard: a board it cannot query', () => {
  /**
   * The module header promises that "every function here returns an empty result
   * rather than throwing", on the grounds that an inventory which cannot be
   * generated is a worse tool than one that generates and says the board was
   * unavailable. `readBoard` was `try { … } finally` with no `catch`, so any
   * query error escaped `main()` and the generator died having written nothing.
   */
  it('degrades to unavailable, and says why, instead of throwing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wtinv-broken-'));
    const dbPath = join(dir, 'board.db');
    const db = new DatabaseSync(dbPath);
    // Opens fine. Cannot be queried: `claims` is a table of nonsense, so the very
    // first SELECT in `readBoard` throws. This is the shape a board has after a
    // partial migration, which is exactly the case the promise is about.
    db.exec('CREATE TABLE claims (nonsense TEXT)');
    db.close();

    const board = readBoard(dir, { nowMs: NOW, dbPath });
    expect(board.available).toBe(false);
    expect(board.claims.size).toBe(0);
    expect(board.fileLocks.size).toBe(0);
    expect(board.issues).toEqual([]);
    // "board unavailable" and "board broken" are different states, so the reason
    // is reported rather than swallowed.
    expect(board.error).toBeTruthy();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('classifyBranchOnlyRef', () => {
  it('classifies a branch whose tip is already on the base as an ancestor', async () => {
    const dir = makeRepo();
    try {
      execFileSync('git', ['branch', 'early', 'main~1'], { cwd: dir, stdio: 'ignore' });
      const mainHead = execFileSync('git', ['rev-parse', 'main'], { cwd: dir, encoding: 'utf8' }).trim();

      const result = await __testables.classifyBranchOnlyRef(dir, branchRefRecord(dir, 'early'), mainHead);

      expect(result.category).toBe(BRANCH_ONLY_REF_CATEGORY.ANCESTOR);
      expect(result.isAncestor).toBe(true);
      expect(result.cherryPlusCount).toBe(null);
      expect(result.ahead).toBe(0);
      expect(result.behind).toBe(1);
      expect(result.reason).toMatch(/ancestor/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts unmatched non-merge patches without calling them live work', async () => {
    const dir = makeRepo();
    try {
      const mainHead = execFileSync('git', ['rev-parse', 'main'], { cwd: dir, encoding: 'utf8' }).trim();

      const result = await __testables.classifyBranchOnlyRef(dir, branchRefRecord(dir, 'side'), mainHead);

      expect(result.category).toBe(BRANCH_ONLY_REF_CATEGORY.UNMATCHED_PATCHES);
      expect(result.isAncestor).toBe(false);
      expect(result.cherryPlusCount).toBe(2);
      expect(result.ahead).toBe(2);
      expect(result.reason).toMatch(/unmatched non-merge commit patches/i);
      expect(result.reason).not.toMatch(/live work/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats zero cherry patches as an unresolved observation when a merge adds novel tree content', async () => {
    // `git cherry` omits merge commits. Add a resolution file while a merge is
    // paused before commit: the resulting branch is not an ancestor of main,
    // yet cherry reports no unmatched non-merge patches and the tree differs.
    const dir = makeRepo();
    try {
      const g = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });

      g('branch', 'pe', 'main~1');
      g('checkout', '--quiet', 'pe');
      g('merge', '--no-ff', '--no-commit', 'main');
      writeFileSync(join(dir, 'merge-resolution.txt'), 'content introduced by the merge resolution\n');
      g('add', 'merge-resolution.txt');
      g('commit', '--quiet', '-m', 'merge main with a resolution');

      const mainHead = execFileSync('git', ['rev-parse', 'main'], { cwd: dir, encoding: 'utf8' }).trim();

      const result = await __testables.classifyBranchOnlyRef(dir, branchRefRecord(dir, 'pe'), mainHead);

      expect(result.category).toBe(BRANCH_ONLY_REF_CATEGORY.ZERO_CHERRY_PATCHES);
      expect(result.isAncestor).toBe(false);
      expect(result.cherryPlusCount).toBe(0);
      expect(result.ahead).toBe(1);
      expect(result.reason).toMatch(/does not establish tree equivalence/i);
      expect(
        execFileSync('git', ['show', `${result.tip.sha}:merge-resolution.txt`], { cwd: dir, encoding: 'utf8' })
      ).toBe('content introduced by the merge resolution\n');
      expect(() =>
        execFileSync('git', ['cat-file', '-e', 'main:merge-resolution.txt'], { cwd: dir, stdio: 'ignore' })
      ).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies a branch pinned to the base tip as an ancestor with zero drift', async () => {
    // A branch created at the same commit as main has ahead=0 and behind=0 —
    // the trivial ancestor case, distinct from the merge-only patch-equivalent
    // case above where the tip differs but the patch matches.
    const dir = makeRepo();
    try {
      execFileSync('git', ['branch', 'pinned', 'main'], { cwd: dir, stdio: 'ignore' });
      const mainHead = execFileSync('git', ['rev-parse', 'main'], { cwd: dir, encoding: 'utf8' }).trim();

      const result = await __testables.classifyBranchOnlyRef(dir, branchRefRecord(dir, 'pinned'), mainHead);

      expect(result.category).toBe(BRANCH_ONLY_REF_CATEGORY.ANCESTOR);
      expect(result.isAncestor).toBe(true);
      expect(result.ahead).toBe(0);
      expect(result.behind).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('listBranchOnlyRefs', () => {
  it('lists branches with no registered worktree', async () => {
    const dir = makeRepo();
    try {
      execFileSync('git', ['branch', 'early', 'main~1'], { cwd: dir, stdio: 'ignore' });
      const mainHead = execFileSync('git', ['rev-parse', 'main'], { cwd: dir, encoding: 'utf8' }).trim();

      const result = await listBranchOnlyRefs(dir, { base: mainHead });

      expect(result.map((r) => r.name).sort()).toEqual(['early', 'side']);
      expect(result.every((r) => r.category !== undefined)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits a linked worktree branch with a same-named tag', async () => {
    const dir = makeRepo();
    try {
      const mainHead = execFileSync('git', ['rev-parse', 'main'], { cwd: dir, encoding: 'utf8' }).trim();
      const branch = 'release/feature';
      const worktreePath = join(dir, 'held-release-feature');
      execFileSync('git', ['branch', branch, 'main~1'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['tag', branch, 'main'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['worktree', 'add', '--quiet', worktreePath, branch], { cwd: dir, stdio: 'ignore' });

      const result = await listBranchOnlyRefs(dir, { base: mainHead });

      expect(result.map((r) => r.name)).not.toContain('main');
      expect(result.map((r) => r.name)).not.toContain(branch);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sorts unresolved zero-cherry cases before unmatched patches and ancestors', async () => {
    const dir = makeRepo();
    try {
      const g = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });

      // Zero cherry patches: a merge-only branch whose tip differs from main.
      g('branch', 'pe', 'main~1');
      g('checkout', '--quiet', 'pe');
      g('merge', '--no-ff', '--quiet', '-m', 'merge main into pe', 'main');

      // Ancestor: branch pinned to main^1 (reachable from main).
      g('branch', 'early', 'main~1');

      g('checkout', '--quiet', 'main');

      const mainHead = execFileSync('git', ['rev-parse', 'main'], { cwd: dir, encoding: 'utf8' }).trim();
      const result = await listBranchOnlyRefs(dir, { base: mainHead });

      const categories = result.map((r) => r.category);
      const zeroCherryIdx = categories.indexOf(BRANCH_ONLY_REF_CATEGORY.ZERO_CHERRY_PATCHES);
      const unmatchedIdx = categories.indexOf(BRANCH_ONLY_REF_CATEGORY.UNMATCHED_PATCHES);
      const ancestorIdx = categories.indexOf(BRANCH_ONLY_REF_CATEGORY.ANCESTOR);

      expect(zeroCherryIdx).toBeGreaterThanOrEqual(0);
      expect(unmatchedIdx).toBeGreaterThanOrEqual(0);
      expect(ancestorIdx).toBeGreaterThanOrEqual(0);
      expect(zeroCherryIdx).toBeLessThan(unmatchedIdx);
      expect(unmatchedIdx).toBeLessThan(ancestorIdx);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies refs as unknown when the base cannot be resolved, not as empty', async () => {
    const dir = makeRepo();
    try {
      const result = await listBranchOnlyRefs(dir, { base: 'does-not-exist' });
      expect(result.every((r) => r.category === BRANCH_ONLY_REF_CATEGORY.UNKNOWN)).toBe(true);
      expect(result.every((r) => r.isAncestor === null)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('includes an unheld branch even when it is the selected base', async () => {
    const dir = makeRepo();
    try {
      const baseHead = execFileSync('git', ['rev-parse', 'side'], { cwd: dir, encoding: 'utf8' }).trim();
      const result = await listBranchOnlyRefs(dir, { base: baseHead });
      const selectedBase = result.find((ref) => ref.name === 'side');

      expect(selectedBase).toBeDefined();
      expect(selectedBase.category).toBe(BRANCH_ONLY_REF_CATEGORY.ANCESTOR);
      expect(selectedBase.ahead).toBe(0);
      expect(selectedBase.behind).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses the captured worktree roster when excluding held branch refs', async () => {
    const dir = makeRepo();
    try {
      const mainHead = execFileSync('git', ['rev-parse', 'main'], { cwd: dir, encoding: 'utf8' }).trim();
      const sideHead = execFileSync('git', ['rev-parse', 'side'], { cwd: dir, encoding: 'utf8' }).trim();
      const worktreeRoster = [
        { path: dir, head: mainHead, branch: 'main' },
        { path: join(dir, 'linked-side'), head: sideHead, branch: 'side' },
      ];

      const result = await listBranchOnlyRefs(dir, { base: mainHead, worktreeRoster });

      expect(result.map((ref) => ref.name)).not.toContain('side');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws when local branch enumeration fails instead of reporting zero branches', async () => {
    const dir = makeRepo();
    try {
      await expect(listBranchOnlyRefs(dir, { base: 'main', gitRunner: () => null })).rejects.toThrow(
        /for-each-ref failed/i
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects malformed branch metadata instead of skipping an incomplete inventory', async () => {
    const dir = makeRepo();
    try {
      for (const output of ['partial-record', 'feature\0not-a-sha\0subject\0date\0author\0']) {
        await expect(listBranchOnlyRefs(dir, { base: 'main', gitRunner: () => output })).rejects.toThrow(
          /malformed local branch metadata|invalid local branch name or object ID/i
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('inventory base validation', () => {
  it.each([null, '', '  ', 42])('rejects an unresolved base %s before collecting', async (base) => {
    await expect(collectWorktrees('/unused', { base, worktreeRoster: [] })).rejects.toThrow(/resolved, non-empty base/);
    expect(() => collectWorktreesSync('/unused', { base })).toThrow(/resolved, non-empty base/);
  });

  it('rejects an unresolved base before it uses the working directory or runs Git', async () => {
    // A non-string cwd makes `resolve(cwd)` throw, so the base error can only win when the check comes first.
    await expect(collectWorktrees(42, { base: null, worktreeRoster: [] })).rejects.toThrow(/resolved, non-empty base/);
    expect(() => collectWorktreesSync(42, { base: null })).toThrow(/resolved, non-empty base/);
  });

  it.each(['HEAD', 'refs/heads/main', 'sha'])('still collects against the resolved base %s', async (form) => {
    const dir = makeRepo();
    try {
      const base =
        form === 'sha' ? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim() : form;
      const [asyncWorktree] = await collectWorktrees(dir, { base });
      const [syncWorktree] = collectWorktreesSync(dir, { base });

      expect(asyncWorktree).toMatchObject({ ahead: 0, behind: 0, mergedIntoBase: true });
      expect(syncWorktree).toMatchObject({ ahead: 0, behind: 0, mergedIntoBase: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveBaseRef', () => {
  it('uses a fully qualified default ref and rejects ambiguous short names', () => {
    const dir = makeRepo();
    try {
      execFileSync('git', ['tag', 'main', 'side'], { cwd: dir, stdio: 'ignore' });

      expect(resolveBaseRef(dir)).toBe('refs/heads/main');
      expect(resolveBaseRef(dir, ['refs/heads/main'])).toBe('refs/heads/main');
      expect(() => resolveBaseRef(dir, ['main'])).toThrow(/ambiguous base ref .*refs\/heads\/main.*refs\/tags\/main/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to the fully qualified origin main ref when local main is absent', () => {
    const dir = makeRepo();
    try {
      const sideHead = execFileSync('git', ['rev-parse', 'side'], { cwd: dir, encoding: 'utf8' }).trim();
      execFileSync('git', ['checkout', '--quiet', 'side'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['branch', '-D', 'main'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['update-ref', 'refs/remotes/origin/main', sideHead], { cwd: dir, stdio: 'ignore' });

      expect(resolveBaseRef(dir)).toBe('refs/remotes/origin/main');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('expands unique short branch and remote-tracking refs before resolving', () => {
    const dir = makeRepo();
    try {
      const mainHead = execFileSync('git', ['rev-parse', 'main'], { cwd: dir, encoding: 'utf8' }).trim();
      execFileSync('git', ['update-ref', 'refs/remotes/origin/release', mainHead], { cwd: dir, stdio: 'ignore' });

      expect(resolveBaseRef(dir, ['side'])).toBe('refs/heads/side');
      expect(resolveBaseRef(dir, ['origin/release'])).toBe('refs/remotes/origin/release');
      expect(resolveBaseRef(dir, ['side~1'])).toBe('refs/heads/side~1');
      expect(resolveBaseRef(dir, ['refs/heads/side~1'])).toBe('refs/heads/side~1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reduces qualified refs and symbolic remote HEADs to merge-advisory names', () => {
    const dir = makeRepo();
    try {
      execFileSync('git', ['commit', '--allow-empty', '--quiet', '-m', "Merge branch 'main' into topic"], {
        cwd: dir,
        stdio: 'ignore',
      });
      const mainHead = execFileSync('git', ['rev-parse', 'main'], { cwd: dir, encoding: 'utf8' }).trim();
      execFileSync('git', ['update-ref', 'refs/remotes/origin/main', mainHead], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], {
        cwd: dir,
        stdio: 'ignore',
      });

      expect(baseRefName(dir, 'refs/heads/main')).toBe('main');
      expect(baseRefName(dir, 'refs/remotes/origin/main')).toBe('main');
      expect(baseRefName(dir, 'refs/remotes/origin/release/feature')).toBe('release/feature');
      expect(baseRefName(dir, 'refs/heads/feature/ref~2')).toBe('feature/ref');
      expect(baseRefName(dir, 'refs/remotes/origin/HEAD')).toBe('main');
      expect(resolveBaseRef(dir, ['refs/remotes/origin/HEAD'])).toBe('refs/remotes/origin/main');
      expect(resolveBaseRef(dir, ['origin/HEAD'])).toBe('refs/remotes/origin/main');
      expect(baseRefName(dir, 'refs/remotes/origin/missing/HEAD')).toBe(null);
      expect(historicalNameCollisions(dir, mainHead, null).size).toBe(0);

      execFileSync('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'HEAD'], {
        cwd: dir,
        stdio: 'ignore',
      });
      expect(resolveBaseRef(dir, ['refs/remotes/origin/HEAD'])).toBe(null);
      expect(baseRefName(dir, 'refs/remotes/origin/HEAD')).toBe(null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('sameWorktreeRoster', () => {
  it('ignores output ordering but detects worktree identity changes', () => {
    const main = { path: '/repo', head: 'a', branch: 'main' };
    const linked = { path: '/repo/.kilo/worktrees/side', head: 'b', branch: 'side', locked: true };

    expect(sameWorktreeRoster([main, linked], [linked, main])).toBe(true);
    expect(sameWorktreeRoster([main, linked], [main, { ...linked, branch: 'other' }])).toBe(false);
  });
});

describe('readBoard reads one snapshot (PEWORK-1296)', () => {
  const NOW_MS = Date.parse('2026-12-24T12:00:00.000Z');
  const LATER = '2026-12-24T13:00:00.000Z';
  let dir;
  let dbPath;
  let writer;

  const holdLock =
    "INSERT INTO file_locks (path, agent_id, worktree, expires_at, released_at) VALUES ('a.ts','a1','/w'," +
    `'${LATER}', NULL)`;
  const holdClaim =
    "INSERT INTO claims (issue_id, agent_id, worktree, branch, lease_until, released_at) VALUES ('I-1','a1','/w','b'," +
    `'${LATER}', NULL)`;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ph-board-snapshot-'));
    dbPath = join(dir, 'board.db');
    writer = new DatabaseSync(dbPath);
    writer.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE issues (id TEXT, title TEXT, scope TEXT, status TEXT, priority TEXT, origin TEXT);
      CREATE TABLE claims (issue_id TEXT, agent_id TEXT, worktree TEXT, branch TEXT, lease_until TEXT, released_at TEXT);
      CREATE TABLE file_locks (path TEXT, agent_id TEXT, worktree TEXT, expires_at TEXT, released_at TEXT);
      CREATE TABLE issue_locks (issue_id TEXT, path TEXT, agent_id TEXT, created_at TEXT);
      CREATE TABLE agents (agent_id TEXT, kind TEXT, worktree TEXT, branch TEXT, session_id TEXT, last_seen TEXT);`);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Commits `swap` from the second connection just before the reader queries the locks.
  function readAcross(swap) {
    const original = DatabaseSync.prototype.prepare;
    let swapped = false;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function prepare(sql) {
      if (!swapped && this !== writer && /FROM file_locks/.test(sql)) {
        swapped = true;
        writer.exec(`BEGIN IMMEDIATE; ${swap}; COMMIT`);
      }
      return original.call(this, sql);
    });
    const board = readBoard(process.cwd(), { nowMs: NOW_MS, dbPath });
    expect(swapped).toBe(true);
    return board;
  }

  it('never reports an owned worktree as clear while ownership moves from a lock to a claim', () => {
    writer.exec(holdLock);
    const board = readAcross(`DELETE FROM file_locks; ${holdClaim}`);
    expect(board.error).toBeUndefined();
    expect([board.claims.size, board.fileLocks.size]).toEqual([0, 1]);
  });

  it('keeps one side whole while ownership moves from a claim to a lock', () => {
    writer.exec(holdClaim);
    const board = readAcross(`DELETE FROM claims; ${holdLock}`);
    expect([board.claims.size, board.fileLocks.size]).toEqual([1, 0]);
  });

  it('closes the snapshot so a later read and the writer see current state', () => {
    writer.exec(holdLock);
    readAcross('DELETE FROM file_locks');
    vi.restoreAllMocks();
    // A reader that kept its transaction open would make this checkpoint report busy.
    expect(writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy).toBe(0);
    expect(readBoard(process.cwd(), { nowMs: NOW_MS, dbPath }).fileLocks.size).toBe(0);
  });

  it('reports unavailable, not clear, when a query inside the snapshot fails', () => {
    writer.exec(holdClaim);
    writer.exec('DROP TABLE agents');
    const board = readBoard(process.cwd(), { nowMs: NOW_MS, dbPath });
    expect(board.available).toBe(false);
    expect(writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy).toBe(0);
  });

  // Commits `swap` from the second connection just before the reader prepares a statement matching `boundary`.
  // A rollback-journal commit cannot finish while the reader holds its snapshot, so that error is returned, not thrown.
  function readAcrossAt(boundary, swap) {
    const original = DatabaseSync.prototype.prepare;
    let swapped = false;
    let swapError = null;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function prepare(sql) {
      if (!swapped && this !== writer && boundary.test(sql)) {
        swapped = true;
        try {
          writer.exec(`BEGIN IMMEDIATE; ${swap}; COMMIT`);
        } catch (error) {
          swapError = error;
          writer.exec('ROLLBACK');
        }
      }
      return original.call(this, sql);
    });
    const board = readBoard(process.cwd(), { nowMs: NOW_MS, dbPath });
    expect(swapped).toBe(true);
    return { board, swapError };
  }

  const issueRow = (status) => `INSERT INTO issues VALUES ('I-1','title','scope','${status}','p','origin')`;
  const lockAttribution = "INSERT INTO issue_locks VALUES ('I-1','a.ts','a1','2026-12-24T11:00:00.000Z')";
  const liveAgent = "INSERT INTO agents VALUES ('a1','kilo','/w','b','run-1','2026-12-24T11:59:00.000Z')";

  it('reads the issues in the same snapshot as the claims', () => {
    writer.exec(`${issueRow('claimed')}; ${holdClaim}`);
    const { board } = readAcrossAt(/FROM claims/, "UPDATE issues SET status = 'done'; DELETE FROM claims");
    expect(board.issues.map((issue) => issue.status)).toEqual(['claimed']);
    expect(board.claims.size).toBe(1);
  });

  it('reads the lock attribution in the same snapshot as the locks', () => {
    writer.exec(`${holdLock}; ${lockAttribution}`);
    const { board } = readAcrossAt(/FROM issue_locks/, 'DELETE FROM issue_locks');
    expect(board.fileLocks.get('/w').map((lock) => lock.issueIds)).toEqual([['I-1']]);
  });

  it('reads the agents in the same snapshot as the locks', () => {
    writer.exec(`${holdLock}; ${liveAgent}`);
    const { board } = readAcrossAt(/FROM agents/, 'DELETE FROM agents; DELETE FROM file_locks');
    expect(board.fileLocks.size).toBe(1);
    expect(board.agents.get('/w')?.map((agent) => agent.agentId)).toEqual(['a1']);
  });

  describe('on a board that fell back to the rollback journal', () => {
    beforeEach(() => {
      expect(writer.prepare('PRAGMA journal_mode = DELETE').get().journal_mode).toBe('delete');
    });

    it('reads one whole state while ownership moves from a lock to a claim', () => {
      writer.exec(holdLock);
      const { board, swapError } = readAcrossAt(/FROM file_locks/, `DELETE FROM file_locks; ${holdClaim}`);
      // The reader's shared lock keeps the commit from finishing, so the reader sees the state before it.
      expect(String(swapError?.message)).toMatch(/locked/);
      expect([board.claims.size, board.fileLocks.size]).toEqual([0, 1]);
    });

    it('is reported unavailable, not clear, while another connection holds the database locked', () => {
      writer.exec(`${holdLock}; BEGIN EXCLUSIVE`);
      try {
        const board = readBoard(process.cwd(), { nowMs: NOW_MS, dbPath });
        expect(board.available).toBe(false);
        expect(board.error).toMatch(/locked/);
        expect(board.fileLocks.size).toBe(0);
      } finally {
        writer.exec('ROLLBACK');
      }
      expect(readBoard(process.cwd(), { nowMs: NOW_MS, dbPath }).fileLocks.size).toBe(1);
    });

    it('releases its lock when a query inside the snapshot fails', () => {
      writer.exec(holdClaim);
      writer.exec('DROP TABLE agents');
      expect(readBoard(process.cwd(), { nowMs: NOW_MS, dbPath }).available).toBe(false);
      // A reader that kept its shared lock would make this commit report the database locked.
      expect(() => writer.exec('BEGIN EXCLUSIVE; COMMIT')).not.toThrow();
    });
  });

  it('is not held up by a writer that has a transaction open, and sees only what it committed', () => {
    writer.exec(holdLock);
    writer.exec(`BEGIN IMMEDIATE; DELETE FROM file_locks; ${holdClaim}`);
    try {
      const board = readBoard(process.cwd(), { nowMs: NOW_MS, dbPath });
      expect(board.available).toBe(true);
      expect([board.claims.size, board.fileLocks.size]).toEqual([0, 1]);
    } finally {
      writer.exec('ROLLBACK');
    }
  });

  it('does not create a database that is missing', () => {
    const missing = join(dir, 'absent.db');
    const board = readBoard(process.cwd(), { nowMs: NOW_MS, dbPath: missing });
    expect(board.available).toBe(false);
    expect(existsSync(missing)).toBe(false);
  });

  it('reports a file that is not a database as unavailable, with the reason', () => {
    const garbage = join(dir, 'garbage.db');
    writeFileSync(garbage, 'this is not a sqlite database, and it is longer than the sixteen byte header\n'.repeat(8));
    const board = readBoard(process.cwd(), { nowMs: NOW_MS, dbPath: garbage });
    expect(board.available).toBe(false);
    expect(board.error).toBeTruthy();
    expect(board.claims.size + board.fileLocks.size).toBe(0);
  });
});
