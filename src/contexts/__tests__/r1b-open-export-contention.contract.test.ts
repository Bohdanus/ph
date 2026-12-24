import { afterEach, describe, expect, it, vi } from 'vitest';

import { Reservation, WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { acquireHolder, reserveForHolder } from '../../engine/memory/workspace-holder-lease.ts';
import {
  getExportMemoryPolicy,
  reserveExportMemory,
  setExportMemoryPolicy,
  type ExportMemoryPolicy,
} from '../export-memory-gate.ts';
import { getWorkspaceLedger, reserveFileOpen } from '../open-admission-gate.ts';

const RGBA_4_BY_4 = 4 * 4 * 4;

/** A CRC-correct PNG signature and IHDR for a 4 x 4 RGBA8 image. */
function pngHeader(width = 4, height = 4): Uint8Array {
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
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) === 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  view.setUint32(29, (crc ^ 0xffffffff) >>> 0);
  return out;
}

function pngFile(): File {
  const header = pngHeader();
  const blobBytes = new ArrayBuffer(header.byteLength);
  new Uint8Array(blobBytes).set(header);
  return new File([blobBytes], 'photo-b.png', { type: 'image/png' });
}

function configureLedger(budgetBytes: number): {
  ledger: WorkspaceMemoryLedger;
  policy: ExportMemoryPolicy;
  openLedger: WorkspaceMemoryLedger;
} {
  const ledger = new WorkspaceMemoryLedger(budgetBytes);
  const policy: ExportMemoryPolicy = {
    ledger,
    canvasCopies: 1,
    encoderCopies: 0,
    qualified: true,
  };
  setExportMemoryPolicy(policy);
  const openLedger = getWorkspaceLedger();
  if (!openLedger) throw new Error('the qualified export policy must expose its shared workspace ledger');
  return { ledger, policy, openLedger };
}

afterEach(() => {
  setExportMemoryPolicy(null);
  vi.restoreAllMocks();
});

describe('R1B scalar open/export contention contract', () => {
  it('shares one ledger: an open leaves exactly 63 bytes at a 127-byte budget, while 128 bytes admits both', async () => {
    const short = configureLedger(2 * RGBA_4_BY_4 - 1);
    expect(short.openLedger).toBe(short.ledger);
    const openA = await reserveFileOpen(pngFile(), short.openLedger);
    expect(openA).toMatchObject({ ok: true, finalBytes: RGBA_4_BY_4 });
    if (!openA.ok) throw new Error('expected the first 64-byte open to fit');

    expect(() => reserveExportMemory(short.policy, 4, 4)).toThrow(
      expect.objectContaining({ reason: 'over-budget', needed: RGBA_4_BY_4, available: RGBA_4_BY_4 - 1 })
    );
    expect(short.ledger.snapshot()).toMatchObject({
      unmaterializedBytes: RGBA_4_BY_4,
      headroomBytes: 0,
      availableBytes: 63,
    });
    openA.pending.fail();
    short.ledger.assertConsistent();

    const exact = configureLedger(2 * RGBA_4_BY_4);
    expect(exact.openLedger).toBe(exact.ledger);
    const open = await reserveFileOpen(pngFile(), exact.openLedger);
    expect(open.ok).toBe(true);
    if (!open.ok) throw new Error('expected the first 64-byte open to fit');
    const exportLease = reserveExportMemory(exact.policy, 4, 4);
    const materializedA = open.pending.acquire({ photo: 'A' });
    expect(materializedA.ok).toBe(true);
    if (!materializedA.ok) throw new Error('expected photo A to materialize');

    expect(exact.ledger.snapshot()).toMatchObject({
      liveBytes: RGBA_4_BY_4,
      headroomBytes: RGBA_4_BY_4,
      availableBytes: 0,
    });
    exportLease.release();
    expect(exact.ledger.snapshot()).toMatchObject({
      liveBytes: RGBA_4_BY_4,
      headroomBytes: 0,
      availableBytes: RGBA_4_BY_4,
    });
    materializedA.lease.release();
    exact.ledger.assertConsistent();
    expect(exact.ledger.snapshot()).toMatchObject({ liveBytes: 0, availableBytes: 2 * RGBA_4_BY_4 });
  });

  it('keeps a cancelled export charged until release drains it, then admits the blocked photo', async () => {
    const { ledger, policy, openLedger } = configureLedger(2 * RGBA_4_BY_4 - 1);
    const exportLease = reserveExportMemory(policy, 4, 4);
    exportLease.cancel();

    expect(exportLease.bytes).toBe(RGBA_4_BY_4);
    expect(ledger.snapshot()).toMatchObject({ cancelledBytes: RGBA_4_BY_4, availableBytes: 63, openReservations: 1 });
    expect(await reserveFileOpen(pngFile(), openLedger)).toMatchObject({
      ok: false,
      reason: 'over-budget',
      needed: RGBA_4_BY_4,
      available: 63,
    });
    expect(ledger.snapshot()).toMatchObject({ cancelledBytes: RGBA_4_BY_4, availableBytes: 63, openReservations: 1 });

    exportLease.release();
    expect(ledger.snapshot()).toMatchObject({ cancelledBytes: 0, availableBytes: 127, openReservations: 0 });
    const admitted = await reserveFileOpen(pngFile(), openLedger);
    expect(admitted.ok).toBe(true);
    if (admitted.ok) admitted.pending.fail();
    ledger.assertConsistent();
  });

  it('lets photo B materialize beside a held export and preserves B after the export drains', async () => {
    const { ledger, policy, openLedger } = configureLedger(2 * RGBA_4_BY_4);
    const exportA = reserveExportMemory(policy, 4, 4);
    const openB = await reserveFileOpen(pngFile(), openLedger);
    expect(openB.ok).toBe(true);
    if (!openB.ok) throw new Error('expected photo B to fit beside export A');

    const materializedB = openB.pending.acquire({ photo: 'B' });
    expect(materializedB.ok).toBe(true);
    if (!materializedB.ok) throw new Error('expected photo B to materialize');
    expect(ledger.snapshot()).toMatchObject({ liveBytes: RGBA_4_BY_4, headroomBytes: RGBA_4_BY_4, availableBytes: 0 });

    exportA.release();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: RGBA_4_BY_4, headroomBytes: 0, availableBytes: RGBA_4_BY_4 });
    const openC = await reserveFileOpen(pngFile(), openLedger);
    expect(openC.ok).toBe(true);
    if (openC.ok) openC.pending.fail();
    materializedB.lease.release();
    ledger.assertConsistent();
  });

  it('reserves an open after its header resolves against the export already holding the shared budget', async () => {
    const { ledger, policy, openLedger } = configureLedger(2 * RGBA_4_BY_4 - 1);
    const file = pngFile();
    let resolveHeader!: (buffer: ArrayBuffer) => void;
    const headerRead = new Promise<ArrayBuffer>((resolve) => {
      resolveHeader = resolve;
    });
    vi.spyOn(file, 'slice').mockReturnValue({ arrayBuffer: () => headerRead } as unknown as Blob);

    const opening = reserveFileOpen(file, openLedger);
    const exportLease = reserveExportMemory(policy, 4, 4);
    resolveHeader(pngHeader().buffer as ArrayBuffer);
    await expect(opening).resolves.toMatchObject({
      ok: false,
      reason: 'over-budget',
      needed: RGBA_4_BY_4,
      available: 63,
    });
    expect(ledger.snapshot()).toMatchObject({ unmaterializedBytes: 0, headroomBytes: RGBA_4_BY_4, availableBytes: 63 });

    exportLease.release();
    ledger.assertConsistent();
    expect(ledger.snapshot()).toMatchObject({ openReservations: 0, availableBytes: 127 });
  });
});

/** PEWORK-1416: one ledger and one measured profile for as long as anything is charged to them. */
describe('workspace memory authority stays in one piece', () => {
  const profile = (ledger: WorkspaceMemoryLedger): ExportMemoryPolicy => ({
    ledger,
    canvasCopies: 1,
    encoderCopies: 0,
    qualified: true,
  });
  const replacement = () => profile(new WorkspaceMemoryLedger(100));
  const IN_USE = /still in use/;

  /** Every way a caller could move the workspace to another authority is refused, and the first one still decides. */
  function expectPinned(ledger: WorkspaceMemoryLedger) {
    const before = ledger.snapshot();
    expect(() => setExportMemoryPolicy(replacement())).toThrow(IN_USE);
    expect(() => setExportMemoryPolicy({ ...profile(ledger), encoderCopies: 3 })).toThrow(IN_USE);
    expect(() => setExportMemoryPolicy(null)).toThrow(IN_USE);
    expect(getWorkspaceLedger()).toBe(ledger);
    expect(ledger.snapshot()).toEqual(before);
  }

  it('refuses a swap while a photo is retained: another 70 is refused and the exact 30 still fits', () => {
    const { ledger } = configureLedger(100);
    const a = acquireHolder(ledger, 'A', 70);
    if (!a.ok) throw new Error('expected A to fit');
    expectPinned(ledger);
    const workspace = getWorkspaceLedger()!;
    expect(reserveForHolder(workspace, 70)).toMatchObject({ ok: false, code: 'over-budget', available: 30 });
    const exact = reserveForHolder(workspace, 30);
    expect(exact.ok).toBe(true);
    if (exact.ok) exact.pending.fail();

    a.lease.release();
    const next = replacement();
    setExportMemoryPolicy(next);
    expect(getWorkspaceLedger()).toBe(next.ledger);
    const b = acquireHolder(next.ledger, 'A', 70);
    a.lease.release();
    if (!b.ok) throw new Error('expected B to fit on the new ledger');
    expect(next.ledger.snapshot().liveBytes).toBe(70);
    b.lease.release();
  });

  it('refuses a swap for a pending, a cancelled and a cancelled-then-failed-to-drain decode', () => {
    const { ledger } = configureLedger(100);
    const a = reserveForHolder(ledger, 70);
    if (!a.ok) throw new Error('expected A to fit');
    expectPinned(ledger);
    a.pending.cancel();
    expectPinned(ledger);
    const drain = vi.spyOn(Reservation.prototype, 'drain').mockImplementationOnce(() => {
      throw new Error('unknown release');
    });
    expect(() => a.pending.drain()).toThrow('unknown release');
    drain.mockRestore();
    expectPinned(ledger);
    a.pending.drain();
    setExportMemoryPolicy(null);
    expect(getWorkspaceLedger()).toBeNull();
  });

  it('refuses a swap while an export holds its peak', () => {
    const { ledger } = configureLedger(100);
    const lease = reserveExportMemory(getExportMemoryPolicy()!, 4, 4);
    expectPinned(ledger);
    lease.release();
    setExportMemoryPolicy(replacement());
  });

  it('does not grant an open whose ledger was replaced while its header was being read', async () => {
    const { ledger } = configureLedger(100);
    const opening = reserveFileOpen(pngFile(), ledger);
    setExportMemoryPolicy(replacement());
    await expect(opening).rejects.toThrow(/replaced/);
    expect(ledger.snapshot().openReservations).toBe(0);
  });

  it('ignores edits to the object the caller installed, its nested table included', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const png = { canvasCopies: 2, encoderCopies: 1 };
    const formats: Record<string, typeof png> = { 'image/png': png };
    const mine = { ...profile(ledger), formats };
    setExportMemoryPolicy(mine);
    const installed = getExportMemoryPolicy()!;

    mine.ledger = new WorkspaceMemoryLedger(1000);
    mine.qualified = false;
    mine.canvasCopies = 9;
    png.canvasCopies = 1;
    png.encoderCopies = 0;
    delete formats['image/png'];

    expect(getWorkspaceLedger()).toBe(ledger);
    const lease = reserveExportMemory(installed, 4, 4, { format: 'image/png' });
    expect(lease.bytes).toBe(3 * RGBA_4_BY_4);
    lease.release();
    expect(Object.isFrozen(installed) && Object.isFrozen(installed.formats?.['image/png'])).toBe(true);
  });

  it('an export lease keeps the profile it was admitted under when it grows', () => {
    const ledger = new WorkspaceMemoryLedger(1000);
    const mine = { ...profile(ledger) };
    const lease = reserveExportMemory(mine, 4, 4);
    const other = new WorkspaceMemoryLedger(1000);
    mine.ledger = other;
    mine.canvasCopies = 3;
    lease.ensure(8, 4);
    expect(lease.bytes).toBe(2 * RGBA_4_BY_4);
    expect(ledger.snapshot().headroomBytes).toBe(2 * RGBA_4_BY_4);
    expect(other.snapshot().openReservations).toBe(0);
    lease.release();
  });
});
