/**
 * PEWORK-273 (ARCH-12-D01): a deterministic, read-only dispatch-eligibility validator for King work items.
 *
 * WHY. The King claim RPC checks that a card is Proposed, not that its dependencies are met, and the raw
 * `dependencies` column mixes real prerequisites with design links, verification links and decision links. A
 * hard cycle (the 250-256 cluster is one) can therefore never be dispatched, and a card whose "dependency" is a
 * free-text or foreign id can look ready. This module takes a SNAPSHOT of rows plus an explicit edge
 * classification and reports, for every row, whether it may be dispatched and exactly why not. It never reads
 * or writes a database, never mutates a status, an edge or a sequence, and never infers completion from prose.
 *
 * INPUT (plain JSON, so it can be produced by one read-only SELECT and replayed from a file):
 *   {
 *     version?: string,                 // free label for the snapshot
 *     now: string,                      // ISO time: the only clock; the module reads none
 *     phase?: 'dispatch' | 'closure',   // dispatch (default): hard + decision edges gate; closure adds verification
 *     rows: [{ code, id, state, ownerAgentId?, attempt?, claimedUntil?, evidence?, evidenceComplete?, dependencies: string[] }],
 *     classification?: { 'FROM>TO': 'hard' | 'related' | 'decision' | 'verification' },   // default hard
 *     partialReceipts?: [{ code, slice, acceptedBy: string[] }],   // an explicit, slice-matched partial completion
 *     knownShas?: string[]              // commits known to be on the canonical branch, to spot stale receipts
 *   }
 *
 * RULES (each is a stable reason code on the row):
 *  - Only `Proposed` rows are ever dispatchable. `Done`, `Review` (Review is NOT Done), claimed, in-progress and
 *    expired-claim rows are reported with their own lane and reason; an expired claim is never stolen here.
 *  - A `Proposed` row that already carries landed-looking evidence (a commit id) is the RECONCILIATION lane: it
 *    is reported, not dispatched. With `knownShas`, a receipt that is not on the canonical branch is also flagged.
 *    Any 9-40 character hex word counts, an all-digit CI run id included: a false positive only keeps a row out of
 *    dispatch (fails closed), which is the safe direction. Hex words are matched in either case and compared in lower
 *    case. One closed exception (PEWORK-405): evidence that is, as a whole, a known source-only planning record
 *    (links to the known repositories' `blob/<40 hex>/<path>` plus the fixed planning phrases, see
 *    `isSourceOnlyRecord`) names the source a card was planned against, not a delivery, so its commit does not count.
 *    The exception needs the row's `evidenceComplete: true`, which the snapshot query sets only for evidence it sent
 *    whole; a row that says `false` (a window of a longer text) or says nothing is held exactly as before and gets the
 *    reason `source-only-record-not-trusted:evidence-truncated` or `...-unknown`. Mixed, extended or unrecognized
 *    evidence is held exactly as before.
 *    Fail-closed holds only for that false-positive direction. A miss is NOT closed: a commit named by an abbreviation
 *    shorter than 9 characters (git's default is 7) or as a 41+ character hex run is not seen, and such a row stays in
 *    the dispatch lane. The evidence test is a guard against offering landed work again, not proof that a Proposed row
 *    is undelivered; widening it changes which cards are parked (the test "the evidence test sees hex words of 9 to 40
 *    characters in either case" pins today's range).
 *  - Only `hard` edges order and gate. A `decision` edge must be Done before dispatch; a `verification` edge only
 *    gates the closure phase; `related` never gates. Unclassified edges are `hard`: unknown stays strict.
 *  - A dependency token that is not exactly the code of exactly one row is UNKNOWN and blocks: it may be a code
 *    that does not exist, a decision id (PEDEC-), a bare number that could be a Notion number or a PEWORK number,
 *    or a foreign `source:id`. Unknown is never read as satisfied and never guessed by case or whitespace.
 *  - PEWORK-2222: a row with dependencies is blocked unless it carries `publicationBlockers: []`, the verdict of the
 *    database predicate `public.dependency_publication_blockers` that also guards the claim. Done, Review or a partial
 *    receipt alone never release it. With a clean verdict a Review or Ready for publication prerequisite and a PEDEC
 *    token count as satisfied. This module does not re-derive the verdict.
 *  - A hard dependency that is not Done blocks, unless an explicit partial receipt names that dependency, a
 *    non-blank slice, and this very row in `acceptedBy`. A receipt never excuses a prerequisite with an identity defect.
 *  - A row in a hard cycle (a strongly connected component of more than one row, or a self-loop) is blocked.
 *  - Identity defects are reported on the row that has them. A duplicated CODE removes the row from the graph (it is
 *    not a dependency target at all, so the token is unknown). A duplicated or missing row ID keeps the row in the
 *    graph, but neither its `Done` nor a partial receipt for it is trusted: a dependent satisfied only by it is blocked with
 *    `unusable-dependency:<code>:<defects>`, never silently released.
 *
 * OUTPUT is fully deterministic: rows sorted by code (prefix, then number), every list sorted, no timestamps of
 * its own, and a sha256 digest of the canonical input so a result can be tied to the snapshot it came from. That `digest`
 * identifies the SNAPSHOT only: the same snapshot can be eligible or held depending on the caller's trusted fingerprints.
 * `decision.digest` identifies the DECISION (snapshot, phase, trusted fingerprints and result); see `decisionReceipt`.
 * `proposedEdgeDeltas` only PROPOSES a classification that breaks every hard cycle (the back edges by code order,
 * demoted to `related`) and checks the result is acyclic; applying it needs owner approval and is not done here.
 */
import { createHash } from 'node:crypto';
import { csvCell } from './csv-cell.mjs';

export const EDGE_KINDS = Object.freeze(['hard', 'related', 'decision', 'verification']);
export const LANES = Object.freeze(['dispatch', 'blocked', 'reconciliation', 'claimed', 'review', 'done', 'other']);

const SHA = /\b[0-9a-f]{9,40}\b/gi;
// Whole UUIDs (chat ids) are removed before commit-like words are read: their 12-hex tail would match SHA.
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/**
 * PEWORK-405: the evidence of a card that was only PLANNED against a source file names that file by an immutable link,
 * `https://github.com/<repo>/blob/<40 hex>/<path>[#Lnn[-Lnn]]`, and says nothing was implemented or run. The commit in
 * such a link is the version of the file that was read, not a delivery, so it must not hold a clean card back.
 *
 * Recognition is WHOLE-RECORD and closed, never a per-URL exemption: the entire evidence text (whitespace collapsed)
 * has to be one of the known shapes below, built from nothing but links to the two known repositories and the fixed
 * planning phrases. Anything else, however small (another sentence, a second commit, a numeric run id, a link to
 * another repository, a query string, a `..` segment, a claim that something was implemented or tested), is not
 * recognized and every 9-40 character hex word in it counts as before, so it is held in the reconciliation lane.
 *
 *   Exact source <link>[ ; <link>]... ; static source reasoning[ and executed arithmetic counterexample]; <tail>[.]
 *     <tail> = "no test execution in this planning pass" | "actual focused source tests required"
 *   <link>[ ; <link>]...                                  (a bare source pin that says nothing else)
 */
const SOURCE_LINK =
  String.raw`https://github\.com/(?:Bohdanus/ph|drguz69/lightshopy\.com)/blob/[0-9a-f]{40}/` +
  String.raw`(?:(?!\.{1,2}(?![A-Za-z0-9_.@+-]))[A-Za-z0-9_.@+-]+/)*` +
  String.raw`(?!\.{1,2}(?![A-Za-z0-9_.@+-]))[A-Za-z0-9_.@+-]+` +
  String.raw`(?:#L[1-9][0-9]{0,6}(?:-L[1-9][0-9]{0,6})?)?`;
const SOURCE_LINKS = `${SOURCE_LINK}(?: ; ${SOURCE_LINK})*`;
const SOURCE_ONLY_RECORD = new RegExp(
  `^(?:Exact source ${SOURCE_LINKS} ; static source reasoning(?: and executed arithmetic counterexample)?; ` +
    `(?:no test execution in this planning pass|actual focused source tests required)\\.?|${SOURCE_LINKS})$`
);
/** A record this long is never a planning pin; refusing it early also bounds the work of the pattern. */
const MAX_SOURCE_RECORD_CHARS = 2000;

/** Whether the whole of `text` is a recognized source-only planning record (see above). Non-strings are not. */
export function isSourceOnlyRecord(text) {
  if (typeof text !== 'string' || text.length > MAX_SOURCE_RECORD_CHARS) return false;
  return SOURCE_ONLY_RECORD.test(text.replace(/\s+/g, ' ').trim());
}

/** Order codes by prefix text, then by the number after the last '-' (PEWORK-9 before PEWORK-10). */
export function compareCodes(a, b) {
  const split = (code) => {
    const m = /^(.*?)(\d+)$/.exec(code);
    return m ? [m[1], Number(m[2])] : [code, -1];
  };
  const [pa, na] = split(a);
  const [pb, nb] = split(b);
  if (pa !== pb) return pa < pb ? -1 : 1;
  if (na !== nb) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
}

const isNonEmptyString = (v) => typeof v === 'string' && v.length > 0;
const DECISION_CODE = /^PEDEC-[1-9][0-9]*$/;
const PUBLISHABLE_STATES = ['Review', 'Ready for publication'];
// Whitespace and zero-width characters (which String.prototype.trim does not remove) make text that says nothing.
const isBlankText = (v) => v.replace(/[\s\u200B-\u200D\u2060\uFEFF]/gu, '') === '';
// A row id is a non-blank string or a finite number. Anything else (an array or object would be coerced to text by
// String(), and could collide with a real id) is a malformed identity.
const isScalarId = (v) => (typeof v === 'string' ? !isBlankText(v) : typeof v === 'number' && Number.isFinite(v));

/** Code-unit order, the same on every host. `localeCompare` follows the process locale, so it must not decide an order. */
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function fail(message) {
  throw new TypeError(`dispatch-validator: ${message}`);
}

function validateShape(snapshot) {
  if (typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot)) fail('snapshot must be an object');
  if (!isNonEmptyString(snapshot.now) || Number.isNaN(Date.parse(snapshot.now))) fail('now must be an ISO time string');
  if (!Array.isArray(snapshot.rows)) fail('rows must be an array');
  if (snapshot.phase !== undefined && snapshot.phase !== 'dispatch' && snapshot.phase !== 'closure')
    fail('phase must be dispatch or closure');
  for (const [i, row] of snapshot.rows.entries()) {
    if (typeof row !== 'object' || row === null) fail(`rows[${i}] must be an object`);
    if (!Array.isArray(row.dependencies)) fail(`rows[${i}].dependencies must be an array`);
  }
}

/**
 * The only reading of a dependency list that is safe to trust: the exact string tokens, in a deterministic order,
 * and a separate list of what is NOT a string. A dependency that is not a string (a number, null, an array, an
 * object, a hole in a sparse array) is never converted to text: `String(['PEWORK-123'])` is `PEWORK-123`, so a
 * coercion would let a malformed value satisfy, or hide behind, the legitimate dependency it spells.
 */
function readDependencies(dependencies) {
  const tokens = [];
  const malformed = [];
  for (let i = 0; i < dependencies.length; i += 1) {
    const token = i in dependencies ? dependencies[i] : undefined;
    if (typeof token === 'string') tokens.push(token);
    else malformed.push(token);
  }
  return { tokens: [...new Set(tokens)].sort(compareCodes), malformed };
}

/** A short, stable name for the kind of a malformed token. It never contains the token's own text and never throws. */
function malformedKind(token) {
  try {
    if (token === null) return 'null';
    if (Array.isArray(token)) return 'array';
    return typeof token;
  } catch {
    return 'unreadable'; // a revoked Proxy throws even from Array.isArray
  }
}

const CANONICAL_DEPTH = 32;

/**
 * The text of an object that keeps its state outside its own enumerable keys, or null for any other object. A Date, a
 * Map, a Set, a boxed primitive, a RegExp and an Error all have NO own enumerable keys, so a reading that stopped at
 * the keys would print each of them as `{}` and give two different ones the same text. Map entries and Set members
 * are sorted by their own text, so insertion order is not part of the value.
 */
function canonicalBuiltin(value, depth, seen) {
  const text = (v) => canonicalText(v, depth + 1, seen);
  if (value instanceof Date) return `#date(${text(value.getTime())})`;
  if (value instanceof Map)
    return `#map(${[...value]
      .map(([k, v]) => `${text(k)}=>${text(v)}`)
      .sort()
      .join(',')})`;
  if (value instanceof Set) return `#set(${[...value].map(text).sort().join(',')})`;
  if (value instanceof Number) return `#number-object(${text(value.valueOf())})`;
  if (value instanceof Boolean) return `#boolean-object(${text(value.valueOf())})`;
  if (value instanceof String) return `#string-object(${text(value.valueOf())})`;
  if (value instanceof RegExp) return `#regexp(${JSON.stringify(value.source)},${JSON.stringify(value.flags)})`;
  if (value instanceof Error) return `#error(${JSON.stringify(value.name)},${JSON.stringify(value.message)})`;
  return null;
}

/**
 * A canonical, total text for any value, so two different malformed tokens give two different digests and the same
 * token always gives the same one. Object keys are sorted, numbers keep their sign of zero and their NaN/Infinity,
 * and every value JSON cannot show is tagged with its kind: a Date, Map, Set, boxed primitive, RegExp or Error by its
 * own state, any other non-plain object by its constructor name. A plain object or array prints exactly as it always
 * did, so no digest recorded for plain JSON moves. It never throws: a getter, a Proxy trap or a cycle ends in a marker
 * instead.
 */
function canonicalText(value, depth = 0, seen = new Set()) {
  try {
    if (value === null) return 'null';
    switch (typeof value) {
      case 'string':
        return JSON.stringify(value);
      case 'boolean':
        return String(value);
      case 'number':
        return Object.is(value, -0) ? '-0' : Number.isFinite(value) ? String(value) : `#${String(value)}`;
      case 'bigint':
        return `#${value.toString()}n`;
      case 'undefined':
        return '#undefined';
      case 'symbol':
        return `#symbol(${JSON.stringify(value.description ?? null)})`;
      case 'function':
        return `#function(${JSON.stringify(value.name)})`;
      default:
        break;
    }
    if (seen.has(value)) return '#cycle';
    if (depth >= CANONICAL_DEPTH) return '#deep';
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        const parts = [];
        for (let i = 0; i < value.length; i += 1)
          parts.push(i in value ? canonicalText(value[i], depth + 1, seen) : '#hole');
        return `[${parts.join(',')}]`;
      }
      const builtin = canonicalBuiltin(value, depth, seen);
      if (builtin !== null) return builtin;
      const keys = Object.keys(value).sort();
      const body = `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalText(value[k], depth + 1, seen)}`).join(',')}}`;
      // Plain means the prototype is null or a root object (`Object.prototype` of ANY realm: a structuredClone or a
      // vm context makes objects whose prototype is not this realm's), so a plain object never changes its text.
      const prototype = Object.getPrototypeOf(value);
      if (prototype === null || Object.getPrototypeOf(prototype) === null) return body;
      return `#${JSON.stringify(typeof prototype.constructor === 'function' ? prototype.constructor.name : null)}${body}`;
    } finally {
      seen.delete(value);
    }
  } catch {
    return '#unreadable';
  }
}

/**
 * A malformed token as it enters the digest: tagged, so it can never collide with a string token, and carrying its
 * canonical text, so two different malformed lists give two different digests.
 */
function digestForm(token) {
  return { malformedDependency: malformedKind(token), json: canonicalText(token) };
}

// Include even malformed receipt values in the digest and preflight comparison.
export function dispositionFingerprint(value) {
  return value === undefined ? null : createHash('sha256').update(canonicalText(value)).digest('hex');
}

/**
 * The snapshot producer must verify the event and the referenced disposition against King, including the
 * event's attempt and the authority/content of the message. This pure validator cannot authenticate a
 * snapshot. A release event by itself does not establish that a previous candidate was reconciled.
 */
function priorAttemptReason(row, verifiedDispositionFingerprints) {
  if (!Number.isSafeInteger(row.attempt) || row.attempt < 0) return 'prior-attempt:invalid-attempt';
  if (row.attempt === 0) {
    return row.priorAttemptDisposition === undefined || row.priorAttemptDisposition === null
      ? null
      : 'prior-attempt:unexpected-disposition';
  }
  const d = row.priorAttemptDisposition;
  if (!d || typeof d !== 'object' || Array.isArray(d)) return 'prior-attempt:disposition-missing';
  if (d.kind === 'candidate-preserved') return 'prior-attempt:candidate-preserved';
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const valid =
    d.source === 'king-work-item-event' &&
    d.code === row.code &&
    (typeof d.workItemId === 'string' || Number.isSafeInteger(d.workItemId)) &&
    d.workItemId === row.id &&
    d.workItemId !== undefined &&
    d.workItemId !== null &&
    d.attempt === row.attempt &&
    ['released', 'continuation-authorized'].includes(d.kind) &&
    Number.isSafeInteger(d.eventId) &&
    d.eventId > 0 &&
    d.event === 'state_change' &&
    ['Claimed', 'In progress'].includes(d.fromState) &&
    d.toState === 'Proposed' &&
    d.toOwner === null &&
    typeof d.fromOwner === 'string' &&
    uuid.test(d.fromOwner) &&
    d.actorAgentId === d.fromOwner &&
    typeof d.dispositionRef === 'string' &&
    /^PEMSG-[1-9][0-9]*$/.test(d.dispositionRef);
  if (!valid || !verifiedDispositionFingerprints.has(dispositionFingerprint(d))) {
    return 'prior-attempt:disposition-unverified';
  }
  return null;
}

/**
 * The dependency list as it enters the digest. A list of only strings is exactly what it always was (the strings,
 * duplicates kept, sorted), so every digest already recorded for a well-formed snapshot is unchanged. Malformed
 * tokens follow the strings as tagged objects, so a malformed list can never share a digest with a clean one.
 */
function digestDependencies(dependencies) {
  const strings = [];
  const malformed = [];
  for (let i = 0; i < dependencies.length; i += 1) {
    const token = i in dependencies ? dependencies[i] : undefined;
    if (typeof token === 'string') strings.push(token);
    else malformed.push(digestForm(token));
  }
  malformed.sort((a, b) => {
    const left = `${a.malformedDependency}:${a.json}`;
    const right = `${b.malformedDependency}:${b.json}`;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return [...strings.sort(), ...malformed];
}

/** sha256 over the canonical form of everything that can change a result. */
export function snapshotDigest(snapshot) {
  const canonical = {
    version: snapshot.version ?? null,
    now: snapshot.now,
    phase: snapshot.phase ?? 'dispatch',
    rows: [...snapshot.rows]
      .map((r) => ({
        code: r.code ?? null,
        id: r.id ?? null,
        state: r.state ?? null,
        ownerAgentId: r.ownerAgentId ?? null,
        attempt: r.attempt ?? null,
        claimedUntil: r.claimedUntil ?? null,
        evidence: r.evidence ?? null,
        // Only when the snapshot says it: a snapshot without the field keeps the digest it always had.
        ...(r.evidenceComplete === undefined ? {} : { evidenceComplete: r.evidenceComplete }),
        ...(r.publicationBlockers === undefined ? {} : { publicationBlockers: r.publicationBlockers }),
        ...(r.priorAttemptDisposition === undefined
          ? {}
          : { priorAttemptDisposition: dispositionFingerprint(r.priorAttemptDisposition) }),
        dependencies: digestDependencies(r.dependencies),
      }))
      .sort((a, b) => compareCodes(String(a.code), String(b.code)) || compareText(String(a.id), String(b.id))),
    classification: Object.fromEntries(
      Object.entries(snapshot.classification ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))
    ),
    partialReceipts: [...(snapshot.partialReceipts ?? [])]
      .map((p) => ({ code: p.code, slice: p.slice, acceptedBy: [...(p.acceptedBy ?? [])].sort() }))
      .sort((a, b) => compareCodes(String(a.code), String(b.code)) || compareText(String(a.slice), String(b.slice))),
    knownShas: [...(snapshot.knownShas ?? [])].sort(),
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export const DECISION_VERSION = 'dispatch-decision/1';
const FINGERPRINT = /^[0-9a-f]{64}$/;

/**
 * A private copy of the caller's trusted fingerprints, or an empty set for anything that is not a Set. Entries that are
 * not a sha256 in lower-case hex can never match a disposition, so they are dropped and do not make two contexts differ.
 */
export function trustedFingerprints(value) {
  return new Set(value instanceof Set ? [...value].filter((f) => typeof f === 'string' && FINGERPRINT.test(f)) : []);
}

/**
 * What a verdict was made from and what it was. `verifiedDispositionFingerprints` is the WHOLE effective trusted set, sorted,
 * not only the entries this snapshot used, so any change of trust gives another decision digest. It is a record of what the
 * caller trusted, not a proof: feeding it back as trust without verifying again is a mistake.
 */
function decisionReceipt(snapshotSha, phase, verified, result) {
  const sha = (value) => createHash('sha256').update(canonicalText(value)).digest('hex');
  const receipt = {
    version: DECISION_VERSION,
    snapshotDigest: snapshotSha,
    phase,
    verifiedDispositionFingerprints: [...verified].sort(),
    resultDigest: sha(result),
  };
  return { ...receipt, digest: sha(receipt) };
}

/**
 * Strongly connected components by an iterative Tarjan (no recursion, so a 100k-long chain cannot overflow the
 * stack). `nodes` is a sorted array of ids; `edges` maps id -> sorted array of ids. Returns components in
 * reverse topological order of the condensation (a component's dependencies come first), each sorted.
 */
export function stronglyConnectedComponents(nodes, edges) {
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const components = [];
  let counter = 0;
  for (const root of nodes) {
    if (index.has(root)) continue;
    const work = [[root, 0]];
    index.set(root, counter);
    low.set(root, counter);
    counter += 1;
    stack.push(root);
    onStack.add(root);
    while (work.length > 0) {
      const frame = work[work.length - 1];
      const [node, next] = frame;
      const out = edges.get(node) ?? [];
      if (next < out.length) {
        frame[1] += 1;
        const to = out[next];
        if (!index.has(to)) {
          index.set(to, counter);
          low.set(to, counter);
          counter += 1;
          stack.push(to);
          onStack.add(to);
          work.push([to, 0]);
        } else if (onStack.has(to)) {
          low.set(node, Math.min(low.get(node), index.get(to)));
        }
      } else {
        if (low.get(node) === index.get(node)) {
          const component = [];
          let popped;
          do {
            popped = stack.pop();
            onStack.delete(popped);
            component.push(popped);
          } while (popped !== node);
          components.push(component.sort(compareCodes));
        }
        work.pop();
        if (work.length > 0) {
          const parent = work[work.length - 1][0];
          low.set(parent, Math.min(low.get(parent), low.get(node)));
        }
      }
    }
  }
  return components;
}

const edgeKey = (from, to) => `${from}>${to}`;

function classifyToken(token) {
  if (typeof token !== 'string' || token.length === 0) return 'malformed-token';
  if (token !== token.trim()) return 'malformed-token';
  if (/^\d+$/.test(token)) return 'ambiguous-number';
  if (/^PEDEC-\d+$/.test(token)) return 'decision-id';
  if (token.includes(':')) return 'foreign-namespace';
  return 'unknown-code';
}

function cyclicComponents(components, edges) {
  return components.filter((c) => c.length > 1 || (edges.get(c[0]) ?? []).includes(c[0]));
}

function graphOf(codes, edgeList, keep) {
  const edges = new Map(codes.map((c) => [c, []]));
  for (const e of edgeList) if (keep(e)) edges.get(e.from).push(e.to);
  for (const list of edges.values()) list.sort(compareCodes);
  return edges;
}

/**
 * Whether the hard graph has no cycle once the edges whose `from>to` key is in `demoted` stop being hard. Exported so the
 * check itself can be tested: with deltas chosen by code order it is true by construction, and a check that is true
 * for every input would go unnoticed.
 */
export function hardGraphAcyclicWithout(codes, edgeList, demoted) {
  const after = graphOf(codes, edgeList, (e) => e.kind === 'hard' && !demoted.has(edgeKey(e.from, e.to)));
  return cyclicComponents(stronglyConnectedComponents(codes, after), after).length === 0;
}

/** The typed edge deltas that would make the hard graph acyclic: hard edges that point to a later code, inside a cycle. */
function proposeDeltas(codes, edgeList, hardCycles) {
  const inCycle = new Map();
  hardCycles.forEach((members, i) => members.forEach((m) => inCycle.set(m, i)));
  const deltas = [];
  for (const e of edgeList) {
    if (e.kind !== 'hard' || !inCycle.has(e.from) || inCycle.get(e.from) !== inCycle.get(e.to)) continue;
    if (e.from === e.to || compareCodes(e.to, e.from) > 0) {
      deltas.push({
        from: e.from,
        to: e.to,
        was: 'hard',
        proposed: 'related',
        basis: e.from === e.to ? 'self-loop' : 'back-edge-by-code-order',
        needsOwnerApproval: true,
      });
    }
  }
  deltas.sort((a, b) => compareCodes(a.from, b.from) || compareCodes(a.to, b.to));
  const demoted = new Set(deltas.map((d) => edgeKey(d.from, d.to)));
  return { deltas, hardAcyclicAfterDeltas: hardGraphAcyclicWithout(codes, edgeList, demoted) };
}

/** Validate a snapshot; see the file header. Pure: the same input always gives the same output. */
export function validateDispatch(snapshot, { verifiedDispositionFingerprints } = {}) {
  validateShape(snapshot);
  const verified = trustedFingerprints(verifiedDispositionFingerprints);
  const now = Date.parse(snapshot.now);
  const phase = snapshot.phase ?? 'dispatch';
  const classification = snapshot.classification ?? {};
  const receipts = snapshot.partialReceipts ?? [];
  const knownShas = snapshot.knownShas ? new Set(snapshot.knownShas) : null;

  // Identity: duplicate codes and row ids are reported on every row that shares them. A duplicate code makes the row
  // unusable (it leaves the graph); a duplicate or missing id keeps it, but its Done never satisfies a dependent.
  const byCode = new Map();
  const byId = new Map();
  const rowDefects = new Map();
  const defect = (row, reason) => {
    const key = row;
    if (!rowDefects.has(key)) rowDefects.set(key, new Set());
    rowDefects.get(key).add(reason);
  };
  for (const row of snapshot.rows) {
    if (!isNonEmptyString(row.code)) defect(row, 'malformed-row:code');
    else byCode.set(row.code, [...(byCode.get(row.code) ?? []), row]);
    if (!isScalarId(row.id)) defect(row, 'malformed-row:id');
    else byId.set(String(row.id), [...(byId.get(String(row.id)) ?? []), row]);
    if (!isNonEmptyString(row.state)) defect(row, 'malformed-row:state');
  }
  for (const rows of byCode.values()) if (rows.length > 1) rows.forEach((r) => defect(r, 'duplicate-code'));
  for (const rows of byId.values()) if (rows.length > 1) rows.forEach((r) => defect(r, 'duplicate-row-id'));

  const usable = [...byCode.entries()].filter(([, rows]) => rows.length === 1).map(([code, rows]) => [code, rows[0]]);
  const rowOf = new Map(usable);
  const codes = usable.map(([code]) => code).sort(compareCodes);

  // Edges: every dependency token of every usable row, resolved exactly or reported as unknown.
  const edgeList = [];
  const unknownEdges = [];
  const edgeKindProblems = [];
  const malformedByCode = new Map();
  for (const code of codes) {
    const { tokens, malformed } = readDependencies(rowOf.get(code).dependencies);
    if (malformed.length > 0) malformedByCode.set(code, [...new Set(malformed.map(malformedKind))].sort());
    for (const token of tokens) {
      const rawKind = classification[edgeKey(code, token)];
      if (rawKind !== undefined && !EDGE_KINDS.includes(rawKind))
        edgeKindProblems.push({ from: code, to: token, kind: rawKind });
      const kind = EDGE_KINDS.includes(rawKind) ? rawKind : 'hard'; // an invalid kind fails closed to hard
      if (rowOf.has(token)) edgeList.push({ from: code, to: token, kind });
      else unknownEdges.push({ from: code, to: token, kind, why: classifyToken(token) });
    }
  }
  unknownEdges.sort((a, b) => compareCodes(a.from, b.from) || compareCodes(a.to, b.to));
  edgeKindProblems.sort((a, b) => compareCodes(a.from, b.from) || compareCodes(a.to, b.to));

  const literal = graphOf(codes, edgeList, () => true);
  const hard = graphOf(codes, edgeList, (e) => e.kind === 'hard');
  const literalComponents = stronglyConnectedComponents(codes, literal);
  const hardComponents = stronglyConnectedComponents(codes, hard);
  const literalCycles = cyclicComponents(literalComponents, literal);
  const hardCycles = cyclicComponents(hardComponents, hard);
  const cycleOf = new Map();
  hardCycles.forEach((members) => members.forEach((m) => cycleOf.set(m, members)));
  const order = hardComponents.flat();

  // The lowest slice of the receipts that apply, so the note does not depend on the order of the receipts.
  const receiptSliceFor = (dep, dependent) =>
    receipts
      .filter(
        (p) =>
          p.code === dep &&
          typeof p.slice === 'string' &&
          !isBlankText(p.slice) &&
          Array.isArray(p.acceptedBy) &&
          p.acceptedBy.includes(dependent)
      )
      .map((p) => p.slice)
      .sort()[0];

  const rows = codes.map((code) => {
    const row = rowOf.get(code);
    const reasons = [...(rowDefects.get(row) ?? [])];
    const notes = [];
    let lane;
    const state = row.state;
    const claimedUntil = row.claimedUntil ? Date.parse(row.claimedUntil) : null;
    if (state === 'Done') {
      lane = 'done';
      reasons.push('already-done');
    } else if (state === 'Review') {
      lane = 'review';
      reasons.push('review-is-not-done');
    } else if (state !== 'Proposed') {
      lane = state === 'Claimed' || state === 'In progress' ? 'claimed' : 'other';
      reasons.push(`state-${String(state).toLowerCase().replace(/\s+/g, '-')}`);
    } else if (claimedUntil !== null && Number.isNaN(claimedUntil)) {
      lane = 'claimed';
      reasons.push('malformed-claimed-until');
    } else if (claimedUntil !== null && claimedUntil > now) {
      lane = 'claimed';
      reasons.push('claimed-lease-active');
    } else if (claimedUntil !== null) {
      lane = 'claimed';
      reasons.push('claim-expired-do-not-steal');
    } else if (row.ownerAgentId) {
      lane = 'claimed';
      reasons.push('owned-without-lease');
    } else {
      lane = 'dispatch';
    }

    if (state === 'Proposed' && lane === 'dispatch') {
      const priorReason = priorAttemptReason(row, verified);
      if (priorReason) {
        lane = 'reconciliation';
        reasons.push(priorReason);
      }
      const evidence = String(row.evidence ?? '');
      // The source-only exception is granted only to evidence the snapshot says it carries WHOLE (PEWORK-405): a
      // window of a longer text, or a row that does not say, is never trusted to be a planning record.
      const completeness =
        row.evidenceComplete === true ? 'complete' : row.evidenceComplete === false ? 'truncated' : 'unknown';
      const sourceOnly = isSourceOnlyRecord(evidence);
      const trusted = sourceOnly && completeness === 'complete';
      // Hex words are compared in lower case: git prints them so, and a receipt typed in capitals is still a receipt.
      const receiptsFound = trusted
        ? []
        : [...evidence.replace(UUID, ' ').matchAll(SHA)].map((m) => m[0].toLowerCase());
      if (receiptsFound.length > 0) {
        lane = 'reconciliation';
        reasons.push('proposed-with-landed-evidence');
        if (sourceOnly && !trusted) reasons.push(`source-only-record-not-trusted:evidence-${completeness}`);
        if (knownShas) {
          const unknown = [...new Set(receiptsFound)].filter(
            (s) => ![...knownShas].some((k) => k.startsWith(s) || s.startsWith(k))
          );
          if (unknown.length > 0) reasons.push(`stale-evidence-sha-not-on-canonical:${unknown.sort().join(',')}`);
        }
      }
    }

    // A malformed dependency blocks whatever its classification could say: it has no code to classify, and it is
    // reported on any state so a snapshot with such a row is never mistaken for a clean one.
    for (const kind of malformedByCode.get(code) ?? []) reasons.push(`malformed-dependency:${kind}`);

    if (state === 'Proposed') {
      // The database predicate gates every dependency, whatever its classification, and so does the claim.
      const verdict = row.publicationBlockers;
      const needsProof = row.dependencies.length > 0;
      const proven = needsProof && Array.isArray(verdict) && verdict.length === 0;
      if (needsProof && !Array.isArray(verdict)) reasons.push('publication-unverified');
      else if (needsProof) for (const blocker of verdict) reasons.push(`unpublished:${String(blocker)}`);
      for (const u of unknownEdges.filter((e) => e.from === code)) {
        if (u.kind === 'related') continue;
        if (proven && DECISION_CODE.test(u.to)) continue;
        if (u.kind === 'verification' && phase === 'dispatch') continue;
        reasons.push(`unknown-dependency:${u.to}:${u.why}`);
      }
      for (const e of edgeList.filter((x) => x.from === code)) {
        const dep = rowOf.get(e.to);
        const done = dep.state === 'Done' || (proven && PUBLISHABLE_STATES.includes(dep.state));
        if (e.kind === 'related') continue;
        if (e.kind === 'verification' && phase === 'dispatch') continue;
        // A row whose own identity is defective (a shared or missing row id) satisfies nothing, by Done or by a receipt.
        const identity = [...(rowDefects.get(dep) ?? [])].sort();
        const unusable = `unusable-dependency:${e.to}:${identity.join('+')}`;
        if (done) {
          if (identity.length > 0) reasons.push(unusable);
          continue;
        }
        if (e.kind === 'decision') {
          reasons.push(`unresolved-decision:${e.to}(${dep.state})`);
          continue;
        }
        if (e.kind === 'verification') {
          reasons.push(`unverified:${e.to}(${dep.state})`);
          continue;
        }
        const slice = receiptSliceFor(e.to, code);
        if (slice !== undefined && identity.length > 0) reasons.push(unusable);
        else if (slice !== undefined) notes.push(`partial-receipt-accepted:${e.to}:${slice}`);
        else reasons.push(`unmet-hard-dependency:${e.to}(${dep.state})`);
      }
      if (cycleOf.has(code)) reasons.push(`hard-cycle:${cycleOf.get(code).join(',')}`);
    }

    const blocking = reasons.filter((r) => !['already-done', 'review-is-not-done'].includes(r));
    const eligible = state === 'Proposed' && lane === 'dispatch' && blocking.length === 0;
    if (state === 'Proposed' && lane === 'dispatch' && !eligible) lane = 'blocked';
    return {
      code,
      id: row.id ?? null,
      state,
      lane,
      eligible,
      reasons: [...new Set(reasons)].sort(),
      notes: notes.sort(),
    };
  });

  // Rows that could not be placed in the graph at all are still reported, so nothing is silently dropped.
  const unplaced = [];
  for (const [row, set] of rowDefects) {
    if (!isNonEmptyString(row.code) || byCode.get(row.code).length > 1) {
      unplaced.push({
        code: row.code ?? null,
        id: row.id ?? null,
        state: row.state ?? null,
        lane: 'blocked',
        eligible: false,
        reasons: [...set].sort(),
        notes: [],
      });
    }
  }
  unplaced.sort((a, b) => compareCodes(String(a.code), String(b.code)) || compareText(String(a.id), String(b.id)));

  const { deltas, hardAcyclicAfterDeltas } = proposeDeltas(codes, edgeList, hardCycles);
  const manifest = order.filter((c) => rows.find((r) => r.code === c)?.eligible);

  const digest = snapshotDigest(snapshot);
  const result = {
    counts: {
      rows: snapshot.rows.length,
      placed: rows.length,
      eligible: manifest.length,
      literalEdges: edgeList.length,
      hardEdges: edgeList.filter((e) => e.kind === 'hard').length,
      unknownEdges: unknownEdges.length,
    },
    literalCycles,
    hardCycles,
    unknownEdges,
    edgeKindProblems,
    rows: [...rows, ...unplaced],
    order,
    manifest,
    proposedEdgeDeltas: deltas,
    hardAcyclicAfterDeltas,
  };
  return {
    digest,
    decision: decisionReceipt(digest, phase, verified, result),
    version: snapshot.version ?? null,
    phase,
    ...result,
  };
}

/**
 * The answer for ONE card: eligible only when exactly one row carries the code and that row is eligible. A code
 * that is not in the snapshot is never eligible (`not-in-snapshot`, reason `unknown-code`); a duplicated code is
 * reported through the reasons of its rows. Pure: reads a finished report, nothing else.
 */
export function checkCode(report, code) {
  const matches = report.rows.filter((r) => r.code === code);
  if (matches.length === 0)
    return { code, eligible: false, lane: 'not-in-snapshot', reasons: ['unknown-code'], notes: [] };
  const reasons = [...new Set(matches.flatMap((r) => r.reasons))].sort();
  const notes = [...new Set(matches.flatMap((r) => r.notes))].sort();
  const eligible = matches.length === 1 && matches[0].eligible;
  return { code, eligible, lane: matches[0].lane, reasons, notes };
}

/** One line per row: code,id,state,lane,eligible,reasons (joined by ' | '). Deterministic. */
export function reportToCsv(report) {
  const lines = ['code,id,state,lane,eligible,reasons'];
  for (const r of report.rows) {
    lines.push([r.code, r.id, r.state, r.lane, r.eligible, r.reasons.join(' | ')].map(csvCell).join(','));
  }
  return `${lines.join('\n')}\n`;
}
