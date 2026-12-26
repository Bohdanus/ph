import { describe, expect, it } from 'vitest';

import { MAX_LEDGER_METADATA_UNITS, WorkspaceMemoryLedger } from '../architecture-workspace-memory-ledger.ts';
import { admitPngOpen, type OpenGrant } from '../open-admission.ts';

/** A real, CRC-correct 33-byte PNG header (signature + IHDR) synthesized for the given size. */
function pngHeader(width: number, height: number): Uint8Array {
  const out = new Uint8Array(33);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(out.buffer);
  view.setUint32(8, 13);
  out.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  out[24] = 8;
  out[25] = 6;
  let crc = 0xffffffff;
  for (let i = 12; i < 29; i += 1) {
    crc ^= out[i];
    for (let b = 0; b < 8; b += 1) crc = (crc & 1) === 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  view.setUint32(29, (crc ^ 0xffffffff) >>> 0);
  return out;
}

const IMAGE = 64 * 64 * 4;

describe('admitPngOpen', () => {
  it('admits an exact fit and leaves nothing available', () => {
    const ledger = new WorkspaceMemoryLedger(IMAGE);
    const grant = admitPngOpen(pngHeader(64, 64), ledger);
    expect(grant.ok).toBe(true);
    const g = grant as OpenGrant;
    expect(g.width).toBe(64);
    expect(g.height).toBe(64);
    expect(g.finalBytes).toBe(IMAGE);
    expect(ledger.snapshot().availableBytes).toBe(0);
  });

  it('refuses one byte over budget with numbers and leaves the ledger unchanged', () => {
    const ledger = new WorkspaceMemoryLedger(IMAGE - 1);
    const before = ledger.snapshot();
    const refusal = admitPngOpen(pngHeader(64, 64), ledger);
    expect(refusal).toMatchObject({ ok: false, reason: 'over-budget', needed: 16384, available: 16383 });
    expect(ledger.snapshot()).toEqual(before);
  });

  it('refuses, and does not throw, when the ledger is out of metadata entries though bytes are free', () => {
    const ledger = new WorkspaceMemoryLedger(IMAGE);
    const holders = Array.from({ length: MAX_LEDGER_METADATA_UNITS / 2 }, (_, i) => ledger.adopt(`zero-${i}`, 0));
    const before = ledger.snapshot();
    expect(before.availableBytes).toBe(IMAGE);
    expect(admitPngOpen(pngHeader(64, 64), ledger)).toEqual({
      ok: false,
      reason: 'over-budget',
      detail: 'metadata-limit',
      width: 64,
      height: 64,
    });
    expect(ledger.snapshot()).toEqual(before);
    holders[0].release();
    expect(admitPngOpen(pngHeader(64, 64), ledger)).toMatchObject({ ok: false, detail: 'metadata-limit' }); // 2 of 3 units
    holders[1].release();
    expect(admitPngOpen(pngHeader(64, 64), ledger).ok).toBe(true);
  });

  it('refuses the second of two opens made before either settles', () => {
    const ledger = new WorkspaceMemoryLedger(IMAGE * 1.5);
    const first = admitPngOpen(pngHeader(64, 64), ledger);
    const afterFirst = ledger.snapshot();
    const second = admitPngOpen(pngHeader(64, 64), ledger);
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, reason: 'over-budget' });
    expect(ledger.snapshot()).toEqual(afterFirst);
    expect(afterFirst.availableBytes).toBe(IMAGE * 0.5);
  });

  it('refuses a JPEG header as unsupported without touching the ledger', () => {
    const ledger = new WorkspaceMemoryLedger(IMAGE);
    const before = ledger.snapshot();
    const jpeg = new Uint8Array(33);
    jpeg.set([0xff, 0xd8, 0xff, 0xe0]);
    expect(admitPngOpen(jpeg, ledger)).toMatchObject({ ok: false, reason: 'unsupported-format' });
    expect(ledger.snapshot()).toEqual(before);
  });

  it('refuses a truncated header as incomplete without reserving', () => {
    const ledger = new WorkspaceMemoryLedger(IMAGE);
    const before = ledger.snapshot();
    expect(admitPngOpen(pngHeader(64, 64).slice(0, 20), ledger)).toMatchObject({ ok: false, reason: 'incomplete' });
    expect(ledger.snapshot()).toEqual(before);
  });

  it('refuses a corrupt header as invalid-header without reserving', () => {
    const ledger = new WorkspaceMemoryLedger(IMAGE);
    const before = ledger.snapshot();
    const bad = pngHeader(64, 64);
    bad[30] ^= 0xff;
    expect(admitPngOpen(bad, ledger)).toMatchObject({ ok: false, reason: 'invalid-header', detail: 'crc-mismatch' });
    expect(ledger.snapshot()).toEqual(before);
  });

  it('refuses over a width or height limit without reserving', () => {
    const ledger = new WorkspaceMemoryLedger(IMAGE * 100);
    const before = ledger.snapshot();
    expect(admitPngOpen(pngHeader(64, 64), ledger, { limits: { maxWidth: 63 } })).toMatchObject({
      ok: false,
      reason: 'over-width',
      width: 64,
      limit: 63,
    });
    expect(admitPngOpen(pngHeader(64, 64), ledger, { limits: { maxHeight: 63 } })).toMatchObject({
      ok: false,
      reason: 'over-height',
      height: 64,
      limit: 63,
    });
    expect(admitPngOpen(pngHeader(64, 64), ledger, { limits: { maxWidth: 63 } })).not.toHaveProperty('available');
    expect(ledger.snapshot()).toEqual(before);
  });

  it('reserves the peak extra on top of the final bytes', () => {
    const ledger = new WorkspaceMemoryLedger(IMAGE * 2);
    const grant = admitPngOpen(pngHeader(64, 64), ledger, { peakExtraBytes: IMAGE }) as OpenGrant;
    expect(grant.ok).toBe(true);
    expect(grant.peakExtraBytes).toBe(IMAGE);
    expect(ledger.snapshot().availableBytes).toBe(0);
  });

  it('does not swap width and height on a non-square header', () => {
    const ledger = new WorkspaceMemoryLedger(64 * 32 * 4);
    const grant = admitPngOpen(pngHeader(64, 32), ledger) as OpenGrant;
    expect(grant).toMatchObject({ ok: true, width: 64, height: 32, finalBytes: 64 * 32 * 4 });
    expect(admitPngOpen(pngHeader(64, 32), ledger, { limits: { maxWidth: 63 } })).toMatchObject({
      reason: 'over-width',
      width: 64,
    });
    expect(admitPngOpen(pngHeader(64, 32), ledger, { limits: { maxHeight: 31 } })).toMatchObject({
      reason: 'over-height',
      height: 32,
    });
  });

  it('refuses over a maxRgba8Bytes limit as over-budget with the limit as available', () => {
    const ledger = new WorkspaceMemoryLedger(IMAGE * 10);
    const before = ledger.snapshot();
    expect(admitPngOpen(pngHeader(64, 64), ledger, { limits: { maxRgba8Bytes: IMAGE - 1 } })).toMatchObject({
      ok: false,
      reason: 'over-budget',
      needed: IMAGE,
      available: IMAGE - 1,
    });
    expect(admitPngOpen(pngHeader(64, 64), ledger, { limits: { maxRgba8Bytes: IMAGE } }).ok).toBe(true);
    expect(before.openReservations).toBe(0);
  });

  it('maps a legal but huge header to over-budget, not invalid-header', () => {
    const ledger = new WorkspaceMemoryLedger(IMAGE);
    const before = ledger.snapshot();
    const refusal = admitPngOpen(pngHeader(2 ** 31 - 1, 2 ** 31 - 1), ledger);
    expect(refusal).toMatchObject({ ok: false, reason: 'over-budget', detail: 'rgba8-overflow' });
    expect(ledger.snapshot()).toEqual(before);
  });

  it.each([-1, Number.NaN, 1.5, Number.POSITIVE_INFINITY])('throws for a defective peakExtraBytes %s', (peak) => {
    const ledger = new WorkspaceMemoryLedger(IMAGE);
    const before = ledger.snapshot();
    expect(() => admitPngOpen(pngHeader(64, 64), ledger, { peakExtraBytes: peak })).toThrow(RangeError);
    expect(ledger.snapshot()).toEqual(before);
  });

  it('keeps the bytes held after cancel until drain, then returns them', () => {
    const ledger = new WorkspaceMemoryLedger(IMAGE);
    const before = ledger.snapshot();
    const grant = admitPngOpen(pngHeader(64, 64), ledger) as OpenGrant;
    grant.pending.cancel();
    expect(ledger.snapshot().availableBytes).toBe(0);
    expect(ledger.snapshot().cancelledBytes).toBe(IMAGE);
    grant.pending.drain();
    expect(ledger.snapshot()).toEqual(before);
  });

  it('returns the bytes at once when the pending holder fails', () => {
    const ledger = new WorkspaceMemoryLedger(IMAGE);
    const before = ledger.snapshot();
    const grant = admitPngOpen(pngHeader(64, 64), ledger) as OpenGrant;
    grant.pending.fail();
    expect(ledger.snapshot()).toEqual(before);
  });
});
