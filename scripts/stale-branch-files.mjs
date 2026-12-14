import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import { isEntryPoint } from './lib/entrypoint.mjs';
const MAIN_REF = 'refs/heads/main';

function git(args, cwd, { binary = false } = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: binary ? null : 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function gitText(args, cwd) {
  return git(args, cwd).trim();
}

function treeBlob(commit, path, cwd) {
  const entries = git(['ls-tree', '-r', '-z', '--full-tree', commit, '--', `:(literal)${path}`], cwd, {
    binary: true,
  })
    .toString('utf8')
    .split('\0')
    .filter(Boolean);

  for (const entry of entries) {
    const separator = entry.indexOf('\t');
    if (separator === -1 || entry.slice(separator + 1) !== path) continue;
    const [, type, object] = entry.slice(0, separator).split(' ');
    return type === 'blob' ? object : null;
  }
  return null;
}

function changedPaths(base, branch, cwd) {
  return git(['diff', '--name-only', '--no-renames', '--diff-filter=ACMRTUXB', '-z', base, branch, '--'], cwd, {
    binary: true,
  })
    .toString('utf8')
    .split('\0')
    .filter(Boolean);
}

function probeGit(args, cwd) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  return result;
}

function refProbeError(ref, what, result) {
  const detail = result.stderr.trim() || `exit status ${result.status}`;
  return new Error(`cannot tell whether ${ref} exists: ${what}: ${detail}`);
}

/**
 * True when `ref` exists, false only when it is plainly absent. Absent means two independent answers agree:
 * `rev-parse --verify --quiet` exits 1 with nothing on stderr, and `for-each-ref` exits 0 with nothing on stderr and
 * does not list the ref. Both are needed. `--quiet` silences a missing ref, but git warns when the ref file is there
 * and unreadable ("ignoring broken ref", a dangling symref), also with status 1, so any stderr text is a damaged
 * main that must not be skipped; and a ref file git cannot open (permissions) is silent under `--quiet` while
 * `for-each-ref` still warns about it. Every other failure, such as a directory that is not a repository (128), is
 * thrown. A ref that exists but points at a missing object still resolves here and fails in the strict peel that
 * follows.
 */
export function refExists(ref, cwd) {
  const found = probeGit(['rev-parse', '--verify', '--quiet', '--end-of-options', ref], cwd);
  if (found.status === 0) return true;
  if (found.status !== 1 || found.stderr.trim() !== '') throw refProbeError(ref, 'git rev-parse', found);

  const listed = probeGit(['for-each-ref', '--format=%(refname)', '--', ref], cwd);
  if (listed.status !== 0 || listed.stderr.trim() !== '') throw refProbeError(ref, 'git for-each-ref', listed);
  if (listed.stdout.split('\n').includes(ref)) {
    throw new Error(`cannot tell whether ${ref} exists: it is listed but does not resolve`);
  }
  return false;
}

export function inspectBranch({ cwd = process.cwd(), branchSha, mainRef = MAIN_REF } = {}) {
  if (!branchSha) throw new Error('a pushed commit is required');
  const branch = gitText(['rev-parse', '--verify', '--end-of-options', `${branchSha}^{commit}`], cwd);
  // A single-branch or shallow clone has no local main to compare against. That is "nothing to check", said out
  // loud by the caller, not "cannot verify": the check cannot refuse what it has no base for.
  if (!refExists(mainRef, cwd)) return { mergeBase: null, skipped: 'no local main', findings: [] };
  const main = gitText(['rev-parse', '--verify', '--end-of-options', `${mainRef}^{commit}`], cwd);
  const base = gitText(['merge-base', main, branch], cwd);
  const merges = gitText(['rev-list', '--first-parent', '--merges', `${base}..${branch}`], cwd);

  if (merges) return { mergeBase: base, skipped: 'first-parent merge', findings: [] };

  const findings = [];
  for (const path of changedPaths(base, branch, cwd)) {
    const branchBlob = treeBlob(branch, path, cwd);
    if (!branchBlob) continue;

    const baseBlob = treeBlob(base, path, cwd);
    if (branchBlob === baseBlob) continue;

    const ancestors = gitText(['log', '--format=%H', base, '--', `:(literal)${path}`], cwd)
      .split('\n')
      .filter((commit) => commit && commit !== base);

    for (const ancestor of ancestors) {
      if (treeBlob(ancestor, path, cwd) === branchBlob) {
        findings.push({ path, ancestor });
        break;
      }
    }
  }

  return { mergeBase: base, skipped: null, findings };
}

function parsePushInput(input) {
  return input
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => {
      const fields = line.trim().split(/\s+/);
      if (fields.length !== 4) throw new Error(`invalid pre-push ref record: ${line}`);
      const [localRef, localSha, remoteRef, remoteSha] = fields;
      return { localRef, localSha, remoteRef, remoteSha };
    });
}

const FULL_COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * `PH_STALE_BRANCH_ALLOW`: full commit ids, separated by spaces or commas, that may be pushed although the check would
 * refuse them. It names exact commits and nothing else, so one deliberate push never switches the check off for the
 * next commit, and an abbreviation or a branch name is not accepted because it could name something else tomorrow.
 */
export function parseAllowedCommits(value) {
  const allowed = new Set();
  const ignored = [];
  for (const token of String(value ?? '')
    .split(/[\s,]+/)
    .filter(Boolean)) {
    if (FULL_COMMIT_ID.test(token.toLowerCase())) allowed.add(token.toLowerCase());
    else ignored.push(token);
  }
  return { allowed, ignored };
}

export function runPrePush(input, { cwd = process.cwd(), stderr = process.stderr, env = process.env } = {}) {
  const zeroSha = /^0+$/;
  const { allowed, ignored } = parseAllowedCommits(env.PH_STALE_BRANCH_ALLOW);
  let failed = false;

  for (const token of ignored) {
    stderr.write(
      `stale-branch-files: PH_STALE_BRANCH_ALLOW entry ${JSON.stringify(token)} ignored: it must be a full ` +
        '40- or 64-character commit id\n'
    );
  }

  for (const { localRef, localSha } of parsePushInput(input)) {
    if (!localRef.startsWith('refs/heads/') || localRef === MAIN_REF || zeroSha.test(localSha)) continue;

    const { findings, skipped } = inspectBranch({ cwd, branchSha: localSha });
    if (skipped === 'no local main') {
      stderr.write(
        `stale-branch-files: ${localRef} not checked: this repository has no local main branch to compare it against\n`
      );
      continue;
    }
    if (findings.length > 0 && allowed.has(localSha.toLowerCase())) {
      stderr.write(
        `stale-branch-files: ${localRef} at ${localSha} pushed on PH_STALE_BRANCH_ALLOW although ` +
          `${findings.length} changed file(s) match an older ancestor: ` +
          `${findings.map((finding) => JSON.stringify(finding.path)).join(', ')}\n`
      );
      continue;
    }
    for (const finding of findings) {
      stderr.write(
        `stale-branch-files: ${localRef} has ${JSON.stringify(finding.path)} matching ancestor ` +
          `${finding.ancestor.slice(0, 12)}, but not merge-base; verify this is intentional before pushing\n`
      );
      failed = true;
    }
    if (findings.length > 0) {
      stderr.write(
        `stale-branch-files: if ${localRef} is meant to look like this (a revert of a main commit, for example), ` +
          `push exactly this commit with PH_STALE_BRANCH_ALLOW=${localSha} set; it is read for that commit only ` +
          '(to push several stale refs at once, list one id per ref, separated by spaces)\n'
      );
    }
  }

  return failed ? 1 : 0;
}

function main() {
  try {
    process.exitCode = runPrePush(readFileSync(0, 'utf8'));
  } catch (error) {
    process.stderr.write(`stale-branch-files: cannot verify pushed branches: ${error.message}\n`);
    process.exitCode = 1;
  }
}

if (isEntryPoint(import.meta.url)) main();
