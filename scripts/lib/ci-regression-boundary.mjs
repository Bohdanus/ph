/**
 * Between which first-parent commits one CI failure was first observed (PEWORK-1221).
 *
 * A pure, read-only diagnostic over evidence the caller already has. It reports what was observed: the
 * commits between a run that passed and a run that failed with the same signature. It never says which
 * commit caused the failure, and it runs nothing. Everything short of a complete, comparable, named
 * result leaves a commit unknown, and an unknown commit always stays a candidate.
 */
import { SIGNATURE_VERSION } from './ci-failure-comparison.mjs';

/** Larger input is refused, not cut: a cut chain or observation list could hide a candidate. */
export const MAX_CHAIN = 10_000;
export const MAX_OBSERVATIONS = 50_000;
/** Files shown for one candidate. The list is information only and never decides anything. */
export const MAX_FILES = 100;

/**
 * The failure being located. `signature` comes from `mechanismSignature`; `testKey` is null for a
 * failure that no test owns, such as a compiler error.
 * @typedef {{ workflow: string; environment: string; testKey: string | null; signature: string }} Target
 */

/**
 * One result at one commit. `kind` is `ordinary` for a normal CI execution of the named test, and
 * `controlled` for a deliberate attempt to reproduce the failure in `signature`. `outcome` is `passed`,
 * `failed` or `flaky` (failed, then passed on a retry); anything else, such as a skipped or an expected
 * failure, is not a result. Every field may be missing except `sha`, and then the result proves nothing.
 * @typedef {{ sha: string; run?: number | string | null; attempt?: number | null; workflow?: string | null;
 *   environment?: string | null; testKey?: string | null; kind?: string | null; outcome?: string | null;
 *   signature?: string | null; attemptComplete?: boolean; coverageComplete?: boolean }} Observation
 */

/**
 * @typedef {{ sha: string; files: string[]; complete: boolean }} FileInventory
 * @typedef {{ sha: string; files: string[] | null; filesComplete: boolean }} Candidate
 * @typedef {'good' | 'bad'} Verdict
 * @typedef {{ from: string; to: string; change: 'good-to-bad' | 'bad-to-good'; candidates: string[] }} Transition
 * @typedef {{ kind: 'conflicting-observations'; sha: string; observations: Observation[]; resolvedAs: Verdict | null }
 *   | { kind: 'non-monotonic'; transitions: Transition[] }} Contradiction
 * @typedef {{ kind: 'find-bad' | 'find-good' | 'repeat-transitions' | 'repeat-conflicting' | 'test-candidate' |
 *   'confirm-transition'; shas: string[]; reason: string }} Experiment
 */

/**
 * `lastObservedGood` and `firstObservedBad` are null when not observed, and both are null when the
 * results change back from bad to good: then no single interval exists and each change is listed in
 * `contradictions`. `candidates` holds the commits after a good one up to and including the next bad
 * one. It is empty when no good commit was observed before a bad one, which does not clear any commit.
 * `unknown` lists every commit of the chain without a verdict.
 * @typedef {{ lastObservedGood: string | null; firstObservedBad: string | null; candidates: Candidate[];
 *   unknown: Array<{ sha: string; reasons: string[] }>; contradictions: Contradiction[];
 *   nextExperiment: Experiment }} RegressionBoundary
 */

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REASONS = {
  'find-bad': 'No comparable run with this failure was observed on the chain.',
  'find-good': 'No comparable passing run was observed before the first bad commit, so the interval has no start.',
  'repeat-transitions': 'The results change back from bad to good, so a bisect of this chain is not valid.',
  'repeat-conflicting': 'Runs of the same commit disagree, so a single run cannot decide a commit.',
  'test-candidate': 'The interval has commits without a comparable result.',
  'confirm-transition': 'Adjacent commits differ in one observed result; this does not show the cause.',
};

/** @param {unknown} value */
const isText = (value) => typeof value === 'string' && value.trim() !== '';
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** @param {unknown} signature */
function isCurrentSignature(signature) {
  if (typeof signature !== 'string') return false;
  try {
    const parts = JSON.parse(signature);
    return Array.isArray(parts) && parts[0] === SIGNATURE_VERSION;
  } catch {
    return false;
  }
}

/**
 * The chain, oldest first, from the output of `git rev-list --first-parent --parents <bad>`. The parents
 * prove the order and that no commit is missing or belongs to a side branch.
 * @param {string} listing
 */
export function parseFirstParentChain(listing) {
  const rows = listing
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.split(/\s+/));
  rows.forEach(([sha], index) => {
    if (index > 0 && rows[index - 1][1] !== sha) throw new Error(`${sha} is not the first parent of the commit before`);
  });
  const chain = rows.map(([sha]) => sha).reverse();
  assertChain(chain);
  return chain;
}

/** @param {string[]} chain */
function assertChain(chain) {
  if (!Array.isArray(chain) || !chain.length) throw new Error('the first-parent chain is empty');
  if (chain.length > MAX_CHAIN) throw new Error(`the chain may have at most ${MAX_CHAIN} commits`);
  const invalid = chain.find((sha) => typeof sha !== 'string' || !FULL_SHA.test(sha));
  if (invalid !== undefined) throw new Error(`not a full commit SHA: ${invalid}`);
  if (new Set(chain).size !== chain.length) throw new Error('the chain lists a commit twice');
}

/** @param {Target} target */
function assertTarget(target) {
  for (const field of /** @type {const} */ (['workflow', 'environment'])) {
    if (!isText(target?.[field])) throw new Error(`the target needs a ${field}`);
  }
  if (target.testKey !== null && !isText(target.testKey)) throw new Error('the target needs a testKey, or null');
  if (!isCurrentSignature(target.signature)) throw new Error('the target needs a signature of the current version');
}

/** One spelling for a run id, which the API gives as a number and a file as text. @param {unknown} run */
function runId(run) {
  if (typeof run === 'number') return Number.isSafeInteger(run) && run > 0 ? String(run) : null;
  return typeof run === 'string' && run.trim() ? run.trim() : null;
}

/** Only the known fields, in one order, so equal observations have equal text. @param {Observation} observation */
const normalize = (observation) => ({
  sha: observation.sha,
  run: runId(observation.run),
  attempt: observation.attempt ?? null,
  workflow: observation.workflow ?? null,
  environment: observation.environment ?? null,
  testKey: observation.testKey ?? null,
  kind: observation.kind ?? null,
  outcome: observation.outcome ?? null,
  signature: observation.signature ?? null,
  attemptComplete: observation.attemptComplete === true,
  coverageComplete: observation.coverageComplete === true,
});

/**
 * What one observation proves, and what it saw. A result that proves nothing can still have seen the
 * test pass or fail, and that is enough to contradict another result of the same commit.
 * @param {ReturnType<typeof normalize>} observation @param {Target} target
 */
function read(observation, target) {
  const { run, attempt, kind, outcome, signature } = observation;
  const reasons = [];
  let mayBeSameTest = true;
  for (const field of /** @type {const} */ (['workflow', 'environment', 'testKey'])) {
    if (observation[field] === target[field]) continue;
    const missing = !isText(observation[field]);
    reasons.push(`${missing ? 'missing' : 'other'}-${field}`);
    if (!missing) mayBeSameTest = false;
  }
  const hasAttempt = run !== null && Number.isSafeInteger(attempt) && Number(attempt) > 0;
  if (!hasAttempt) reasons.push('no-run-identity');
  if (!observation.attemptComplete) reasons.push('attempt-incomplete');
  if (!observation.coverageComplete) reasons.push('coverage-incomplete');
  if (kind !== 'ordinary' && kind !== 'controlled') reasons.push('unknown-execution-kind');

  if (outcome === 'flaky') reasons.push('flaky');
  else if (outcome !== 'passed' && outcome !== 'failed') reasons.push('no-result');
  else if (outcome === 'failed' || kind === 'controlled') {
    if (!isCurrentSignature(signature)) reasons.push('no-signature');
    else if (signature !== target.signature) reasons.push('other-signature');
  } else if (signature !== null) reasons.push('pass-with-signature');
  else if (target.testKey === null) reasons.push('no-named-execution');

  // A pass must name the test, and a controlled run of another failure says nothing about this one when it
  // passes. A failure without a name may be the target, so it still counts as seen.
  const aboutTarget =
    observation.testKey === target.testKey &&
    (outcome !== 'passed' || kind !== 'controlled' || signature === target.signature);
  /** @type {Verdict | null} */
  const proves = reasons.length ? null : outcome === 'passed' ? 'good' : 'bad';
  return {
    observation,
    reasons,
    proves,
    mayBeSameTest,
    attemptKey: hasAttempt ? JSON.stringify([run, attempt]) : null,
    sawPass: mayBeSameTest && aboutTarget && (outcome === 'passed' || outcome === 'flaky'),
    sawFailure: mayBeSameTest && (outcome === 'failed' || outcome === 'flaky'),
  };
}

/**
 * The attempts whose records disagree with each other. One attempt gives a test one result, although a
 * failed test can have several failures, and the attempt itself is either complete or not.
 * @param {Array<ReturnType<typeof read>>} readings
 */
function inconsistentAttempts(readings) {
  const facts = new Map();
  const inconsistent = new Set();
  const state = (key, value) => {
    if (facts.has(key) && facts.get(key) !== value) return false;
    facts.set(key, value);
    return true;
  };
  for (const { attemptKey, mayBeSameTest, observation } of readings) {
    if (attemptKey === null) continue;
    const { kind, outcome, signature, attemptComplete, coverageComplete } = observation;
    const result = JSON.stringify([kind, outcome, coverageComplete, outcome === 'passed' ? signature : null]);
    const agrees =
      state(`complete ${attemptKey}`, attemptComplete) && (!mayBeSameTest || state(`result ${attemptKey}`, result));
    if (!agrees) inconsistent.add(attemptKey);
  }
  return inconsistent;
}

/** @param {Array<ReturnType<typeof read>>} readings */
const isConflict = (readings) =>
  (readings.some(({ sawPass }) => sawPass) && readings.some(({ sawFailure }) => sawFailure)) ||
  inconsistentAttempts(readings).size > 0;

/** @param {Array<ReturnType<typeof read>>} readings @param {number | null} needed @returns {Verdict | null} */
function resolveByControlledRuns(readings, needed) {
  if (needed === null) return null;
  const controlled = readings.filter(({ observation }) => observation.kind === 'controlled');
  const attempts = new Set(controlled.map(({ attemptKey }) => attemptKey));
  // Any other record of a controlled attempt counts too, because it can contradict that attempt.
  const runs = readings.filter((reading) => controlled.includes(reading) || attempts.has(reading.attemptKey));
  if (isConflict(runs)) return null;
  const proofs = controlled.filter(({ proves }) => proves !== null);
  return new Set(proofs.map(({ attemptKey }) => attemptKey)).size >= needed ? proofs[0].proves : null;
}

/**
 * @param {{ chain: string[]; target: Target; observations: Observation[]; inventories?: FileInventory[];
 *   controlledRunsNeeded?: number | null }} input
 *   `chain` is the exact first-parent chain, oldest first; use `parseFirstParentChain` to get it.
 *   `controlledRunsNeeded` lets that many controlled runs, all with one result, decide a commit whose
 *   runs disagree. Without it such a commit stays unknown.
 * @returns {RegressionBoundary}
 */
export function deriveRegressionBoundary({
  chain,
  target,
  observations,
  inventories = [],
  controlledRunsNeeded = null,
}) {
  assertChain(chain);
  assertTarget(target);
  if (observations.length > MAX_OBSERVATIONS) throw new Error(`at most ${MAX_OBSERVATIONS} observations are accepted`);
  if (controlledRunsNeeded !== null && !(Number.isSafeInteger(controlledRunsNeeded) && controlledRunsNeeded > 0)) {
    throw new Error('controlledRunsNeeded must be a positive integer');
  }

  /** @type {Map<string, Map<string, ReturnType<typeof read>>>} */
  const bySha = new Map(chain.map((sha) => [sha, new Map()]));
  for (const raw of observations) {
    const readings = bySha.get(raw.sha);
    if (!readings) throw new Error(`observed commit ${raw.sha} is not on the first-parent chain`);
    const observation = normalize(raw);
    readings.set(JSON.stringify(observation), read(observation, target));
  }

  /** @type {Array<{ index: number; verdict: Verdict }>} */
  const decided = [];
  /** @type {RegressionBoundary['unknown']} */
  const unknown = [];
  /** @type {Contradiction[]} */
  const contradictions = [];
  const unresolved = [];
  chain.forEach((sha, index) => {
    const readings = [...(bySha.get(sha) ?? [])].sort(([a], [b]) => byText(a, b)).map(([, reading]) => reading);
    const conflict = isConflict(readings);
    const verdict = conflict
      ? resolveByControlledRuns(readings, controlledRunsNeeded)
      : (readings.find(({ proves }) => proves !== null)?.proves ?? null);
    if (conflict) {
      const inconsistent = inconsistentAttempts(readings);
      const involved = readings.filter(
        ({ sawPass, sawFailure, attemptKey }) => sawPass || sawFailure || inconsistent.has(attemptKey)
      );
      contradictions.push({
        kind: 'conflicting-observations',
        sha,
        observations: involved.map(({ observation }) => observation),
        resolvedAs: verdict,
      });
      if (verdict === null) unresolved.push(sha);
    }
    if (verdict !== null) decided.push({ index, verdict });
    else {
      const reasons = new Set(readings.flatMap((reading) => reading.reasons));
      if (conflict) reasons.add('conflicting-observations');
      if (!readings.length) reasons.add('no-observation');
      unknown.push({ sha, reasons: [...reasons].sort(byText) });
    }
  });

  /** @type {Transition[]} */
  const transitions = [];
  decided.forEach(({ index, verdict }, at) => {
    const previous = decided[at - 1];
    if (!previous || previous.verdict === verdict) return;
    transitions.push({
      from: chain[previous.index],
      to: chain[index],
      change: verdict === 'bad' ? 'good-to-bad' : 'bad-to-good',
      candidates: chain.slice(previous.index + 1, index + 1),
    });
  });
  const monotonic = transitions.every(({ change }) => change === 'good-to-bad');
  if (!monotonic) contradictions.push({ kind: 'non-monotonic', transitions });

  const good = monotonic ? decided.findLast(({ verdict }) => verdict === 'good') : undefined;
  const bad = monotonic ? decided.find(({ verdict }) => verdict === 'bad') : undefined;
  const files = new Map(inventories.map((inventory) => [inventory.sha, inventory]));
  if (files.size !== inventories.length) throw new Error('a commit has more than one file inventory');
  const candidates = transitions
    .filter(({ change }) => change === 'good-to-bad')
    .flatMap((transition) => transition.candidates)
    .map((sha) => {
      const inventory = files.get(sha);
      if (!inventory) return { sha, files: null, filesComplete: false };
      const filesComplete = inventory.complete === true && inventory.files.length <= MAX_FILES;
      return { sha, files: [...inventory.files].sort(byText).slice(0, MAX_FILES), filesComplete };
    });

  /** @param {Experiment['kind']} kind @param {string[]} shas @returns {Experiment} */
  const experiment = (kind, shas) => ({ kind, shas, reason: REASONS[kind] });
  const next = () => {
    if (!monotonic) {
      const ends = new Set(transitions.flatMap(({ from, to }) => [from, to]));
      return experiment('repeat-transitions', [...ends]);
    }
    if (unresolved.length) return experiment('repeat-conflicting', unresolved);
    if (!bad) return experiment('find-bad', []);
    if (!good) return experiment('find-good', []);
    if (bad.index - good.index === 1) return experiment('confirm-transition', [chain[good.index], chain[bad.index]]);
    return experiment('test-candidate', [chain[Math.floor((good.index + bad.index) / 2)]]);
  };

  return {
    lastObservedGood: good ? chain[good.index] : null,
    firstObservedBad: bad ? chain[bad.index] : null,
    candidates,
    unknown,
    contradictions,
    nextExperiment: next(),
  };
}
