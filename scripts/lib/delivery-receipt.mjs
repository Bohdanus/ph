/**
 * A read-only delivery receipt for one candidate (PEWORK-390).
 *
 * "Delivered" is not "landed locally", not "an uploaded patch", not "seen on the mirror" and not "a CI job passed on some
 * other commit". This module takes what was OBSERVED (the three main refs, the workflow runs) and says, endpoint by
 * endpoint, what is and is not established, which named results are proven and on which tested revision, and what is still
 * missing. It decides nothing: it never closes or moves a card, never pushes, reruns or polls, and is not a gate. Every
 * claim carries the exact full SHA it is about; an observation that cannot be verified is reported as unverified, never as
 * a pass and never as a failure.
 *
 * All inputs are plain data and the ancestry question is injected, so the whole decision table runs offline against
 * fixtures. `scripts/delivery-receipt.mjs` gathers the observations for real.
 */

import { resolvePrimaryRemote, ROLE_POLICY } from './repository-roles.mjs';

export const DELIVERY_RECEIPT_SCHEMA = 'delivery-receipt/1';
export const PRIMARY_DELIVERY_REPORT_SCHEMA = 'primary-delivery-report/1';
export const ENDPOINTS = Object.freeze(['local', 'origin', 'mirror']);
const PRIMARY_ENDPOINTS = Object.freeze(['local', 'primary', 'release']);
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const TICKET = /^[A-Z][A-Z0-9]*-[0-9]+$/;

export const isFullSha = (value) => typeof value === 'string' && FULL_SHA.test(value);

/** Endpoint states that count as the candidate being there. */
const REACHED = new Set(['at-candidate', 'contains-candidate']);
/** Endpoint states that are an observed "no". Everything else that is not REACHED is unknown. */
const NOT_REACHED = new Set(['behind', 'diverged']);

/**
 * Whether `descendant` has `ancestor` in its history, as `true` / `false` / `null` (cannot be determined: object missing,
 * private, error). A function that throws is `null`: it must never turn a failure into an answer.
 */
function ancestry(isAncestor, ancestor, descendant) {
  try {
    const answer = isAncestor(ancestor, descendant);
    return answer === true ? true : answer === false ? false : null;
  } catch {
    return null;
  }
}

function classifyEndpoint(observation, candidate, isAncestor) {
  if (observation === null || observation === undefined) {
    return { state: 'not-observed', reason: 'no observation was supplied' };
  }
  const base = {
    at: observation.at ?? null,
    source: observation.source ?? 'direct',
    ...(observation.receipt ? { receipt: observation.receipt } : {}),
  };
  if (observation.visibility === 'unavailable') {
    return { ...base, state: 'unverified-private', reason: 'the endpoint is not visible to this observer' };
  }
  if (!isFullSha(observation.sha)) {
    return { ...base, state: 'unverified', reason: 'the observed revision is not an exact full SHA' };
  }
  const withSha = { ...base, sha: observation.sha };
  if (observation.status === 'held' || observation.status === 'partial') {
    return { ...withSha, state: observation.status, reason: `the endpoint reported a ${observation.status} update` };
  }
  if (observation.sha === candidate) return { ...withSha, state: 'at-candidate' };
  if (ancestry(isAncestor, candidate, observation.sha) === true) {
    return { ...withSha, state: 'contains-candidate', reason: 'a different tip that contains the candidate' };
  }
  const behind = ancestry(isAncestor, observation.sha, candidate);
  const contains = ancestry(isAncestor, candidate, observation.sha);
  if (contains === null || behind === null) {
    return {
      ...withSha,
      state: 'unverified',
      reason: 'ancestry between the candidate and this tip could not be determined',
    };
  }
  if (behind === true)
    return { ...withSha, state: 'behind', reason: 'the tip is an ancestor of the candidate: not delivered yet' };
  return { ...withSha, state: 'diverged', reason: 'the tip neither contains nor precedes the candidate' };
}

const reach = (endpoint) => (REACHED.has(endpoint.state) ? 'yes' : NOT_REACHED.has(endpoint.state) ? 'no' : 'unknown');

function summarizeDelivery(endpoints) {
  const [local, origin, mirror] = ENDPOINTS.map((name) => reach(endpoints[name]));
  const unknown = ['origin', 'mirror'].filter((name) => reach(endpoints[name]) === 'unknown');
  let status;
  if (origin === 'yes' && mirror === 'yes') status = 'delivered';
  else if (unknown.length > 0) status = 'unverified';
  else if (origin === 'yes') status = 'origin-only';
  else if (mirror === 'yes') status = 'mirror-only';
  else status = local === 'yes' ? 'local-only' : 'not-delivered';
  return { status, unknown };
}

function summarizePrimary(endpoints) {
  const primary = reach(endpoints.primary);
  if (primary === 'yes') return { status: 'primary-contained', unknown: [] };
  if (primary === 'no') return { status: 'primary-not-contained', unknown: [] };
  return { status: 'primary-unverified', unknown: ['primary'] };
}

/**
 * Whether a run belongs to a workflow, by its file path (`.github/workflows/ci.yml`) or just the file name (`ci.yml`). The
 * run's own title (for example `CI 402 @ <sha>`) differs from run to run and is never used as the workflow's identity.
 */
const workflowIs = (run, expected) =>
  run.workflow !== null && (run.workflow === expected || run.workflow.split('/').pop() === expected);

/** The run fields the receipt relies on, with anything unusable made explicit instead of guessed. */
function normalizeRun(run) {
  return {
    id: run?.id === undefined || run?.id === null ? null : String(run.id),
    attempt: Number.isSafeInteger(run?.attempt) ? run.attempt : null,
    workflow: typeof run?.workflow === 'string' ? run.workflow.replace(/@.*$/s, '') : null,
    event: typeof run?.event === 'string' ? run.event : null,
    branch: typeof run?.branch === 'string' ? run.branch : null,
    headSha: isFullSha(run?.headSha) ? run.headSha : null,
    status: typeof run?.status === 'string' ? run.status : null,
    conclusion: typeof run?.conclusion === 'string' ? run.conclusion : null,
    jobs: Array.isArray(run?.jobs)
      ? run.jobs.map((job) => ({
          name: typeof job?.name === 'string' ? job.name : null,
          status: typeof job?.status === 'string' ? job.status : null,
          conclusion: typeof job?.conclusion === 'string' ? job.conclusion : null,
        }))
      : [],
  };
}

/** A single short line for a person: no control characters, no token-shaped text, bounded. Never trusted as structure. */
export function oneLineReason(value, limit = 200) {
  if (typeof value !== 'string') return null;
  const text = value
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[redacted-token]')
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text === '' ? null : text.slice(0, limit);
}

const FAILURES = new Set(['failure', 'timed_out', 'startup_failure', 'action_required']);

/**
 * What one run says about one required name (a job name, or the workflow name for a run-level result), with the relation of
 * the run's tested revision to the candidate. `outcome` is one of passed | failed | cancelled | pending | skipped | absent.
 */
function resultOf(run, name) {
  const matchingJobs = run.jobs.filter((candidate) => candidate.name === name);
  if (matchingJobs.length > 1) return { outcome: 'unverified', reason: 'duplicate job names are ambiguous' };
  const job = matchingJobs[0];
  const own = job ?? (workflowIs(run, name) ? run : null);
  if (own === null) return { outcome: 'absent' };
  if (own.status !== 'completed') return { outcome: 'pending', conclusion: own.conclusion ?? null };
  if (own.conclusion === 'success') return { outcome: 'passed', conclusion: 'success' };
  if (own.conclusion === 'cancelled') return { outcome: 'cancelled', conclusion: 'cancelled' };
  if (own.conclusion === 'skipped' || own.conclusion === 'neutral')
    return { outcome: 'skipped', conclusion: own.conclusion };
  if (FAILURES.has(own.conclusion)) return { outcome: 'failed', conclusion: own.conclusion };
  return { outcome: 'pending', conclusion: own.conclusion ?? null };
}

const RELATION_RANK = { exact: 0, contains: 1 };
const OUTCOME_RANK = { passed: 0, failed: 1, cancelled: 2, pending: 3, skipped: 4, unverified: 5 };

const DIGITS = /^[0-9]+$/;

/** Run ids are positive integers that only grow; compared as digit strings so a long id never loses precision. */
function isNewerRunId(candidate, reference) {
  if (typeof candidate !== 'string' || typeof reference !== 'string') return false;
  if (!DIGITS.test(candidate) || !DIGITS.test(reference)) return false;
  const a = candidate.replace(/^0+/, '');
  const b = reference.replace(/^0+/, '');
  return a.length === b.length ? a > b : a.length > b.length;
}

/**
 * The newest run that FAILED this same name on the very revision `best` passed on. The best-evidence rule still reports the
 * pass (it is real evidence for that run), but a later red run of the same revision is something the reader must see.
 */
function newestFailureAfter(best, qualifying) {
  let newest = null;
  for (const entry of qualifying) {
    if (entry === best || entry.outcome !== 'failed') continue;
    // Qualifying entries always carry a tested revision (an unknown one is never qualifying), so equality is enough.
    if (entry.testedSha !== best.testedSha) continue;
    if (!isNewerRunId(entry.runId, best.runId)) continue;
    if (newest === null || isNewerRunId(entry.runId, newest.runId)) newest = entry;
  }
  return newest;
}

/** One required name against all the runs: the strongest qualifying evidence, or exactly why there is none. */
function evaluateRequired(name, runs, candidate, isAncestor, access, truncated, expectation) {
  if (access === 'unavailable') {
    return { name, status: 'unavailable', reason: 'CI metadata is not visible to this observer' };
  }
  if (expectation.branch && truncated) {
    return { name, status: 'unverified', reason: 'the run or job inventory is incomplete' };
  }
  const qualifying = [];
  const other = [];
  const misdirected = [];
  for (const run of runs) {
    const result = resultOf(run, name);
    if (result.outcome === 'absent') continue;
    let relation;
    if (run.headSha === null) relation = 'unknown';
    else if (run.headSha === candidate) relation = 'exact';
    else {
      const contains = ancestry(isAncestor, candidate, run.headSha);
      relation = contains === true ? 'contains' : contains === false ? 'unrelated' : 'unknown';
    }
    const entry = {
      runId: run.id,
      attempt: run.attempt,
      testedSha: run.headSha,
      relation,
      outcome: result.outcome,
      conclusion: result.conclusion ?? null,
      runConclusion: run.conclusion,
      workflow: run.workflow,
      event: run.event,
      branch: run.branch,
      ...(result.reason ? { reason: result.reason } : {}),
    };
    if (relation !== 'exact' && relation !== 'contains') other.push(entry);
    else if (expectation.workflow && !workflowIs(run, expectation.workflow))
      misdirected.push({ ...entry, excluded: 'workflow' });
    else if (expectation.event && run.event !== expectation.event) misdirected.push({ ...entry, excluded: 'event' });
    else if (expectation.branch && run.branch !== expectation.branch)
      misdirected.push({ ...entry, excluded: 'branch' });
    else qualifying.push(entry);
  }
  const byStrength = (a, b) =>
    OUTCOME_RANK[a.outcome] - OUTCOME_RANK[b.outcome] ||
    RELATION_RANK[a.relation] - RELATION_RANK[b.relation] ||
    (b.attempt ?? 0) - (a.attempt ?? 0);
  qualifying.sort(byStrength);
  if (qualifying.length > 0) {
    const best = qualifying[0];
    const status = best.outcome;
    const newerFailure = status === 'passed' ? newestFailureAfter(best, qualifying) : null;
    return {
      name,
      status,
      ...best,
      ...(newerFailure
        ? {
            newerFailedRun: {
              runId: newerFailure.runId,
              attempt: newerFailure.attempt,
              conclusion: newerFailure.conclusion,
              testedSha: newerFailure.testedSha,
            },
          }
        : {}),
      ...(status === 'passed' && best.runConclusion !== 'success' ? { overallRunConclusion: best.runConclusion } : {}),
      ...(best.relation === 'contains'
        ? { note: 'tested on a different tip that contains the candidate; not the candidate itself' }
        : {}),
    };
  }
  const unknownRelation = other.find((entry) => entry.relation === 'unknown');
  if (unknownRelation) {
    return {
      name,
      status: 'unverified',
      ...unknownRelation,
      reason: 'the tested revision cannot be related to the candidate',
    };
  }
  const wrong = other.find((entry) => entry.outcome === 'passed');
  if (wrong) {
    return {
      name,
      status: 'wrong-sha',
      ...wrong,
      reason: 'it passed on a revision that does not contain the candidate',
    };
  }
  const missingBranch = misdirected.find((entry) => entry.excluded === 'branch' && entry.branch === null);
  if (missingBranch) {
    return { name, status: 'unverified', ...missingBranch, reason: 'the run branch is not available' };
  }
  const wrongKind = misdirected.find((entry) => entry.outcome === 'passed');
  if (wrongKind) {
    return {
      name,
      status: `wrong-${wrongKind.excluded}`,
      ...wrongKind,
      reason: `it passed in a run whose ${wrongKind.excluded} is not the expected ${expectation[wrongKind.excluded]}`,
    };
  }
  if (other.length > 0 || misdirected.length > 0) {
    return {
      name,
      status: 'missing',
      reason:
        'only runs of revisions that do not contain the candidate, or of another workflow or event, carry this result',
      ...(other[0] ?? misdirected[0]),
    };
  }
  if (truncated) {
    return {
      name,
      status: 'unverified',
      reason: 'the run list was truncated, so the absence of this result is not established',
    };
  }
  return { name, status: 'missing', reason: 'no run carries this result' };
}

const NEXT_STEP = {
  local: 'author: land the candidate on local main',
  origin: 'sole publisher: publish the candidate to origin',
  mirror: 'sole publisher: publish to the mirror (or report the mirror hold)',
  primary: 'sole publisher: verify the candidate on the primary repository',
};

/**
 * Build the receipt. `observed` holds `{ local, origin, mirror }` (each `null` or `{ sha, at?, status?, visibility?, source?,
 * receipt? }`), `isAncestor(ancestor, descendant)` answers `true | false | null`, and `ci` is
 * `{ access: 'direct' | 'restricted-receipt' | 'unavailable', required: [name], runs: [run], truncated?: boolean }`.
 */
export function buildDeliveryReceipt(input) {
  return buildReport(input, {
    schema: DELIVERY_RECEIPT_SCHEMA,
    names: ENDPOINTS,
    requiredEndpoints: ['origin', 'mirror'],
    summarize: summarizeDelivery,
    proven: 'delivered-and-proven',
  });
}

/**
 * Dormant report for the single-primary role policy. Role resolution uses the publisher's shared
 * resolver. Each remote observation names its resolved repository and remote. The report records
 * containment only. Its inputs and output cannot authorize a merge, publish, or dependency pickup.
 */
export function buildPrimaryDeliveryReport({ policy = ROLE_POLICY, remotes, observed = {}, ...input }) {
  const roles = resolvePrimaryRemote(remotes, policy);
  const report = buildReport(
    { ...input, observed },
    {
      schema: PRIMARY_DELIVERY_REPORT_SCHEMA,
      names: PRIMARY_ENDPOINTS,
      requiredEndpoints: ['primary'],
      summarize: summarizePrimary,
      proven: 'observed-and-ci-passed',
      bindings: {
        primary: { identity: roles.primary.identity, names: [roles.primary.name] },
        release: { identity: roles.release.identity, names: roles.release.remotes },
      },
    }
  );
  return {
    ...report,
    roles: {
      version: roles.version,
      mode: roles.mode,
      primary: roles.primary.identity,
      release: roles.release.identity,
    },
  };
}

function buildReport(
  { ticket, attempt = null, candidate, observed = {}, isAncestor, ci = {}, now = null },
  { schema, names, requiredEndpoints, summarize, proven, bindings = {} }
) {
  if (!TICKET.test(String(ticket))) throw new Error('ticket must look like PEWORK-123');
  if (!isFullSha(candidate)) throw new Error('candidate must be an exact full SHA');
  if (attempt !== null && !(Number.isSafeInteger(attempt) && attempt >= 1))
    throw new Error('attempt must be a positive integer or null');
  if (typeof isAncestor !== 'function') throw new Error('isAncestor must be a function');

  const endpoints = {};
  for (const name of names) {
    const observation = observed[name];
    const binding = bindings[name];
    const wrongRepository =
      observation != null &&
      binding &&
      (observation.repositoryIdentity !== binding.identity || !binding.names.includes(observation.remote));
    endpoints[name] = wrongRepository
      ? { state: 'unverified', reason: 'observation does not match the repository and remote resolved for this role' }
      : classifyEndpoint(observation, candidate, isAncestor);
  }
  const delivery = summarize(endpoints);

  const access = ci.access ?? 'direct';
  if (!['direct', 'restricted-receipt', 'unavailable'].includes(access))
    throw new Error(`unknown ci access: ${access}`);
  const required = [
    ...new Set(Array.isArray(ci.required) ? ci.required.filter((name) => typeof name === 'string' && name !== '') : []),
  ];
  const runs = (Array.isArray(ci.runs) ? ci.runs : []).map(normalizeRun);
  const expectation = {};
  for (const key of ['workflow', 'event', 'branch']) {
    if (typeof ci.expect?.[key] === 'string' && ci.expect[key] !== '') expectation[key] = ci.expect[key];
  }
  const results = required.map((name) =>
    evaluateRequired(name, runs, candidate, isAncestor, access, ci.truncated === true, expectation)
  );

  const missing = [];
  for (const name of requiredEndpoints) {
    const state = endpoints[name].state;
    if (!REACHED.has(state)) missing.push({ obligation: name, state, next: NEXT_STEP[name] });
  }
  for (const result of results) {
    if (result.status !== 'passed') {
      missing.push({
        obligation: result.name,
        state: result.status,
        next:
          result.status === 'unavailable'
            ? 'observer with CI access: attach an attributable receipt of the named result'
            : result.status === 'pending'
              ? 'wait for the existing run to finish (no rerun)'
              : 'owner: obtain a green named result on the candidate or a tip containing it',
      });
    }
  }
  // Anything still missing outranks "nothing was asked for": an undelivered candidate is never reported as merely unproven.
  const warnings = results
    .filter((result) => result.newerFailedRun)
    .map((result) => ({
      obligation: result.name,
      warning: 'newer-failed-run',
      passedRunId: result.runId,
      failedRunId: result.newerFailedRun.runId,
      text: `run ${result.runId} passed, but a newer run ${result.newerFailedRun.runId} of the same revision failed this result`,
    }));
  const unavailableReason = access === 'unavailable' ? oneLineReason(ci.unavailableReason) : null;
  let proof;
  if (missing.length > 0) proof = 'incomplete';
  else if (required.length === 0) proof = 'no-required-result-named';
  else proof = proven;

  return {
    schema,
    reportOnly: true,
    ticket,
    attempt,
    candidate,
    observedAt: now,
    endpoints,
    delivery,
    ci: {
      access,
      expect: expectation,
      truncated: ci.truncated === true,
      ...(unavailableReason ? { unavailableReason } : {}),
      results,
    },
    proof,
    missing,
    warnings,
    note: 'Report only: this does not close or move any card, publish, rerun or gate anything.',
  };
}

const short = (sha) => (typeof sha === 'string' ? sha.slice(0, 12) : '-');

/** A compact, human-readable rendering of a receipt. */
export function renderDeliveryReceipt(receipt) {
  const lines = [
    `Delivery receipt: ${receipt.ticket}${receipt.attempt ? ` attempt ${receipt.attempt}` : ''} candidate ${receipt.candidate}`,
    `proof: ${receipt.proof}; delivery: ${receipt.delivery.status}${receipt.delivery.unknown.length ? ` (unknown: ${receipt.delivery.unknown.join(', ')})` : ''}`,
  ];
  const names = receipt.schema === PRIMARY_DELIVERY_REPORT_SCHEMA ? PRIMARY_ENDPOINTS : ENDPOINTS;
  for (const name of names) {
    const endpoint = receipt.endpoints[name];
    lines.push(
      `  ${name.padEnd(6)} ${endpoint.state}${endpoint.sha ? ` ${short(endpoint.sha)}` : ''}${endpoint.at ? ` at ${endpoint.at}` : ''}${endpoint.source && endpoint.source !== 'direct' ? ` [${endpoint.source}]` : ''}${endpoint.reason ? ` - ${endpoint.reason}` : ''}`
    );
  }
  for (const result of receipt.ci.results) {
    lines.push(
      `  ci ${result.name}: ${result.status}${result.runId ? ` run ${result.runId}${result.attempt ? `#${result.attempt}` : ''}` : ''}${result.workflow || result.event ? ` [${[result.workflow?.split('/').pop(), result.event].filter(Boolean).join('/')}]` : ''}${result.testedSha ? ` tested ${short(result.testedSha)} (${result.relation})` : ''}${result.reason ? ` - ${result.reason}` : ''}${result.note ? ` - ${result.note}` : ''}${result.overallRunConclusion ? ` - overall run ${result.overallRunConclusion}` : ''}${result.newerFailedRun ? ` - WARNING: a newer run ${result.newerFailedRun.runId} of the same revision failed` : ''}`
    );
  }
  if (receipt.ci.unavailableReason) lines.push(`  ci: unavailable - ${receipt.ci.unavailableReason}`);
  if (receipt.ci.truncated) lines.push('  ci: the run list was truncated; absence of a result is not proof of absence');
  for (const item of receipt.missing) lines.push(`  missing ${item.obligation} (${item.state}): ${item.next}`);
  lines.push(receipt.note);
  return lines.join('\n');
}
