/** Read-only metrics over an explicitly supplied King snapshot. No inferred transitions or writes. */
const HOUR = 3_600_000;
const STAGES = ['review', 'publication-ready', 'verification'];

const KNOWN_STATES = new Set([
  'Proposed',
  'Claimed',
  'In progress',
  'Review',
  'Ready for publication',
  'Blocked',
  'Done',
]);

function timestamp(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59 ||
    (second || 0) > 59
  )
    return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function stageOf(item) {
  if (item.state === 'Review') return 'review';
  if (item.state === 'Ready for publication') {
    // Verification is an explicit observation supplied by the caller, never inferred from age.
    return item.stage === 'verification' ? 'verification' : 'publication-ready';
  }
  return null;
}

export function queueMetrics(snapshot, { now = Date.now(), windowHours = 24, alertHours = 8 } = {}) {
  if (
    !Number.isFinite(now) ||
    !Number.isFinite(windowHours) ||
    windowHours <= 0 ||
    !Number.isFinite(alertHours) ||
    alertHours <= 0
  )
    throw new Error('invalid time options');
  if (!snapshot || !Array.isArray(snapshot.items) || !Array.isArray(snapshot.events) || !Array.isArray(snapshot.rules))
    throw new Error('snapshot needs items, events and rules arrays');
  const asOf = timestamp(snapshot.asOf);
  const cutoff = asOf !== null && asOf <= now ? asOf : now;
  const since = timestamp(snapshot.eventsCompleteSince);
  const eventWindowComplete = asOf !== null && asOf <= now && since !== null && since <= asOf - windowHours * HOUR;
  const anomalies = [];
  const rules = new Set();
  for (const rule of snapshot.rules) {
    if (!rule || typeof rule.from_state !== 'string' || typeof rule.to_state !== 'string') {
      throw new Error('invalid rule');
    }
    const { from_state, to_state } = rule;
    if (!KNOWN_STATES.has(from_state) || !KNOWN_STATES.has(to_state)) {
      anomalies.push({ kind: 'unknown-rule-state', from_state, to_state });
      continue;
    }
    rules.add(JSON.stringify([from_state, to_state]));
  }
  const queues = Object.fromEntries(
    STAGES.map((stage) => [
      stage,
      {
        count: 0,
        unknownAge: 0,
        oldestHours: null,
        blocked: 0,
      },
    ])
  );
  const seen = new Set();
  for (const item of snapshot.items) {
    if (!item || typeof item.code !== 'string' || typeof item.state !== 'string' || seen.has(item.code)) {
      throw new Error('invalid or duplicate item');
    }
    seen.add(item.code);
    if (!KNOWN_STATES.has(item.state)) {
      anomalies.push({ code: item.code, kind: 'unknown-item-state', state: item.state });
      continue;
    }
    const stage = stageOf(item);
    if (item.state === 'Blocked') {
      const blockedStage = STAGES.includes(item.blockedStage) ? item.blockedStage : 'unknown';
      if (blockedStage !== 'unknown') queues[blockedStage].blocked++;
      anomalies.push(...(blockedStage === 'unknown' ? [{ code: item.code, kind: 'unknown-blocked-stage' }] : []));
      continue;
    }
    if (!stage) continue;
    const queue = queues[stage];
    queue.count++;
    const entered = timestamp(stage === 'verification' ? item.stageEnteredAt : item.stateEnteredAt);
    if (entered === null || entered > cutoff) {
      queue.unknownAge++;
      if (entered !== null && asOf !== null && entered > asOf) {
        anomalies.push({ code: item.code, kind: 'stage-entry-after-snapshot' });
      }
    } else {
      const age = (now - entered) / HOUR;
      queue.oldestHours = Math.max(queue.oldestHours ?? 0, age);
    }
  }
  const throughput = { review: 0, 'publication-ready': 0, done: 0 };
  let rejected = 0;
  let currentRuleMismatches = 0;
  let unknownEventTime = 0;
  const start = cutoff - windowHours * HOUR;
  const identities = new Map();
  const conflicts = new Set();
  for (const event of snapshot.events) {
    if (!event || typeof event.code !== 'string') throw new Error('invalid event');
    if (
      typeof event.id !== 'string' ||
      !/^[1-9][0-9]{0,18}$/.test(event.id) ||
      (event.id.length === 19 && event.id > '9223372036854775807')
    ) {
      anomalies.push({ code: event.code, kind: 'unknown-event-id' });
      continue;
    }
    const signature = JSON.stringify([event.code, event.kind, event.at, event.from_state, event.to_state]);
    const prior = identities.get(event.id);
    if (!prior) identities.set(event.id, { event, signature });
    else if (prior.signature !== signature) conflicts.add(event.id);
  }
  for (const id of conflicts) anomalies.push({ id, kind: 'conflicting-event-id' });
  for (const [id, { event }] of identities) {
    if (conflicts.has(id)) continue;
    const at = timestamp(event.at);
    if (at === null || at > cutoff) {
      unknownEventTime++;
      continue;
    }
    if (at <= start) continue;
    if (event.kind === 'rejected') {
      rejected++;
      continue;
    }
    if (!KNOWN_STATES.has(event.from_state) || !KNOWN_STATES.has(event.to_state)) {
      anomalies.push({ id, code: event.code, kind: 'unknown-transition-state' });
      continue;
    }
    if (event.from_state === event.to_state) continue;
    if (!rules.has(JSON.stringify([event.from_state, event.to_state]))) {
      currentRuleMismatches++;
      continue;
    }
    if (event.to_state === 'Review') throughput.review++;
    if (event.to_state === 'Ready for publication') throughput['publication-ready']++;
    if (event.to_state === 'Done') throughput.done++;
  }
  const alerts = STAGES.filter((stage) => (queues[stage].oldestHours ?? 0) >= alertHours).map((stage) => ({
    stage,
    kind: 'oldest-age',
    hours: queues[stage].oldestHours,
  }));
  if (rejected) alerts.push({ kind: 'rejected-transitions', count: rejected });
  if (currentRuleMismatches) alerts.push({ kind: 'current-rule-mismatch', count: currentRuleMismatches });
  return {
    windowHours,
    queues,
    throughput,
    rejected,
    currentRuleMismatches,
    unknownEventTime,
    anomalies,
    alerts,
    eventWindowComplete,
    partial:
      !eventWindowComplete ||
      unknownEventTime > 0 ||
      anomalies.length > 0 ||
      currentRuleMismatches > 0 ||
      STAGES.some((stage) => queues[stage].unknownAge > 0),
  };
}
