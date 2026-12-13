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
 *   compareDispatchSnapshots({ code, expectedPriorDigest, prior, fresh, recheck? }) -> Delta
 *     code                 the work code the caller selected (exactly one row must carry it in each snapshot)
 *     expectedPriorDigest  `snapshotDigest(prior)` as the caller recorded it when it selected the card
 *     prior, fresh         snapshots in the dispatch-validator input shape (rows, now, classification, partialReceipts)
 *     recheck?             an optional SECOND fresh read; any relevant difference between `fresh` and `recheck` means
 *                          the world moved during preflight and the answer is `unknown`
 *   Delta {
 *     code, verdict: 'unchanged' | 'changed' | 'unknown', authority: 'none',
 *     unknownReasons: string[],          // why the verdict is unknown (sorted); empty otherwise
 *     priorDigest, freshDigest,          // null when a snapshot could not be digested
 *     rows: [{ code, role: 'target'|'dependency', changes: [Change] }],   // only rows that changed, sorted
 *     newHardCycles: string[][],         // hard cycles in the fresh graph touching the closure that the prior had not
 *     closure: { prior: string[], fresh: string[], added: string[], removed: string[] },
 *     eligibility: { prior, fresh, changed } | null,   // checkCode() on each snapshot
 *     freshEligible: boolean,            // informational only
 *   }
 *   Change = { field, before, after }  or  { field: 'dependencies', added: string[], removed: string[] } (entries are
 *            `token(kind)`, so an edge-kind change shows as one removed and one added), or a presence change.
 *
 * WHAT COUNTS AS A CHANGE (the relevant closure only: the target plus everything reachable over gating edges, taken as
 * the UNION of the prior and fresh closures so a dropped or added prerequisite is seen). Compared per row, normalized:
 * row id, state, owner, attempt, lease (as an instant, not a string), evidence text (CRLF-normalized; reported as a
 * sha256 and length), the dependency set with each edge's kind (order and duplicates ignored), and the slice-matched
 * partial receipts that name that row. NOT a change: `now`, `version`, row order, array order, rows outside the closure,
 * rows reachable only over `related` edges, and `verification` edges outside the closure phase.
 *
 * FAIL CLOSED to `unknown` (never to `unchanged`) for: a malformed or undigestible snapshot, a digest that does not match
 * `expectedPriorDigest`, a fresh snapshot older than the prior, a target code absent or duplicated in either snapshot, a
 * duplicated or malformed row in the fresh closure, a gating dependency token that is not exactly one row's code (unknown,
 * ambiguous number, decision id, foreign namespace), a closure row in the fresh snapshot with an expired or malformed
 * lease, and any relevant change between `fresh` and `recheck`. `changed` is reported only when the inputs are sound.
 */
import { createHash } from 'node:crypto';

import { EDGE_KINDS, checkCode, compareCodes, snapshotDigest, validateDispatch } from './dispatch-validator.mjs';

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

const instant = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? `invalid:${String(value)}` : new Date(t).toISOString();
};

const evidenceOf = (value) => {
  const text = String(value ?? '').replace(/\r\n/g, '\n');
  return text === '' ? null : { sha256: createHash('sha256').update(text).digest('hex'), length: text.length };
};

function normalizedRow(snapshot, row) {
  return {
    id: row.id === undefined || row.id === null ? null : String(row.id),
    state: row.state ?? null,
    owner: row.ownerAgentId ?? null,
    attempt: row.attempt ?? null,
    lease: instant(row.claimedUntil),
    evidence: evidenceOf(row.evidence),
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
  for (const field of ['id', 'state', 'owner', 'attempt', 'lease', 'evidence']) {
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
  ...extra,
});

function safeDigest(snapshot) {
  try {
    return snapshotDigest(snapshot);
  } catch {
    return null;
  }
}

function safeValidate(snapshot) {
  try {
    return validateDispatch(snapshot);
  } catch {
    return null;
  }
}

const touches = (cycle, members) => cycle.some((c) => members.has(c));

/** See the file header. Never throws for a bad input; a bad input is `unknown`. */
export function compareDispatchSnapshots(input) {
  const code = input?.code;
  if (!isString(code)) return unknown(String(code), ['invalid-arguments:code']);
  const { expectedPriorDigest, prior, fresh, recheck } = input;
  if (!isString(expectedPriorDigest)) return unknown(code, ['invalid-arguments:expectedPriorDigest']);

  const reasons = [];
  const priorReport = safeValidate(prior);
  const freshReport = safeValidate(fresh);
  if (!priorReport) reasons.push('malformed-snapshot:prior');
  if (!freshReport) reasons.push('malformed-snapshot:fresh');
  if (recheck !== undefined && !safeValidate(recheck)) reasons.push('malformed-snapshot:recheck');
  if (reasons.length > 0) return unknown(code, reasons);

  const priorDigest = safeDigest(prior);
  const freshDigest = safeDigest(fresh);
  if (priorDigest !== expectedPriorDigest) reasons.push('prior-digest-mismatch');
  if (Date.parse(fresh.now) < Date.parse(prior.now)) reasons.push('fresh-older-than-prior');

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
  if (reasons.length > 0) return unknown(code, reasons, { priorDigest, freshDigest });

  const priorClosure = closureOf(prior, priorIdx, code);
  const freshClosure = closureOf(fresh, freshIdx, code);
  const freshNow = Date.parse(fresh.now);
  for (const dup of freshClosure.duplicates) reasons.push(`duplicate-row:${dup}`);
  for (const u of freshClosure.unresolved) reasons.push(`unknown-dependency:${u.from}>${u.token}`);
  for (const member of freshClosure.members) {
    if (freshClosure.duplicates.has(member)) continue;
    const row = freshIdx.get(member)[0];
    if (!isString(row.state) || row.id === undefined || row.id === null || row.id === '') {
      reasons.push(`malformed-row:${member}`);
    }
    if (row.state === 'Done' || row.state === 'Review') continue;
    const lease = instant(row.claimedUntil);
    if (lease !== null && lease.startsWith('invalid:')) reasons.push(`malformed-lease:${member}`);
    else if (lease !== null && Date.parse(lease) <= freshNow) reasons.push(`attempt-expired:${member}`);
  }

  const allCodes = new Set([...priorClosure.members, ...freshClosure.members]);
  const rows = rowsDelta(prior, priorIdx, fresh, freshIdx, allCodes, code);

  if (recheck !== undefined) {
    const recheckIdx = indexRows(recheck);
    const recheckClosure = closureOf(recheck, recheckIdx, code);
    const scope = new Set([...freshClosure.members, ...recheckClosure.members]);
    const moved = rowsDelta(fresh, freshIdx, recheck, recheckIdx, scope, code);
    for (const m of moved) reasons.push(`changed-during-preflight:${m.code}`);
  }

  const phaseChanged = (prior.phase ?? 'dispatch') !== (fresh.phase ?? 'dispatch');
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
    return unknown(code, reasons, { priorDigest, freshDigest, rows, newHardCycles, closure, eligibility });
  }
  const changed = rows.length > 0 || newHardCycles.length > 0 || eligibility.changed || phaseChanged;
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
  };
}

const show = (v) => (v && typeof v === 'object' ? `${v.sha256.slice(0, 8)}/${v.length}` : String(v));

/** One compact line per changed row, for a log or a King note. Deterministic. */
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
  return lines.join('\n');
}
