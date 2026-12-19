/**
 * Publishing accepted verdicts as King receipts, exactly once and attributably (PEWORK-400).
 *
 * A receipt is ABOUT one packet generation, whatever its verdict, so its identity is `<packetId>:g<gen>`:
 *  1. it is posted with `post_message_once`, whose dedupe key `rvq1:<packetId>:g<gen>` is a unique index, so two callers (a
 *     retry, a second controller, a restart between the post and the journal write) converge on ONE row instead of racing a
 *     look-then-post;
 *  2. a row that already exists under that identity is never trusted for its key alone. It is accepted only when the WHOLE
 *     expected message matches (sender, recipient, kind, subject, work item and the full body, which carries the candidate,
 *     digest, generation and verdict). The same goes for the row the atomic post returns (a concurrent writer may have won
 *     the key with different content) and for the read-back;
 *  3. rows posted before this key existed (`rvq-key: <packetId>:g<gen>:<VERDICT>` as first line, no dedupe key) are found by
 *     that first-line identity, read-only, and reused only on the same full match;
 *  4. zero rows posts; one row that matches is reused; one that differs, or several, is an explicit diagnostic with no guessed
 *     winner. The journal is marked only after a full match, never on a mismatch, an empty read-back or a transport error.
 * A receipt is evidence for one packet generation and does not determine current review depth or integration requirements.
 * It never changes ticket state: only the owner (or Dot's PEDEC-31 route) can do that under the current review policy.
 */

export const MAX_RECEIPT_BODY_CHARS = 6000;
export const RECEIPT_SUBJECT_PREFIX = '[RVQ]';

export const rvqKeyOf = (packetId, gen, verdict) => `${packetId}:g${gen}:${verdict}`;
/** What a receipt is about: one packet generation, whatever its verdict. */
export const rvqIdentityOf = (packetId, gen) => `${packetId}:g${gen}`;
/** The unique key `post_message_once` dedupes on (8-200 characters). Independent of the verdict, so a contradiction collides. */
export const dedupeKeyOf = (packetId, gen) => `rvq1:${rvqIdentityOf(packetId, gen)}`;

const RVQ_KEY = /^([0-9a-f]{64}):g([1-9][0-9]*):(PASS|CHANGES|BLOCKED|INCONCLUSIVE)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The identity and dedupe key of a receipt, derived from its `rvqKey` alone. Throws on a malformed key. */
export function receiptIdentity(receipt) {
  const match = RVQ_KEY.exec(String(receipt?.rvqKey));
  if (!match) throw new Error('malformed rvq key');
  const identity = `${match[1]}:g${match[2]}`;
  return { identity, dedupeKey: `rvq1:${identity}`, verdict: match[3] };
}

/** A receipt for one ACCEPTED packet state. `merged` is the journal's verdict object for the live generation. */
export function buildReceipt(packetState, span = {}) {
  const startedAt = span?.startedAt ?? packetState.startedAt ?? null;
  const endedAt = span?.endedAt ?? packetState.endedAt ?? null;
  const merged = packetState.verdict;
  if (packetState.status !== 'ACCEPTED' || !merged?.verdict)
    throw new Error(`packet ${packetState.id} has no accepted verdict to publish`);
  const rvqKey = rvqKeyOf(packetState.id, packetState.gen, merged.verdict);
  const payload = {
    packetKey: packetState.key,
    digest: merged.digest ?? packetState.digest,
    candidate: packetState.candidate,
    generation: packetState.gen,
    verdict: merged.verdict,
    route: merged.route ?? null,
    slot: packetState.slot ?? null,
    ticketKey: packetState.ticketKey ?? null,
    session: packetState.provenance?.session ?? null,
    model: packetState.provenance?.model ?? null,
    costClass: packetState.provenance?.costClass ?? 'free',
    imported: packetState.provenance?.imported === true ? (packetState.provenance.receipt ?? true) : false,
    adjudications: (packetState.adjudications ?? []).length,
    cost:
      packetState.provenance?.costClass === 'paid'
        ? 'paid reviewer route (authorised by the owner for the one paid slot); cost not measured here'
        : 'reported zero by the free pool; not independently measured',
    chunks: merged.chunks,
    acceptedChunks: merged.acceptedChunks,
    truncated: merged.truncated,
    startedAt,
    endedAt,
    findings: merged.findings,
    notChecked: merged.notChecked,
    remainingGates: merged.remainingGates,
    checks: merged.checks.length,
    ratification:
      'evidence for one packet generation only; it does not determine current review depth or integration requirements',
  };
  let json = JSON.stringify(payload);
  if (json.length > MAX_RECEIPT_BODY_CHARS) {
    const cut = (text) => (String(text).length > 300 ? `${String(text).slice(0, 300)}...` : text);
    payload.findings = payload.findings
      .slice(0, 5)
      .map((f) => ({ ...f, location: cut(f.location), failure: cut(f.failure) }));
    payload.notChecked = payload.notChecked.slice(0, 5).map(cut);
    payload.remainingGates = payload.remainingGates.slice(0, 5).map(cut);
    payload.note = 'lists shortened to fit; the full verdict is in the controller journal';
    json = JSON.stringify(payload);
  }
  if (json.length > MAX_RECEIPT_BODY_CHARS) {
    // still too long (huge route or key strings): keep the verdict and the counts, drop the details
    Object.assign(payload, {
      findings: [],
      notChecked: [],
      remainingGates: [],
      chunks: payload.chunks,
      note: 'details omitted to fit; see the controller journal',
    });
    json = JSON.stringify(payload);
  }
  return {
    rvqKey,
    workItemCode: packetState.code,
    subject: `${RECEIPT_SUBJECT_PREFIX} ${packetState.code}${packetState.slot ? ` ${packetState.slot}` : ''} ${merged.verdict} g${packetState.gen}`,
    body: `rvq-key: ${rvqKey}\n${json}`,
  };
}

const assertActor = (actor) => {
  for (const name of ['agent', 'to']) {
    if (!UUID.test(String(actor?.[name]))) throw new Error(`actor.${name} must be a UUID`);
  }
};

/** The one message a receipt must be, field for field. `body` carries the candidate, digest, generation and verdict. */
export function expectedRow(receipt, { agent, to }) {
  return {
    from_agent_id: agent,
    to_kind: 'agent',
    to_agent_id: to,
    kind: 'UPDATE',
    subject: receipt.subject,
    body: receipt.body,
    work_item_code: receipt.workItemCode,
  };
}

/**
 * Whether `row` (as King returned it) IS this receipt. Compares every field, never the key or the first line alone, and names
 * the fields that differ (never their content). A row with no code cannot be recorded, so that counts as a mismatch too.
 */
export function verifyReceiptRow(row, receipt, actor) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return { ok: false, mismatches: ['row'] };
  const want = expectedRow(receipt, actor);
  const mismatches = [];
  if (typeof row.code !== 'string' || !/^PEMSG-[0-9]+$/.test(row.code)) mismatches.push('code');
  for (const field of ['to_kind', 'kind', 'subject', 'body', 'work_item_code']) {
    if (row[field] !== want[field]) mismatches.push(field);
  }
  for (const field of ['from_agent_id', 'to_agent_id']) {
    if (String(row[field] ?? '').toLowerCase() !== String(want[field]).toLowerCase()) mismatches.push(field);
  }
  // a legacy row has no dedupe key; a row that has one must carry THIS receipt's
  if (row.dedupe_key != null && row.dedupe_key !== receiptIdentity(receipt).dedupeKey) mismatches.push('dedupe_key');
  return { ok: mismatches.length === 0, mismatches };
}

class ReceiptRefusal extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

const refusal = (reason, message) => new ReceiptRefusal(reason, message);

/**
 * Publish every ACCEPTED packet that has no receipt yet, marking the journal only after the whole message is verified.
 * `actor` is `{ agent, to }` (UUIDs): who posts and who receives. `king` is the transport, injected so this runs offline:
 *   find(receipt)     -> rows[]  every message under this receipt's identity: its dedupe key, or a first line beginning
 *                                 `rvq-key: <packetId>:g<gen>:` (legacy), whatever the verdict. Full rows.
 *   postOnce(receipt) -> row     `post_message_once` with the receipt's dedupe key: the AUTHORITATIVE row, which is the existing
 *                                 one when another writer already holds the key. It need not equal what was attempted.
 *   read(code)        -> row|null the message as it is now (the actual read-back).
 * Returns what happened per packet; a failure of one packet never stops the others and never touches its journal entry.
 */
export async function publishReceipts({ journal, king, actor, spans = new Map() }) {
  assertActor(actor);
  const outcome = { published: [], alreadyPublished: [], failed: [] };
  for (const packet of journal.packets().values()) {
    if (packet.status !== 'ACCEPTED') continue;
    try {
      const receipt = buildReceipt(packet, spans.get(packet.id));
      const { identity } = receiptIdentity(receipt);
      const mark = (code) => {
        const result = journal.recordPublished(packet.id, packet.gen, code);
        if (!result?.accepted)
          throw refusal(
            'journal',
            `the journal did not accept ${code} for ${identity} (${result?.reason ?? 'unknown'})`
          );
      };

      const found = await king.find(receipt);
      if (!Array.isArray(found)) throw refusal('transport', 'find did not return a list of rows');
      if (found.length > 1) {
        const codes = found.map((row) => row?.code ?? '?').join(', ');
        throw refusal(
          'ambiguous',
          `${found.length} messages claim ${identity} (${codes}); no winner is chosen, nothing recorded`
        );
      }
      if (found.length === 1) {
        const check = verifyReceiptRow(found[0], receipt, actor);
        if (!check.ok) {
          throw refusal(
            'mismatch',
            `existing ${found[0]?.code ?? 'message'} claims ${identity} but differs in ${check.mismatches.join(', ')}; not adopted`
          );
        }
        mark(found[0].code);
        outcome.alreadyPublished.push({ id: packet.id, code: packet.code, pemsg: found[0].code });
        continue;
      }

      const posted = await king.postOnce(receipt);
      const atPost = verifyReceiptRow(posted, receipt, actor);
      if (!atPost.ok) {
        throw refusal(
          'mismatch',
          `the key for ${identity} is held by ${posted?.code ?? 'a message'} that differs in ${atPost.mismatches.join(', ')}; not adopted`
        );
      }
      const back = await king.read(posted.code);
      if (back === null || back === undefined) throw refusal('readback', `read-back of ${posted.code} is empty`);
      if (back.code !== posted.code)
        throw refusal('readback', `read-back of ${posted.code} returned ${back.code ?? 'another message'}`);
      const atRead = verifyReceiptRow(back, receipt, actor);
      if (!atRead.ok)
        throw refusal('readback', `read-back of ${posted.code} differs in ${atRead.mismatches.join(', ')}`);
      mark(posted.code);
      outcome.published.push({ id: packet.id, code: packet.code, pemsg: posted.code, verdict: packet.verdict.verdict });
    } catch (error) {
      outcome.failed.push({
        id: packet.id,
        code: packet.code,
        reason: error instanceof ReceiptRefusal ? error.reason : 'transport',
        error: String(error?.message ?? error),
      });
    }
  }
  return outcome;
}

const quote = (text) => `'${String(text).replaceAll("'", "''")}'`;
const dollar = (text) => {
  let tag = '$rvq$';
  // the tag must not appear in the text AND must not be formed by the text's ending joined to the closing tag
  for (let i = 0; `${text}${tag}`.indexOf(tag) !== String(text).length; i += 1) tag = `$rvq${i}$`;
  return `${tag}${text}${tag}`;
};

/** What whoever runs the printed statements must obey before `record-published`. */
export const PUBLISH_RULE =
  'record-published ONLY when (find returned no row and post returned exact = true) or (find returned exactly one row with exact = true). ' +
  'Zero-or-many rows with exact = false or null, several rows, an empty result or any error is NOT published: do not guess a winner.';

/**
 * The statements an agent runs against King for one receipt: `find` (read-only; every message under this receipt's identity,
 * with an `exact` flag computed on the server against the whole expected message) and `post` (`post_message_once`, atomic on
 * the dedupe key, returning the authoritative row with the same flag). Nothing here executes them.
 */
export function renderKingSql(receipt, { agent, to }) {
  for (const [name, value] of [
    ['agent', agent],
    ['to', to],
  ]) {
    if (!UUID.test(String(value))) throw new Error(`${name} must be a UUID`);
  }
  const { identity, dedupeKey } = receiptIdentity(receipt);
  const exact = (alias) =>
    `(${alias}.from_agent_id = ${quote(agent)}::uuid and ${alias}.to_kind = 'agent' and ${alias}.to_agent_id = ${quote(to)}::uuid` +
    ` and ${alias}.kind = 'UPDATE' and ${alias}.subject = ${dollar(receipt.subject)} and ${alias}.body = ${dollar(receipt.body)}` +
    ` and ${alias}.work_item_code = ${quote(receipt.workItemCode)})`;
  return {
    find:
      `select m.code, m.dedupe_key, ${exact('m')} as exact from messages m ` +
      `where m.dedupe_key = ${quote(dedupeKey)} or m.body like ${quote(`rvq-key: ${identity}:%`)} order by m.id;`,
    post:
      `select m.code, ${exact('m')} as exact from post_message_once(${quote(dedupeKey)},${quote(agent)}::uuid,'agent',${quote(to)}::uuid,null,'UPDATE',` +
      `${dollar(receipt.subject)},${dollar(receipt.body)},${quote(receipt.workItemCode)},null,null) as m;`,
    rule: PUBLISH_RULE,
  };
}

/** Counters for the checkpoint line: verdict throughput is reported separately from Done throughput. */
export function metrics(journal, { now = Date.now() } = {}) {
  const packets = [...journal.packets().values()];
  const by = (status) => packets.filter((p) => p.status === status);
  const accepted = [...by('ACCEPTED'), ...by('PUBLISHED')];
  const verdicts = Object.fromEntries(
    ['PASS', 'CHANGES', 'BLOCKED', 'INCONCLUSIVE'].map((v) => [
      v,
      accepted.filter((p) => p.verdict?.verdict === v).length,
    ])
  );
  // Closing is the owner's step, so every accepted PASS (published or not) is waiting for it until the board says Done.
  const waiting = accepted.filter((p) => p.verdict?.verdict === 'PASS');
  const oldestWaitingHours = waiting.length ? Math.max(...waiting.map((p) => (now - p.enqueuedAt) / 3_600_000)) : 0;
  return {
    queued: by('QUEUED').length,
    inFlight: by('INTENT').length + by('RUNNING').length,
    accepted: accepted.length,
    published: by('PUBLISHED').length,
    parked: by('PARKED').length,
    superseded: by('SUPERSEDED').length,
    verdicts,
    passAwaitingClose: waiting.length,
    oldestPassAwaitingCloseHours: Number(oldestWaitingHours.toFixed(1)),
    needsBlockerToDot: waiting.length > 10 || oldestWaitingHours > 8,
  };
}
