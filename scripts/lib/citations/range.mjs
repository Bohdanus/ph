/**
 * Is `base...head` a range that can show what a batch added?
 *
 * The line-number citation guard reads `git diff base...head`, which is the diff from the merge base of
 * the two to `head`. A pinned CI checkout (a repository_dispatch source SHA) has no pull-request base and
 * no `before`, so the workflow falls back to the moving `origin/main`. Once that has reached or passed the
 * pinned SHA, the merge base IS `head`, the range is empty, and a prohibited citation in the batch is
 * invisible. That is an unverified comparison, not a clean one.
 *
 * `verified` means only that the base precedes HEAD, so the range can show additions. It does not prove the base
 * is the START of the batch: a base inside the batch hides what came before it. Only an attributed batch base
 * (a dispatch field the workflow would have to supply) can prove that, and this module does not invent one.
 *
 * `git` is a function from an argument array to stdout, so a test can run it in a disposable repository.
 */
export function classifyCitationRange(git, base, head = 'HEAD') {
  const resolve = (name) => {
    try {
      return git(['rev-parse', '--verify', '--quiet', `${name}^{commit}`]).trim() || null;
    } catch {
      return null;
    }
  };
  const baseSha = resolve(base);
  if (baseSha === null) return { status: 'unverified', reason: `the base ${base} is not a commit in this checkout` };
  const headSha = resolve(head);
  if (headSha === null) return { status: 'unverified', reason: `${head} is not a commit in this checkout` };
  let mergeBase;
  try {
    mergeBase = git(['merge-base', baseSha, headSha]).trim();
  } catch {
    return { status: 'unverified', reason: `the base ${base} and ${head} have no common history` };
  }
  if (baseSha === headSha) {
    return { status: 'unverified', reason: `the base ${base} equals HEAD, so the range is empty by construction` };
  }
  if (mergeBase === headSha) {
    return {
      status: 'unverified',
      reason: `HEAD is an ancestor of the base ${base}, so the range is empty by construction`,
    };
  }
  return { status: 'verified', baseSha, headSha, mergeBase };
}
