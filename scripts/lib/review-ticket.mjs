/**
 * Optional legacy evaluator for the 13 Dec 2026 fixed review rule: a ticket is ELIGIBLE only with at least four qualifying
 * free verdicts and one qualifying paid verdict, from distinct independent sessions, all bound to the same pinned candidate,
 * with every material concern resolved. This is used by the explicit ticket-status CLI only; it is not current review policy
 * and is not wired into the packet controller, receipt publisher, CI, hooks, or protected landing. Eligible means only that
 * this historical review check is met; it is not Done and nothing here moves a ticket.
 *
 * Pure functions over the journal's packet table; the CLI's historical eligibility report does not determine publication.
 */

import { FREE_SLOTS, PAID_SLOT, findingHash, modelFamily } from './review-packet.mjs';

export const REQUIRED_FREE = 4;
export const REQUIRED_PAID = 1;
/** A resolved route must look free: ends in `:free` or `-free`. The pool's cost guard is the authority; this is the second lock. */
export const FREE_ROUTE = /(?::free|-free)$/i;
export const looksFree = (route) => FREE_ROUTE.test(String(route ?? '').trim());

const DONE = new Set(['ACCEPTED', 'PUBLISHED']);
/** Material unless the reviewer itself called it low: an unknown or missing severity never lets a finding slip through. */
const isMaterial = (finding) =>
  String(finding?.severity ?? '')
    .trim()
    .toLowerCase() !== 'low';
/** Findings by position (rulings refer to the index). A malformed entry counts as an unresolved material finding. */
const findingsOf = (p) =>
  Array.isArray(p.verdict?.findings)
    ? p.verdict.findings.map((f) =>
        f && typeof f === 'object' ? f : { severity: 'high', failure: 'malformed finding entry' }
      )
    : [];
const checksOf = (p) => (Array.isArray(p.verdict?.checks) ? p.verdict.checks.length : 0);
/** `Chat:UUID`, `chat:uuid `, the bare uuid and `session:uuid` are one identity. */
export const sessionKey = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/^(?:chat|session|agent):/, '');

/** Group slot packets by ticket review (the key without the slot). Packets without a slot are not ticket reviews. */
export function ticketsOf(packets) {
  const tickets = new Map();
  for (const p of packets.values()) {
    if (!p.slot || p.status === 'SUPERSEDED') continue;
    if (!tickets.has(p.ticketKey)) tickets.set(p.ticketKey, []);
    tickets.get(p.ticketKey).push(p);
  }
  return tickets;
}

/** What every counted verdict, free or paid, must be: an acceptance of the whole packet, bound to this packet. */
function judgeCommon(p, contributors) {
  if (!DONE.has(p.status) || !p.verdict) return `no accepted verdict (${p.status})`;
  const verdict = p.verdict.verdict;
  if (verdict !== 'PASS' && verdict !== 'CHANGES') return `${verdict} is not an acceptance`;
  const session = p.provenance?.session;
  if (!session) return 'no session provenance';
  if (contributors.length === 0)
    return "no contributor sessions recorded: the reviewer's independence cannot be checked";
  if (contributors.map(sessionKey).includes(sessionKey(session)))
    return 'the reviewer is a recorded contributor to the change (implementer reviewing own code)';
  if (p.verdict.digest !== p.digest) return 'verdict is not bound to this packet digest';
  if (p.verdict.truncated || (p.verdict.acceptedChunks ?? 0) < (p.verdict.chunks ?? 1))
    return 'review did not cover the whole packet (truncated or incomplete)';
  if (verdict === 'PASS' && checksOf(p) < 3) return 'PASS without three anchored checks';
  if (verdict === 'PASS' && findingsOf(p).length > 0) return 'PASS that carries findings';
  if (verdict === 'CHANGES' && findingsOf(p).length === 0) return 'CHANGES without a finding';
  return null;
}

/** Why one free slot does or does not count. */
function judgeFree(p, authors, contributors) {
  const common = judgeCommon(p, contributors);
  if (common) return { ok: false, why: common };
  const routes = p.verdict.resolvedRoutes?.length ? p.verdict.resolvedRoutes : [p.verdict.route ?? p.route];
  if (routes.some((r) => !looksFree(r)) || p.provenance.costClass !== 'free') {
    return { ok: false, why: 'route is not verified free (unknown price in a free slot)' };
  }
  const family = modelFamily(p.provenance.model ?? routes[0]);
  if (authors.some((a) => modelFamily(a) === family)) return { ok: false, why: 'reviewer is of the author family' };
  return { ok: true, why: null };
}

function judgePaid(p, contributors, candidate) {
  const common = judgeCommon(p, contributors);
  if (common) return { ok: false, why: common };
  const prov = p.provenance;
  if (prov.costClass !== 'paid') return { ok: false, why: 'paid slot without paid cost-class provenance' };
  if (looksFree(prov.model) || looksFree(prov.provider) || looksFree(p.verdict.route))
    return {
      ok: false,
      why: 'the paid slot was filled by a model that looks free (a free model cannot be the paid slot)',
    };
  if (prov.candidate !== candidate) return { ok: false, why: 'paid review is not bound to the pinned candidate' };
  if (prov.imported && !/^PEMSG-[1-9][0-9]*$/.test(String(prov.receipt ?? '')))
    return { ok: false, why: 'imported review without a King receipt' };
  return { ok: true, why: null };
}

/**
 * Decide one ticket. `expect` is what the board says is current: `{ candidate, attempt }`. Without `expect.candidate`
 * the ticket is blocked as `candidate-unchecked`: a review of "whatever was reviewed" says nothing about what lands.
 */
export function evaluateTicket(slotPackets, expect = {}) {
  const blockers = [];
  const block = (code, detail) => blockers.push({ code, detail });
  const any = slotPackets[0];
  const candidate = any?.candidate ?? null;
  const authors = [...new Set(slotPackets.flatMap((p) => p.authors ?? []))];
  const contributors = [...new Set(slotPackets.flatMap((p) => p.contributors ?? []))];
  if (!expect.candidate)
    block('candidate-unchecked', "the board's current candidate was not supplied, so staleness cannot be ruled out");
  else if (expect.candidate !== candidate)
    block('stale-candidate', `review is for ${candidate}, board expects ${expect.candidate}`);
  if (expect.attempt && expect.attempt !== any?.attempt)
    block('stale-attempt', `review is for attempt ${any?.attempt}, board expects ${expect.attempt}`);

  const slots = [];
  const free = FREE_SLOTS.map((slot) => slotPackets.find((p) => p.slot === slot) ?? null);
  const paid = slotPackets.find((p) => p.slot === PAID_SLOT) ?? null;
  const judgedFree = free.map((p, i) => {
    if (!p) return { slot: FREE_SLOTS[i], packet: null, ok: false, why: 'slot missing' };
    return { slot: p.slot, packet: p, ...judgeFree(p, authors, contributors) };
  });
  const judgedPaid = paid
    ? { slot: PAID_SLOT, packet: paid, ...judgePaid(paid, contributors, candidate) }
    : { slot: PAID_SLOT, packet: null, ok: false, why: 'slot missing' };

  const qualifyingFree = judgedFree.filter((j) => j.ok);
  for (const j of [...judgedFree, judgedPaid]) {
    slots.push({
      slot: j.slot,
      status: j.packet?.status ?? 'MISSING',
      verdict: j.packet?.verdict?.verdict ?? null,
      route: j.packet?.verdict?.route ?? j.packet?.route ?? null,
      session: j.packet?.provenance?.session ?? null,
      startedAt: j.packet?.startedAt ?? null,
      endedAt: j.packet?.endedAt ?? null,
      qualifies: j.ok,
      why: j.why,
    });
  }
  if (qualifyingFree.length < REQUIRED_FREE) {
    block(
      'free-slots',
      `${qualifyingFree.length}/${REQUIRED_FREE} qualifying free verdicts: ${judgedFree
        .filter((j) => !j.ok)
        .map((j) => `${j.slot} ${j.why}`)
        .join('; ')}`
    );
  }
  if (!judgedPaid.ok) block('paid-slot', `no qualifying paid verdict: ${judgedPaid.why}`);

  // Independence: one session may fill one slot only.
  const sessions = [...qualifyingFree, ...(judgedPaid.ok ? [judgedPaid] : [])].map((j) =>
    sessionKey(j.packet.provenance.session)
  );
  const dup = sessions.find((x, i) => sessions.indexOf(x) !== i);
  if (dup !== undefined) block('same-session', `session ${dup} is counted in more than one slot`);

  // Material concerns: every material finding of a counted free verdict needs the paid reviewer's ruling.
  if (judgedPaid.ok) {
    if (judgedPaid.packet.verdict.verdict === 'CHANGES') block('paid-changes', 'the paid reviewer asks for changes');
    const paidSession = sessionKey(judgedPaid.packet.provenance.session);
    for (const j of qualifyingFree) {
      findingsOf(j.packet).forEach((finding, index) => {
        if (!isMaterial(finding)) return;
        // a ruling counts only for this exact verdict (generation) and this exact finding text, given by the paid session
        const rulings = (j.packet.adjudications ?? []).filter(
          (a) =>
            a.finding === index &&
            sessionKey(a.by) === paidSession &&
            a.gen === j.packet.gen &&
            a.fh === findingHash(finding)
        );
        const last = rulings.at(-1);
        // `confirmed` is final for this candidate; only an explicit false-positive resolves; anything else leaves it open
        if (rulings.some((a) => a.ruling === 'confirmed'))
          block('confirmed-defect', `${j.slot}#${index}: ${finding.failure}`);
        else if (last?.ruling !== 'false-positive')
          block('unresolved-dissent', `${j.slot}#${index} (${finding.severity ?? 'unrated'}): ${finding.failure}`);
      });
    }
  } else {
    for (const j of qualifyingFree) {
      if (findingsOf(j.packet).some(isMaterial)) {
        block('unresolved-dissent', `${j.slot} has material findings and no paid ruling yet`);
        break;
      }
    }
  }
  return {
    ticketKey: any?.ticketKey ?? null,
    code: any?.code ?? null,
    attempt: any?.attempt ?? null,
    purpose: any?.purpose ?? null,
    candidate,
    eligible: blockers.length === 0,
    free: { qualifying: qualifyingFree.length, needed: REQUIRED_FREE },
    paid: { qualifying: judgedPaid.ok ? 1 : 0, needed: REQUIRED_PAID },
    distinctFreeModels: new Set(qualifyingFree.map((j) => modelFamily(j.packet.provenance.model ?? ''))).size,
    blockers,
    // earlier reviews reused by import are the submitter's attestation: listed so whoever closes the ticket can re-check them
    imported: [...judgedFree, judgedPaid]
      .filter((j) => j.packet?.provenance?.imported)
      .map((j) => ({
        slot: j.slot,
        receipt: j.packet.provenance.receipt ?? null,
        receiptDigest: j.packet.provenance.receiptDigest ?? null,
      })),
    slots,
  };
}

/**
 * Evaluate the ticket reviews in the journal. `expectations` maps a ticket code to `{ candidate, attempt }`; a code with
 * none is blocked as candidate-unchecked. Only `purpose` reviews are evaluated (default code-review; null for all), so an
 * evidence-check gate is never read as a code-review gate.
 */
export function evaluateAll(packets, expectations = new Map(), { purpose = 'code-review' } = {}) {
  return [...ticketsOf(packets).values()]
    .filter((list) => purpose === null || list[0].purpose === purpose)
    .map((list) => evaluateTicket(list, expectations.get(list[0].code) ?? {}));
}

/** Free intervals that overlap, within one ticket (proof of per-ticket parallelism) or across tickets. */
export function overlaps(evaluations) {
  const spans = evaluations.flatMap((e) =>
    e.slots
      .filter((s) => s.startedAt && s.endedAt)
      .map((s) => ({ ticket: e.code, slot: s.slot, start: s.startedAt, end: s.endedAt }))
  );
  const within = new Set();
  const across = new Set();
  for (let i = 0; i < spans.length; i += 1) {
    for (let j = i + 1; j < spans.length; j += 1) {
      const a = spans[i];
      const b = spans[j];
      if (a.start < b.end && b.start < a.end)
        (a.ticket === b.ticket ? within : across).add(`${a.ticket}:${a.slot}~${b.ticket}:${b.slot}`);
    }
  }
  return { withinTicket: [...within], acrossTickets: [...across] };
}
