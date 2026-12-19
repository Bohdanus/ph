import { planMedianProof, prepareMedianProof, type ProofMessage, type ProofReply } from './core.ts';
import type { StudioAlphaMode } from '../../../src/util/studio-filters.ts';

export type ProofOutcome =
  | { status: 'done'; output: Uint8ClampedArray; slices: number }
  | { status: 'cancelled' | 'stale' }
  | { status: 'failed'; message: string };

type Active = {
  id: string; scope: string; stale: boolean; cancelled: boolean; uncertain: boolean; peakBytes: number; outputBytes: number;
  settle: (outcome: ProofOutcome) => void;
};

/**
 * Single-flight proof adapter. The transport must belong to one worker. Budget is the
 * caller's remaining shared headroom, after accounting for other live allocations.
 * Charges here describe logical typed-array ownership, not browser GC or RSS.
 */
export class MedianProofClient {
  private active: Active | null = null;
  private sequence = 0;
  private readonly send: (message: ProofMessage, transfer: ArrayBuffer[]) => void;

  constructor(send: (message: ProofMessage, transfer: ArrayBuffer[]) => void) {
    this.send = send;
  }

  get reservedBytes(): number { return this.active?.peakBytes ?? 0; }

  start(input: {
    scope: string; width: number; height: number; source: Uint8Array | Uint8ClampedArray;
    mask?: Uint8Array | Uint8ClampedArray; alphaMode: StudioAlphaMode; budgetBytes: number;
  }): Promise<ProofOutcome> {
    if (this.active) throw new Error('Proof worker is busy; wait for its terminal reply.');
    if (typeof input.scope !== 'string' || !input.scope) throw new TypeError('A document scope is required.');
    const plan = planMedianProof({ width: input.width, height: input.height, masked: input.mask !== undefined });
    const id = String(++this.sequence);
    const prepared = prepareMedianProof(id, input.width, input.height, input.source, input.mask, input.alphaMode, input.budgetBytes);
    return new Promise((settle) => {
      this.active = { id, scope: input.scope, stale: false, cancelled: false, uncertain: false, peakBytes: plan.peakBytes, outputBytes: plan.outputBytes, settle };
      try {
        this.send({ type: 'run', request: prepared.request }, prepared.transfer);
      } catch {
        // A transport failure may be ambiguous. Retain the charge until termination is confirmed.
        this.active.uncertain = true;
      }
    });
  }

  cancel(): void {
    if (!this.active) return;
    this.active.cancelled = true;
    try { this.send({ type: 'cancel', id: this.active.id }, []); }
    catch { this.active.uncertain = true; }
  }

  invalidate(scope: string): void {
    if (!this.active || this.active.scope !== scope) return;
    this.active.stale = true;
    this.cancel();
  }

  receive(reply: ProofReply): void {
    const active = this.active;
    if (!active || reply.id !== active.id || reply.type === 'started') return;
    if (active.uncertain) return; // Only confirmed worker termination can resolve an ambiguous send.
    this.active = null;
    if (active.stale) { active.settle({ status: 'stale' }); return; }
    if (active.cancelled) { active.settle({ status: 'cancelled' }); return; }
    if (reply.type === 'done') {
      if (!(reply.output instanceof ArrayBuffer) || reply.output.byteLength !== active.outputBytes) {
        active.settle({ status: 'failed', message: 'Invalid worker output.' });
      } else {
        active.settle({ status: 'done', output: new Uint8ClampedArray(reply.output), slices: reply.slices });
      }
    } else if (reply.type === 'cancelled') active.settle({ status: 'cancelled' });
    else active.settle({ status: 'failed', message: reply.type === 'busy' ? 'Worker refused a busy request.' : reply.message });
  }

  /** Call only after the dedicated worker has actually terminated. */
  confirmTerminated(): void {
    const active = this.active;
    if (!active) return;
    this.active = null;
    active.settle(active.stale ? { status: 'stale' } : { status: 'failed', message: 'Worker terminated.' });
  }
}
