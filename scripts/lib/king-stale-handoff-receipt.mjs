/**
 * PEWORK-1138 pure fixture for a read-only stale-owner handoff receipt.
 * It consumes caller-supplied snapshots only; candidate and hold observations are scoped to
 * one ticket attempt and routing evidence is capped at 30 minutes old. It has no database,
 * filesystem, network, clock, task-transition, claim, dispatch, or publisher access.
 */

export const KING_STALE_HANDOFF_RECEIPT_VERSION = 2;
export const OWNER_ACTIVITY_WINDOW_MS = 12 * 60 * 60 * 1_000;
// Current evidence should be refreshed before human routing; active holds remain sticky.
export const MAX_ROUTING_EVIDENCE_AGE_MS = 30 * 60 * 1_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const WORK_ITEM_CODE = /^PEWORK-[1-9][0-9]*$/u;
const SHA = /^[0-9a-f]{40}$/iu;
const STATES = new Set(['Proposed', 'Claimed', 'In progress', 'Blocked', 'Review', 'Done']);
const SIGNAL_KINDS = new Set(['owner-event', 'owner-receipt', 'heartbeat', 'coordinator-reminder', 'ticket-edit']);

function record(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object.`);
  }
  return value;
}
function text(value, label, { nullable = false, max = 500 } = {}) {
  if (nullable && value === null) return null;
  if (typeof value !== 'string' || value.trim() === '' || Array.from(value).length > max) {
    throw new TypeError(`${label} must be a non-empty string of at most ${max} characters.`);
  }
  return value.trim();
}

function nullableText(value, label, max = 500) {
  return value == null ? null : text(value, label, { max });
}

function uuid(value, label, { nullable = false } = {}) {
  if (nullable && value === null) return null;
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new TypeError(`${label} must be a UUID${nullable ? ' or null' : ''}.`);
  }
  return value.toLowerCase();
}

function sha(value, label, { nullable = false } = {}) {
  if (nullable && value === null) return null;
  if (typeof value !== 'string' || !SHA.test(value)) {
    throw new TypeError(`${label} must be a 40-character commit SHA${nullable ? ' or null' : ''}.`);
  }
  return value.toLowerCase();
}

function positiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${label} must be a positive safe integer.`);
  }
  return value;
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
  if (
    zone !== 'Z' &&
    (Number(zone.slice(1, 3)) > 14 ||
      Number(zone.slice(4, 6)) > 59 ||
      (Number(zone.slice(1, 3)) === 14 && Number(zone.slice(4, 6)) !== 0))
  ) {
    throw new TypeError(`${label} has an invalid UTC offset.`);
  }

  const offsetSeconds =
    zone === 'Z' ? 0 : (zone[0] === '+' ? 1 : -1) * (Number(zone.slice(1, 3)) * 3_600 + Number(zone.slice(4, 6)) * 60);
  const epochSeconds = BigInt(calendar.getTime() / 1_000 - offsetSeconds);
  const fractionalNanoseconds = BigInt(fraction.padEnd(9, '0') || '0');
  return {
    value,
    nanoseconds: epochSeconds * 1_000_000_000n + fractionalNanoseconds,
  };
}

function normalizeIdentity(value, label) {
  const source = record(value, label);
  const code = text(source.workItemCode, `${label}.workItemCode`, { max: 30 });
  if (!WORK_ITEM_CODE.test(code)) throw new TypeError(`${label}.workItemCode is invalid.`);
  const attempt = positiveInteger(source.attempt, `${label}.attempt`);
  const ownerAgentId = uuid(source.ownerAgentId, `${label}.ownerAgentId`, { nullable: true });
  return { workItemCode: code, attempt, ownerAgentId };
}

function normalizeActivity(value, asOf) {
  if (!Array.isArray(value)) throw new TypeError('activitySignals must be an array.');
  if (value.length > 10_000) throw new RangeError('activitySignals exceeds the 10000-row fixture limit.');
  return value.map((raw, index) => {
    const row = record(raw, `activitySignals[${index}]`);
    if (!SIGNAL_KINDS.has(row.kind)) throw new TypeError(`activitySignals[${index}].kind is unsupported.`);
    const createdAt = timestamp(row.createdAt, `activitySignals[${index}].createdAt`);
    if (createdAt.nanoseconds > asOf.nanoseconds) {
      throw new Error(`activitySignals[${index}] is after the report as-of time.`);
    }
    return {
      kind: row.kind,
      workItemCode: text(row.workItemCode, `activitySignals[${index}].workItemCode`, { max: 30 }),
      attempt: positiveInteger(row.attempt, `activitySignals[${index}].attempt`),
      ownerAgentId: uuid(row.ownerAgentId, `activitySignals[${index}].ownerAgentId`, { nullable: true }),
      actorAgentId: uuid(row.actorAgentId, `activitySignals[${index}].actorAgentId`, { nullable: true }),
      createdAt,
      sourceRef: text(row.sourceRef, `activitySignals[${index}].sourceRef`, { max: 300 }),
    };
  });
}

function normalizeOwnerTenure(value, identity, asOf) {
  if (identity.ownerAgentId === null) return null;
  if (value == null) return null;
  const source = record(value, 'currentOwnerTenure');
  const scope = normalizeAttemptScope(source, 'currentOwnerTenure');
  if (!sameScope(scope, identity)) {
    throw new Error('current owner tenure does not match the ticket, attempt, and owner.');
  }
  const startedAt = timestamp(source.startedAt, 'currentOwnerTenure.startedAt');
  if (startedAt.nanoseconds > asOf.nanoseconds) {
    throw new Error('current owner tenure starts after the report as-of time.');
  }
  const evidenceRef = text(source.evidenceRef, 'currentOwnerTenure.evidenceRef', { max: 300 });
  return {
    evidence: {
      ...scope,
      startedAt: startedAt.value,
      ageMs: Number((asOf.nanoseconds - startedAt.nanoseconds) / 1_000_000n),
      evidenceRef,
    },
    startedAtNanoseconds: startedAt.nanoseconds,
  };
}

function normalizeAttemptScope(value, label) {
  const source = record(value, label);
  const workItemCode = text(source.workItemCode, `${label}.workItemCode`, { max: 30 });
  if (!WORK_ITEM_CODE.test(workItemCode)) throw new TypeError(`${label}.workItemCode is invalid.`);
  return {
    workItemCode,
    attempt: positiveInteger(source.attempt, `${label}.attempt`),
    ownerAgentId: uuid(source.ownerAgentId, `${label}.ownerAgentId`, { nullable: true }),
  };
}

function sameScope(left, right) {
  return (
    left.workItemCode === right.workItemCode &&
    left.attempt === right.attempt &&
    left.ownerAgentId === right.ownerAgentId
  );
}

function normalizeCandidateRelationship(value, candidateScope) {
  if (value == null) return null;
  const source = record(value, 'candidate.relationship');
  if (!['explicit-predecessor', 'explicit-owner-handoff', 'explicit-cross-ticket'].includes(source.kind)) {
    throw new TypeError('candidate.relationship.kind is unsupported.');
  }
  const relationship = {
    kind: source.kind,
    from: normalizeAttemptScope(source.from, 'candidate.relationship.from'),
    to: normalizeAttemptScope(source.to, 'candidate.relationship.to'),
    evidenceRef: text(source.evidenceRef, 'candidate.relationship.evidenceRef', { max: 300 }),
  };
  if (!sameScope(relationship.from, candidateScope)) {
    throw new Error('candidate relationship source does not match the candidate scope.');
  }
  if (relationship.from.workItemCode !== relationship.to.workItemCode) {
    if (relationship.kind !== 'explicit-cross-ticket') {
      throw new Error('cross-ticket candidate relationships must use explicit-cross-ticket.');
    }
  } else if (relationship.from.attempt < relationship.to.attempt) {
    if (relationship.kind !== 'explicit-predecessor') {
      throw new Error('earlier attempts must use explicit-predecessor.');
    }
  } else if (
    relationship.from.attempt === relationship.to.attempt &&
    relationship.from.ownerAgentId !== relationship.to.ownerAgentId
  ) {
    if (relationship.from.ownerAgentId === null || relationship.to.ownerAgentId === null) {
      throw new Error('same-attempt owner handoffs require identified owners at both endpoints.');
    }
    if (relationship.kind !== 'explicit-owner-handoff') {
      throw new Error('same-attempt owner changes must use explicit-owner-handoff.');
    }
  } else {
    throw new Error('candidate relationship must identify a distinct predecessor scope.');
  }
  return relationship;
}

function normalizeCandidate(value, asOf) {
  const source = record(value, 'candidate');
  if (!['none', 'preserved', 'unknown'].includes(source.status)) {
    throw new TypeError('candidate.status must be none, preserved, or unknown.');
  }
  const observedAt = timestamp(source.observedAt, 'candidate.observedAt');
  if (observedAt.nanoseconds > asOf.nanoseconds) {
    throw new Error('candidate is observed after the report as-of time.');
  }
  const candidate = {
    status: source.status,
    scope: normalizeAttemptScope(source.scope, 'candidate.scope'),
    relationship: null,
    observedAt: observedAt.value,
    freshAtSnapshot: asOf.nanoseconds - observedAt.nanoseconds <= BigInt(MAX_ROUTING_EVIDENCE_AGE_MS) * 1_000_000n,
    observationAgeMs: Number((asOf.nanoseconds - observedAt.nanoseconds) / 1_000_000n),
    authorAgentId: uuid(source.authorAgentId, 'candidate.authorAgentId', { nullable: true }),
    branchRef: nullableText(source.branchRef, 'candidate.branchRef', 300),
    patchRef: nullableText(source.patchRef, 'candidate.patchRef', 300),
    worktreePath: nullableText(source.worktreePath, 'candidate.worktreePath', 500),
    commitSha: sha(source.commitSha, 'candidate.commitSha', { nullable: true }),
    treeSha: sha(source.treeSha, 'candidate.treeSha', { nullable: true }),
    baseSha: sha(source.baseSha, 'candidate.baseSha', { nullable: true }),
    evidenceRef: nullableText(source.evidenceRef, 'candidate.evidenceRef', 300),
    accessible: source.accessible,
    currentMain: null,
  };
  if (typeof candidate.accessible !== 'boolean') throw new TypeError('candidate.accessible must be a boolean.');
  candidate.relationship = normalizeCandidateRelationship(source.relationship, candidate.scope);

  const main = record(source.currentMain, 'candidate.currentMain');
  if (typeof main.accessible !== 'boolean') {
    throw new TypeError('candidate.currentMain.accessible must be a boolean.');
  }
  if (main.containsCandidate !== null && typeof main.containsCandidate !== 'boolean') {
    throw new TypeError('candidate.currentMain.containsCandidate must be a boolean or null.');
  }
  const mainObservedAt = timestamp(main.observedAt, 'candidate.currentMain.observedAt');
  if (mainObservedAt.nanoseconds > asOf.nanoseconds) {
    throw new Error('candidate.currentMain is observed after the report as-of time.');
  }
  candidate.currentMain = {
    accessible: main.accessible,
    sha: sha(main.sha, 'candidate.currentMain.sha', { nullable: true }),
    containsCandidate: main.containsCandidate,
    observedAt: mainObservedAt.value,
    freshAtSnapshot: asOf.nanoseconds - mainObservedAt.nanoseconds <= BigInt(MAX_ROUTING_EVIDENCE_AGE_MS) * 1_000_000n,
    observationAgeMs: Number((asOf.nanoseconds - mainObservedAt.nanoseconds) / 1_000_000n),
    evidenceRef: nullableText(main.evidenceRef, 'candidate.currentMain.evidenceRef', 300),
  };
  if (
    candidate.commitSha !== null &&
    candidate.currentMain.sha === candidate.commitSha &&
    candidate.currentMain.containsCandidate === false
  ) {
    throw new Error('candidate commit SHA equals current main but containsCandidate is false.');
  }
  if (
    candidate.commitSha !== null &&
    candidate.currentMain.sha === candidate.commitSha &&
    candidate.currentMain.accessible
  ) {
    candidate.currentMain.containsCandidate = true;
  }
  if (
    candidate.currentMain.containsCandidate === true &&
    (candidate.status !== 'preserved' ||
      candidate.authorAgentId === null ||
      candidate.commitSha === null ||
      candidate.evidenceRef === null ||
      !candidate.currentMain.accessible ||
      candidate.currentMain.sha === null ||
      candidate.currentMain.evidenceRef === null)
  ) {
    throw new Error(
      'an exact current-main match requires candidate attribution, an accessible commit, and main evidence.'
    );
  }
  if (
    candidate.status === 'none' &&
    (candidate.accessible ||
      candidate.authorAgentId !== null ||
      candidate.relationship !== null ||
      candidate.branchRef !== null ||
      candidate.patchRef !== null ||
      candidate.worktreePath !== null ||
      candidate.commitSha !== null ||
      candidate.treeSha !== null ||
      candidate.baseSha !== null ||
      candidate.currentMain.containsCandidate !== null)
  ) {
    throw new Error('candidate.status none conflicts with candidate identity fields.');
  }
  return candidate;
}

function normalizeHold(value, asOf) {
  const source = record(value, 'hold');
  if (!['clear', 'active', 'unknown'].includes(source.status)) {
    throw new TypeError('hold.status must be clear, active, or unknown.');
  }
  if (!Array.isArray(source.relatedPaths)) throw new TypeError('hold.relatedPaths must be an array.');
  if (source.relatedPaths.length > 200) throw new RangeError('hold.relatedPaths exceeds the 200-path limit.');
  const observedAt = timestamp(source.observedAt, 'hold.observedAt');
  if (observedAt.nanoseconds > asOf.nanoseconds) throw new Error('hold is observed after the report as-of time.');
  const hold = {
    status: source.status,
    scope: normalizeAttemptScope(source.scope, 'hold.scope'),
    observedAt: observedAt.value,
    freshAtSnapshot: asOf.nanoseconds - observedAt.nanoseconds <= BigInt(MAX_ROUTING_EVIDENCE_AGE_MS) * 1_000_000n,
    observationAgeMs: Number((asOf.nanoseconds - observedAt.nanoseconds) / 1_000_000n),
    reason: nullableText(source.reason, 'hold.reason', 1_000),
    evidenceRef: nullableText(source.evidenceRef, 'hold.evidenceRef', 300),
    relatedPaths: source.relatedPaths.map((path, index) => text(path, `hold.relatedPaths[${index}]`, { max: 500 })),
  };
  if (hold.status === 'active' && (!hold.reason || !hold.evidenceRef)) {
    throw new Error('an active hold requires its reason and source evidence.');
  }
  return hold;
}

function isOwnerAuthored(signal, identity) {
  return (
    (signal.kind === 'owner-event' || signal.kind === 'owner-receipt' || signal.kind === 'ticket-edit') &&
    identity.ownerAgentId !== null &&
    signal.workItemCode === identity.workItemCode &&
    signal.attempt === identity.attempt &&
    signal.ownerAgentId === identity.ownerAgentId &&
    signal.actorAgentId === identity.ownerAgentId
  );
}

function formatAge(milliseconds) {
  const minutes = Math.max(0, Math.floor(milliseconds / 60_000));
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder ? `${hours}h ${remainder}m` : `${hours}h`;
}

function baseResult({ identity, item, successor, asOf }) {
  return {
    version: KING_STALE_HANDOFF_RECEIPT_VERSION,
    asOf: asOf.value,
    workItem: { ...identity, state: item.state },
    namedSuccessor: successor,
    ownerActivity: {
      status: 'unknown',
      lastOwnerActivityAt: null,
      ageMs: null,
      thresholdMs: OWNER_ACTIVITY_WINDOW_MS,
      sourceRef: null,
    },
    currentOwnerTenure: null,
    candidate: null,
    hold: null,
    hostVisibility: null,
    status: 'incomplete',
    route: 'gather-missing-proof',
    sufficientForHumanRouting: false,
    dispatchAllowed: false,
    transferCompleted: false,
    remainingProof: [],
    receiptText: null,
  };
}

function incomplete(result, reason) {
  return {
    ...result,
    status: 'incomplete',
    route: 'gather-missing-proof',
    sufficientForHumanRouting: false,
    dispatchAllowed: false,
    transferCompleted: false,
    remainingProof: [...new Set([...result.remainingProof, reason])],
    receiptText: null,
  };
}

function receiptText(result, nextStep) {
  const { workItem, namedSuccessor, ownerActivity, candidate, hostVisibility } = result;
  const candidateLocator =
    candidate.commitSha === null
      ? (candidate.patchRef ?? candidate.worktreePath)
      : (candidate.branchRef ?? candidate.patchRef ?? candidate.worktreePath);
  const candidateText =
    candidate.status === 'preserved'
      ? `candidate by ${candidate.authorAgentId}, ${candidateLocator}, commit ${candidate.commitSha ?? `uncommitted tree ${candidate.treeSha}`}`
      : 'no candidate recorded in the supplied snapshot';
  const hostText =
    hostVisibility === 'unavailable'
      ? ' host unavailable; accessible candidate evidence does not prove the worktree is absent or clean.'
      : '';
  return (
    `Proposed read-only route for ${workItem.workItemCode} attempt ${workItem.attempt}: owner ${workItem.ownerAgentId} has ${formatAge(ownerActivity.ageMs)} without a matching owner event, receipt, or edit. ` +
    `Successor for coordinator review: ${namedSuccessor.handle} (${namedSuccessor.agentId}). Next: ${nextStep}; ${candidateText}.${hostText} ` +
    'This snapshot does not change ownership or authorize implementation.'
  );
}

function proofReceiptText(result) {
  const { workItem, candidate } = result;
  return (
    `Proposed read-only verification route for ${workItem.workItemCode} attempt ${workItem.attempt}: ` +
    `candidate ${candidate.commitSha} is present in current main ${candidate.currentMain.sha}. ` +
    'Verify review and CI receipts before closure; this does not change ownership.'
  );
}

/**
 * Builds a caller-supplied, read-only routing receipt for one exact ticket/attempt.
 * Owner inactivity requires a complete activity snapshot and a matching owner-authored
 * event, receipt, or edit at least 12 hours old. Recent attributable heartbeats require a recheck;
 * coordinator reminders, stale heartbeats, and other actors'
 * ticket edits never count as owner activity. The result can suggest review only; it cannot
 * transfer ownership or dispatch work.
 */
export function buildStaleHandoffReceipt(input) {
  const source = record(input, 'input');
  if (source.version !== KING_STALE_HANDOFF_RECEIPT_VERSION) {
    throw new TypeError(`input.version must be ${KING_STALE_HANDOFF_RECEIPT_VERSION}.`);
  }
  const asOf = timestamp(source.asOf, 'asOf');
  const itemSource = record(source.workItem, 'workItem');
  if (!STATES.has(itemSource.state)) throw new TypeError('workItem.state is unsupported.');
  const identity = normalizeIdentity(itemSource, 'workItem');
  const expected = normalizeIdentity(source.expectedIdentity, 'expectedIdentity');
  const successorSource = record(source.namedSuccessor, 'namedSuccessor');
  const successor = {
    agentId: uuid(successorSource.agentId, 'namedSuccessor.agentId'),
    handle: text(successorSource.handle, 'namedSuccessor.handle', { max: 40 }),
  };
  const result = baseResult({ identity, item: itemSource, successor, asOf });

  if (
    expected.workItemCode !== identity.workItemCode ||
    expected.attempt !== identity.attempt ||
    expected.ownerAgentId !== identity.ownerAgentId
  ) {
    return {
      ...result,
      status: 'invalidated',
      route: 'refresh-owner-and-attempt',
      sufficientForHumanRouting: false,
      remainingProof: ['Refresh the exact current ticket, attempt, and owner before preparing another receipt.'],
    };
  }
  const hold = normalizeHold(source.hold, asOf);
  const holdOutput = { ...result, hold };
  if (hold.scope.workItemCode !== identity.workItemCode || hold.scope.attempt !== identity.attempt) {
    return incomplete(holdOutput, 'The hold evidence is not scoped to the current work item and attempt.');
  }
  if (hold.status === 'active') {
    return {
      ...holdOutput,
      status: 'held',
      route: 'preserve-explicit-hold',
      sufficientForHumanRouting: true,
      remainingProof: [
        hold.reason,
        ...(hold.scope.ownerAgentId === identity.ownerAgentId
          ? []
          : [
              'The active hold was recorded under a different owner; keep it in force until current-owner disposition is recorded.',
            ]),
        ...hold.relatedPaths,
      ].filter(Boolean),
      receiptText: null,
    };
  }
  if (!sameScope(hold.scope, identity)) {
    return incomplete(
      holdOutput,
      'The non-active hold evidence is not scoped to the current work item, attempt, and owner.'
    );
  }
  if (hold.status === 'unknown') return incomplete(holdOutput, 'The explicit hold/disposition check is incomplete.');
  if (!hold.evidenceRef) return incomplete(holdOutput, 'Record the source that establishes the hold check is clear.');
  if (hold.status === 'clear' && !hold.freshAtSnapshot) {
    return incomplete(holdOutput, 'The clear-hold evidence is stale; refresh the current attempt disposition.');
  }
  if (!['available', 'unavailable', 'unknown'].includes(source.hostVisibility)) {
    throw new TypeError('hostVisibility must be available, unavailable, or unknown.');
  }

  const candidate = normalizeCandidate(source.candidate, asOf);
  let output = {
    ...result,
    candidate,
    hold,
    hostVisibility: source.hostVisibility,
  };

  if (candidate.status !== 'none') {
    const candidateApplies =
      (sameScope(candidate.scope, identity) && candidate.relationship === null) ||
      (candidate.relationship !== null &&
        sameScope(candidate.relationship.to, identity) &&
        sameScope(candidate.relationship.from, candidate.scope));
    if (!candidateApplies) {
      return incomplete(
        output,
        'The candidate does not match the current owner scope and has no explicit predecessor relationship.'
      );
    }
  } else if (!sameScope(candidate.scope, identity)) {
    return incomplete(
      output,
      'The no-candidate observation is not scoped to the current work item, attempt, and owner.'
    );
  }

  if (!candidate.freshAtSnapshot) {
    return incomplete(output, 'The candidate evidence is stale; refresh candidate custody before routing.');
  }
  if (!candidate.currentMain.freshAtSnapshot) {
    return incomplete(output, 'The current-main comparison is stale; refresh the ref and candidate comparison.');
  }

  if (itemSource.state === 'Done' || candidate.currentMain.containsCandidate === true) {
    return {
      ...output,
      status: 'proof-required',
      route: 'verify-delivery-or-close',
      sufficientForHumanRouting: true,
      remainingProof: [
        'Verify the exact delivered artifact and required review/CI receipts, then close or correct the ticket.',
      ],
      receiptText: candidate.currentMain.containsCandidate === true ? proofReceiptText(output) : null,
    };
  }

  if (identity.ownerAgentId === null) return incomplete(output, 'The current item has no owner to hand off.');
  if (successor.agentId === identity.ownerAgentId) {
    return incomplete(output, 'The named successor must differ from the current owner.');
  }
  const ownerTenure = normalizeOwnerTenure(source.currentOwnerTenure, identity, asOf);
  if (ownerTenure === null) return incomplete(output, 'Record the current owner tenure before evaluating inactivity.');
  if (typeof source.ownerActivityComplete !== 'boolean') {
    throw new TypeError('ownerActivityComplete must be a boolean.');
  }
  const signals = normalizeActivity(source.activitySignals, asOf);
  const ownerSignals = signals.filter(
    (signal) => isOwnerAuthored(signal, identity) && signal.createdAt.nanoseconds > ownerTenure.startedAtNanoseconds
  );
  const latestOwnerSignal = ownerSignals
    .sort((left, right) =>
      left.createdAt.nanoseconds < right.createdAt.nanoseconds
        ? -1
        : left.createdAt.nanoseconds > right.createdAt.nanoseconds
          ? 1
          : 0
    )
    .at(-1);

  const ownerActivity = latestOwnerSignal
    ? {
        status: 'known',
        lastOwnerActivityAt: latestOwnerSignal.createdAt.value,
        ageMs: Number((asOf.nanoseconds - latestOwnerSignal.createdAt.nanoseconds) / 1_000_000n),
        thresholdMs: OWNER_ACTIVITY_WINDOW_MS,
        sourceRef: latestOwnerSignal.sourceRef,
      }
    : {
        status: 'unknown',
        lastOwnerActivityAt: null,
        ageMs: null,
        thresholdMs: OWNER_ACTIVITY_WINDOW_MS,
        sourceRef: null,
      };
  output = { ...output, ownerActivity, currentOwnerTenure: ownerTenure.evidence };

  if (!source.ownerActivityComplete) return incomplete(output, 'The owner-activity snapshot is incomplete.');
  // A recent attributable heartbeat prevents stale routing; an old heartbeat alone
  // cannot establish inactivity. Its actor and scope must match the current owner.
  const recentHeartbeat = signals.some(
    (signal) =>
      signal.kind === 'heartbeat' &&
      identity.ownerAgentId !== null &&
      signal.workItemCode === identity.workItemCode &&
      signal.attempt === identity.attempt &&
      signal.ownerAgentId === identity.ownerAgentId &&
      signal.actorAgentId === identity.ownerAgentId &&
      signal.createdAt.nanoseconds > ownerTenure.startedAtNanoseconds &&
      asOf.nanoseconds - signal.createdAt.nanoseconds < BigInt(OWNER_ACTIVITY_WINDOW_MS) * 1_000_000n
  );
  if (identity.ownerAgentId === null) return incomplete(output, 'The current item has no owner to hand off.');
  if (!latestOwnerSignal) {
    return incomplete(
      output,
      'No exact owner-authored event or receipt is available; heartbeat and other-actor edits do not prove inactivity.'
    );
  }

  if (ownerActivity.ageMs < OWNER_ACTIVITY_WINDOW_MS) {
    return {
      ...output,
      status: 'owner-active',
      route: 'keep-current-owner',
      sufficientForHumanRouting: false,
      remainingProof: [],
      receiptText: null,
    };
  }

  if (recentHeartbeat) return incomplete(output, 'A recent attributable heartbeat requires an owner activity recheck.');

  if (source.hostVisibility === 'unknown') {
    return incomplete(output, 'Host/worktree visibility is unknown; do not infer absence from a stale heartbeat.');
  }
  if (candidate.status === 'unknown')
    return incomplete(output, 'Classify the preserved candidate or explicitly document no candidate.');
  if (candidate.status === 'none') {
    if (!candidate.evidenceRef)
      return incomplete(output, 'Record the evidence source for the no-candidate observation.');
    if (source.hostVisibility !== 'available') {
      return incomplete(
        output,
        'Host is unavailable and no accessible branch/patch substitutes for worktree inspection.'
      );
    }
    if (!candidate.currentMain.accessible || !candidate.currentMain.sha || !candidate.currentMain.evidenceRef) {
      return incomplete(output, 'Record the accessible current-main ref and SHA before routing.');
    }
    return {
      ...output,
      status: 'ready',
      route: 'successor-review',
      sufficientForHumanRouting: true,
      remainingProof: ['Recheck owner, attempt, and candidate custody immediately before any implementation.'],
      receiptText: receiptText(output, 'recheck the ticket and decide whether new work is authorized'),
    };
  }

  if (!candidate.accessible)
    return incomplete(
      output,
      'The preserved candidate is not accessible; recover its branch/patch or inspect the owner worktree.'
    );
  if (
    !candidate.authorAgentId ||
    !candidate.evidenceRef ||
    !(candidate.branchRef || candidate.patchRef || candidate.worktreePath)
  ) {
    return incomplete(output, 'Preserve candidate author, ref/worktree, and exact artifact evidence before routing.');
  }
  if (
    source.hostVisibility === 'unavailable' &&
    (candidate.commitSha === null ? !candidate.patchRef : !(candidate.branchRef || candidate.patchRef))
  ) {
    return incomplete(
      output,
      'Host is unavailable and the candidate has no independently accessible branch or patch locator.'
    );
  }
  if (
    candidate.commitSha === null &&
    source.hostVisibility === 'available' &&
    !candidate.patchRef &&
    !candidate.worktreePath
  ) {
    return incomplete(
      output,
      'An uncommitted candidate needs an accessible patch or visible worktree path; a branch ref does not identify its dirty tree.'
    );
  }
  if (!candidate.currentMain.accessible || !candidate.currentMain.sha || !candidate.currentMain.evidenceRef) {
    return incomplete(
      output,
      'Compare the preserved candidate against an accessible current-main SHA before further edits.'
    );
  }
  if (candidate.commitSha === null && candidate.currentMain.containsCandidate !== null) {
    return incomplete(
      output,
      'A local uncommitted candidate needs a tree/patch comparison, not a commit-ancestry claim.'
    );
  }
  if (candidate.commitSha === null && candidate.treeSha === null) {
    return incomplete(
      output,
      'Preserve the exact uncommitted tree or patch identity before comparing it with current main.'
    );
  }
  if (candidate.commitSha !== null && candidate.currentMain.containsCandidate === null) {
    return incomplete(output, 'Record whether current main contains the exact candidate SHA.');
  }

  const nextStep =
    candidate.currentMain.containsCandidate === true
      ? 'verify delivery and close or correct the ticket'
      : 'compare the preserved candidate with current main before any further edits';
  const remainingProof = [];
  if (source.hostVisibility === 'unavailable') {
    remainingProof.push(
      'Host/worktree remains unverified; accessible branch or patch evidence does not prove there are no uncommitted owner changes.'
    );
  }
  if (candidate.currentMain.containsCandidate === false) {
    remainingProof.push(
      'Review the exact preserved candidate and record a disposition before implementing anything else.'
    );
  } else if (candidate.commitSha === null) {
    remainingProof.push(
      'Compare the exact uncommitted tree or patch with current main and record a disposition before any further edits.'
    );
  } else {
    remainingProof.push('Verify exact review, publication, and CI receipts before closure.');
  }
  return {
    ...output,
    status: candidate.currentMain.containsCandidate === true ? 'proof-required' : 'ready',
    route:
      candidate.currentMain.containsCandidate === true ? 'verify-delivery-or-close' : 'compare-candidate-before-edit',
    sufficientForHumanRouting: true,
    remainingProof,
    receiptText: receiptText(output, nextStep),
  };
}
