import type { AutosaveRecord } from '../autosave-storage.ts';
import type { RecoveryAuthority, RecoveryResult, createKeyedRecoveryStorage } from '../keyed-recovery-storage.ts';

declare const captureBrand: unique symbol;
export type CaptureReceipt = { readonly [captureBrand]: true };

type AcceptedSnapshot<Source> = {
  lifetime: object;
  metadata: AutosaveRecord['metadata'];
  source: Source;
};

type CaptureRefusal = {
  status: 'capture-refused';
  reason: 'closed' | 'busy' | 'foreign-snapshot' | 'unverified-capture';
};
type CaptureResult =
  CaptureRefusal | { status: 'captured'; receipt: CaptureReceipt } | { status: 'capture-error'; cause: unknown };

type PendingCapture =
  { kind: 'encoding' } | { kind: 'ready'; receipt: CaptureReceipt; record: AutosaveRecord } | { kind: 'writing' };

/**
 * Test-only seam for the accepted document owner. The root supplies an exact opening and reads a
 * pinned accepted source from that opening. The encoder yields ownership of its result buffer.
 * Consumers can neither construct a ready receipt nor supply a record to the write command.
 */
export function createRecoveryCaptureWriter<Source>(
  storage: Pick<ReturnType<typeof createKeyedRecoveryStorage>, 'write'>,
  binding: {
    lifetime: object;
    address: RecoveryAuthority;
    generation: number;
    readAccepted: () => AcceptedSnapshot<Source> | null;
    encode: (source: Source) => Promise<ArrayBuffer>;
  }
) {
  const { lifetime, readAccepted, encode } = binding;
  const address = { ...binding.address };
  let generation = binding.generation;
  let pending: PendingCapture | null = null;
  let closed = false;

  async function capture(): Promise<CaptureResult> {
    if (closed) return { status: 'capture-refused', reason: 'closed' };
    if (pending) return { status: 'capture-refused', reason: 'busy' };
    const encoding: PendingCapture = { kind: 'encoding' };
    pending = encoding;
    try {
      const accepted = readAccepted();
      if (closed) return { status: 'capture-refused', reason: 'closed' };
      if (!accepted || accepted.lifetime !== lifetime) return { status: 'capture-refused', reason: 'foreign-snapshot' };
      const metadata = structuredClone(accepted.metadata);
      const encoded = await encode(accepted.source);
      if (closed) return { status: 'capture-refused', reason: 'closed' };
      if (encoded.byteLength === 0) throw new Error('Empty recovery capture');
      // Take custody without a second full-size copy. The encoder can no longer mutate this buffer.
      const buffer = structuredClone(encoded, { transfer: [encoded] });
      const receipt = Object.freeze({}) as CaptureReceipt;
      pending = { kind: 'ready', receipt, record: { metadata, buffer } };
      return { status: 'captured', receipt };
    } catch (cause) {
      if (closed) return { status: 'capture-refused', reason: 'closed' };
      return { status: 'capture-error', cause };
    } finally {
      if (pending === encoding) pending = null;
    }
  }

  async function submit(receipt: CaptureReceipt): Promise<CaptureRefusal | RecoveryResult<number>> {
    if (closed) return { status: 'capture-refused', reason: 'closed' };
    if (pending?.kind !== 'ready' || pending.receipt !== receipt) {
      return { status: 'capture-refused', reason: 'unverified-capture' };
    }
    const { record } = pending;
    // Consume the receipt before the synchronous transaction start. Keep one write in flight until settlement.
    pending = { kind: 'writing' };
    try {
      const result = await storage.write(address, generation, generation + 1, record);
      if (result.status === 'ok') generation = result.value;
      return result;
    } finally {
      pending = null;
    }
  }

  function close() {
    closed = true;
    if (pending?.kind !== 'writing') pending = null;
  }

  return { capture, submit, close };
}
