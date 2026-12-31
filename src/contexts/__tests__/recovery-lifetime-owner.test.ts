import { describe, expect, it, vi } from 'vitest';
import type { AutosaveRecord } from '../autosave-storage.ts';
import { createKeyedRecoveryStorage, type RecoveryAuthority } from '../keyed-recovery-storage.ts';
import { createRecoveryWriterIssuer } from './keyed-recovery-capture-writer.prototype.ts';
import { createFakeIdb, type FakePlan } from './keyed-recovery-fake-idb.harness.ts';
import {
  createRecoveryLifetimes,
  type LifetimeEvent,
  type RecoveryProblem,
} from './recovery-lifetime-owner.prototype.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** The editor owner's side of one document. Every document here has the same file name. */
function createDocument(documentId: string, tag: number) {
  const lifetime = {};
  let accepted = { tag, revision: 1 };
  const release = vi.fn();
  const pinAccepted = vi.fn(() => ({
    lifetime,
    metadata: {
      fileName: 'same-name.psd',
      documentId,
      documentRevision: accepted.revision,
      branchRevision: 0,
      historyIndex: 0,
      toolName: 'reposition',
      color: '#000000',
      backgroundColor: '#ffffff',
      totalSize: { width: 1, height: 1 },
      documentFrame: { x: 0, y: 0, width: 1, height: 1 },
      savedAt: accepted.revision,
    } as AutosaveRecord['metadata'],
    source: Uint8Array.of(accepted.tag).buffer,
    release,
  }));
  return {
    lifetime,
    opening: { lifetime, pinAccepted },
    release,
    pinAccepted,
    edit(next: number) {
      accepted = { tag: next, revision: accepted.revision + 1 };
    },
  };
}
type TestDocument = ReturnType<typeof createDocument>;

function setup() {
  const idb = createFakeIdb();
  const storage = createKeyedRecoveryStorage(idb.db);
  const writeGates: Promise<void>[] = [];
  let refuseAddress = false;
  const gatedStorage: typeof storage = {
    ...storage,
    issue: () => {
      if (!refuseAddress) return storage.issue();
      refuseAddress = false;
      throw new Error('no random source');
    },
    write: (...args) => {
      const gate = writeGates.shift();
      return gate ? gate.then(() => storage.write(...args)) : storage.write(...args);
    },
  };
  const encodeGates: Promise<void>[] = [];
  const encode = vi.fn(async (source: ArrayBuffer) => {
    await encodeGates.shift();
    return source.slice(0);
  });
  const problems: RecoveryProblem[] = [];
  const report = vi.fn((problem: RecoveryProblem) => {
    problems.push(problem);
  });
  const lifetimes = createRecoveryLifetimes(createRecoveryWriterIssuer(gatedStorage, encode), report);

  /** Runs every queued storage task and every continuation behind them. */
  async function settle() {
    for (let turn = 0; turn < 5; turn++) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      await idb.drain();
    }
  }
  async function tell(event: LifetimeEvent<ArrayBuffer>) {
    lifetimes.accept(event);
    await settle();
  }
  const born = (document: TestDocument) => tell({ kind: 'born', document: document.opening });
  const activate = (document: TestDocument | null) => tell({ kind: 'activated', lifetime: document?.lifetime ?? null });
  const change = (document: TestDocument, tag: number) => {
    document.edit(tag);
    return tell({ kind: 'changed', lifetime: document.lifetime });
  };
  const close = (document: TestDocument) => tell({ kind: 'closed', lifetime: document.lifetime });
  const addressOf = (document: TestDocument) => {
    const address = lifetimes.addressOf(document.lifetime);
    if (!address) throw new Error('The document has no recovery row');
    return address;
  };
  /** 'missing', 'reserved', or what the row's committed copy holds. */
  async function stored(address: RecoveryAuthority) {
    const result = await idb.settled(storage.read(address));
    if (result === 'hang') throw new Error('hang');
    if (result.status !== 'ok') return 'reason' in result ? result.reason : result.status;
    if (result.value.kind !== 'committed') return result.value.kind;
    const { metadata, buffer } = result.value.record;
    return { id: metadata.documentId, tag: new Uint8Array(buffer)[0], generation: result.value.generation };
  }
  function holdEncoder() {
    const gate = deferred();
    encodeGates.push(gate.promise);
    return gate;
  }
  function holdWrite() {
    const gate = deferred();
    writeGates.push(gate.promise);
    return gate;
  }
  async function release(gate: ReturnType<typeof deferred>) {
    gate.resolve();
    await settle();
  }
  const faultNext = (plan: FakePlan) => {
    idb.state.nextPlan = plan;
  };
  return {
    idb,
    lifetimes,
    encode,
    problems,
    report,
    settle,
    tell,
    born,
    activate,
    change,
    close,
    addressOf,
    stored,
    holdEncoder,
    holdWrite,
    release,
    faultNext,
    refuseNextAddress: () => {
      refuseAddress = true;
    },
  };
}

/** Two open documents with a stored copy each; B is the active one. */
async function twoPhotos() {
  const world = setup();
  const a = createDocument('A', 10);
  const b = createDocument('B', 90);
  await world.born(a);
  await world.change(a, 11);
  await world.born(b);
  await world.change(b, 91);
  return { ...world, a, b, rowA: world.addressOf(a), rowB: world.addressOf(b) };
}

const copyA = (tag: number, generation: number) => ({ id: 'A', tag, generation });
const copyB = (tag: number, generation: number) => ({ id: 'B', tag, generation });

describe('PEWORK-1965 recovery copies follow accepted document events', () => {
  it('keeps both same-named copies exact through switching, clean or dirty', async () => {
    const { a, b, rowA, rowB, stored, activate, change, encode, problems } = await twoPhotos();

    expect(rowA.key).not.toBe(rowB.key);
    expect(await stored(rowA)).toEqual(copyA(11, 1));
    encode.mockClear();
    await activate(a);
    await activate(null);
    await activate(b);
    await activate(a);

    expect(encode).not.toHaveBeenCalled();
    expect(await stored(rowA)).toEqual(copyA(11, 1));
    expect(await stored(rowB)).toEqual(copyB(91, 1));
    await change(a, 12);
    expect(await stored(rowA)).toEqual(copyA(12, 2));
    expect(await stored(rowB)).toEqual(copyB(91, 1));
    expect(problems).toEqual([]);
  });

  it('runs one capture at a time, lets a held one finish after the switch, and owes only the latest state', async () => {
    const { a, b, rowA, rowB, stored, activate, change, encode, holdEncoder, release } = await twoPhotos();
    await activate(a);
    encode.mockClear();
    const gate = holdEncoder();
    await change(a, 12);
    await activate(b);
    await change(b, 92);
    await change(b, 93);

    expect(encode).toHaveBeenCalledTimes(1);
    expect(b.pinAccepted).toHaveBeenCalledTimes(1);
    expect(await stored(rowB)).toEqual(copyB(91, 1));
    await release(gate);

    expect(await stored(rowA)).toEqual(copyA(12, 2));
    expect(await stored(rowB)).toEqual(copyB(93, 2));
    expect(encode).toHaveBeenCalledTimes(2);
  });

  it('holds the capture slot after a close until the encoder has finished, and writes nothing for it', async () => {
    const { a, b, rowA, rowB, stored, activate, change, close, encode, holdEncoder, release } = await twoPhotos();
    await activate(a);
    encode.mockClear();
    const gate = holdEncoder();
    await change(a, 12);
    await activate(b);
    await close(a);
    await change(b, 92);

    expect(await stored(rowA)).toBe('missing');
    expect(encode).toHaveBeenCalledTimes(1);
    await release(gate);

    expect(await stored(rowA)).toBe('missing');
    expect(await stored(rowB)).toEqual(copyB(92, 2));
    expect(a.release).toHaveBeenCalledTimes(a.pinAccepted.mock.calls.length);
  });

  it('discards a parked photo after its held write, with no change of the active one', async () => {
    const { a, b, rowA, rowB, idb, stored, activate, change, close, tell, holdWrite, release, problems } =
      await twoPhotos();
    await activate(a);
    const gate = holdWrite();
    await change(a, 12);
    await activate(b);
    await change(b, 92);
    expect(await stored(rowB)).toEqual(copyB(92, 2));

    await close(a);
    expect(await stored(rowA)).toEqual(copyA(11, 1));
    await release(gate);
    expect(await stored(rowA)).toBe('missing');

    const rows = idb.state.data.size;
    await tell({ kind: 'changed', lifetime: a.lifetime });
    await activate(a);

    expect(idb.state.data.size).toBe(rows);
    expect(await stored(rowB)).toEqual(copyB(92, 2));
    expect(problems).toEqual([]);
  });

  describe.each([
    ['the closed photo', (closed: TestDocument) => closed.lifetime],
    ['a photo that was never opened', () => ({})],
  ])('a late activation of %s', (_name, late) => {
    it('leaves the live photo the one that is captured', async () => {
      const { a, b, rowA, rowB, stored, change, close, tell, problems } = await twoPhotos();
      await close(a);

      await tell({ kind: 'activated', lifetime: late(a) });
      await change(b, 92);

      expect(await stored(rowB)).toEqual(copyB(92, 2));
      expect(await stored(rowA)).toBe('missing');
      expect(problems).toEqual([]);
    });

    it('does not drop the state owed behind a held encoder', async () => {
      const { a, b, rowB, stored, change, close, tell, holdEncoder, release } = await twoPhotos();
      await close(a);
      const gate = holdEncoder();
      await change(b, 92);

      await tell({ kind: 'activated', lifetime: late(a) });
      await change(b, 93);
      await release(gate);

      expect(await stored(rowB)).toEqual(copyB(93, 3));
    });
  });

  it('captures nothing while no photo is on screen, and takes the change on return', async () => {
    const { b, rowB, stored, activate, change } = await twoPhotos();
    await activate(null);
    await change(b, 92);

    expect(await stored(rowB)).toEqual(copyB(91, 1));
    await activate(b);
    expect(await stored(rowB)).toEqual(copyB(92, 2));
  });

  it('captures the latest state once a pending write of the same copy has settled', async () => {
    const { a, rowA, stored, activate, change, encode, holdWrite, release } = await twoPhotos();
    await activate(a);
    encode.mockClear();
    const gate = holdWrite();
    await change(a, 12);
    await change(a, 13);
    await change(a, 14);
    expect(encode).toHaveBeenCalledTimes(1);
    await release(gate);

    expect(encode).toHaveBeenCalledTimes(2);
    expect(await stored(rowA)).toEqual(copyA(14, 3));
  });

  it('refuses a pin that belongs to another document, and releases it', async () => {
    const { a, b, rowA, rowB, stored, activate, change, encode, problems } = await twoPhotos();
    await activate(a);
    encode.mockClear();
    a.pinAccepted.mockImplementationOnce(b.opening.pinAccepted);
    await change(a, 12);

    expect(encode).not.toHaveBeenCalled();
    expect(b.release).toHaveBeenCalledTimes(b.pinAccepted.mock.calls.length);
    expect(problems).toEqual([expect.objectContaining({ step: 'capture', lifetime: a.lifetime })]);
    expect(await stored(rowA)).toEqual(copyA(11, 1));
    expect(await stored(rowB)).toEqual(copyB(91, 1));
  });

  it('does not capture a parked photo, and takes its accepted change when it is active again', async () => {
    const { a, b, rowA, stored, activate, change, encode, holdEncoder, release } = await twoPhotos();
    const gate = holdEncoder();
    await change(b, 92);
    await activate(a);
    await change(a, 12);
    await activate(b);
    encode.mockClear();
    await release(gate);

    expect(encode).not.toHaveBeenCalled();
    expect(await stored(rowA)).toEqual(copyA(11, 1));
    await activate(a);
    expect(await stored(rowA)).toEqual(copyA(12, 2));
  });

  it('creates no row for a close accepted before the creation starts, and removes one closed while it runs', async () => {
    const { lifetimes, idb, born, close, settle, stored, problems } = setup();
    const early = createDocument('early', 1);
    lifetimes.accept({ kind: 'born', document: early.opening });
    lifetimes.accept({ kind: 'closed', lifetime: early.lifetime });
    await settle();
    expect(idb.state.transactions).toHaveLength(0);

    const pending = createDocument('pending', 2);
    lifetimes.accept({ kind: 'born', document: pending.opening });
    const address = lifetimes.addressOf(pending.lifetime)!;
    await Promise.resolve();
    expect(idb.state.transactions).toHaveLength(1);
    lifetimes.accept({ kind: 'closed', lifetime: pending.lifetime });
    await settle();

    expect(await stored(address)).toBe('missing');
    expect(idb.state.data.size).toBe(0);
    await born(early);
    expect(problems).toEqual([expect.objectContaining({ step: 'event', lifetime: early.lifetime })]);
    await close(early);
    expect(idb.state.data.size).toBe(0);
  });

  it('gives a reopened or replacing same-named document its own row and retires exactly the replaced one', async () => {
    const { a, b, rowA, rowB, stored, close, born, change, tell, addressOf } = await twoPhotos();
    await close(a);
    const again = createDocument('A', 20);
    await born(again);
    await change(again, 21);
    const rowAgain = addressOf(again);
    expect(rowAgain.key).not.toBe(rowA.key);
    expect(await stored(rowA)).toBe('missing');

    const c = createDocument('C', 30);
    await tell({ kind: 'replaced', lifetime: again.lifetime, by: c.opening });

    expect(await stored(rowAgain)).toBe('missing');
    expect(await stored(addressOf(c))).toBe('reserved');
    expect(await stored(rowB)).toEqual(copyB(91, 1));
    await change(c, 31);
    expect(await stored(addressOf(c))).toEqual({ id: 'C', tag: 31, generation: 1 });
    expect(b.release).toHaveBeenCalledTimes(1);
  });

  it('removes the copy when the document turns clean, also one still being written, and starts another at the next change', async () => {
    const { a, b, rowA, rowB, stored, activate, change, tell, addressOf, holdWrite, release, problems } =
      await twoPhotos();
    await activate(a);
    const gate = holdWrite();
    await change(a, 12);
    await tell({ kind: 'clean', lifetime: a.lifetime });
    await release(gate);

    expect(await stored(rowA)).toBe('missing');
    expect(await stored(rowB)).toEqual(copyB(91, 1));
    await activate(b);
    await activate(a);
    await change(a, 13);

    expect(addressOf(a).key).not.toBe(rowA.key);
    expect(await stored(addressOf(a))).toEqual({ id: 'A', tag: 13, generation: 1 });
    expect(b.pinAccepted).toHaveBeenCalledTimes(1);
    expect(problems).toEqual([]);
  });

  it('drops a capture that turning clean overtook, and writes the next change to a new row', async () => {
    const { a, rowA, stored, activate, change, tell, addressOf, holdEncoder, release, problems } = await twoPhotos();
    await activate(a);
    const gate = holdEncoder();
    await change(a, 12);
    await tell({ kind: 'clean', lifetime: a.lifetime });
    await change(a, 13);
    await release(gate);

    expect(problems).toEqual([]);
    expect(await stored(rowA)).toBe('missing');
    expect(await stored(addressOf(a))).toEqual({ id: 'A', tag: 13, generation: 1 });
  });

  it.each([
    ['an abort after the put', { abortAfter: 'put' } as FakePlan],
    ['a quota refusal', { throwAt: { op: 'put', error: new DOMException('full', 'QuotaExceededError') } } as FakePlan],
  ])('keeps the acknowledged copy through %s and writes at the next change, not by itself', async (_name, plan) => {
    const { a, b, rowA, rowB, stored, activate, change, faultNext, encode, problems } = await twoPhotos();
    await activate(a);
    encode.mockClear();
    faultNext(plan);
    await change(a, 12);

    expect(await stored(rowA)).toEqual(copyA(11, 1));
    expect(encode).toHaveBeenCalledTimes(1);
    expect(problems).toEqual([expect.objectContaining({ step: 'write', lifetime: a.lifetime })]);
    await activate(b);
    expect(encode).toHaveBeenCalledTimes(1);
    await change(b, 92);
    expect(await stored(rowB)).toEqual(copyB(92, 2));
    await activate(a);

    expect(await stored(rowA)).toEqual(copyA(12, 2));
  });

  it('gives a clean document no copy because its row could not be created', async () => {
    const { born, activate, encode, lifetimes, faultNext, idb } = setup();
    const a = createDocument('A', 10);
    faultNext({ abortAfter: 'add' });
    await born(a);
    await activate(null);
    await activate(a);

    expect(encode).not.toHaveBeenCalled();
    expect(lifetimes.addressOf(a.lifetime)).toBeNull();
    expect(idb.state.data.size).toBe(0);
  });

  it('does not write an unchanged copy again after an earlier failure was made good', async () => {
    const { a, b, rowA, stored, activate, change, encode, holdWrite, release, faultNext, problems } = await twoPhotos();
    await activate(a);
    const gate = holdWrite();
    await change(a, 12);
    await change(a, 13);
    faultNext({ abortAfter: 'put' });
    await release(gate);
    expect(problems).toEqual([expect.objectContaining({ step: 'write' })]);
    expect(await stored(rowA)).toEqual(copyA(13, 2));
    encode.mockClear();
    await activate(b);
    await activate(a);

    expect(encode).not.toHaveBeenCalled();
    expect(await stored(rowA)).toEqual(copyA(13, 2));
  });

  it('keeps the copy and reports it when its removal is aborted', async () => {
    const { a, b, rowA, rowB, stored, close, faultNext, problems } = await twoPhotos();
    faultNext({ abortAfter: 'delete' });
    await close(a);

    expect(await stored(rowA)).toEqual(copyA(11, 1));
    expect(await stored(rowB)).toEqual(copyB(91, 1));
    expect(problems).toEqual([expect.objectContaining({ step: 'discard', lifetime: a.lifetime })]);
    expect(b.release).toHaveBeenCalledTimes(1);
  });

  it('pins through and releases on an owner object that is not a plain record', async () => {
    const { tell, change, stored, addressOf, problems } = setup();
    const a = createDocument('A', 10);
    let released = 0;
    class Pin {
      lifetime = a.lifetime;
      #values = a.opening.pinAccepted();
      get metadata() {
        return this.#values.metadata;
      }
      get source() {
        return this.#values.source;
      }
      release() {
        if (this.#values.lifetime === a.lifetime) released += 1;
      }
    }
    await tell({ kind: 'born', document: { lifetime: a.lifetime, pinAccepted: () => new Pin() } });
    await change(a, 11);

    expect(await stored(addressOf(a))).toEqual(copyA(11, 1));
    expect(released).toBe(1);
    expect(problems).toEqual([]);
  });

  it('does not throw into the commit when no row can be started', async () => {
    const { born, change, stored, addressOf, refuseNextAddress, problems } = setup();
    const a = createDocument('A', 10);
    refuseNextAddress();
    await born(a);
    expect(problems).toEqual([expect.objectContaining({ step: 'begin', lifetime: a.lifetime })]);
    await change(a, 11);

    expect(await stored(addressOf(a))).toEqual(copyA(11, 1));
  });

  it('takes a new address when the row could not be created, and survives an observer that throws', async () => {
    const { lifetimes, born, change, stored, addressOf, faultNext, report, settle } = setup();
    report.mockImplementation(() => {
      throw new Error('observer');
    });
    const a = createDocument('A', 10);
    faultNext({ abortAfter: 'add' });
    await born(a);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ step: 'begin' }));
    expect(lifetimes.addressOf(a.lifetime)).toBeNull();

    await change(a, 11);
    await settle();

    expect(await stored(addressOf(a))).toEqual(copyA(11, 1));
  });
});
