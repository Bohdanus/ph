/**
 * Compare explicitly named paths in two immutable commits. No compare API inventory is used.
 * This proves object identity at a path only. It cannot establish rename intent or behavior.
 */
import { runGit } from './review-dossier.mjs';

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_PATHS = 64;
const MAX_PATH_BYTES = 1024;
const MAX_DEPTH = 16;
const DEADLINE_MS = 20_000;

function validPath(path) {
  return (
    typeof path === 'string' &&
    path.length > 0 &&
    Buffer.byteLength(path) <= MAX_PATH_BYTES &&
    Buffer.from(path).toString('utf8') === path &&
    !/[\\\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(path) &&
    path.split('/').length <= MAX_DEPTH &&
    path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  );
}

/**
 * Return same, changed, absent-both or unknown for each requested path. Invalid arguments throw.
 * Unknown results never establish that a path is unchanged. Directory and gitlink paths are
 * intentionally unsupported as file receipts. Renames appear as a deletion and an addition.
 * When a Git read failed, the unknown result says which command and how in `git`; it never
 * carries Git's output. `run` is replaceable so that tests can inject those failures.
 */
export function inspectNamedPaths({ cwd, baseSha, headSha, paths, run = runGit }) {
  if (
    typeof cwd !== 'string' ||
    !cwd ||
    typeof baseSha !== 'string' ||
    typeof headSha !== 'string' ||
    !OBJECT_ID.test(baseSha) ||
    !OBJECT_ID.test(headSha) ||
    baseSha.length !== headSha.length
  ) {
    throw new TypeError('Expected a repository path and two full lowercase object IDs');
  }
  if (
    !Array.isArray(paths) ||
    paths.length < 1 ||
    paths.length > MAX_PATHS ||
    paths.some((path) => !validPath(path)) ||
    new Set(paths).size !== paths.length
  ) {
    throw new TypeError('Expected 1 to 64 distinct, canonical relative file paths');
  }

  const deadline = Date.now() + DEADLINE_MS;
  const cache = new Map();
  function read(args, maxOutputBytes = 4096) {
    const key = JSON.stringify(args);
    if (cache.has(key)) return cache.get(key);
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { output: null, git: { command: args[0], kind: 'deadline', status: null } };
    const result = run(cwd, args, { timeoutMs: Math.min(5000, remaining), maxOutputBytes });
    const answer = result.ok
      ? { output: result.stdout, git: null }
      : { output: null, git: { command: args[0], kind: result.kind ?? 'exit', status: result.status } };
    cache.set(key, answer);
    return answer;
  }
  function typeOf(oid) {
    const { output, git } = read(['cat-file', '-t', oid]);
    return { type: output?.toString('ascii').trim() ?? null, git };
  }
  function lookup(sha, path) {
    const endpoint = typeOf(sha);
    if (endpoint.type !== 'commit') return { error: 'endpoint-unavailable', git: endpoint.git };
    // A literal, single-path query avoids wildcard expansion and directory-prefix inventories.
    const { output: raw, git } = read(['ls-tree', '--full-tree', '-z', sha, '--', ':(literal)' + path]);
    if (!raw) return { error: 'tree-unavailable', git };
    if (raw.length === 0) return { identity: null };
    const tab = raw.indexOf(9);
    const nul = raw.indexOf(0);
    if (tab < 0 || nul !== raw.length - 1 || tab >= nul || !raw.subarray(tab + 1, nul).equals(Buffer.from(path))) {
      return { error: 'ambiguous-tree-entry' };
    }
    const match = /^([0-7]{6}) (blob|tree|commit) ([0-9a-f]+)$/.exec(raw.subarray(0, tab).toString('latin1'));
    if (!match || match[3].length !== sha.length) return { error: 'ambiguous-tree-entry' };
    const identity = { mode: match[1], type: match[2], oid: match[3] };
    if (identity.type !== 'blob' || !['100644', '100755', '120000'].includes(identity.mode)) {
      return { identity, error: 'not-a-file' };
    }
    const object = typeOf(identity.oid);
    if (object.type !== 'blob') return { identity, error: 'object-unavailable', git: object.git };
    return { identity };
  }

  const results = paths.map((path) => {
    const base = lookup(baseSha, path);
    const head = lookup(headSha, path);
    if (base.error || head.error) {
      const failed = base.error ? base : head;
      return {
        path,
        status: 'unknown',
        reason: failed.error,
        ...(failed.git ? { git: failed.git } : {}),
        base: base.identity ?? null,
        head: head.identity ?? null,
      };
    }
    const before = base.identity;
    const after = head.identity;
    if (!before && !after) return { path, status: 'absent-both', base: null, head: null };
    const changes = [];
    if (!before) changes.push('added');
    else if (!after) changes.push('deleted');
    else {
      if (before.type !== after.type) changes.push('type');
      if (before.mode !== after.mode) changes.push('mode');
      if (before.oid !== after.oid) changes.push('content');
    }
    return { path, status: changes.length ? 'changed' : 'same', changes, base: before, head: after };
  });
  return { baseSha, headSha, results };
}
