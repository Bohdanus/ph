/** Read-only metrics over an explicitly supplied King snapshot. No inferred transitions or writes. */
const HOUR = 3_600_000;
const STAGES = ['review', 'publication-ready', 'verification'];

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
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
  const rules = new Set(
    snapshot.rules.map((r) => {
      if (!r || typeof r.from_state !== 'string' || typeof r.to_state !== 'string') throw new Error('invalid rule');
      return JSON.stringify([r.from_state, r.to_state]);
    })
  );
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
  const anomalies = [];
  for (const item of snapshot.items) {
    if (!item || typeof item.code !== 'string' || typeof item.state !== 'string' || seen.has(item.code)) {
      throw new Error('invalid or duplicate item');
    }
    seen.add(item.code);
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
    if (entered === null || entered > now) queue.unknownAge++;
    else {
      const age = (now - entered) / HOUR;
      queue.oldestHours = Math.max(queue.oldestHours ?? 0, age);
    }
  }
  const throughput = { review: 0, 'publication-ready': 0, done: 0 };
  let rejected = 0;
  let disallowedRecorded = 0;
  let unknownEventTime = 0;
  const start = now - windowHours * HOUR;
  for (const event of snapshot.events) {
    if (!event || typeof event.code !== 'string') throw new Error('invalid event');
    const at = timestamp(event.at);
    if (at === null || at > now) {
      unknownEventTime++;
      continue;
    }
    if (at <= start) continue;
    if (event.kind === 'rejected') {
      rejected++;
      continue;
    }
    if (!event.from_state || !event.to_state || event.from_state === event.to_state) continue;
    if (!rules.has(JSON.stringify([event.from_state, event.to_state]))) {
      disallowedRecorded++;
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
  if (disallowedRecorded) alerts.push({ kind: 'disallowed-recorded-transitions', count: disallowedRecorded });
  return { windowHours, queues, throughput, rejected, disallowedRecorded, unknownEventTime, anomalies, alerts };
}
