import { inspectNamedPaths } from './named-path-receipt.mjs';

/**
 * Observe explicitly selected deleted files in the review base, candidate, and two supplied tips.
 * This is not a publication receipt: callers must independently establish the reviewed base and
 * candidate, endpoint identities and ancestry, accepted scope, current policy, and King fencing.
 * Directories and gitlinks remain unsupported, as in inspectNamedPaths.
 */
export function observeReviewedDeletions({ cwd, baseSha, candidateSha, originSha, mirrorSha, paths, run }) {
  const inspect = (base, head) =>
    inspectNamedPaths({ cwd, baseSha: base, headSha: head, paths, ...(run ? { run } : {}) }).results;
  const reviewed = inspect(baseSha, candidateSha);
  const origin = inspect(candidateSha, originSha);
  const mirror = inspect(candidateSha, mirrorSha);

  return paths.map((path, index) => {
    const before = reviewed[index];
    const atOrigin = origin[index];
    const atMirror = mirror[index];
    const observed =
      before.status === 'changed' &&
      before.changes.length === 1 &&
      before.changes[0] === 'deleted' &&
      atOrigin.status === 'absent-both' &&
      atMirror.status === 'absent-both';
    return { path, observed, reviewed: before, origin: atOrigin, mirror: atMirror };
  });
}
