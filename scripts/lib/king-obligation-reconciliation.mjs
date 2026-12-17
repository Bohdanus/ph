/**
 * PEWORK-227 shadow fixture only. This module reconciles explicitly supplied, trusted records; it
 * has no database, inbox, filesystem, network, clock, model, ACK writer, or task-transition access.
 * It is not a King runtime or a source of authenticated evidence.
 */

export const KING_OBLIGATION_RECONCILIATION_VERSION = 1;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MESSAGE_CODE = /^PEMSG-[1-9][0-9]*$/;
const WORK_ITEM_CODE = /^PEWORK-[1-9][0-9]*$/;
const WORK_ITEM_STATES = new Set(['Proposed', 'Claimed', 'In progress', 'Blocked', 'Review', 'Done']);
const COVERAGE_KEYS = Object.freeze([
  'workItemsComplete',
  'obligationsComplete',
  'handoffsComplete',
  'deliveryEvidenceComplete',
  'dispositionsComplete',
  'supersessionsComplete',
]);

function record(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object.`);
  }
  return value;
}

function array(value, label, max = 10_000) {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array.`);
  if (value.length > max) throw new RangeError(`${label} exceeds the ${max}-row fixture limit.`);
  return value;
}

function text(value, label, { nullable = false, max = 500 } = {}) {
  if (nullable && value === null) return null;
  if (typeof value !== 'string' || value.trim() === '' || Array.from(value).length > max) {
    throw new TypeError(`${label} must be a non-empty string of at most ${max} characters.`);
  }
  return value;
}

function code(value, pattern, label) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new TypeError(`${label} is invalid.`);
  return value;
}

function uuid(value, label, { nullable = false } = {}) {
  if (nullable && value === null) return null;
  if (typeof value !== 'string' || !UUID.test(value))
    throw new TypeError(`${label} must be a UUID${nullable ? ' or null' : ''}.`);
  return value.toLowerCase();
}

function timestamp(value, label) {
  const match =
    typeof value === 'string'
      ? value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/u)
      : null;
  if (!match) throw new TypeError(`${label} must be an ISO timestamp with an explicit UTC offset.`);
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, fraction = '', zone] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  calendar.setUTCHours(hour, minute, second, 0);
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    throw new TypeError(`${label} is not a valid calendar timestamp.`);
  }
  if (zone !== 'Z' && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4, 6)) > 59)) {
    throw new TypeError(`${label} has an invalid UTC offset.`);
  }
  const offsetSeconds =
    zone === 'Z' ? 0 : (zone[0] === '+' ? 1 : -1) * (Number(zone.slice(1, 3)) * 3_600 + Number(zone.slice(4, 6)) * 60);
  const epochSeconds = BigInt(calendar.getTime() / 1_000 - offsetSeconds);
  const fractionalNanoseconds = BigInt(fraction.padEnd(9, '0') || '0');
  const nanoseconds = epochSeconds * 1_000_000_000n + fractionalNanoseconds;
  return { value, nanoseconds, milliseconds: Number(nanoseconds) / 1_000_000 };
}

function positiveInteger(value, label, { allowZero = false } = {}) {
  const minimum = allowZero ? 0 : 1;
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(`${label} must be a safe integer >= ${minimum}.`);
  }
  return value;
}

function compareChronology(a, b) {
  if (a.time.nanoseconds < b.time.nanoseconds) return -1;
  if (a.time.nanoseconds > b.time.nanoseconds) return 1;
  return a.id - b.id;
}

function normalizeCoverage(value) {
  const source = record(value, 'coverage');
  const coverage = {};
  for (const key of COVERAGE_KEYS) {
    if (typeof source[key] !== 'boolean') throw new TypeError(`coverage.${key} must be a boolean.`);
    coverage[key] = source[key];
  }
  return coverage;
}

function uniqueMessageIdentity(ids, codes, id, messageCode, label) {
  if (ids.has(id) || codes.has(messageCode))
    throw new Error(`duplicate message identity ${id}/${messageCode} at ${label}.`);
  ids.set(id, messageCode);
  codes.set(messageCode, id);
}

/**
 * Selects an oldest-first page from one already-authorized, already-filtered lane fixture.
 * `seenMessageIds` is an exact set. No numeric high-water mark is accepted, so a late-visible
 * lower-ID row remains eligible. The caller must add returned IDs to its scan state only after the
 * rows were successfully rendered; this function never mutates the input set.
 */
export function selectOldestUnseenHeaders(input) {
  const value = record(input, 'page input');
  if (value.access !== 'trusted') {
    const reason = value.access === 'unauthorized' ? 'source-unauthorized' : 'source-unreadable';
    return { status: 'unknown', reason, lane: value.lane ?? null, rows: [], returnedIds: [], remaining: null };
  }
  if (value.coverageComplete !== true) {
    return {
      status: 'incomplete',
      reason: 'lane-snapshot-incomplete',
      lane: value.lane,
      rows: [],
      returnedIds: [],
      remaining: null,
    };
  }

  const actor = uuid(value.actorAgentId, 'actorAgentId');
  if (value.lane !== 'direct' && value.lane !== 'broadcast') throw new TypeError('lane must be direct or broadcast.');
  const limit = positiveInteger(value.limit, 'limit');
  if (limit > 20) throw new RangeError('limit cannot exceed 20.');
  const seenValues = array(value.seenMessageIds, 'seenMessageIds', 4_096).map((id, index) =>
    positiveInteger(id, `seenMessageIds[${index}]`)
  );
  const seen = new Set(seenValues);
  if (seen.size !== seenValues.length) throw new TypeError('seenMessageIds must be unique.');

  const rows = array(value.rows, 'rows', 10_000).map((raw, index) => {
    const row = record(raw, `rows[${index}]`);
    const id = positiveInteger(row.id, `rows[${index}].id`);
    const messageCode = code(row.code, MESSAGE_CODE, `rows[${index}].code`);
    const time = timestamp(row.createdAt, `rows[${index}].createdAt`);
    const from = uuid(row.fromAgentId, `rows[${index}].fromAgentId`);
    const toKind = text(row.toKind, `rows[${index}].toKind`, { max: 20 });
    const eligibleFor = uuid(row.eligibleForAgentId, `rows[${index}].eligibleForAgentId`);
    if (eligibleFor !== actor) throw new Error(`${messageCode} is outside the authorized actor scope.`);
    if (value.lane === 'direct') {
      if (toKind !== 'agent' || uuid(row.toAgentId, `${messageCode}.toAgentId`) !== actor) {
        throw new Error(`${messageCode} is not a direct message for the actor.`);
      }
    } else if (toKind !== 'broadcast' || from === actor) {
      throw new Error(`${messageCode} is not an eligible broadcast for the actor.`);
    }
    if (seen.has(id)) throw new Error(`${messageCode} was already seen in this lane.`);
    return { id, code: messageCode, createdAt: time.value, time, fromAgentId: from };
  });

  const ids = new Set();
  const codes = new Set();
  for (const row of rows) {
    if (ids.has(row.id) || codes.has(row.code)) {
      throw new Error(`duplicate message identity ${row.id}/${row.code} in lane snapshot.`);
    }
    ids.add(row.id);
    codes.add(row.code);
  }
  rows.sort(compareChronology);
  const selected = rows.slice(0, limit).map(({ time: _time, fromAgentId: _from, ...header }) => header);
  return {
    status: 'known',
    lane: value.lane,
    rows: selected,
    returnedIds: selected.map((row) => row.id),
    remaining: rows.length - selected.length,
  };
}

function normalizeWorkItems(value) {
  const items = new Map();
  for (const [index, raw] of array(value, 'workItems', 2_000).entries()) {
    const row = record(raw, `workItems[${index}]`);
    const itemCode = code(row.code, WORK_ITEM_CODE, `workItems[${index}].code`);
    if (items.has(itemCode)) throw new Error(`duplicate work item ${itemCode}.`);
    if (!WORK_ITEM_STATES.has(row.state)) throw new TypeError(`${itemCode}.state is unsupported.`);
    items.set(itemCode, {
      code: itemCode,
      state: row.state,
      attempt: positiveInteger(row.attempt, `${itemCode}.attempt`, { allowZero: true }),
      ownerAgentId: uuid(row.ownerAgentId, `${itemCode}.ownerAgentId`, { nullable: true }),
    });
  }
  return items;
}

function normalizeObligations(value) {
  const obligations = new Map();
  for (const [index, raw] of array(value, 'obligations', 2_000).entries()) {
    const row = record(raw, `obligations[${index}]`);
    const key = text(row.key, `obligations[${index}].key`, { max: 180 });
    if (obligations.has(key)) throw new Error(`duplicate obligation key ${key}.`);
    obligations.set(key, {
      key,
      workItemCode: code(row.workItemCode, WORK_ITEM_CODE, `${key}.workItemCode`),
      attempt: positiveInteger(row.attempt, `${key}.attempt`),
      evidenceRevision: text(row.evidenceRevision, `${key}.evidenceRevision`, { max: 100 }),
      preservedEvidenceRef:
        row.preservedEvidenceRef == null
          ? null
          : text(row.preservedEvidenceRef, `${key}.preservedEvidenceRef`, { max: 300 }),
      nextCheckpoint:
        row.nextCheckpoint == null ? null : text(row.nextCheckpoint, `${key}.nextCheckpoint`, { max: 300 }),
      blockedRoute: row.blockedRoute == null ? null : text(row.blockedRoute, `${key}.blockedRoute`, { max: 300 }),
    });
  }
  return obligations;
}

function normalizeHandoffs(value, obligations, asOf) {
  const messages = new Map();
  const messageIdentities = new Map();
  const messageCodes = new Map();
  const messageSenders = new Map();
  const messageTimes = new Map();
  const byObligation = new Map([...obligations.keys()].map((key) => [key, []]));
  for (const [index, raw] of array(value, 'handoffs', 10_000).entries()) {
    const row = record(raw, `handoffs[${index}]`);
    const id = positiveInteger(row.id, `handoffs[${index}].id`);
    const messageCode = code(row.code, MESSAGE_CODE, `handoffs[${index}].code`);
    const key = text(row.obligationKey, `${messageCode}.obligationKey`, { max: 180 });
    const obligation = obligations.get(key);
    if (!obligation) throw new Error(`${messageCode} references missing obligation ${key}.`);
    const time = timestamp(row.createdAt, `${messageCode}.createdAt`);
    if (time.nanoseconds > asOf.nanoseconds) throw new Error(`${messageCode} is after the report as-of time.`);
    const handoff = {
      id,
      code: messageCode,
      obligationKey: key,
      workItemCode: code(row.workItemCode, WORK_ITEM_CODE, `${messageCode}.workItemCode`),
      attempt: positiveInteger(row.attempt, `${messageCode}.attempt`),
      evidenceRevision: text(row.evidenceRevision, `${messageCode}.evidenceRevision`, { max: 100 }),
      senderAgentId: uuid(row.senderAgentId, `${messageCode}.senderAgentId`),
      recipientAgentId: uuid(row.recipientAgentId, `${messageCode}.recipientAgentId`),
      createdAt: time.value,
      time,
    };
    if (handoff.workItemCode !== obligation.workItemCode || handoff.attempt !== obligation.attempt) {
      throw new Error(`${messageCode} conflicts with obligation ${key}.`);
    }
    uniqueMessageIdentity(messageIdentities, messageCodes, id, messageCode, 'handoffs');
    messages.set(id, handoff);
    messageSenders.set(id, handoff.senderAgentId);
    messageTimes.set(id, time);
    byObligation.get(key).push(handoff);
  }
  for (const handoffs of byObligation.values()) handoffs.sort(compareChronology);
  return { messages, messageIdentities, messageCodes, messageSenders, messageTimes, byObligation };
}

function normalizeDelivery(value, handoffData, asOf) {
  const byHandoff = new Map();
  for (const [index, raw] of array(value, 'deliveryEvidence', 10_000).entries()) {
    const row = record(raw, `deliveryEvidence[${index}]`);
    const id = positiveInteger(row.handoffId, `deliveryEvidence[${index}].handoffId`);
    const handoff = handoffData.messages.get(id);
    const messageCode = code(row.handoffCode, MESSAGE_CODE, `deliveryEvidence[${index}].handoffCode`);
    const knownCode = handoffData.messageIdentities.get(id);
    if (knownCode !== undefined && knownCode !== messageCode) {
      throw new Error(`${messageCode} delivery reference conflicts with message id ${id}.`);
    }
    if (!handoff || handoff.code !== messageCode) continue;
    if (!['delivered', 'pending', 'failed'].includes(row.state)) {
      throw new TypeError(`${messageCode} delivery state is unsupported.`);
    }
    const observed = timestamp(row.observedAt, `${messageCode}.observedAt`);
    if (observed.nanoseconds > asOf.nanoseconds)
      throw new Error(`${messageCode} delivery evidence is after the report as-of time.`);
    const evidence = { state: row.state, observedAt: observed.value, time: observed };
    const previous = byHandoff.get(id) ?? [];
    previous.push(evidence);
    byHandoff.set(id, previous);
  }
  for (const evidence of byHandoff.values())
    evidence.sort((a, b) =>
      a.time.nanoseconds < b.time.nanoseconds ? -1 : a.time.nanoseconds > b.time.nanoseconds ? 1 : 0
    );
  return byHandoff;
}

function normalizeDispositions(value, handoffData, asOf) {
  const byHandoff = new Map();
  for (const [index, raw] of array(value, 'dispositions', 10_000).entries()) {
    const row = record(raw, `dispositions[${index}]`);
    const id = positiveInteger(row.id, `dispositions[${index}].id`);
    const messageCode = code(row.code, MESSAGE_CODE, `dispositions[${index}].code`);
    uniqueMessageIdentity(handoffData.messageIdentities, handoffData.messageCodes, id, messageCode, 'dispositions');
  }
  for (const [index, raw] of array(value, 'dispositions', 10_000).entries()) {
    const row = record(raw, `dispositions[${index}]`);
    const id = positiveInteger(row.id, `dispositions[${index}].id`);
    const messageCode = code(row.code, MESSAGE_CODE, `dispositions[${index}].code`);
    const replyToId = positiveInteger(row.replyToId, `${messageCode}.replyToId`);
    const handoff = handoffData.messages.get(replyToId);
    const time = timestamp(row.createdAt, `${messageCode}.createdAt`);
    if (time.nanoseconds > asOf.nanoseconds)
      throw new Error(`${messageCode} disposition is after the report as-of time.`);
    const disposition = {
      id,
      code: messageCode,
      replyToId,
      replyToCode: code(row.replyToCode, MESSAGE_CODE, `${messageCode}.replyToCode`),
      workItemCode: code(row.workItemCode, WORK_ITEM_CODE, `${messageCode}.workItemCode`),
      attempt: positiveInteger(row.attempt, `${messageCode}.attempt`),
      evidenceRevision: text(row.evidenceRevision, `${messageCode}.evidenceRevision`, { max: 100 }),
      fromAgentId: uuid(row.fromAgentId, `${messageCode}.fromAgentId`),
      toAgentId: uuid(row.toAgentId, `${messageCode}.toAgentId`),
      contentDisposition: row.contentDisposition,
      contentVerified: row.contentVerified === true,
      verifiedByAgentId:
        row.verifiedByAgentId == null ? null : uuid(row.verifiedByAgentId, `${messageCode}.verifiedByAgentId`),
      blockedRoute:
        row.blockedRoute == null ? null : text(row.blockedRoute, `${messageCode}.blockedRoute`, { max: 300 }),
      nextCheckpoint:
        row.nextCheckpoint == null ? null : text(row.nextCheckpoint, `${messageCode}.nextCheckpoint`, { max: 300 }),
      createdAt: time.value,
      time,
    };
    if (!['acknowledged', 'blocked', 'other'].includes(disposition.contentDisposition)) {
      throw new TypeError(`${messageCode}.contentDisposition is unsupported.`);
    }
    if (handoff && disposition.replyToCode !== handoff.code) {
      throw new Error(`${messageCode} reply target code conflicts with message id ${replyToId}.`);
    }
    handoffData.messageSenders.set(id, disposition.fromAgentId);
    handoffData.messageTimes.set(id, time);
    if (handoff && disposition.replyToCode === handoff.code) {
      const previous = byHandoff.get(replyToId) ?? [];
      previous.push(disposition);
      byHandoff.set(replyToId, previous);
    }
  }
  for (const dispositions of byHandoff.values()) {
    dispositions.sort((a, b) => compareChronology(a, b));
  }
  return byHandoff;
}

function normalizeSupersessions(value, obligations, asOf, handoffData, authorizedAuthorityIds) {
  const byObligation = new Map();
  const authorityValues = array(authorizedAuthorityIds, 'authorizedSupersessionAgentIds', 100);
  const authorityIds = new Set(
    authorityValues.map((id, index) => uuid(id, `authorizedSupersessionAgentIds[${index}]`))
  );
  if (authorityIds.size !== authorityValues.length)
    throw new TypeError('authorizedSupersessionAgentIds must be unique.');
  for (const [index, raw] of array(value, 'supersessions', 2_000).entries()) {
    const row = record(raw, `supersessions[${index}]`);
    const fromKey = text(row.fromKey, `supersessions[${index}].fromKey`, { max: 180 });
    const toKey = text(row.toKey, `supersessions[${index}].toKey`, { max: 180 });
    if (!obligations.has(fromKey) || !obligations.has(toKey) || fromKey === toKey) {
      throw new Error(`supersession ${fromKey} -> ${toKey} does not name two distinct known obligations.`);
    }
    if (byObligation.has(fromKey)) throw new Error(`duplicate supersession for ${fromKey}.`);
    const sourceMessageId = positiveInteger(row.sourceMessageId, `${fromKey}.sourceMessageId`);
    const sourceMessageCode = code(row.sourceMessageCode, MESSAGE_CODE, `${fromKey}.sourceMessageCode`);
    const sourceSenderAgentId =
      row.sourceSenderAgentId == null ? null : uuid(row.sourceSenderAgentId, `${fromKey}.sourceSenderAgentId`);
    const sourceCreatedAt =
      row.sourceCreatedAt == null ? null : timestamp(row.sourceCreatedAt, `${fromKey}.sourceCreatedAt`);
    const sourceFromKey =
      row.sourceFromKey == null ? null : text(row.sourceFromKey, `${fromKey}.sourceFromKey`, { max: 180 });
    const sourceToKey = row.sourceToKey == null ? null : text(row.sourceToKey, `${fromKey}.sourceToKey`, { max: 180 });
    const verifiedByAgentId =
      row.verifiedByAgentId == null ? null : uuid(row.verifiedByAgentId, `${fromKey}.verifiedByAgentId`);
    const authorityAgentId =
      row.authorityAgentId == null ? null : uuid(row.authorityAgentId, `${fromKey}.authorityAgentId`);
    const time = timestamp(row.createdAt, `${fromKey}.supersededAt`);
    if (time.nanoseconds > asOf.nanoseconds) throw new Error(`supersession ${fromKey} is after the report as-of time.`);
    if (
      sourceCreatedAt &&
      (sourceCreatedAt.nanoseconds > asOf.nanoseconds || sourceCreatedAt.nanoseconds > time.nanoseconds)
    ) {
      throw new Error(`supersession ${fromKey} source message is after its disposition or report time.`);
    }
    const knownSourceCode = handoffData.messageCodes.get(sourceMessageCode);
    const knownSourceIdCode = handoffData.messageIdentities.get(sourceMessageId);
    const knownSourceMessage = handoffData.messages.get(sourceMessageId);
    const knownSourceSender = handoffData.messageSenders.get(sourceMessageId);
    const knownSourceTime = handoffData.messageTimes.get(sourceMessageId);
    if (
      (knownSourceCode !== undefined && knownSourceCode !== sourceMessageId) ||
      (knownSourceIdCode !== undefined && knownSourceIdCode !== sourceMessageCode) ||
      (knownSourceMessage !== undefined && knownSourceMessage.code !== sourceMessageCode) ||
      (knownSourceSender !== undefined && sourceSenderAgentId !== knownSourceSender) ||
      (knownSourceTime !== undefined && sourceCreatedAt?.nanoseconds !== knownSourceTime.nanoseconds)
    ) {
      throw new Error(`supersession ${fromKey} source message identity conflicts with the snapshot.`);
    }
    if (knownSourceCode === undefined && knownSourceIdCode === undefined) {
      handoffData.messageIdentities.set(sourceMessageId, sourceMessageCode);
      handoffData.messageCodes.set(sourceMessageCode, sourceMessageId);
      if (sourceSenderAgentId !== null) handoffData.messageSenders.set(sourceMessageId, sourceSenderAgentId);
      if (sourceCreatedAt !== null) handoffData.messageTimes.set(sourceMessageId, sourceCreatedAt);
    }
    byObligation.set(fromKey, {
      fromKey,
      toKey,
      sourceMessageId,
      sourceMessageCode,
      sourceSenderAgentId,
      sourceCreatedAt: sourceCreatedAt?.value ?? null,
      sourceTime: sourceCreatedAt,
      sourceFromKey,
      sourceToKey,
      sourceReadable: row.sourceReadable === true,
      sourceVerified: row.sourceVerified === true,
      sourceAction: row.sourceAction === 'supersede' ? 'supersede' : null,
      verifiedByAgentId,
      authorityAgentId,
      explicit: row.explicit === true,
      createdAt: time.value,
      time,
      authorityAllowed: authorityAgentId !== null && authorityIds.has(authorityAgentId),
    });
  }
  const cycleKeys = new Set();
  for (const fromKey of byObligation.keys()) {
    const path = [];
    const pathIndex = new Map();
    let cursor = fromKey;
    while (byObligation.has(cursor)) {
      if (pathIndex.has(cursor)) {
        for (const key of path.slice(pathIndex.get(cursor))) cycleKeys.add(key);
        break;
      }
      pathIndex.set(cursor, path.length);
      path.push(cursor);
      cursor = byObligation.get(cursor).toKey;
    }
  }
  for (const key of cycleKeys) byObligation.get(key).cyclic = true;
  return byObligation;
}

function exactDisposition(disposition, handoff) {
  return (
    disposition.replyToId === handoff.id &&
    disposition.replyToCode === handoff.code &&
    disposition.workItemCode === handoff.workItemCode &&
    disposition.attempt === handoff.attempt &&
    disposition.evidenceRevision === handoff.evidenceRevision &&
    disposition.fromAgentId === handoff.recipientAgentId &&
    disposition.toAgentId === handoff.senderAgentId &&
    disposition.verifiedByAgentId !== null &&
    disposition.verifiedByAgentId !== disposition.fromAgentId &&
    disposition.verifiedByAgentId !== disposition.toAgentId &&
    disposition.contentVerified &&
    disposition.time.nanoseconds >= handoff.time.nanoseconds &&
    disposition.contentDisposition !== 'other'
  );
}

function latestDeliveryEvidence(evidence) {
  if (!evidence || evidence.length === 0) return { state: 'unknown', time: null, conflict: false, present: false };
  const last = evidence[evidence.length - 1];
  const peers = evidence.filter((entry) => entry.time.nanoseconds === last.time.nanoseconds);
  const conflict = new Set(peers.map((entry) => entry.state)).size > 1;
  return { state: conflict ? 'unknown' : last.state, time: last.time, conflict, present: true };
}

function latestExactDisposition(dispositions, handoff) {
  const exact = (dispositions ?? []).filter((entry) => exactDisposition(entry, handoff));
  if (exact.length === 0) return { value: null, conflict: false };
  const latest = exact[exact.length - 1];
  const peers = exact.filter((entry) => entry.time.nanoseconds === latest.time.nanoseconds);
  const states = new Set(peers.map((entry) => entry.contentDisposition));
  return { value: latest, conflict: states.size > 1 };
}

/**
 * Produces an oldest-first report over a complete, explicitly trusted shadow snapshot. New reports
 * for an existing key do not reset its age: age begins at the first immutable handoff for that key.
 * Only an independently verified exact reply or explicit verified supersession can change the
 * outstanding state. A blocked disposition remains outstanding.
 */
export function reconcileObligations(input) {
  const value = record(input, 'reconciliation input');
  if (!['trusted', 'unauthorized', 'unreadable', 'unknown'].includes(value.access)) {
    throw new TypeError('access must be trusted, unauthorized, unreadable, or unknown.');
  }
  if (value.access !== 'trusted') {
    return {
      schemaVersion: KING_OBLIGATION_RECONCILIATION_VERSION,
      status: 'unknown',
      reason: value.access === 'unauthorized' ? 'source-unauthorized' : 'source-unreadable',
      rows: [],
      outstanding: [],
      outstandingCount: null,
    };
  }

  const asOf = timestamp(value.asOf, 'asOf');
  const coverage = normalizeCoverage(value.coverage);
  const allComplete = COVERAGE_KEYS.every((key) => coverage[key]);
  const workItems = normalizeWorkItems(value.workItems);
  const obligations = normalizeObligations(value.obligations);
  const handoffData = normalizeHandoffs(value.handoffs, obligations, asOf);
  const delivery = normalizeDelivery(value.deliveryEvidence, handoffData, asOf);
  const dispositions = normalizeDispositions(value.dispositions, handoffData, asOf);
  const supersessions = normalizeSupersessions(
    value.supersessions,
    obligations,
    asOf,
    handoffData,
    value.authorizedSupersessionAgentIds
  );
  const rows = [];

  for (const obligation of obligations.values()) {
    const workItem = workItems.get(obligation.workItemCode);
    const handoffs = handoffData.byObligation.get(obligation.key) ?? [];
    const first = handoffs[0] ?? null;
    const latest = handoffs[handoffs.length - 1] ?? null;
    const currentAttemptMatches = workItem?.attempt === obligation.attempt;
    const currentDataKnown = workItem !== undefined && coverage.workItemsComplete;
    const handoffDataKnown = coverage.obligationsComplete && coverage.handoffsComplete && latest !== null;
    const latestRevisionMatches = latest?.evidenceRevision === obligation.evidenceRevision;
    const latestDisposition =
      latest && latestRevisionMatches && coverage.dispositionsComplete
        ? latestExactDisposition(dispositions.get(latest.id), latest)
        : { value: null, conflict: false };
    const deliveryEvidence = latest
      ? latestDeliveryEvidence(delivery.get(latest.id))
      : { state: 'unknown', time: null, conflict: false, present: false };
    const deliveryConflict =
      latestDisposition.value !== null &&
      deliveryEvidence.time !== null &&
      deliveryEvidence.time.nanoseconds >= latestDisposition.value.time.nanoseconds &&
      (deliveryEvidence.conflict || ['failed', 'pending'].includes(deliveryEvidence.state));
    const row = {
      key: obligation.key,
      workItemCode: obligation.workItemCode,
      attempt: obligation.attempt,
      evidenceRevision: obligation.evidenceRevision,
      preservedEvidenceRef: obligation.preservedEvidenceRef,
      ownerAgentId: currentDataKnown ? workItem.ownerAgentId : null,
      ownerStatus: currentDataKnown ? 'known' : 'unknown',
      workItemState: currentDataKnown ? workItem.state : null,
      currentAttempt: currentDataKnown ? workItem.attempt : null,
      openedAt: coverage.handoffsComplete ? (first?.createdAt ?? null) : null,
      ageMilliseconds:
        coverage.handoffsComplete && first && asOf.nanoseconds >= first.time.nanoseconds
          ? Number(asOf.nanoseconds - first.time.nanoseconds) / 1_000_000
          : null,
      ageNanoseconds:
        coverage.handoffsComplete && first && asOf.nanoseconds >= first.time.nanoseconds
          ? (asOf.nanoseconds - first.time.nanoseconds).toString()
          : null,
      ageStatus: coverage.handoffsComplete && first && asOf.nanoseconds >= first.time.nanoseconds ? 'known' : 'unknown',
      latestHandoff: latest
        ? { id: latest.id, code: latest.code, recipientAgentId: latest.recipientAgentId, createdAt: latest.createdAt }
        : null,
      liveHandoff: null,
      deliveryState: deliveryEvidence.state,
      deliveryEvidenceComplete: coverage.deliveryEvidenceComplete,
      nextCheckpoint: obligation.nextCheckpoint,
      blockedRoute: obligation.blockedRoute,
      disposition: null,
      state: 'unknown',
      reason: null,
      outstanding: true,
      supersededBy: null,
    };

    if (!workItem) {
      row.reason = 'current-work-item-missing';
    } else if (!currentDataKnown) {
      row.reason = 'work-item-coverage-incomplete';
    } else {
      const supersession = supersessions.get(obligation.key);
      if (supersession && coverage.supersessionsComplete && coverage.obligationsComplete && coverage.handoffsComplete) {
        const target = obligations.get(supersession.toKey);
        const verified =
          supersession.explicit &&
          supersession.sourceReadable &&
          supersession.sourceVerified &&
          supersession.sourceAction === 'supersede' &&
          supersession.sourceFromKey === obligation.key &&
          supersession.sourceToKey === supersession.toKey &&
          supersession.sourceSenderAgentId !== null &&
          supersession.sourceSenderAgentId === supersession.authorityAgentId &&
          supersession.sourceTime !== null &&
          supersession.authorityAllowed &&
          supersession.verifiedByAgentId !== null &&
          supersession.verifiedByAgentId !== supersession.authorityAgentId &&
          target.workItemCode === obligation.workItemCode &&
          target.attempt >= obligation.attempt &&
          target.attempt === workItem.attempt &&
          latest !== null &&
          (supersession.sourceTime.nanoseconds > latest.time.nanoseconds ||
            (supersession.sourceTime.nanoseconds === latest.time.nanoseconds &&
              supersession.sourceMessageId > latest.id)) &&
          !supersession.cyclic;
        if (verified) {
          row.state = 'superseded';
          row.reason = null;
          row.outstanding = false;
          row.supersededBy = supersession.toKey;
          row.liveHandoff = null;
        }
      }

      if (row.outstanding && !currentAttemptMatches) {
        row.state = 'stale-attempt';
        row.reason = 'current-attempt-differs';
        row.liveHandoff = null;
      } else if (row.outstanding && handoffDataKnown && latestRevisionMatches && coverage.dispositionsComplete) {
        if (latestDisposition.conflict || deliveryConflict) {
          row.reason = latestDisposition.conflict
            ? 'conflicting-exact-replies'
            : 'reply-conflicts-with-delivery-evidence';
          row.state = 'unknown';
          row.liveHandoff = null;
        } else if (latestDisposition.value?.contentDisposition === 'acknowledged') {
          row.state = 'acknowledged';
          row.reason = null;
          row.outstanding = false;
          row.deliveryState = 'confirmed-by-reply';
          row.disposition = 'acknowledged';
          row.liveHandoff = null;
        } else if (latestDisposition.value?.contentDisposition === 'blocked') {
          row.state = 'blocked';
          row.reason = null;
          row.disposition = 'blocked';
          row.deliveryState = 'confirmed-by-reply';
          row.liveHandoff = null;
          row.blockedRoute = latestDisposition.value.blockedRoute ?? row.blockedRoute;
          row.nextCheckpoint = latestDisposition.value.nextCheckpoint ?? row.nextCheckpoint;
        } else {
          row.state = 'open';
          row.reason = null;
          row.liveHandoff = row.latestHandoff;
        }
      } else if (row.outstanding) {
        if (latest !== null && latestRevisionMatches && !coverage.dispositionsComplete) {
          row.reason = 'disposition-coverage-incomplete';
        } else if (!coverage.supersessionsComplete) {
          row.reason = 'supersession-coverage-incomplete';
        } else if (!handoffDataKnown) {
          row.reason = latest === null ? 'handoff-missing' : 'handoff-coverage-incomplete';
        } else if (!latestRevisionMatches) {
          row.state = 'open';
          row.reason = 'current-evidence-not-handed-off';
          row.liveHandoff = null;
        } else {
          row.state = 'open';
          row.reason = null;
          row.liveHandoff = row.latestHandoff;
        }
      }

      if (
        row.outstanding &&
        supersession &&
        coverage.supersessionsComplete &&
        !row.reason &&
        !row.supersededBy &&
        latestDisposition.value === null
      ) {
        row.reason = 'supersession-not-verified';
      }
    }
    rows.push(row);
  }

  rows.sort((a, b) => {
    if (a.ageMilliseconds === null && b.ageMilliseconds !== null) return 1;
    if (a.ageMilliseconds !== null && b.ageMilliseconds === null) return -1;
    if (a.ageNanoseconds !== null && b.ageNanoseconds !== null) {
      const ageA = BigInt(a.ageNanoseconds);
      const ageB = BigInt(b.ageNanoseconds);
      if (ageA > ageB) return -1;
      if (ageA < ageB) return 1;
    }
    return a.workItemCode.localeCompare(b.workItemCode) || a.key.localeCompare(b.key);
  });
  const outstanding = rows.filter((row) => row.outstanding);
  return {
    schemaVersion: KING_OBLIGATION_RECONCILIATION_VERSION,
    status: allComplete ? 'complete' : 'incomplete',
    asOf: asOf.value,
    coverage,
    rows,
    outstanding,
    outstandingCount: coverage.obligationsComplete ? outstanding.length : null,
  };
}
