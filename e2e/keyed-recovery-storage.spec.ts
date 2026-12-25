import { expect, test } from '@playwright/test';

test('keyed recovery: real IndexedDB lifetime, generation, quota and abort fences', async ({ page }) => {
  // Same-origin Vite source module, without mounting the editor or opening its legacy DB.
  await page.route('**/keyed-recovery-probe', route => route.fulfill({ contentType: 'text/html', body: '<html></html>' }));
  await page.goto('/keyed-recovery-probe');
  const result = await page.evaluate(async () => {
    const modulePath = '/src/contexts/keyed-recovery-storage.ts';
    const { createKeyedRecoveryStorage } = await import(modulePath) as typeof import('../src/contexts/keyed-recovery-storage.ts');
    type Record = import('../src/contexts/autosave-storage.ts').AutosaveRecord;
    type Result<T> = import('../src/contexts/keyed-recovery-storage.ts').RecoveryResult<T>;
    const check = (condition: unknown, label: string) => {
      if (!condition) throw new Error(label);
    };
    const accepted = <T>(result: Result<T>): T => {
      if (result.status !== 'ok') throw new Error('Expected success: ' + JSON.stringify(result));
      return result.value;
    };
    const refused = (result: Result<unknown>, reason: string) => {
      check(result.status === 'refused' && result.reason === reason, 'Expected refusal ' + reason + ': ' + JSON.stringify(result));
    };
    const record = (pixel: number, revision: number): Record => ({
      metadata: {
        fileName: 'same.psd', documentId: 'reused-document', documentRevision: revision, branchRevision: 0,
        historyIndex: 0, toolName: 'reposition', color: '#000000', backgroundColor: '#ffffff',
        totalSize: { width: 1, height: 1 }, documentFrame: { x: 0, y: 0, width: 1, height: 1 },
        savedAt: revision,
      },
      buffer: Uint8Array.of(pixel, 17, 211, 255).buffer,
    });
    const name = 'keyed-recovery-proof-' + crypto.randomUUID();
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('documents', { keyPath: 'key' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const native = <T>(operation: (store: IDBObjectStore) => IDBRequest<T>) => new Promise<T>((resolve, reject) => {
      const tx = db.transaction('documents', 'readwrite');
      const req = operation(tx.objectStore('documents'));
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error);
    });
    // Actual native request succeeds, then the native transaction aborts. Quota is
    // injected at put admission, not claimed as a real exhausted disk experiment.
    const fault = (method: 'put' | 'delete' | 'add', quota = false) => ({
      transaction(storeName: string, mode: IDBTransactionMode) {
        const tx = db.transaction(storeName, mode);
        const objectStore = tx.objectStore.bind(tx);
        tx.objectStore = (storeName: string) => {
          const store = objectStore(storeName);
          const operation = store[method].bind(store) as (value: never) => IDBRequest;
          Object.defineProperty(store, method, { value: (value: never) => {
            if (quota) throw new DOMException('Injected quota pressure', 'QuotaExceededError');
            const req = operation(value);
            req.addEventListener('success', () => tx.abort(), { once: true });
            return req;
          } });
          return store;
        };
        return tx;
      },
    }) as unknown as IDBDatabase;
    try {
      const legacy = { key: 'current', ...record(99, 99) };
      await native(store => store.add(legacy));
      const api = createKeyedRecoveryStorage(db);
      const a = api.issue(), b = api.issue();
      const verify = async (authority: typeof a, generation: number, pixel: number) => {
        const value = accepted(await api.read(authority));
        if (value.kind !== 'committed') throw new Error('Expected committed row');
        check(value.generation === generation, 'Wrong generation');
        check(value.record.metadata.fileName === 'same.psd' && value.record.metadata.documentRevision === generation,
          'Wrong metadata');
        check(Array.from(new Uint8Array(value.record.buffer)).join(',') === [pixel, 17, 211, 255].join(','), 'Wrong bytes');
      };
      check(a.key !== b.key && a.lifecycle !== b.lifecycle, 'Distinct identities');
      refused(await api.begin({ ...a }), 'unknown-creation');
      refused(await api.write(a, 0, 1, record(1, 1)), 'missing');
      const beginA = api.begin(a);
      refused(await api.begin(a), 'unknown-creation');
      accepted(await beginA);
      accepted(await api.begin(b));
      check(accepted(await api.read(a)).kind === 'reserved', 'Reservation must not be recoverable');
      refused(await api.write(a, 0, 1, { ...record(1, 1), buffer: new ArrayBuffer(0) }), 'invalid-input');
      accepted(await api.write(a, 0, 3, record(13, 3)));
      accepted(await api.write(b, 0, 7, record(27, 7)));
      accepted(await api.write(a, 3, 5, record(15, 5)));
      refused(await api.write(a, 3, 4, record(14, 4)), 'stale-generation');
      refused(await api.discard(a, 3), 'stale-generation');
      await verify(a, 5, 15);
      await verify(b, 7, 27);
      const c = api.issue();
      // A caller closing during an initiated reservation awaits that exact create before discard.
      const pendingCreate = api.begin(c);
      accepted(await pendingCreate);
      accepted(await api.discard(c, 0));
      refused(await api.write(c, 0, 1, record(1, 1)), 'missing');
      refused(await api.begin(c), 'unknown-creation');
      const next = api.issue();
      accepted(await api.begin(next));
      refused(await api.write({ key: next.key, lifecycle: c.lifecycle }, 0, 1, record(1, 1)), 'foreign');
      refused(await api.write({ key: 'current', lifecycle: a.lifecycle }, 0, 1, record(1, 1)), 'invalid-input');
      accepted(await api.write(next, 0, 1, record(31, 1)));
      const writers = await Promise.all([api.write(a, 5, 6, record(16, 6)), api.write(a, 5, 8, record(18, 8)),
        api.write(b, 7, 9, record(29, 9))]);
      check(writers[2].status === 'ok', 'Independent B write');
      check(writers.slice(0, 2).filter(r => r.status === 'ok').length === 1, 'Only one same-generation writer may commit');
      const winner = accepted(writers[0].status === 'ok' ? writers[0] : writers[1]);
      refused(writers[0].status === 'ok' ? writers[1] : writers[0], 'stale-generation');
      await verify(a, winner, winner === 6 ? 16 : 18);
      await verify(b, 9, 29);
      const aborted = await createKeyedRecoveryStorage(fault('put')).write(a, winner, 10, record(20, 10));
      check(aborted.status === 'storage-error' && !aborted.quota, 'Put success then abort is not commit');
      const quota = await createKeyedRecoveryStorage(fault('put', true)).write(a, winner, 10, record(20, 10));
      check(quota.status === 'storage-error' && quota.quota, 'Distinguish quota failure');
      await verify(a, winner, winner === 6 ? 16 : 18);
      const failedDelete = await createKeyedRecoveryStorage(fault('delete')).discard(a, winner);
      check(failedDelete.status === 'storage-error', 'Delete success then abort is not discard');
      await verify(a, winner, winner === 6 ? 16 : 18);
      const failedCreateApi = createKeyedRecoveryStorage(fault('add'));
      const failedCreate = failedCreateApi.issue();
      check((await failedCreateApi.begin(failedCreate)).status === 'storage-error', 'Add abort');
      refused(await failedCreateApi.begin(failedCreate), 'unknown-creation');
      refused(await api.read(failedCreate), 'missing');
      accepted(await api.discard(a, winner));
      refused(await api.write(a, winner, 11, record(21, 11)), 'missing');
      refused(await api.begin(a), 'unknown-creation');
      await verify(b, 9, 29);
      await verify(next, 1, 31);
      const retained = await native(store => store.get('current'));
      check(JSON.stringify(retained.metadata) === JSON.stringify(legacy.metadata) &&
        Array.from(new Uint8Array(retained.buffer)).join(',') === '99,17,211,255', 'Legacy sentinel unchanged');
      return 'passed';
    } finally {
      db.close();
      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.deleteDatabase(name);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error);
      });
    }
  });
  expect(result).toBe('passed');
});
