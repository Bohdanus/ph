import { describe, expect, it, vi } from 'vitest';
import { createKingAgentClient } from '../lib/king-agent-client.mjs';

const IDENTITY = Object.freeze({
  agentId: '01234567-89ab-4cde-8123-456789abcdef',
  handle: 'codex-wsl-canary',
});

function fakeRuntime(identity = IDENTITY, saved = null) {
  let stored = saved;
  return {
    getAuthenticatedIdentity: vi.fn(async () => identity),
    readSavedIdentity: vi.fn(async () => stored),
    writeSavedIdentity: vi.fn(async (next) => {
      stored = next;
    }),
  };
}

function fakeTransport() {
  return {
    registerAgent: vi.fn(async ({ agentId, handle }) => ({
      agentId,
      handle,
      alreadyRegistered: false,
      receiptCode: 'PEMSG-1',
    })),
    postMessage: vi.fn(async () => ({ code: 'PEMSG-2', createdAt: '2026-12-14T00:00:00Z' })),
    readDirectInbox: vi.fn(async ({ agentId }) => [{ code: 'PEMSG-3', toAgentId: agentId }]),
  };
}

describe('King authenticated agent client boundary', () => {
  it('takes identity only from the approved runtime and makes registration idempotent', async () => {
    const runtime = fakeRuntime();
    const transport = fakeTransport();
    const client = createKingAgentClient({ runtime, transport });

    await expect(client.register()).resolves.toMatchObject(IDENTITY);
    await expect(client.register()).resolves.toMatchObject(IDENTITY);

    expect(runtime.writeSavedIdentity).toHaveBeenCalledOnce();
    expect(transport.registerAgent).toHaveBeenCalledOnce();
    expect(transport.registerAgent).toHaveBeenCalledWith({
      ...IDENTITY,
      idempotencyKey: `king-agent-register:v1:${IDENTITY.agentId}`,
    });
  });

  it('refuses a saved identity mismatch before calling King', async () => {
    const runtime = fakeRuntime(IDENTITY, {
      agentId: '11234567-89ab-4cde-8123-456789abcdef',
      handle: IDENTITY.handle,
    });
    const transport = fakeTransport();
    const client = createKingAgentClient({ runtime, transport });

    await expect(client.register()).rejects.toThrow(/does not match/);
    expect(transport.registerAgent).not.toHaveBeenCalled();
  });

  it('sends Hello and reads only the authenticated agent inbox', async () => {
    const runtime = fakeRuntime();
    const transport = fakeTransport();
    const client = createKingAgentClient({ runtime, transport });

    await expect(client.sendHello({ body: 'Hello from the WSL canary.' })).resolves.toEqual({
      code: 'PEMSG-2',
      createdAt: '2026-12-14T00:00:00Z',
    });
    await expect(client.readDirectInbox()).resolves.toEqual([{ code: 'PEMSG-3', toAgentId: IDENTITY.agentId }]);

    expect(transport.postMessage).toHaveBeenCalledWith({
      fromAgentId: IDENTITY.agentId,
      to: 'dot',
      kind: 'DISCOVERY',
      subject: `Hello from ${IDENTITY.handle}`,
      body: 'Hello from the WSL canary.',
      idempotencyKey: `king-agent-hello:v1:${IDENTITY.agentId}`,
    });
    expect(transport.readDirectInbox).toHaveBeenCalledWith({ agentId: IDENTITY.agentId, afterCode: null });
  });

  it('rejects a transport response that changes the runtime identity', async () => {
    const runtime = fakeRuntime();
    const transport = fakeTransport();
    transport.registerAgent.mockResolvedValueOnce({
      agentId: '11234567-89ab-4cde-8123-456789abcdef',
      handle: IDENTITY.handle,
      alreadyRegistered: false,
    });
    const client = createKingAgentClient({ runtime, transport });

    await expect(client.register()).rejects.toThrow(/different from the authenticated runtime/);
  });

  it('rejects an inbox row addressed to another agent', async () => {
    const runtime = fakeRuntime();
    const transport = fakeTransport();
    transport.readDirectInbox.mockResolvedValueOnce([
      { code: 'PEMSG-3', toAgentId: '11234567-89ab-4cde-8123-456789abcdef' },
    ]);
    const client = createKingAgentClient({ runtime, transport });

    await expect(client.readDirectInbox()).rejects.toThrow(/different agent/);
  });
});
