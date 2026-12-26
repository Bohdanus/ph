/**
 * `npm run test:e2e:clean`: remove this checkout's generated e2e output, keeping `test-results/results.json`.
 *
 * It deletes evidence, so every doubt is a refusal: output that a run may still be writing, a root that is a link or
 * not a directory, a link anywhere inside, or anything that changed since it was planned stays where it is.
 */
import { lstatSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { isEntryPoint } from './lib/entrypoint.mjs';
import { acquireMany, listHolders } from './lib/ph-lock/index.mjs';
import { pidExists } from './lib/process-identity.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const PREFIX = '[e2e-clean]';
const RUN_CLASSES = ['suite', 'e2e'];
/** Covers starting the lock keepers on a busy machine, not waiting for a run: a held slot is refused before this. */
const LOCK_WAIT = '10s';
const RAW_RECORD = /^e2e-raw-lock-warning-\d+\.json$/;

class Refusal extends Error {}

function message(error) {
  return error instanceof Error ? error.message : String(error);
}

/** `read()`, or null when the path does not exist. Every other failure is the caller's to refuse on. */
function unlessMissing(read) {
  try {
    return read();
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function readRecord(file) {
  const text = unlessMissing(() => readFileSync(file, 'utf8'));
  if (text === null) return null;
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    // Reported below, together with a record of the wrong shape.
  }
  if (!record || typeof record !== 'object') throw new Refusal(`${file} is not a readable run record`);
  return record;
}

/** Refuse unless every recorded run of this checkout is known to have stopped. */
function assertRunsStopped({ repoRoot, env, holdersOf, exists }) {
  // The filter benchmark writes under test-results/ holding only a `heavy` slot, which is a pool and excludes nobody.
  for (const holder of holdersOf({ className: 'heavy', cwd: repoRoot, env })) {
    const elsewhere = holder.cwd && path.relative(repoRoot, realpathSync(holder.cwd)).split(path.sep)[0] === '..';
    if (!elsewhere) throw new Refusal(`a heavy job may be using this checkout: ${holder.cmd ?? holder.id}`);
  }

  const directory = path.join(repoRoot, '.kilo');
  const runFile = path.join(directory, 'e2e-last-run.json');
  const run = readRecord(runFile);
  if (run && !run.finishedAt) {
    if (exists(run.pid) !== false) throw new Refusal(`${runFile} records an unfinished run (pid ${run.pid})`);
    // The lock keeper stops the process group of a wrapper that dies. Without a lock, Playwright can outlive it.
    if (run.lock?.status !== 'locked')
      throw new Refusal(`${runFile} records an unfinished run without a lock; its processes may still be running`);
  }

  for (const name of unlessMissing(() => readdirSync(directory)) ?? []) {
    if (!RAW_RECORD.test(name)) continue;
    const file = path.join(directory, name);
    const raw = readRecord(file);
    if (raw && exists(raw.pid) !== false)
      throw new Refusal(
        `${file} records a raw Playwright run (pid ${raw.pid}) that may still be active; delete the file if it has ended`
      );
  }
}

/** What must still be true of an entry when it is removed. Removing children changes a directory's own times. */
function identity(file) {
  const stat = lstatSync(file, { bigint: true });
  const kind = stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other';
  const content = kind === 'file' ? `:${stat.size}:${stat.mtimeNs}` : '';
  return { kind, dev: stat.dev, key: `${kind}:${stat.dev}:${stat.ino}${content}` };
}

function planTree(target, dev, steps) {
  const { kind, dev: entryDev, key } = identity(target);
  if (kind === 'other' || entryDev !== dev)
    throw new Refusal(`${target} is a link, a special file or on another filesystem`);
  if (kind === 'directory') for (const name of readdirSync(target)) planTree(path.join(target, name), dev, steps);
  steps.push({ target, kind, key });
}

/** Removal steps for one output root, children first; empty when the root does not exist. */
function planRoot(repoRoot, name, { keep = null } = {}) {
  const root = path.join(repoRoot, name);
  const found = unlessMissing(() => identity(root));
  if (!found) return [];
  const { dev } = identity(repoRoot);
  if (found.kind !== 'directory' || realpathSync(root) !== root || found.dev !== dev)
    throw new Refusal(`${root} is a link, is not a directory or is on another filesystem`);
  const steps = [];
  if (keep === null) planTree(root, dev, steps);
  else for (const entry of readdirSync(root)) if (entry !== keep) planTree(path.join(root, entry), dev, steps);
  return steps.map((step) => ({ ...step, root, rootKey: found.key }));
}

function acquireRunLocks(options) {
  return acquireMany(RUN_CLASSES, options);
}

/**
 * @returns {Promise<{ status: 'cleaned' | 'refused', removed: number, reason?: string }>} `removed` counts files and
 * directories; a refusal after planning can follow some removals, and everything not yet removed is kept.
 */
export async function cleanE2EOutput({
  repoRoot: requestedRoot = REPO_ROOT,
  env = process.env,
  acquireLocks = acquireRunLocks,
  holdersOf = listHolders,
  exists = pidExists,
  unlink = unlinkSync,
  onPlanned = () => {},
} = {}) {
  let lock = null;
  let removed = 0;
  try {
    const repoRoot = realpathSync(requestedRoot);
    const activity = { repoRoot, env, holdersOf, exists };
    // Before queueing, because acquiring a slot stops the process group of a stale holder, and a cleanup must not.
    for (const className of RUN_CLASSES) {
      const [holder] = holdersOf({ className, cwd: repoRoot, env });
      if (holder)
        throw new Refusal(
          `the ${className} slot is recorded as held by ${holder.cmd ?? holder.id}; if that job has ended, the next e2e run clears the record`
        );
    }
    assertRunsStopped(activity);

    const lockLog = [];
    lock = await acquireLocks({
      env: { ...env, PH_LOCK_MAX_WAIT: LOCK_WAIT },
      cwd: repoRoot,
      command: 'npm run test:e2e:clean',
      log: (line) => lockLog.push(line),
    });
    const assertLocked = () => {
      if (!lock.protected)
        throw new Refusal(`the e2e queue is not held (${[lock.reason, ...lockLog].filter(Boolean).join('; ')})`);
    };
    assertLocked();

    const steps = [
      ...planRoot(repoRoot, 'test-results', { keep: 'results.json' }),
      ...planRoot(repoRoot, 'playwright-report'),
    ];
    await onPlanned();

    let checkedDirectory = null;
    for (const { target, kind, key, root, rootKey } of steps) {
      // Lets a lost lock be noticed between removals.
      await setImmediate();
      assertLocked();
      // Once per directory, not per file: reading the holders starts a Git process.
      if (path.dirname(target) !== checkedDirectory) assertRunsStopped(activity);
      checkedDirectory = path.dirname(target);
      // A parent swapped for a link keeps the files' identities, so the path itself must still resolve to itself.
      const parent = path.dirname(target);
      if (realpathSync(parent) !== parent || identity(root).key !== rootKey || identity(target).key !== key)
        throw new Refusal(`${target} changed while it was being cleaned`);
      if (kind === 'directory') rmdirSync(target);
      else unlink(target);
      removed += 1;
    }
    return { status: 'cleaned', removed };
  } catch (error) {
    return { status: 'refused', removed, reason: message(error) };
  } finally {
    await lock?.release?.();
  }
}

if (isEntryPoint(import.meta.url)) {
  const [argument] = process.argv.slice(2);
  const result = argument
    ? { status: 'refused', removed: 0, reason: `unknown argument ${JSON.stringify(argument)}` }
    : await cleanE2EOutput();
  if (result.status === 'cleaned') console.log(`${PREFIX} removed ${result.removed} files and directories`);
  else {
    console.error(`${PREFIX} REFUSED: ${result.reason}`);
    console.error(`${PREFIX} ${result.removed} files and directories were removed; everything else was kept.`);
    process.exitCode = 1;
  }
}
