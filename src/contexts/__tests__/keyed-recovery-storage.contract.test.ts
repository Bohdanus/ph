/**
 * Contract tests of the keyed recovery storage over the hand-written IndexedDB double: the event orders of a
 * force-closed connection, which error a call reports, late terminal events, the transaction modes, the shape of an
 * authority, every refusal of the input checks (which must not open a transaction), the generation arithmetic, and
 * every kind of row that does not read. The seeded sweep in the sibling file covers the interleavings.
 */
import { describe, expect, it } from 'vitest';

import type { AutosaveRecord } from '../autosave-storage.ts';
import { createKeyedRecoveryStorage, type RecoveryAuthority, type RecoveryResult } from '../keyed-recovery-storage.ts';
import { createFakeIdb, type FakePlan } from './keyed-recovery-fake-idb.harness.ts';

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const dom = (name: string, message = name) => new DOMException(message, name);

const record = (tag: number): AutosaveRecord => ({
  metadata: {
    fileName: 'f' + tag,
    documentId: 'd' + tag,
    documentRevision: tag,
    branchRevision: 0,
    historyIndex: 0,
    toolName: 'reposition',
    color: '#000000',
    backgroundColor: '#ffffff',
    totalSize: { width: 1, height: 1 },
    documentFrame: { x: 0, y: 0, width: 1, height: 1 },
    savedAt: tag,
  },
  buffer: Uint8Array.of(tag, 17, 211, 255).buffer,
});
const bytes = (value: unknown) => [...new Uint8Array((value as { buffer: ArrayBuffer }).buffer)];

function setup() {
  const idb = createFakeIdb();
  const api = createKeyedRecoveryStorage(idb.db);
  /** Runs one call with a fault plan for the transaction it opens, and returns what it settled with. */
  const call = <T>(plan: FakePlan | null, start: () => Promise<T>) => {
    idb.state.nextPlan = plan;
    const promise = start();
    idb.state.nextPlan = null;
    return idb.settled(promise);
  };
  const begun = async () => {
    const authority = api.issue();
    expect(await idb.settled(api.begin(authority))).toMatchObject({ status: 'ok' });
    return authority;
  };
  const committed = async (generation = 1, tag = 1) => {
    const authority = await begun();
    expect(await idb.settled(api.write(authority, 0, generation, record(tag)))).toEqual({
      status: 'ok',
      value: generation,
    });
    return authority;
  };
  const rows = () =>
    JSON.stringify([...idb.data], (_key, value) => (value instanceof ArrayBuffer ? [...new Uint8Array(value)] : value));
  return { idb, api, call, begun, committed, rows };
}

type Api = ReturnType<typeof createKeyedRecoveryStorage>;
const calls: [
  string,
  'add' | 'get' | 'put' | 'delete',
  (api: Api, authority: RecoveryAuthority) => Promise<RecoveryResult<unknown>>,
][] = [
  ['begin', 'add', (api, authority) => api.begin(authority)],
  ['read', 'get', (api, authority) => api.read(authority)],
  ['write at the read', 'get', (api, authority) => api.write(authority, 1, 2, record(2))],
  ['write at the put', 'put', (api, authority) => api.write(authority, 1, 2, record(2))],
  ['discard at the read', 'get', (api, authority) => api.discard(authority, 1)],
  ['discard at the delete', 'delete', (api, authority) => api.discard(authority, 1)],
];

describe('a connection the browser closes under a call', () => {
  it.each(calls)('%s settles on an error that no abort follows, and nothing is written', async (_name, op, start) => {
    const { idb, api, call, committed, rows } = setup();
    const authority = op === 'add' ? api.issue() : await committed();
    const before = rows();
    const cause = dom('UnknownError', 'The connection is closing.');

    const result = await call({ failAt: { op, error: cause, mode: 'force-closed' } }, () => start(api, authority));

    expect(result).toEqual({ status: 'storage-error', cause, quota: false });
    expect((result as { cause: unknown }).cause).toBe(cause);
    expect(rows()).toBe(before);
    expect(idb.state.transactions.at(-1)?.outcome).toBe('hung');
  });

  it('reports what ended the transaction when it has an error, and the request error when it has none', async () => {
    const cancelled = dom('AbortError', 'Aborted.');
    const full = dom('QuotaExceededError', 'Full.');
    const first = setup();
    const second = setup();
    const firstAuthority = await first.committed();
    const secondAuthority = await second.committed();
    const withTransactionError = await first.call(
      { failAt: { op: 'get', error: cancelled, mode: 'force-closed' }, forceTxError: full },
      () => first.api.read(firstAuthority)
    );
    const requestOnly = await second.call(
      { failAt: { op: 'get', error: cancelled, mode: 'force-closed' }, forceTxError: null },
      () => second.api.read(secondAuthority)
    );

    expect(withTransactionError).toEqual({ status: 'storage-error', cause: full, quota: true });
    expect((withTransactionError as { cause: unknown }).cause).toBe(full);
    expect((requestOnly as { cause: unknown }).cause).toBe(cancelled);
    expect(requestOnly).toMatchObject({ quota: false });
  });

  it.each(['abort', 'complete', 'both', 'error'] as const)(
    'a late %s after the call settled changes neither its answer nor the store',
    async (late) => {
      const { idb, api, committed, rows } = setup();
      const authority = await committed();
      const before = rows();
      const full = dom('QuotaExceededError', 'Full.');
      idb.state.nextPlan = {
        failAt: { op: 'put', error: dom('AbortError'), mode: 'force-closed' },
        forceTxError: full,
        late,
      };
      const promise = api.write(authority, 1, 2, record(2));
      idb.state.nextPlan = null;
      const answers: unknown[] = [];
      void promise.then((answer) => answers.push(answer));

      // the write reaches its put, the force-closed error arrives, and the late event comes after it
      expect(await idb.settled(promise)).toEqual({ status: 'storage-error', cause: full, quota: true });
      expect(answers).toHaveLength(1);
      expect(idb.state.log).toContain('late-' + (late === 'both' ? 'complete' : late));
      expect(rows()).toBe(before);
    }
  );

  it('settles every call queued behind it, and a call made afterwards, without a throw or a rejection', async () => {
    const { idb, api, call, committed, begun, rows } = setup();
    const first = await committed();
    const other = await begun();
    const before = rows();
    const cause = dom('UnknownError', 'The connection is closing.');
    idb.state.nextPlan = { failAt: { op: 'get', error: cause, mode: 'force-closed' } };
    const stuck = api.write(first, 1, 2, record(2));
    idb.state.nextPlan = null;
    const behind: Promise<RecoveryResult<unknown>>[] = [
      api.read(other),
      api.write(other, 0, 1, record(7)),
      api.discard(first, 1),
    ];

    const results = await Promise.all([idb.settled(stuck), ...behind.map((promise) => idb.settled(promise))]);

    expect(results[0]).toEqual({ status: 'storage-error', cause, quota: false });
    for (const result of results.slice(1)) {
      expect(result).toMatchObject({ status: 'storage-error', quota: false, cause: { name: 'AbortError' } });
    }
    expect(rows()).toBe(before);
    for (const later of [
      await call(null, () => api.read(first)),
      await call(null, () => api.write(first, 1, 2, record(2))),
      await call(null, () => api.discard(first, 1)),
      await call(null, () => api.begin(api.issue())),
    ]) {
      expect(later).toMatchObject({ status: 'storage-error', cause: { name: 'InvalidStateError' } });
    }
  });
});

describe('how a transaction can end', () => {
  it('a request that fails reports its own error and leaves the earlier generation as it was', async () => {
    const { call, api, committed, rows } = setup();
    const authority = await committed(1, 5);
    const before = rows();
    const failure = dom('ConstraintError', 'The put failed.');

    const result = await call({ failAt: { op: 'put', error: failure } }, () => api.write(authority, 1, 2, record(6)));

    expect((result as { cause: unknown }).cause).toBe(failure);
    expect(rows()).toBe(before);
  });

  it('a request success followed by an abort is not a commit, in the write, the delete and the add', async () => {
    const { call, api, committed, rows } = setup();
    const authority = await committed(1, 5);
    const before = rows();

    const written = await call({ abortAfter: 'put' }, () => api.write(authority, 1, 2, record(6)));
    const deleted = await call({ abortAfter: 'delete' }, () => api.discard(authority, 1));
    const created = await call({ abortAfter: 'add' }, () => api.begin(api.issue()));

    for (const result of [written, deleted, created]) {
      expect(result).toMatchObject({ status: 'storage-error', quota: false });
      expect((result as { cause: unknown }).cause).toBeInstanceOf(Error);
      expect((result as { cause: unknown }).cause).not.toBeInstanceOf(DOMException);
      expect((result as { cause: Error }).cause.message).toBe('Recovery transaction aborted');
    }
    expect(rows()).toBe(before);
  });

  it('a quota that bites at commit and one that throws at the put are told from any other failure, and keep the row', async () => {
    const { call, api, committed, rows } = setup();
    const authority = await committed(1, 5);
    const before = rows();

    const atCommit = await call({ commitError: dom('QuotaExceededError', 'Full.') }, () =>
      api.write(authority, 1, 2, record(6))
    );
    const atPut = await call({ throwAt: { op: 'put', error: dom('QuotaExceededError', 'Full.') } }, () =>
      api.write(authority, 1, 2, record(6))
    );
    const other = await call({ commitError: dom('UnknownError', 'Disk.') }, () =>
      api.write(authority, 1, 2, record(6))
    );
    const anyDomError = await call({ throwAt: { op: 'put', error: dom('DataError') } }, () =>
      api.write(authority, 1, 2, record(6))
    );

    expect(atCommit).toMatchObject({ status: 'storage-error', quota: true });
    expect(atPut).toMatchObject({ status: 'storage-error', quota: true });
    expect(other).toMatchObject({ status: 'storage-error', quota: false });
    expect(anyDomError).toMatchObject({ status: 'storage-error', quota: false });
    expect(rows()).toBe(before);
  });

  it('a failed request that a database level handler lets through still reports a storage error', async () => {
    const { call, api, committed, rows } = setup();
    const authority = await committed(1, 5);
    const before = rows();

    const result = await call({ failAt: { op: 'put', error: dom('UnknownError'), mode: 'prevented' } }, () =>
      api.write(authority, 1, 2, record(6))
    );

    expect(result).toMatchObject({ status: 'storage-error', quota: false });
    expect(rows()).toBe(before);
  });

  it('an error event that carries no error at all still ends in a storage error', async () => {
    const { call, api, committed } = setup();
    const authority = await committed();

    const result = await call(
      { failAt: { op: 'get', error: null as unknown as DOMException, mode: 'force-closed' }, forceTxError: null },
      () => api.read(authority)
    );

    expect(result).toMatchObject({ status: 'storage-error', quota: false });
    expect((result as { cause: Error }).cause.message).toBe('Recovery request failed');
  });

  it('a throwing transaction() or objectStore() settles as a storage error and a failed create burns its capability', async () => {
    const { call, api, committed } = setup();
    const authority = await committed();
    const refusedTx = dom('InvalidStateError', 'closing');
    const refusedStore = dom('NotFoundError', 'no store');

    expect(await call({ transactionThrows: refusedTx }, () => api.read(authority))).toMatchObject({
      status: 'storage-error',
      cause: refusedTx,
    });
    expect(await call({ objectStoreThrows: refusedStore }, () => api.read(authority))).toMatchObject({
      status: 'storage-error',
      cause: refusedStore,
    });
    const created = api.issue();
    expect(await call({ transactionThrows: refusedTx }, () => api.begin(created))).toMatchObject({
      status: 'storage-error',
      cause: refusedTx,
    });
    expect(await call(null, () => api.begin(created))).toEqual({ status: 'refused', reason: 'unknown-creation' });
  });

  it('opens a readonly transaction to read and a readwrite one to begin, write and discard', async () => {
    const { idb, api, committed, begun } = setup();
    const authority = await committed();
    const before = idb.state.transactions.length;

    await idb.settled(api.read(authority));
    await idb.settled(api.write(authority, 1, 2, record(2)));
    await idb.settled(api.discard(authority, 2));
    await begun();

    expect(idb.state.transactions.slice(before).map((tx) => tx.mode)).toEqual([
      'readonly',
      'readwrite',
      'readwrite',
      'readwrite',
    ]);
  });
});

describe('an authority', () => {
  it('is frozen, namespaced, and its lifecycle is independent of its key', () => {
    const { api } = setup();
    const first = api.issue();
    const second = api.issue();

    expect(Object.isFrozen(first)).toBe(true);
    expect(first.key).toMatch(new RegExp(`^recovery:${uuid}$`));
    expect(first.lifecycle).toMatch(new RegExp(`^${uuid}$`));
    expect(first.lifecycle).not.toBe(first.key.slice('recovery:'.length));
    expect(second.key).not.toBe(first.key);
    expect(second.lifecycle).not.toBe(first.lifecycle);
  });

  it('is refused before any transaction when it is not well formed', async () => {
    const { idb, api, begun } = setup();
    const good = await begun();
    const number = good.key.slice('recovery:'.length);
    const bad: unknown[] = [
      null,
      undefined,
      { key: 'current', lifecycle: good.lifecycle },
      { key: 'abcdefghi' + number, lifecycle: good.lifecycle },
      { key: good.key + 'x', lifecycle: good.lifecycle },
      { key: 'x' + good.key, lifecycle: good.lifecycle },
      { key: good.key, lifecycle: 'not-a-uuid' },
      { key: good.key, lifecycle: good.lifecycle + '0' },
      { key: good.key, lifecycle: '0' + good.lifecycle },
      { key: good.key, lifecycle: 7 },
      { key: 7, lifecycle: good.lifecycle },
      { key: 'recovery:' + 'not-a-uuid', lifecycle: good.lifecycle },
    ];
    const before = idb.state.transactions.length;

    for (const authority of bad) {
      const forged = authority as RecoveryAuthority;
      expect(await idb.settled(api.read(forged))).toEqual({ status: 'refused', reason: 'invalid-input' });
      expect(await idb.settled(api.write(forged, 0, 1, record(1)))).toEqual({
        status: 'refused',
        reason: 'invalid-input',
      });
      expect(await idb.settled(api.discard(forged, 0))).toEqual({ status: 'refused', reason: 'invalid-input' });
      expect(await idb.settled(api.begin(forged))).toEqual({ status: 'refused', reason: 'unknown-creation' });
    }
    expect(idb.state.transactions.length).toBe(before);
  });

  it('is a one-shot creation capability: a copy, a replay and a creation over an existing key are refused or fail', async () => {
    const { idb, api, rows } = setup();
    const authority = api.issue();
    const stranger = api.issue();
    idb.data.set(stranger.key, {
      key: stranger.key,
      lifecycle: authority.lifecycle,
      format: 1,
      kind: 'reserved',
      generation: 0,
    });
    const before = rows();

    expect(await idb.settled(api.begin({ ...authority }))).toEqual({ status: 'refused', reason: 'unknown-creation' });
    expect(await idb.settled(api.begin(stranger))).toMatchObject({
      status: 'storage-error',
      cause: { name: 'ConstraintError' },
    });
    expect(await idb.settled(api.begin(stranger))).toEqual({ status: 'refused', reason: 'unknown-creation' });
    expect(rows()).toBe(before);
    expect(await idb.settled(api.begin(authority))).toEqual({
      status: 'ok',
      value: { kind: 'reserved', generation: 0 },
    });
    expect(await idb.settled(api.begin(authority))).toEqual({ status: 'refused', reason: 'unknown-creation' });
    expect(await idb.settled(api.read(authority))).toEqual({
      status: 'ok',
      value: { kind: 'reserved', generation: 0 },
    });
  });
});

describe('what a write accepts', () => {
  const mutate = (change: (value: AutosaveRecord & Record<string, unknown>) => unknown) =>
    change(record(1) as AutosaveRecord & Record<string, unknown>);
  const records: [string, unknown][] = [
    ['an empty buffer', { ...record(1), buffer: new ArrayBuffer(0) }],
    ['a typed array for a buffer', { ...record(1), buffer: new Uint8Array(4) }],
    ['no buffer', { metadata: record(1).metadata }],
    ['no record', null],
    ['no metadata', { ...record(1), metadata: null }],
    ['a file name that is not text', mutate((value) => ({ ...value, metadata: { ...value.metadata, fileName: 5 } }))],
    [
      'a document id that is not text',
      mutate((value) => ({ ...value, metadata: { ...value.metadata, documentId: undefined } })),
    ],
    [
      'a negative document revision',
      mutate((value) => ({ ...value, metadata: { ...value.metadata, documentRevision: -1 } })),
    ],
    [
      'a fractional document revision',
      mutate((value) => ({ ...value, metadata: { ...value.metadata, documentRevision: 1.5 } })),
    ],
    [
      'a negative branch revision',
      mutate((value) => ({ ...value, metadata: { ...value.metadata, branchRevision: -1 } })),
    ],
  ];

  it.each(records)('refuses %s as invalid input before it opens a transaction', async (_name, value) => {
    const { idb, api, begun } = setup();
    const authority = await begun();
    const before = idb.state.transactions.length;

    expect(await idb.settled(api.write(authority, 0, 1, value as AutosaveRecord))).toEqual({
      status: 'refused',
      reason: 'invalid-input',
    });
    expect(idb.state.transactions.length).toBe(before);
  });

  it('refuses a generation that is not a safe non-negative integer, or a next that does not advance, before any transaction', async () => {
    const { idb, api, begun } = setup();
    const authority = await begun();
    const before = idb.state.transactions.length;
    const pairs: [unknown, unknown][] = [
      [-1, 1],
      [1.5, 3],
      ['3', 4],
      [NaN, 1],
      [null, 1],
      [undefined, 1],
      [0, 0],
      [3, 3],
      [3, 2],
      [0, -1],
      [0, 1.5],
      [0, '1'],
      [0, NaN],
      [0, Number.MAX_SAFE_INTEGER + 2],
      [Number.MAX_SAFE_INTEGER + 2, Number.MAX_SAFE_INTEGER + 3],
    ];

    for (const [expected, next] of pairs) {
      expect(await idb.settled(api.write(authority, expected as number, next as number, record(1)))).toEqual({
        status: 'refused',
        reason: 'invalid-input',
      });
    }
    for (const expected of [-1, 1.5, '3', NaN, null, undefined, Number.MAX_SAFE_INTEGER + 2]) {
      expect(await idb.settled(api.discard(authority, expected as number))).toEqual({
        status: 'refused',
        reason: 'invalid-input',
      });
    }
    expect(idb.state.transactions.length).toBe(before);
  });

  it('writes the generation it is given, skips are allowed, the largest safe generation is allowed, and the answer is that generation', async () => {
    const { api, idb, begun } = setup();
    const authority = await begun();

    expect(await idb.settled(api.write(authority, 0, 7, record(1)))).toEqual({ status: 'ok', value: 7 });
    expect(await idb.settled(api.read(authority))).toMatchObject({
      status: 'ok',
      value: { kind: 'committed', generation: 7 },
    });
    expect(await idb.settled(api.write(authority, 7, Number.MAX_SAFE_INTEGER, record(2)))).toEqual({
      status: 'ok',
      value: Number.MAX_SAFE_INTEGER,
    });
    expect(await idb.settled(api.discard(authority, Number.MAX_SAFE_INTEGER))).toEqual({
      status: 'ok',
      value: Number.MAX_SAFE_INTEGER,
    });
  });

  it('refuses a stale generation, in both directions, and leaves the row as it was', async () => {
    const { api, idb, committed, rows } = setup();
    const authority = await committed(5, 3);
    const before = rows();

    for (const expected of [4, 6, 0]) {
      expect(await idb.settled(api.write(authority, expected, 9, record(9)))).toEqual({
        status: 'refused',
        reason: 'stale-generation',
      });
      expect(await idb.settled(api.discard(authority, expected))).toEqual({
        status: 'refused',
        reason: 'stale-generation',
      });
    }
    expect(rows()).toBe(before);
  });

  it('lets exactly one of two writers over the same generation win, and the other one hear stale', async () => {
    const { api, idb, committed } = setup();
    const authority = await committed(1, 1);

    const results = await Promise.all([
      idb.settled(api.write(authority, 1, 2, record(2))),
      idb.settled(api.write(authority, 1, 3, record(3))),
      idb.settled(api.discard(authority, 1)),
    ]);

    expect(results.filter((result) => (result as { status: string }).status === 'ok')).toHaveLength(1);
    expect(
      results.filter(
        (result) =>
          (result as { reason?: string }).reason === 'stale-generation' ||
          (result as { reason?: string }).reason === 'missing'
      )
    ).toHaveLength(2);
  });

  it('keeps what it was handed at call time: metadata renamed afterwards, a buffer detached afterwards, metadata that cannot be cloned', async () => {
    const { api, idb, begun, rows } = setup();
    const authority = await begun();
    const renamed = record(4);
    const pending = api.write(authority, 0, 1, renamed);
    renamed.metadata.fileName = 'renamed-after-the-call';
    expect(await idb.settled(pending)).toEqual({ status: 'ok', value: 1 });
    const stored = await idb.settled(api.read(authority));
    expect((stored as { value: { record: AutosaveRecord } }).value.record.metadata.fileName).toBe('f4');
    const before = rows();

    const detached = record(5);
    const doomed = api.write(authority, 1, 2, detached);
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    expect(await idb.settled(doomed)).toEqual({ status: 'refused', reason: 'invalid-record' });
    const uncloneable = { ...record(6), metadata: { ...record(6).metadata, extra: () => 1 } };
    const clone = await idb.settled(api.write(authority, 1, 3, uncloneable));
    expect(clone).toMatchObject({ status: 'storage-error', quota: false, cause: { name: 'DataCloneError' } });
    expect(rows()).toBe(before);
  });
});

describe('rows that do not read', () => {
  type Damage = {
    name: string;
    row: (authority: RecoveryAuthority) => Record<string, unknown>;
    read: unknown;
    write: unknown;
    discard: unknown;
  };
  const sound = (authority: RecoveryAuthority, extra: Record<string, unknown> = {}) => ({
    key: authority.key,
    lifecycle: authority.lifecycle,
    format: 1,
    kind: 'committed',
    generation: 3,
    record: record(3),
    ...extra,
  });
  const invalid = { status: 'refused', reason: 'invalid-record' };
  const named = { status: 'refused', reason: 'invalid-record', generation: 3 };
  const table: Damage[] = [
    {
      name: 'a payload that is not readable',
      row: (a) => sound(a, { record: { metadata: null, buffer: null } }),
      read: named,
      write: named,
      discard: { status: 'ok', value: 3 },
    },
    {
      name: 'a kind nobody knows',
      row: (a) => sound(a, { kind: 'something-else' }),
      read: named,
      write: named,
      discard: { status: 'ok', value: 3 },
    },
    {
      name: 'a reservation that carries a generation',
      row: (a) => sound(a, { kind: 'reserved', record: undefined }),
      read: named,
      write: named,
      discard: { status: 'ok', value: 3 },
    },
    {
      name: 'a committed row at generation 0',
      row: (a) => sound(a, { generation: 0 }),
      read: { ...invalid, generation: 0 },
      write: { ...invalid, generation: 0 },
      discard: { status: 'refused', reason: 'stale-generation' },
    },
    {
      name: 'a format nobody knows, with a readable record',
      row: (a) => sound(a, { format: 2 }),
      read: invalid,
      write: invalid,
      discard: invalid,
    },
    {
      name: 'a format nobody knows, without a record',
      row: (a) => sound(a, { format: 2, record: undefined }),
      read: invalid,
      write: invalid,
      discard: invalid,
    },
    {
      name: 'a format that is not a number',
      row: (a) => sound(a, { format: '1' }),
      read: invalid,
      write: invalid,
      discard: invalid,
    },
    {
      name: 'a negative generation',
      row: (a) => sound(a, { generation: -1 }),
      read: invalid,
      write: invalid,
      discard: invalid,
    },
    {
      name: 'a generation that is not a number',
      row: (a) => sound(a, { generation: 'x' }),
      read: invalid,
      write: invalid,
      discard: invalid,
    },
    {
      name: 'a fractional generation',
      row: (a) => sound(a, { generation: 1.5 }),
      read: invalid,
      write: invalid,
      discard: invalid,
    },
    {
      name: 'another lifecycle',
      row: (a) => sound(a, { lifecycle: '00000000-0000-4000-8000-000000000002' }),
      read: { status: 'refused', reason: 'foreign' },
      write: { status: 'refused', reason: 'foreign' },
      discard: { status: 'refused', reason: 'foreign' },
    },
  ];

  it.each(table)(
    '$name: read, write and discard answer as the contract says, and a refusal leaves the row',
    async ({ row, read, write, discard }) => {
      const { idb, api } = setup();
      const authority = api.issue();
      idb.data.set(authority.key, row(authority));
      const legacy = { key: 'current', metadata: record(99).metadata, buffer: record(99).buffer };
      idb.data.set('current', legacy);
      const before = JSON.stringify([...idb.data], (_key, value) =>
        value instanceof ArrayBuffer ? [...new Uint8Array(value)] : value
      );

      expect(await idb.settled(api.read(authority))).toEqual(read);
      expect(await idb.settled(api.write(authority, 3, 4, record(4)))).toEqual(write);
      expect(
        JSON.stringify([...idb.data], (_key, value) =>
          value instanceof ArrayBuffer ? [...new Uint8Array(value)] : value
        )
      ).toBe(before);
      const answer = await idb.settled(api.discard(authority, 3));
      expect(answer).toEqual(discard);
      expect(idb.data.has(authority.key)).toBe((answer as { status: string }).status !== 'ok');
      expect(idb.data.get('current')).toEqual(legacy);
    }
  );

  it('discards a damaged row with the generation its read named, and only that row', async () => {
    const { idb, api, committed } = setup();
    const neighbour = await committed(2, 8);
    const authority = api.issue();
    idb.data.set(authority.key, sound(authority, { generation: 41, record: { metadata: null, buffer: null } }));

    const read = await idb.settled(api.read(authority));
    expect(read).toEqual({ status: 'refused', reason: 'invalid-record', generation: 41 });
    expect(await idb.settled(api.discard(authority, 40))).toEqual({ status: 'refused', reason: 'stale-generation' });
    expect(await idb.settled(api.discard(authority, (read as { generation: number }).generation))).toEqual({
      status: 'ok',
      value: 41,
    });
    expect(idb.data.has(authority.key)).toBe(false);
    expect(await idb.settled(api.read(authority))).toEqual({ status: 'refused', reason: 'missing' });
    expect(bytes(((await idb.settled(api.read(neighbour))) as { value: { record: unknown } }).value.record)).toEqual([
      8, 17, 211, 255,
    ]);
  });

  it('answers missing for an absent row, foreign for a lifecycle that is not the row, and never reads another photo', async () => {
    const { api, idb, committed } = setup();
    const first = await committed(1, 1);
    const second = await committed(1, 2);
    const stranger = api.issue();

    expect(await idb.settled(api.read({ key: first.key, lifecycle: stranger.lifecycle }))).toEqual({
      status: 'refused',
      reason: 'foreign',
    });
    expect(await idb.settled(api.read(stranger))).toEqual({ status: 'refused', reason: 'missing' });
    expect(bytes(((await idb.settled(api.read(first))) as { value: { record: unknown } }).value.record)).toEqual([
      1, 17, 211, 255,
    ]);
    expect(bytes(((await idb.settled(api.read(second))) as { value: { record: unknown } }).value.record)).toEqual([
      2, 17, 211, 255,
    ]);
  });
});

describe('a connection that is closed and reopened', () => {
  it('answers a storage error once closed, while a reopened connection reads what was committed', async () => {
    const { idb, api, committed } = setup();
    const authority = await committed(3, 6);
    idb.db.close();

    const closed = await idb.settled(api.read(authority));
    const reopened = createFakeIdb({ rows: [...idb.data.values()] as Record<string, unknown>[] });
    const second = createKeyedRecoveryStorage(reopened.db);
    const read = await reopened.settled(second.read(authority));

    expect(closed).toMatchObject({ status: 'storage-error', cause: { name: 'InvalidStateError' } });
    expect(read).toMatchObject({ status: 'ok', value: { kind: 'committed', generation: 3 } });
    expect(bytes((read as { value: { record: unknown } }).value.record)).toEqual([6, 17, 211, 255]);
    // a creation capability lives in the memory of the instance that issued it, not in the database
    expect(await reopened.settled(second.begin(api.issue()))).toEqual({
      status: 'refused',
      reason: 'unknown-creation',
    });
  });
});
