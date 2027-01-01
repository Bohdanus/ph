import { expect, test } from './fixtures/extended-test';
import type { AutosaveRecord } from '../src/contexts/autosave-storage';

const PAYLOAD_BYTES = 64 * 1024;

test('measures recovery payloads delivered by legacy and keyed IndexedDB reads', async ({ page }) => {
  // Start without mounting the editor so its background autosave cannot write the slot under test.
  await page.route('**/recovery-payload-probe', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Recovery payload probe</title>' })
  );
  await page.goto('/recovery-payload-probe');

  const proof = await page.evaluate(async (payloadBytes) => {
    const legacyUrl = '/src/contexts/autosave-storage.ts';
    const keyedUrl = '/src/contexts/keyed-recovery-storage.ts';
    const legacy = (await import(/* @vite-ignore */ legacyUrl)) as typeof import('../src/contexts/autosave-storage');
    const keyed = (await import(
      /* @vite-ignore */ keyedUrl
    )) as typeof import('../src/contexts/keyed-recovery-storage');

    const legacyDb = 'lightshop-autosave';
    const keyedDb = 'recovery-payload-qualification';
    const storeName = 'documents';
    const source = (documentId: string, marker: number): AutosaveRecord => {
      const bytes = new Uint8Array(payloadBytes);
      bytes[0] = marker;
      bytes[bytes.length - 1] = marker + 1;
      return {
        metadata: {
          fileName: documentId + '.psd',
          documentId,
          documentRevision: 1,
          branchRevision: 0,
          historyIndex: 1,
          toolName: 'draw',
          color: '#123456',
          backgroundColor: '#ffffff',
          totalSize: { width: 2, height: 2 },
          documentFrame: { x: 0, y: 0, width: 2, height: 2 },
          savedAt: marker,
        },
        buffer: bytes.buffer,
      };
    };
    const summarize = (record: AutosaveRecord | null) => {
      if (!record) return null;
      const bytes = new Uint8Array(record.buffer);
      return {
        documentId: record.metadata.documentId,
        savedAt: record.metadata.savedAt,
        byteLength: bytes.byteLength,
        first: bytes[0],
        last: bytes[bytes.length - 1],
      };
    };

    let recordGets = 0;
    let keyCounts = 0;
    const resultBytes: number[] = [];
    const storagePrototype = IDBObjectStore.prototype;
    const originalGet = storagePrototype.get;
    const originalCount = storagePrototype.count;
    const originalDelete = storagePrototype.delete;
    const getResult = Object.getOwnPropertyDescriptor(IDBRequest.prototype, 'result')?.get;
    if (!getResult) throw new Error('Expected the native IndexedDB result getter');
    const monitored = (store: IDBObjectStore, database: string) =>
      store.name === storeName && store.transaction.db.name === database;

    // Record logical payload bytes on the caller's first result access, without reading any extra
    // request results. This does not measure browser memory or the internal structured clone.
    const measure = async <T>(database: string, act: () => Promise<T>) => {
      recordGets = 0;
      keyCounts = 0;
      resultBytes.length = 0;
      storagePrototype.get = function (query) {
        const request = originalGet.call(this, query);
        if (!monitored(this, database)) return request;
        recordGets += 1;
        let observed = false;
        Object.defineProperty(request, 'result', {
          configurable: true,
          get() {
            const result = getResult.call(request) as
              (Partial<AutosaveRecord> & { record?: Partial<AutosaveRecord> }) | undefined;
            if (!observed) {
              observed = true;
              resultBytes.push((result?.buffer ?? result?.record?.buffer)?.byteLength ?? 0);
            }
            return result;
          },
        });
        return request;
      };
      storagePrototype.count = function (query) {
        if (monitored(this, database)) keyCounts += 1;
        return originalCount.call(this, query);
      };
      try {
        const value = await act();
        return { value, recordGets, keyCounts, resultBytes: [...resultBytes] };
      } finally {
        storagePrototype.get = originalGet;
        storagePrototype.count = originalCount;
      }
    };

    const legacyA = source('legacy-A', 11);
    await legacy.saveAutosave(legacyA);
    const exists = await measure(legacyDb, () => legacy.hasAutosave());
    const offer = await measure(legacyDb, async () => (await legacy.loadAutosave())?.metadata.documentId);
    const staleLegacy = await measure(legacyDb, async () => {
      const result = await legacy.clearAutosaveIfCurrent(({ metadata }) => metadata.documentId === 'other-document');
      return result.status;
    });
    const stillLegacyA = summarize(await legacy.loadAutosave());

    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(keyedDb, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath: 'key' });
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    try {
      const storage = keyed.createKeyedRecoveryStorage(db);
      const authority = storage.issue();
      const keyedA = source('keyed-A', 21);
      const begin = await storage.begin(authority);
      const write = await storage.write(authority, 0, 1, keyedA);
      if (begin.status !== 'ok' || write.status !== 'ok') throw new Error('Could not seed keyed recovery');
      const staleKeyed = await measure(keyedDb, async () => {
        const result = await storage.discard(authority, 0);
        return result.status === 'refused' ? result.reason : result.status;
      });

      // Abort the real delete after the request succeeds, while its transaction can still roll back.
      const deleteEvents: string[] = [];
      storagePrototype.delete = function (query) {
        const request = originalDelete.call(this, query);
        if (monitored(this, keyedDb) && query === authority.key) {
          const transaction = this.transaction;
          transaction.addEventListener('abort', () => deleteEvents.push('abort'), { once: true });
          request.addEventListener(
            'success',
            () => {
              deleteEvents.push('request-success');
              transaction.abort();
            },
            { once: true }
          );
        }
        return request;
      };
      const abortedDiscard = await measure(keyedDb, async () => (await storage.discard(authority, 1)).status).finally(
        () => {
          storagePrototype.delete = originalDelete;
        }
      );

      const stillKeyedA = await measure(keyedDb, async () => {
        const read = await storage.read(authority);
        if (read.status !== 'ok' || read.value.kind !== 'committed') return null;
        return { generation: read.value.generation, record: summarize(read.value.record) };
      });
      const committedDiscard = await measure(keyedDb, async () => (await storage.discard(authority, 1)).status);
      const afterDiscard = await storage.read(authority);
      return {
        exists,
        offer,
        staleLegacy,
        stillLegacyA,
        staleKeyed,
        abortedDiscard,
        deleteEvents,
        stillKeyedA,
        committedDiscard,
        afterDiscard: afterDiscard.status === 'refused' ? afterDiscard.reason : afterDiscard.status,
        legacyAfterKeyedDiscard: summarize(await legacy.loadAutosave()),
      };
    } finally {
      db.close();
    }
  }, PAYLOAD_BYTES);

  const fullRecord = { recordGets: 1, keyCounts: 0, resultBytes: [PAYLOAD_BYTES] };
  const legacyA = { documentId: 'legacy-A', savedAt: 11, byteLength: PAYLOAD_BYTES, first: 11, last: 12 };
  expect(proof.exists).toEqual({ value: true, recordGets: 0, keyCounts: 1, resultBytes: [] });
  expect(proof.offer).toEqual({ value: 'legacy-A', ...fullRecord });
  expect(proof.staleLegacy).toEqual({ value: 'other-copy', ...fullRecord });
  expect(proof.stillLegacyA).toEqual(legacyA);
  expect(proof.staleKeyed).toEqual({ value: 'stale-generation', ...fullRecord });
  expect(proof.abortedDiscard).toEqual({ value: 'storage-error', ...fullRecord });
  expect(proof.deleteEvents).toEqual(['request-success', 'abort']);
  expect(proof.stillKeyedA).toEqual({
    value: {
      generation: 1,
      record: { documentId: 'keyed-A', savedAt: 21, byteLength: PAYLOAD_BYTES, first: 21, last: 22 },
    },
    ...fullRecord,
  });
  expect(proof.committedDiscard).toEqual({ value: 'ok', ...fullRecord });
  expect(proof.afterDiscard).toBe('missing');
  expect(proof.legacyAfterKeyedDiscard).toEqual(legacyA);
});

test('discarding one keyed copy leaves the other copy byte for byte', async ({ page }) => {
  await page.route('**/recovery-payload-probe', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Recovery payload probe</title>' })
  );
  await page.goto('/recovery-payload-probe');

  const proof = await page.evaluate(async (payloadBytes) => {
    const keyedUrl = '/src/contexts/keyed-recovery-storage.ts';
    const keyed = (await import(
      /* @vite-ignore */ keyedUrl
    )) as typeof import('../src/contexts/keyed-recovery-storage');
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('recovery-payload-two-keys', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('documents', { keyPath: 'key' });
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    try {
      const storage = keyed.createKeyedRecoveryStorage(db);
      const seed = async (documentId: string, marker: number) => {
        const authority = storage.issue();
        const bytes = new Uint8Array(payloadBytes).map((_, index) => (index * marker) % 251);
        const metadata = {
          fileName: documentId + '.psd',
          documentId,
          documentRevision: 1,
          branchRevision: 0,
          historyIndex: 1,
          toolName: 'draw' as const,
          color: '#123456',
          backgroundColor: '#ffffff',
          totalSize: { width: 2, height: 2 },
          documentFrame: { x: 0, y: 0, width: 2, height: 2 },
          savedAt: marker,
        };
        const begun = await storage.begin(authority);
        const written = await storage.write(authority, 0, 1, { metadata, buffer: bytes.buffer });
        if (begun.status !== 'ok' || written.status !== 'ok') throw new Error('Could not seed ' + documentId);
        return { authority, bytes };
      };
      const a = await seed('two-A', 3);
      const b = await seed('two-B', 7);
      const discarded = (await storage.discard(a.authority, 1)).status;
      const left = await storage.read(a.authority);
      const kept = await storage.read(b.authority);
      return {
        discarded,
        a: left.status === 'refused' ? left.reason : left.status,
        b:
          kept.status === 'ok' && kept.value.kind === 'committed'
            ? {
                documentId: kept.value.record.metadata.documentId,
                generation: kept.value.generation,
                identical: new Uint8Array(kept.value.record.buffer).every((byte, index) => byte === b.bytes[index]),
                byteLength: kept.value.record.buffer.byteLength,
              }
            : null,
      };
    } finally {
      db.close();
    }
  }, PAYLOAD_BYTES);

  expect(proof).toEqual({
    discarded: 'ok',
    a: 'missing',
    b: { documentId: 'two-B', generation: 1, identical: true, byteLength: PAYLOAD_BYTES },
  });
});
