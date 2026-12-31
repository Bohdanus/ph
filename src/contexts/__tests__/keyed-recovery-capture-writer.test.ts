import { describe, expect, it, vi } from 'vitest';
import type { AutosaveRecord } from '../autosave-storage.ts';
import { createKeyedRecoveryStorage } from '../keyed-recovery-storage.ts';
import {
  createRecoveryWriterIssuer,
  type CaptureReceipt,
  type PinnedSnapshot,
} from './keyed-recovery-capture-writer.prototype.ts';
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

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** The editor owner's side of one opening: live state it goes on editing, and pins of what it has accepted. */
function createOpening(documentId: string, tag: number) {
  const lifetime = {};
  const accepted = { metadata: metadata(documentId, 1), source: bytes(tag) };
  const release = vi.fn();
  // The copied source stands for the immutable snapshot the real owner has to pin. Metadata is handed over live.
  const pinAccepted = vi.fn((): PinnedSnapshot<ArrayBuffer> => ({
    lifetime,
    metadata: accepted.metadata,
    source: accepted.source.slice(0),
    release,
  }));
  const accept = (documentRevision: number, nextTag: number) => {
    accepted.metadata = metadata(documentId, documentRevision);
    accepted.source = bytes(nextTag);
  };
  return { lifetime, accepted, accept, release, pinAccepted };
}

async function setup() {
  const idb = createFakeIdb();
  const storage = createKeyedRecoveryStorage(idb.db);
  const encodeResults: ArrayBuffer[] = [];
  const encode = vi.fn(async (source: ArrayBuffer) => {
    const result = source.slice(0);
    encodeResults.push(result);
    return result;
  });
  const issuer = createRecoveryWriterIssuer(storage, encode);
  /** The next encode reads its source only once the returned gate is opened, as a slow encoder does. */
  const holdEncoder = () => {
    const gate = deferred();
    encode.mockImplementationOnce(async (source) => {
      await gate.promise;
      const result = source.slice(0);
      encodeResults.push(result);
      return result;
    });
    return gate;
  };
  const expectRow = async (writer: Writer, documentId: string, generation: number, tag: number) => {
    const result = await idb.settled(storage.read(writer.address));
    if (result === 'hang' || result.status !== 'ok' || result.value.kind !== 'committed') {
      throw new Error('Expected a committed recovery row');
    }
    expect(result.value.generation).toBe(generation);
    expect(result.value.record.metadata).toEqual(metadata(documentId, generation));
    expect(new Uint8Array(result.value.record.buffer)).toEqual(new Uint8Array(bytes(tag)));
  };
  const expectMissing = async (writer: Writer) => {
    expect(await idb.settled(storage.read(writer.address))).toMatchObject({ status: 'refused', reason: 'missing' });
  };

  /** A new opening with revision 1 stored and revision 2, one tag higher, accepted but not stored yet. */
  async function openSaved(documentId: string, tag: number) {
    const owner = createOpening(documentId, tag);
    const writer = issuer.open(owner);
    expect(await idb.settled(writer.begin())).toMatchObject({ status: 'ok' });
    expect(await idb.settled(writer.submit(await capture(writer)))).toEqual({ status: 'ok', value: 1 });
    owner.accept(2, tag + 1);
    return { owner, writer };
  }

  const a = await openSaved('A', 11);
  const b = await openSaved('B', 71);
  encode.mockClear();
  return { idb, storage, issuer, encode, encodeResults, holdEncoder, expectRow, expectMissing, openSaved, a, b };
}

type Writer = ReturnType<ReturnType<typeof createRecoveryWriterIssuer<ArrayBuffer>>['open']>;
async function capture(writer: Writer): Promise<CaptureReceipt> {
  const result = await writer.capture();
  if (result.status !== 'captured') throw new Error(`Expected capture, got ${result.status}`);
  return result.receipt;
}

const refusal = (reason: string) => ({ status: 'capture-refused', reason });

describe('PEWORK-1966 accepted recovery capture', () => {
  it('demonstrates the lower store accepts the wrong bytes at the right address with matching metadata', async () => {
    const { idb, storage, expectRow, a, b } = await setup();
    const before = idb.state.transactions.length;
    const write = storage.write(a.writer.address, 1, 2, {
      metadata: a.owner.accepted.metadata,
      buffer: b.owner.accepted.source,
    });
    expect(idb.state.transactions).toHaveLength(before + 1);
    expect(await idb.settled(write)).toEqual({ status: 'ok', value: 2 });
    await expectRow(a.writer, 'A', 2, 72);
    await expectRow(b.writer, 'B', 1, 71);
  });

  it('rejects a foreign capture and a lookalike receipt before opening a transaction', async () => {
    const { idb, expectRow, a, b } = await setup();
    b.owner.accepted.metadata = a.owner.accepted.metadata;
    const bReceipt = await capture(b.writer);
    const aReceipt = await capture(a.writer);
    const before = idb.state.transactions.length;

    const foreign = a.writer.submit(bReceipt);
    const lookalike = a.writer.submit({ ...aReceipt } as CaptureReceipt);
    expect(idb.state.transactions).toHaveLength(before);
    expect(await idb.settled(foreign)).toEqual(refusal('unverified-capture'));
    expect(await idb.settled(lookalike)).toEqual(refusal('unverified-capture'));
    await expectRow(a.writer, 'A', 1, 11);
    await expectRow(b.writer, 'B', 1, 71);
    expect(await idb.settled(a.writer.submit(aReceipt))).toEqual({ status: 'ok', value: 2 });
    await expectRow(a.writer, 'A', 2, 12);
    await expectRow(b.writer, 'B', 1, 71);
  });

  it('refuses a snapshot of another opening before starting the encoder, and releases it', async () => {
    const { idb, encode, expectRow, a, b } = await setup();
    a.owner.pinAccepted.mockImplementationOnce(() => b.owner.pinAccepted());
    const before = idb.state.transactions.length;
    expect(await a.writer.capture()).toEqual(refusal('foreign-snapshot'));
    expect(encode).not.toHaveBeenCalled();
    expect(b.owner.release).toHaveBeenCalledTimes(2);
    expect(idb.state.transactions).toHaveLength(before);
    await expectRow(a.writer, 'A', 1, 11);
  });

  it('writes what was accepted at capture when the live state changes while the encoder is still reading', async () => {
    const { idb, encodeResults, holdEncoder, expectRow, a, b } = await setup();
    a.owner.release.mockClear();
    const frame = { ...a.owner.accepted.metadata.documentFrame };
    a.owner.accepted.metadata.documentFrame = frame;
    const gate = holdEncoder();
    const capturing = capture(a.writer);
    // Edited in place while the encoder is held, then the other photo is worked on.
    new Uint8Array(a.owner.accepted.source)[0] = 99;
    a.owner.accepted.metadata.documentRevision = 3;
    frame.x = 9;
    b.owner.accept(3, 73);
    expect(a.owner.release).not.toHaveBeenCalled();
    gate.resolve();
    const receipt = await capturing;
    expect(a.owner.release).toHaveBeenCalledOnce();
    // The writer took the result over, so the encoder can no longer change it.
    expect(encodeResults.at(-1)?.byteLength).toBe(0);
    expect(await idb.settled(a.writer.submit(receipt))).toEqual({ status: 'ok', value: 2 });
    await expectRow(a.writer, 'A', 2, 12);
    await expectRow(b.writer, 'B', 1, 71);
  });

  it.each(['pinning', 'reading the metadata', 'reading the source'])(
    'starts no encoder when the opening ends while %s',
    async (moment) => {
      const { idb, encode, expectRow, a } = await setup();
      a.owner.release.mockClear();
      const pin = a.owner.pinAccepted.getMockImplementation()!;
      a.owner.pinAccepted.mockImplementationOnce(() => {
        const pinned = pin();
        if (moment === 'pinning') void a.writer.retain();
        const readingCloses = <T extends object>(target: T, key: keyof T) => {
          const value = target[key];
          Object.defineProperty(target, key, {
            enumerable: true,
            get: () => {
              void a.writer.retain();
              return value;
            },
          });
        };
        if (moment === 'reading the metadata') {
          pinned.metadata = { ...pinned.metadata };
          readingCloses(pinned.metadata, 'toolName');
        }
        if (moment === 'reading the source') readingCloses(pinned, 'source');
        return pinned;
      });
      const before = idb.state.transactions.length;
      expect(await a.writer.capture()).toEqual(refusal('closed'));
      expect(encode).not.toHaveBeenCalled();
      expect(a.owner.release).toHaveBeenCalledOnce();
      expect(idb.state.transactions).toHaveLength(before);
      await expectRow(a.writer, 'A', 1, 11);
    }
  );

  it.each(['retain', 'close'] as const)(
    'keeps a held encoder in custody after %s, admits no successor, then retires its late result',
    async (ending) => {
      const { idb, issuer, encodeResults, holdEncoder, expectRow, expectMissing, a } = await setup();
      a.owner.release.mockClear();
      const gate = holdEncoder();
      const capturing = a.writer.capture();
      const ended = a.writer[ending]();
      expect(await idb.settled(ended)).toBe('hang');
      expect(a.owner.release).not.toHaveBeenCalled();
      const successor = issuer.recover(a.writer.address, () => createOpening('A', 81));
      expect(await idb.settled(successor)).toEqual(refusal('busy'));
      const before = idb.state.transactions.length;

      gate.resolve();
      expect(await capturing).toEqual(refusal('closed'));
      expect(await ended).toEqual(ending === 'close' ? { status: 'ok', value: 1 } : null);
      expect(a.owner.release).toHaveBeenCalledOnce();
      expect(encodeResults.at(-1)?.byteLength).toBe(0);
      expect(await a.writer.capture()).toEqual(refusal('closed'));
      expect(idb.state.transactions).toHaveLength(before);
      if (ending === 'close') await expectMissing(a.writer);
      else await expectRow(a.writer, 'A', 1, 11);
    }
  );

  it('waits for an encoder that ended its own opening before returning', async () => {
    const { idb, encode, a } = await setup();
    a.owner.release.mockClear();
    const gate = deferred();
    let ended: Promise<unknown> | undefined;
    encode.mockImplementationOnce(async (source) => {
      ended = a.writer.retain();
      await gate.promise;
      return source.slice(0);
    });
    const capturing = a.writer.capture();
    expect(await idb.settled(ended!)).toBe('hang');
    expect(a.owner.release).not.toHaveBeenCalled();
    gate.resolve();
    expect(await capturing).toEqual(refusal('closed'));
    expect(await idb.settled(ended!)).toBeNull();
    expect(a.owner.release).toHaveBeenCalledOnce();
  });

  it('answers closed when a held encoder fails after its opening ended', async () => {
    const { encode, a } = await setup();
    const gate = deferred();
    encode.mockImplementationOnce(async () => {
      await gate.promise;
      throw new Error('Injected late failure');
    });
    const capturing = a.writer.capture();
    void a.writer.retain();
    gate.resolve();
    expect(await capturing).toEqual(refusal('closed'));
  });

  it('allows one capture at a time, from the encoder until the receipt is used', async () => {
    const { idb, encode, holdEncoder, a } = await setup();
    const gate = holdEncoder();
    const capturing = capture(a.writer);
    expect(await a.writer.capture()).toEqual(refusal('busy'));
    gate.resolve();
    const receipt = await capturing;
    expect(await a.writer.capture()).toEqual(refusal('busy'));
    expect(encode).toHaveBeenCalledOnce();
    expect(await idb.settled(a.writer.submit(receipt))).toEqual({ status: 'ok', value: 2 });
  });

  it('refuses an empty encoding and stays usable', async () => {
    const { idb, encode, expectRow, a } = await setup();
    encode.mockResolvedValueOnce(new ArrayBuffer(0));
    expect(await a.writer.capture()).toMatchObject({ status: 'capture-error' });
    await expectRow(a.writer, 'A', 1, 11);
    expect(await idb.settled(a.writer.submit(await capture(a.writer)))).toEqual({ status: 'ok', value: 2 });
  });

  it('gives no receipt when the owner cannot release, and neither wedges nor keeps the row bound', async () => {
    const { idb, issuer, encode, expectRow, a } = await setup();
    const cause = new Error('Injected release failure');
    a.owner.release.mockImplementationOnce(() => {
      throw cause;
    });
    expect(await a.writer.capture()).toEqual({ status: 'capture-error', cause });
    await expectRow(a.writer, 'A', 1, 11);
    expect(await idb.settled(a.writer.submit(await capture(a.writer)))).toEqual({ status: 'ok', value: 2 });
    // On a failing path too, the first fault is the answer and the ending is not held up.
    const encoderCause = new Error('Injected encoder failure');
    encode.mockRejectedValueOnce(encoderCause);
    a.owner.release.mockImplementationOnce(() => {
      throw cause;
    });
    expect(await a.writer.capture()).toEqual({ status: 'capture-error', cause: encoderCause });
    expect(await idb.settled(a.writer.retain())).toBeNull();
    const recovery = await idb.settled(issuer.recover(a.writer.address, () => createOpening('A', 12)));
    expect(recovery).toMatchObject({ status: 'recovered' });
  });

  it('refuses the other ending once an opening has ended', async () => {
    const { idb, expectRow, expectMissing, a, b } = await setup();
    const retained = a.writer.retain();
    expect(a.writer.retain()).toBe(retained);
    expect(await idb.settled(a.writer.close())).toEqual(refusal('closed'));
    await expectRow(a.writer, 'A', 1, 11);

    const closed = b.writer.close();
    expect(await idb.settled(b.writer.retain())).toEqual(refusal('closed'));
    expect(await idb.settled(closed)).toEqual({ status: 'ok', value: 1 });
    await expectMissing(b.writer);
  });

  it('revokes an unsubmitted receipt when its opening ends', async () => {
    const { idb, expectRow, openSaved, a } = await setup();
    const oldReceipt = await capture(a.writer);
    void a.writer.retain();
    const reopened = await openSaved('A', 81);
    const newReceipt = await capture(reopened.writer);
    const before = idb.state.transactions.length;
    expect(await a.writer.submit(oldReceipt)).toEqual(refusal('closed'));
    expect(await reopened.writer.submit(oldReceipt)).toEqual(refusal('unverified-capture'));
    expect(idb.state.transactions).toHaveLength(before);
    expect(await idb.settled(reopened.writer.submit(newReceipt))).toEqual({ status: 'ok', value: 2 });
    await expectRow(a.writer, 'A', 1, 11);
    await expectRow(reopened.writer, 'A', 2, 82);
  });

  it('allows a new capture after an encoder error without starting storage', async () => {
    const { idb, encode, expectRow, a } = await setup();
    a.owner.release.mockClear();
    const cause = new Error('Injected encoder failure');
    encode.mockRejectedValueOnce(cause);
    const before = idb.state.transactions.length;
    expect(await a.writer.capture()).toEqual({ status: 'capture-error', cause });
    expect(a.owner.release).toHaveBeenCalledOnce();
    expect(idb.state.transactions).toHaveLength(before);
    await expectRow(a.writer, 'A', 1, 11);
    expect(await idb.settled(a.writer.submit(await capture(a.writer)))).toEqual({ status: 'ok', value: 2 });
    await expectRow(a.writer, 'A', 2, 12);
  });

  it('consumes a receipt at admission and keeps the earlier bytes and generation through a failed commit', async () => {
    const { idb, expectRow, a, b } = await setup();
    const receipt = await capture(a.writer);
    idb.state.nextPlan = { commitError: new DOMException('Injected commit failure', 'QuotaExceededError') };
    const before = idb.state.transactions.length;
    const writing = a.writer.submit(receipt);
    expect(await a.writer.submit(receipt)).toEqual(refusal('unverified-capture'));
    expect(await a.writer.capture()).toEqual(refusal('busy'));
    expect(idb.state.transactions).toHaveLength(before + 1);
    expect(await idb.settled(writing)).toMatchObject({ status: 'storage-error', quota: true });
    expect(idb.state.transactions[before]?.outcome).toBe('abort');
    await expectRow(a.writer, 'A', 1, 11);
    await expectRow(b.writer, 'B', 1, 71);
    expect(await idb.settled(a.writer.submit(await capture(a.writer)))).toEqual({ status: 'ok', value: 2 });
    await expectRow(a.writer, 'A', 2, 12);
  });

  it('lets an admitted write settle before closing removes the row it committed', async () => {
    const { idb, expectRow, expectMissing, a, b } = await setup();
    const receipt = await capture(a.writer);
    const before = idb.state.transactions.length;
    const writing = a.writer.submit(receipt);
    expect(idb.state.transactions).toHaveLength(before + 1);
    const closing = a.writer.close();
    expect(await a.writer.submit(receipt)).toEqual(refusal('closed'));
    expect(await a.writer.capture()).toEqual(refusal('closed'));
    expect(idb.state.transactions).toHaveLength(before + 1);
    expect(await idb.settled(writing)).toEqual({ status: 'ok', value: 2 });
    expect(await idb.settled(closing)).toEqual({ status: 'ok', value: 2 });
    await expectMissing(a.writer);
    await expectRow(b.writer, 'B', 1, 71);
  });

  it('refuses to capture before creation has succeeded', async () => {
    const { idb, issuer, encode } = await setup();
    const writer = issuer.open(createOpening('C', 31));
    expect(await writer.capture()).toEqual(refusal('not-begun'));
    const creating = writer.begin();
    expect(await writer.capture()).toEqual(refusal('not-begun'));
    expect(encode).not.toHaveBeenCalled();
    expect(await idb.settled(creating)).toMatchObject({ status: 'ok' });
    await capture(writer);
  });

  it('creates no row when an opening closes before its creation started', async () => {
    const { idb, issuer, expectMissing } = await setup();
    const writer = issuer.open(createOpening('C', 31));
    const before = idb.state.transactions.length;
    expect(await idb.settled(writer.close())).toBeNull();
    expect(await writer.begin()).toEqual(refusal('closed'));
    expect(idb.state.transactions).toHaveLength(before);
    await expectMissing(writer);
  });

  it('removes the reserved row when an opening closes after its creation started', async () => {
    const { idb, issuer, expectRow, expectMissing, a } = await setup();
    const writer = issuer.open(createOpening('C', 31));
    const creating = writer.begin();
    const closing = writer.close();
    expect(await idb.settled(creating)).toMatchObject({ status: 'ok' });
    expect(await idb.settled(closing)).toEqual({ status: 'ok', value: 0 });
    await expectMissing(writer);
    await expectRow(a.writer, 'A', 1, 11);
  });

  it('builds the recovered opening from the row it read and binds the row to that opening alone', async () => {
    const { idb, issuer, expectRow, a, b } = await setup();
    await idb.settled(a.writer.retain());
    const next = createOpening('A-recovered', 12);
    next.accept(2, 13);
    const accept = vi.fn((record: AutosaveRecord) => {
      expect(record.metadata).toEqual(metadata('A', 1));
      expect(new Uint8Array(record.buffer)).toEqual(new Uint8Array(bytes(11)));
      return next;
    });
    const recovery = await idb.settled(issuer.recover(a.writer.address, accept));
    if (recovery === 'hang' || recovery.status !== 'recovered') throw new Error('Expected a recovered writer');
    expect(accept).toHaveBeenCalledOnce();

    expect(await a.writer.capture()).toEqual(refusal('closed'));
    next.pinAccepted.mockImplementationOnce(() => a.owner.pinAccepted());
    expect(await recovery.writer.capture()).toEqual(refusal('foreign-snapshot'));
    const receipt = await capture(recovery.writer);
    expect(await idb.settled(recovery.writer.submit(receipt))).toEqual({ status: 'ok', value: 2 });
    await expectRow(recovery.writer, 'A-recovered', 2, 13);
    await expectRow(b.writer, 'B', 1, 71);
  });

  it('gives an opening that already has a writer no second row', async () => {
    const { idb, issuer, expectRow, a, b } = await setup();
    await idb.settled(a.writer.retain());
    const before = idb.state.transactions.length;
    expect(() => issuer.open(b.owner)).toThrow('one writer');
    expect(idb.state.transactions).toHaveLength(before);
    expect(await idb.settled(issuer.recover(a.writer.address, () => b.owner))).toEqual(refusal('foreign-snapshot'));
    await expectRow(a.writer, 'A', 1, 11);
    const retry = await idb.settled(issuer.recover(a.writer.address, () => createOpening('A', 12)));
    expect(retry).toMatchObject({ status: 'recovered' });
  });

  it('lets an opening start again when its creation failed', async () => {
    const { idb, issuer, expectRow } = await setup();
    const owner = createOpening('C', 31);
    const writer = issuer.open(owner);
    idb.state.nextPlan = { commitError: new DOMException('Injected commit failure', 'QuotaExceededError') };
    expect(await idb.settled(writer.begin())).toMatchObject({ status: 'storage-error', quota: true });
    await idb.settled(writer.retain());

    const retried = issuer.open(owner);
    expect(await idb.settled(retried.begin())).toMatchObject({ status: 'ok' });
    expect(await idb.settled(retried.submit(await capture(retried)))).toEqual({ status: 'ok', value: 1 });
    await expectRow(retried, 'C', 1, 31);
    // With a row to recover, the opening is used up.
    await idb.settled(retried.retain());
    expect(() => issuer.open(owner)).toThrow('one writer');
  });

  it('binds the generation it read, not one written while the owner was loading', async () => {
    const { idb, storage, encode, issuer, expectRow, a } = await setup();
    await idb.settled(a.writer.retain());
    const loading = deferred();
    const slowOwner = createOpening('A', 51);
    slowOwner.accept(2, 51);
    const slow = issuer.recover(a.writer.address, async () => {
      await loading.promise;
      return slowOwner;
    });
    expect(await idb.settled(slow)).toBe('hang');

    const otherTab = createRecoveryWriterIssuer(storage, encode);
    const fastOwner = createOpening('A', 21);
    fastOwner.accept(2, 21);
    const fast = await idb.settled(otherTab.recover(a.writer.address, () => fastOwner));
    if (fast === 'hang' || fast.status !== 'recovered') throw new Error('Expected a recovered writer');
    expect(await idb.settled(fast.writer.submit(await capture(fast.writer)))).toEqual({ status: 'ok', value: 2 });

    loading.resolve();
    const recovery = await idb.settled(slow);
    if (recovery === 'hang' || recovery.status !== 'recovered') throw new Error('Expected a recovered writer');
    const late = recovery.writer.submit(await capture(recovery.writer));
    expect(await idb.settled(late)).toMatchObject({ status: 'refused', reason: 'stale-generation' });
    await expectRow(fast.writer, 'A', 2, 21);
  });

  it('has one writer per row, and keeps the address it was offered', async () => {
    const { idb, issuer, expectRow, a, b } = await setup();
    await idb.settled(a.writer.retain());
    const offer = { ...a.writer.address };
    const first = issuer.recover(offer, () => createOpening('A', 12));
    const second = issuer.recover(a.writer.address, () => createOpening('A', 13));
    Object.assign(offer, b.writer.address);
    expect(await idb.settled(second)).toEqual(refusal('busy'));
    const recovery = await idb.settled(first);
    if (recovery === 'hang' || recovery.status !== 'recovered') throw new Error('Expected a recovered writer');
    expect(recovery.writer.address).toEqual(a.writer.address);
    const third = issuer.recover(a.writer.address, () => createOpening('A', 14));
    expect(await idb.settled(third)).toEqual(refusal('busy'));
    await expectRow(b.writer, 'B', 1, 71);
  });

  it('refuses offers that are bound, foreign, discarded or hold nothing, and frees the row each time', async () => {
    const { idb, issuer, expectRow, a, b } = await setup();
    const recover = (offer: Writer['address']) => idb.settled(issuer.recover(offer, () => createOpening('D', 41)));
    expect(await recover(a.writer.address)).toEqual(refusal('busy'));
    await idb.settled(a.writer.retain());
    expect(await recover({ key: a.writer.address.key, lifecycle: b.writer.address.lifecycle })).toMatchObject({
      status: 'refused',
      reason: 'foreign',
    });
    await expectRow(a.writer, 'A', 1, 11);
    const failure = new Error('Injected load failure');
    const failing = issuer.recover(a.writer.address, () => {
      throw failure;
    });
    await expect(idb.settled(failing)).rejects.toBe(failure);
    expect(await recover(a.writer.address)).toMatchObject({ status: 'recovered' });

    await idb.settled(b.writer.close());
    expect(await recover(b.writer.address)).toMatchObject({ status: 'refused', reason: 'missing' });

    const empty = issuer.open(createOpening('C', 31));
    await idb.settled(empty.begin());
    await idb.settled(empty.retain());
    expect(await recover(empty.address)).toEqual(refusal('nothing-to-recover'));
  });

  it('refuses the later write when two tabs recovered one row', async () => {
    const { idb, storage, encode, issuer, expectRow, a } = await setup();
    await idb.settled(a.writer.retain());
    const otherTab = createRecoveryWriterIssuer(storage, encode);
    const open = async (source: typeof issuer, tag: number) => {
      const owner = createOpening('A', tag);
      owner.accept(2, tag);
      const recovery = await idb.settled(source.recover(a.writer.address, () => owner));
      if (recovery === 'hang' || recovery.status !== 'recovered') throw new Error('Expected a recovered writer');
      return recovery.writer;
    };
    const first = await open(issuer, 21);
    const second = await open(otherTab, 51);
    const firstReceipt = await capture(first);
    const secondReceipt = await capture(second);
    expect(await idb.settled(first.submit(firstReceipt))).toEqual({ status: 'ok', value: 2 });
    expect(await idb.settled(second.submit(secondReceipt))).toMatchObject({
      status: 'refused',
      reason: 'stale-generation',
    });
    await expectRow(first, 'A', 2, 21);
  });
});
