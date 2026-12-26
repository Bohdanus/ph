import { describe, expect, it, vi } from 'vitest';
import { queueMetrics } from '../lib/king-queue-metrics.mjs';
import { run, watchSnapshot } from '../king-queue-metrics.mjs';

const now = Date.parse('2026-12-22T12:00:00Z');
const at = (hours) => new Date(now - hours * 3600000).toISOString();
const rules = [
  { from_state: 'In progress', to_state: 'Review' },
  { from_state: 'Review', to_state: 'Ready for publication' },
  { from_state: 'Ready for publication', to_state: 'Done' },
];

describe('King queue metrics', () => {
  it('separates observed verification, publication and review without inferring unknown ages', () => {
    const snapshot = {
      rules,
      events: [],
      items: [
        { code: 'A', state: 'Review', stateEnteredAt: at(9) },
        { code: 'B', state: 'Ready for publication', stateEnteredAt: at(4) },
        { code: 'C', state: 'Ready for publication', stage: 'verification', stageEnteredAt: at(2) },
        { code: 'D', state: 'Review', stateEnteredAt: at(-1) },
        { code: 'E', state: 'Blocked', blockedStage: 'verification' },
        { code: 'F', state: 'Blocked' },
      ],
    };
    const before = structuredClone(snapshot);
    const result = queueMetrics(snapshot, { now });
    expect(result.queues.review).toMatchObject({ count: 2, unknownAge: 1, oldestHours: 9 });
    expect(result.queues['publication-ready']).toMatchObject({ count: 1, oldestHours: 4 });
    expect(result.queues.verification).toMatchObject({ count: 1, oldestHours: 2, blocked: 1 });
    expect(result.alerts).toContainEqual({ stage: 'review', kind: 'oldest-age', hours: 9 });
    expect(result.anomalies).toEqual([{ code: 'F', kind: 'unknown-blocked-stage' }]);
    expect(snapshot).toEqual(before);
  });

  it('counts valid throughput separately from explicit rejections and illegal recorded transitions', () => {
    const events = [
      { code: 'A', from_state: 'In progress', to_state: 'Review', at: at(1) },
      { code: 'A', from_state: 'Review', to_state: 'Ready for publication', at: at(1) },
      { code: 'A', from_state: 'Ready for publication', to_state: 'Done', at: at(1) },
      { code: 'B', from_state: 'Review', to_state: 'Done', at: at(1) },
      { code: 'C', kind: 'rejected', at: at(1) },
      { code: 'D', from_state: 'In progress', to_state: 'Review', at: at(25) },
      { code: 'E', at: 'invalid' },
    ].map((event, index) => ({ ...event, id: String(index + 1) }));
    const result = queueMetrics({ items: [], events, rules }, { now });
    expect(result.throughput).toEqual({ review: 1, 'publication-ready': 1, done: 1 });
    expect(result).toMatchObject({ rejected: 1, currentRuleMismatches: 1, unknownEventTime: 1 });
    expect(result.alerts.map((a) => a.kind)).toEqual(['rejected-transitions', 'current-rule-mismatch']);
  });

  it('rejects duplicate items and malformed input', () => {
    expect(() =>
      queueMetrics({
        rules,
        events: [],
        items: [
          { code: 'A', state: 'Review' },
          { code: 'A', state: 'Done' },
        ],
      })
    ).toThrow();
    expect(() => queueMetrics({ items: [] })).toThrow();
    const stderr = { write: vi.fn() };
    expect(run(['bad.json'], { read: () => '{', stderr })).toBe(2);
    expect(stderr.write).toHaveBeenCalled();
  });
});

it('deduplicates bigint event IDs and reports unknown states and conflicting identities', () => {
  const event = { id: '9007199254740993', code: 'A', ...rules[0], at: at(1) };
  const distinct = { ...event, id: '9007199254740992' };
  const snapshot = { items: [{ code: 'B', state: 'Rogue' }], events: [event, event, distinct], rules };
  const counted = queueMetrics(snapshot, { now });
  expect(counted.throughput.review).toBe(2);
  expect(counted.partial).toBe(true);
  expect(counted.anomalies).toContainEqual({ code: 'B', kind: 'unknown-item-state', state: 'Rogue' });

  const conflict = { ...event, code: 'C' };
  const refused = queueMetrics({ ...snapshot, events: [event, conflict, distinct] }, { now });
  expect(refused.throughput.review).toBe(1);
  expect(refused.anomalies).toContainEqual({ id: event.id, kind: 'conflicting-event-id' });
});

it('requires explicit event coverage and uses snapshot time for throughput', () => {
  const snapshot = { items: [], events: [], rules, asOf: at(1), eventsCompleteSince: at(25) };
  expect(queueMetrics(snapshot, { now })).toMatchObject({ eventWindowComplete: true, partial: false });
  expect(queueMetrics({ ...snapshot, eventsCompleteSince: at(24) }, { now })).toMatchObject({
    eventWindowComplete: false,
    partial: true,
  });
  const event = { id: '1', code: 'A', ...rules[0], at: at(0.5) };
  expect(queueMetrics({ ...snapshot, events: [event] }, { now })).toMatchObject({
    unknownEventTime: 1,
    partial: true,
  });
});

it.each(['2026-02-30T12:00:00Z', '2026-12-22T24:00:00Z', '2026-12-22T12:00:00'])(
  'treats malformed calendar timestamp %s as unknown',
  (at) => {
    const event = { id: '1', code: 'A', ...rules[0], at };
    const result = queueMetrics({ items: [], events: [event], rules }, { now });
    expect(result.unknownEventTime).toBe(1);
    expect(result.throughput.review).toBe(0);
  }
);

it('reports malformed replacement and recovery without re-emitting a stale report', () => {
  const stdout = { write: vi.fn() };
  const stderr = { write: vi.fn() };
  const statuses = [];
  const watch = vi.fn();
  const unwatch = vi.fn();
  let bytes = JSON.stringify({ items: [], events: [], rules });
  const stop = watchSnapshot('snapshot.json', {
    watch,
    unwatch,
    readSnapshot: (argv) => run(argv, { read: () => bytes, stdout, stderr }),
    onStatus: (status) => statuses.push(status),
  });
  const refresh = watch.mock.calls[0][2];
  bytes = '{';
  refresh();
  expect(stdout.write).toHaveBeenCalledTimes(1);
  expect(stderr.write).toHaveBeenCalledTimes(1);
  bytes = JSON.stringify({ items: [], events: [], rules });
  refresh();
  expect(statuses).toEqual([0, 2, 0]);
  expect(stdout.write).toHaveBeenCalledTimes(2);
  stop();
  expect(unwatch).toHaveBeenCalledWith('snapshot.json', refresh);
});

it('rejects stage entry after the snapshot while aging valid entries against the wall clock', () => {
  const snapshot = {
    rules,
    events: [],
    asOf: at(4),
    eventsCompleteSince: at(28),
    items: [
      { code: 'A', state: 'Review', stateEnteredAt: at(2) },
      { code: 'B', state: 'Review', stateEnteredAt: at(5) },
    ],
  };
  const result = queueMetrics(snapshot, { now });
  expect(result.queues.review).toMatchObject({ count: 2, unknownAge: 1, oldestHours: 5 });
  expect(result.anomalies).toContainEqual({ code: 'A', kind: 'stage-entry-after-snapshot' });
  expect(result.partial).toBe(true);
});

it('does not count unknown transition states even with a matching rule', () => {
  const rule = { from_state: 'Rogue', to_state: 'Review' };
  const events = [{ id: '1', code: 'A', at: at(2), ...rule }];
  const result = queueMetrics(
    {
      items: [],
      events,
      rules: [rule],
      asOf: at(1),
      eventsCompleteSince: at(25),
    },
    { now }
  );
  expect(result.throughput.review).toBe(0);
  expect(result.currentRuleMismatches).toBe(0);
  expect(result.anomalies).toContainEqual({ id: '1', code: 'A', kind: 'unknown-transition-state' });
  expect(result.partial).toBe(true);
});
