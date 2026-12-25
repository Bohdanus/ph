// Open defect tripwire (it.fails: passes while the defect exists; the fix owner turns it into it).
//
// A RenderClient built with a session or document ID longer than MAX_ID_LENGTH is not refused where it is
// built. Its `initialize` is refused by the worker's parser, and with no identity yet the worker has nothing
// to answer as, so the client only learns by waiting out the start timeout. The bound exists "at the sender"
// only for the operation IDs the client makes itself. The expectation below is the fix: refuse at construction.
import { describe, expect, it } from 'vitest';

import { MAX_ID_LENGTH, WorkerProtocolError } from '../../contracts/worker-protocol';
import { RenderClient } from '../render-client';
import { createLoopback } from './loopback';

describe('RenderClient identity bound', () => {
  it('takes an identity at the bound (control)', async () => {
    const lb = createLoopback();
    const client = new RenderClient({ sessionId: 's'.repeat(MAX_ID_LENGTH), documentId: 'd', createWorker: () => lb });
    const started = client.start();
    await lb.settle();
    expect(await started).toBe(true);
  });

  it.fails.each([
    ['sessionId', { sessionId: 's'.repeat(MAX_ID_LENGTH + 1), documentId: 'd' }],
    ['documentId', { sessionId: 's', documentId: 'd'.repeat(MAX_ID_LENGTH + 1) }],
  ])('refuses an oversized %s when it is built', (_name, identity) => {
    expect(() => new RenderClient({ ...identity, createWorker: () => createLoopback() })).toThrow(WorkerProtocolError);
  });

  it('currently learns of it only when the start times out (characterization)', async () => {
    const lb = createLoopback();
    const client = new RenderClient({
      sessionId: 's'.repeat(MAX_ID_LENGTH + 1),
      documentId: 'd',
      startTimeoutMs: 20,
      createWorker: () => lb,
    });
    const started = client.start();
    await lb.settle();
    expect(await started).toBe(false);
    expect(client.getState()).toBe('failed');
  });
});
