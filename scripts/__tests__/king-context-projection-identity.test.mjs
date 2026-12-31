// Two header rows are one row only when every stored header field is equal BEFORE the compact projection truncates it
// (PEWORK-1830). Synthetic rows only.
import { describe, expect, it } from 'vitest';

import { compactInbox, compactWorkItems, MAX_HEADER_TEXT_CHARS } from '../lib/king-context.mjs';

const SENDER = '11111111-1111-4111-8111-111111111111';
const OWNER = '22222222-2222-4222-8222-222222222222';
const STAMP = '2026-12-01T00:00:00.000Z';
const LONG = 'x'.repeat(MAX_HEADER_TEXT_CHARS);
const MARKER = 'PRIVATE-SUFFIX';

const message = (overrides = {}) => ({
  id: 1,
  code: 'PEMSG-1',
  from_agent_id: SENDER,
  to_kind: 'agent',
  kind: 'UPDATE',
  subject: 'subject',
  work_item_code: 'PEWORK-1',
  reply_to_code: null,
  pickup: null,
  created_at: STAMP,
  ...overrides,
});

const item = (overrides = {}) => ({
  id: 1,
  code: 'PEWORK-1',
  title: 'title',
  state: 'Claimed',
  owner_agent_id: OWNER,
  attempt: 1,
  lane: 'tooling',
  updated_at: STAMP,
  unresolved_dependency_count: 0,
  ...overrides,
});

const inbox = ({ recentDirect = [], oldestDirect = [], oldestBroadcast = [] }) => ({
  lanes: Object.fromEntries(
    Object.entries({ recentDirect, oldestDirect, oldestBroadcast }).map(([lane, rows]) => [
      lane,
      { rows, remaining: 0, cursor: null },
    ])
  ),
});
const workPage = (...rows) => ({ rows, remaining: 0, cursor: null });
const both = (first, second) => [
  [first, second],
  [second, first],
];

const failure = (run) => {
  try {
    run();
  } catch (error) {
    return error.message;
  }
  return null;
};

describe('compact inbox identity', () => {
  it.each(['subject', 'pickup'])('refuses two reads of one message whose %s differs past the cut', (field) => {
    const first = message({ [field]: `${LONG}a` });
    const second = message({ [field]: `${LONG}${MARKER}` });
    for (const [recent, oldest] of both(first, second)) {
      const text = failure(() => compactInbox(inbox({ recentDirect: [recent], oldestDirect: [oldest] })));
      expect(text).toBe('message id 1 has conflicting header data across lanes.');
    }
  });

  it('emits an exactly equal long row once, truncated', () => {
    const row = message({ subject: `${LONG}a`, pickup: `${LONG}b` });
    const result = compactInbox(inbox({ recentDirect: [row], oldestDirect: [{ ...row }] }));
    const envelope = JSON.parse(result.json);

    expect(envelope.duplicate_rows_removed).toBe(1);
    expect(envelope.messages).toHaveLength(1);
    expect(envelope.messages[0]).toMatchObject({ subject: LONG, subject_truncated: true, pickup_truncated: true });
  });

  it('refuses one message code on two ids, in either order, without echoing content', () => {
    const first = message({ subject: MARKER });
    const second = message({ id: 2, subject: MARKER });
    for (const rows of both(first, second)) {
      const text = failure(() => compactInbox(inbox({ recentDirect: rows })));
      expect(text).toBe('message code PEMSG-1 is reported for more than one id.');
      expect(text).not.toContain(MARKER);
    }
  });

  it('refuses one id under two message codes', () => {
    const rows = [message(), message({ code: 'PEMSG-2' })];
    expect(() => compactInbox(inbox({ recentDirect: rows }))).toThrow('conflicting header data');
  });

  it.each([
    ['recentDirect', 'broadcast'],
    ['oldestDirect', 'broadcast'],
    ['oldestBroadcast', 'agent'],
  ])('refuses a %s row addressed as %s', (lane, to_kind) => {
    const text = failure(() => compactInbox(inbox({ [lane]: [message({ to_kind, subject: MARKER })] })));
    expect(text).toBe(`PEMSG-1 audience does not match the ${lane} lane.`);
  });

  it('keeps the legacy blank reply link equal to no reply link', () => {
    const result = compactInbox(
      inbox({ recentDirect: [message({ reply_to_code: '' })], oldestDirect: [message({ reply_to_code: null })] })
    );
    expect(JSON.parse(result.json).duplicate_rows_removed).toBe(1);
  });
});

describe('compact work item identity', () => {
  it.each(['title', 'lane'])('refuses two rows of one item whose %s differs past the cut', (field) => {
    for (const rows of both(item({ [field]: `${LONG}a` }), item({ [field]: `${LONG}${MARKER}` }))) {
      const text = failure(() => compactWorkItems(workPage(...rows)));
      expect(text).toBe('work item PEWORK-1 has conflicting header data.');
    }
  });

  it('emits an exactly equal long row once', () => {
    const row = item({ title: `${LONG}a` });
    const envelope = JSON.parse(compactWorkItems(workPage(row, { ...row })).json);

    expect(envelope).toMatchObject({ returned: 1 });
    expect(envelope.work_items[0]).toMatchObject({ title: LONG, title_truncated: true });
  });

  it('refuses one row id under two codes, in either order', () => {
    for (const rows of both(item(), item({ code: 'PEWORK-2' }))) {
      expect(() => compactWorkItems(workPage(...rows))).toThrow('work item id 1 is reported under more than one code.');
    }
  });

  it('refuses one code on two row ids', () => {
    expect(() => compactWorkItems(workPage(item(), item({ id: 2 })))).toThrow(
      'work item PEWORK-1 has conflicting header data.'
    );
  });
});
