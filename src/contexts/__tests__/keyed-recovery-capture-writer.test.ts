import { describe, expect, it, vi } from 'vitest';
import type { AutosaveRecord } from '../autosave-storage.ts';
import { createKeyedRecoveryStorage } from '../keyed-recovery-storage.ts';
import { createRecoveryCaptureWriter, type CaptureReceipt } from './keyed-recovery-capture-writer.prototype.ts';
import { createFakeIdb } from './keyed-recovery-fake-idb.harness.ts';

const metadata = (documentId: string, documentRevision: number): AutosaveRecord['metadata'] => ({
  fileName: 'same-name.psd',
  documentId,
  documentRevision,
  branchRevision: 0,
  historyIndex: 0,
  toolName: 'reposition',
  color: '#000000',
  backgroundColor: '#ffffff',
  totalSize: { width: 1, height: 1 },
  documentFrame: { x: 0, y: 0, width: 1, height: 1 },
  savedAt: documentRevision,
});
const bytes = (tag: number) => Uint8Array.of(tag, 17, 211, 255).buffer;

function deferredBuffer() {
  let resolve!: (buffer: ArrayBuffer) => void;
  const promise = new Promise<ArrayBuffer>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function setup() {
  const idb = createFakeIdb();
  const storage = createKeyedRecoveryStorage(idb.db);

  async function open(id: string, tag: number) {
    const lifetime = {};
    const address = storage.issue();
    const current = metadata(id, 1);
    expect(await idb.settled(storage.begin(address))).toMatchObject({ status: 'ok' });
    expect(await idb.settled(storage.write(address, 0, 1, { metadata: current, buffer: bytes(tag) }))).toEqual({
      status: 'ok',
      value: 1,
    });
    const accepted = { lifetime, metadata: metadata(id, 2), source: bytes(tag + 1) };
    const readAccepted = vi.fn(() => accepted);
    const encode = vi.fn(async (source: ArrayBuffer) => source.slice(0));
    const writer = createRecoveryCaptureWriter(storage, { lifetime, address, generation: 1, readAccepted, encode });
    const expectRow = async (generation: number, tag: number) => {
      const result = await idb.settled(storage.read(address));
      if (result === 'hang' || result.status !== 'ok' || result.value.kind !== 'committed') {
        throw new Error('Expected a committed recovery row');
      }
      expect(result.value.generation).toBe(generation);
      expect(result.value.record.metadata).toEqual(metadata(id, generation));
      expect(new Uint8Array(result.value.record.buffer)).toEqual(new Uint8Array(bytes(tag)));
    };
    return { accepted, address, writer, readAccepted, encode, expectRow };
  }

  const a = await open('A', 11);
  const b = await open('B', 71);
  return { idb, storage, open, a, b };
}

type Writer = ReturnType<typeof createRecoveryCaptureWriter<ArrayBuffer>>;
async function capture(writer: Writer): Promise<CaptureReceipt> {
  const result = await writer.capture();
  if (result.status !== 'captured') throw new Error(`Expected capture, got ${result.status}`);
  return result.receipt;
}

const unverified = { status: 'capture-refused', reason: 'unverified-capture' };
const closed = { status: 'capture-refused', reason: 'closed' };

describe('PEWORK-1966 accepted recovery capture', () => {
  it('demonstrates the lower store accepts the wrong bytes at the right address with matching metadata', async () => {
    const { idb, storage, a, b } = await setup();
    const before = idb.state.transactions.length;
    const write = storage.write(a.address, 1, 2, { metadata: a.accepted.metadata, buffer: b.accepted.source });
    expect(idb.state.transactions).toHaveLength(before + 1);
    expect(await idb.settled(write)).toEqual({ status: 'ok', value: 2 });
    await a.expectRow(2, 72);
    await b.expectRow(1, 71);
  });

  it('rejects a foreign capture and a lookalike receipt before opening a transaction', async () => {
    const { idb, a, b } = await setup();
    Object.assign(b.accepted.metadata, a.accepted.metadata);
    const bReceipt = await capture(b.writer);
    const aReceipt = await capture(a.writer);
    const before = idb.state.transactions.length;

    const foreign = a.writer.submit(bReceipt);
    const lookalike = a.writer.submit({ ...aReceipt } as CaptureReceipt);
    expect(idb.state.transactions).toHaveLength(before);
    expect(await idb.settled(foreign)).toEqual(unverified);
    expect(await idb.settled(lookalike)).toEqual(unverified);
    await a.expectRow(1, 11);
    await b.expectRow(1, 71);
    expect(await idb.settled(a.writer.submit(aReceipt))).toEqual({ status: 'ok', value: 2 });
    await a.expectRow(2, 12);
    await b.expectRow(1, 71);
  });

  it('refuses a routed snapshot from another opening before starting the encoder', async () => {
    const { idb, a, b } = await setup();
    a.readAccepted.mockReturnValueOnce({ ...b.accepted, metadata: a.accepted.metadata });
    const before = idb.state.transactions.length;
    expect(await a.writer.capture()).toEqual({ status: 'capture-refused', reason: 'foreign-snapshot' });
    expect(a.encode).not.toHaveBeenCalled();
    expect(idb.state.transactions).toHaveLength(before);
    await a.expectRow(1, 11);
    await b.expectRow(1, 71);
  });

  it('pins metadata and takes ownership of the exact result across an active-photo switch', async () => {
    const { idb, a, b } = await setup();
    const encodeResult = deferredBuffer();
    const acceptedFrame = { ...a.accepted.metadata.documentFrame };
    a.accepted.metadata.documentFrame = acceptedFrame;
    let active = a;
    a.readAccepted.mockImplementation(() => active.accepted);
    a.encode.mockReturnValueOnce(encodeResult.promise);
    const pending = capture(a.writer);
    expect(a.encode).toHaveBeenCalledExactlyOnceWith(a.accepted.source);
    active = b;
    acceptedFrame.x = 9;
    a.accepted.metadata.documentRevision = 3;
    const encoderBuffer = bytes(12);
    encodeResult.resolve(encoderBuffer);
    const receipt = await pending;
    expect(encoderBuffer.byteLength).toBe(0);
    expect(await idb.settled(a.writer.submit(receipt))).toEqual({ status: 'ok', value: 2 });
    await a.expectRow(2, 12);
    await b.expectRow(1, 71);
  });

  it('drops a pending encode after close and protects a reopened photo with the same visible identity', async () => {
    const { idb, a, open } = await setup();
    const pendingResult = deferredBuffer();
    a.encode.mockReturnValueOnce(pendingResult.promise);
    const pending = a.writer.capture();
    expect(a.encode).toHaveBeenCalledOnce();
    a.writer.close();
    const reopened = await open('A', 81);
    const before = idb.state.transactions.length;
    pendingResult.resolve(bytes(12));
    expect(await pending).toEqual(closed);
    expect(await a.writer.capture()).toEqual(closed);
    expect(idb.state.transactions).toHaveLength(before);
    await a.expectRow(1, 11);
    await reopened.expectRow(1, 81);
  });

  it('revokes an unsubmitted receipt when the original opening closes', async () => {
    const { idb, a, open } = await setup();
    const oldReceipt = await capture(a.writer);
    a.writer.close();
    const reopened = await open('A', 81);
    const newReceipt = await capture(reopened.writer);
    const before = idb.state.transactions.length;
    expect(await a.writer.submit(oldReceipt)).toEqual(closed);
    expect(await reopened.writer.submit(oldReceipt)).toEqual(unverified);
    expect(idb.state.transactions).toHaveLength(before);
    expect(await idb.settled(reopened.writer.submit(newReceipt))).toEqual({ status: 'ok', value: 2 });
    await a.expectRow(1, 11);
    await reopened.expectRow(2, 82);
  });

  it('allows a new capture after an encoder error without starting storage', async () => {
    const { idb, a } = await setup();
    const cause = new Error('Injected encoder failure');
    a.encode.mockRejectedValueOnce(cause);
    const before = idb.state.transactions.length;
    expect(await a.writer.capture()).toEqual({ status: 'capture-error', cause });
    expect(idb.state.transactions).toHaveLength(before);
    await a.expectRow(1, 11);
    expect(await idb.settled(a.writer.submit(await capture(a.writer)))).toEqual({ status: 'ok', value: 2 });
    await a.expectRow(2, 12);
  });

  it('consumes a receipt at admission and keeps its generation fenced through a failed commit', async () => {
    const { idb, a, b } = await setup();
    const receipt = await capture(a.writer);
    idb.state.nextPlan = { commitError: new DOMException('Injected commit failure', 'QuotaExceededError') };
    const before = idb.state.transactions.length;
    const writing = a.writer.submit(receipt);
    expect(await a.writer.submit(receipt)).toEqual(unverified);
    expect(await a.writer.capture()).toEqual({ status: 'capture-refused', reason: 'busy' });
    expect(idb.state.transactions).toHaveLength(before + 1);
    expect(await idb.settled(writing)).toMatchObject({ status: 'storage-error', quota: true });
    expect(idb.state.transactions[before]?.outcome).toBe('abort');
    await a.expectRow(1, 11);
    await b.expectRow(1, 71);
    expect(await idb.settled(a.writer.submit(await capture(a.writer)))).toEqual({ status: 'ok', value: 2 });
    await a.expectRow(2, 12);
  });

  it('lets the exact admitted write settle before the owner can discard its committed generation', async () => {
    const { idb, storage, a, b } = await setup();
    const receipt = await capture(a.writer);
    const before = idb.state.transactions.length;
    const writing = a.writer.submit(receipt);
    expect(idb.state.transactions).toHaveLength(before + 1);
    a.writer.close();
    expect(await a.writer.submit(receipt)).toEqual(closed);
    expect(await a.writer.capture()).toEqual(closed);
    expect(idb.state.transactions).toHaveLength(before + 1);
    expect(await idb.settled(writing)).toEqual({ status: 'ok', value: 2 });
    await a.expectRow(2, 12);
    expect(await idb.settled(storage.discard(a.address, 1))).toMatchObject({
      status: 'refused',
      reason: 'stale-generation',
    });
    expect(await idb.settled(storage.discard(a.address, 2))).toEqual({ status: 'ok', value: 2 });
    expect(await idb.settled(storage.read(a.address))).toMatchObject({ status: 'refused', reason: 'missing' });
    await b.expectRow(1, 71);
  });
});
