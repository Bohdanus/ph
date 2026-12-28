/**
 * OPEN DEFECT (tripwire): a connection the browser force-closes can give a transaction an `error` event and then
 * neither `abort` nor `complete`; the keyed recovery module settles on that `error` and says so, the tile archive settles
 * only on `complete` and `abort`. A put or get on such a connection never settles and keeps its ledger charge for the
 * life of the ledger. The double delivers the error event and nothing after it.
 *
 * `it.fails` passes while the defect is there. When the archive settles on the error event, this test starts failing:
 * turn `it.fails` into `it` and rename the file.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { TileArchive } from '../tile-archive';
import { CountingLedger, FakeBlob, FakeIdb, dom, refEncode, refId } from './tile-archive-idb.harness';

const META = {
  semantic: 'color',
  format: 'rgba8-unorm',
  color: { version: 1, primaries: 'srgb', transfer: 'linear', premultiplied: false, zeroAlpha: 'preserve-rgb' },
  width: 1,
  height: 1,
} as const;
const PIXELS = new Uint8Array([10, 20, 30, 255]);
const turn = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

beforeEach(() => vi.stubGlobal('Blob', FakeBlob));
afterEach(() => vi.unstubAllGlobals());

it.fails('settles a put and a get on a force-closed connection and returns their charge', async () => {
  const ledger = new CountingLedger(10_000);
  const closed = () => ({ kind: 'force-closed', error: dom('AbortError', 'the connection was closed') }) as const;
  const writes = new FakeIdb('tiles', closed);
  const reads = new FakeIdb('tiles', closed);
  const id = refId(refEncode(META as never, PIXELS));
  reads.data.set(id, new FakeBlob([refEncode(META as never, PIXELS)]));
  const ended: string[] = [];
  void new TileArchive(writes.db, 'tiles', ledger).put(META, PIXELS).then(
    () => ended.push('put resolved'),
    () => ended.push('put rejected')
  );
  void new TileArchive(reads.db, 'tiles', ledger).get(id as never, META).then(
    () => ended.push('get resolved'),
    () => ended.push('get rejected')
  );
  for (let guard = 0; guard < 20; guard++) {
    for (const idb of [writes, reads]) if (idb.runnable() > 0) idb.step(0);
    await turn();
  }
  expect(ended.sort()).toEqual(['get rejected', 'put rejected']);
  expect(ledger.inner.snapshot()).toMatchObject({ unmaterializedBytes: 0, headroomBytes: 0, openReservations: 0 });
});
