/**
 * Compare independently obtained readback facts. This does not fetch GitHub data, authenticate
 * a repository or ref, prove ancestry, authorize publication, or persist a receipt. The caller
 * must obtain every fact from the existing trusted Git/provider/King authorities and fence the
 * recording transaction against concurrent changes. Missing or unsupported facts are unproven.
 */
const SHA = /^[0-9a-f]{40}$/;
const PATH = /^(?!-)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9_.@+ ()[\]-]+(?:\/[A-Za-z0-9_.@+ ()[\]-]+)*$/;
const ENTRY = /^(?:100644|100755|120000) blob [0-9a-f]{40}$/;
const text = (value) => typeof value === 'string' && value.length > 0;
const sha = (value) => typeof value === 'string' && SHA.test(value);
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// This internal observation form is not the accepted-scope SQL schema or a publication receipt.
function validIdentity(value) {
  if (typeof value === 'string') return ENTRY.test(value);
  return (
    record(value) &&
    Object.keys(value).length === 2 &&
    value.kind === 'absent' &&
    value.version === 1 &&
    Object.hasOwn(value, 'kind') &&
    Object.hasOwn(value, 'version')
  );
}

function scopeMap(entries) {
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 64) return null;
  const map = new Map();
  for (const item of entries) {
    if (
      !record(item) ||
      Object.keys(item).length !== 2 ||
      !Object.hasOwn(item, 'path') ||
      !Object.hasOwn(item, 'identity') ||
      typeof item.path !== 'string' ||
      !PATH.test(item.path) ||
      !validIdentity(item.identity) ||
      map.has(item.path)
    )
      return null;
    const identity = typeof item.identity === 'string' ? item.identity : 'absent/1';
    map.set(item.path, identity);
  }
  return map;
}

function sameScope(expected, actual) {
  const left = scopeMap(expected);
  const right = scopeMap(actual);
  return (
    left !== null && right !== null && left.size === right.size && [...left].every(([key, v]) => right.get(key) === v)
  );
}

const unproven = (reason) => ({ status: 'unproven', reason });

/**
 * A matched observation permits only further fenced receipt consideration by its owner. The
 * synthetic CI merge's commit id is deliberately not compared: merge metadata may differ.
 */
export function inspectNativeMergeReadback(reviewed, observed) {
  if (!record(reviewed) || !record(observed)) return unproven('missing-facts');
  const { pr, result, primary, containment, scope, receipt } = observed;
  if (
    !text(reviewed.repositoryId) ||
    !Number.isSafeInteger(reviewed.prNumber) ||
    reviewed.prNumber < 1 ||
    !text(reviewed.targetRef) ||
    !reviewed.targetRef.startsWith('refs/heads/') ||
    !text(reviewed.scopeId) ||
    !sha(reviewed.baseSha) ||
    !sha(reviewed.headSha) ||
    !sha(reviewed.treeSha) ||
    scopeMap(reviewed.entries) === null ||
    ![pr, result, primary, containment, scope, receipt].every(record)
  )
    return unproven('missing-or-invalid-review');

  if (
    pr.repositoryId !== reviewed.repositoryId ||
    pr.number !== reviewed.prNumber ||
    pr.targetRef !== reviewed.targetRef ||
    pr.merged !== true ||
    pr.method !== 'merge' ||
    !sha(pr.resultSha)
  )
    return unproven('pr-result');

  if (
    result.sha !== pr.resultSha ||
    !sha(result.sha) ||
    result.treeSha !== reviewed.treeSha ||
    !Array.isArray(result.parents) ||
    result.parents.length !== 2 ||
    result.parents[0] !== reviewed.baseSha ||
    result.parents[1] !== reviewed.headSha
  )
    return unproven('result-tree-or-parents');

  if (
    primary.repositoryId !== reviewed.repositoryId ||
    primary.ref !== reviewed.targetRef ||
    !sha(primary.sha) ||
    containment.repositoryId !== reviewed.repositoryId ||
    containment.ancestor !== result.sha ||
    containment.descendant !== primary.sha ||
    containment.isAncestor !== true
  )
    return unproven('primary-containment');

  if (
    scope.id !== reviewed.scopeId ||
    scope.resultSha !== result.sha ||
    scope.primarySha !== primary.sha ||
    !sameScope(reviewed.entries, scope.resultEntries) ||
    !sameScope(reviewed.entries, scope.primaryEntries)
  )
    return unproven('accepted-scope');

  if (receipt.status === 'absent') return { status: 'matched-observation', next: 'consider-fenced-recording' };
  if (
    receipt.status === 'recorded' &&
    receipt.repositoryId === reviewed.repositoryId &&
    receipt.scopeId === reviewed.scopeId &&
    receipt.resultSha === result.sha &&
    receipt.primarySha === primary.sha
  )
    return { status: 'matched-observation', next: 'already-recorded' };
  return unproven('receipt-unknown-or-stale');
}
