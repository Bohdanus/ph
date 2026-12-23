import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveExportMemory, setExportMemoryPolicy, type ExportMemoryPolicy } from '../export-memory-gate.ts';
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
