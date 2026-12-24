#!/usr/bin/env node
/** Run the on-demand metadata, full-unit, and performance profile on EC2 in an isolated checkout. */
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { assertWorktree } from './assert-worktree.mjs';

import { isEntryPoint } from './lib/entrypoint.mjs';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOST = 'e2e';
const LOCK_PATH = 'e2e/.swarm-ec2-unit-offload';
const DEFAULT_WAIT = 30 * 60_000;
const DEFAULT_LEASE_MS = 30 * 60_000;
const MIN_LEASE_MS = 30_000;
const MAX_CAPTURE = 64 * 1024;
const DURATION = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i;
const SCALE = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };

export function parseDuration(value) {
  const match = DURATION.exec(String(value).trim());
  if (!match) return null;
  const result = Math.round(Number(match[1]) * SCALE[(match[2] || 'm').toLowerCase()]);
  return Number.isSafeInteger(result) ? result : null;
}

export function parseArgs(args) {
  let ref = null;
  let timeoutMs = DEFAULT_WAIT;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--commit' || arg === '-c') {
      if (ref !== null || !args[i + 1] || args[i + 1].startsWith('-')) throw new Error(`${arg} requires one ref`);
      ref = args[++i];
    } else if (arg === '--timeout') {
      if (i + 1 >= args.length || !/^\d+$/.test(args[i + 1])) throw new Error('--timeout requires milliseconds');
      timeoutMs = Number(args[++i]);
      if (!Number.isSafeInteger(timeoutMs)) throw new Error('--timeout is out of range');
    } else if (!arg.startsWith('-') && ref === null) ref = arg;
    else throw new Error(`Unknown or duplicate argument: ${arg}`);
  }
  return { help: false, ref, timeoutMs };
}

function git(args) {
  const result = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || `git ${args.join(' ')} failed`).trim());
  return result.stdout.trim();
}

export function resolveCommit(ref) {
  let expression = 'HEAD';
  if (ref) {
    if (/^[0-9a-f]{40}$/i.test(ref)) expression = ref;
    else {
      const valid = spawnSync('git', ['check-ref-format', '--branch', ref], { cwd: ROOT, encoding: 'utf8' });
      if (valid.status !== 0) throw new Error(`Invalid branch or commit SHA: ${ref}`);
      expression = `refs/heads/${ref}`;
    }
  }
  const sha = git(['rev-parse', '--verify', `${expression}^{commit}`]);
  if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error('Git did not resolve the ref to a full commit SHA');
  return sha;
}

function board(args, identity) {
  return spawnSync(process.execPath, [path.join(ROOT, 'scripts/agent-board.mjs'), ...args, '--agent', identity], {
    cwd: ROOT,
    encoding: 'utf8',
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

class Lock {
  constructor(timeoutMs) {
    this.identity = `ec2-unit-offload/${process.pid}/${randomUUID()}`;
    const requested = parseDuration(process.env.EC2_UNIT_LOCK_LEASE || `${DEFAULT_LEASE_MS}ms`);
    this.leaseMs = Math.max(MIN_LEASE_MS, requested && requested > 0 ? requested : DEFAULT_LEASE_MS);
    this.lease = `${this.leaseMs}ms`;
    this.timeoutMs = timeoutMs;
    this.held = false;
  }
  acquire() {
    const deadline = Date.now() + this.timeoutMs;
    do {
      const result = board(['hold', LOCK_PATH, '--lease', this.lease], this.identity);
      if (result.status === 0) {
        this.held = true;
        return true;
      }
      if (result.status !== 4)
        throw new Error(`Swarm lock unavailable (exit ${result.status}): ${(result.stderr || result.stdout).trim()}`);
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${LOCK_PATH}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(3_000, deadline - Date.now()));
    } while (true);
  }
  renew() {
    return board(['hold', LOCK_PATH, '--lease', this.lease], this.identity).status === 0;
  }
  release() {
    if (!this.held) return true;
    const result = board(['unlock', LOCK_PATH], this.identity);
    this.held = false;
    if (result.status !== 0)
      throw new Error(
        `Could not release ${LOCK_PATH} (exit ${result.status}): ${(result.stderr || result.stdout).trim()}`
      );
    return true;
  }
}

const REMOTE_SCRIPT = String.raw`set -Eeuo pipefail
commit="$1"
run_id="$2"
root=/home/ubuntu/ph
worktree="$root/.kilo/worktrees/ec2-unit-offload-$run_id"
created=0
cleanup() {
  local status=$?
  trap - EXIT
  if (( created )); then
    if ! git -C "$root" worktree remove --force "$worktree" >/dev/null; then
      echo "could not remove owned worktree $worktree" >&2
      status=1
    fi
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo 'invalid full commit SHA' >&2; exit 2; }
[[ "$run_id" =~ ^[0-9a-f-]{36}$ ]] || { echo 'invalid run id' >&2; exit 2; }
git -C "$root" fetch origin --prune
git -C "$root" cat-file -e "$commit^{commit}" || { echo "commit $commit is not available after fetching origin" >&2; exit 3; }
git -C "$root" worktree add --detach "$worktree" "$commit"
created=1
cd "$worktree"
npm ci
npm run --silent test:meta
npm run --silent test -- --silent
npm run --silent test:performance
`;

export function createRemoteInvocation(commit, runId) {
  if (!/^[0-9a-f]{40}$/.test(commit) || !/^[0-9a-f-]{36}$/.test(runId))
    throw new Error('Invalid remote invocation arguments');
  return { command: ['ssh', '-T', HOST, 'bash', '-s', '--', commit, runId], input: REMOTE_SCRIPT };
}

function runRemote(commit, runId, { signal, stream = true } = {}) {
  const invocation = createRemoteInvocation(commit, runId);
  return new Promise((resolve, reject) => {
    const child = spawn(invocation.command[0], invocation.command.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const append = (current, chunk) => (current + chunk).slice(-MAX_CAPTURE);
    child.stdout.on('data', (chunk) => {
      const s = chunk.toString();
      stdout = append(stdout, s);
      if (stream) process.stdout.write(s);
    });
    child.stderr.on('data', (chunk) => {
      const s = chunk.toString();
      stderr = append(stderr, s);
      if (stream) process.stderr.write(s);
    });
    child.once('error', reject);
    child.once('close', (code, sig) => resolve({ status: code ?? (sig ? 1 : 0), stdout, stderr }));
    if (signal) {
      const stop = () => {
        child.kill('SIGTERM');
        const escalation = setTimeout(() => child.kill('SIGKILL'), 5_000);
        escalation.unref?.();
        child.once('close', () => clearTimeout(escalation));
      };
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    }
    child.stdin.end(invocation.input);
  });
}

export async function run({ ref, timeoutMs, log = console.log } = {}) {
  assertWorktree({ write: log });
  const commit = resolveCommit(ref);
  const lock = new Lock(timeoutMs ?? DEFAULT_WAIT);
  lock.acquire();
  log(`[ec2-unit-offload] lock acquired; running meta, full unit, and performance checks for ${commit}`);
  const controller = new AbortController();
  let lost = false;
  let interrupted = false;
  const onSignal = () => {
    interrupted = true;
    log('[ec2-unit-offload] interrupted; stopping SSH and waiting for it to close before releasing the lock');
    controller.abort();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const renewEvery = Math.max(10_000, Math.floor(lock.leaseMs / 3));
  const timer = setInterval(() => {
    if (!lock.renew()) {
      lost = true;
      log('[ec2-unit-offload] lock renewal failed; stopping remote gate');
      controller.abort();
    }
  }, renewEvery);
  timer.unref?.();
  let status = 1;
  try {
    const result = await runRemote(commit, randomUUID(), { signal: controller.signal });
    status = lost || interrupted ? 1 : result.status;
    log(
      status === 0
        ? `[ec2-unit-offload] full unit profile passed for ${commit}`
        : `[ec2-unit-offload] full unit profile failed (exit ${status})`
    );
  } finally {
    clearInterval(timer);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    lock.release();
    log('[ec2-unit-offload] lock released');
  }
  return status;
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv.slice(2));
  } catch (error) {
    console.error(`[ec2-unit-offload] ${error.message}`);
    return 2;
  }
  if (options.help) {
    console.log(
      'Usage: npm run test:ec2:unit [-- <full-sha-or-local-branch>] [--timeout <wait-ms>]\nAlways acquires the EC2 unit-test lock; remote execution uses an isolated worktree and runs meta checks, the full unit suite, and performance checks.'
    );
    return 0;
  }
  return run(options).catch((error) => {
    console.error(`[ec2-unit-offload] ${error.message}`);
    return 1;
  });
}

if (isEntryPoint(import.meta.url)) process.exitCode = await main(process.argv);
