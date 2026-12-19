import { createStudioFilterJob } from '../../../src/filters/studio-bands.ts';
import { runSliced, yieldToEventLoop } from '../../../src/filters/sliced-runner.ts';
import { studioFilterWorkingSetBytes, type StudioAlphaMode } from '../../../src/util/studio-filters.ts';

// Test-only proof. This estimates typed-array payloads, not browser process memory.
export const RADIUS = 10;
const UNIT_WIDTH = 32;
const UNIT_HEIGHT = 8;
const MAX_PIXELS = 4_000_000;
export type ProofShape = Readonly<{ width: number; height: number; masked: boolean }>;
export type ProofPlan = Readonly<{
  sourceBytes: number; transferBytes: number; outputBytes: number;
  maskBytes: number; scratchBytes: number; peakBytes: number;
}>;
export function planMedianProof({ width, height, masked }: ProofShape): ProofPlan {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      width < 1 || height < 1 || width * height > MAX_PIXELS || typeof masked !== 'boolean') {
    throw new RangeError('Proof dimensions must be positive and at most 4 MP.');
  }
  const pixels = width * height;
  const sourceBytes = pixels * 4;
  const maskBytes = masked ? pixels : 0;
  const padW = Math.min(UNIT_WIDTH, width) + 2 * RADIUS;
  const padH = Math.min(UNIT_HEIGHT, height) + 2 * RADIUS;
  // The job owns a padded input, a coverage mask and a filtered padded output.
  // The existing model includes input, output and median-kernel scratch.
  const pad = studioFilterWorkingSetBytes('median', { width: padW, height: padH, radius: RADIUS });
  const units = Math.ceil(width / UNIT_WIDTH) * Math.ceil(height / UNIT_HEIGHT);
  const scratchBytes = pad.totalBytes + padW * padH + units;
  const transferBytes = sourceBytes + maskBytes;
  const outputBytes = sourceBytes;
  // The caller retains its source and optional mask while a transferred copy runs.
  const peakBytes = sourceBytes + maskBytes + transferBytes + outputBytes + scratchBytes;
  return { sourceBytes, transferBytes, outputBytes, maskBytes, scratchBytes, peakBytes };
}
export type ProofRequest = Readonly<{
  id: string; width: number; height: number; source: ArrayBuffer;
  mask?: ArrayBuffer; alphaMode: StudioAlphaMode; budgetBytes: number;
}>;
export type ProofResult = { status: 'done'; output: Uint8ClampedArray; slices: number } |
  { status: 'cancelled'; slices: number };

function checkedRequest(request: ProofRequest): ProofPlan {
  if (!request || typeof request.id !== 'string' || request.id.length < 1 || request.id.length > 128 ||
      !['independent', 'ignore-transparent', 'preserve'].includes(request.alphaMode)) {
    throw new TypeError('Invalid proof request.');
  }
  const plan = planMedianProof({ width: request.width, height: request.height, masked: request.mask !== undefined });
  if (!Number.isSafeInteger(request.budgetBytes) || request.budgetBytes < plan.peakBytes) {
    throw new RangeError('Insufficient proof payload budget.');
  }
  if (!(request.source instanceof ArrayBuffer) || request.source.byteLength !== plan.sourceBytes ||
      (request.mask !== undefined && (!(request.mask instanceof ArrayBuffer) || request.mask.byteLength !== plan.maskBytes))) {
    throw new RangeError('Invalid source or mask length.');
  }
  return plan;
}

/** Copy only after admission. The caller retains its authoritative source and mask. */
export function prepareMedianProof(
  id: string, width: number, height: number, source: Uint8Array | Uint8ClampedArray,
  mask: Uint8Array | Uint8ClampedArray | undefined, alphaMode: StudioAlphaMode, budgetBytes: number
): { request: ProofRequest; transfer: ArrayBuffer[] } {
  const plan = planMedianProof({ width, height, masked: mask !== undefined });
  if (typeof id !== 'string' || id.length < 1 || id.length > 128 ||
      !['independent', 'ignore-transparent', 'preserve'].includes(alphaMode)) {
    throw new TypeError('Invalid proof request.');
  }
  if (!Number.isSafeInteger(budgetBytes) || budgetBytes < plan.peakBytes) throw new RangeError('Insufficient proof payload budget.');
  if (source.byteLength !== plan.sourceBytes || (mask && mask.byteLength !== plan.maskBytes)) {
    throw new RangeError('Invalid source or mask length.');
  }
  const copy = new Uint8Array(source.byteLength);
  copy.set(source);
  const maskCopy = mask ? new Uint8Array(mask.byteLength) : undefined;
  if (maskCopy && mask) maskCopy.set(mask);
  const request = { id, width, height, source: copy.buffer, ...(maskCopy ? { mask: maskCopy.buffer } : {}), alphaMode, budgetBytes };
  checkedRequest(request);
  return { request, transfer: maskCopy ? [copy.buffer, maskCopy.buffer] : [copy.buffer] };
}

/** Run the existing tiled implementation. No partial result is returned on cancellation. */
export async function runMedianProof(
  request: ProofRequest, signal?: AbortSignal, onProgress?: (fraction: number) => void
): Promise<ProofResult> {
  checkedRequest(request);
  if (signal?.aborted) return { status: 'cancelled', slices: 0 };
  const source = new Uint8ClampedArray(request.source);
  const mask = request.mask ? new Uint8Array(request.mask) : undefined;
  const job = createStudioFilterJob(
    { width: request.width, height: request.height, data: source }, { kind: 'median', radius: RADIUS },
    { alphaMode: request.alphaMode, unitWidth: UNIT_WIDTH, unitHeight: UNIT_HEIGHT }
  );
  const result = await runSliced(job, { ...(signal ? { signal } : {}), ...(onProgress ? { onProgress } : {}) });
  if (result.status === 'cancelled') return { status: 'cancelled', slices: result.slices };
  if (mask) {
    // Match the reference's integer mask blend. Yield during large blends for cancellation.
    for (let start = 0; start < mask.length; start += 65_536) {
      if (signal?.aborted) return { status: 'cancelled', slices: result.slices };
      const end = Math.min(mask.length, start + 65_536);
      for (let p = start; p < end; p++) {
        const m = mask[p]!;
        if (m === 255) continue;
        for (let c = 0; c < 4; c++) {
          const i = p * 4 + c;
          result.value[i] = Math.floor((source[i]! * (255 - m) + result.value[i]! * m + 127) / 255);
        }
      }
      if (end < mask.length) await yieldToEventLoop();
    }
  }
  if (signal?.aborted) return { status: 'cancelled', slices: result.slices };
  return { status: 'done', output: result.value, slices: result.slices };
}

export type ProofMessage = { type: 'run'; request: ProofRequest } | { type: 'cancel'; id: string };
export type ProofReply =
  | { type: 'started'; id: string }
  | { type: 'done'; id: string; output: ArrayBuffer; slices: number }
  | { type: 'cancelled'; id: string; slices: number }
  | { type: 'failed'; id: string; message: string }
  | { type: 'busy'; id: string };

/** Single-flight test endpoint. The caller must not transfer a second job while busy. */
export function createMedianProofEndpoint(send: (reply: ProofReply, transfer: ArrayBuffer[]) => void) {
  let active: { id: string; controller: AbortController } | null = null;
  return async (message: ProofMessage): Promise<void> => {
    if (message.type === 'cancel') {
      if (active?.id === message.id) active.controller.abort();
      return;
    }
    const { request } = message;
    if (active) { send({ type: 'busy', id: request.id }, []); return; }
    const controller = new AbortController();
    try {
      checkedRequest(request);
      active = { id: request.id, controller };
      send({ type: 'started', id: request.id }, []);
      const result = await runMedianProof(request, controller.signal);
      active = null;
      if (result.status === 'cancelled' || controller.signal.aborted) {
        send({ type: 'cancelled', id: request.id, slices: result.slices }, []);
      } else {
        const output = result.output.buffer as ArrayBuffer;
        send({ type: 'done', id: request.id, output, slices: result.slices }, [output]);
      }
    } catch (error) {
      active = null;
      send({ type: 'failed', id: request.id, message: error instanceof Error ? error.message : String(error) }, []);
    }
  };
}
