import type { AutosaveRecord } from '../autosave-storage.ts';
import type { RecoveryAuthority, RecoveryResult, createKeyedRecoveryStorage } from '../keyed-recovery-storage.ts';

declare const captureBrand: unique symbol;
export type CaptureReceipt = { readonly [captureBrand]: true };

/**
 * An accepted state that the editor owner keeps unchanged until `release`. The writer cannot make a source immutable;
 * it can only ask for one that is, and hold on to it until the encoder has finished reading.
 */
export type PinnedSnapshot<Source> = {
  lifetime: object;
  metadata: AutosaveRecord['metadata'];
  source: Source;
  release: () => void;
};

/** One editor opening of one document. */
export type RecoveryOpening<Source> = {
  lifetime: object;
  pinAccepted: () => PinnedSnapshot<Source> | null;
};

export type CaptureRefusal = {
  status: 'capture-refused';
  reason: 'closed' | 'not-begun' | 'busy' | 'foreign-snapshot' | 'unverified-capture' | 'nothing-to-recover';
};
type CaptureResult =
  CaptureRefusal | { status: 'captured'; receipt: CaptureReceipt } | { status: 'capture-error'; cause: unknown };

type PendingCapture =
  { kind: 'encoding' } | { kind: 'ready'; receipt: CaptureReceipt; record: AutosaveRecord } | { kind: 'writing' };

type Storage = ReturnType<typeof createKeyedRecoveryStorage>;

const refused = (reason: CaptureRefusal['reason']): CaptureRefusal => ({ status: 'capture-refused', reason });

// ES2024 `transfer` moves the bytes without copying them. A transferring `structuredClone` does so too, but under
// jsdom it answers with another realm's ArrayBuffer, which the storage primitive rightly refuses.
const transfer = (buffer: ArrayBuffer, length?: number) =>
  (buffer as ArrayBuffer & { transfer: (newLength?: number) => ArrayBuffer }).transfer(length);

/**
 * Test-only qualification of the semantic writer that has to stand in front of keyed recovery storage.
 *
 * The issuer is the only way to get a writer. It issues a new address for a new opening, or reads the offered row
 * itself and has the owner build the recovered opening from that record. One opening gets one writer, and one row
 * has one writer at a time here. A caller cannot supply a record to write, forge a receipt or move a capture to
 * another writer. That the recovered opening really holds the record's content stays the owner's duty.
 */
export function createRecoveryWriterIssuer<Source>(storage: Storage, encode: (source: Source) => Promise<ArrayBuffer>) {
  const boundKeys = new Set<string>();
  const usedLifetimes = new WeakSet<object>();

  function createWriter(
    opening: RecoveryOpening<Source>,
    address: RecoveryAuthority,
    committed: number,
    exists: boolean
  ) {
    const { lifetime, pinAccepted } = opening;
    usedLifetimes.add(lifetime);
    let generation = committed;
    let begun = exists;
    let pending: PendingCapture | null = null;
    let ending: { removesRow: boolean; done: Promise<RecoveryResult<number> | null> } | null = null;
    // Physical work that outlives a logical close. Neither promise rejects.
    let rowWork: Promise<unknown> = Promise.resolve();
    let encoderWork: Promise<unknown> = Promise.resolve();

    function begin(): Promise<CaptureRefusal | RecoveryResult<unknown>> {
      if (ending) return Promise.resolve(refused('closed'));
      const creating = storage.begin(address).then((result) => {
        if (result.status === 'ok') begun = true;
        return result;
      });
      rowWork = Promise.all([rowWork, creating]);
      return creating;
    }

    // A release that fails must not leave the writer busy or make its ending reject.
    function releaseQuietly(pinned: PinnedSnapshot<Source> | null) {
      try {
        pinned?.release();
      } catch {
        // The result being returned is already a refusal or an error.
      }
    }

    async function encodeAccepted(): Promise<CaptureResult> {
      const encoding: PendingCapture = { kind: 'encoding' };
      pending = encoding;
      let held: PinnedSnapshot<Source> | null = null;
      try {
        const pinned = pinAccepted();
        held = pinned;
        if (!pinned || pinned.lifetime !== lifetime) return refused(ending ? 'closed' : 'foreign-snapshot');
        const metadata = structuredClone(pinned.metadata);
        const source = pinned.source;
        // Asked after the last read that can call back into the owner, so a close from there starts no encoder.
        if (ending) return refused('closed');
        const encoded = await encode(source);
        if (ending) {
          transfer(encoded, 0);
          return refused('closed');
        }
        if (encoded.byteLength === 0) throw new Error('Empty recovery capture');
        const record: AutosaveRecord = { metadata, buffer: transfer(encoded) };
        // Released before the receipt exists: an owner that cannot release gets an error and no receipt.
        held = null;
        pinned.release();
        if (ending) return refused('closed');
        const receipt = Object.freeze({}) as CaptureReceipt;
        pending = { kind: 'ready', receipt, record };
        return { status: 'captured', receipt };
      } catch (cause) {
        return ending ? refused('closed') : { status: 'capture-error', cause };
      } finally {
        if (pending === encoding) pending = null;
        releaseQuietly(held);
      }
    }

    function capture(): Promise<CaptureResult> {
      if (ending) return Promise.resolve(refused('closed'));
      if (!begun) return Promise.resolve(refused('not-begun'));
      if (pending) return Promise.resolve(refused('busy'));
      // In place before the encoder is called, so an ending from inside that call still waits for it.
      let encoderDone!: () => void;
      encoderWork = new Promise<void>((resolve) => {
        encoderDone = resolve;
      });
      const capturing = encodeAccepted();
      void capturing.then(encoderDone);
      return capturing;
    }

    function submit(receipt: CaptureReceipt): Promise<CaptureRefusal | RecoveryResult<number>> {
      if (ending) return Promise.resolve(refused('closed'));
      if (pending?.kind !== 'ready' || pending.receipt !== receipt) {
        return Promise.resolve(refused('unverified-capture'));
      }
      const { record } = pending;
      // Consume the receipt before the synchronous transaction start. Keep one write in flight until settlement.
      pending = { kind: 'writing' };
      const writing = storage.write(address, generation, generation + 1, record).then((result) => {
        if (result.status === 'ok') generation = result.value;
        pending = null;
        return result;
      });
      rowWork = Promise.all([rowWork, writing]);
      return writing;
    }

    /** Ends the opening at once. The result arrives when its storage work and its encoder have both finished. */
    function end(removeRow: boolean): Promise<CaptureRefusal | RecoveryResult<number> | null> {
      // Asking again gets the same answer. Asking for the other ending is refused: it can no longer happen.
      if (ending) return ending.removesRow === removeRow ? ending.done : Promise.resolve(refused('closed'));
      if (pending?.kind !== 'writing') pending = null;
      const encoder = encoderWork;
      const done = rowWork
        .then(() => (removeRow && begun ? storage.discard(address, generation) : null))
        .then(async (removed) => {
          await encoder;
          boundKeys.delete(address.key);
          // No row was ever created, so the opening may start again with a new address.
          if (!begun) usedLifetimes.delete(lifetime);
          return removed;
        });
      ending = { removesRow: removeRow, done };
      return done;
    }

    return {
      address,
      begin,
      capture,
      submit,
      /** The user closed the document: its row goes, after any creation or write already started. */
      close: () => end(true),
      /** The opening is gone but its row stays, to be recovered by a later one. */
      retain: () => end(false),
    };
  }

  function open(opening: RecoveryOpening<Source>) {
    if (usedLifetimes.has(opening.lifetime)) throw new Error('An opening can have one writer');
    const address = storage.issue();
    boundKeys.add(address.key);
    return createWriter(opening, address, 0, false);
  }

  /** `accept` turns the record that was read into the new opening, so the writer is bound to what it was built from. */
  async function recover(
    offer: RecoveryAuthority,
    accept: (record: AutosaveRecord) => RecoveryOpening<Source> | Promise<RecoveryOpening<Source>>
  ) {
    const address = Object.freeze({ key: offer.key, lifecycle: offer.lifecycle });
    if (boundKeys.has(address.key)) return refused('busy');
    boundKeys.add(address.key);
    let writer: ReturnType<typeof createWriter> | null = null;
    try {
      const found = await storage.read(address);
      if (found.status !== 'ok') return found;
      if (found.value.kind !== 'committed') return refused('nothing-to-recover');
      const opening = await accept(found.value.record);
      if (usedLifetimes.has(opening.lifetime)) return refused('foreign-snapshot');
      writer = createWriter(opening, address, found.value.generation, true);
      return { status: 'recovered' as const, writer };
    } finally {
      if (!writer) boundKeys.delete(address.key);
    }
  }

  return { open, recover };
}
