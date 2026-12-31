import type * as Lifetimes from '../src/contexts/__tests__/recovery-lifetime-owner.prototype.ts';
import type * as Writer from '../src/contexts/__tests__/keyed-recovery-capture-writer.prototype.ts';
import type * as Storage from '../src/contexts/keyed-recovery-storage.ts';
import { expect, test } from './fixtures/extended-test';

// PEWORK-1965. Real IndexedDB and real PNG encoding under the test-only lifetime owner. The editor is not mounted:
// the events are told to the owner directly, as the accepting owner of a committed transaction would.

type Stored = string | { id: string; generation: number; pixel: number };
type Photo = {
  lifetime: object;
  opening: Writer.RecoveryOpening<ImageData>;
  edit: (pixel: number) => void;
};
type Probe = {
  tell: (event: Lifetimes.LifetimeEvent<ImageData>) => void;
  addressOf: (lifetime: object) => Storage.RecoveryAuthority | null;
  photo: (documentId: string) => Photo;
  stored: (address: Storage.RecoveryAuthority) => Promise<Stored>;
  rowCount: () => Promise<number>;
  quiet: () => Promise<void>;
  holdEncoder: () => () => void;
  holdWrite: () => () => void;
  abortNextPut: () => void;
  encodes: () => number;
  problems: string[];
};

test('recovery lifetime: two same-named photos keep exact copies through switch, held work and close', async ({
  page,
}) => {
  await page.route('**/recovery-lifetime-probe', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<html></html>' })
  );
  await page.goto('/recovery-lifetime-probe');

  // Installed again after the reload: the second page is a new runtime that has only the database.
  const install = () =>
    page.evaluate(async () => {
      const storagePath = '/src/contexts/keyed-recovery-storage.ts';
      const writerPath = '/src/contexts/__tests__/keyed-recovery-capture-writer.prototype.ts';
      const ownerPath = '/src/contexts/__tests__/recovery-lifetime-owner.prototype.ts';
      const { createKeyedRecoveryStorage } = (await import(storagePath)) as typeof Storage;
      const { createRecoveryWriterIssuer } = (await import(writerPath)) as typeof Writer;
      const { createRecoveryLifetimes } = (await import(ownerPath)) as typeof Lifetimes;

      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('recovery-lifetime-proof', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('documents', { keyPath: 'key' });
        request.onsuccess = () => {
          resolve(request.result);
        };
        request.onerror = () => {
          reject(request.error ?? new Error('open failed'));
        };
      });
      // The next put succeeds and the browser then aborts its transaction.
      let abortPut = false;
      const faultingDb = {
        transaction(storeName: string, mode: IDBTransactionMode) {
          const transaction = db.transaction(storeName, mode);
          if (mode !== 'readwrite') return transaction;
          const store = transaction.objectStore(storeName);
          const put = store.put.bind(store);
          store.put = (value: unknown) => {
            const request = put(value);
            if (abortPut) {
              abortPut = false;
              request.addEventListener('success', () => {
                transaction.abort();
              });
            }
            return request;
          };
          transaction.objectStore = () => store;
          return transaction;
        },
      } as IDBDatabase;
      const storage = createKeyedRecoveryStorage(faultingDb);

      const gates = { encoder: [] as Promise<void>[], write: [] as Promise<void>[] };
      const hold = (queue: Promise<void>[]) => {
        let release!: () => void;
        queue.push(
          new Promise<void>((resolve) => {
            release = resolve;
          })
        );
        return release;
      };
      // Storage and encoder work that is running now. A held gate is waiting, not working.
      let working = 0;
      const track = <T>(work: Promise<T>) => {
        working += 1;
        return work.finally(() => {
          working -= 1;
        });
      };
      const gatedStorage: typeof storage = {
        ...storage,
        begin: (...args) => track(storage.begin(...args)),
        discard: (...args) => track(storage.discard(...args)),
        write: (...args) => {
          const gate = gates.write.shift();
          return gate ? gate.then(() => track(storage.write(...args))) : track(storage.write(...args));
        },
      };
      const canvasOf = (width: number, height: number) => {
        const context = new OffscreenCanvas(width, height).getContext('2d');
        if (!context) throw new Error('no 2d context');
        return context;
      };
      let encodes = 0;
      const encode = async (source: ImageData) => {
        const context = canvasOf(source.width, source.height);
        context.putImageData(source, 0, 0);
        return (await context.canvas.convertToBlob({ type: 'image/png' })).arrayBuffer();
      };
      const issuer = createRecoveryWriterIssuer(gatedStorage, async (source: ImageData) => {
        encodes += 1;
        await gates.encoder.shift();
        return track(encode(source));
      });
      const problems: string[] = [];
      const lifetimes = createRecoveryLifetimes(issuer, ({ step }) => problems.push(step));

      // Every photo has the same file name. The pixels are opaque, so a PNG round trip is exact.
      const photo = (documentId: string) => {
        const lifetime = {};
        let pixel = 0;
        let revision = 0;
        return {
          lifetime,
          edit: (next: number) => {
            pixel = next;
            revision += 1;
          },
          opening: {
            lifetime,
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
                totalSize: { width: 1, height: 1 },
                documentFrame: { x: 0, y: 0, width: 1, height: 1 },
                savedAt: revision,
              },
              source: new ImageData(Uint8ClampedArray.of(pixel, 17, 211, 255), 1, 1),
              release: () => {},
            }),
          },
        };
      };
      const stored = async (address: { key: string; lifecycle: string }) => {
        const result = await storage.read(address);
        if (result.status !== 'ok') return 'reason' in result ? result.reason : result.status;
        if (result.value.kind !== 'committed') return result.value.kind;
        const { metadata, buffer } = result.value.record;
        const bitmap = await createImageBitmap(new Blob([buffer], { type: 'image/png' }));
        const context = canvasOf(1, 1);
        context.drawImage(bitmap, 0, 0);
        bitmap.close();
        return {
          id: metadata.documentId,
          generation: result.value.generation,
          pixel: context.getImageData(0, 0, 1, 1).data[0],
        };
      };
      const rowCount = () =>
        new Promise<number>((resolve, reject) => {
          const request = db.transaction('documents').objectStore('documents').count();
          request.onsuccess = () => {
            resolve(request.result);
          };
          request.onerror = () => {
            reject(request.error ?? new Error('count failed'));
          };
        });
      // Until nothing has been working for a few task turns in a row.
      const quiet = async () => {
        for (let idle = 0; idle < 3; idle = working === 0 ? idle + 1 : 0) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          });
        }
      };

      Object.assign(window, {
        lifetimeProbe: {
          tell: lifetimes.accept,
          addressOf: lifetimes.addressOf,
          photo,
          stored,
          rowCount,
          quiet,
          holdEncoder: () => hold(gates.encoder),
          holdWrite: () => hold(gates.write),
          abortNextPut: () => {
            abortPut = true;
          },
          encodes: () => encodes,
          problems,
        },
      });
    });

  await install();
  const seen = await page.evaluate(async () => {
    const probe = (window as unknown as { lifetimeProbe: Probe }).lifetimeProbe;
    const { tell, stored, quiet, addressOf } = probe;
    const born = async (photo: Photo) => {
      tell({ kind: 'born', document: photo.opening });
      await quiet();
    };
    const change = async (photo: Photo, pixel: number) => {
      photo.edit(pixel);
      tell({ kind: 'changed', lifetime: photo.lifetime });
      await quiet();
    };
    const activate = async (photo: Photo) => {
      tell({ kind: 'activated', lifetime: photo.lifetime });
      await quiet();
    };
    const close = async (photo: Photo) => {
      tell({ kind: 'closed', lifetime: photo.lifetime });
      await quiet();
    };

    const a = probe.photo('untitled');
    await born(a);
    await change(a, 11);
    await change(a, 12);
    await change(a, 13);
    const rowA = addressOf(a.lifetime)!;
    const b = probe.photo('untitled');
    await born(b);
    await change(b, 81);
    const rowB = addressOf(b.lifetime)!;
    const apart = { a: await stored(rowA), b: await stored(rowB), keys: rowA.key === rowB.key };

    // A's capture is held in the encoder across the switch: B's does not start until it has finished.
    await activate(a);
    const releaseEncoder = probe.holdEncoder();
    await change(a, 14);
    await activate(b);
    const encodesBefore = probe.encodes();
    await change(b, 82);
    const held = { started: probe.encodes() - encodesBefore, b: await stored(rowB) };
    releaseEncoder();
    await quiet();
    const afterEncoder = { a: await stored(rowA), b: await stored(rowB) };

    // A's write is held, B is acknowledged, and parked A is closed before that write starts.
    await activate(a);
    const releaseWrite = probe.holdWrite();
    await change(a, 15);
    await activate(b);
    await change(b, 83);
    const whileHeld = { a: await stored(rowA), b: await stored(rowB) };
    await close(a);
    releaseWrite();
    await quiet();
    const afterClose = { a: await stored(rowA), b: await stored(rowB) };
    tell({ kind: 'changed', lifetime: a.lifetime });
    await activate(a);
    // Both came late, after the close. B stays the captured photo without being activated again.
    await change(b, 84);
    const afterLate = await stored(rowB);

    probe.abortNextPut();
    await change(b, 85);
    const aborted = await stored(rowB);
    await change(b, 86);
    const retried = await stored(rowB);

    const again = probe.photo('untitled');
    await born(again);
    await change(again, 21);
    const rowAgain = addressOf(again.lifetime)!;

    return {
      apart,
      held,
      afterEncoder,
      whileHeld,
      afterClose,
      afterLate,
      aborted,
      retried,
      reopened: { sameKey: rowAgain.key === rowA.key, a: await stored(rowA), again: await stored(rowAgain) },
      rows: await probe.rowCount(),
      problems: probe.problems,
      offers: { a: rowA, b: rowB, again: rowAgain },
    };
  });

  const copy = (generation: number, pixel: number) => ({ id: 'untitled', generation, pixel });
  expect(seen.apart).toEqual({ a: copy(3, 13), b: copy(1, 81), keys: false });
  expect(seen.held).toEqual({ started: 0, b: copy(1, 81) });
  expect(seen.afterEncoder).toEqual({ a: copy(4, 14), b: copy(2, 82) });
  expect(seen.whileHeld).toEqual({ a: copy(4, 14), b: copy(3, 83) });
  expect(seen.afterClose).toEqual({ a: 'missing', b: copy(3, 83) });
  expect(seen.afterLate).toEqual(copy(4, 84));
  expect(seen.aborted).toEqual(copy(4, 84));
  expect(seen.retried).toEqual(copy(5, 86));
  expect(seen.reopened).toEqual({ sameKey: false, a: 'missing', again: copy(1, 21) });
  expect(seen.rows).toBe(2);
  expect(seen.problems).toEqual(['write']);

  await page.reload();
  await install();
  const reloaded = await page.evaluate(
    async ({ a, b, again }) => {
      const { stored, rowCount } = (window as unknown as { lifetimeProbe: Probe }).lifetimeProbe;
      return { a: await stored(a), b: await stored(b), again: await stored(again), rows: await rowCount() };
    },
    { ...seen.offers }
  );
  expect(reloaded).toEqual({ a: 'missing', b: copy(5, 86), again: copy(1, 21), rows: 2 });
});
