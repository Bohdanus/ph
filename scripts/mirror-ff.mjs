#!/usr/bin/env node
/**
 * Bring the public mirror's main to origin/main's exact commit: the compatibility command for the mirror leg.
 *
 *   node scripts/mirror-ff.mjs [--sha <full-sha>] [--dry-run]
 *
 * Origin is canonical; the mirror only ever follows it. Since PEWORK-410 this command pushes nothing itself: a
 * fast-forward is handed to `publish-main`, which holds the publication lease, runs (or, for a half-delivered
 * batch, reuses) the one full gate, validates the exact CI workflow precondition or waits for hosted CI, and
 * confirms both push destinations. Run it from a CLEAN
 * worktree whose HEAD is the commit being published: the gate tests the working tree.
 *
 * It refuses when the mirror is not an ancestor of the target (mirror-only commits are proposals to merge and
 * publish, never to overwrite).
 *
 * Exit: 0 delivered or already there, 75 deferred or busy, 1 refused or failed.
 */
import { spawnSync } from 'node:child_process';
import { isEntryPoint } from './lib/entrypoint.mjs';
import { exitCodeFor, OUTCOME } from './lib/publication-guard.mjs';
import { describeError, describeOutcome, publishMain } from './publish-main.mjs';

/**
 * The decision, without any git: what to do given the facts.
 * @param {{ clean: boolean; head: string; target: string; mirrorMain: string | null; mirrorIsAncestor: boolean; onOrigin: boolean }} facts
 * @returns {{ action: 'push' | 'noop' | 'refuse'; reason: string }}
 */
export function decide({ clean, head, target, mirrorMain, mirrorIsAncestor, onOrigin }) {
  if (!/^[0-9a-f]{40}$/.test(target)) return { action: 'refuse', reason: 'the target is not a full 40-character sha' };
  if (!onOrigin)
    return {
      action: 'refuse',
      reason: 'the target is not contained in origin/main; the mirror only follows commits already landed on origin',
    };
  if (!clean)
    return {
      action: 'refuse',
      reason: 'the working tree is not clean; the pre-push suite would test uncommitted files',
    };
  if (head !== target) {
    return {
      action: 'refuse',
      reason: `HEAD is ${head.slice(0, 9)} but the target is ${target.slice(0, 9)}; check out the target detached in a clean worktree first`,
    };
  }
  if (mirrorMain === target) return { action: 'noop', reason: 'the mirror is already at the target' };
  if (mirrorMain === null) return { action: 'refuse', reason: 'the remote has no main to fast-forward' };
  if (!mirrorIsAncestor)
    return {
      action: 'refuse',
      reason: `the mirror's main ${mirrorMain.slice(0, 9)} is not an ancestor of the target: it holds commits origin lacks, so land them on origin first`,
    };
  return { action: 'push', reason: 'fast-forward' };
}

/** @param {string[]} argv */
export function parseArgs(argv) {
  const options = { sha: '', remote: 'mirror', dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--sha') options.sha = argv[++i] ?? '';
    else if (arg === '--remote') options.remote = argv[++i] ?? '';
    else if (arg === '--dry-run') options.dryRun = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!/^[\w.-]+$/.test(options.remote)) throw new Error('--remote must be a plain remote name');
  if (options.remote === 'origin')
    throw new Error('--remote origin is refused: origin is canonical and only ever receives work through main:landing');
  if (options.remote !== 'mirror') throw new Error('--remote can only be mirror: publication knows no other follower');
  return options;
}

/** @typedef {(args: string[]) => { status: number | null; stdout: string; stderr: string }} RunGit */

/** @type {RunGit} */
const defaultRunGit = (args) => {
  const result = spawnSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
};

/** @param {string[]} argv @param {RunGit} git */
export async function main(argv, git = defaultRunGit, { publish = publishMain } = {}) {
  const out = (text) => process.stdout.write(`${text}\n`);
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
  // Resolve the push endpoints for the preview. The publisher repeats these checks under its lease.
  const readPushTip = (remote) => {
    const listed = git(['remote', 'get-url', '--push', '--all', remote]);
    const urls = [
      ...new Set(
        listed.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
      ),
    ];
    if (listed.status !== 0 || urls.length !== 1 || urls[0].startsWith('-')) return null;
    const url = urls[0];
    const resolved = git(['ls-remote', '--get-url', '--', url]);
    if (resolved.status !== 0 || resolved.stdout.trim() !== url) return null;
    const readback = git(['ls-remote', '--exit-code', '--', url, 'refs/heads/main']);
    const rows = readback.stdout.trim().split('\n').filter(Boolean);
    const [sha, ref] = (rows[0] ?? '').trim().split(/\s+/);
    if (readback.status !== 0 || rows.length !== 1 || !/^[0-9a-f]{40}$/.test(sha ?? '') || ref !== 'refs/heads/main')
      return null;
    const fetched = git(['fetch', '-q', '--no-tags', '--no-write-fetch-head', '--', url, 'refs/heads/main']);
    if (fetched.status !== 0) return null;
    // The ref can move between advertisement and fetch. Never report a stale no-op.
    const confirmed = git(['ls-remote', '--exit-code', '--', url, 'refs/heads/main']);
    return confirmed.status === 0 && confirmed.stdout.trim() === sha + '\trefs/heads/main' ? sha : null;
  };
  const originMain = readPushTip('origin');
  const mirrorMain = readPushTip(options.remote);
  if (!originMain || !mirrorMain) {
    out(`refused: could not verify the single push endpoint of origin and ${options.remote}`);
    return 1;
  }
  const read = (...args) => git(args).stdout.trim();
  const target = options.sha || originMain;
  const decision = decide({
    clean: read('status', '--porcelain') === '',
    head: read('rev-parse', 'HEAD'),
    target,
    mirrorMain,
    mirrorIsAncestor: git(['merge-base', '--is-ancestor', mirrorMain, target]).status === 0,
    onOrigin: originMain === target || git(['merge-base', '--is-ancestor', target, originMain]).status === 0,
  });
  const short = (sha) => String(sha).slice(0, 9);
  if (decision.action === 'refuse') {
    out(`refused: ${decision.reason}`);
    return 1;
  }
  if (decision.action === 'noop') {
    out(`${options.remote}/main already at ${short(target)}`);
    return 0;
  }
  if (options.dryRun) {
    out(`would push ${short(mirrorMain)}..${short(target)} to ${options.remote}/main (fast-forward)`);
    return 0;
  }
  try {
    const result = await publish(target, { requireOrigin: true });
    out(describeOutcome(result));
    if (result.outcome === OUTCOME.PUBLISHED && result.priorMirrorSha) {
      out(`pre-push mirror/main: ${result.priorMirrorSha}`);
    }
    return exitCodeFor(result.outcome);
  } catch (error) {
    process.stderr.write(`${describeError(error)}\n`);
    return 1;
  }
}

if (isEntryPoint(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
