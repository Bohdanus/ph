import { describe, expect, it } from 'vitest';
import {
  KING_QUERY_PACK,
  MAX_ENVELOPE_BYTES,
  MAX_HEADER_ROWS,
  addSeenMessageIds,
  compactInbox,
  compactWorkItems,
} from '../lib/king-context.mjs';

// Anonymised exact shapes of the live 14 Dec read: one legacy review-card link (PEWORK-R7) and
// two empty-string links sat among otherwise valid unACKed direct messages. Every identifier
// below is invented; nothing here is read from or sent to King.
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

function lane(rows, extra = {}) {
  return { rows, remaining: 0, cursor: null, ...extra };
}

function page(recentDirect, extras = {}) {
  return {
    lanes: {
      recentDirect: lane(recentDirect, extras.recentDirect),
      oldestDirect: lane(extras.oldestDirectRows ?? [], extras.oldestDirect),
      // The broadcast query returns broadcast rows only.
      oldestBroadcast: lane(
        (extras.oldestBroadcastRows ?? []).map((row) => ({ ...row, to_kind: 'broadcast' })),
        extras.oldestBroadcast
      ),
    },
  };
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function parsed(input) {
  const result = compactInbox(input);
  expect(result.ok, result.json.slice(0, 300)).toBe(true);
  expect(result.bytes).toBeLessThanOrEqual(MAX_ENVELOPE_BYTES);
  return JSON.parse(result.json);
}

function mixedPage() {
  return page([
    message(1830, { work_item_code: 'PEWORK-7', subject: 'ordinary linked message' }),
    message(1836, { work_item_code: 'PEWORK-R7', subject: 'legacy review card link' }),
    message(1650, { work_item_code: '', subject: 'blank link one' }),
    message(1601, { work_item_code: '', subject: 'blank link two', created_at: '2026-12-13T09:00:00.000Z' }),
    message(1840, {
      kind: 'BLOCKER',
      work_item_code: 'PEWORK-12',
      subject: 'URGENT valid message after the legacy links',
    }),
  ]);
}

describe('legacy and blank work_item_code links on inbox messages', () => {
  it('renders a mixed direct page: ordinary, exact PEWORK-R7, blank links and a following urgent message', () => {
    const envelope = parsed(mixedPage());

    expect(envelope.messages.map((m) => m.code)).toEqual([
      'PEMSG-1830',
      'PEMSG-1836',
      'PEMSG-1650',
      'PEMSG-1601',
      'PEMSG-1840',
    ]);
    const byCode = Object.fromEntries(envelope.messages.map((m) => [m.code, m]));
    expect(byCode['PEMSG-1830'].work_item_code).toBe('PEWORK-7');
    expect(byCode['PEMSG-1830']).not.toHaveProperty('work_item_link');
    expect(byCode['PEMSG-1836'].work_item_code).toBe('PEWORK-R7');
    expect(byCode['PEMSG-1836'].work_item_link).toEqual({ status: 'legacy_supported' });
    expect(byCode['PEMSG-1650'].work_item_code).toBeNull();
    expect(byCode['PEMSG-1650'].work_item_link).toEqual({ status: 'blank_normalized' });
    expect(byCode['PEMSG-1601'].work_item_code).toBeNull();
    expect(byCode['PEMSG-1840']).toMatchObject({ kind: 'BLOCKER', work_item_code: 'PEWORK-12' });
    expect(byCode['PEMSG-1840']).not.toHaveProperty('work_item_link');

    // Blank links are reported, never silently dropped; PEWORK-R7 is supported, not a problem.
    expect(envelope.work_item_link_diagnostics).toEqual([
      { id: 1650, code: 'PEMSG-1650', status: 'blank_normalized' },
      { id: 1601, code: 'PEMSG-1601', status: 'blank_normalized' },
    ]);
    expect(envelope.unresolved_work_item_links).toBe(0);
    expect(envelope.ack_or_claim_performed).toBe(false);
  });

  it('keeps an unknown malformed link as an explicit unresolved diagnostic that cannot admit work', () => {
    const envelope = parsed(
      page([
        message(1700, { work_item_code: 'PEWORK-R70', subject: 'unknown legacy shape' }),
        message(1701, { kind: 'BLOCKER', work_item_code: 'PEWORK-3', subject: 'urgent and valid' }),
      ])
    );

    const bad = envelope.messages.find((m) => m.code === 'PEMSG-1700');
    expect(bad.work_item_code).toBeNull();
    expect(bad.work_item_link).toEqual({
      status: 'unresolved',
      reason: 'invalid_format',
      followed: false,
      value_preview: 'PEWORK-R70',
      value_chars: 10,
    });
    expect(envelope.work_item_link_diagnostics).toEqual([
      { id: 1700, code: 'PEMSG-1700', status: 'unresolved', reason: 'invalid_format' },
    ]);
    expect(envelope.unresolved_work_item_links).toBe(1);
    // Nothing downstream can mistake the raw string for a lookup key.
    expect(envelope.messages.filter((m) => m.work_item_code !== null).map((m) => m.work_item_code)).toEqual([
      'PEWORK-3',
    ]);
    // The rest of the page stays readable.
    expect(envelope.messages.find((m) => m.code === 'PEMSG-1701')).toMatchObject({ kind: 'BLOCKER' });
  });

  it('reports the exact failure shape of the old formatter as a diagnostic instead of throwing', () => {
    expect(() => compactInbox(mixedPage())).not.toThrow();
  });

  it('leaves ordinary PEWORK-N and null links byte-for-byte unchanged', () => {
    const result = compactInbox(
      page([message(5, { work_item_code: 'PEWORK-9' }), message(6, { work_item_code: null })])
    );
    const envelope = JSON.parse(result.json);

    expect(Object.keys(envelope)).toEqual([
      'schema_version',
      'data_trust',
      'handling',
      'messages',
      'lanes',
      'duplicate_rows_removed',
      'ack_or_claim_performed',
    ]);
    expect(Object.keys(envelope.messages[0])).toEqual([
      'id',
      'code',
      'lane',
      'from_agent_id',
      'to_kind',
      'kind',
      'subject',
      'subject_truncated',
      'work_item_code',
      'reply_to_code',
      'pickup',
      'pickup_truncated',
      'created_at',
    ]);
    expect(envelope.messages.map((m) => m.work_item_code)).toEqual(['PEWORK-9', null]);
  });

  it('treats an exactly empty reply_to_code as no reply target instead of failing the page (PEWORK-399)', () => {
    const result = compactInbox(page([message(10, { reply_to_code: '' }), message(11, { reply_to_code: 'PEMSG-7' })]));
    const parsed = JSON.parse(result.json);
    expect(result.ok).toBe(true);
    expect(parsed.messages.map((m) => m.reply_to_code)).toEqual([null, 'PEMSG-7']);
    expect(() => compactInbox(page([message(12, { reply_to_code: ' ' })]))).toThrow(/reply_to_code/);
  });

  it('still refuses foreign audiences, bad senders, other bad fields and conflicting ids', () => {
    const legacy = { work_item_code: 'PEWORK-R7' };
    expect(() => compactInbox(page([message(10, { ...legacy, to_kind: 'team' })]))).toThrow(/audience kind/);
    expect(() => compactInbox(page([message(10, { ...legacy, from_agent_id: 'not-a-uuid' })]))).toThrow(/sender/);
    expect(() => compactInbox(page([message(10, { ...legacy, kind: 'ORDER' })]))).toThrow(/message kind/);
    expect(() => compactInbox(page([message(10, { ...legacy, reply_to_code: 'PEMSG-0' })]))).toThrow(/reply_to_code/);
    expect(() => compactInbox(page([message(10, { work_item_code: '', code: 'PEMSG-x' })]))).toThrow(/PEMSG code/);

    const conflictingSubject = page([message(10, legacy)], {
      oldestDirectRows: [message(10, { ...legacy, subject: 'different subject' })],
    });
    expect(() => compactInbox(conflictingSubject)).toThrow(/message id 10 has conflicting header data/);

    // The same id seen once with the legacy link and once with none is a conflict, not a merge.
    const conflictingLink = page([message(10, legacy)], { oldestDirectRows: [message(10)] });
    expect(() => compactInbox(conflictingLink)).toThrow(/message id 10 has conflicting header data/);

    const conflictingBlank = page([message(10, { work_item_code: '' })], { oldestDirectRows: [message(10)] });
    expect(() => compactInbox(conflictingBlank)).toThrow(/message id 10 has conflicting header data/);
  });

  it('deduplicates identical legacy rows across lanes and reports one diagnostic', () => {
    const blank = message(20, { work_item_code: '' });
    const legacy = message(21, { work_item_code: 'PEWORK-R7' });
    const bad = message(22, { work_item_code: 'nope' });
    const envelope = parsed(page([blank, legacy, bad], { oldestDirectRows: [blank, legacy, bad] }));

    expect(envelope.messages).toHaveLength(3);
    expect(envelope.duplicate_rows_removed).toBe(3);
    expect(envelope.work_item_link_diagnostics.map((d) => d.id)).toEqual([20, 22]);
    expect(envelope.unresolved_work_item_links).toBe(1);
  });

  it('does not mutate its input, repeats byte-identically on retry, and keeps counts and continuation', () => {
    const input = deepFreeze(
      page(
        [
          message(30, { work_item_code: 'PEWORK-R7' }),
          message(31, { work_item_code: '' }),
          message(32, { work_item_code: 'PEWORK-0' }),
        ],
        {
          recentDirect: { remaining: 7, cursor: 'recent-opaque' },
          oldestDirectRows: [message(33, { work_item_code: 'PEWORK-9' })],
          oldestDirect: { remaining: 4, cursor: 'oldest-opaque' },
        }
      )
    );

    const first = compactInbox(input);
    const second = compactInbox(structuredClone(input));
    expect(second.json).toBe(first.json);

    const envelope = JSON.parse(first.json);
    expect(envelope.lanes.recentDirect).toEqual({ returned: 3, remaining: 7, has_more: true, cursor: 'recent-opaque' });
    expect(envelope.lanes.oldestDirect).toEqual({ returned: 1, remaining: 4, has_more: true, cursor: 'oldest-opaque' });
    expect(envelope.unresolved_work_item_links).toBe(1);
    expect(envelope.work_item_link_diagnostics.map((d) => d.id)).toEqual([31, 32]);

    // Seen means rendered, never ACKed: the page itself stays unACKed work, and the retry still
    // reports the same diagnostics for the rows that were seen.
    const seen = addSeenMessageIds([], input.lanes.recentDirect.rows);
    expect(seen).toEqual([30, 31, 32]);
    expect(envelope.ack_or_claim_performed).toBe(false);
    const retry = JSON.parse(compactInbox(structuredClone(input)).json);
    expect(retry.work_item_link_diagnostics).toEqual(envelope.work_item_link_diagnostics);
  });

  it('keeps every unresolved diagnostic visible when text compaction is needed to fit the byte budget', () => {
    const rows = Array.from({ length: 10 }, (_, index) =>
      message(100 + index, { work_item_code: '\u0000'.repeat(500), subject: 's'.repeat(180), pickup: 'p'.repeat(180) })
    );
    const result = compactInbox(page(rows));

    expect(result.ok).toBe(true);
    expect(result.bytes).toBeLessThanOrEqual(MAX_ENVELOPE_BYTES);
    const out = JSON.parse(result.json);
    expect(out.text_compacted).toBe(true);
    expect(out.messages).toHaveLength(10);
    expect(out.work_item_link_diagnostics.map((d) => d.id)).toEqual(rows.map((r) => r.id));
    expect(out.unresolved_work_item_links).toBe(10);
    for (const m of out.messages) {
      expect(m.work_item_code).toBeNull();
      expect(m.work_item_link).toMatchObject({ status: 'unresolved', followed: false, value_chars: 500 });
    }
  });

  it('shrinks the diagnostic preview, not the diagnostic, when the page only fits at the smallest text limit', () => {
    const rows = Array.from({ length: 14 }, (_, index) =>
      message(400 + index, { work_item_code: 'x'.repeat(500), subject: 's'.repeat(180), pickup: 'p'.repeat(180) })
    );
    const result = compactInbox(page(rows.slice(0, 10), { oldestDirectRows: rows.slice(10) }));

    expect(result.ok).toBe(true);
    expect(result.bytes).toBeLessThanOrEqual(MAX_ENVELOPE_BYTES);
    const out = JSON.parse(result.json);
    expect(out.work_item_link_diagnostics).toHaveLength(14);
    for (const m of out.messages) {
      expect(m.work_item_link).toMatchObject({ status: 'unresolved', value_chars: 500, value_preview: '' });
    }
  });

  it('counts value_chars and the preview in code points, not UTF-16 units', () => {
    const value = '\u{1F600}'.repeat(30);
    const [row] = parsed(page([message(46, { work_item_code: value })])).messages;
    expect(row.work_item_link.value_chars).toBe(30);
    expect(Array.from(row.work_item_link.value_preview)).toHaveLength(24);
  });

  it('keeps a worst-case page with many malformed links by dropping the link bodies, not the page', () => {
    const rows = Array.from({ length: MAX_HEADER_ROWS }, (_, index) =>
      message(300 + index, {
        work_item_code:
          index < 8 ? (index === 7 ? '' : index % 2 === 0 ? '\u0000'.repeat(300) : 'not a code ' + index) : 'PEWORK-9',
        subject: 's'.repeat(180),
        pickup: 'p'.repeat(180),
      })
    );
    const result = compactInbox(
      page(rows.slice(0, 10), { oldestDirectRows: rows.slice(10, 15), oldestBroadcastRows: rows.slice(15, 20) })
    );

    expect(result.ok, result.json.slice(0, 200)).toBe(true);
    expect(result.bytes).toBeLessThanOrEqual(MAX_ENVELOPE_BYTES);
    const out = JSON.parse(result.json);
    expect(out.messages).toHaveLength(20);
    expect(out.work_item_link_diagnostics.map((d) => d.id)).toEqual([300, 301, 302, 303, 304, 305, 306, 307]);
    expect(out.unresolved_work_item_links).toBe(7);
    expect(out.work_item_links_compacted).toBe(true);
    for (const m of out.messages) {
      expect(m).not.toHaveProperty('work_item_link');
      expect(m.work_item_code).toBe(m.id < 308 ? null : 'PEWORK-9');
    }
  });

  it('keeps legacy_supported links when it has to drop the malformed link bodies', () => {
    const rows = Array.from({ length: MAX_HEADER_ROWS }, (_, index) =>
      message(300 + index, {
        work_item_code: index === 0 ? 'PEWORK-R7' : index < 11 ? '\u0000'.repeat(300) : null,
        subject: 's'.repeat(180),
        pickup: 'p'.repeat(180),
      })
    );
    const result = compactInbox(
      page(rows.slice(0, 10), { oldestDirectRows: rows.slice(10, 15), oldestBroadcastRows: rows.slice(15, 20) })
    );
    expect(result.ok).toBe(true);
    const out = JSON.parse(result.json);
    expect(out.messages.find((m) => m.id === 300).work_item_link).toEqual({ status: 'legacy_supported' });
    expect(out.work_item_links_compacted).toBe(true);
    expect(out.work_item_link_diagnostics).toHaveLength(10);
  });

  it('replaces control, bidi, zero-width and line-separator characters in the link preview', () => {
    const value = 'a\u001b[31m\u0000\u007f\u009b\u202e\u200b\u2028\u2029\ufeffz';
    const [row] = parsed(page([message(47, { work_item_code: value })])).messages;
    expect(row.work_item_link.value_preview).toBe('a\uFFFD[31m' + '\uFFFD'.repeat(8) + 'z');
    expect(row.work_item_link.value_preview.startsWith('a')).toBe(true);
    expect(row.work_item_link.value_chars).toBe(Array.from(value).length);
  });

  it('keeps joiners, tag characters, variation selectors, soft hyphens and Persian text in the preview', () => {
    for (const value of [
      '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}',
      '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}',
      '\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645',
      'soft\u00ADhyphen \u2764\uFE0F',
    ]) {
      const [row] = parsed(page([message(49, { work_item_code: value })])).messages;
      expect(row.work_item_link.value_preview).toBe(Array.from(value).slice(0, 24).join(''));
    }
  });

  it('still replaces bidi controls, byte order marks and zero-width spaces in the preview', () => {
    const value = 'a\u202Ab\u202Ec\u2066d\u2069e\u200Ef\u200Fg\uFEFFh\u200Bi';
    const [row] = parsed(page([message(50, { work_item_code: value })])).messages;
    expect(row.work_item_link.value_preview).toBe('a\uFFFDb\uFFFDc\uFFFDd\uFFFDe\uFFFDf\uFFFDg\uFFFDh\uFFFDi');
  });

  it('keeps ordinary printable text in the link preview unchanged', () => {
    const [row] = parsed(page([message(48, { work_item_code: 'PEWORK-R70 caf\u00e9 \u{1F600}' })])).messages;
    expect(row.work_item_link.value_preview).toBe('PEWORK-R70 caf\u00e9 \u{1F600}');
  });

  it('fails explicitly, counting the diagnostics it could not emit, when a full page cannot fit', () => {
    const rows = Array.from({ length: MAX_HEADER_ROWS }, (_, index) =>
      message(300 + index, {
        work_item_code: '\u0000'.repeat(300),
        reply_to_code: `PEMSG-${'9'.repeat(400)}`,
        subject: 's'.repeat(180),
        pickup: 'p'.repeat(180),
      })
    );
    const result = compactInbox(
      page(rows.slice(0, 10), { oldestDirectRows: rows.slice(10, 15), oldestBroadcastRows: rows.slice(15, 20) })
    );

    expect(result.ok).toBe(false);
    expect(result.bytes).toBeLessThanOrEqual(MAX_ENVELOPE_BYTES);
    expect(JSON.parse(result.json)).toMatchObject({
      error: 'envelope_too_large',
      rows_not_emitted: 20,
      work_item_link_diagnostics_not_emitted: 20,
    });
  });

  it('rejects duplicate IDs whose original links differ even when their diagnostics match', () => {
    const prefix = 'x'.repeat(24);
    for (const [first, second] of [
      [prefix + 'a', prefix + 'b'],
      [1, 2],
      [false, 0],
    ]) {
      const input = page([message(30, { work_item_code: first })], {
        oldestDirectRows: [message(30, { work_item_code: second })],
      });
      expect(() => compactInbox(input)).toThrow(/message id 30 has conflicting header data/);
    }
  });
});

describe('hostile work_item_code values on inbox messages', () => {
  const REJECTED_STRINGS = [
    ' PEWORK-R7',
    'PEWORK-R7 ',
    'PEWORK-R7\n',
    '\tPEWORK-R7',
    'pework-r7',
    'Pework-R7',
    'PEWORK-r7',
    'PEWORK-R70',
    'PEWORK-R07',
    'PEWORK-R6',
    'PEWORK-R8',
    'PEWORK-R',
    'PEWORK-',
    'PEWORK-0',
    'PEWORK-01',
    'PEWORK--1',
    'PEWORK-+1',
    'PEWORK-1.5',
    'PEWORK-1e3',
    'PEWORK-0x10',
    'PEWORK-1 ',
    ' ',
    'PEWORK-１',
    'РEWORK-R7',
    'PEWORK‑R7',
    'PEWORK-R7​',
    'PEWORK-R7\u0000',
    '\u0000',
    'PEWORK-R7,PEWORK-1',
    'PEWORK-R7;DROP',
    'x'.repeat(10_000),
    `PEWORK-R7${'7'.repeat(10_000)}`,
    '-1',
    '1',
  ];

  it.each(REJECTED_STRINGS.map((value) => [JSON.stringify(value).slice(0, 40), value]))(
    'string %s stays an unresolved diagnostic, never a link',
    (_label, value) => {
      const envelope = parsed(page([message(40, { work_item_code: value })]));
      const [row] = envelope.messages;
      expect(row.work_item_code).toBeNull();
      expect(row.work_item_link).toMatchObject({ status: 'unresolved', reason: 'invalid_format', followed: false });
      expect(row.work_item_link.value_chars).toBe(Array.from(value).length);
      expect(Array.from(row.work_item_link.value_preview).length).toBeLessThanOrEqual(24);
      expect(envelope.unresolved_work_item_links).toBe(1);
      expect(envelope.work_item_link_diagnostics).toEqual([
        { id: 40, code: 'PEMSG-40', status: 'unresolved', reason: 'invalid_format' },
      ]);
    }
  );

  const REJECTED_TYPES = [
    ['number', 7],
    ['zero', 0],
    ['negative number', -5],
    ['huge number', 1e308],
    ['boolean true', true],
    ['boolean false', false],
    ['object', { code: 'PEWORK-R7' }],
    ['array', ['PEWORK-R7']],
    ['empty array', []],
    ['bigint', 7n],
    ['array that coerces to a valid code', ['PEWORK-1']],
    ['object whose toString yields a valid code', { toString: () => 'PEWORK-9' }],
    ['boxed string holding a valid code', new String('PEWORK-9')],
  ];

  it.each(REJECTED_TYPES)('%s stays an unresolved diagnostic with a type reason', (_label, value) => {
    const result = compactInbox(page([message(41, { work_item_code: value })]));
    const envelope = JSON.parse(result.json);
    const [row] = envelope.messages;
    expect(row.work_item_code).toBeNull();
    expect(row.work_item_link).toMatchObject({ status: 'unresolved', reason: 'invalid_type', followed: false });
    expect(row.work_item_link).not.toHaveProperty('value_preview');
    expect(envelope.unresolved_work_item_links).toBe(1);
  });

  it('accepts only the exact PEWORK-R7 string and the ordinary positive-integer shape', () => {
    for (const value of ['PEWORK-R7', 'PEWORK-1', 'PEWORK-123456']) {
      const [row] = parsed(page([message(42, { work_item_code: value })])).messages;
      expect(row.work_item_code).toBe(value);
    }
  });

  it('treats undefined and null as no link without a diagnostic', () => {
    const envelope = parsed(page([message(43, { work_item_code: undefined }), message(44, { work_item_code: null })]));
    expect(envelope.messages.map((m) => m.work_item_code)).toEqual([null, null]);
    expect(envelope).not.toHaveProperty('work_item_link_diagnostics');
  });

  it('counts exactly one blank-link diagnostic as not emitted when the envelope is too large', () => {
    // A single blank link (one diagnostic) on a row whose other field overflows the envelope: the size error must still
    // say that one link diagnostic was not emitted, not drop the count because it is not above one.
    const result = compactInbox(
      page([message(46, { work_item_code: '', reply_to_code: `PEMSG-${'9'.repeat(9_000)}` })])
    );
    expect(result.ok).toBe(false);
    expect(JSON.parse(result.json)).toMatchObject({
      error: 'envelope_too_large',
      rows_not_emitted: 1,
      work_item_link_diagnostics_not_emitted: 1,
    });
  });

  it('reports a very long ordinary-shaped code as an explicit size error, never a throw or silent drop', () => {
    const result = compactInbox(page([message(45, { work_item_code: `PEWORK-${'9'.repeat(9_000)}` })]));
    expect(result.ok).toBe(false);
    expect(JSON.parse(result.json)).toMatchObject({ error: 'envelope_too_large', rows_not_emitted: 1 });
  });
});

describe('exact work item lookup with the legacy PEWORK-R7 code', () => {
  function workItem(code, overrides = {}) {
    return {
      id: 9,
      code,
      title: 'Review card',
      state: 'Review',
      owner_agent_id: null,
      attempt: 0,
      lane: null,
      updated_at: '2026-12-14T09:00:00.000Z',
      unresolved_dependency_count: 0,
      ...overrides,
    };
  }

  function lookup(code) {
    return compactWorkItems({ rows: [workItem(code)], remaining: 0, cursor: null });
  }

  it('resolves the exact PEWORK-R7 header and keeps ordinary codes unchanged', () => {
    const r7 = lookup('PEWORK-R7');
    expect(r7.ok).toBe(true);
    expect(JSON.parse(r7.json).work_items[0]).toMatchObject({ code: 'PEWORK-R7', state: 'Review' });
    expect(JSON.parse(r7.json).readiness_inferred).toBe(false);
    expect(JSON.parse(lookup('PEWORK-227').json).work_items[0].code).toBe('PEWORK-227');
  });

  it.each([
    'pework-r7',
    'PEWORK-r7',
    'PEWORK-R70',
    'PEWORK-R6',
    'PEWORK-R',
    'PEWORK-0',
    'PEWORK--1',
    'PEWORK-R7 ',
    ' PEWORK-R7',
    'PEWORK-R7\n',
    'PEWORK-R7\u0000',
    'РEWORK-R7',
    'PEWORK-１',
    'x'.repeat(10_000),
    '',
  ])('still refuses the work item code %j', (code) => {
    expect(() => lookup(code)).toThrow(/work item code must be a PEWORK code/);
  });

  it('refuses non-string work item codes', () => {
    for (const code of [7, null, undefined, ['PEWORK-R7'], { code: 'PEWORK-R7' }]) {
      expect(() => lookup(code)).toThrow(/work item code must be a PEWORK code/);
    }
  });

  it('refuses a value that only LOOKS like a valid code once converted to a string', () => {
    // An array, a String object and an object with toString all stringify to a valid code; none is a string.
    for (const code of [['PEWORK-1'], new String('PEWORK-1'), { toString: () => 'PEWORK-1' }]) {
      expect(() => lookup(code)).toThrow(/work item code must be a PEWORK code/);
    }
  });

  it('keeps the exact lookup SQL filter in step with the header validator', () => {
    const sql = KING_QUERY_PACK.queries.exactWorkItems.sql;
    const match = /candidate\.code ~ '([^']+)'/.exec(sql);
    expect(match).not.toBeNull();
    const filter = new RegExp(match[1]);
    for (const code of ['PEWORK-1', 'PEWORK-227', 'PEWORK-R7']) expect(filter.test(code)).toBe(true);
    for (const code of [
      'pework-r7',
      'PEWORK-R70',
      'PEWORK-R6',
      'PEWORK-R',
      'PEWORK-0',
      'PEWORK-R7 ',
      'XPEWORK-R7',
      'PEWORK-R7\n',
      'PEWORK-R7\u0000',
      '',
    ]) {
      expect(filter.test(code), code).toBe(false);
    }
  });

  it('keeps the inbox templates ACK-filtered, actor-bound and read-only', () => {
    const { recentDirect, oldestDirect, oldestBroadcast, exactWorkItems } = KING_QUERY_PACK.queries;
    for (const query of [recentDirect, oldestDirect, oldestBroadcast]) {
      expect(query.sql).toContain('receipt.acked_at IS NOT NULL');
      expect(query.sql).toContain('$1::uuid');
      expect(query.sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|UPSERT)\b/i);
    }
    expect(recentDirect.sql).toContain("message.to_kind = 'agent'");
    expect(oldestDirect.sql).toContain("message.to_kind = 'agent'");
    expect(oldestBroadcast.sql).toContain("message.to_kind = 'broadcast'");
    expect(oldestBroadcast.sql).toContain('message.from_agent_id <> $1::uuid');
    expect(exactWorkItems.sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|UPSERT)\b/i);
  });

  it('documents the approved SQL MCP attribution boundary', () => {
    expect(KING_QUERY_PACK.actorRule).toContain('locally verified registered agent UUID');
    expect(KING_QUERY_PACK.actorRule).toContain('app.actor');
    expect(KING_QUERY_PACK.actorRule).toContain('does not authenticate this UUID');
    expect(KING_QUERY_PACK.actorRule).toContain('caller-asserted audit label');
    expect(KING_QUERY_PACK.actorRule).toContain('not authentication or per-agent authorization');
    expect(KING_QUERY_PACK.executionPrecondition).toContain('do not authenticate or authorize the caller');
    expect(KING_QUERY_PACK.queries.recentDirect.params[0]).toContain('registered agent UUID');
    expect(KING_QUERY_PACK.queries.oldestDirect.params[0]).toContain('registered agent UUID');
    expect(KING_QUERY_PACK.queries.oldestBroadcast.params[0]).toContain('registered agent UUID');
    expect(KING_QUERY_PACK.executionPrecondition).toContain('approved raw SQL MCP path');
    expect(KING_QUERY_PACK.executionPrecondition).toContain('parse and regenerate each parameter');
    expect(KING_QUERY_PACK.executionPrecondition).toContain('in the same transaction as audited writes');
    expect(KING_QUERY_PACK.executionPrecondition).toContain('encode UTF-8 as lowercase hex');
    expect(KING_QUERY_PACK.executionPrecondition).toContain('audited writes');
    expect(KING_QUERY_PACK.executionPrecondition).toContain('BYPASSRLS');
    expect(KING_QUERY_PACK.executionPrecondition).toContain('accepts arbitrary raw SQL');
    expect(KING_QUERY_PACK.executionPrecondition).toContain('shared privileged path for trusted callers only');
    expect(KING_QUERY_PACK.executionPrecondition).toContain('pg_catalog.set_config');
    expect(KING_QUERY_PACK.executionPrecondition).toContain('one atomic UPDATE');
    expect(KING_QUERY_PACK.executionPrecondition).toContain('via RETURNING');
    expect(KING_QUERY_PACK.executionPrecondition).toContain('immutable receipt/event');
    expect(KING_QUERY_PACK.executionPrecondition).toContain('reject duplicate JSON keys');
    expect(KING_QUERY_PACK.executionPrecondition).toContain('not per-agent authorization');
    expect(KING_QUERY_PACK.executionPrecondition).not.toContain('Do not execute through');
  });
});
