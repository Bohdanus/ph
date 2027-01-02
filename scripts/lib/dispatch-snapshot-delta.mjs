/**
 * PEWORK-306 (successor to 273/294): a PURE, read-only comparison of a PRIOR and a FRESH King snapshot for ONE work
 * code, so a dispatcher that selected a card on the prior snapshot can tell, before it claims, whether anything that
 * matters to that card moved. It reads no database, writes nothing, polls nothing, and grants NO authority: a positive
 * answer (`unchanged`, `freshEligible: true`) is information, never a claim, a lease or permission to dispatch.
 *
 * It is NOT a second graph validator: eligibility, cycle detection, edge classification and digesting are the existing
 * `validateDispatch`, `checkCode` and `snapshotDigest` of scripts/lib/dispatch-validator.mjs, run on each snapshot.
 *
 * CONTRACT
 *   compareDispatchSnapshots({ code, expectedPriorDigest, expectedPriorDecisionDigest?, prior, fresh, recheck? }, trust?)
 *     -> Delta
 *     code                 the work code the caller selected (exactly one row must carry it in each snapshot)
 *     expectedPriorDigest  `snapshotDigest(prior)` as the caller recorded it when it selected the card
 *     expectedPriorDecisionDigest?  `validateDispatch(prior, ...).decision.digest` as recorded at selection. The snapshot
 *                          digest says which rows were read, not what was trusted; this one binds both and the result
 *     prior, fresh         snapshots in the dispatch-validator input shape (rows, now, classification, partialReceipts)
 *     recheck?             an optional SECOND fresh read; any relevant difference between `fresh` and `recheck` means
 *                          the world moved during preflight and the answer is `unknown`: any row field change in the union
 *                          closure, a different phase, eligibility or target, a read older than `fresh`, and the same soundness
 *                          checks as `fresh` judged at the recheck's own clock (so a lease that expired in between is caught)
 *   trust (PEWORK-1312)    what the CALLER verified at each phase, as Sets of `dispositionFingerprint`; never read from a snapshot
 *     verifiedDispositionFingerprints          now: judges `fresh`, and `recheck` unless it has its own
 *     priorVerifiedDispositionFingerprints     when the prior decision was made: judges `prior`. Current trust is never applied to
 *                          the prior. Without it the prior is judged with no trust and the answer is labelled `snapshot-only`
 *                          (advisory); it is `unknown` when `expectedPriorDecisionDigest` is given, or when trust is supplied for a
 *                          later phase and the target's prior answer depends on trust
 *     recheckVerifiedDispositionFingerprints   when `recheck` was read
 *   Delta {
 *     code, verdict: 'unchanged' | 'changed' | 'unknown', authority: 'none',
 *     unknownReasons: string[],          // why the verdict is unknown (sorted); empty otherwise
 *     priorDigest, freshDigest,          // null when a snapshot could not be digested
 *     rows: [{ code, role: 'target'|'dependency', changes: [Change] }],   // only rows that changed, sorted
 *     newHardCycles: string[][],         // hard cycles in the fresh graph touching the closure that the prior had not
 *     closure: { prior: string[], fresh: string[], added: string[], removed: string[] },
 *     eligibility: { prior, fresh, changed } | null,   // checkCode() on each snapshot
 *     freshEligible: boolean,            // informational only
 *     verification: {                    // null when the snapshots could not be judged
 *       basis: 'snapshot-only' | 'prior-context' | 'prior-decision',   // nothing, the context, or context and decision digest
 *       priorDecisionDigest, freshDecisionDigest,   // the prior one is null for `snapshot-only`
 *       added, revoked,                  // fingerprints trusted now and not then, and the reverse; null for `snapshot-only`
 *     } | null,
 *   }
 *   Change = { field, before, after }  or  { field: 'dependencies', added: string[], removed: string[] } (entries are
 *            `token(kind)`, so an edge-kind change shows as one removed and one added), or a presence change.
 *
 * CLOSURE: the target plus everything reachable over gating edges, NOT through a Done row (the validator reads only a Done
 * dependency's state, so its own prerequisites cannot affect dispatching its dependent).
 *
 * WHAT COUNTS AS A CHANGE (the relevant closure only: the target plus everything reachable over gating edges, taken as
 * the UNION of the prior and fresh closures so a dropped or added prerequisite is seen). Compared per row, normalized:
 * row id, state, owner, attempt, lease (as an instant, not a string), evidence text (CRLF-normalized; reported as a
 * sha256 and length), evidence completeness (true, false or unknown), the dependency set with each edge's kind (order and duplicates ignored), and the slice-matched
 * partial receipts that name that row. NOT a change: `now`, `version`, row order, array order, rows outside the closure,
 * rows reachable only over `related` edges, and `verification` edges outside the closure phase.
 *
 * FAIL CLOSED to `unknown` (never to `unchanged`) for: a dependency token that is not a string in ANY row of the prior,
 * fresh or recheck snapshot (never coerced: `['PEWORK-11']` is not PEWORK-11 and 42 is not '42'; checked before anything is
 * normalized or digested, on a private copy that the later steps also use, so a live object cannot answer differently the
 * second time; a failure inside the comparison itself is `unknown` too, never an exception), a malformed or undigestible snapshot, a digest that does not match
 * `expectedPriorDigest`, a fresh snapshot older than the prior, a clock or lease that is not a strict ISO instant with a zone,
 * a phase that differs between prior and fresh (closures under different phases are not comparable), a target code absent or duplicated in either snapshot, a
 * duplicated or malformed row in the fresh closure, a gating dependency token that is not exactly one row's code (unknown,
 * ambiguous number, decision id, foreign namespace), a closure row in the fresh snapshot with an expired or malformed
 * lease, and any relevant change between `fresh` and `recheck`, a change of trust in the target's disposition included, a prior
 * decision that does not reproduce or whose context is missing, and a prior or recheck context that is not a Set. `changed` is reported only when the inputs are sound.
 */
import { createHash } from 'node:crypto';

import {
  EDGE_KINDS,
  checkCode,
  compareCodes,
  dispositionFingerprint,
  snapshotDigest,
  trustedFingerprints,
  validateDispatch,
} from './dispatch-validator.mjs';

const edgeKey = (from, to) => `${from}>${to}`;
const isString = (v) => typeof v === 'string' && v.length > 0;
const sorted = (list) => [...list].sort(compareCodes);

function kindOf(snapshot, from, to) {
  const raw = (snapshot.classification ?? {})[edgeKey(from, to)];
  return EDGE_KINDS.includes(raw) ? raw : 'hard';
}

function gating(kind, phase) {
  return kind === 'hard' || kind === 'decision' || (kind === 'verification' && phase === 'closure');
}

/** code -> rows[] */
function indexRows(snapshot) {
  const index = new Map();
  for (const row of snapshot.rows) {
    if (!isString(row?.code)) continue;
    index.set(row.code, [...(index.get(row.code) ?? []), row]);
  }
  return index;
}

/** The target and everything reachable over gating edges. Duplicates and unresolved tokens are reported, not followed. */
function closureOf(snapshot, index, code) {
  const phase = snapshot.phase ?? 'dispatch';
  const members = new Set();
  const duplicates = new Set();
  const unresolved = [];
  const queue = [code];
  while (queue.length > 0) {
    const current = queue.shift();
    if (members.has(current)) continue;
    const rows = index.get(current) ?? [];
    if (rows.length > 1) {
      duplicates.add(current);
      members.add(current);
      continue;
    }
    if (rows.length === 0) continue;
    members.add(current);
    // A Done row's own prerequisites cannot affect dispatching a dependent (the validator reads only its state).
    if (rows[0].state === 'Done') continue;
    for (const token of new Set(rows[0].dependencies.map(String))) {
      const kind = kindOf(snapshot, current, token);
      if (!gating(kind, phase)) continue;
      const hits = index.get(token) ?? [];
      if (hits.length === 0) unresolved.push({ from: current, token, kind });
      else queue.push(token);
    }
  }
  return { members, duplicates, unresolved };
}

const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * A strict instant: ISO-8601 date-time WITH a zone designator and a real calendar date, as epoch milliseconds, or NaN.
 * `Date.parse` alone is lenient (a zone-less string is read in the process time zone; 2026-02-31 rolls over), so it is
 * not trusted for a lease or a clock.
 */
export function strictInstant(value) {
  if (typeof value !== 'string') return Number.NaN;
  const m = ISO_INSTANT.exec(value);
  if (!m) return Number.NaN;
  const [, y, mo, d, h, mi, sec] = m.map((x, i) => (i >= 1 && i <= 6 && x !== undefined ? Number(x) : x));
  const probe = new Date(Date.UTC(y, mo - 1, d, h, mi, sec ?? 0));
  const real =
    probe.getUTCFullYear() === y &&
    probe.getUTCMonth() === mo - 1 &&
    probe.getUTCDate() === d &&
    h < 24 &&
    mi < 60 &&
    (sec ?? 0) < 60;
  return real ? Date.parse(value) : Number.NaN;
}

/** Same falsiness as the validator: a falsy lease is "no lease"; anything else must be a strict instant. */
const instant = (value) => {
  if (!value) return null;
  const t = strictInstant(value);
  return Number.isNaN(t) ? `invalid:${String(value)}` : new Date(t).toISOString();
};

const evidenceOf = (value) => {
  const raw = value !== null && typeof value === 'object' ? JSON.stringify(value) : String(value ?? '');
  const text = raw.replace(/\r\n/g, '\n');
  return text === '' ? null : { sha256: createHash('sha256').update(text).digest('hex'), length: text.length };
};

function normalizedRow(snapshot, row) {
  return {
    id: row.id ?? null,
    state: row.state ?? null,
    owner: row.ownerAgentId ?? null,
    attempt: Number.isNaN(row.attempt) ? 'NaN' : (row.attempt ?? null),
    lease: instant(row.claimedUntil),
    evidence: evidenceOf(row.evidence),
    // Match the validator: only literal booleans establish completeness.
    evidenceComplete: typeof row.evidenceComplete === 'boolean' ? row.evidenceComplete : null,
    priorAttemptDisposition: dispositionFingerprint(row.priorAttemptDisposition),
    // A changed or revoked publication verdict must never read as unchanged.
    publicationBlockers: Array.isArray(row.publicationBlockers) ? row.publicationBlockers.map(String).sort() : null,
    dependencies: sorted(
      new Set(row.dependencies.map((t) => `${String(t)}(${kindOf(snapshot, row.code, String(t))})`))
    ),
    receipts: [...(snapshot.partialReceipts ?? [])]
      .filter((p) => p.code === row.code)
      .map((p) => `${p.slice}|${[...(p.acceptedBy ?? [])].sort().join(',')}`)
      .sort(),
  };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function diffRow(before, after) {
  if (!before || !after) {
    return [{ field: 'presence', before: before ? 'present' : 'absent', after: after ? 'present' : 'absent' }];
  }
  const changes = [];
  for (const field of [
    'id',
    'state',
    'owner',
    'attempt',
    'lease',
    'evidence',
    'evidenceComplete',
    'priorAttemptDisposition',
    'publicationBlockers',
  ]) {
    if (!same(before[field], after[field])) changes.push({ field, before: before[field], after: after[field] });
  }
  const added = after.dependencies.filter((d) => !before.dependencies.includes(d));
  const removed = before.dependencies.filter((d) => !after.dependencies.includes(d));
  if (added.length > 0 || removed.length > 0) changes.push({ field: 'dependencies', added, removed });
  if (!same(before.receipts, after.receipts)) {
    changes.push({ field: 'receipts', before: before.receipts, after: after.receipts });
  }
  return changes;
}

function rowsDelta(priorSnap, priorIdx, freshSnap, freshIdx, codes, target) {
  const rows = [];
  for (const code of sorted(codes)) {
    const before = priorIdx.get(code)?.length === 1 ? normalizedRow(priorSnap, priorIdx.get(code)[0]) : null;
    const after = freshIdx.get(code)?.length === 1 ? normalizedRow(freshSnap, freshIdx.get(code)[0]) : null;
    const changes = diffRow(before, after);
    if (changes.length > 0) rows.push({ code, role: code === target ? 'target' : 'dependency', changes });
  }
  return rows;
}

/** `String(value)` for a message, without ever throwing: a null-prototype object or a throwing toString has none. */
const printable = (value) => {
  try {
    return String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
};

const unknown = (code, reasons, extra = {}) => ({
  code,
  verdict: 'unknown',
  authority: 'none',
  unknownReasons: [...new Set(reasons)].sort(),
  priorDigest: null,
  freshDigest: null,
  rows: [],
  newHardCycles: [],
  closure: { prior: [], fresh: [], added: [], removed: [] },
  eligibility: null,
  freshEligible: false,
  verification: null,
  ...extra,
});

function safeDigest(snapshot) {
  try {
    return snapshotDigest(snapshot);
  } catch {
    return null;
  }
}

function safeValidate(snapshot, trusted) {
  try {
    return validateDispatch(snapshot, { verifiedDispositionFingerprints: trusted });
  } catch {
    return null;
  }
}

const touches = (cycle, members) => cycle.some((c) => members.has(c));

/** The fail-closed checks on one snapshot's closure, judged at that snapshot's own clock. */
function soundness(snapshot, index, closure, prefix = '') {
  const reasons = [];
  const now = strictInstant(snapshot.now);
  if (Number.isNaN(now)) reasons.push(`${prefix}malformed-now`);
  for (const dup of closure.duplicates) reasons.push(`${prefix}duplicate-row:${dup}`);
  for (const u of closure.unresolved) reasons.push(`${prefix}unknown-dependency:${u.from}>${u.token}`);
  for (const member of closure.members) {
    if (closure.duplicates.has(member)) continue;
    const row = index.get(member)[0];
    if (!isString(row.state) || !(isString(row.id) || Number.isSafeInteger(row.id))) {
      reasons.push(`${prefix}malformed-row:${member}`);
    }
    if (row.state === 'Done' || row.state === 'Review') continue;
    const lease = instant(row.claimedUntil);
    if (lease !== null && lease.startsWith('invalid:')) reasons.push(`${prefix}malformed-lease:${member}`);
    else if (lease !== null && !Number.isNaN(now) && Date.parse(lease) <= now) {
      reasons.push(`${prefix}attempt-expired:${member}`);
    }
  }
  return reasons;
}

const MAX_MALFORMED_REASONS = 20;
const ARRAY_INDEX = /^(?:0|[1-9]\d*)$/;

/**
 * `malformed-dependency:<label>:<row code>` for every row of `snapshot` whose `dependencies` array holds anything but a
 * string at an index (number, null, undefined, boolean, object, array, ...), or has a hole or a non-enumerable index
 * (fewer own enumerable index keys than `length`). A non-string token is never coerced: String() would make
 * `['PEWORK-11']` follow PEWORK-11 and 42 equal '42', so a malformed snapshot could be `unchanged`, or `changed` with no
 * row named. Only INDEX keys are judged: a non-index own property (a regex exec result carries `index` and `input`) is
 * ignored by every consumer here and does not make a valid list malformed, and it cannot hide a hole, because holes are
 * found by counting index keys against `length`, not by comparing the total key count. Every row is checked, not only the
 * closure: one malformed row means the snapshot broke its own contract (King's text[] cannot produce it), and the digest
 * covers all rows. A `dependencies` that is not an array is left to the validator's shape check. Work is bounded by the
 * present entries, not by an array's length (a sparse array of 2^32 - 1 holes costs one key listing). Rows are named in
 * sorted order, at most 20 of them, then a count of the rest, so the output does not depend on row order.
 */
export function malformedDependencyReasons(snapshot, label) {
  const names = [];
  try {
    const rows = snapshot?.rows;
    if (!Array.isArray(rows)) return [];
    for (const index of Object.keys(rows)) {
      if (!ARRAY_INDEX.test(index)) continue;
      const row = rows[index];
      const dependencies = row?.dependencies;
      if (!Array.isArray(dependencies)) continue;
      let indexed = 0;
      let malformed = false;
      for (const key of Object.keys(dependencies)) {
        if (!ARRAY_INDEX.test(key)) continue;
        indexed++;
        if (typeof dependencies[key] !== 'string') malformed = true;
      }
      if (malformed || indexed !== dependencies.length) {
        names.push(isString(row.code) ? row.code.slice(0, 80) : `row#${index}`);
      }
    }
  } catch {
    return [`malformed-dependency:${label}:unreadable`]; // a getter or proxy that throws is a refusal, not a crash
  }
  names.sort(compareCodes);
  const reasons = names.slice(0, MAX_MALFORMED_REASONS).map((name) => `malformed-dependency:${label}:${name}`);
  if (names.length > MAX_MALFORMED_REASONS) {
    reasons.push(`malformed-dependency:${label}:+${names.length - MAX_MALFORMED_REASONS} more`);
  }
  return reasons;
}

/**
 * One private copy of each snapshot, scanned again, so the check and every later use read the SAME data: a getter or proxy
 * that answers differently the second time cannot pass the scan and then be coerced. Returns { copies } or { reasons }.
 * A snapshot that cannot be copied (a function or symbol anywhere in it, a throwing getter) is refused.
 */
function checkedCopies(sources) {
  const reasons = [];
  for (const [label, source] of Object.entries(sources)) reasons.push(...malformedDependencyReasons(source, label));
  if (reasons.length > 0) return { reasons };
  const copies = {};
  for (const [label, source] of Object.entries(sources)) {
    try {
      copies[label] = structuredClone(source);
    } catch {
      return { reasons: [`malformed-snapshot:${label}`] };
    }
    reasons.push(...malformedDependencyReasons(copies[label], label));
  }
  return reasons.length > 0 ? { reasons } : { copies };
}

/** One private copy of the trust of each phase, read once. `prior` stays undefined when the caller did not supply it. */
function readTrust(options) {
  const current = options?.verifiedDispositionFingerprints;
  const prior = options?.priorVerifiedDispositionFingerprints;
  const recheck = options?.recheckVerifiedDispositionFingerprints;
  const invalid = [];
  if (prior !== undefined && !(prior instanceof Set)) invalid.push('priorVerifiedDispositionFingerprints');
  if (recheck !== undefined && !(recheck instanceof Set)) invalid.push('recheckVerifiedDispositionFingerprints');
  const fresh = trustedFingerprints(current);
  return {
    invalid,
    supplied: current instanceof Set || recheck !== undefined,
    prior: prior === undefined ? undefined : trustedFingerprints(prior),
    fresh,
    recheck: recheck === undefined ? fresh : trustedFingerprints(recheck),
  };
}

const targetFingerprint = (snapshot, code) =>
  dispositionFingerprint(snapshot.rows.find((r) => r?.code === code)?.priorAttemptDisposition);

/**
 * Whether the target's answer in `snapshot` would differ if its own disposition were trusted. This grants nothing: it is
 * used only to refuse a comparison with a prior whose trust the caller did not state.
 */
function dependsOnTrust(snapshot, code) {
  const answer = (trusted) => checkCode(safeValidate(snapshot, trusted), code);
  return !same(answer(new Set()), answer(new Set([targetFingerprint(snapshot, code)])));
}

/** How the trust of the fresh decision differs from that of the prior one, as far as the caller stated it. */
function verificationDelta(trust, priorReport, freshReport, bound) {
  const without = (a, b) => [...a].filter((f) => !b.has(f)).sort();
  const known = trust.prior !== undefined;
  return {
    basis: !known ? 'snapshot-only' : bound ? 'prior-decision' : 'prior-context',
    priorDecisionDigest: known ? priorReport.decision.digest : null,
    freshDecisionDigest: freshReport.decision.digest,
    added: known ? without(trust.fresh, trust.prior) : null,
    revoked: known ? without(trust.prior, trust.fresh) : null,
  };
}

/**
 * See the file header. Never throws for a bad input; a bad input is `unknown`. A failure inside the comparison itself
 * (for example a call stack exhausted by an absurdly large dependency list) is also `unknown`, never an exception.
 */
export function compareDispatchSnapshots(input, options) {
  try {
    return compareChecked(input, readTrust(options));
  } catch (error) {
    let code = 'undefined';
    try {
      code = printable(input?.code);
    } catch {
      /* keep the placeholder */
    }
    return unknown(code, [`internal-error:${error instanceof Error ? error.name : 'Error'}`]);
  }
}

function compareChecked(input, trust) {
  const code = input?.code;
  if (!isString(code)) return unknown(printable(code), ['invalid-arguments:code']);
  const { expectedPriorDigest, expectedPriorDecisionDigest } = input;
  if (!isString(expectedPriorDigest)) return unknown(code, ['invalid-arguments:expectedPriorDigest']);
  const bound = expectedPriorDecisionDigest !== undefined;
  if (bound && !isString(expectedPriorDecisionDigest))
    return unknown(code, ['invalid-arguments:expectedPriorDecisionDigest']);
  if (trust.invalid.length > 0)
    return unknown(
      code,
      trust.invalid.map((name) => `invalid-arguments:${name}`)
    );

  const sources = { prior: input.prior, fresh: input.fresh };
  if (input.recheck !== undefined) sources.recheck = input.recheck;
  const checked = checkedCopies(sources);
  if (checked.reasons) return unknown(code, checked.reasons);
  const { prior, fresh, recheck } = checked.copies;

  const reasons = [];
  const priorReport = safeValidate(prior, trust.prior);
  const freshReport = safeValidate(fresh, trust.fresh);
  const recheckReport = recheck === undefined ? null : safeValidate(recheck, trust.recheck);
  if (!priorReport) reasons.push('malformed-snapshot:prior');
  if (!freshReport) reasons.push('malformed-snapshot:fresh');
  if (recheck !== undefined && !recheckReport) reasons.push('malformed-snapshot:recheck');
  if (reasons.length > 0) return unknown(code, reasons);

  const priorDigest = safeDigest(prior);
  const freshDigest = safeDigest(fresh);
  if (priorDigest !== expectedPriorDigest) reasons.push('prior-digest-mismatch');
  const verification = verificationDelta(trust, priorReport, freshReport, bound);
  if (trust.prior === undefined) {
    if (bound || (trust.supplied && dependsOnTrust(prior, code))) reasons.push('prior-verification-not-supplied');
  } else if (bound && priorReport.decision.digest !== expectedPriorDecisionDigest) {
    reasons.push('prior-decision-mismatch');
  }
  const priorNow = strictInstant(prior.now);
  const freshNowMs = strictInstant(fresh.now);
  if (Number.isNaN(priorNow)) reasons.push('malformed-now:prior');
  if (Number.isNaN(freshNowMs)) reasons.push('malformed-now:fresh');
  if (freshNowMs < priorNow) reasons.push('fresh-older-than-prior');
  if ((prior.phase ?? 'dispatch') !== (fresh.phase ?? 'dispatch')) reasons.push('phase-mismatch');

  const priorIdx = indexRows(prior);
  const freshIdx = indexRows(fresh);
  for (const [label, idx] of [
    ['prior', priorIdx],
    ['fresh', freshIdx],
  ]) {
    const n = idx.get(code)?.length ?? 0;
    if (n === 0) reasons.push(`target-absent:${label}`);
    if (n > 1) reasons.push(`target-duplicate:${label}`);
  }
  if (reasons.length > 0) return unknown(code, reasons, { priorDigest, freshDigest, verification });

  const priorClosure = closureOf(prior, priorIdx, code);
  const freshClosure = closureOf(fresh, freshIdx, code);
  reasons.push(...soundness(fresh, freshIdx, freshClosure));

  const allCodes = new Set([...priorClosure.members, ...freshClosure.members]);
  const rows = rowsDelta(prior, priorIdx, fresh, freshIdx, allCodes, code);

  if (recheck !== undefined) {
    const recheckIdx = indexRows(recheck);
    const recheckClosure = closureOf(recheck, recheckIdx, code);
    const recheckNow = strictInstant(recheck.now);
    if (!Number.isNaN(recheckNow) && recheckNow < freshNowMs) reasons.push('recheck-older-than-fresh');
    if ((recheck.phase ?? 'dispatch') !== (fresh.phase ?? 'dispatch')) reasons.push('changed-during-preflight:phase');
    if ((recheckIdx.get(code)?.length ?? 0) !== 1) reasons.push('changed-during-preflight:target');
    reasons.push(...soundness(recheck, recheckIdx, recheckClosure, 'recheck:'));
    const scope = new Set([...freshClosure.members, ...recheckClosure.members]);
    for (const m of rowsDelta(fresh, freshIdx, recheck, recheckIdx, scope, code)) {
      reasons.push(`changed-during-preflight:${m.code}`);
    }
    const recheckCheck = checkCode(recheckReport, code);
    const freshCheck0 = checkCode(freshReport, code);
    if (!same(freshCheck0, recheckCheck)) reasons.push('changed-during-preflight:eligibility');
    const disposition = targetFingerprint(recheck, code);
    if (trust.fresh.has(disposition) !== trust.recheck.has(disposition)) {
      reasons.push('changed-during-preflight:verification');
    }
  }

  const priorCycles = new Set(priorReport.hardCycles.map((c) => c.join(',')));
  const newHardCycles = freshReport.hardCycles.filter(
    (c) => touches(c, freshClosure.members) && !priorCycles.has(c.join(','))
  );
  const priorCheck = checkCode(priorReport, code);
  const freshCheck = checkCode(freshReport, code);
  const eligibility = {
    prior: priorCheck,
    fresh: freshCheck,
    changed:
      priorCheck.eligible !== freshCheck.eligible ||
      priorCheck.lane !== freshCheck.lane ||
      !same(priorCheck.reasons, freshCheck.reasons),
  };

  const closure = {
    prior: sorted(priorClosure.members),
    fresh: sorted(freshClosure.members),
    added: sorted([...freshClosure.members].filter((c) => !priorClosure.members.has(c))),
    removed: sorted([...priorClosure.members].filter((c) => !freshClosure.members.has(c))),
  };

  if (reasons.length > 0) {
    return unknown(code, reasons, {
      priorDigest,
      freshDigest,
      rows,
      newHardCycles,
      closure,
      eligibility,
      verification,
    });
  }
  const changed = rows.length > 0 || newHardCycles.length > 0 || eligibility.changed;
  return {
    code,
    verdict: changed ? 'changed' : 'unchanged',
    authority: 'none',
    unknownReasons: [],
    priorDigest,
    freshDigest,
    rows,
    newHardCycles,
    closure,
    eligibility,
    freshEligible: freshCheck.eligible,
    verification,
  };
}

const show = (v) =>
  v && typeof v === 'object'
    ? typeof v.sha256 === 'string'
      ? `${v.sha256.slice(0, 8)}/${v.length}`
      : JSON.stringify(v)
    : String(v);

const LINE_BREAKING = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const NAMED_ESCAPES = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };

/**
 * Row text (a dependency token, an owner, a reason) is data from the board and can hold a line break, so a line of the
 * summary could be made to look like another verdict line to a reader or a line-based parser. Every control character,
 * and the Unicode line and paragraph separators, is written as an escape instead, so each summary line stays one line.
 */
export const escapeControl = (text) =>
  String(text).replace(
    LINE_BREAKING,
    (ch) => NAMED_ESCAPES[ch] ?? `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
  );

/** One compact line per changed row, for a log or a King note. Deterministic; one physical line per entry. */
export function summarizeDelta(delta) {
  const lines = [
    `${delta.code}: ${delta.verdict}${delta.unknownReasons.length ? ` [${delta.unknownReasons.join('; ')}]` : ''}`,
  ];
  for (const r of delta.rows) {
    const parts = r.changes.map((c) =>
      c.field === 'dependencies'
        ? `deps +[${c.added.join(',')}] -[${c.removed.join(',')}]`
        : `${c.field} ${show(c.before)}->${show(c.after)}`
    );
    lines.push(`  ${r.code} (${r.role}): ${parts.join('; ')}`);
  }
  for (const c of delta.newHardCycles) lines.push(`  new hard cycle: ${c.join(',')}`);
  if (delta.eligibility?.changed) {
    const { prior, fresh } = delta.eligibility;
    lines.push(`  eligible ${prior.eligible}->${fresh.eligible} [${fresh.reasons.join(', ') || 'none'}]`);
  }
  const { added, revoked } = delta.verification ?? {};
  if (added?.length || revoked?.length) lines.push(`  verification: +${added.length} -${revoked.length}`);
  return lines.map(escapeControl).join('\n');
}
