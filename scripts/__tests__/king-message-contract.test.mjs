import { describe, expect, it, vi } from 'vitest';
import { postKingMessageOnce, prepareKingMessageRequest } from '../lib/king-message-contract.mjs';

const SENDER = '01234567-89ab-4cde-8123-456789abcdef';
const RECIPIENT = '11234567-89ab-4cde-8123-456789abcdef';
const MESSAGE = Object.freeze({
  dedupeKey: 'coordination:pework-440:attempt-1',
  toKind: 'agent',
  toAgentId: RECIPIENT,
  kind: 'HANDOFF',
  subject: 'Scoped handoff',
  body: 'Exact payload for one recipient.',
  workItemCode: 'PEWORK-440',
  replyToCode: 'PEMSG-9',
  pickup: null,
});

function exactRow() {
  const { expected } = prepareKingMessageRequest(SENDER, MESSAGE);
  return { code: 'PEMSG-12', ...expected };
}

describe('King post_message_once request contract', () => {
  it('maps an authenticated sender and a known message to the exact RPC arguments', () => {
    expect(prepareKingMessageRequest(SENDER, MESSAGE)).toEqual({
      expected: {
        dedupe_key: MESSAGE.dedupeKey,
        from_agent_id: SENDER,
        to_kind: 'agent',
        to_agent_id: RECIPIENT,
        to_pool: null,
        kind: 'HANDOFF',
        subject: 'Scoped handoff',
        body: 'Exact payload for one recipient.',
        work_item_code: 'PEWORK-440',
        reply_to_code: 'PEMSG-9',
        pickup: null,
      },
      rpcArgs: {
        p_dedupe_key: MESSAGE.dedupeKey,
        p_from: SENDER,
        p_to_kind: 'agent',
        p_to_agent: RECIPIENT,
        p_to_pool: null,
        p_type: 'HANDOFF',
        p_subject: 'Scoped handoff',
        p_body: 'Exact payload for one recipient.',
        p_work_item_code: 'PEWORK-440',
        p_reply_to_code: 'PEMSG-9',
        p_pickup: null,
      },
    });
  });

  it.each(['UPDATE', 'REQUEST', 'BLOCKER', 'PROPOSAL', 'HANDOFF', 'DISCOVERY'])(
    'accepts the exact database spelling for message type %s',
    (kind) => {
      expect(prepareKingMessageRequest(SENDER, { ...MESSAGE, kind }).rpcArgs.p_type).toBe(kind);
    }
  );

  it('rejects lower-case message types with the supported spelling', () => {
    expect(() => prepareKingMessageRequest(SENDER, { ...MESSAGE, kind: 'handoff' })).toThrow(
      'kind must be one of UPDATE, REQUEST, BLOCKER, PROPOSAL, HANDOFF, DISCOVERY. Use HANDOFF.'
    );
  });

  it('rejects unknown message types, destinations, and sender identities', () => {
    expect(() => prepareKingMessageRequest(SENDER, { ...MESSAGE, kind: 'ACK' })).toThrow(/kind must be one of/);
    expect(() => prepareKingMessageRequest(SENDER, { ...MESSAGE, toKind: 'team' })).toThrow(/toKind must be exactly/);
    expect(() => prepareKingMessageRequest('not-an-id', MESSAGE)).toThrow(/authenticatedAgentId must be a UUID/);
  });

  it('rejects misspelled routing fields before transport', async () => {
    const calls = [];
    await expect(
      postKingMessageOnce({
        authenticatedAgentId: SENDER,
        message: { ...MESSAGE, workItemCod: 'PEWORK-440' },
        postOnce: (...args) => calls.push(args),
        lookupByDedupeKey: (...args) => calls.push(args),
      })
    ).rejects.toThrow(/Unknown message request field: workItemCod/);
    expect(calls).toEqual([]);
  });

  it('requires exactly the addressing fields allowed by each destination kind', () => {
    expect(() => prepareKingMessageRequest(SENDER, { ...MESSAGE, toAgentId: null })).toThrow(
      /agent destination requires toAgentId/
    );
    expect(() => prepareKingMessageRequest(SENDER, { ...MESSAGE, toPool: 'reviewers' })).toThrow(
      /agent destination requires toAgentId/
    );
    expect(() => prepareKingMessageRequest(SENDER, { ...MESSAGE, toKind: 'pool', toAgentId: null })).toThrow(
      /pool destination requires toPool/
    );
    const poolArgs = prepareKingMessageRequest(SENDER, {
      ...MESSAGE,
      toKind: 'pool',
      toAgentId: null,
      toPool: 'reviewers',
    }).rpcArgs;
    expect(poolArgs).toMatchObject({ p_to_kind: 'pool', p_to_agent: null, p_to_pool: 'reviewers' });
    expect(() =>
      prepareKingMessageRequest(SENDER, { ...MESSAGE, toKind: 'pool', toAgentId: null, toPool: ' ' })
    ).toThrow(/pool destination requires toPool/);
    expect(() => prepareKingMessageRequest(SENDER, { ...MESSAGE, toKind: 'broadcast', toAgentId: RECIPIENT })).toThrow(
      /broadcast destination forbids/
    );
    expect(() =>
      prepareKingMessageRequest(SENDER, { ...MESSAGE, toKind: 'broadcast', toAgentId: null, toPool: 'reviewers' })
    ).toThrow(/broadcast destination forbids/);
    const broadcastArgs = prepareKingMessageRequest(SENDER, {
      ...MESSAGE,
      toKind: 'broadcast',
      toAgentId: null,
    }).rpcArgs;
    expect(broadcastArgs).toMatchObject({ p_to_kind: 'broadcast', p_to_agent: null, p_to_pool: null });
  });

  it('requires a stable key that fits the live 8 to 200 character constraint', () => {
    for (const dedupeKey of ['', 'short', 'x'.repeat(7), 'x'.repeat(201)]) {
      expect(() => prepareKingMessageRequest(SENDER, { ...MESSAGE, dedupeKey })).toThrow(/dedupeKey/);
    }
    expect(() => prepareKingMessageRequest(SENDER, { ...MESSAGE, dedupeKey: 'é'.repeat(201) })).toThrow(/dedupeKey/);
    expect(prepareKingMessageRequest(SENDER, { ...MESSAGE, dedupeKey: 'x'.repeat(8) }).rpcArgs.p_dedupe_key).toBe(
      'x'.repeat(8)
    );
    expect(prepareKingMessageRequest(SENDER, { ...MESSAGE, dedupeKey: 'x'.repeat(200) }).rpcArgs.p_dedupe_key).toBe(
      'x'.repeat(200)
    );
  });

  it('rejects malformed optional fields and empty subject', () => {
    for (const message of [
      { ...MESSAGE, subject: '  ' },
      { ...MESSAGE, body: 3 },
      { ...MESSAGE, replyToCode: 'not-a-message-code' },
      { ...MESSAGE, pickup: 4 },
      { ...MESSAGE, workItemCode: {} },
    ]) {
      expect(() => prepareKingMessageRequest(SENDER, message)).toThrow();
    }
  });

  it('confirms an exact post response while keeping content acknowledgment separate', async () => {
    const postOnce = vi.fn(async () => exactRow());
    const lookupByDedupeKey = vi.fn();
    await expect(
      postKingMessageOnce({ authenticatedAgentId: SENDER, message: MESSAGE, postOnce, lookupByDedupeKey })
    ).resolves.toEqual({
      status: 'confirmed',
      code: 'PEMSG-12',
      source: 'post-response',
      contentAcknowledged: false,
    });
    expect(postOnce).toHaveBeenCalledOnce();
    expect(lookupByDedupeKey).not.toHaveBeenCalled();
  });

  it('uses the same idempotency key on an exact retry', async () => {
    const postOnce = vi.fn(async () => exactRow());
    const lookupByDedupeKey = vi.fn();
    const input = { authenticatedAgentId: SENDER, message: MESSAGE, postOnce, lookupByDedupeKey };
    await postKingMessageOnce(input);
    await postKingMessageOnce(input);
    expect(postOnce.mock.calls.map(([args]) => args.p_dedupe_key)).toEqual([MESSAGE.dedupeKey, MESSAGE.dedupeKey]);
  });

  it('recovers a committed row after a lost response by exact dedupe-key readback', async () => {
    const committed = exactRow();
    const postOnce = vi.fn(async () => {
      throw new Error('simulated response lost after commit');
    });
    const lookupByDedupeKey = vi.fn(async (key) => {
      expect(key).toBe(MESSAGE.dedupeKey);
      return committed;
    });

    await expect(
      postKingMessageOnce({ authenticatedAgentId: SENDER, message: MESSAGE, postOnce, lookupByDedupeKey })
    ).resolves.toEqual({
      status: 'confirmed',
      code: 'PEMSG-12',
      source: 'dedupe-readback',
      contentAcknowledged: false,
    });
    expect(postOnce).toHaveBeenCalledOnce();
    expect(lookupByDedupeKey).toHaveBeenCalledOnce();
  });

  it('reports a conflict when an existing dedupe key belongs to a different payload', async () => {
    const row = { ...exactRow(), body: 'Different body' };
    const postOnce = vi.fn(async () => {
      throw new Error('simulated response lost');
    });
    const lookupByDedupeKey = vi.fn(async () => row);

    await expect(
      postKingMessageOnce({ authenticatedAgentId: SENDER, message: MESSAGE, postOnce, lookupByDedupeKey })
    ).resolves.toEqual({
      status: 'conflict',
      code: 'PEMSG-12',
      mismatches: ['body'],
    });
    expect(postOnce).toHaveBeenCalledOnce();
    expect(lookupByDedupeKey).toHaveBeenCalledOnce();
    expect(lookupByDedupeKey).toHaveBeenCalledWith(MESSAGE.dedupeKey);
  });

  it.each([
    ['dedupe_key', 'another:stable:key'],
    ['from_agent_id', RECIPIENT],
    ['to_kind', 'pool'],
    ['to_agent_id', SENDER],
    ['to_pool', 'another-pool'],
    ['kind', 'UPDATE'],
    ['subject', 'Different subject'],
    ['body', 'Different body'],
    ['work_item_code', 'PEWORK-441'],
    ['reply_to_code', 'PEMSG-13'],
    ['pickup', 'another-pickup'],
  ])('reports a conflict when stored field %s differs', async (field, value) => {
    const postOnce = vi.fn(async () => {
      throw new Error('simulated response lost');
    });
    const lookupByDedupeKey = vi.fn(async () => ({ ...exactRow(), [field]: value }));

    await expect(
      postKingMessageOnce({ authenticatedAgentId: SENDER, message: MESSAGE, postOnce, lookupByDedupeKey })
    ).resolves.toEqual({ status: 'conflict', code: 'PEMSG-12', mismatches: [field] });
    expect(postOnce).toHaveBeenCalledOnce();
    expect(lookupByDedupeKey).toHaveBeenCalledOnce();
    expect(lookupByDedupeKey).toHaveBeenCalledWith(MESSAGE.dedupeKey);
  });

  it('reports all differences when the stored row omits optional fields and changes its body', async () => {
    const row = { ...exactRow(), body: 'Different body' };
    delete row.to_pool;
    delete row.reply_to_code;
    delete row.pickup;
    const postOnce = vi.fn(async () => {
      throw new Error('simulated response lost');
    });
    const lookupByDedupeKey = vi.fn(async () => row);

    await expect(
      postKingMessageOnce({ authenticatedAgentId: SENDER, message: MESSAGE, postOnce, lookupByDedupeKey })
    ).resolves.toEqual({
      status: 'conflict',
      code: 'PEMSG-12',
      mismatches: ['to_pool', 'body', 'reply_to_code', 'pickup'],
    });
  });

  it('reports an invalid stored message code as a conflict', async () => {
    const postOnce = vi.fn(async () => {
      throw new Error('simulated response lost');
    });
    const lookupByDedupeKey = vi.fn(async () => ({ ...exactRow(), code: 'PEMSG-0' }));

    await expect(
      postKingMessageOnce({ authenticatedAgentId: SENDER, message: MESSAGE, postOnce, lookupByDedupeKey })
    ).resolves.toEqual({ status: 'conflict', code: null, mismatches: ['code'] });
  });

  it('returns unknown when no row exists after an ambiguous post', async () => {
    const postOnce = vi.fn(async () => {
      throw new Error('simulated response lost');
    });
    const lookupByDedupeKey = vi.fn(async () => null);

    await expect(
      postKingMessageOnce({ authenticatedAgentId: SENDER, message: MESSAGE, postOnce, lookupByDedupeKey })
    ).resolves.toEqual({ status: 'unknown', reason: 'message-row-not-found' });
    expect(postOnce).toHaveBeenCalledOnce();
    expect(lookupByDedupeKey).toHaveBeenCalledOnce();
    expect(lookupByDedupeKey).toHaveBeenCalledWith(MESSAGE.dedupeKey);
  });

  it('looks up the same key if a post transport returns no row', async () => {
    const postOnce = vi.fn(async () => undefined);
    const lookupByDedupeKey = vi.fn(async () => exactRow());

    await expect(
      postKingMessageOnce({ authenticatedAgentId: SENDER, message: MESSAGE, postOnce, lookupByDedupeKey })
    ).resolves.toMatchObject({ status: 'confirmed', code: 'PEMSG-12', source: 'dedupe-readback' });
    expect(postOnce).toHaveBeenCalledOnce();
    expect(lookupByDedupeKey).toHaveBeenCalledOnce();
    expect(lookupByDedupeKey).toHaveBeenCalledWith(MESSAGE.dedupeKey);
  });

  it('does not adopt a mismatched non-throwing post response or retry it', async () => {
    const postOnce = vi.fn(async () => ({ ...exactRow(), pickup: 'conflicting' }));
    const lookupByDedupeKey = vi.fn();

    await expect(
      postKingMessageOnce({ authenticatedAgentId: SENDER, message: MESSAGE, postOnce, lookupByDedupeKey })
    ).resolves.toEqual({ status: 'conflict', code: 'PEMSG-12', mismatches: ['pickup'] });
    expect(postOnce).toHaveBeenCalledOnce();
    expect(lookupByDedupeKey).not.toHaveBeenCalled();
  });

  it('keeps outcome unknown if the post and exact readback both fail', async () => {
    const postOnce = vi.fn(async () => {
      throw new Error('simulated ambiguous transport result');
    });
    const lookupByDedupeKey = vi.fn(async () => {
      throw new Error('simulated read failure');
    });

    await expect(
      postKingMessageOnce({ authenticatedAgentId: SENDER, message: MESSAGE, postOnce, lookupByDedupeKey })
    ).resolves.toEqual({
      status: 'unknown',
      reason: 'post-outcome-unreadable',
    });
    expect(postOnce).toHaveBeenCalledOnce();
    expect(lookupByDedupeKey).toHaveBeenCalledOnce();
  });

  it('does not call a transport for an invalid message request', async () => {
    const cases = [
      { authenticatedAgentId: SENDER, message: { ...MESSAGE, kind: 'handoff' } },
      { authenticatedAgentId: SENDER, message: { ...MESSAGE, dedupeKey: 'short' } },
      { authenticatedAgentId: SENDER, message: { ...MESSAGE, toKind: 'pool' } },
      { authenticatedAgentId: SENDER, message: { ...MESSAGE, subject: '' } },
      { authenticatedAgentId: SENDER, message: { ...MESSAGE, body: 3 } },
      { authenticatedAgentId: 'not-a-uuid', message: MESSAGE },
    ];

    for (const { authenticatedAgentId, message } of cases) {
      const postOnce = vi.fn();
      const lookupByDedupeKey = vi.fn();
      await expect(
        postKingMessageOnce({ authenticatedAgentId, message, postOnce, lookupByDedupeKey })
      ).rejects.toThrow();
      expect(postOnce).not.toHaveBeenCalled();
      expect(lookupByDedupeKey).not.toHaveBeenCalled();
    }
  });
});
