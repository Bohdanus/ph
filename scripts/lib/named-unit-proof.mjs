import { Buffer } from 'node:buffer';
import { posix } from 'node:path';

export const NAMED_UNIT_PROOF_VERSION = 1;
const MAX_BYTES = 32 * 1024 * 1024;
// Real four-shard Vitest 5 reports reach about 623k nodes and 1.55M fields.
const MAX_NODES = 750_000;
const MAX_FIELDS = 2_000_000;
const MAX_TASKS = 100_000;
const MAX_DEPTH = 64;
const PROVENANCE_FIELDS = ['runId', 'attempt', 'sha', 'shard', 'artifactId'];

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validProvenance(value) {
  return (
    record(value) &&
    typeof value.runId === 'string' &&
    /^[1-9][0-9]{0,19}$/.test(value.runId) &&
    Number.isSafeInteger(value.attempt) &&
    value.attempt > 0 &&
    typeof value.sha === 'string' &&
    /^[a-f0-9]{40}$/.test(value.sha) &&
    typeof value.shard === 'string' &&
    /^[1-9][0-9]*\/[1-9][0-9]*$/.test(value.shard) &&
    value.shard.split('/').every((n) => Number.isSafeInteger(Number(n))) &&
    Number(value.shard.split('/')[0]) <= Number(value.shard.split('/')[1]) &&
    typeof value.artifactId === 'string' &&
    /^[A-Za-z0-9_-]{1,100}$/.test(value.artifactId)
  );
}

// A suite or module with its own errors had a failing hook or setup. Its state is not usable on its own: Vitest also
// marks a suite failed when only a sibling test failed, so the errors, not the state, carry the evidence.
function hasErrors(task) {
  if (task.result == null) return false;
  if (!record(task.result) || (task.result.errors != null && !Array.isArray(task.result.errors))) {
    throw new Error('task-tree');
  }
  return (task.result.errors?.length ?? 0) > 0;
}

function relativeFile(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 2048 &&
    !value.includes('\\') &&
    !value.startsWith('/') &&
    !value.includes(':') &&
    value.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  );
}

function absolute(value) {
  if (typeof value !== 'string' || value.length > 4096 || value.includes('\0')) return null;
  // A backslash separates path parts only in a Windows drive path; in a POSIX path it is a filename character, so
  // treating it as a separator would let a different file match.
  const windows = /^[A-Za-z]:[\\/]/.test(value);
  if (!windows && value.includes('\\')) return null;
  const normalized = windows ? value.replaceAll('\\', '/') : value;
  if (!normalized.startsWith('/') && !windows) return null;
  return posix.normalize(normalized);
}

// Validate the flat table before resolving references. Nested inline objects are
// not emitted by flatted; accepting them would allow unbounded recursive input.
function decodeBlob(blob) {
  if (typeof blob !== 'string' || Buffer.byteLength(blob) > MAX_BYTES) throw new Error('size');
  const table = JSON.parse(blob);
  if (!Array.isArray(table) || table.length === 0 || table.length > MAX_NODES) throw new Error('table');
  let fields = 0;
  for (const node of table) {
    if (node === null || typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') continue;
    if (typeof node !== 'object') throw new Error('node');
    for (const value of Object.values(node)) {
      if (++fields > MAX_FIELDS) throw new Error('fields');
      if (value !== null && typeof value === 'object') throw new Error('inline-object');
      if (
        typeof value === 'string' &&
        (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) >= table.length)
      ) {
        throw new Error('reference');
      }
    }
  }
  // Flatted stores strings inside containers as table references. Resolve the
  // validated table in place so the full JSON payload is parsed only once.
  for (const node of table) {
    if (node === null || typeof node !== 'object') continue;
    for (const key of Object.keys(node)) {
      if (typeof node[key] === 'string') node[key] = table[Number(node[key])];
    }
  }
  return table[0];
}

/**
 * Read one exact named test from a caller-supplied Vitest 5 blob.
 * The caller must independently verify artifact provenance and repository root.
 * The blob itself cannot authenticate the run or prove the test was required.
 */
export function readNamedUnitProof({ blob, expected, observed, root, file, suite = [], test } = {}) {
  const invalid = (reason) => ({ version: NAMED_UNIT_PROOF_VERSION, status: 'invalid', reason });
  if (
    !validProvenance(expected) ||
    !validProvenance(observed) ||
    PROVENANCE_FIELDS.some((field) => expected[field] !== observed[field])
  )
    return invalid('provenance');
  const base = absolute(root);
  if (
    !base ||
    !relativeFile(file) ||
    !Array.isArray(suite) ||
    suite.length > MAX_DEPTH ||
    !suite.every((part) => typeof part === 'string' && part.length > 0 && part.length <= 1024) ||
    typeof test !== 'string' ||
    !test ||
    test.length > 1024
  )
    return invalid('identity');

  let decoded;
  try {
    decoded = decodeBlob(blob);
  } catch {
    return invalid('blob');
  }
  if (
    !Array.isArray(decoded) ||
    decoded.length < 5 ||
    decoded[0] !== '5.0.5' ||
    !Array.isArray(decoded[1]) ||
    !Array.isArray(decoded[2])
  )
    return invalid('format');
  if (decoded[2].length) return invalid('unhandled-errors');

  const matches = [];
  let focused = false;
  let visited = 0;
  const ancestors = new Set();
  function visit(task, names, depth, executable, inRequestedFile, hookFailed) {
    if (!record(task) || depth > MAX_DEPTH || ++visited > MAX_TASKS || ancestors.has(task))
      throw new Error('task-tree');
    if (task.containsOnly != null && typeof task.containsOnly !== 'boolean') throw new Error('task-mode');
    if (task.containsOnly === true || task.mode === 'only') focused = true;
    if (task.type === 'test') {
      if (typeof task.name !== 'string' || !['run', 'skip', 'todo', 'only'].includes(task.mode)) {
        throw new Error('task-tree');
      }
      if (task.result != null && !record(task.result)) throw new Error('task-tree');
      if (
        inRequestedFile &&
        task.name === test &&
        names.length === suite.length &&
        names.every((name, i) => name === suite[i])
      ) {
        matches.push({ task, executable, hookFailed });
      }
      return;
    }
    if (task.type !== 'suite' || typeof task.name !== 'string' || !Array.isArray(task.tasks))
      throw new Error('task-tree');
    if (!['run', 'skip', 'todo', 'only'].includes(task.mode)) throw new Error('task-mode');
    const failedHere = hookFailed || hasErrors(task);
    ancestors.add(task);
    for (const child of task.tasks)
      visit(child, [...names, task.name], depth + 1, executable && task.mode === 'run', inRequestedFile, failedHere);
    ancestors.delete(task);
  }
  try {
    let fileMatches = 0;
    for (const module of decoded[1]) {
      if (!record(module) || module.type !== 'suite' || !Array.isArray(module.tasks)) throw new Error('file');
      if (module.containsOnly != null && typeof module.containsOnly !== 'boolean') return invalid('module-mode');
      if (module.containsOnly === true || module.mode === 'only') return invalid('focused-run');
      if (!['run', 'skip', 'todo'].includes(module.mode)) return invalid('module-mode');
      // Every module is walked under the same bounds so a focused, malformed or cyclic task tree anywhere in the
      // report is refused; only the requested file can supply the named test.
      const inRequestedFile = absolute(module.filepath) === posix.join(base, file);
      if (inRequestedFile && ++fileMatches > 1) return { version: 1, status: 'ambiguous' };
      ancestors.add(module);
      const moduleFailed = hasErrors(module);
      for (const child of module.tasks) visit(child, [], 0, module.mode === 'run', inRequestedFile, moduleFailed);
      ancestors.delete(module);
    }
  } catch {
    return invalid('task-tree');
  }
  if (focused) return invalid('focused-run');
  if (!matches.length) return { version: 1, status: 'missing' };
  if (matches.length !== 1) return { version: 1, status: 'ambiguous' };
  const { task, executable, hookFailed } = matches[0];
  if (!executable) return { version: 1, status: 'not-executed' };
  const state = task.result?.state;
  if (task.mode === 'skip' || task.mode === 'todo' || !state || state === 'skip' || state === 'todo') {
    return { version: 1, status: 'not-executed' };
  }
  if (task.mode !== 'run') return invalid('task-mode');
  if (state === 'fail') return { version: 1, status: 'failure' };
  if (state !== 'pass') return { version: 1, status: 'not-executed' };
  if (hookFailed) return { version: 1, status: 'failure', reason: 'ancestor-hook-failure' };
  if (task.result.errors != null && (!Array.isArray(task.result.errors) || task.result.errors.length)) {
    return invalid('leaf-errors');
  }
  if (task.fails === true) return { version: 1, status: 'expected-failure' };
  if (task.fails != null && task.fails !== false) return invalid('fails-flag');
  for (const count of [task.result.retryCount, task.result.repeatCount]) {
    if (count != null && (!Number.isSafeInteger(count) || count < 0)) return invalid('attempt-count');
  }
  if ((task.result.retryCount ?? 0) > 0 || (task.result.repeatCount ?? 0) > 0) {
    return { version: 1, status: 'retried-or-repeated' };
  }
  return { version: 1, status: 'ordinary-pass' };
}
