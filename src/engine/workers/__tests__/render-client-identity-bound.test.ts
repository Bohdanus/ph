// A RenderClient refuses, where it is built, a session or document ID the worker's parser would refuse. Without that,
// `initialize` is rejected by a worker that has no identity to answer as, and the caller only learns by waiting out
// the start timeout.
import { describe, expect, it, vi } from 'vitest';

import { MAX_ID_LENGTH, WorkerProtocolError } from '../../contracts/worker-protocol';
import { RenderClient } from '../render-client';
import { createLoopback } from './loopback';

describe('RenderClient identity bound', () => {
  it.each([
    ['sessionId', { sessionId: 's'.repeat(MAX_ID_LENGTH), documentId: 'd' }],
    ['documentId', { sessionId: 's', documentId: 'd'.repeat(MAX_ID_LENGTH) }],
    // The bound counts UTF-16 code units, as the worker's parser does.
    ['surrogate pairs', { sessionId: '😀'.repeat(MAX_ID_LENGTH / 2), documentId: 'd' }],
  ])('takes a %s identity at the bound', async (_name, identity) => {
    const lb = createLoopback();
    const client = new RenderClient({ ...identity, createWorker: () => lb });
    const started = client.start();
    await lb.settle();
    expect(await started).toBe(true);
  });

  it.each([
    ['oversized sessionId', { sessionId: 's'.repeat(MAX_ID_LENGTH + 1), documentId: 'd' }],
    ['oversized documentId', { sessionId: 's', documentId: 'd'.repeat(MAX_ID_LENGTH + 1) }],
    ['surrogate pairs one past the bound', { sessionId: '😀'.repeat(MAX_ID_LENGTH / 2) + 's', documentId: 'd' }],
    ['empty sessionId', { sessionId: '', documentId: 'd' }],
    ['empty documentId', { sessionId: 's', documentId: '' }],
  ])('refuses an %s when it is built, before any worker exists', (_name, identity) => {
    const createWorker = vi.fn(() => createLoopback());
    expect(() => new RenderClient({ ...identity, createWorker })).toThrow(WorkerProtocolError);
    expect(createWorker).not.toHaveBeenCalled();
  });
});
