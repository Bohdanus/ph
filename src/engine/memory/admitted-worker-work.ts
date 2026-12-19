/**
 * Admission wrapper for the experimental worker transport. The ledger remains the
 * authority. A successful result transfers a retained lease to the caller. The caller
 * must keep that lease until the output is no longer owned, or transfer ownership to
 * the document under the existing asset registry protocol.
 */
import { checkedAdd } from './architecture-workspace-memory-ledger.ts';
import { reserveForHolder, type HolderLease, type ReservingLedger, type Refusal } from './workspace-holder-lease.ts';
import type { RasterWorkerTransport } from './raster-worker-transport.ts';

export type AdmittedWorkerResult =
  | Refusal
  | Readonly<{ ok: true; status: 'completed'; output: ArrayBuffer; lease: HolderLease }>
  | Readonly<{ ok: true; status: 'cancelled' }>
  | Readonly<{ ok: true; status: 'failed'; error: unknown }>
  | Readonly<{ ok: true; status: 'drain-uncertain'; error: unknown; confirmExternalDrain(): void }>;

export type WorkerFootprint = Readonly<{
  inputBytes: number;
  maxOutputBytes: number;
  scratchBytes: number;
}>;

/**
 * makeInput must create an exclusively owned staging ArrayBuffer synchronously,
 * within the declared bound. It must not publish or retain the buffer. Reserve
 * before calling it. Include overlapping copies and native worker scratch in the
 * supplied estimate. This wrapper cannot measure the worker's real memory.
 */
export async function runAdmittedWorker(
  ledger: ReservingLedger,
  transport: Pick<RasterWorkerTransport, 'run'>,
  footprint: WorkerFootprint,
  makeInput: () => ArrayBuffer,
  signal?: AbortSignal
): Promise<AdmittedWorkerResult> {
  if (signal?.aborted) return { ok: true, status: 'cancelled' };
  const { inputBytes, maxOutputBytes, scratchBytes } = footprint;
  if (![inputBytes, maxOutputBytes, scratchBytes].every((n) => Number.isSafeInteger(n) && n >= 0)) {
    return { ok: false, code: 'invalid-size', message: 'Invalid worker footprint' };
  }
  let extra: number;
  try {
    extra = checkedAdd(inputBytes, scratchBytes);
  } catch {
    return { ok: false, code: 'overflow', message: 'Worker footprint exceeds safe integer range' };
  }
  const grant = reserveForHolder(ledger, maxOutputBytes, extra);
  if (!grant.ok) return grant;
  const pending = grant.pending;
  let input: ArrayBuffer;
  try {
    input = makeInput();
    if (!(input instanceof ArrayBuffer) || input.byteLength !== inputBytes) {
      throw new Error('Staging input does not match the admitted size');
    }
  } catch (error) {
    // The factory contract excludes external work and retained allocations on failure.
    pending.fail();
    return { ok: true, status: 'failed', error };
  }
  if (signal?.aborted) {
    pending.fail();
    return { ok: true, status: 'cancelled' };
  }
  const uncertain = (error: unknown): AdmittedWorkerResult => {
    pending.cancel();
    let confirmed = false;
    return {
      ok: true, status: 'drain-uncertain', error,
      confirmExternalDrain() {
        if (confirmed) return;
        pending.drain();
        confirmed = true;
      },
    };
  };
  let result: Awaited<ReturnType<RasterWorkerTransport['run']>>;
  try {
    result = await transport.run(input, maxOutputBytes, signal);
  } catch (error) {
    return uncertain(error);
  }
  if (result.status === 'drain-uncertain') return uncertain(result.error);
  if (result.status === 'cancelled' || signal?.aborted) {
    pending.fail();
    return { ok: true, status: 'cancelled' };
  }
  if (result.status === 'failed') {
    pending.fail();
    return { ok: true, status: 'failed', error: new Error(result.message) };
  }
  if (result.output.byteLength > maxOutputBytes) return uncertain(new Error('Worker exceeded admitted output'));
  const adopted = pending.acquire(result.output);
  if (!adopted.ok) return uncertain(new Error(adopted.message));
  // The maximum output remains charged conservatively even when the actual buffer is smaller.
  return { ok: true, status: 'completed', output: result.output, lease: adopted.lease };
}
