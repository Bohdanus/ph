#!/usr/bin/env node
/**
 * Reports Git operation markers and unresolved paths across every worktree in this repository.
 * --------------------------------------------------------------------------------
 * `docs/ORCHESTRATION.md` says a worktree is where work happens and `main` is where
 * a finished branch lands. Nothing in that document, and nothing in this repository
 * before this program, could answer "is any worktree mid-merge right now?"
 *
 * WHY THIS IS A COMMAND AND NOT A HOOK
 * ------------------------------------
 * A hook runs in ONE worktree and cannot see the others, so a hook cannot be the
 * place this lives: `merge-takeover-guard.mjs` reads its own `MERGE_HEAD`, and
 * `.husky/pre-commit` gates on its own. The state that matters is in
 * `.git/worktrees/<name>/`, and every reader of it was scoped to the worktree it
 * stands in.
 *
 * It is deliberately NOT wired into `gate:push` or `pre-push`. Blocking every push in
 * the repository because SOME OTHER worktree is mid-merge would punish every session
 * for one session's state, and the agent that hits it resolves an obstacle the way
 * this repository's history says it does — by bypassing it. A gate that stops the
 * whole swarm to report one worktree's state gets switched off, and then it protects
 * nothing.
 *
 * So this REPORTS, loudly, on demand, and the one place that can destroy the state
 * acts on it: `dispose-worktree.mjs` refuses to remove a worktree holding an
 * operation in progress.
 *
 * WHAT IT COSTS
 * -------------
 * Two git spawns per worktree — `rev-parse --absolute-git-dir` and
 * `ls-files --unmerged` — plus one `worktree list`, so it scales with
 * the fleet: seconds on a fleet of this repository's size. That is the right trade for
 * a command a person runs when they are about to land something, and the wrong trade
 * for a hook, which is the other half of why it is not one. The worktree count is
 * deliberately NOT written into this file, and an earlier version carried one that was
 * already stale by review time: it is a property of the machine, not of the code, and a
 * number here goes out of date the moment a session creates a worktree.
 *
 * WHAT IT DOES NOT CLAIM
 * ----------------------
 * It reports what git's own state files say. It cannot tell a merge that is being
 * worked on from one that was abandoned an hour ago, because git does not record
 * that either — only the mtimes of the state files and of the index, which move for
 * unrelated reasons. `WORKTREES.json` carries a chat-recency signal for exactly this
 * and it is the only one available. So this report says WHAT is in progress and
 * never says WHOSE it is; a reader who needs to know whether to intervene has to
 * establish that, and the wrong answer there destroys live work. That is why
 * `findings()` carries `destructive` as a warning to read rather than a command to
 * run.
 *
 * IT FAILS CLOSED ON ITS OWN UNREADABILITY
 * ----------------------------------------
 * If the roster cannot be read, or a worktree cannot be described, the exit code is
 * non-zero and the report says which. `dispose-worktree.mjs` refuses on exactly these
 * inputs, and an earlier version of this program answered both with exit 0 and the
 * word "clean" — so the two surfaces disagreed about the same repository, and the one
 * a person runs by hand was the one that reported health it had not established.
 * The explicitly directed landing report covers two paths only; it makes no
 * assertion about a roster it did not enumerate.
 */

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { samePath } from './lib/path-identity.mjs';
import { freezeStatus } from './lib/landing/converge.mjs';
import {
  abortCommand,
  findings,
  GIT_METADATA_MAX_BYTES,
  OPERATION_MARKERS,
  readOperations,
  scanRepository,
  unmergedPaths,
} from './lib/git-operation-state.mjs';

const USAGE = `repo:state — report operation markers and unresolved index entries in every worktree.

  node scripts/repo-state-gate.mjs            report, exit 1 if any worktree needs operation-state attention
  node scripts/repo-state-gate.mjs --json     the same findings as JSON on stdout
  node scripts/repo-state-gate.mjs --for-landing <source-branch> [--json]
                                               report all operations; exit 1 only for the main checkout or the candidate
  node scripts/repo-state-gate.mjs --for-landing <source-branch> --source-worktree <absolute-path> [--json]
                                               inspect only the two named checkouts; no global roster required

  By default, exits 0 only when the roster and operation state were read and no operation markers
  or unresolved index entries remain. Exits 1 otherwise, and distinguishes active operations,
  unpaired AUTO_MERGE markers, unresolved index paths, and unreadable state. With
  --for-landing, only the registered main checkout and the candidate worktree block, and so does a
  main or candidate that cannot be identified or read. Every other finding, however damaged
  (another branch's operation, a detached bisect or rebase, an unreadable or half-registered
  sibling), is still reported but is non-blocking. Use --source-worktree when the roster itself
  cannot be read; it proves selected-path state only and does not report unrelated checkout health.
  Advisory: it never mutates or refuses anything on its own, and it is wired into no hook.
`;

/**
 * One worktree's block in the report.
 *
 * All three signals are printed together and never merged into one word, because they
 * answer different questions and have different remedies. "MERGE_HEAD with 0 unmerged"
 * is the shape `MERGE-INTEGRITY-AUDIT.md` §1 singles out: every conflict resolved,
 * nothing committed. `git commit` there lands an unattended resolution;
 * `git merge --abort` there throws the resolution away. A report that printed "clean"
 * for it, or that printed one merged word for both shapes, would be the same defect
 * the audit found in `workingTreeState`.
 */
function describeWorktree(finding) {
  const lines = [`  ${finding.name}${finding.branch ? `  (${finding.branch})` : ''}`, `    ${finding.path}`];

  if (finding.readError)
    lines.push('    NOT READ: ' + finding.readError + '. This is not a statement that nothing is happening here.');

  if (finding.mainCheckoutFinding) {
    if (finding.name === 'main-checkout-dirty') {
      lines.push('    designated main checkout has local changes:');
      for (const change of finding.detail.changes) {
        lines.push('      ' + change.status + ' ' + change.path + ' (mtime ' + (change.mtime ?? 'unavailable') + ')');
      }
    } else if (finding.name === 'main-checkout-thawed') {
      lines.push(
        '    designated main checkout is ' +
          finding.detail.freezeState +
          '; verify it is clean, then run node scripts/main-freeze.mjs freeze.'
      );
    } else {
      lines.push('    designated main checkout state is unknown: ' + finding.detail.reason);
    }
    return lines.join('\n');
  }

  if (finding.branch === 'main' && finding.operations.length > 0) {
    lines.push('    Identify the landing owner from a task worktree with `npm run main:landing -- status`.');
  }

  for (const operation of finding.operations) {
    if (operation.marker === 'AUTO_MERGE') lines.push('    AUTO_MERGE marker has no primary operation marker.');
    else lines.push(`    in progress: ${operation.operation}  [${operation.marker}]`);
    if (operation.value) lines.push(`      ${operation.operation} target: ${operation.value}`);
  }

  if (
    finding.present !== false &&
    finding.branch !== 'main' &&
    finding.operations.length === 1 &&
    finding.unmerged.length === 0 &&
    finding.operations[0].marker === 'AUTO_MERGE'
  ) {
    lines.push(
      '    If the owner has stopped and this is a stale marker, identify the designated main path with `npm run main:landing -- status --json`; verify it is registered in `git worktree list --porcelain` and has the matching shared Git directory and identity marker. Recovery may leave a damaged `main` checkout beside its replacement, so do not choose by branch name alone. Then run the designated checkout’s script by absolute path while keeping the current directory at this target worktree root:',
      '      node "<absolute-main-worktree>/scripts/recover-stale-auto-merge.mjs" --expected-head "$(git rev-parse HEAD)"',
      '    Do not use an npm script from this target: its checkout may contain an older recovery implementation.',
      '    For dirty work, also try the read-only --preserve-matching-worktree preflight; it requires the index at HEAD and tracked files identical to AUTO_MERGE.',
      '    For divergent edits, run the read-only --preserve-divergent-worktree preflight only when at least one unstaged tracked path differs from both HEAD and AUTO_MERGE. Multiple qualifying paths are allowed; differences confined to separate paths and untracked-only changes do not qualify.',
      '    It still requires the index at HEAD and no other operation markers.',
      '    Apply preserved work only with the original --expected-head plus these three printed values: --expected-auto-merge-tree, --expected-worktree-status-sha256, and --expected-worktree-content-sha256; include --apply --confirm-owner-stopped. It creates or verifies refs/recovery/auto-merge/<HEAD>/<TREE> before removing AUTO_MERGE and does not edit files or the index.',
      '    Before any apply, manually verify the full root/descendant owner family is stopped, then check the live-session overlay, process tree/open files, and board for target writers or locks.',
      '    --confirm-owner-stopped is a manual assertion; the recovery command does not verify owner liveness or board locks.'
    );
  }

  if (finding.unmerged.length > 0) {
    lines.push(`    unmerged in the index: ${finding.unmerged.length} path(s)`);
    for (const path of finding.unmerged.slice(0, 10)) lines.push(`      ${path}`);
    if (finding.unmerged.length > 10) lines.push(`      … and ${finding.unmerged.length - 10} more`);
  }

  if (finding.operations.length === 0 && finding.unmerged.length > 0) {
    lines.push('    no operation marker, so no `git merge --abort` will clean this up — see the index yourself');
  }

  // A record with no worktree directory — an administrative directory git no longer
  // reports — has nowhere to run `git status` and nothing to abandon from. The header
  // tells the reader to go inside the worktree and the CAREFUL line hands over a
  // destructive command; for this shape both are unrunnable, and an earlier version
  // printed them anyway under a `path` that was a parenthesised sentence rather than a
  // path any command accepts.
  if (finding.present === false) {
    if (finding.destructive) {
      lines.push(
        '    Its state lives in the administrative directory above, not in a worktree, so there is',
        '    nothing to run in and no command here that would abandon it. Recover the state by',
        '    hand from that directory, or prune it deliberately.'
      );
    }
    return lines.join('\n');
  }

  if (finding.destructive) {
    // Filtered on `destructive`, which the finding already computed, rather than on a
    // second test of the same thing: `git bisect reset` returns a non-null command and
    // would otherwise be printed under a heading saying it DISCARDS resolution state,
    // which this file says two dozen lines earlier that it does not.
    const discards = finding.operations
      .filter((o) => o.operation !== 'bisect')
      .map(abortCommand)
      .filter(Boolean);
    lines.push(
      `    CAREFUL: ${discards.join(' / ')} DISCARDS resolution state no commit records.`,
      '    If the conflicts above are already resolved, committing keeps the resolution',
      '    and aborting throws it away. Read the index before choosing.'
    );
  } else if (finding.operations.length > 0) {
    // Reached when nothing here has a destructive abandon command: a squash, which git
    // cannot abandon at all, and a bisect, which `git bisect reset` leaves intact. An
    // earlier version branched on `every(op => abortCommand(op) === null)`, which a
    // squash beside a bisect fails — bisect returns a string — so that shape got no
    // advice at all. Branching on `!destructive` covers every combination.
    lines.push(
      '    None of these has a command that would discard the state, so decide by hand: finish or commit the work, or reset the worktree yourself.'
    );
  }
  return lines.join('\n');
}

const REPORT_HEADER = `repo:state — worktree Git state needs attention.

The findings below may describe an active operation, an unpaired operation marker, or
unresolved index paths. Git stores operation markers in each worktree's own git
directory; the main checkout's \`git status\` cannot show them. A marker does not
identify its owner or prove that its owner has stopped or that the marker is stale.

Decide each worktree ON ITS OWN, and from inside it:

  git -C <worktree> status --short
  git -C <worktree> diff --name-only --diff-filter=U

Handle each finding inside its own worktree. Never resolve or repair another worktree
from the main checkout. For an AUTO_MERGE marker without a primary operation marker,
establish the owner and inspect the worktree first; from that target worktree's root,
use the owner-checked recovery procedure in docs/ORCHESTRATION.md only if the marker
is stale.

`;

const UNREADABLE = `repo:state — the roster could not be read, so nothing here is a statement about the repository.

  ${'git worktree list --porcelain -z'}

Run it inside a checkout of this repository. This program reports what git's state files
say, and it will not report a repository it could not look at as clean.

`;

/**
 * One registered local path, exactly as it was written: Git ends the value with a NUL under `--null`, so the bytes before
 * it are the path, whatever whitespace they begin or end with. A path that was trimmed first could name a different
 * directory (a plain neighbour of a name that has spaces around it) and be taken for the registered one.
 */
function readGitConfig(cwd, key) {
  const result = spawnSync('git', ['config', '--null', '--local', '--path', '--get', key], {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`registered ${key} is unavailable`);
  const output = String(result.stdout ?? '');
  if (!output.endsWith('\0') || output.indexOf('\0') !== output.length - 1) {
    throw new Error(`registered ${key} is not one path`);
  }
  const value = output.slice(0, -1);
  if (!value || !isAbsolute(value)) throw new Error(`registered ${key} is not an absolute path`);
  return realpathSync(value);
}

function readMainIdentity(cwd) {
  const result = spawnSync('git', ['config', '--local', '--get', 'ph.mainWorktreeIdentity'], {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('registered main identity is unavailable');
  const value = result.stdout.trim();
  if (!value) throw new Error('registered main identity is empty');
  return value;
}

function registeredMain(cwd) {
  const mainPath = readGitConfig(cwd, 'ph.mainWorktreePath');
  const mainGitDir = readGitConfig(cwd, 'ph.mainWorktreeGitDir');
  const mainIdentity = readMainIdentity(cwd);
  let identityFile;
  try {
    identityFile = readFileSync(join(mainGitDir, 'kilo-main-worktree-identity'), 'utf8').trim();
  } catch {
    throw new Error('registered main identity marker is unavailable');
  }
  if (!identityFile || identityFile !== mainIdentity) {
    throw new Error('registered main identity does not match its private Git directory');
  }
  return { mainPath, mainGitDir, mainIdentity };
}

/**
 * Variables that point Git at another repository, index, object store or configuration than the checkout being asked
 * about. A selected-path report that ran under one could clear a checkout it never read (an unrelated index standing in
 * for the selected one), so the directed preflight refuses them instead of cleaning the environment it was given.
 */
const GIT_ROUTING_VARIABLE =
  /^GIT_(DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|QUARANTINE_PATH|SHALLOW_FILE|REPLACE_REF_BASE|PREFIX|CONFIG|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/i;

function gitRoutingVariables(env) {
  return Object.keys(env)
    .filter((name) => GIT_ROUTING_VARIABLE.test(name))
    .sort();
}

/**
 * The text of one small regular file, opened without following a link or blocking on a FIFO, and read through the
 * opened descriptor so the file cannot change kind between the check and the read. Nothing is trimmed: a path may
 * legally begin or end in whitespace.
 */
function readSmallRegularFile(path) {
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  try {
    const metadata = fstatSync(fd);
    if (!metadata.isFile() || metadata.size > GIT_METADATA_MAX_BYTES) throw new Error('not a bounded regular file');
    const buffer = Buffer.alloc(GIT_METADATA_MAX_BYTES + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    if (length > GIT_METADATA_MAX_BYTES) throw new Error('not a bounded regular file');
    return buffer.subarray(0, length).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function selectedGit(cwd, ...args) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
    killSignal: 'SIGKILL',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('selected checkout git ' + args[0] + ' failed');
  // Only the record terminator comes off: a path may legally begin or end in whitespace.
  return result.stdout.endsWith('\n') ? result.stdout.slice(0, -1) : result.stdout;
}

function selectedRecord(path, branch, commonDir) {
  if (!isAbsolute(path)) throw new Error('selected worktree path must be absolute');
  const top = realpathSync(selectedGit(path, 'rev-parse', '--show-toplevel'));
  if (!samePath(top, path)) throw new Error('selected path is not a worktree root');
  const gitDir = realpathSync(selectedGit(top, 'rev-parse', '--absolute-git-dir'));
  const actualCommonDir = realpathSync(selectedGit(top, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
  if (!samePath(actualCommonDir, commonDir)) throw new Error('selected worktree belongs to another repository');
  if (!samePath(gitDir, commonDir)) {
    let text;
    try {
      text = readSmallRegularFile(join(gitDir, 'gitdir'));
    } catch {
      throw new Error('selected worktree backlink is invalid');
    }
    // Git ends the record with one line feed; every other byte belongs to the path.
    const pointer = text.endsWith('\n') ? text.slice(0, -1) : text;
    // Require the backlink to name this selected root, without probing a
    // different (possibly damaged) worktree to resolve aliases.
    if (!pointer || /[\r\n\0]/.test(pointer) || resolve(gitDir, pointer) !== join(top, '.git')) {
      throw new Error('selected worktree backlink does not identify this checkout');
    }
  }
  if (selectedGit(top, 'symbolic-ref', '--quiet', 'HEAD') !== 'refs/heads/' + branch) {
    throw new Error('selected worktree is not on the expected branch ' + branch);
  }
  selectedGit(top, 'rev-parse', '--verify', 'HEAD^{commit}');
  const names = new Set(readdirSync(gitDir));
  if (!names.has('index')) throw new Error('selected worktree index is missing');
  // Do not dereference an invalid selected operation/index marker merely to
  // learn its contents. A marker we cannot inspect is not evidence of safety.
  const markers = [...OPERATION_MARKERS, { file: 'AUTO_MERGE' }, { file: 'index' }];
  for (const marker of markers) {
    const name = marker.file ?? marker.dir;
    if (!names.has(name)) continue;
    const metadata = lstatSync(join(gitDir, name));
    if (marker.dir ? !metadata.isDirectory() : !metadata.isFile()) {
      throw new Error('selected Git metadata is not the expected file or directory: ' + name);
    }
  }
  const operations = readOperations(gitDir);
  if (!operations.length && markers.some((marker) => marker.file !== 'index' && names.has(marker.file ?? marker.dir))) {
    throw new Error('selected operation markers could not be inspected');
  }
  return {
    name: branch,
    path: top,
    gitDir,
    branch,
    present: true,
    bare: false,
    operations,
    unmerged: unmergedPaths(top),
    readError: null,
  };
}

/** A caller-selected pair, not a reconstruction of an unavailable global roster. */
function scanSelectedLandingPaths(cwd, landing) {
  try {
    if (!landing.sourceBranch || landing.sourceBranch === 'main') throw new Error('source branch must be non-main');
    const commonDir = realpathSync(selectedGit(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
    const main = selectedRecord(landing.mainPath, 'main', commonDir);
    if (!samePath(main.gitDir, landing.mainGitDir)) throw new Error('selected main private Git directory changed');
    const source = selectedRecord(landing.sourceWorktree, landing.sourceBranch, commonDir);
    if (samePath(main.gitDir, source.gitDir)) throw new Error('main and source must be distinct worktrees');
    return { ok: true, worktrees: [main, source], roster: 2 };
  } catch (error) {
    return { ok: false, reason: 'selected worktree inspection failed', detail: error.message, worktrees: [] };
  }
}

function mainCheckoutFinding(name, mainPath, detail) {
  return {
    name,
    path: mainPath,
    branch: 'main',
    present: true,
    operations: [],
    unmerged: [],
    readError: null,
    destructive: false,
    mainCheckoutFinding: true,
    detail,
  };
}

function readMainCheckoutStatus(mainPath) {
  // A report: `--no-optional-locks` keeps `status` from refreshing and rewriting the
  // designated checkout's index under `index.lock`, where a landing could be using it.
  return spawnSync('git', ['--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all', '-z'], {
    cwd: mainPath,
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function mainCheckoutFindings(cwd, worktrees = []) {
  // With explicit-only bare discovery, the authoritative worktree roster is the reliable signal.
  // Skip checkout-only probes while ordinary operation-marker reporting still runs.
  if (worktrees.some((worktree) => worktree.bare === true && samePath(worktree.path, cwd))) return [];

  const bare = spawnSync('git', ['rev-parse', '--is-bare-repository'], {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (bare.status === 0 && String(bare.stdout ?? '').trim() === 'true') return [];
  const insideWorkTree = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (insideWorkTree.status === 0 && String(insideWorkTree.stdout ?? '').trim() === 'false') return [];

  const configured = spawnSync('git', ['config', '--local', '--get', 'ph.mainWorktreePath'], {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (configured.error || configured.status !== 0) {
    if (!configured.error && configured.status === 1) return [];
    return [
      mainCheckoutFinding('main-checkout-unknown', cwd, {
        reason: configured.error?.message ?? 'designated main path is unreadable',
      }),
    ];
  }

  let registered;
  try {
    registered = registeredMain(cwd);
  } catch (error) {
    return [
      mainCheckoutFinding('main-checkout-unknown', configured.stdout.trim(), {
        reason: error instanceof Error ? error.message : String(error),
      }),
    ];
  }

  const matching = worktrees.filter(
    (worktree) => samePath(worktree.path, registered.mainPath) && samePath(worktree.gitDir, registered.mainGitDir)
  );
  if (matching.length !== 1 || !matching[0].present || matching[0].readError || matching[0].branch !== 'main') {
    return [
      mainCheckoutFinding('main-checkout-unknown', registered.mainPath, {
        reason: 'designated main identity does not match one readable main worktree in the Git roster',
      }),
    ];
  }

  const result = readMainCheckoutStatus(registered.mainPath);
  if (result.error || result.status !== 0) {
    const reason = (result.error?.message ?? String(result.stderr ?? '').trim()) || 'git status failed';
    return [mainCheckoutFinding('main-checkout-unknown', registered.mainPath, { reason })];
  }

  const found = [];
  const changes = [];
  const entries = String(result.stdout ?? '')
    .split('\0')
    .filter(Boolean);
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const status = entry.slice(0, 2);
    const changedPath = entry.slice(3);
    let mtime = null;
    try {
      mtime = statSync(join(registered.mainPath, changedPath)).mtime.toISOString();
    } catch (error) {
      if (error?.code !== 'ENOENT') mtime = 'unreadable: ' + error.message;
    }
    changes.push({ status, path: changedPath, mtime });
    if (status.includes('R') || status.includes('C')) index += 1;
  }
  if (changes.length) found.push(mainCheckoutFinding('main-checkout-dirty', registered.mainPath, { changes }));

  let frozen;
  try {
    frozen = freezeStatus({ cwd: registered.mainPath, gitDir: registered.mainGitDir });
  } catch (error) {
    found.push(
      mainCheckoutFinding('main-checkout-unknown', registered.mainPath, {
        reason: 'cannot inspect freeze state: ' + (error instanceof Error ? error.message : String(error)),
      })
    );
    return found;
  }
  let activeOperations;
  try {
    activeOperations = readOperations(registered.mainGitDir);
  } catch (error) {
    found.push(
      mainCheckoutFinding('main-checkout-unknown', registered.mainPath, {
        reason: 'cannot inspect operation markers: ' + (error instanceof Error ? error.message : String(error)),
      })
    );
    return found;
  }
  // An in-progress Git operation is already reported with its recovery remedy.
  // It temporarily makes the mirror writable by design; do not add a second,
  // contradictory thawed-checkout blocker while recovery owns that state.
  if (frozen !== 'frozen' && activeOperations.length === 0) {
    found.push(mainCheckoutFinding('main-checkout-thawed', registered.mainPath, { freezeState: frozen }));
  }
  return found;
}

function mainAutoMergeCanUseLandingRecovery(finding, mainRecord) {
  return (
    finding.name === mainRecord.name &&
    samePath(finding.path, mainRecord.path) &&
    finding.readError === null &&
    finding.unmerged.length === 0 &&
    finding.operations.length === 1 &&
    finding.operations[0]?.marker === 'AUTO_MERGE'
  );
}

function landingScope(scanned, found, landing) {
  const { sourceBranch, mainPath, mainGitDir, mainIdentity } = landing;
  const mainPathRecords = scanned.worktrees.filter((worktree) => samePath(worktree.path, mainPath));
  const mainRecords = mainPathRecords.filter((worktree) => samePath(worktree.gitDir, mainGitDir));
  const mainRecord = mainRecords.length === 1 ? mainRecords[0] : null;
  const registeredMainIsVerified =
    typeof mainIdentity === 'string' &&
    mainIdentity.length > 0 &&
    mainPathRecords.length === 1 &&
    mainRecord?.branch === 'main' &&
    mainRecord.present === true &&
    !mainRecord.readError;
  // No branch named means no record is the source; `null === null` must not make a detached sibling one.
  const sourceRecords = sourceBranch ? scanned.worktrees.filter((worktree) => worktree.branch === sourceBranch) : [];
  const errors = [];
  if (typeof mainIdentity !== 'string' || mainIdentity.length === 0) {
    errors.push('registered main identity was not verified against its private Git directory');
  }
  if (!sourceBranch || sourceBranch === 'main') {
    errors.push('source branch must identify a non-main candidate branch');
  }
  if (
    mainPathRecords.length !== 1 ||
    mainRecords.length !== 1 ||
    mainRecords[0]?.branch !== 'main' ||
    mainRecords[0]?.present !== true
  ) {
    errors.push('registered main checkout does not match one present main worktree in the repository scan');
  } else if (mainRecords[0].readError) {
    errors.push(`registered main checkout could not be read: ${mainRecords[0].readError}`);
  }
  if (sourceRecords.length !== 1 || sourceRecords[0]?.present !== true || sourceRecords[0]?.bare === true) {
    errors.push('source branch does not identify exactly one present, non-bare worktree');
  }
  // A finding blocks only when it is one of the two checkouts the landing uses: the registered main checkout, or
  // the source worktree, found by its branch or by sharing a path with a record on that branch. A sibling that
  // cannot be read, has no branch (a detached bisect or rebase) or is half registered is not one of them, so it
  // is reported and left alone however damaged it is. A damaged record that is the source still blocks: it names
  // the source branch or shares the source path, and one that names no branch leaves no source record, which the
  // errors above turn into a block.
  const sourcePaths = sourceRecords.map((record) => record.path);
  const unrelated = [];
  const blockers = [];
  let mainAutoMergeRecovery = false;
  for (const finding of found) {
    const inMain = samePath(finding.path, mainPath);
    if (inMain && registeredMainIsVerified && mainAutoMergeCanUseLandingRecovery(finding, mainRecord)) {
      mainAutoMergeRecovery = true;
      continue;
    }
    const inSource =
      (Boolean(sourceBranch) && finding.branch === sourceBranch) ||
      sourcePaths.some((sourcePath) => samePath(finding.path, sourcePath));
    if (inMain || inSource) blockers.push(finding);
    else unrelated.push(finding);
  }
  const ready = errors.length === 0 && blockers.length === 0;
  return {
    sourceBranch,
    mainPath,
    ready,
    errors,
    blockers: blockers.map(({ name, path }) => ({ name, path })),
    unrelated: unrelated.map(({ name, path }) => ({ name, path })),
    mainAutoMergeRecovery,
  };
}

function annotateLandingFinding(finding, scope) {
  const sameFinding = (item) => item.name === finding.name && samePath(item.path, finding.path);
  if (scope.blockers.some(sameFinding)) return 'BLOCKS selected landing';
  if (scope.unrelated.some(sameFinding)) return 'unrelated worktree; preserved and non-blocking';
  if (scope.mainAutoMergeRecovery && samePath(finding.path, scope.mainPath)) {
    return 'designated-main orphan AUTO_MERGE; pinned main:landing wrapper must revalidate';
  }
  return 'landing scope unavailable; treat as blocking';
}

/**
 * Runs the report. Given its streams and exit function so a test drives the real
 * surface in-process and asserts on the text a person would read.
 *
 * `json` is a REPORT shape, not a control: with it, the findings go to stdout as JSON
 * and the prose goes nowhere, so a caller parsing this cannot also be reading a
 * warning it did not ask for.
 *
 * There is deliberately NO exit seam. An earlier version took `exit = process.exit` and
 * called it right after writing, which a review measured as truncating the report at the
 * pipe buffer: 28 of 170 worktrees lost and `--json` unparseable at 65536 bytes, while
 * the same run through a file was complete. It sets `process.exitCode` and returns
 * instead, so a test asserts the returned `code` rather than intercepting a call — and
 * there is no longer any way for a caller to be cut off mid-write.
 *
 * `scan` is a seam, and it exists because of what could not otherwise be tested. Several
 * shapes that matter here — a `gitdir` that will not resolve, a squash beside a bisect,
 * a roster git will not print — are either unreachable on a healthy repository or need a
 * hand-built filesystem to reach at all, and a report whose branches are exercised only
 * against real repositories is a report whose branches are untested. The reader this
 * replaced had no seam either, so both of its fail-open arms were unpinnable; that was
 * a review finding against this file.
 */
export function run({
  cwd = process.cwd(),
  out = process.stdout,
  err = process.stderr,
  json = false,
  landing = null,
  landingError = null,
  scan = scanRepository,
  inspectMain = null,
  env = process.env,
} = {}) {
  const directed = landing?.sourceWorktree !== undefined;
  const routing = directed ? gitRoutingVariables(env) : [];
  const scanned = directed
    ? routing.length > 0
      ? {
          ok: false,
          reason: 'inherited Git routing environment',
          detail: `unset ${routing.join(', ')} and run again: they point Git away from the selected checkouts`,
          worktrees: [],
        }
      : landingError
        ? { ok: false, reason: 'selected main registration unavailable', detail: landingError, worktrees: [] }
        : scanSelectedLandingPaths(cwd, landing)
    : scan(cwd);

  if (!scanned.ok) {
    if (directed) {
      const result = {
        scanned: 0,
        coverage: 'selected-only',
        ok: false,
        reason: scanned.reason,
        detail: scanned.detail,
        findings: [],
      };
      if (json) out.write(JSON.stringify(result, null, 2) + '\n');
      else
        err.write('repo:state — selected-path landing scope BLOCKED: ' + scanned.reason + ': ' + scanned.detail + '\n');
      process.exitCode = 1;
      return { ...result, code: 1 };
    }
    if (json)
      out.write(
        `${JSON.stringify({ scanned: 0, ok: false, reason: scanned.reason, detail: scanned.detail, findings: [] }, null, 2)}\n`
      );
    // The reason is prose; the detail is a raw exception message, which can be several
    // lines of git output. On its own after a blank line, so it cannot be read as part of
    // the sentence — an earlier version interpolated it inline.
    else err.write(`${UNREADABLE}  ${scanned.reason}.\n\n${scanned.detail}\n`);
    process.exitCode = 1;
    return { findings: [], code: 1, ok: false };
  }

  const mainFindings = inspectMain
    ? inspectMain(cwd, scanned.worktrees)
    : directed || scan === scanRepository
      ? mainCheckoutFindings(cwd, scanned.worktrees)
      : [];
  if (directed) {
    // Registration can change during the probes. Compare again rather than
    // treating a finding on a newly registered path as an unrelated checkout.
    try {
      const current = registeredMain(cwd);
      if (
        !samePath(current.mainPath, landing.mainPath) ||
        !samePath(current.mainGitDir, landing.mainGitDir) ||
        current.mainIdentity !== landing.mainIdentity
      ) {
        throw new Error('designated main registration changed during selected-path inspection');
      }
    } catch (error) {
      mainFindings.push(mainCheckoutFinding('main-checkout-unknown', landing.mainPath, { reason: error.message }));
    }
  }
  const found = [...findings(scanned.worktrees), ...mainFindings];
  const scope = landing
    ? landingError
      ? {
          sourceBranch: landing.sourceBranch,
          mainPath: null,
          ready: false,
          errors: [landingError],
          blockers: [],
          unrelated: [],
          mainAutoMergeRecovery: false,
        }
      : landingScope(scanned, found, landing)
    : null;

  if (json) {
    out.write(
      `${JSON.stringify({ scanned: scanned.worktrees.length, ok: true, findings: found, ...(directed ? { coverage: 'selected-only' } : {}), ...(scope ? { landing: scope } : {}) }, null, 2)}\n`
    );
  } else if (scope) {
    const summary = scope.ready
      ? `repo:state — landing scope clear for ${scope.sourceBranch}; ${scope.unrelated.length} unrelated finding(s) remain reported and untouched.`
      : `repo:state — landing scope BLOCKED for ${scope.sourceBranch}: ${scope.errors.length + scope.blockers.length} relevant or unknown finding(s).`;
    out.write(
      directed
        ? `repo:state — selected-path landing scope ${scope.ready ? 'clear' : 'BLOCKED'} for ${scope.sourceBranch}; unrelated worktrees were not scanned.\n`
        : summary + '\n'
    );
    if (scope.mainAutoMergeRecovery) {
      out.write(
        '  designated-main orphan AUTO_MERGE is delegated to the pinned main:landing wrapper for revalidation.\n'
      );
    }
    if (scope.errors.length) out.write(scope.errors.map((message) => `  BLOCKING: ${message}`).join('\n') + '\n');
    if (found.length > 0) {
      err.write(REPORT_HEADER);
      err.write(
        `${found
          .map(
            (finding) => `${describeWorktree(finding)}\n    LANDING SCOPE: ${annotateLandingFinding(finding, scope)}`
          )
          .join('\n\n')}\n\n`
      );
    }
  } else if (found.length > 0) {
    err.write(REPORT_HEADER);
    err.write(`${found.map(describeWorktree).join('\n\n')}\n\n`);
    const unreadable = found.filter((f) => f.readError).length;
    // The denominator is the ROSTER, not the record count. The cross-check re-adds
    // registrations git dropped, so the record count legitimately exceeds the roster —
    // and quoting it inflated the denominator by exactly the worktrees it had just
    // rescued, which is the worst place to be off by one.
    const extra = scanned.worktrees.length - scanned.roster;
    err.write(
      `${found.length} of ${scanned.roster} worktree(s) need${found.length === 1 ? 's' : ''} attention` +
        `${extra > 0 ? `, plus ${extra} administrative director${extra === 1 ? 'y' : 'ies'} git no longer reports` : ''}` +
        `${unreadable > 0 ? `, ${unreadable} of them because they could not be read` : ''}.\n`
    );
  } else {
    out.write(`repo:state — clean. No worktree of ${scanned.worktrees.length} holds an operation in progress.\n`);
  }

  if (scope) {
    const code = scope.ready ? 0 : 1;
    process.exitCode = code;
    return { findings: found, landing: scope, code, ok: true, ...(directed ? { coverage: 'selected-only' } : {}) };
  }
  if (found.length > 0) {
    // `process.exitCode`, NOT `process.exit`. A review measured the difference: with 170
    // mid-merge worktrees, `err.write` followed by `process.exit` truncated at the pipe
    // buffer — 28 worktrees lost and the summary line gone, through a pipe but not
    // through a file — and `--json` stopped parsing at exactly 65536 bytes. Output that
    // ends mid-path reads like a complete report, which is worse than no report.
    process.exitCode = 1;
    return { findings: found, code: 1, ok: true };
  }
  return { findings: found, code: 0, ok: true };
}

function invokedAsCommand() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedAsCommand()) {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write(USAGE);
  } else {
    const args = process.argv.slice(2);
    let json = false;
    let sourceBranch = null;
    let sourceWorktree;
    let argumentError = null;
    for (let index = 0; index < args.length; index += 1) {
      if (args[index] === '--json' && !json) {
        json = true;
      } else if (args[index] === '--for-landing' && sourceBranch === null) {
        const value = args[index + 1];
        if (!value || value.startsWith('--')) {
          argumentError = '--for-landing requires one source branch';
          break;
        }
        sourceBranch = value;
        index += 1;
      } else if (args[index] === '--source-worktree' && sourceWorktree === undefined) {
        const value = args[index + 1];
        if (!value || !isAbsolute(value)) {
          argumentError = '--source-worktree requires one absolute worktree root';
          break;
        }
        sourceWorktree = value;
        index += 1;
      } else {
        argumentError = `unexpected or duplicate argument: ${args[index]}`;
        break;
      }
    }
    if (sourceWorktree !== undefined && sourceBranch === null) {
      argumentError ??= '--source-worktree requires --for-landing';
    }
    if (argumentError) {
      process.stderr.write(`repo:state: ${argumentError}.\n${USAGE}`);
      process.exitCode = 2;
    } else {
      let landing = null;
      let landingError = null;
      if (sourceBranch !== null) {
        try {
          landing = { sourceBranch, sourceWorktree, ...registeredMain(process.cwd()) };
        } catch (error) {
          landing = { sourceBranch, sourceWorktree };
          landingError = error instanceof Error ? error.message : String(error);
        }
      }
      run({ json, landing, landingError });
    }
  }
}
