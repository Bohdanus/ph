import { expect, test } from './fixtures/extended-test';

test('tile archive preserves committed tiles across native IndexedDB aborts and connection close', async ({ page }) => {
  await page.route('**/pework-1518-tile-fixture', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<title>Tile archive fixture</title>' })
  );
  await page.goto('/pework-1518-tile-fixture');
  const result = await page.evaluate(async () => {
    const archivePath = '/src/engine/memory/tile-archive.ts';
    const colorPath = '/src/engine/contracts/color.ts';
    const ledgerPath = '/src/engine/memory/architecture-workspace-memory-ledger.ts';
    const { TileArchive } = (await import(
      /* @vite-ignore */ archivePath
    )) as typeof import('../src/engine/memory/tile-archive.ts');
    const { LINEAR_SRGB_WORKING } = (await import(
      /* @vite-ignore */ colorPath
    )) as typeof import('../src/engine/contracts/color.ts');
    const { WorkspaceMemoryLedger } = (await import(
      /* @vite-ignore */ ledgerPath
    )) as typeof import('../src/engine/memory/architecture-workspace-memory-ledger.ts');
    const name = `tile-archive-test-${crypto.randomUUID()}`;
    async function open(): Promise<IDBDatabase> {
      return new Promise((resolve, reject) => {
        const request = indexedDB.open(name, 1);
        request.onupgradeneeded = () => request.result.createObjectStore('tiles');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    }
    async function errorName(promise: Promise<unknown>) {
      try {
        await promise;
      } catch (error) {
        if (error instanceof DOMException) return error.name;
        throw error;
      }
      throw new Error('Expected the transaction to reject');
    }

    const db1 = await open();
    const db2 = await open();
    const ledger = new WorkspaceMemoryLedger(1024);
    const a = new TileArchive(db1, 'tiles', ledger);
    const b = new TileArchive(db2, 'tiles', ledger);
    const meta = { semantic: 'color', format: 'rgba8-unorm', width: 1, height: 1, color: LINEAR_SRGB_WORKING } as const;
    const pixels = new Uint8Array([10, 20, 30, 255]);
    const originalPut = IDBObjectStore.prototype.put;
    try {
      const colorId = await a.put(meta, pixels);
      const sameId = await b.put(meta, pixels);
      const maskId = await b.put({ ...meta, semantic: 'mask' }, pixels);

      let abortedAfterSuccess = false;
      IDBObjectStore.prototype.put = function (value, key) {
        const request = originalPut.call(this, value, key);
        request.addEventListener(
          'success',
          () => {
            abortedAfterSuccess = true;
            this.transaction.abort();
          },
          { once: true }
        );
        return request;
      };
      const aborted = await errorName(a.put(meta, new Uint8Array([99, 20, 30, 255])));
      IDBObjectStore.prototype.put = function () {
        throw new DOMException('injected quota refusal', 'QuotaExceededError');
      };
      const quota = await errorName(b.put(meta, pixels));
      IDBObjectStore.prototype.put = originalPut;

      const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
        const request = db2.transaction('tiles', 'readonly').objectStore('tiles').getAllKeys();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const readWhileClosing = a.get(colorId, meta);
      db1.close();
      const first = await readWhileClosing;
      const closed = await errorName(a.put(meta, pixels));
      const second = await b.get(colorId, meta);
      const restored = Array.from(second.payload);
      const sharedStorageDistinctBuffers = first.payload.buffer !== second.payload.buffer;
      const liveBytes = ledger.snapshot().liveBytes;
      first.lease.release();
      second.lease.release();
      return {
        sameContent: colorId === sameId,
        differentMeaning: colorId !== maskId,
        committedExpectedKeys: keys.length === 2 && keys.includes(colorId) && keys.includes(maskId),
        restored,
        abortedAfterSuccess,
        aborted,
        quota,
        closed,
        sharedStorageDistinctBuffers,
        liveBytes,
        final: ledger.snapshot(),
      };
    } finally {
      IDBObjectStore.prototype.put = originalPut;
      db1.close();
      db2.close();
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
      });
    }
  });

  expect(result).toMatchObject({
    sameContent: true,
    differentMeaning: true,
    committedExpectedKeys: true,
    restored: [10, 20, 30, 255],
    abortedAfterSuccess: true,
    aborted: 'AbortError',
    quota: 'QuotaExceededError',
    closed: 'InvalidStateError',
    sharedStorageDistinctBuffers: true,
    liveBytes: 8,
    final: { liveBytes: 0, unmaterializedBytes: 0, headroomBytes: 0, openReservations: 0 },
  });
});
