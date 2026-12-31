import type { AutosaveRecord } from '../src/contexts/autosave-storage.ts';
import type * as Writer from '../src/contexts/__tests__/keyed-recovery-capture-writer.prototype.ts';
import type * as Storage from '../src/contexts/keyed-recovery-storage.ts';
import { expect, test } from './fixtures/extended-test';

type Answer = Storage.RecoveryResult<unknown>;
type Probe = {
  createKeyedRecoveryStorage: typeof Storage.createKeyedRecoveryStorage;
  open: () => Promise<IDBDatabase>;
  record: (bytes: number, revision: number) => AutosaveRecord;
  put: (db: IDBDatabase, row: object) => Promise<void>;
  raw: (db: IDBDatabase, key: string) => Promise<unknown>;
};

test('keyed recovery: real IndexedDB lifetime, generation, quota and abort fences', async ({ page }) => {
  // Same-origin Vite source module, without mounting the editor or opening its legacy DB.
  await page.route('**/keyed-recovery-probe', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<html></html>' })
  );
  await page.goto('/keyed-recovery-probe');
  const outcome = await page.evaluate(async () => {
    const modulePath = '/src/contexts/keyed-recovery-storage.ts';
    const { createKeyedRecoveryStorage } = (await import(
      modulePath
    )) as typeof import('../src/contexts/keyed-recovery-storage.ts');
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
      check(
        result.status === 'refused' && result.reason === reason,
        'Expected refusal ' + reason + ': ' + JSON.stringify(result)
      );
    };
    const record = (pixel: number, revision: number): Record => ({
      metadata: {
        fileName: 'same.psd',
        documentId: 'reused-document',
        documentRevision: revision,
        branchRevision: 0,
        historyIndex: 0,
        toolName: 'reposition',
        color: '#000000',
        backgroundColor: '#ffffff',
        totalSize: { width: 1, height: 1 },
        documentFrame: { x: 0, y: 0, width: 1, height: 1 },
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
    const native = <T>(operation: (store: IDBObjectStore) => IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction('documents', 'readwrite');
        const req = operation(tx.objectStore('documents'));
        tx.oncomplete = () => resolve(req.result);
        tx.onabort = () => reject(tx.error);
      });
    // Actual native request succeeds, then the native transaction aborts. Quota is
    // injected at put admission, not claimed as a real exhausted disk experiment.
    const fault = (method: 'put' | 'delete' | 'add', quota = false) =>
      ({
        transaction(storeName: string, mode: IDBTransactionMode) {
          const tx = db.transaction(storeName, mode);
          const objectStore = tx.objectStore.bind(tx);
          tx.objectStore = (requested: string) => {
            const store = objectStore(requested);
            const operation = store[method].bind(store) as (value: never) => IDBRequest;
            Object.defineProperty(store, method, {
              value: (value: never) => {
                if (quota) throw new DOMException('Injected quota pressure', 'QuotaExceededError');
                const req = operation(value);
                req.addEventListener('success', () => tx.abort(), { once: true });
                return req;
              },
            });
            return store;
          };
          return tx;
        },
      }) as unknown as IDBDatabase;
    try {
      const legacy = { key: 'current', ...record(99, 99) };
      await native((store) => store.add(legacy));
      const api = createKeyedRecoveryStorage(db);
      const a = api.issue(),
        b = api.issue();
      const verify = async (authority: typeof a, generation: number, pixel: number) => {
        const value = accepted(await api.read(authority));
        if (value.kind !== 'committed') throw new Error('Expected committed row');
        check(value.generation === generation, 'Wrong generation');
        check(
          value.record.metadata.fileName === 'same.psd' && value.record.metadata.documentRevision === generation,
          'Wrong metadata'
        );
        check(
          Array.from(new Uint8Array(value.record.buffer)).join(',') === [pixel, 17, 211, 255].join(','),
          'Wrong bytes'
        );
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
      const writers = await Promise.all([
        api.write(a, 5, 6, record(16, 6)),
        api.write(a, 5, 8, record(18, 8)),
        api.write(b, 7, 9, record(29, 9)),
      ]);
      check(writers[2].status === 'ok', 'Independent B write');
      check(
        writers.slice(0, 2).filter((r) => r.status === 'ok').length === 1,
        'Only one same-generation writer may commit'
      );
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
      const retained = await native((store) => store.get('current'));
      check(
        JSON.stringify(retained.metadata) === JSON.stringify(legacy.metadata) &&
          Array.from(new Uint8Array(retained.buffer)).join(',') === '99,17,211,255',
        'Legacy sentinel unchanged'
      );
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
  expect(outcome).toBe('passed');
});

/** The probe page: the storage module alone, with `openDatabase` and a record maker on `window`. */
const openProbe = async (page: import('@playwright/test').Page) => {
  await page.route('**/keyed-recovery-probe', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<html></html>' })
  );
  await page.goto('/keyed-recovery-probe');
  await page.evaluate(async () => {
    const modulePath = '/src/contexts/keyed-recovery-storage.ts';
    const { createKeyedRecoveryStorage } = (await import(modulePath)) as typeof Storage;
    const name = 'keyed-recovery-probe-' + crypto.randomUUID();
    const open = () =>
      new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name, 1);
        request.onupgradeneeded = () => request.result.createObjectStore('documents', { keyPath: 'key' });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const record = (bytes: number, revision: number): AutosaveRecord => ({
      metadata: {
        fileName: 'same.psd',
        documentId: 'reused-document',
        documentRevision: revision,
        branchRevision: 0,
        historyIndex: 0,
        toolName: 'reposition',
        color: '#000000',
        backgroundColor: '#ffffff',
        totalSize: { width: 1, height: 1 },
        documentFrame: { x: 0, y: 0, width: 1, height: 1 },
        savedAt: revision,
      },
      buffer: new Uint8Array(bytes).fill(revision).buffer,
    });
    const put = (db: IDBDatabase, row: object) =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction('documents', 'readwrite');
        tx.objectStore('documents').put(row);
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    const raw = (db: IDBDatabase, key: string) =>
      new Promise<unknown>((resolve, reject) => {
        const request = db.transaction('documents').objectStore('documents').get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    Object.assign(window, { probe: { createKeyedRecoveryStorage, open, record, put, raw } });
  });
};

test('keyed recovery: two connections, both write and discard orderings, and a reopened read', async ({ page }) => {
  await openProbe(page);
  const seen = await page.evaluate(async () => {
    const { createKeyedRecoveryStorage, open, record } = (window as unknown as { probe: Probe }).probe;
    const [first, second] = [await open(), await open()];
    const a = createKeyedRecoveryStorage(first);
    const b = createKeyedRecoveryStorage(second);
    const word = (result: Answer) => (result.status === 'ok' ? 'ok' : 'reason' in result ? result.reason : 'error');

    const shared = a.issue();
    await a.begin(shared);
    const race = await Promise.all([a.write(shared, 0, 1, record(4, 1)), b.write(shared, 0, 2, record(4, 2))]);

    const writeFirst = a.issue();
    await a.begin(writeFirst);
    const [wrote, late] = await Promise.all([a.write(writeFirst, 0, 1, record(4, 1)), b.discard(writeFirst, 0)]);
    const discardFirst = a.issue();
    await a.begin(discardFirst);
    const [discarded, lost] = await Promise.all([
      b.discard(discardFirst, 0),
      a.write(discardFirst, 0, 1, record(4, 1)),
    ]);

    first.close();
    second.close();
    const reopened = createKeyedRecoveryStorage(await open());
    const survivor = await reopened.read(writeFirst);
    return {
      race: race.map(word).sort(),
      writeFirst: [word(wrote), word(late)],
      discardFirst: [word(discarded), word(lost)],
      reopened:
        survivor.status === 'ok' && survivor.value.kind === 'committed'
          ? [survivor.value.generation, new Uint8Array(survivor.value.record.buffer).join(',')]
          : word(survivor),
    };
  });
  expect(seen).toEqual({
    race: ['ok', 'stale-generation'],
    writeFirst: ['ok', 'stale-generation'],
    discardFirst: ['ok', 'missing'],
    reopened: [1, '1,1,1,1'],
  });
});

test('keyed recovery: a damaged payload can be discarded, behind the same fences', async ({ page }) => {
  await openProbe(page);
  const seen = await page.evaluate(async () => {
    const { createKeyedRecoveryStorage, open, record, put, raw } = (window as unknown as { probe: Probe }).probe;
    const db = await open();
    const api = createKeyedRecoveryStorage(db);
    const word = (result: Answer) => (result.status === 'ok' ? 'ok' : 'reason' in result ? result.reason : 'error');
    const damaged = async (row: object) => {
      const authority = api.issue();
      await api.begin(authority);
      await put(db, { ...authority, format: 1, kind: 'committed', generation: 3, ...row });
      return authority;
    };
    const payload = await damaged({ record: { metadata: null, buffer: null } });
    const stranger = api.issue();
    const reported = await api.read(payload);
    const steps = [
      word(await api.read(payload)),
      word(await api.discard(payload, 2)),
      word(await api.discard({ key: payload.key, lifecycle: stranger.lifecycle }, 3)),
      word(await api.discard(payload, 3)),
      word(await api.read(payload)),
    ];
    const kind = await damaged({ kind: 'something-else' });
    // With a readable record, so that nothing but the format can be what refuses the write.
    const unknownFormat = await damaged({ format: 2, record: record(4, 3) });
    const unknownGeneration = await damaged({ generation: -1 });
    return {
      reportedGeneration: reported.status === 'refused' ? reported.generation : reported.status,
      steps,
      kind: [word(await api.read(kind)), word(await api.discard(kind, 3))],
      quarantined: [
        word(await api.write(unknownFormat, 3, 4, record(4, 1))),
        word(await api.write(unknownGeneration, 3, 4, record(4, 1))),
        word(await api.discard(unknownFormat, 3)),
        word(await api.discard(unknownGeneration, 3)),
        (await raw(db, unknownFormat.key)) !== undefined,
        (await raw(db, unknownGeneration.key)) !== undefined,
      ],
    };
  });
  expect(seen).toEqual({
    reportedGeneration: 3,
    steps: ['invalid-record', 'stale-generation', 'foreign', 'ok', 'missing'],
    kind: ['invalid-record', 'ok'],
    quarantined: ['invalid-record', 'invalid-record', 'invalid-record', 'invalid-record', true, true],
  });
});

test('keyed recovery: what a write captures and what it refuses', async ({ page }) => {
  await openProbe(page);
  const seen = await page.evaluate(async () => {
    const { createKeyedRecoveryStorage, open, record } = (window as unknown as { probe: Probe }).probe;
    const api = createKeyedRecoveryStorage(await open());
    const word = (result: Answer) => (result.status === 'ok' ? 'ok' : 'reason' in result ? result.reason : 'error');
    const authority = api.issue();
    await api.begin(authority);
    const late = record(4, 1);
    const pending = api.write(authority, 0, 5, late);
    late.metadata.fileName = 'renamed-after-the-call.psd';
    const written = word(await pending);

    const detached = record(4, 6);
    const doomed = api.write(authority, 5, 6, detached);
    structuredClone(detached.buffer, { transfer: [detached.buffer] });

    const kept = await (async () => {
      const emptied = word(await doomed);
      const same = word(await api.write(authority, 5, 5, record(4, 7)));
      const back = word(await api.write(authority, 5, 4, record(4, 7)));
      const value = await api.read(authority);
      return {
        emptied,
        same,
        back,
        stored:
          value.status === 'ok' && value.value.kind === 'committed'
            ? [value.value.generation, value.value.record.metadata.fileName]
            : word(value),
      };
    })();
    return { written, ...kept };
  });
  expect(seen).toEqual({
    written: 'ok',
    emptied: 'invalid-record',
    same: 'invalid-input',
    back: 'invalid-input',
    stored: [5, 'same.psd'],
  });
});

test('keyed recovery: a real exhausted quota is reported and keeps the earlier rows', async ({ page }) => {
  await openProbe(page);
  // Set before the origin's first write: Chrome keeps the allowance it read for one write and spends the next from it.
  const cdp = await page.context().newCDPSession(page);
  const origin = new URL(page.url()).origin;
  await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1024 * 1024 });
  const seen = await page.evaluate(async () => {
    const { createKeyedRecoveryStorage, open, record } = (window as unknown as { probe: Probe }).probe;
    const api = createKeyedRecoveryStorage(await open());
    const authority = api.issue();
    await api.begin(authority);
    const earlier = await api.write(authority, 0, 1, record(4, 1));

    // Random bytes, or compression would fit them inside the limit.
    const large = record(8 * 1024 * 1024, 2);
    const bytes = new Uint8Array(large.buffer);
    for (let at = 0; at < bytes.length; at += 65536) crypto.getRandomValues(bytes.subarray(at, at + 65536));
    const refused = await api.write(authority, 1, 2, large);

    const after = await api.read(authority);
    return {
      earlier: earlier.status,
      refused: [refused.status, refused.status === 'storage-error' && refused.quota],
      after:
        after.status === 'ok' && after.value.kind === 'committed'
          ? [after.value.generation, new Uint8Array(after.value.record.buffer).join(',')]
          : after.status,
    };
  });
  expect(seen).toEqual({ earlier: 'ok', refused: ['storage-error', true], after: [1, '1,1,1,1'] });
});

type CaptureProbe = {
  issuer: ReturnType<typeof Writer.createRecoveryWriterIssuer<ImageData>>;
  opening: (
    documentId: string,
    seed: number
  ) => Writer.RecoveryOpening<ImageData> & { live: ImageData; paint: (value: number) => void };
  capture: (writer: {
    capture: ReturnType<CaptureProbe['issuer']['open']>['capture'];
  }) => Promise<Writer.CaptureReceipt>;
  row: (address: Storage.RecoveryAuthority) => Promise<{ generation: number; documentId: string; pixels: number[] }>;
  decode: (buffer: ArrayBuffer) => Promise<number[]>;
  gate: { open: Promise<void> };
  fault: { abortNextPut: boolean };
};

test('keyed recovery: the accepted-capture writer keeps the accepted pixels across a reload', async ({ page }) => {
  await page.route('**/keyed-recovery-probe', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<html></html>' })
  );
  await page.goto('/keyed-recovery-probe');

  // Installed again after the reload: the second page is a new runtime that has only the database and an offer.
  const install = () =>
    page.evaluate(async () => {
      const storagePath = '/src/contexts/keyed-recovery-storage.ts';
      const writerPath = '/src/contexts/__tests__/keyed-recovery-capture-writer.prototype.ts';
      const { createKeyedRecoveryStorage } = (await import(
        storagePath
      )) as typeof import('../src/contexts/keyed-recovery-storage.ts');
      const { createRecoveryWriterIssuer } = (await import(
        writerPath
      )) as typeof import('../src/contexts/__tests__/keyed-recovery-capture-writer.prototype.ts');

      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('recovery-capture-proof', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('documents', { keyPath: 'key' });
        request.onsuccess = () => {
          resolve(request.result);
        };
        request.onerror = () => {
          reject(request.error ?? new Error('open failed'));
        };
      });
      // The next readwrite transaction is aborted by the browser after its put has succeeded.
      const fault = { abortNextPut: false };
      const faultingDb = {
        transaction(storeName: string, mode: IDBTransactionMode) {
          const transaction = db.transaction(storeName, mode);
          if (mode !== 'readwrite' || !fault.abortNextPut) return transaction;
          fault.abortNextPut = false;
          const store = transaction.objectStore(storeName);
          const put = store.put.bind(store);
          store.put = (value: unknown) => {
            const request = put(value);
            request.onsuccess = () => {
              transaction.abort();
            };
            return request;
          };
          transaction.objectStore = () => store;
          return transaction;
        },
      } as IDBDatabase;
      const storage = createKeyedRecoveryStorage(faultingDb);

      const canvasOf = (width: number, height: number) => {
        const context = new OffscreenCanvas(width, height).getContext('2d');
        if (!context) throw new Error('no 2d context');
        return context;
      };
      const gate: { open: Promise<void> } = { open: Promise.resolve() };
      const issuer = createRecoveryWriterIssuer(storage, async (source: ImageData) => {
        await gate.open;
        const context = canvasOf(source.width, source.height);
        context.putImageData(source, 0, 0);
        return (await context.canvas.convertToBlob({ type: 'image/png' })).arrayBuffer();
      });
      const opening = (documentId: string, seed: number) => {
        const lifetime = {};
        // Opaque, so a PNG round trip is exact.
        const live = new ImageData(2, 2);
        const paint = (value: number) => {
          for (let i = 0; i < live.data.length; i++) live.data[i] = i % 4 === 3 ? 255 : (value + i * 7) % 256;
        };
        paint(seed);
        let revision = 0;
        return {
          lifetime,
          live,
          paint,
          pinAccepted: () => ({
            lifetime,
            metadata: {
              fileName: 'same.psd',
              documentId,
              documentRevision: revision,
              branchRevision: 0,
              historyIndex: 0,
              toolName: 'reposition' as const,
              color: '#000000',
              backgroundColor: '#ffffff',
              totalSize: { width: 2, height: 2 },
              documentFrame: { x: 0, y: 0, width: 2, height: 2 },
              savedAt: ++revision,
            },
            source: new ImageData(new Uint8ClampedArray(live.data), 2, 2),
            release: () => {},
          }),
        };
      };
      const row = async (address: { key: string; lifecycle: string }) => {
        const result = await storage.read(address);
        if (result.status !== 'ok' || result.value.kind !== 'committed') throw new Error(JSON.stringify(result));
        return {
          generation: result.value.generation,
          documentId: result.value.record.metadata.documentId,
          pixels: await decode(result.value.record.buffer),
        };
      };
      const decode = async (buffer: ArrayBuffer) => {
        const bitmap = await createImageBitmap(new Blob([buffer], { type: 'image/png' }));
        const context = canvasOf(bitmap.width, bitmap.height);
        context.drawImage(bitmap, 0, 0);
        bitmap.close();
        return Array.from(context.getImageData(0, 0, 2, 2).data);
      };
      const capture: CaptureProbe['capture'] = async (writer) => {
        const result = await writer.capture();
        if (result.status !== 'captured') throw new Error(JSON.stringify(result));
        return result.receipt;
      };
      Object.assign(window, { recoveryProbe: { issuer, opening, capture, row, decode, gate, fault } });
    });

  await install();
  const before = await page.evaluate(async () => {
    const { issuer, opening, capture, row, gate, fault } = (window as unknown as { recoveryProbe: CaptureProbe })
      .recoveryProbe;
    const open = async (documentId: string, seed: number) => {
      const owner = opening(documentId, seed);
      const writer = issuer.open(owner);
      await writer.begin();
      const accepted = Array.from(owner.live.data);
      return { owner, writer, accepted };
    };
    const a = await open('A', 10);
    const b = await open('B', 90);
    await b.writer.submit(await capture(b.writer));

    // A's encoder is held while A is edited in place.
    const bReceipt = await capture(b.writer);
    let release!: () => void;
    gate.open = new Promise<void>((resolve) => {
      release = resolve;
    });
    const capturing = capture(a.writer);
    a.owner.paint(200);
    release();
    const aReceipt = await capturing;
    // Offered while A's writer holds a receipt of its own, so only the receipt's identity can refuse it.
    const crossed = await a.writer.submit(bReceipt);
    const written = await a.writer.submit(aReceipt);

    const next = await capture(a.writer);
    fault.abortNextPut = true;
    const aborted = await a.writer.submit(next);

    return {
      crossed,
      written,
      aborted: aborted.status,
      a: await row(a.writer.address),
      b: await row(b.writer.address),
      aAccepted: a.accepted,
      bAccepted: b.accepted,
      offer: a.writer.address,
      offerB: b.writer.address,
    };
  });
  expect(before.crossed).toEqual({ status: 'capture-refused', reason: 'unverified-capture' });
  expect(before.written).toEqual({ status: 'ok', value: 1 });
  expect(before.aborted).toBe('storage-error');
  expect(before.a).toEqual({ generation: 1, documentId: 'A', pixels: before.aAccepted });
  expect(before.b).toEqual({ generation: 1, documentId: 'B', pixels: before.bAccepted });

  await page.reload();
  await install();
  const after = await page.evaluate(
    async ({ offer, offerB }) => {
      const { issuer, opening, capture, row, decode } = (window as unknown as { recoveryProbe: CaptureProbe })
        .recoveryProbe;
      const stored = await row(offer);
      const owner = opening('A-recovered', 40);
      // The recovered document is what the row holds: its pixels are loaded before the opening is accepted.
      const recovery = await issuer.recover(offer, async (record) => {
        owner.live.data.set(await decode(record.buffer));
        return owner;
      });
      if (recovery.status !== 'recovered') throw new Error(JSON.stringify(recovery));
      const written = await recovery.writer.submit(await capture(recovery.writer));
      const rebound = await row(offer);
      owner.paint(130);
      const edited = await recovery.writer.submit(await capture(recovery.writer));
      return {
        stored,
        written,
        rebound,
        edited,
        latest: await row(offer),
        accepted: Array.from(owner.live.data),
        b: await row(offerB),
        closed: await recovery.writer.close(),
        gone: await issuer.recover(offer, () => opening('C', 1)),
      };
    },
    { offer: before.offer, offerB: before.offerB }
  );
  expect(after.stored).toEqual(before.a);
  expect(after.written).toEqual({ status: 'ok', value: 2 });
  expect(after.rebound).toEqual({ generation: 2, documentId: 'A-recovered', pixels: before.a.pixels });
  expect(after.edited).toEqual({ status: 'ok', value: 3 });
  expect(after.latest).toEqual({ generation: 3, documentId: 'A-recovered', pixels: after.accepted });
  expect(after.b).toEqual(before.b);
  expect(after.closed).toEqual({ status: 'ok', value: 3 });
  expect(after.gone).toMatchObject({ status: 'refused', reason: 'missing' });
});
