// Reviewer tests for PEWORK-628 S1/S3 gaps found by mutation. Every test passes at HEAD (8e48be410).
// Goes at src/contexts/__tests__/open-admission-gaps.test.ts (one file; it imports from both layers).
// No wall clock, no `any`, no enums, no parameter properties.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MAX_LEDGER_BYTES, WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { admitPngOpen, type OpenGrant } from '../../engine/memory/open-admission.ts';
import { reserveForHolder } from '../../engine/memory/workspace-holder-lease.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { openRefusalMessage, reserveFileOpen } from '../open-admission-gate.ts';
import { createOpenTicket } from '../open-ticket.ts';

function pngHeader(width: number, height: number, bitDepth = 8, colorType = 6, interlace = 0): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(33);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(out.buffer);
  view.setUint32(8, 13);
  out.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  out[24] = bitDepth;
  out[25] = colorType;
  out[28] = interlace;
  let crc = 0xffffffff;
  for (let i = 12; i < 29; i += 1) {
    crc ^= out[i];
    for (let b = 0; b < 8; b += 1) crc = (crc & 1) === 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  view.setUint32(29, (crc ^ 0xffffffff) >>> 0);
  return out;
}

function fakeBitmap(width: number, height: number): ImageBitmap {
  return { width, height, close: () => undefined } as unknown as ImageBitmap;
}

const BYTES = 10 * 10 * 4;

function ticketSetup() {
  const ledger = new WorkspaceMemoryLedger(10_000);
  const registry = new AssetRegistry();
  const open = () => {
    const reserved = reserveForHolder(ledger, BYTES, 0);
    if (!reserved.ok) throw new Error('reserve refused');
    return createOpenTicket(reserved.pending, registry);
  };
  return { ledger, registry, open };
}

afterEach(() => {
  setExportMemoryPolicy(null);
});

describe('PEWORK-628 S1 admission: boundaries in the real units', () => {
  it('a refusal for budget carries the header size, and a grant for exact fit with peak is exact', () => {
    // Kills: dropping `width, height` from the over-budget refusal.
    const ledger = new WorkspaceMemoryLedger(64 * 32 * 4 - 1);
    expect(admitPngOpen(pngHeader(64, 32), ledger)).toMatchObject({
      ok: false,
      reason: 'over-budget',
      width: 64,
      height: 32,
      needed: 8192,
      available: 8191,
    });
  });

  it('one byte over by the PEAK alone is refused; exactly equal with the peak is admitted', () => {
    const final = 8 * 8 * 4;
    const peak = 100;
    const exact = new WorkspaceMemoryLedger(final + peak);
    expect(admitPngOpen(pngHeader(8, 8), exact, { peakExtraBytes: peak }).ok).toBe(true);
    expect(exact.snapshot().availableBytes).toBe(0);
    const under = new WorkspaceMemoryLedger(final + peak - 1);
    const before = under.snapshot();
    expect(admitPngOpen(pngHeader(8, 8), under, { peakExtraBytes: peak })).toMatchObject({
      ok: false,
      reason: 'over-budget',
      needed: final + peak,
      available: final + peak - 1,
    });
    expect(under.snapshot()).toEqual(before);
  });

  it('a header that would wrap 32-bit arithmetic is refused with the exact 64-bit need, not admitted as small', () => {
    // (2^30 + 1) x 1 x 4 = 4294967300 wraps to 4 in int32/uint32 arithmetic.
    const ledger = new WorkspaceMemoryLedger(16);
    const before = ledger.snapshot();
    expect(admitPngOpen(pngHeader(2 ** 30 + 1, 1), ledger)).toMatchObject({
      ok: false,
      reason: 'over-budget',
      needed: 4294967300,
      available: 16,
    });
    // 65537 x 65537 pixels: the low 32 bits of the pixel count are 131073.
    expect(admitPngOpen(pngHeader(65537, 65537), new WorkspaceMemoryLedger(1 << 20))).toMatchObject({
      ok: false,
      reason: 'over-budget',
      needed: 65537 * 65537 * 4,
    });
    expect(ledger.snapshot()).toEqual(before);
  });

  it('near 2^32 and 2^31 a header is invalid, near 2^53 bytes it is the last size that can be admitted', () => {
    const big = new WorkspaceMemoryLedger(MAX_LEDGER_BYTES);
    const before = big.snapshot();
    for (const w of [2 ** 31, 2 ** 32 - 1]) {
      expect(admitPngOpen(pngHeader(w, 1), big)).toMatchObject({ ok: false, reason: 'invalid-header' });
    }
    // 2147483647 x 1048576 x 4 = 9007199250546688 <= 2^53 - 1: representable, so it is a real, admitted request.
    const grant = admitPngOpen(pngHeader(2 ** 31 - 1, 1048576), big);
    expect(grant).toMatchObject({ ok: true, finalBytes: 9007199250546688 });
    expect(big.snapshot().availableBytes).toBe(MAX_LEDGER_BYTES - 9007199250546688);
    (grant as OpenGrant).pending.fail();
    expect(big.snapshot()).toEqual(before);
    // One more row is not a safe integer: refused as too large, never as damaged, and never reserved.
    expect(admitPngOpen(pngHeader(2 ** 31 - 1, 1048577), big)).toMatchObject({
      ok: false,
      reason: 'over-budget',
      detail: 'rgba8-overflow',
    });
    expect(big.snapshot()).toEqual(before);
  });

  it('interlaced and 16-bit headers reserve the same RGBA8 raster as a plain one, and non-RGBA colour types too', () => {
    // Characterization: the grant is width x height x 4 whatever the IHDR depth, colour type or interlace say.
    for (const [depth, colour, interlace] of [
      [8, 6, 0],
      [8, 6, 1],
      [16, 6, 0],
      [16, 2, 1],
      [1, 0, 0],
      [8, 3, 0],
    ] as const) {
      const ledger = new WorkspaceMemoryLedger(10 * 10 * 4);
      const grant = admitPngOpen(pngHeader(10, 10, depth, colour, interlace), ledger);
      expect(grant, `${depth}/${colour}/${interlace}`).toMatchObject({ ok: true, finalBytes: 400 });
      expect(ledger.snapshot().availableBytes).toBe(0);
    }
  });
});

describe('PEWORK-628 S1 file adapter: files that are not what their name says', () => {
  it('a JPEG, an empty file and a short file named .png are refused without touching the ledger', async () => {
    const ledger = new WorkspaceMemoryLedger(1 << 20);
    const before = ledger.snapshot();
    const jpeg = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array<number>(64).fill(0)])], 'photo.png', {
      type: 'image/png',
    });
    expect(await reserveFileOpen(jpeg, ledger)).toMatchObject({ ok: false, reason: 'unsupported-format' });
    expect(await reserveFileOpen(new File([], 'empty.png', { type: 'image/png' }), ledger)).toMatchObject({
      ok: false,
      reason: 'incomplete',
    });
    expect(await reserveFileOpen(new File([pngHeader(5, 5).slice(0, 32)], 'cut.png'), ledger)).toMatchObject({
      ok: false,
      reason: 'incomplete',
    });
    expect(ledger.snapshot()).toEqual(before);
  });

  it('a 33-byte file is exactly enough, and a header with no image data behind it still reserves until failed', async () => {
    const ledger = new WorkspaceMemoryLedger(5 * 5 * 4);
    const result = await reserveFileOpen(new File([pngHeader(5, 5)], 'header-only.png'), ledger);
    expect(result).toMatchObject({ ok: true, finalBytes: 100 });
    expect(ledger.snapshot().openReservations).toBe(1);
    // The decode of this file will fail later; only the caller's fail() gives the bytes back.
    (result as OpenGrant).pending.fail();
    expect(ledger.snapshot().openReservations).toBe(0);
    expect(ledger.snapshot().availableBytes).toBe(100);
  });
});

describe('PEWORK-628 S1 refusal wording', () => {
  it('pins which wording belongs to which reason, and the byte figures in the budget message', () => {
    // Kills swapped width/height wording, a broken formatBytes boundary, a dropped overflow branch.
    const wording = (reason: Parameters<typeof openRefusalMessage>[0]['reason']) =>
      openRefusalMessage({ ok: false, reason }, 'x.png');
    expect(wording('over-width')).toMatch(/wider/);
    expect(wording('over-height')).toMatch(/taller/);
    expect(wording('incomplete')).toMatch(/too short/);
    expect(wording('unsupported-format')).toMatch(/not a PNG/);
    expect(wording('invalid-header')).toMatch(/damaged/);
    expect(wording('invalid-size')).toMatch(/dimensions/);
    expect(wording('size-mismatch')).toMatch(/does not match/);
    const overflow = openRefusalMessage({ ok: false, reason: 'over-budget', detail: 'rgba8-overflow' }, 'x.png');
    expect(overflow).toMatch(/too large/);
    expect(overflow).not.toMatch(/temporary/);
    const mib = 1024 * 1024;
    const small = openRefusalMessage({ ok: false, reason: 'over-budget', needed: 16384, available: 100 }, 'x.png');
    expect(small).toContain('It needs 16384 bytes and 100 bytes is free.');
    const exactlyOneMiB = openRefusalMessage(
      { ok: false, reason: 'over-budget', needed: mib, available: mib - 1 },
      'x.png'
    );
    expect(exactlyOneMiB).toContain('It needs 1.0 MiB and 1048575 bytes is free.');
    const none = openRefusalMessage({ ok: false, reason: 'over-budget' }, 'x.png');
    expect(none).toContain('It needs more memory than is free.');
  });
});

describe('PEWORK-628 S3 open ticket: gaps', () => {
  it('a decoded bitmap SMALLER than the header claimed is refused too, and the reservation is held until the caller fails it', () => {
    // Kills `decodedBytes !== finalBytes` weakened to `>`: a smaller decode would otherwise be charged the larger size.
    const { ledger, registry, open } = ticketSetup();
    const ticket = open();
    const result = ticket.adopt('doc', fakeBitmap(5, 5), 5, 5);
    expect(result).toMatchObject({ ok: false, code: 'size-mismatch', needed: 100, available: BYTES });
    expect(ticket.state).toBe('pending');
    expect(ledger.snapshot()).toMatchObject({ openReservations: 1, availableBytes: 10_000 - BYTES });
    ticket.fail();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0, availableBytes: 10_000 });
    registry.disposeDocument('doc');
    expect(ledger.snapshot().availableBytes).toBe(10_000);
  });

  it('fail() after cancel() gives the cancelled bytes back at once, then decodeSettled is a no-op', () => {
    // Kills dropping `|| pending.state === "cancelled"` from fail().
    const { ledger, open } = ticketSetup();
    const ticket = open();
    ticket.cancel();
    expect(ledger.snapshot().cancelledBytes).toBe(BYTES);
    ticket.fail();
    expect(ticket.state).toBe('failed');
    expect(ledger.snapshot()).toMatchObject({ cancelledBytes: 0, openReservations: 0, availableBytes: 10_000 });
    expect(() => ticket.decodeSettled()).not.toThrow();
    expect(ledger.snapshot().availableBytes).toBe(10_000);
  });

  it('adopt on a drained ticket says cancelled, adopt on a failed ticket says settled', () => {
    // Kills dropping `|| current === "drained"` (which would answer settled).
    const { open } = ticketSetup();
    const drained = open();
    drained.cancel();
    drained.decodeSettled();
    expect(drained.state).toBe('drained');
    expect(drained.adopt('doc', fakeBitmap(10, 10), 10, 10)).toMatchObject({ ok: false, code: 'cancelled' });
    const failed = open();
    failed.fail();
    expect(failed.adopt('doc', fakeBitmap(10, 10), 10, 10)).toMatchObject({ ok: false, code: 'settled' });
  });

  it('a late completion after cancel is refused WITHOUT charging, and the cancelled bytes stay held until settled', () => {
    const { ledger, registry, open } = ticketSetup();
    const ticket = open();
    ticket.cancel();
    expect(ticket.adopt('doc', fakeBitmap(10, 10), 10, 10)).toMatchObject({ ok: false, code: 'cancelled' });
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, liveAllocations: 0, cancelledBytes: BYTES });
    registry.disposeDocument('doc');
    expect(ledger.snapshot().cancelledBytes).toBe(BYTES);
    ticket.decodeSettled();
    expect(ledger.snapshot()).toMatchObject({ cancelledBytes: 0, availableBytes: 10_000 });
  });

  it('two tickets adopted into one document are both released by one dispose, once each', () => {
    // The same file opened twice into one document id: two decodes, two identities, two charges.
    const { ledger, registry, open } = ticketSetup();
    expect(open().adopt('doc', fakeBitmap(10, 10), 10, 10).ok).toBe(true);
    expect(open().adopt('doc', fakeBitmap(10, 10), 10, 10).ok).toBe(true);
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 2 * BYTES, liveAllocations: 2 });
    registry.disposeDocument('doc');
    registry.disposeDocument('doc');
    registry.shutdown();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, liveAllocations: 0, availableBytes: 10_000 });
    ledger.assertConsistent();
  });

  it('a disposal whose asset close throws holds the open charge until the close is confirmed (PEWORK-1664)', () => {
    const { ledger, registry, open } = ticketSetup();
    let closeFails = true;
    registry.registerBaseline(
      'doc',
      {
        width: 1,
        height: 1,
        close: () => {
          if (closeFails) throw new Error('close failed');
        },
      } as unknown as ImageBitmap,
      { ownership: 'adopt' }
    );
    expect(open().adopt('doc', fakeBitmap(10, 10), 10, 10).ok).toBe(true);
    expect(() => registry.disposeDocument('doc')).toThrow('close failed');
    // The registry cannot tell which of the document's charges pays for which bitmap, so all of them wait.
    expect(ledger.snapshot()).toMatchObject({ liveBytes: BYTES, liveAllocations: 1 });
    expect(registry.releaseFailures).toEqual([expect.objectContaining({ documentId: 'doc' })]);

    closeFails = false;
    expect(registry.retryFailedRetirements()).toBe(0);
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, liveAllocations: 0, availableBytes: 10_000 });
  });
});

describe('PEWORK-628 S1 file adapter: options reach the gate, and a late call on a settled ticket never throws', () => {
  it('reserveFileOpen forwards peakExtraBytes and limits to admitPngOpen', async () => {
    // Kills dropping `options` from the admitPngOpen call in reserveFileOpen.
    const ledger = new WorkspaceMemoryLedger(10_000);
    const file = new File([pngHeader(8, 8)], 'a.png');
    const grant = await reserveFileOpen(file, ledger, { peakExtraBytes: 500 });
    expect(grant).toMatchObject({ ok: true, finalBytes: 256, peakExtraBytes: 500 });
    expect(ledger.snapshot()).toMatchObject({ unmaterializedBytes: 256, headroomBytes: 500 });
    expect(await reserveFileOpen(file, ledger, { limits: { maxWidth: 7 } })).toMatchObject({
      ok: false,
      reason: 'over-width',
      width: 8,
      limit: 7,
    });
    expect(ledger.snapshot().openReservations).toBe(1);
  });

  it('adopt with a WRONG size on a ticket that already settled is a typed refusal, never a throw', () => {
    // Kills removing the `current !== "pending"` guard: the size check would then call fail() on a failed reservation.
    const { ledger, open } = ticketSetup();
    const failed = open();
    failed.fail();
    expect(() => failed.adopt('doc', fakeBitmap(20, 20), 20, 20)).not.toThrow();
    expect(failed.adopt('doc', fakeBitmap(20, 20), 20, 20)).toMatchObject({ ok: false, code: 'settled' });
    const adopted = open();
    expect(adopted.adopt('doc', fakeBitmap(10, 10), 10, 10).ok).toBe(true);
    expect(() => adopted.adopt('doc', fakeBitmap(20, 20), 20, 20)).not.toThrow();
    expect(adopted.adopt('doc', fakeBitmap(20, 20), 20, 20)).toMatchObject({ ok: false, code: 'settled' });
    expect(adopted.state).toBe('adopted');
    expect(ledger.snapshot().liveBytes).toBe(BYTES);
  });
});

describe('PEWORK-628 S3 registry: attach after shutdown', () => {
  it('a release attached after shutdown, for a document the registry never saw, runs at once', () => {
    // Kills dropping `this.shutdownComplete ||` from attachDocumentRelease: shutdown disposes only the documents it
    // knows, so without that guard a late attach for an unknown id would wait for a dispose that never comes.
    const registry = new AssetRegistry();
    registry.shutdown();
    const release = vi.fn();
    registry.attachDocumentRelease('never-seen', release);
    expect(release).toHaveBeenCalledTimes(1);
    registry.disposeDocument('never-seen');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('a ticket adopted after shutdown gives its charge back at once', () => {
    const { ledger, registry, open } = ticketSetup();
    registry.shutdown();
    const ticket = open();
    expect(ticket.adopt('late-doc', fakeBitmap(10, 10), 10, 10).ok).toBe(true);
    expect(ticket.state).toBe('released');
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, liveAllocations: 0, availableBytes: 10_000 });
  });
});

describe('PEWORK-628 S3 registry: failure list bound', () => {
  it('keeps exactly the 32 most recent release failures', () => {
    // Kills `> MAX_RELEASE_FAILURES` -> `>=` (31 kept) and a larger bound (33 kept).
    const registry = new AssetRegistry();
    registry.disposeDocument('doc');
    for (let i = 0; i < 40; i += 1) {
      registry.attachDocumentRelease('doc', () => {
        throw new Error(`f${i}`);
      });
    }
    const messages = registry.releaseFailures.map((f) => (f.error as Error).message);
    expect(messages).toHaveLength(32);
    expect(messages[0]).toBe('f8');
    expect(messages[31]).toBe('f39');
  });

  it('releaseFailures returns a copy, so a caller cannot rewrite the recorded failures', () => {
    const registry = new AssetRegistry();
    registry.disposeDocument('doc');
    registry.attachDocumentRelease('doc', () => {
      throw new Error('once');
    });
    const view = registry.releaseFailures as unknown as unknown[];
    view.length = 0;
    expect(registry.releaseFailures).toHaveLength(1);
  });
});

describe('PEWORK-628 S3 characterization: expectedGeneration is a "nothing happened to this document id" token', () => {
  it('a second baseline registered for a LIVE document makes an earlier generation stale, so the charge is released at once', () => {
    // Characterization of the contract as coded, not a verdict: getDocumentGeneration also advances when a new
    // baseline asset is registered, not only on dispose. A route that reads the generation, registers one more asset
    // for the same document, and only then adopts with the earlier number sees `released` while the document is live.
    // S2 must read the generation AFTER the last registerBaseline and immediately before adopt.
    const { ledger, registry, open } = ticketSetup();
    registry.registerBaseline('doc', fakeBitmap(1, 1), { ownership: 'adopt' });
    const seen = registry.getDocumentGeneration('doc');
    registry.registerBaseline('doc', fakeBitmap(2, 2), { ownership: 'adopt' });
    expect(registry.getDocumentGeneration('doc')).toBeGreaterThan(seen);
    const ticket = open();
    expect(ticket.adopt('doc', fakeBitmap(10, 10), 10, 10, seen).ok).toBe(true);
    expect(ticket.state).toBe('released');
    expect(ledger.snapshot().liveBytes).toBe(0);
    // With the generation read after the last registration the charge is held until dispose.
    const current = open();
    expect(current.adopt('doc', fakeBitmap(10, 10), 10, 10, registry.getDocumentGeneration('doc')).ok).toBe(true);
    expect(current.state).toBe('adopted');
    expect(ledger.snapshot().liveBytes).toBe(BYTES);
    registry.disposeDocument('doc');
    expect(ledger.snapshot().liveBytes).toBe(0);
  });
});

describe('header admission with producer-owned scratch (PEWORK-1415)', () => {
  it('header admission grants both parts in one synchronous step, or neither', () => {
    const ledger = new WorkspaceMemoryLedger(100);
    const refused = admitPngOpen(pngHeader(5, 1), ledger, { scratchBytes: 81 });
    expect(refused).toMatchObject({ ok: false, reason: 'over-budget', needed: 101, available: 100 });
    expect(ledger.snapshot().openReservations).toBe(0);
    const grant = admitPngOpen(pngHeader(5, 1), ledger, { scratchBytes: 70, peakExtraBytes: 10 });
    if (!grant.ok) throw new Error('expected the exact fit to be admitted');
    expect(ledger.snapshot().availableBytes).toBe(0);
    expect(createOpenTicket(grant.pending, new AssetRegistry()).adopt('b', fakeBitmap(5, 1), 5, 1).ok).toBe(true);
    expect(ledger.snapshot().availableBytes).toBe(10);
    grant.scratch?.drained();
    expect(ledger.snapshot().availableBytes).toBe(80);
    expect(() => admitPngOpen(pngHeader(5, 1), ledger, { scratchBytes: 1.5 })).toThrow(RangeError);
    expect(admitPngOpen(pngHeader(5, 1), ledger)).not.toHaveProperty('scratch');
  });
});
