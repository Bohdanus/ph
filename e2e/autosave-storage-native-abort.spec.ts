import { expect, test, type Page } from './fixtures/extended-test';

/**
 * Exercise the real storage module in a fresh browser origin context without
 * starting the editor's autosave loop. The native transaction is aborted after
 * its put request succeeds, while it can still roll back.
 */
async function exerciseStorage(page: Page, phase: 'abort' | 'read' | 'commit') {
  return page.evaluate(async (phase) => {
    const url = '/src/contexts/autosave-storage.ts';
    const storage = (await import(/* @vite-ignore */ url)) as typeof import('../src/contexts/autosave-storage');
    const record = (version: 'A' | 'B') => ({
      metadata: {
        fileName: `${version}.psd`,
        documentId: version,
        documentRevision: version === 'A' ? 1 : 2,
        branchRevision: 0,
        historyIndex: version === 'A' ? 1 : 2,
        toolName: 'draw' as const,
        color: '#123456',
        backgroundColor: '#ffffff',
        totalSize: { width: 2, height: 2 },
        documentFrame: { x: 0, y: 0, width: 2, height: 2 },
        savedAt: version === 'A' ? 100 : 200,
      },
      buffer: new Uint8Array(version === 'A' ? [1, 2, 3, 4] : [9, 8, 7, 6, 5]).buffer,
    });
    const read = async () => {
      const saved = await storage.loadAutosave();
      return saved ? { metadata: saved.metadata, bytes: Array.from(new Uint8Array(saved.buffer)) } : null;
    };
    if (phase === 'read') return { saved: await read(), events: [] };
    if (phase === 'abort') await storage.saveAutosave(record('A'));

    const events: string[] = [];
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      const request = key === undefined ? original.call(this, value) : original.call(this, value, key);
      const candidate = value as { key?: string; metadata?: { documentId?: string } } | null;
      if (
        this.transaction.db.name === 'lightshop-autosave' &&
        this.name === 'documents' &&
        this.transaction.mode === 'readwrite' &&
        candidate?.key === 'current' &&
        candidate.metadata?.documentId === 'B'
      ) {
        events.push('put');
        const transaction = this.transaction;
        transaction.addEventListener('complete', () => events.push('complete'), { once: true });
        transaction.addEventListener('abort', () => events.push('abort'), { once: true });
        request.addEventListener(
          'success',
          () => {
            events.push('request-success');
            if (phase === 'abort') transaction.abort();
          },
          { once: true }
        );
      }
      return request;
    };
    try {
      try {
        await storage.saveAutosave(record('B'));
        events.push('resolved');
      } catch {
        events.push('rejected');
      }
      return { saved: await read(), events };
    } finally {
      IDBObjectStore.prototype.put = original;
    }
  }, phase);
}

test('native put abort preserves the prior autosave through reload', async ({ page }) => {
  await page.route('**/native-autosave-proof', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Autosave storage proof</title>' })
  );
  await page.goto('/native-autosave-proof');
  const aborted = await exerciseStorage(page, 'abort');
  expect(aborted.events).toEqual(['put', 'request-success', 'abort', 'rejected']);
  const savedA = {
    metadata: {
      fileName: 'A.psd',
      documentId: 'A',
      documentRevision: 1,
      branchRevision: 0,
      historyIndex: 1,
      toolName: 'draw',
      color: '#123456',
      backgroundColor: '#ffffff',
      totalSize: { width: 2, height: 2 },
      documentFrame: { x: 0, y: 0, width: 2, height: 2 },
      savedAt: 100,
    },
    bytes: [1, 2, 3, 4],
  };
  expect(aborted.saved).toEqual(savedA);
  await page.reload();
  expect((await exerciseStorage(page, 'read')).saved).toEqual(savedA);

  const committed = await exerciseStorage(page, 'commit');
  expect(committed.events).toEqual(['put', 'request-success', 'complete', 'resolved']);
  const savedB = {
    metadata: {
      ...savedA.metadata,
      fileName: 'B.psd',
      documentId: 'B',
      documentRevision: 2,
      historyIndex: 2,
      savedAt: 200,
    },
    bytes: [9, 8, 7, 6, 5],
  };
  expect(committed.saved).toEqual(savedB);
  await page.reload();
  expect((await exerciseStorage(page, 'read')).saved).toEqual(savedB);
});
