// PEWORK-2280: upstream PR CI evidence only. This does not grant landing,
// replace the main-push receipt, or establish that a dependency is delivered.
import { collectRuns, createGit } from '../delivery-receipt.mjs';
import { isFullSha } from './delivery-receipt.mjs';

export const PR_CI_SCHEMA = 'pr-ci-qualification/1';
export const PR_CI_PATH = '.github/workflows/ci.yml';
// Pin the reviewed job contract and source-checkout semantics to Git content.
// A changed workflow needs a new reviewed contract, not relaxed matching.
export const PR_CI_WORKFLOW_BLOB = 'ffd2185bd4098f0ae47864558fffd3015196a761';
export const PR_CI_REQUIRED_JOBS = Object.freeze([
  'validate-dispatch',
  'CI checks',
  ...Array.from({ length: 4 }, (_, i) => `Unit tests (shard ${i + 1}/4)`),
  'Unit coverage floors',
  'e2e-unit',
  'Windows platform tests (long)',
  'Windows platform tests (rest)',
  ...['linux', 'windows'].flatMap((platform) =>
    Array.from({ length: 8 }, (_, i) =>
      platform === 'linux'
        ? `e2e (linux, ubuntu-latest, ${i + 1}, 8, 35, npx playwright install-deps chromium && npm run test:e2e:install)`
        : `e2e (windows, windows-latest, ${i + 1}, 8, 40, npm run test:e2e:install)`
    )
  ),
  'E2E skip baseline',
  'ci',
]);
const OPTIONAL_JOBS = new Set(['audit', 'Capture main push boundary']);
const POSITIVE = (n) => Number.isSafeInteger(n) && n > 0;
const REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const MAX_AGE_MS = 5 * 60 * 1000;
const sameId = (a, b) => POSITIVE(a) && a === b;
const idText = (n) => (POSITIVE(n) || (typeof n === 'string' && /^[1-9][0-9]{0,15}$/.test(n)) ? String(n) : null);
const principal = (s) =>
  typeof s === 'string' &&
  /^(?:github-user:[1-9][0-9]{0,15}|king-agent:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.test(s);
const namespace = (s) => s.split(':')[0];
const exact = (a, b) => isFullSha(a) && a === b;
const timestamp = (s) => (typeof s === 'string' && Number.isFinite(Date.parse(s)) ? Date.parse(s) : NaN);
const systemClock = () => new Date().toISOString();
function readTime(clock) {
  try {
    return timestamp(clock());
  } catch {
    return NaN;
  }
}

// The transport is a trusted caller capability, not a value supplied by a PR.
// Use the existing collector's complete listing/detail/current-attempt checks.
// Retain raw identity fields discarded by the main-push receipt; do not
// reinterpret its normalized run.headSha as the actual tested checkout.
function observeRun(getJson, expected, headSha, runId) {
  const prefix = `repos/${expected.repository}/actions/runs`;
  let list, detail, jobs;
  const details = new Map();
  const observed = collectRuns({
    github: expected.repository,
    candidate: headSha,
    runIds: [String(runId)],
    getJson(endpoint) {
      const value = getJson(endpoint);
      if (endpoint === `${prefix}?head_sha=${headSha}&per_page=100`) list = value;
      if (endpoint.startsWith(prefix + '/') && /^[1-9][0-9]*$/.test(endpoint.slice(prefix.length + 1))) {
        details.set(endpoint.slice(prefix.length + 1), value);
        if (endpoint === `${prefix}/${runId}`) detail = value;
      }
      if (endpoint.startsWith(`${prefix}/${runId}/attempts/`) && endpoint.endsWith('/jobs?per_page=100')) jobs = value;
      return value;
    },
  });
  const selected = observed.runs.find((run) => String(run.id) === String(runId));
  if (observed.truncated || !selected || !detail || !jobs) return null;
  // The chosen ID must be the newest matching PR workflow run, not just
  // a green previous run with the same head. Workflow run_number orders
  // distinct runs; run_attempt is checked by collectRuns within each run.
  const relevant = [];
  for (const listed of list.workflow_runs) {
    const raw = details.get(String(listed.id));
    if (!raw) return null;
    if (
      listed.workflow_id !== raw.workflow_id ||
      listed.run_number !== raw.run_number ||
      listed.run_attempt !== raw.run_attempt ||
      listed.status !== raw.status ||
      listed.conclusion !== raw.conclusion
    )
      return null;
    if (raw.event !== 'pull_request' || raw.workflow_id !== expected.workflowId) continue;
    if (
      !sameId(raw.repository?.id, expected.repositoryId) ||
      !Array.isArray(raw.pull_requests) ||
      raw.pull_requests.length !== 1 ||
      !POSITIVE(raw.pull_requests[0]?.number)
    )
      return null;
    if (
      !Array.isArray(listed.pull_requests) ||
      listed.pull_requests.length !== 1 ||
      !sameId(listed.repository?.id, raw.repository?.id) ||
      !sameId(listed.head_repository?.id, raw.head_repository?.id)
    )
      return null;
    const listedPr = listed.pull_requests[0];
    const rawPr = raw.pull_requests[0];
    if (
      !sameId(listedPr?.number, rawPr?.number) ||
      !['head', 'base'].every(
        (side) =>
          sameId(listedPr[side]?.repo?.id, rawPr[side]?.repo?.id) &&
          listedPr[side]?.ref === rawPr[side]?.ref &&
          exact(listedPr[side]?.sha, rawPr[side]?.sha)
      )
    )
      return null;
    if (rawPr.number !== expected.prNumber) continue;
    if (
      !POSITIVE(raw.run_number) ||
      raw.path !== PR_CI_PATH ||
      raw.head_branch !== expected.headRef ||
      !sameId(raw.head_repository?.id, expected.headRepositoryId)
    )
      return null;
    relevant.push(raw);
  }
  if (new Set(relevant.map((run) => run.run_number)).size !== relevant.length) return null;
  relevant.sort((a, b) => b.run_number - a.run_number);
  if (!relevant.length || String(relevant[0].id) !== String(runId)) return null;
  return { selected, detail, jobs: jobs.jobs };
}

/** Read the stored commit graph, not replacement refs, grafts, or a commit title. */
export function createPrCommitReader(cwd) {
  const git = createGit({ cwd });
  return (sha) => {
    if (!isFullSha(sha)) return null;
    const commit = git(['show', '-s', '--format=%H%n%T%n%P', sha, '--']);
    if (commit.status !== 0) return null;
    const [id, tree, parentLine = ''] = commit.stdout.split('\n');
    if (!exact(id, sha) || !isFullSha(tree)) return null;
    const blob = git(['rev-parse', '--verify', `${sha}:${PR_CI_PATH}`]);
    return {
      sha: id,
      tree,
      parents: parentLine ? parentLine.split(' ') : [],
      workflowBlob: blob.status === 0 && isFullSha(blob.stdout) ? blob.stdout : null,
    };
  };
}

function validExpected(e) {
  return (
    e &&
    typeof e.repository === 'string' &&
    REPO.test(e.repository) &&
    POSITIVE(e.repositoryId) &&
    POSITIVE(e.prNumber) &&
    POSITIVE(e.headRepositoryId) &&
    typeof e.headRef === 'string' &&
    REF.test(e.headRef) &&
    typeof e.canonicalRepository === 'string' &&
    REPO.test(e.canonicalRepository) &&
    POSITIVE(e.canonicalRepositoryId) &&
    POSITIVE(e.workflowId) &&
    principal(e.authorPrincipal) &&
    ['legacy-paired', 'canonical-only'].includes(e.publicationMode) &&
    (e.publicationMode !== 'canonical-only' ||
      (e.repositoryId === e.canonicalRepositoryId &&
        e.repository.toLowerCase() === e.canonicalRepository.toLowerCase())) &&
    typeof e.scope === 'string' &&
    e.scope.length > 0 &&
    e.scope.length <= 200
  );
}

/**
 * Small bounded acquisition for clients with authorized raw GitHub GETs.
 * Canonical main is read from the policy-selected repository independently of
 * PR.base. An incomplete/normalized connector response is not full evidence.
 */
export function observePrCiSnapshot({ expected: e, runId, getJson, clock = systemClock } = {}) {
  const at = readTime(clock);
  if (!validExpected(e) || !POSITIVE(runId) || !Number.isFinite(at)) return null;
  try {
    const canonical = getJson(`repos/${e.canonicalRepository}`);
    const main = getJson(`repos/${e.canonicalRepository}/git/ref/heads/main`);
    const pr = getJson(`repos/${e.repository}/pulls/${e.prNumber}`);
    if (
      !sameId(canonical?.id, e.canonicalRepositoryId) ||
      main?.ref !== 'refs/heads/main' ||
      main.object?.type !== 'commit' ||
      !isFullSha(main.object.sha) ||
      !sameId(pr?.base?.repo?.id, e.repositoryId) ||
      !sameId(pr?.number, e.prNumber)
    )
      return null;
    const finish = readTime(clock);
    if (!(at <= finish && finish < at + MAX_AGE_MS)) return null;
    return {
      observedAt: new Date(at).toISOString(),
      expiresAt: new Date(at + MAX_AGE_MS).toISOString(),
      runId,
      canonicalMain: { repositoryId: canonical.id, ref: main.ref, sha: main.object.sha },
      pr: {
        repositoryId: pr.base.repo.id,
        number: pr.number,
        headRepositoryId: pr.head?.repo?.id,
        headRef: pr.head?.ref,
        headSha: pr.head?.sha,
        baseRef: pr.base.ref,
        baseSha: pr.base.sha,
        mergeSha: pr.merge_commit_sha,
        state: pr.state,
        merged: pr.merged,
        draft: pr.draft,
        mergeable: pr.mergeable,
        authorId: pr.user?.id,
      },
    };
  } catch {
    return null;
  }
}

function sameScope(value, e, pr, merge, head, base) {
  return (
    value &&
    sameId(value.repositoryId, e.repositoryId) &&
    sameId(value.prNumber, e.prNumber) &&
    sameId(value.headRepositoryId, e.headRepositoryId) &&
    value.headRef === e.headRef &&
    exact(value.headSha, head.sha) &&
    exact(value.headTree, head.tree) &&
    exact(value.baseSha, base.sha) &&
    exact(value.baseTree, base.tree) &&
    exact(value.mergeSha, merge.sha) &&
    exact(value.mergeTree, merge.tree) &&
    value.baseRef === pr.baseRef &&
    value.scope === e.scope
  );
}

/**
 * expected: caller-selected repository/PR/head-ref/workflow/scope and current
 * publication role (never derived from untrusted PR metadata).
 * snapshot: one bounded authorized observation, including independently read
 * canonical main, PR metadata, and chosen run ID. Its expiry is NOT a lease.
 * getCheckoutProof: trusted observer of actual checkout/provenance, NOT run name;
 * returns exact repository, PR, run, attempt, source/workflow SHA and evidence ID,
 * and coveredJobIds for every required job. The observer must verify actual
 * checkout for all source-consuming jobs and the source/aggregate binding for
 * non-checkout jobs. A single observed shard is not a full checkout proof.
 * readCommit: authorized stored Git object reads; review: trusted review observation.
 * For shared GitHub credentials, author/reviewer principals may be verified King
 * agent IDs; a PR author/login alone is not an independent review identity.
 *
 * The result may be cached only until expiresAt; the publisher must re-observe
 * exact current identity and latest attempt under its own protected admission.
 */
export function qualifyPrCi({
  expected: e,
  snapshot,
  getJson,
  readCommit,
  getCheckoutProof,
  review,
  clock = systemClock,
} = {}) {
  const unqualified = (status, reason, extra = {}) => ({
    schema: PR_CI_SCHEMA,
    status,
    reason,
    publicationAuthorized: false,
    ...extra,
  });
  if (!validExpected(e) || !snapshot) return unqualified('unknown', 'missing-observation-or-policy');
  const at = timestamp(snapshot.observedAt);
  const end = timestamp(snapshot.expiresAt);
  const time = readTime(clock);
  if (!(at <= time && time < end && end - at <= MAX_AGE_MS))
    return unqualified('unknown', 'expired-or-invalid-snapshot');
  const pr = snapshot.pr;
  if (
    !pr ||
    !sameId(pr.repositoryId, e.repositoryId) ||
    !sameId(pr.number, e.prNumber) ||
    !sameId(pr.headRepositoryId, e.headRepositoryId) ||
    pr.headRef !== e.headRef ||
    pr.baseRef !== 'main' ||
    pr.state !== 'open' ||
    pr.merged !== false ||
    !POSITIVE(pr.authorId) ||
    (namespace(e.authorPrincipal) === 'github-user' && e.authorPrincipal !== `github-user:${pr.authorId}`)
  ) {
    return unqualified('unknown', 'pr-identity-mismatch');
  }
  if (pr.draft === true) return unqualified('draft', 'draft-deferred');
  if (pr.draft !== false || pr.mergeable !== true) return unqualified('unknown', 'pr-not-ready');
  const current = snapshot.canonicalMain;
  if (
    !current ||
    !sameId(current.repositoryId, e.canonicalRepositoryId) ||
    current.ref !== 'refs/heads/main' ||
    !isFullSha(current.sha) ||
    !isFullSha(pr.baseSha) ||
    !isFullSha(pr.headSha) ||
    !isFullSha(pr.mergeSha)
  ) {
    return unqualified('unknown', 'missing-current-integration-scope');
  }
  // PR base metadata alone is never current main. No tree-equivalence shortcut.
  if (pr.baseSha !== current.sha) return unqualified('stale-scope', 'pr-base-not-current-main');
  if (!POSITIVE(snapshot.runId)) return unqualified('unknown', 'missing-run-id');
  let head, base, merge;
  try {
    head = readCommit(pr.headSha);
    base = readCommit(current.sha);
    merge = readCommit(pr.mergeSha);
  } catch {
    return unqualified('unknown', 'git-object-unavailable');
  }
  if (
    !exact(head?.sha, pr.headSha) ||
    !exact(base?.sha, current.sha) ||
    !exact(merge?.sha, pr.mergeSha) ||
    !isFullSha(head.tree) ||
    !isFullSha(base.tree) ||
    !isFullSha(merge.tree) ||
    !Array.isArray(merge.parents) ||
    merge.parents.length !== 2 ||
    merge.parents[0] !== base.sha ||
    merge.parents[1] !== head.sha ||
    base.sha === head.sha
  ) {
    return unqualified('stale-scope', 'unverified-current-merge-parents-or-tree');
  }
  if (merge.workflowBlob !== PR_CI_WORKFLOW_BLOB) return unqualified('unknown', 'unreviewed-workflow-contract');
  let run;
  try {
    run = observeRun(getJson, e, pr.headSha, snapshot.runId);
  } catch {
    return unqualified('unknown', 'invalid-run-or-job-inventory');
  }
  if (!run) return unqualified('unknown', 'incomplete-or-conflicting-inventory');
  const { selected, detail, jobs } = run;
  if (
    !sameId(detail.repository?.id, e.repositoryId) ||
    !sameId(detail.head_repository?.id, e.headRepositoryId) ||
    detail.workflow_id !== e.workflowId ||
    selected.workflow !== PR_CI_PATH ||
    selected.event !== 'pull_request' ||
    selected.headSha !== head.sha ||
    selected.branch !== e.headRef ||
    !Array.isArray(detail.pull_requests) ||
    detail.pull_requests.length !== 1
  ) {
    return unqualified('unknown', 'run-identity-mismatch');
  }
  const link = detail.pull_requests[0];
  if (
    !sameId(link?.number, e.prNumber) ||
    !sameId(link.head?.repo?.id, e.headRepositoryId) ||
    !sameId(link.base?.repo?.id, e.repositoryId) ||
    link.head.ref !== e.headRef ||
    link.base.ref !== 'main' ||
    !exact(link.head.sha, head.sha) ||
    !exact(link.base.sha, base.sha)
  ) {
    return unqualified('stale-scope', 'run-pr-scope-mismatch');
  }
  if (selected.status !== 'completed') return unqualified('ci-waiting', 'run-not-completed');
  if (selected.conclusion !== 'success') return unqualified('ci-failed-unattributed', 'run-not-successful');
  const names = new Map();
  for (const job of jobs) {
    if (names.has(job.name) || (!PR_CI_REQUIRED_JOBS.includes(job.name) && !OPTIONAL_JOBS.has(job.name))) {
      return unqualified('unknown', 'duplicate-or-unrecognized-job-name');
    }
    names.set(job.name, job);
  }
  for (const name of PR_CI_REQUIRED_JOBS) {
    const job = names.get(name);
    if (!job) return unqualified('unknown', 'missing-required-job', { job: name });
    if (job.status !== 'completed' || job.conclusion !== 'success') {
      return unqualified('ci-failed-unattributed', 'required-job-not-successful', { job: name });
    }
  }
  const requiredJobs = PR_CI_REQUIRED_JOBS.map((name) => ({ id: names.get(name).id, name }));
  const requiredIds = new Set(requiredJobs.map((job) => idText(job.id)));
  let checkout;
  try {
    checkout = getCheckoutProof({
      repository: e.repository,
      repositoryId: e.repositoryId,
      prNumber: e.prNumber,
      runId: snapshot.runId,
      attempt: selected.attempt,
      requiredJobs,
    });
  } catch {
    return unqualified('unknown', 'checkout-proof-unavailable');
  }
  if (
    !checkout ||
    checkout.kind !== 'verified-run-checkout' ||
    !sameId(checkout.repositoryId, e.repositoryId) ||
    !sameId(checkout.prNumber, e.prNumber) ||
    !sameId(checkout.runId, snapshot.runId) ||
    checkout.attempt !== selected.attempt ||
    !exact(checkout.sourceSha, merge.sha) ||
    !exact(checkout.workflowSha, merge.sha) ||
    !exact(checkout.sourceTree, merge.tree) ||
    !Array.isArray(checkout.coveredJobIds) ||
    checkout.coveredJobIds.length !== requiredIds.size ||
    new Set(checkout.coveredJobIds.map(idText)).size !== requiredIds.size ||
    checkout.coveredJobIds.some((id) => !requiredIds.has(idText(id))) ||
    typeof checkout.evidenceId !== 'string' ||
    checkout.evidenceId.length === 0 ||
    checkout.evidenceId.length > 200
  ) {
    return unqualified('unknown', 'checkout-proof-mismatch');
  }
  if (
    !sameScope(review, e, pr, merge, head, base) ||
    review.status !== 'approved' ||
    !principal(review.reviewerPrincipal) ||
    namespace(review.reviewerPrincipal) !== namespace(e.authorPrincipal) ||
    review.reviewerPrincipal === e.authorPrincipal ||
    review.authorPrincipal !== e.authorPrincipal ||
    typeof review.evidenceId !== 'string' ||
    !review.evidenceId ||
    review.evidenceId.length > 200
  ) {
    return unqualified('unknown', 'independent-exact-review-missing');
  }
  const finish = readTime(clock);
  if (!(time <= finish && finish < end)) return unqualified('unknown', 'snapshot-expired-during-qualification');
  return {
    schema: PR_CI_SCHEMA,
    status: 'exact-ready',
    publicationAuthorized: false,
    publicationMode: e.publicationMode,
    requiresPairedPublication: e.publicationMode === 'legacy-paired',
    observedAt: snapshot.observedAt,
    expiresAt: snapshot.expiresAt,
    repositoryId: e.repositoryId,
    prNumber: e.prNumber,
    headRepositoryId: e.headRepositoryId,
    headRef: e.headRef,
    headSha: head.sha,
    headTree: head.tree,
    baseRef: pr.baseRef,
    canonicalRepositoryId: e.canonicalRepositoryId,
    baseSha: base.sha,
    baseTree: base.tree,
    mergeSha: merge.sha,
    mergeTree: merge.tree,
    workflowId: e.workflowId,
    workflowPath: PR_CI_PATH,
    workflowBlob: merge.workflowBlob,
    runId: snapshot.runId,
    attempt: selected.attempt,
    jobs: requiredJobs,
    checkoutEvidenceId: checkout.evidenceId,
    reviewEvidenceId: review.evidenceId,
    authorPrincipal: e.authorPrincipal,
    reviewerPrincipal: review.reviewerPrincipal,
    scope: e.scope,
    limitations: ['hosted-macos-deferred', 'audit-nonblocking', 'not-publication-proof'],
  };
}
