// Reviewer sequence model for PEWORK-628 (S1 admission + S3 ticket/registry release).
// Goes (if the owner wants it kept) at src/contexts/__tests__/open-ledger-sequence-model.test.ts.
// It drives admitPngOpen, reserveFileOpen, createOpenTicket and AssetRegistry.disposeDocument/shutdown over seeded
// random sequences against an INDEPENDENT oracle (own PNG-header judge with BigInt, own ledger arithmetic).
// Passes at HEAD. No wall clock, no `any`, no enums, no parameter properties.
import { describe, expect, it } from 'vitest';

import {
  WorkspaceMemoryLedger,
  type LedgerSnapshot,
} from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { admitPngOpen, type OpenGrant, type OpenRefusal } from '../../engine/memory/open-admission.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { reserveFileOpen } from '../open-admission-gate.ts';
import { createOpenTicket, type OpenTicket } from '../open-ticket.ts';

// ---------- seeded PRNG ----------
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- header builder (independent CRC table) ----------
const CRC_TABLE: number[] = [];
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE.push(c >>> 0);
}
function crc32(bytes: Uint8Array, from: number, to: number): number {
  let c = 0xffffffff;
  for (let i = from; i < to; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

type HeaderSpec = {
  width: number;
  height: number;
  bitDepth?: number;
  colorType?: number;
  compression?: number;
  filter?: number;
  interlace?: number;
  chunkLength?: number;
  chunkType?: number[];
  flipCrc?: boolean;
  signatureByte?: { at: number; value: number };
};

function buildHeader(spec: HeaderSpec): Uint8Array {
  const out = new Uint8Array(33);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(out.buffer);
  view.setUint32(8, spec.chunkLength ?? 13);
  out.set(spec.chunkType ?? [0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, spec.width);
  view.setUint32(20, spec.height);
  out[24] = spec.bitDepth ?? 8;
  out[25] = spec.colorType ?? 6;
  out[26] = spec.compression ?? 0;
  out[27] = spec.filter ?? 0;
  out[28] = spec.interlace ?? 0;
  view.setUint32(29, crc32(out, 12, 29) ^ (spec.flipCrc ? 0x1 : 0));
  if (spec.signatureByte) out[spec.signatureByte.at] = spec.signatureByte.value;
  return out;
}

// ---------- independent header judge ----------
type Judge =
  | { kind: 'incomplete' }
  | { kind: 'unsupported' }
  | { kind: 'invalid' }
  | { kind: 'size'; width: number; height: number; bytes: bigint };

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function judge(b: Uint8Array): Judge {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < Math.min(8, b.length); i += 1) if (b[i] !== sig[i]) return { kind: 'unsupported' };
  if (b.length < 8) return { kind: 'incomplete' };
  const be = (at: number) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
  if (b.length >= 12 && be(8) !== 13) return { kind: 'invalid' };
  const type = [0x49, 0x48, 0x44, 0x52];
  for (let i = 0; i < 4; i += 1) if (12 + i < b.length && b[12 + i] !== type[i]) return { kind: 'invalid' };
  if (b.length < 33) return { kind: 'incomplete' };
  if (crc32(b, 12, 29) !== be(29)) return { kind: 'invalid' };
  const ok: Record<number, number[]> = {
    0: [1, 2, 4, 8, 16],
    2: [8, 16],
    3: [1, 2, 4, 8],
    4: [8, 16],
    6: [8, 16],
  };
  if (!(ok[b[25]] ?? []).includes(b[24])) return { kind: 'invalid' };
  if (b[26] !== 0 || b[27] !== 0 || b[28] > 1) return { kind: 'invalid' };
  const width = be(16);
  const height = be(20);
  if (width === 0 || height === 0) return { kind: 'invalid' };
  if (width > 2 ** 31 - 1 || height > 2 ** 31 - 1) return { kind: 'invalid' };
  return { kind: 'size', width, height, bytes: BigInt(width) * BigInt(height) * 4n };
}

// ---------- oracle model ----------
type OOpen = {
  id: number;
  width: number;
  height: number;
  final: number;
  peak: number;
  status: 'pending' | 'cancelled' | 'adopted' | 'failed' | 'drained';
  capturedGenReal: number;
  capturedGenOracle: number;
};
type OLease = { open: number; ident: object; released: boolean };

type Stats = Record<string, number>;
const bump = (stats: Stats, key: string): void => {
  stats[key] = (stats[key] ?? 0) + 1;
};

function fakeBitmap(width: number, height: number, closeFails: () => boolean = () => false): ImageBitmap {
  return {
    width,
    height,
    close: () => {
      if (closeFails()) throw new Error('close boom');
    },
  } as unknown as ImageBitmap;
}

const DOCS = ['docA', 'docB', 'docC'] as const;

class World {
  readonly ledger: WorkspaceMemoryLedger;
  readonly registry: AssetRegistry;
  readonly budget: number;
  readonly opens: Array<{ o: OOpen; grant: OpenGrant; ticket: OpenTicket }> = [];
  readonly idents = new Map<object, { bytes: number; n: number }>();
  readonly leases = new Map<string, OLease[]>();
  readonly disposed = new Set<string>();
  readonly throwingAssets = new Map<string, number>();
  /** Charges of a document disposed with a failed close: held until the close is confirmed. */
  readonly withheld: OLease[] = [];
  faultsLifted = false;
  expectedCloseFailures = 0;
  readonly gen = new Map<string, number>();
  readonly bitmapPool: Array<{ bitmap: ImageBitmap; bytes: number }> = [];
  shut = false;
  nextId = 0;
  readonly releaseErrors: unknown[] = [];

  readonly stats: Stats;
  readonly tag: string;

  constructor(budget: number, stats: Stats, tag: string) {
    this.stats = stats;
    this.tag = tag;
    this.budget = budget;
    this.ledger = new WorkspaceMemoryLedger(budget);
    this.registry = new AssetRegistry({ onReleaseError: (f) => this.releaseErrors.push(f.error) });
  }

  // oracle accounting
  live(): number {
    let sum = 0;
    for (const e of this.idents.values()) sum += e.bytes;
    return sum;
  }
  pendingFinal(): number {
    return this.opens
      .filter((x) => x.o.status === 'pending' || x.o.status === 'cancelled')
      .reduce((s, x) => s + x.o.final, 0);
  }
  pendingPeak(): number {
    return this.opens
      .filter((x) => x.o.status === 'pending' || x.o.status === 'cancelled')
      .reduce((s, x) => s + x.o.peak, 0);
  }
  cancelled(): number {
    return this.opens.filter((x) => x.o.status === 'cancelled').reduce((s, x) => s + x.o.final + x.o.peak, 0);
  }
  available(): number {
    return this.budget - (this.live() + this.pendingFinal() + this.pendingPeak());
  }

  expectSnapshot(where: string): void {
    const s: LedgerSnapshot = this.ledger.snapshot();
    const expected = {
      budgetBytes: this.budget,
      liveBytes: this.live(),
      unmaterializedBytes: this.pendingFinal(),
      headroomBytes: this.pendingPeak(),
      availableBytes: this.available(),
      cancelledBytes: this.cancelled(),
      liveAllocations: this.idents.size,
      openReservations: this.opens.filter((x) => x.o.status === 'pending' || x.o.status === 'cancelled').length,
    };
    expect(s, `${this.tag} after ${where}`).toEqual(expected);
    this.ledger.assertConsistent();
  }

  holderAdd(ident: object, bytes: number): void {
    const e = this.idents.get(ident);
    if (e) e.n += 1;
    else this.idents.set(ident, { bytes, n: 1 });
  }
  holderRemove(ident: object): void {
    const e = this.idents.get(ident);
    if (!e) throw new Error('oracle: release of unknown identity (double release in the model)');
    e.n -= 1;
    if (e.n === 0) this.idents.delete(ident);
  }

  // ----- ops -----
  openOne(
    header: Uint8Array,
    peak: number,
    limits: { w?: number; h?: number; bytes?: number } | undefined,
    label: string
  ): void {
    const before = this.ledger.snapshot();
    const verdict = judge(header);
    const result: OpenGrant | OpenRefusal = admitPngOpen(header, this.ledger, {
      peakExtraBytes: peak,
      ...(limits
        ? {
            limits: {
              ...(limits.w !== undefined ? { maxWidth: limits.w } : {}),
              ...(limits.h !== undefined ? { maxHeight: limits.h } : {}),
              ...(limits.bytes !== undefined ? { maxRgba8Bytes: limits.bytes } : {}),
            },
          }
        : {}),
    });
    const where = `${label} open`;
    if (verdict.kind === 'incomplete') {
      expect(result, where).toMatchObject({ ok: false, reason: 'incomplete' });
      bump(this.stats, 'refuse:incomplete');
    } else if (verdict.kind === 'unsupported') {
      expect(result, where).toMatchObject({ ok: false, reason: 'unsupported-format' });
      bump(this.stats, 'refuse:unsupported');
    } else if (verdict.kind === 'invalid') {
      expect(result, where).toMatchObject({ ok: false, reason: 'invalid-header' });
      bump(this.stats, 'refuse:invalid');
    } else if (verdict.bytes > MAX_SAFE) {
      expect(result, where).toMatchObject({ ok: false, reason: 'over-budget', detail: 'rgba8-overflow' });
      bump(this.stats, 'refuse:overflow');
    } else if (limits?.w !== undefined && verdict.width > limits.w) {
      expect(result, where).toMatchObject({ ok: false, reason: 'over-width' });
      bump(this.stats, 'refuse:over-width');
    } else if (limits?.h !== undefined && verdict.height > limits.h) {
      expect(result, where).toMatchObject({ ok: false, reason: 'over-height' });
      bump(this.stats, 'refuse:over-height');
    } else if (limits?.bytes !== undefined && Number(verdict.bytes) > limits.bytes) {
      expect(result, where).toMatchObject({ ok: false, reason: 'over-budget' });
      bump(this.stats, 'refuse:limit-bytes');
    } else {
      const final = Number(verdict.bytes);
      const need = final + peak;
      const avail = this.available();
      if (need > avail) {
        expect(result, where).toMatchObject({ ok: false, reason: 'over-budget', needed: need, available: avail });
        bump(this.stats, 'refuse:budget');
        if (need - avail === 1) bump(this.stats, 'refuse:budget-by-one');
      } else {
        expect(result, where).toMatchObject({
          ok: true,
          width: verdict.width,
          height: verdict.height,
          finalBytes: final,
        });
        const grant = result as OpenGrant;
        const o: OOpen = {
          id: this.nextId++,
          width: verdict.width,
          height: verdict.height,
          final,
          peak,
          status: 'pending',
          capturedGenReal: this.registry.getDocumentGeneration('docA'),
          capturedGenOracle: this.gen.get('docA') ?? 0,
        };
        this.opens.push({ o, grant, ticket: createOpenTicket(grant.pending, this.registry) });
        bump(this.stats, 'grant');
        if (need === avail) bump(this.stats, 'grant:exact-fit');
      }
    }
    // a refusal never touches the ledger
    if (!('pending' in result))
      expect(this.ledger.snapshot(), `${where} refusal left ledger untouched`).toEqual(before);
    this.expectSnapshot(where);
  }

  adopt(
    index: number,
    doc: string,
    sizeMode: 'match' | 'mismatch' | 'swapped',
    identMode: 'fresh' | 'shared',
    genMode: 'none' | 'captured',
    rng: () => number
  ): void {
    const rec = this.opens[index];
    if (!rec) return;
    const { o, ticket } = rec;
    let w = o.width;
    let h = o.height;
    if (sizeMode === 'mismatch') w += 1;
    if (sizeMode === 'swapped') [w, h] = [h, w];
    let bitmap: ImageBitmap;
    let sharedBytes: number | undefined;
    if (identMode === 'shared' && this.bitmapPool.length > 0) {
      const compatible = this.bitmapPool.filter((p) => this.idents.get(p.bitmap)?.bytes === o.final);
      const from = compatible.length > 0 && rng() < 0.75 ? compatible : this.bitmapPool;
      const pick = from[Math.floor(rng() * from.length)];
      bitmap = pick.bitmap;
      sharedBytes = pick.bytes;
      // the bitmap's own width/height are what the decoder reports; the ticket is told w,h separately.
    } else {
      bitmap = fakeBitmap(w, h);
    }
    const expectedGeneration = genMode === 'captured' ? o.capturedGenReal : undefined;
    const result = ticket.adopt(doc, bitmap, w, h, expectedGeneration);

    const where = `adopt#${o.id}(${sizeMode},${identMode},${genMode}) into ${doc}`;
    if (o.status === 'cancelled' || o.status === 'drained') {
      expect(result, where).toMatchObject({ ok: false, code: 'cancelled' });
      bump(this.stats, 'adopt:refused-cancelled');
    } else if (o.status !== 'pending') {
      expect(result, where).toMatchObject({ ok: false, code: 'settled' });
      bump(this.stats, 'adopt:refused-settled');
    } else if (bitmap.width !== w || bitmap.height !== h || w * h * 4 !== o.final) {
      expect(result, where).toMatchObject({ ok: false, code: 'size-mismatch' });
      // A refusal leaves the reservation for the bitmap's owner to return.
      bump(this.stats, 'adopt:size-mismatch');
    } else if (sharedBytes !== undefined && this.idents.has(bitmap) && this.idents.get(bitmap)?.bytes !== o.final) {
      expect(result, where).toMatchObject({ ok: false, code: 'size-mismatch' });
      // A refusal leaves the reservation for the bitmap's owner to return.
      bump(this.stats, 'adopt:ledger-size-mismatch');
    } else {
      expect(result, where).toEqual({ ok: true });
      if (this.idents.has(bitmap)) bump(this.stats, 'adopt:shared-holder');
      o.status = 'adopted';
      this.holderAdd(bitmap, o.final);
      const lease: OLease = { open: o.id, ident: bitmap, released: false };
      const list = this.leases.get(doc) ?? [];
      list.push(lease);
      this.leases.set(doc, list);
      const docDisposedNow = this.disposed.has(doc) || this.shut;
      const stale = genMode === 'captured' && (this.gen.get('docA') ?? 0) !== o.capturedGenOracle;
      if (docDisposedNow || stale) {
        lease.released = true;
        this.holderRemove(bitmap);
        bump(this.stats, 'adopt:immediate-release');
        if (stale && !docDisposedNow) bump(this.stats, 'adopt:immediate-release:stale-generation');
        expect(ticket.state, where).toBe('released');
      } else {
        bump(this.stats, 'adopt:ok');
        expect(ticket.state, where).toBe('adopted');
      }
      if (!this.bitmapPool.some((p) => p.bitmap === bitmap)) this.bitmapPool.push({ bitmap, bytes: o.final });
    }
    this.expectSnapshot(where);
  }

  fail(index: number): void {
    const rec = this.opens[index];
    if (!rec) return;
    const { o, ticket } = rec;
    expect(() => ticket.fail()).not.toThrow();
    if (o.status === 'pending' || o.status === 'cancelled') o.status = 'failed';
    bump(this.stats, 'fail');
    this.expectSnapshot(`fail#${o.id}`);
  }
  cancel(index: number): void {
    const rec = this.opens[index];
    if (!rec) return;
    const { o, ticket } = rec;
    expect(() => ticket.cancel()).not.toThrow();
    if (o.status === 'pending') o.status = 'cancelled';
    bump(this.stats, 'cancel');
    this.expectSnapshot(`cancel#${o.id}`);
  }
  settle(index: number): void {
    const rec = this.opens[index];
    if (!rec) return;
    const { o, ticket } = rec;
    expect(() => ticket.decodeSettled()).not.toThrow();
    if (o.status === 'cancelled') o.status = 'drained';
    bump(this.stats, 'settle');
    this.expectSnapshot(`settle#${o.id}`);
  }

  register(doc: string, throwing: boolean): void {
    if (this.shut) return;
    const bitmap = fakeBitmap(1, 1, () => throwing && !this.faultsLifted);
    this.registry.registerBaseline(doc, bitmap, { ownership: 'adopt' });
    this.disposed.delete(doc);
    this.gen.set(doc, (this.gen.get(doc) ?? 0) + 1);
    if (throwing) this.throwingAssets.set(doc, (this.throwingAssets.get(doc) ?? 0) + 1);
    bump(this.stats, throwing ? 'register:throwing' : 'register');
  }

  dispose(doc: string): void {
    const expectThrow = !this.disposed.has(doc) && (this.throwingAssets.get(doc) ?? 0) > 0;
    let threw = false;
    try {
      this.registry.disposeDocument(doc);
    } catch {
      threw = true;
    }
    expect(threw, `${this.tag} dispose(${doc}) throw-ness`).toBe(expectThrow);
    if (expectThrow) bump(this.stats, 'dispose:partial-failure');
    if (!this.disposed.has(doc)) {
      this.disposed.add(doc);
      this.gen.set(doc, (this.gen.get(doc) ?? 0) + 1);
      this.releaseCharges(doc);
      bump(this.stats, 'dispose');
    } else {
      bump(this.stats, 'dispose:repeat');
    }
    this.expectSnapshot(`dispose(${doc})`);
  }

  private releaseCharges(doc: string): void {
    this.expectedCloseFailures += this.throwingAssets.get(doc) ?? 0;
    const failed = this.throwingAssets.delete(doc);
    for (const lease of this.leases.get(doc) ?? []) {
      if (lease.released) continue;
      if (failed) this.withheld.push(lease);
      else {
        lease.released = true;
        this.holderRemove(lease.ident);
      }
    }
    if (failed) this.leases.delete(doc);
  }

  shutdown(): void {
    let threw = false;
    try {
      this.registry.shutdown();
    } catch {
      threw = true;
    }
    void threw;
    if (!this.shut) {
      this.shut = true;
      for (const doc of [...this.gen.keys()]) {
        if (this.disposed.has(doc)) continue;
        this.disposed.add(doc);
        this.gen.set(doc, (this.gen.get(doc) ?? 0) + 1);
        this.releaseCharges(doc);
      }
      for (const [, leases] of this.leases) {
        for (const lease of leases) {
          if (lease.released) continue;
          lease.released = true;
          this.holderRemove(lease.ident);
        }
      }
      bump(this.stats, 'shutdown');
    }
    this.expectSnapshot('shutdown');
  }

  finish(): void {
    for (const doc of DOCS) {
      try {
        this.registry.disposeDocument(doc);
      } catch {
        // partial disposal failure is surfaced; the charges of that document stay held
      }
      // The disposal above is the oracle's too.
      if (!this.disposed.has(doc)) {
        this.disposed.add(doc);
        this.releaseCharges(doc);
      }
    }
    for (const rec of this.opens) {
      rec.ticket.fail();
      rec.ticket.decodeSettled();
    }
    // oracle equivalent: everything returned
    for (const rec of this.opens)
      if (rec.o.status === 'pending' || rec.o.status === 'cancelled') rec.o.status = 'failed';
    for (const [, leases] of this.leases) {
      for (const lease of leases) {
        if (!lease.released) {
          lease.released = true;
          this.holderRemove(lease.ident);
        }
      }
    }
    // Only what a failed close holds is still charged; confirming the closes returns exactly that.
    this.expectSnapshot('before retry');
    if (this.withheld.length) bump(this.stats, 'close:charge-held');
    this.faultsLifted = true;
    expect(this.registry.retryFailedRetirements(), `${this.tag} closes still owed`).toBe(0);
    for (const lease of this.withheld.splice(0)) {
      lease.released = true;
      this.holderRemove(lease.ident);
    }
    expect(this.idents.size, `${this.tag} oracle leaked an identity`).toBe(0);
    const s = this.ledger.snapshot();
    expect(s, `${this.tag} ledger returns to zero`).toEqual({
      budgetBytes: this.budget,
      liveBytes: 0,
      unmaterializedBytes: 0,
      headroomBytes: 0,
      availableBytes: this.budget,
      cancelledBytes: 0,
      liveAllocations: 0,
      openReservations: 0,
    });
    this.ledger.assertConsistent();
    const unexpected = this.releaseErrors.filter((error) => (error as Error).message !== 'close boom');
    expect(unexpected, `${this.tag} no release callback threw`).toEqual([]);
    expect(this.releaseErrors, `${this.tag} one record per failed close`).toHaveLength(this.expectedCloseFailures);
    expect(this.registry.releaseFailures.filter(({ error }) => (error as Error).message !== 'close boom')).toEqual([]);
  }
}

// ---------- generators ----------
function genHeader(rng: () => number, world: World): { header: Uint8Array; label: string; peak?: number } {
  const pick = rng();
  const avail = world.available();
  const colour: Array<[number, number]> = [
    [8, 6],
    [16, 6],
    [8, 2],
    [16, 2],
    [8, 0],
    [16, 0],
    [1, 0],
    [8, 3],
    [4, 3],
    [8, 4],
    [16, 4],
  ];
  const [bitDepth, colorType] = colour[Math.floor(rng() * colour.length)];
  const interlace = rng() < 0.3 ? 1 : 0;
  if (pick < 0.5) {
    // Half of the valid opens use a few repeated sizes so that equal-size shared identities are common.
    const small = [8, 16];
    const repeated = rng() < 0.7;
    const width = repeated ? small[Math.floor(rng() * small.length)] : 1 + Math.floor(rng() * 48);
    const height = repeated ? small[Math.floor(rng() * small.length)] : 1 + Math.floor(rng() * 48);
    return {
      header: buildHeader({ width, height, bitDepth, colorType, interlace }),
      label: `valid ${width}x${height}`,
    };
  }
  if (pick < 0.7) {
    // boundary: choose width/peak so that final + peak is exactly available - 1, available, or available + 1.
    const delta = [-1, 0, 1][Math.floor(rng() * 3)];
    const wanted = Math.max(0, avail + delta);
    const width = Math.max(1, Math.floor(wanted / 4));
    const peak = Math.max(0, wanted - 4 * width);
    return {
      header: buildHeader({ width, height: 1, bitDepth, colorType, interlace }),
      label: `boundary w=${width} peak=${peak} delta=${delta}`,
      peak,
    };
  }
  const bad = Math.floor(rng() * 16);
  switch (bad) {
    case 0:
      return { header: buildHeader({ width: 0, height: 5 }), label: 'zero width' };
    case 1:
      return { header: buildHeader({ width: 5, height: 0 }), label: 'zero height' };
    case 2:
      return { header: buildHeader({ width: 2 ** 31, height: 1 }), label: 'width 2^31' };
    case 3:
      return { header: buildHeader({ width: 2 ** 32 - 1, height: 2 ** 32 - 1 }), label: 'width/height 2^32-1' };
    case 4:
      return { header: buildHeader({ width: 2 ** 31 - 1, height: 2 ** 31 - 1 }), label: '2^31-1 squared' };
    case 5:
      return { header: buildHeader({ width: 2 ** 31 - 1, height: 1 }), label: '2^31-1 x 1' };
    case 6: {
      const full = buildHeader({ width: 7, height: 7 });
      return { header: full.slice(0, Math.floor(rng() * 33)), label: 'truncated' };
    }
    case 7:
      return {
        header: buildHeader({ width: 7, height: 7, signatureByte: { at: Math.floor(rng() * 8), value: 0x00 } }),
        label: 'bad signature',
      };
    case 8:
      return { header: buildHeader({ width: 7, height: 7, flipCrc: true }), label: 'crc' };
    case 9:
      return { header: buildHeader({ width: 7, height: 7, bitDepth: 16, colorType: 3 }), label: '16-bit palette' };
    case 10:
      return { header: buildHeader({ width: 7, height: 7, interlace: 2 }), label: 'interlace 2' };
    case 11:
      return { header: buildHeader({ width: 7, height: 7, compression: 1 }), label: 'compression 1' };
    case 12:
      return { header: buildHeader({ width: 7, height: 7, chunkLength: 12 }), label: 'chunk length 12' };
    case 13:
      return { header: buildHeader({ width: 7, height: 7, chunkType: [0x49, 0x48, 0x44, 0x58] }), label: 'IHDX' };
    case 14:
      return { header: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array<number>(29).fill(0)]), label: 'jpeg' };
    default:
      return { header: new Uint8Array(0), label: 'empty' };
  }
}

function runSequence(seed: number, stats: Stats): void {
  const rng = mulberry32(seed);
  const budget = 4 * (500 + Math.floor(rng() * 6000));
  const world = new World(budget, stats, `seed ${seed}`);
  const steps = 25 + Math.floor(rng() * 50);
  for (let step = 0; step < steps; step += 1) {
    const r = rng();
    if (r < 0.3) {
      const generated = genHeader(rng, world);
      const { header, label } = generated;
      const peak = generated.peak ?? (rng() < 0.7 ? 0 : 4 * Math.floor(rng() * 300));
      const limits =
        rng() < 0.12
          ? {
              ...(rng() < 0.5 ? { w: 1 + Math.floor(rng() * 40) } : {}),
              ...(rng() < 0.5 ? { h: 1 + Math.floor(rng() * 40) } : {}),
              ...(rng() < 0.5 ? { bytes: 4 * Math.floor(rng() * 5000) } : {}),
            }
          : undefined;
      world.openOne(header, peak, limits, `step ${step} ${label}`);
    } else if (r < 0.55) {
      if (world.opens.length === 0) continue;
      // Prefer a decode that is still pending so successful adoptions, shared holders and releases are common.
      const pendingIndexes = world.opens.flatMap((x, i) => (x.o.status === 'pending' ? [i] : []));
      const index =
        pendingIndexes.length > 0 && rng() < 0.8
          ? pendingIndexes[Math.floor(rng() * pendingIndexes.length)]
          : Math.floor(rng() * world.opens.length);
      const sizeR = rng();
      const sizeMode = sizeR < 0.72 ? 'match' : sizeR < 0.86 ? 'mismatch' : 'swapped';
      const identMode = rng() < 0.5 ? 'shared' : 'fresh';
      const genMode = rng() < 0.2 ? 'captured' : 'none';
      // captured-generation mode is only modelled for docA (see staleFor)
      const doc = genMode === 'captured' ? 'docA' : DOCS[Math.floor(rng() * DOCS.length)];
      world.adopt(index, doc, sizeMode, identMode, genMode, rng);
    } else if (r < 0.62) {
      if (world.opens.length) world.fail(Math.floor(rng() * world.opens.length));
    } else if (r < 0.7) {
      if (world.opens.length) world.cancel(Math.floor(rng() * world.opens.length));
    } else if (r < 0.78) {
      if (world.opens.length) world.settle(Math.floor(rng() * world.opens.length));
    } else if (r < 0.9) {
      world.dispose(DOCS[Math.floor(rng() * DOCS.length)]);
    } else if (r < 0.97) {
      world.register(DOCS[Math.floor(rng() * DOCS.length)], rng() < 0.4);
    } else {
      if (rng() < 0.25) world.shutdown();
    }
  }
  world.finish();
}

describe('PEWORK-628 sequence model (independent oracle)', () => {
  it('2500 seeded open / adopt / fail / cancel / dispose sequences keep the ledger exact and return it to zero', () => {
    const stats: Stats = {};
    for (let seed = 1; seed <= 2500; seed += 1) runSequence(seed, stats);
    // Coverage tripwire: every path the card names was actually exercised.
    for (const key of [
      'grant',
      'grant:exact-fit',
      'refuse:budget',
      'refuse:budget-by-one',
      'refuse:incomplete',
      'refuse:unsupported',
      'refuse:invalid',
      'refuse:overflow',
      'adopt:ok',
      'adopt:immediate-release',
      'adopt:immediate-release:stale-generation',
      'adopt:shared-holder',
      'adopt:size-mismatch',
      'adopt:refused-cancelled',
      'cancel',
      'settle',
      'fail',
      'dispose',
      'dispose:repeat',
      'dispose:partial-failure',
      'close:charge-held',
      'shutdown',
    ]) {
      expect(stats[key] ?? 0, `coverage of ${key}`).toBeGreaterThan(0);
    }
    process.stdout.write(`SEQUENCE-MODEL-STATS ${JSON.stringify(stats)}\n`);
  });

  it('the race: concurrent reserveFileOpen calls replay exactly against the oracle in settle order', async () => {
    const stats: Stats = {};
    for (let seed = 1; seed <= 300; seed += 1) {
      const rng = mulberry32(seed * 7919);
      const budget = 4 * (200 + Math.floor(rng() * 3000));
      const ledger = new WorkspaceMemoryLedger(budget);
      const count = 2 + Math.floor(rng() * 4);
      const sizes: Array<{ w: number; h: number }> = [];
      for (let i = 0; i < count; i += 1) sizes.push({ w: 1 + Math.floor(rng() * 40), h: 1 + Math.floor(rng() * 40) });
      const files = sizes.map(({ w, h }, i) => {
        const bytes = new Uint8Array(33 + 64 * (i + 1));
        bytes.set(buildHeader({ width: w, height: h }));
        return new File([bytes], `f${i}.png`, { type: 'image/png' });
      });
      const settled: number[] = [];
      const results = files.map((file, i) =>
        reserveFileOpen(file, ledger).then((r) => {
          settled.push(i);
          return r;
        })
      );
      const resolved = await Promise.all(results);
      let committed = 0;
      for (const i of settled) {
        const need = sizes[i].w * sizes[i].h * 4;
        if (need <= budget - committed) {
          expect(resolved[i].ok, `seed ${seed} open ${i}`).toBe(true);
          committed += need;
          bump(stats, 'race:grant');
        } else {
          expect(resolved[i], `seed ${seed} open ${i}`).toMatchObject({
            ok: false,
            reason: 'over-budget',
            needed: need,
            available: budget - committed,
          });
          bump(stats, 'race:refuse');
        }
      }
      expect(ledger.snapshot().unmaterializedBytes).toBe(committed);
      expect(committed).toBeLessThanOrEqual(budget);
      ledger.assertConsistent();
      // settle everything: the ledger returns to zero
      for (const r of resolved) if (r.ok) r.pending.fail();
      expect(ledger.snapshot()).toMatchObject({
        unmaterializedBytes: 0,
        headroomBytes: 0,
        availableBytes: budget,
        openReservations: 0,
      });
    }
    expect(stats['race:grant']).toBeGreaterThan(0);
    expect(stats['race:refuse']).toBeGreaterThan(0);
    process.stdout.write(`RACE-STATS ${JSON.stringify(stats)}\n`);
  });
});
