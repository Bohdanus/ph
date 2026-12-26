/**
 * A connection the browser force-closes can give a transaction `error` and then neither `abort` nor `complete`.
 * Chrome does so for calls queued behind a write when the origin's data is cleared, but only some of the time, so
 * the event order is given here by hand.
 */
import { describe, expect, it } from 'vitest';

import type { AutosaveRecord } from '../autosave-storage.ts';
import { createKeyedRecoveryStorage } from '../keyed-recovery-storage.ts';

/** Fires `error` once and nothing after it. */
function errorOnlyDatabase(requestError: DOMException, transactionError: DOMException | null = null) {
  return {
    transaction() {
      const tx = {
        error: transactionError,
        onerror: null as ((event: unknown) => void) | null,
        abort() {},
        objectStore: () => ({ add: () => ({}), get: () => ({}) }),
      };
      queueMicrotask(() => tx.onerror?.({ target: { error: requestError } }));
      return tx;
    },
  } as unknown as IDBDatabase;
}

const record = {
  metadata: { fileName: 'a.psd', documentId: 'a', documentRevision: 0, branchRevision: 0 },
  buffer: new ArrayBuffer(1),
} as unknown as AutosaveRecord;

type Api = ReturnType<typeof createKeyedRecoveryStorage>;
const calls: [string, (api: Api) => Promise<unknown>][] = [
  ['begin', (api) => api.begin(api.issue())],
  ['read', (api) => api.read(api.issue())],
  ['write', (api) => api.write(api.issue(), 0, 1, record)],
  ['discard', (api) => api.discard(api.issue(), 0)],
];

describe('keyed recovery on a connection closed under it', () => {
  it.each(calls)('%s settles on an error that no abort follows', async (_, call) => {
    const cause = new DOMException('The connection is closing.', 'UnknownError');

    const result = await call(createKeyedRecoveryStorage(errorOnlyDatabase(cause)));

    expect(result).toEqual({ status: 'storage-error', cause, quota: false });
  });

  it('reports what ended the transaction, not the pending request it cancelled', async () => {
    const quota = new DOMException('Full.', 'QuotaExceededError');
    const cancelled = new DOMException('Aborted.', 'AbortError');
    const api = createKeyedRecoveryStorage(errorOnlyDatabase(cancelled, quota));

    expect(await api.read(api.issue())).toEqual({ status: 'storage-error', cause: quota, quota: true });
  });
});
