import { describe, expect, it } from 'vitest';
import { MAX_ENVELOPE_BYTES, MAX_HEADER_ROWS, compactInbox } from '../lib/king-context.mjs';

const SENDER = '11111111-1111-4111-8111-111111111111';

function message(id, overrides = {}) {
  return {
    id,
    code: `PEMSG-${id}`,
    from_agent_id: SENDER,
    to_kind: 'agent',
    kind: 'REQUEST',
    subject: `Subject ${id}`,
    work_item_code: null,
    reply_to_code: null,
    pickup: null,
    created_at: '2026-12-14T09:00:00.000Z',
    ...overrides,
  };
}
const lane = (rows) => ({ rows, remaining: 0, cursor: null });
const page = (rows) => ({
  lanes: {
    recentDirect: lane(rows.slice(0, 10)),
    oldestDirect: lane(rows.slice(10, 15)),
    // The broadcast query returns broadcast rows only.
    oldestBroadcast: lane(rows.slice(15, 20).map((row) => ({ ...row, to_kind: 'broadcast' }))),
  },
});

// Twenty rows; the first `malformed` carry an unresolved link, the rest an ordinary code. `replyLength` pads one
// row's reply_to_code, which every compaction step keeps, so it moves the page size one byte per digit.
function sizedPage({ malformed, replyLength = 0, subject = 's'.repeat(180) }) {
  return page(
    Array.from({ length: MAX_HEADER_ROWS }, (_, index) =>
      message(300 + index, {
        work_item_code: index < malformed ? 'x'.repeat(500) : 'PEWORK-9',
        reply_to_code: index === 0 && replyLength > 0 ? `PEMSG-${'9'.repeat(replyLength)}` : null,
        subject: index === 19 ? 'S' : subject,
        pickup: 'p'.repeat(180),
      })
    )
  );
}

// Largest padding for which the page is still delivered. Delivered size is monotone in the padding.
function largestDeliverable(malformed) {
  let low = 0;
  let high = 4096;
  expect(compactInbox(sizedPage({ malformed, replyLength: low })).ok).toBe(true);
  expect(compactInbox(sizedPage({ malformed, replyLength: high })).ok).toBe(false);
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (compactInbox(sizedPage({ malformed, replyLength: middle })).ok) low = middle;
    else high = middle;
  }
  return low;
}

describe('review gaps in the last-resort compaction', () => {
  it('delivers a page of exactly MAX_ENVELOPE_BYTES by dropping link bodies (boundary is inclusive)', () => {
    const replyLength = largestDeliverable(8);
    const result = compactInbox(sizedPage({ malformed: 8, replyLength }));
    expect(result.ok).toBe(true);
    expect(JSON.parse(result.json).work_item_links_compacted).toBe(true);
    expect(result.bytes).toBe(MAX_ENVELOPE_BYTES);
    expect(result.bytes).toBe(Buffer.byteLength(result.json, 'utf8'));
    expect(compactInbox(sizedPage({ malformed: 8, replyLength: replyLength + 1 })).ok).toBe(false);
  });

  it('drops the link bodies for a single malformed link too, when that is the only way to fit', () => {
    // Pages with one malformed link that fit only without its body exist: scan the padding for one.
    let engaged = false;
    for (let replyLength = 0; replyLength <= 4096 && !engaged; replyLength += 1) {
      const result = compactInbox(sizedPage({ malformed: 1, replyLength }));
      if (!result.ok) break;
      engaged = JSON.parse(result.json).work_item_links_compacted === true;
    }
    expect(engaged).toBe(true);
  });

  it('flags the compaction, empties every text field and keeps every other row field', () => {
    const rows = sizedPage({ malformed: 8 });
    const input = [
      ...rows.lanes.recentDirect.rows,
      ...rows.lanes.oldestDirect.rows,
      ...rows.lanes.oldestBroadcast.rows,
    ];
    const result = compactInbox(rows);
    expect(result.ok).toBe(true);
    const out = JSON.parse(result.json);
    expect(out.work_item_links_compacted).toBe(true);
    expect(out.text_compacted).toBe(true);
    expect(out.messages).toHaveLength(MAX_HEADER_ROWS);
    for (const row of out.messages) {
      const source = input.find((candidate) => candidate.id === row.id);
      expect(row).toMatchObject({
        id: source.id,
        code: source.code,
        from_agent_id: source.from_agent_id,
        to_kind: source.to_kind,
        kind: source.kind,
        reply_to_code: null,
        created_at: source.created_at,
        subject: '',
        subject_truncated: true,
        pickup: '',
        pickup_truncated: true,
        lane: '',
        lane_truncated: true,
      });
    }
    // A one-character field is emptied as well, not just the long ones.
    expect(out.messages.find((row) => row.id === 319)).toMatchObject({ subject: '', subject_truncated: true });
  });
});
