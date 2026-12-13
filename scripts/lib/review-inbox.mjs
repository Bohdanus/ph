/**
 * The inbox: how reviewers that are NOT a model call made by the controller (the paid reviewer, an adjudication, an
 * imported earlier review) get their results into the journal without a second writer.
 *
 * Whoever ran the reviewer writes ONE file into `<dir>/inbox/` (atomic create, no lock needed). The controller, the
 * only writer of the journal, ingests the inbox at the start of a run, whenever a slot frees, and on `ingest`. An
 * accepted file moves to `inbox/done/`, a refused one to `inbox/rejected/` next to a `.why.json`, so every submission
 * leaves a trace. A slot can be filled once: a second submission for a filled slot is refused.
 *
 * Identity here is what the submitter reports (a local agent with access to this directory): the checks make a forged
 * answer expensive and a replay impossible, they do not turn a string into a verified person. What can be checked is
 * checked: the answer must echo a tag derived from the packet digest, quote the packet verbatim, be bound to the pinned
 * candidate, and (for an import) bring the King receipt body whose digest it states.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  adjudicationTag,
  extractJsonObjects,
  paidTag,
  parseAdjudicationAnswer,
  parseVerdict,
  sha256,
  wholeMaterial,
} from './review-packet.mjs';
import { loadPacket } from './review-store.mjs';
import { looksFree } from './review-ticket.mjs';

export const INBOX_KINDS = Object.freeze(['paid-verdict', 'adjudication', 'import']);
export const MAX_SUBMISSION_BYTES = 1_000_000;
export const MAX_RECEIPT_BODY = 8000;
const KIND_ORDER = ['import', 'paid-verdict', 'adjudication'];
const SESSION = /^[A-Za-z0-9_.:/@-]{1,120}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const STRING = (v) => typeof v === 'string' && v.trim() !== '';
const isFinding = (f) =>
  f && typeof f === 'object' && STRING(f.location) && STRING(f.failure) && (f.severity == null || STRING(f.severity));
const MS = (v) => Number.isInteger(v) && v > 1_000_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const intervalProblem = (sub, now) => {
  if (!MS(sub.startedAt) || !MS(sub.endedAt) || sub.endedAt < sub.startedAt)
    return 'startedAt/endedAt must be epoch milliseconds in order';
  if (sub.endedAt > now + 5 * 60 * 1000) return 'endedAt is in the future';
  if (sub.endedAt - sub.startedAt > DAY_MS) return 'a review interval longer than a day is not credible';
  return null;
};

export const inboxDir = (dir) => join(dir, 'inbox');

/** Write one submission atomically; returns its path. The packet id and kind are validated: they name a file. */
export function submit(dir, submission) {
  if (!INBOX_KINDS.includes(submission?.kind)) throw new Error(`kind must be one of ${INBOX_KINDS.join(', ')}`);
  if (!SHA256.test(String(submission.packetId))) throw new Error('packetId must be the 64-hex packet id');
  const folder = inboxDir(dir);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const body = JSON.stringify(submission);
  if (Buffer.byteLength(body, 'utf8') > MAX_SUBMISSION_BYTES) throw new Error('submission is too large');
  const name = `${submission.packetId}.${submission.kind}.${sha256(body).slice(0, 12)}.json`;
  const tmp = join(folder, `.${name}.tmp`);
  writeFileSync(tmp, body, { mode: 0o600 });
  const final = join(folder, name);
  renameSync(tmp, final);
  return final;
}

function refuse(folder, file, reason) {
  try {
    const rejected = join(folder, 'rejected');
    mkdirSync(rejected, { recursive: true, mode: 0o700 });
    renameSync(join(folder, file), join(rejected, file));
    writeFileSync(join(rejected, `${file}.why.json`), JSON.stringify({ reason }));
  } catch (error) {
    return {
      file,
      accepted: false,
      retained: true,
      reason: `${reason} (could not move it aside: ${String(error?.message ?? error)})`,
    };
  }
  return { file, accepted: false, reason };
}

function accept(folder, file, detail) {
  try {
    const done = join(folder, 'done');
    mkdirSync(done, { recursive: true, mode: 0o700 });
    renameSync(join(folder, file), join(done, file));
  } catch (error) {
    // the verdict is already journaled; the file staying put is harmless because the slot is filled and a re-read is refused
    return { file, accepted: true, ...detail, filed: false, note: String(error?.message ?? error) };
  }
  return { file, accepted: true, ...detail };
}

function loadFor(dir, slot) {
  try {
    return { packet: loadPacket(dir, slot.id, slot.digest) };
  } catch (error) {
    return { reason: `packet-corrupt: ${error.message}` };
  }
}

function ingestPaid(journal, dir, sub, now) {
  const slot = journal.packet(sub.packetId);
  if (!slot || slot.slot !== 'P1') return { reason: 'not-a-paid-slot' };
  if (![sub.session, sub.model, sub.provider].every(STRING) || !SESSION.test(String(sub.session)))
    return { reason: 'missing or malformed session, model or provider provenance' };
  if (looksFree(sub.model) || looksFree(sub.provider) || looksFree(`${sub.provider}/${sub.model}`))
    return { reason: 'a model that looks free cannot fill the paid slot' };
  const interval = intervalProblem(sub, now);
  if (interval) return { reason: interval };
  const { packet, reason } = loadFor(dir, slot);
  if (!packet) return { reason };
  const tag = paidTag(packet);
  const answers = extractJsonObjects(sub.text).filter((o) => o.packet === tag);
  if (answers.length === 0) return { reason: 'answer does not echo the packet tag' };
  if (answers.some((o) => o.candidate !== packet.candidate))
    return { reason: 'answer is not bound to the pinned candidate' };
  const parsed = parseVerdict(sub.text, wholeMaterial(packet), tag);
  if (!parsed.accepted) return { reason: `malformed: ${parsed.reason}` };
  // a non-accepting answer (BLOCKED, INCONCLUSIVE) must not use up the one paid slot: the reviewer is asked again
  if (parsed.verdict !== 'PASS' && parsed.verdict !== 'CHANGES')
    return { reason: `a paid ${parsed.verdict} does not fill the slot: the paid review has to be run again` };
  const claim = journal.claimNext({ lane: 'paid', id: slot.id });
  if (!claim) return { reason: 'slot-not-queued (already filled, parked or superseded)' };
  journal.launched(claim.id, claim.gen, {
    route: `${sub.provider}/${sub.model}`,
    session: sub.session,
    model: sub.model,
    costClass: 'paid',
    startedAt: sub.startedAt,
  });
  const merged = {
    verdict: parsed.verdict,
    route: `${sub.provider}/${sub.model}`,
    digest: packet.digest,
    chunks: 1,
    acceptedChunks: 1,
    truncated: packet.truncated,
    scope: parsed.scope,
    checks: parsed.checks,
    findings: parsed.findings,
    notChecked: parsed.notChecked,
    remainingGates: parsed.remainingGates,
  };
  const recorded = journal.recordVerdict(claim.id, claim.gen, merged, {
    session: sub.session,
    model: sub.model,
    provider: sub.provider,
    costClass: 'paid',
    candidate: packet.candidate,
    endedAt: sub.endedAt,
  });
  return recorded.accepted
    ? { ok: true, verdict: parsed.verdict, slot: 'P1', code: packet.code }
    : { reason: recorded.reason };
}

function ingestAdjudication(journal, dir, sub) {
  const paid = journal.packet(sub.packetId);
  if (!paid || paid.slot !== 'P1') return { reason: 'adjudication must name the paid slot' };
  if (paid.status !== 'ACCEPTED' && paid.status !== 'PUBLISHED')
    return { reason: 'the paid slot has no accepted verdict yet' };
  if (sub.session !== paid.provenance?.session) return { reason: 'only the paid reviewer session may adjudicate' };
  const { packet, reason } = loadFor(dir, paid);
  if (!packet) return { reason };
  const parsed = parseAdjudicationAnswer(sub.text, packet);
  if (!parsed.accepted) return { reason: parsed.reason };
  const siblings = [...journal.packets().values()].filter((p) => p.ticketKey === paid.ticketKey);
  let applied = 0;
  for (const ruling of parsed.rulings) {
    const target = siblings.find((p) => p.slot === ruling.slot);
    if (!target) continue;
    const result = journal.recordAdjudication(target.id, {
      finding: ruling.finding,
      ruling: ruling.ruling,
      reason: ruling.reason,
      by: sub.session,
    });
    if (result.accepted) applied += 1;
  }
  return applied > 0
    ? { ok: true, applied, slot: 'P1', code: paid.code }
    : { reason: 'no ruling matched an existing finding' };
}

/**
 * Reuse of an earlier independent review of the SAME candidate. It is accepted only when it can be checked here: the
 * submitter brings the King receipt body (its sha256 must be the stated digest and it must name this candidate and
 * ticket), the receipt can fill one slot only, and the review must quote THIS packet verbatim (at least three distinct
 * lines), exactly as a live review would. An earlier review that did not record its quotes cannot be imported: it is run
 * again.
 */
function ingestImport(journal, dir, sub) {
  const slot = journal.packet(sub.packetId);
  if (!slot || !slot.slot) return { reason: 'not-a-slot' };
  if (!/^PEMSG-[1-9][0-9]*$/.test(String(sub.receipt ?? '')))
    return { reason: 'an import needs the King receipt it comes from (PEMSG-n)' };
  if (!SHA256.test(String(sub.receiptDigest ?? '')))
    return { reason: 'an import needs receiptDigest: the sha256 of the receipt body' };
  if (!STRING(sub.receiptBody) || sub.receiptBody.length > MAX_RECEIPT_BODY)
    return {
      reason: `an import needs the receipt body (at most ${MAX_RECEIPT_BODY} characters) so its digest can be checked`,
    };
  if (sha256(sub.receiptBody) !== sub.receiptDigest)
    return { reason: 'receiptDigest is not the sha256 of the receipt body' };
  if (sub.candidate !== slot.candidate) return { reason: 'imported review is for a different candidate' };
  if (!sub.receiptBody.includes(slot.candidate) || !sub.receiptBody.includes(slot.code))
    return { reason: 'the receipt body does not name this ticket and candidate' };
  if ([...journal.packets().values()].some((p) => p.provenance?.receipt === sub.receipt))
    return { reason: 'this receipt already fills a slot' };
  if (![sub.session, sub.model].every(STRING) || !SESSION.test(String(sub.session)))
    return { reason: 'missing or malformed session or model provenance' };
  if (!['free', 'paid'].includes(sub.costClass) || (sub.costClass === 'paid') !== (slot.slot === 'P1'))
    return { reason: 'cost class does not match the slot' };
  if (sub.costClass === 'free' && !looksFree(sub.route))
    return { reason: 'a free import needs a route that looks free (ends in :free or -free)' };
  if (sub.costClass === 'paid' && (looksFree(sub.model) || looksFree(sub.provider) || looksFree(sub.route)))
    return { reason: 'a model that looks free cannot fill the paid slot' };
  const { packet, reason } = loadFor(dir, slot);
  if (!packet) return { reason };
  if (packet.truncated) return { reason: 'a truncated packet cannot be imported into' };
  if (!['PASS', 'CHANGES'].includes(sub.verdict)) return { reason: 'only PASS or CHANGES can be imported' };
  if (!Array.isArray(sub.checks) || !Array.isArray(sub.findings ?? []) || !(sub.findings ?? []).every(isFinding))
    return { reason: 'checks must be a list and findings a list of { location, failure, severity? } objects' };
  // the same verbatim-quote rules as a live paid or free answer, over the whole packet
  const tag = paidTag(packet);
  const parsed = parseVerdict(
    JSON.stringify({
      packet: tag,
      verdict: sub.verdict,
      scope_checked: [],
      checks: sub.checks,
      findings: sub.findings ?? [],
      not_checked: [],
      remaining_gates: [],
    }),
    wholeMaterial(packet),
    tag
  );
  if (!parsed.accepted) return { reason: `the imported review does not hold up against this packet: ${parsed.reason}` };
  const merged = {
    verdict: parsed.verdict,
    route: sub.route ?? sub.model,
    resolvedRoutes: sub.costClass === 'free' ? [sub.route] : undefined,
    digest: packet.digest,
    chunks: 1,
    acceptedChunks: 1,
    truncated: false,
    scope: [],
    checks: parsed.checks,
    findings: parsed.findings,
    notChecked: [],
    remainingGates: [],
  };
  const result = journal.importVerdict(slot.id, merged, {
    session: sub.session,
    model: sub.model,
    provider: sub.provider ?? null,
    costClass: sub.costClass,
    candidate: sub.candidate,
    receipt: sub.receipt,
    receiptDigest: sub.receiptDigest,
    route: sub.route,
    endedAt: MS(sub.endedAt) ? sub.endedAt : undefined,
  });
  return result.accepted
    ? { ok: true, slot: slot.slot, code: slot.code, imported: sub.receipt }
    : { reason: result.reason };
}

/**
 * Ingest everything waiting in the inbox. Safe to call at any time by the journal's single writer. Files are taken in the
 * order imports, paid verdicts, adjudications (a ruling needs the verdict it rules on, whatever the file names sort as),
 * then by name. A handler that throws leaves its file where it is (outcome `retained`), so a transient failure never
 * costs the submitter their answer; a file that is refused for a reason of its own is moved aside with the reason.
 */
export function ingestInbox(journal, dir, { now = Date.now() } = {}) {
  const folder = inboxDir(dir);
  if (!existsSync(folder)) return [];
  const outcomes = [];
  const entries = [];
  for (const file of readdirSync(folder).filter((f) => f.endsWith('.json') && !f.startsWith('.'))) {
    try {
      if (statSync(join(folder, file)).size > MAX_SUBMISSION_BYTES) {
        outcomes.push(refuse(folder, file, 'submission is too large'));
        continue;
      }
      entries.push({ file, sub: JSON.parse(readFileSync(join(folder, file), 'utf8')) });
    } catch {
      outcomes.push(refuse(folder, file, 'not JSON'));
    }
  }
  const rank = (entry) => {
    const at = KIND_ORDER.indexOf(entry.sub?.kind);
    return at === -1 ? KIND_ORDER.length : at;
  };
  entries.sort((a, b) => rank(a) - rank(b) || (a.file < b.file ? -1 : 1));
  for (const { file, sub } of entries) {
    if (!INBOX_KINDS.includes(sub?.kind)) {
      outcomes.push(refuse(folder, file, `kind must be one of ${INBOX_KINDS.join(', ')}`));
      continue;
    }
    const handler = { 'paid-verdict': ingestPaid, adjudication: ingestAdjudication, import: ingestImport }[sub.kind];
    let result;
    try {
      result = handler(journal, dir, sub, now);
    } catch (error) {
      outcomes.push({
        file,
        accepted: false,
        retained: true,
        reason: `ingest-error: ${String(error?.message ?? error)}`,
      });
      continue;
    }
    outcomes.push(result.ok ? accept(folder, file, result) : refuse(folder, file, result.reason));
  }
  return outcomes;
}
