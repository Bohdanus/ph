#!/usr/bin/env node
/**
 * Fast-forward the public mirror's main to origin/main's exact commit, and say so in one line.
 *
 *   node scripts/mirror-ff.mjs [--sha <full-sha>] [--remote mirror] [--dry-run]
 *
 * Origin is canonical; the mirror only ever follows it. Run this from a CLEAN worktree whose
 * HEAD is the commit being pushed: the pre-push hook runs the whole suite against the working
 * tree, so a push from a dirty or stale checkout (the designated main checkout, an old branch)
 * tests the wrong code and fails on things that are not in the commit. That mistake cost a full
 * suite run and a misleading six-test failure once, so it is refused here before any push.
 * When the origin push of this same commit (or tree) passed the gate on this machine within two hours,
 * the hook reuses that pass instead of re-running the suite (scripts/lib/push-gate-stamp.mjs).
 *
 * It refuses when the mirror is not an ancestor of the target (a fast-forward is the only move;
 * mirror-only commits are proposals to land on origin, never to overwrite), prints one line on
 * success with the tree check, and on failure prints only the lines that name the failure,
 * not the suite's output.
 *
 * Exit: 0 pushed or already there, 1 refused or failed.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { isEntryPoint } from './lib/entrypoint.mjs';
import { createPublicationGuard, exitCodeFor, OUTCOME } from './lib/publication-guard.mjs';

const SSH_KEEPALIVE = 'ssh -o ServerAliveInterval=30';
const FAILURE_LINE =
  /(^|\s)(FAIL|Error|error:|rejected|fatal:|AssertionError|hook declined)\b|\[remote rejected\]|failed to push/;
const MAX_FAILURE_LINES = 25;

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

/**
 * Only the lines of a push's output that name a failure, bounded, in place of the whole suite.
 * @param {string} output
 */
export function failureExcerpt(output) {
  const clean = output.replace(/(?:\u001b|\^\[)\[[0-9;]*m/g, '');
  const lines = clean.split('\n').filter((line) => FAILURE_LINE.test(line));
  const unique = [...new Set(lines.map((line) => line.trim().slice(0, 200)))];
  return unique.slice(0, MAX_FAILURE_LINES).join('\n');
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
  return options;
}

/** @typedef {(args: string[], env?: Record<string, string>) => { status: number | null; stdout: string; stderr: string }} RunGit */

/** @type {RunGit} */
const defaultRunGit = (args, env = {}) => {
  const result = spawnSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
};

/** @param {string[]} argv @param {RunGit} git */
export async function main(argv, git = defaultRunGit, { guard } = {}) {
  const out = (text) => process.stdout.write(`${text}\n`);
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
  const read = (...args) => git(args).stdout.trim();
  const fetched = [git(['fetch', '-q', 'origin']), git(['fetch', '-q', options.remote])];
  if (fetched.some((result) => result.status !== 0)) {
    out(`refused: could not fetch origin and ${options.remote}`);
    return 1;
  }
  const target = options.sha || read('rev-parse', 'origin/main');
  const mirrorRef = `${options.remote}/main`;
  const mirrorMain = git(['rev-parse', '--verify', '-q', mirrorRef]).status === 0 ? read('rev-parse', mirrorRef) : null;
  const decision = decide({
    clean: read('status', '--porcelain') === '',
    head: read('rev-parse', 'HEAD'),
    target,
    mirrorMain,
    mirrorIsAncestor: mirrorMain !== null && git(['merge-base', '--is-ancestor', mirrorMain, target]).status === 0,
    onOrigin: git(['merge-base', '--is-ancestor', target, 'origin/main']).status === 0,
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
  // PEWORK-268: the same decision as publish-main. One lease (a duplicate is BUSY), one bounded CI wait whose
  // expiry is never permission, then a fresh look at the mirror tip before the single push.
  const publication =
    guard ??
    createPublicationGuard({
      gitCommonDir: path.resolve(read('rev-parse', '--path-format=absolute', '--git-common-dir')),
    });
  const lease = await publication.lease(target);
  if (!lease.ok) {
    out(`${OUTCOME.BUSY}: ${lease.reason}; nothing pushed`);
    return exitCodeFor(OUTCOME.BUSY);
  }
  try {
    const ci = await publication.waitForCi({ priorMirrorSha: mirrorMain });
    if (ci.outcome !== 'READY') {
      out(`${ci.outcome}: ${ci.reason}; nothing pushed`);
      return exitCodeFor(OUTCOME.DEFERRED);
    }
    if (git(['fetch', '-q', options.remote]).status !== 0 || read('rev-parse', mirrorRef) !== mirrorMain) {
      out(`${OUTCOME.DEFERRED}: ${options.remote}/main moved during the CI wait; nothing pushed`);
      return exitCodeFor(OUTCOME.DEFERRED);
    }
    return pushAndVerify();
  } finally {
    await lease.release();
  }

  function pushAndVerify() {
    const pushed = git(['push', options.remote, `${target}:refs/heads/main`], { GIT_SSH_COMMAND: SSH_KEEPALIVE });
    if (pushed.status !== 0) {
      out(`push failed (${options.remote} still at ${short(mirrorMain)}); lines that name the failure:`);
      out(failureExcerpt(`${pushed.stdout}\n${pushed.stderr}`) || '(none matched; rerun the push by hand to read it)');
      return 1;
    }
    git(['fetch', '-q', options.remote]);
    const identical = read('rev-parse', `${mirrorRef}^{tree}`) === read('rev-parse', `${target}^{tree}`);
    out(
      `${options.remote}/main ${short(mirrorMain)}..${short(target)} pushed; trees ${identical ? 'identical' : 'DIFFER'}`
    );
    return identical ? 0 : 1;
  }
}

if (isEntryPoint(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
