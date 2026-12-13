/**
 * Publishing accepted verdicts as King receipts, exactly once and attributably.
 *
 * `post_message` has no dedupe-key parameter, so idempotency is "look first, then post, then read back":
 *  1. the receipt's first body line is `rvq-key: <packetId>:g<gen>:<VERDICT>`;
 *  2. before posting, look for a message that already carries that line (a retry, a second controller, a restart between
 *     the post and the journal write all end here, with no second post);
 *  3. after posting, read the message back and require the same first line, then record the PEMSG code in the journal.
 * A receipt is evidence and triage. It never changes ticket state: only the owner (or Dot's PEDEC-31 route) can do that,
 * and only after the mandatory Sonnet ratification and a CI receipt for the same head.
 */

export const MAX_RECEIPT_BODY_CHARS = 6000;
export const RECEIPT_SUBJECT_PREFIX = '[RVQ]';

export const rvqKeyOf = (packetId, gen, verdict) => `${packetId}:g${gen}:${verdict}`;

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
      'a free verdict is triage and evidence; the mandatory Sonnet gate and a CI receipt for the same head still apply',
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

/**
 * Publish every ACCEPTED packet that has no receipt yet. `king` is `{ find(rvqKey) -> code|null, post(receipt) -> code,
 * read(code) -> body }`. Returns what happened per packet; a failure of one packet never stops the others.
 */
export async function publishReceipts({ journal, king, spans = new Map() }) {
  const outcome = { published: [], alreadyPublished: [], failed: [] };
  for (const packet of journal.packets().values()) {
    if (packet.status !== 'ACCEPTED') continue;
    try {
      const receipt = buildReceipt(packet, spans.get(packet.id));
      const existing = await king.find(receipt.rvqKey);
      if (existing) {
        journal.recordPublished(packet.id, packet.gen, existing);
        outcome.alreadyPublished.push({ id: packet.id, code: packet.code, pemsg: existing });
        continue;
      }
      const posted = await king.post(receipt);
      const body = await king.read(posted);
      if (typeof body !== 'string' || body.split('\n', 1)[0] !== `rvq-key: ${receipt.rvqKey}`) {
        throw new Error(`read-back of ${posted} does not carry ${receipt.rvqKey}`);
      }
      journal.recordPublished(packet.id, packet.gen, posted);
      outcome.published.push({ id: packet.id, code: packet.code, pemsg: posted, verdict: packet.verdict.verdict });
    } catch (error) {
      outcome.failed.push({ id: packet.id, code: packet.code, error: String(error?.message ?? error) });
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

/** The two statements an agent runs against King for one receipt (look first, then post). Nothing here executes them. */
export function renderKingSql(receipt, { agent, to }) {
  for (const [name, value] of [
    ['agent', agent],
    ['to', to],
  ]) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value)))
      throw new Error(`${name} must be a UUID`);
  }
  if (!/^[0-9a-f]{64}:g[1-9][0-9]*:(PASS|CHANGES|BLOCKED|INCONCLUSIVE)$/.test(receipt.rvqKey))
    throw new Error('malformed rvq key');
  return {
    find: `select code from messages where body like ${quote(`rvq-key: ${receipt.rvqKey}%`)} order by id limit 1;`,
    post: `select post_message(${quote(agent)}::uuid,'agent',${quote(to)}::uuid,null,'UPDATE',${dollar(receipt.subject)},${dollar(receipt.body)},${quote(receipt.workItemCode)},null,null);`,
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
