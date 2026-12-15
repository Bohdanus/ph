import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * A pass stamp records that the push gate went green on exactly one tree, on this machine, a short
 * time ago. The next push of that same tree (typically the mirror push right after the origin push of
 * the same commit) reuses the pass instead of running the full unit suite a second time.
 *
 * What a stamp is keyed by, and why each part is there:
 *   - the TREE of the commit, not the commit: two commits with the same tree run the same code, and a
 *     rebased or amended commit with a different tree can never reuse a stamp;
 *   - the gate definition (`PUSH_GATE_COMMANDS`): a stamp written by a different gate is not a pass of
 *     this one (the gate files are in the tree, so this is a second lock, not the only one);
 *   - platform, architecture and the Node major version: the suite's result is only evidence for the
 *     environment it ran in;
 *   - an age limit: a pass is a short-lived fact about a moving machine, not a permanent one.
 *
 * A stamp is only written after a FULL gate pass that started and finished on a checkout git reports as
 * clean (no tracked change, no untracked file that is not ignored, no assume-unchanged or skip-worktree
 * file, which would hide a change from git) at one HEAD. Limits that remain: a gate run that edits a file
 * and puts it back before it ends cannot be seen, and neither can the state of node_modules or any
 * unit test that reads live repository state. It is a convenience for one honest machine, not a security
 * boundary: whoever can write the stamp directory can also run `git push --no-verify`.
 *
 * "Every pushed commit" means the tip commit of each pushed ref, which is what git hands the pre-push
 * hook; the commits between a ref's old and new tip are not checked, and never were by the gate either.
 */
export const STAMP_VERSION = 1;
export const STAMP_MAX_AGE_MS = 2 * 60 * 60 * 1000;
/** Files older than this are removed when a new stamp is written, so the directory stays small. */
export const STAMP_PRUNE_AGE_MS = 24 * 60 * 60 * 1000;
export const STAMP_DIRNAME = 'ph-push-gate-stamps';

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_ID = /^0+$/;

export function gateDefinitionHash(commands) {
  return createHash('sha256').update(JSON.stringify(commands)).digest('hex');
}

export function stampEnvironment({
  platform = process.platform,
  arch = process.arch,
  nodeVersion = process.version,
} = {}) {
  return { platform, arch, nodeMajor: Number.parseInt(String(nodeVersion).replace(/^v/, ''), 10) };
}

export function buildStamp({ treeSha, commitSha, gateHash, now, environment }) {
  return { version: STAMP_VERSION, treeSha, commitSha, gateHash, writtenAtMs: now, environment };
}

/**
 * Whether `stamp` may stand in for a gate run on `treeSha` now. Every doubt answers no: the caller then
 * runs the real gate, which is what happens today.
 */
export function judgeStamp(stamp, { treeSha, gateHash, now, environment, maxAgeMs = STAMP_MAX_AGE_MS }) {
  if (stamp === null || typeof stamp !== 'object') return { ok: false, reason: 'no stamp for this tree' };
  if (stamp.version !== STAMP_VERSION) return { ok: false, reason: 'the stamp has another format version' };
  if (stamp.treeSha !== treeSha) return { ok: false, reason: 'the stamp is for another tree' };
  if (stamp.gateHash !== gateHash) return { ok: false, reason: 'the push gate definition changed since the stamp' };
  const recorded = stamp.environment;
  if (
    recorded === null ||
    typeof recorded !== 'object' ||
    recorded.platform !== environment.platform ||
    recorded.arch !== environment.arch ||
    recorded.nodeMajor !== environment.nodeMajor
  ) {
    return { ok: false, reason: 'the stamp was written in another environment (platform, architecture or Node)' };
  }
  const ageMs = now - stamp.writtenAtMs;
  if (!Number.isFinite(ageMs)) return { ok: false, reason: 'the stamp has no valid time' };
  if (ageMs < 0) return { ok: false, reason: 'the stamp is dated in the future' };
  if (ageMs > maxAgeMs) return { ok: false, reason: 'the stamp is older than its allowed age' };
  return { ok: true, ageMs };
}

// `--no-replace-objects`: a `refs/replace` entry makes one commit read as another, which would let a stamp for
// the replacement's tree vouch for a commit with a different tree. The buffer is large because `ls-files -v`
// lists every tracked file.
function git(cwd, args) {
  return execFileSync('git', ['--no-replace-objects', '--no-optional-locks', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
  }).trim();
}

function isCommitId(value) {
  return typeof value === 'string' && OBJECT_ID.test(value) && !ZERO_ID.test(value);
}

function isZeroId(value) {
  return typeof value === 'string' && OBJECT_ID.test(value) && ZERO_ID.test(value);
}

/** The tree id of `sha`, or null for a deleted ref (all zeros), a malformed id or an unknown object. */
export function treeOfCommit(cwd, sha) {
  if (!isCommitId(sha)) return null;
  try {
    const tree = git(cwd, ['rev-parse', '--verify', '--quiet', `${sha}^{tree}`]);
    return OBJECT_ID.test(tree) ? tree : null;
  } catch {
    return null;
  }
}

/** The git directory shared by every worktree of this repository. Null when git will not say. */
export function gitCommonDir(cwd) {
  try {
    // Canonical, so the main checkout (which git answers with a relative `.git`) and a linked worktree (an
    // absolute path) name the same directory the same way, whatever symlinks lie on the route.
    // `.native` asks the operating system, which on Windows also expands 8.3 short names (RUNNER~1), the form a
    // relative `.git` resolved against a short temp path keeps; git itself answers a linked worktree with the long form.
    return realpathSync.native(resolve(cwd, git(cwd, ['rev-parse', '--git-common-dir'])));
  } catch {
    return null;
  }
}

/**
 * HEAD, its tree and whether the checkout is clean (no tracked change, no untracked file that is not ignored,
 * and no entry git was told to ignore changes to). Null when git cannot answer, which callers treat as
 * "do not trust".
 */
export function snapshotWorktree(cwd) {
  try {
    const commitSha = git(cwd, ['rev-parse', '--verify', 'HEAD']);
    const treeSha = git(cwd, ['rev-parse', '--verify', 'HEAD^{tree}']);
    // `ls-files -v` tags a normal entry `H`; assume-unchanged (lowercase), skip-worktree (`S`, also what a
    // sparse checkout sets) and unmerged (`M`) entries are ones `git status` cannot be trusted about.
    const hidden = git(cwd, ['ls-files', '-v'])
      .split('\n')
      .some((line) => line !== '' && line[0] !== 'H');
    const clean = !hidden && git(cwd, ['status', '--porcelain=v1', '--untracked-files=all']) === '';
    return { commitSha, treeSha, clean };
  } catch {
    return null;
  }
}

/**
 * A full push gate runs in this checkout. Only a clean checkout of the pushed tree can
 * establish a pass for that push. Different commits with identical trees are safe.
 */
export function verifyGateCheckout(cwd, shas, snapshot = snapshotWorktree(cwd)) {
  if (!snapshot?.clean) return { ok: false, reason: 'the gate checkout is unreadable or dirty' };
  if (shas.some((sha) => !isCommitId(sha) && !isZeroId(sha))) {
    return { ok: false, reason: 'a pushed id is not a full object id' };
  }
  const commits = shas.filter(isCommitId);
  if (commits.length === 0) return { ok: false, reason: 'the push carries no commit to verify' };
  if (commits.some((sha) => treeOfCommit(cwd, sha) !== snapshot.treeSha)) {
    return { ok: false, reason: 'the gate checkout tree differs from a pushed tree' };
  }
  return { ok: true };
}

function stampFile(commonDir, treeSha) {
  return join(commonDir, STAMP_DIRNAME, `${treeSha}.json`);
}

/** The stored stamp for `treeSha`, or null when absent or unreadable. Never throws. */
export function readStamp(commonDir, treeSha) {
  try {
    return JSON.parse(readFileSync(stampFile(commonDir, treeSha), 'utf8'));
  } catch {
    return null;
  }
}

function pruneStamps(commonDir, now, keep) {
  const dir = join(commonDir, STAMP_DIRNAME);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const file = join(dir, name);
    // Never the stamp just written, whatever the clock says.
    if (file === keep) continue;
    try {
      // A stamp is as old as it says; anything unreadable (a crashed writer's temporary file, a damaged stamp)
      // is as old as its file.
      let writtenAtMs = Number.NaN;
      if (name.endsWith('.json')) {
        try {
          writtenAtMs = JSON.parse(readFileSync(file, 'utf8')).writtenAtMs;
        } catch {
          // Falls through to the file's own age.
        }
      }
      const ageMs = Number.isFinite(writtenAtMs) ? now - writtenAtMs : Date.now() - statSync(file).mtimeMs;
      if (ageMs > STAMP_PRUNE_AGE_MS) rmSync(file, { force: true });
    } catch {
      // A file another run just replaced or removed is not an error.
    }
  }
}

function writeStamp(commonDir, stamp, now) {
  const dir = join(commonDir, STAMP_DIRNAME);
  mkdirSync(dir, { recursive: true });
  const file = stampFile(commonDir, stamp.treeSha);
  // Write beside the target and rename, so a reader never sees half a stamp.
  const staging = `${file}.${process.pid}.tmp`;
  writeFileSync(staging, `${JSON.stringify(stamp)}\n`);
  renameSync(staging, file);
  pruneStamps(commonDir, now, file);
}

/**
 * Whether a push of `shas` may skip the gate: EVERY pushed commit's tree needs a valid stamp. A push of
 * nothing but deletions has no tree to vouch for, so it never reuses a pass.
 */
export function checkPush({
  cwd,
  shas,
  gateHash,
  now = Date.now(),
  environment = stampEnvironment(),
  maxAgeMs = STAMP_MAX_AGE_MS,
  env = process.env,
}) {
  if (env.PH_PUSH_GATE_FORCE === '1') return { reuse: false, reason: 'PH_PUSH_GATE_FORCE=1 asks for a full gate run' };
  // Git only ever hands over full object ids, the all-zero one for a deleted ref. Any other token means
  // something other than git is driving this, and every doubt answers no.
  const malformed = shas.find((sha) => !isCommitId(sha) && !isZeroId(sha));
  if (malformed !== undefined) return { reuse: false, reason: 'a pushed id is not a full object id' };
  const commits = [...new Set(shas.filter(isCommitId))];
  if (commits.length === 0) return { reuse: false, reason: 'the push carries no commit to vouch for' };
  const commonDir = gitCommonDir(cwd);
  if (commonDir === null) return { reuse: false, reason: 'git did not report the repository directory' };
  const trees = new Set();
  let oldestAgeMs = 0;
  for (const sha of commits) {
    const treeSha = treeOfCommit(cwd, sha);
    if (treeSha === null) return { reuse: false, reason: `the tree of ${sha.slice(0, 9)} cannot be read` };
    const verdict = judgeStamp(readStamp(commonDir, treeSha), { treeSha, gateHash, now, environment, maxAgeMs });
    if (!verdict.ok) return { reuse: false, reason: `${verdict.reason} (tree ${treeSha.slice(0, 9)})` };
    trees.add(treeSha);
    oldestAgeMs = Math.max(oldestAgeMs, verdict.ageMs);
  }
  return { reuse: true, trees: [...trees], oldestAgeMs };
}

/**
 * Called after the full gate passed. `before` is the snapshot taken when the gate started. A stamp is
 * written only when the checkout was clean at the start AND at the end, at the same HEAD: a gate that
 * ran over uncommitted files, or that changed tracked files, says nothing about a committed tree.
 */
export function recordPass({ cwd, before, gateHash, now = Date.now(), environment = stampEnvironment() }) {
  const after = snapshotWorktree(cwd);
  if (before === null || after === null) return { recorded: false, reason: 'git state could not be read' };
  if (!before.clean) return { recorded: false, reason: 'the checkout had uncommitted changes when the gate started' };
  if (!after.clean) return { recorded: false, reason: 'the gate left the checkout with changes' };
  if (before.commitSha !== after.commitSha) return { recorded: false, reason: 'HEAD moved while the gate ran' };
  const commonDir = gitCommonDir(cwd);
  if (commonDir === null) return { recorded: false, reason: 'git did not report the repository directory' };
  try {
    writeStamp(
      commonDir,
      buildStamp({ treeSha: after.treeSha, commitSha: after.commitSha, gateHash, now, environment }),
      now
    );
  } catch (error) {
    return { recorded: false, reason: `the stamp could not be written: ${error.message}` };
  }
  return { recorded: true, treeSha: after.treeSha };
}
