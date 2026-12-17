import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { getWorkspaceLedger, openRefusalMessage, reserveFileOpen } from '../open-admission-gate.ts';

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

const pngFile = (): File => {
  const tail = new Uint8Array(1000);
  const bytes = new Uint8Array(33 + tail.length);
  bytes.set(pngHeader(64, 64));
  return new File([bytes], 'a.png', { type: 'image/png' });
};

afterEach(() => {
  setExportMemoryPolicy(null);
  vi.restoreAllMocks();
});

describe('getWorkspaceLedger', () => {
  it('is null without a policy or with an unqualified one, and the ledger with a qualified one', () => {
    expect(getWorkspaceLedger()).toBeNull();
    const ledger = new WorkspaceMemoryLedger(IMAGE);
    setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0 });
    expect(getWorkspaceLedger()).toBeNull();
    setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: false });
    expect(getWorkspaceLedger()).toBeNull();
    setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
    expect(getWorkspaceLedger()).toBe(ledger);
  });
});

describe('reserveFileOpen', () => {
  it('reads only slice(0, 33), once, and holds the reservation when it resolves', async () => {
    const ledger = new WorkspaceMemoryLedger(IMAGE);
    const file = pngFile();
    const slice = vi.spyOn(file, 'slice');
    const whole = vi.spyOn(file, 'arrayBuffer');
    const result = await reserveFileOpen(file, ledger);
    expect(result.ok).toBe(true);
    expect(slice).toHaveBeenCalledTimes(1);
    expect(slice).toHaveBeenCalledWith(0, 33);
    expect(whole).not.toHaveBeenCalled();
    expect(ledger.snapshot().availableBytes).toBe(0);
    expect(ledger.snapshot().openReservations).toBe(1);
  });

  it('refuses a second concurrent open of the same size when only 1.5 images fit', async () => {
    const ledger = new WorkspaceMemoryLedger(IMAGE * 1.5);
    const [a, b] = await Promise.all([reserveFileOpen(pngFile(), ledger), reserveFileOpen(pngFile(), ledger)]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect(ledger.snapshot().openReservations).toBe(1);
  });

  it('never reads the whole file through stream, text or Response', async () => {
    const ledger = new WorkspaceMemoryLedger(IMAGE);
    const file = pngFile();
    const stream = vi.fn(() => {
      throw new Error('whole-file stream');
    });
    const text = vi.fn(() => {
      throw new Error('whole-file text');
    });
    Object.defineProperty(file, 'stream', { value: stream });
    Object.defineProperty(file, 'text', { value: text });
    const whole = vi.spyOn(file, 'arrayBuffer');
    const result = await reserveFileOpen(file, ledger);
    expect(result.ok).toBe(true);
    expect(stream).not.toHaveBeenCalled();
    expect(text).not.toHaveBeenCalled();
    expect(whole).not.toHaveBeenCalled();
  });

  it('reserves in the same turn the header read settles, with no await between', async () => {
    const ledger = new WorkspaceMemoryLedger(IMAGE);
    const tryReserve = vi.spyOn(ledger, 'tryReserve');
    const file = pngFile();
    let settle!: (buffer: ArrayBuffer) => void;
    const read = new Promise<ArrayBuffer>((resolve) => {
      settle = resolve;
    });
    vi.spyOn(file, 'slice').mockReturnValue({ arrayBuffer: () => read } as unknown as Blob);
    const opened = reserveFileOpen(file, ledger);
    expect(tryReserve).not.toHaveBeenCalled();
    settle(pngHeader(64, 64).buffer as ArrayBuffer);
    await read;
    expect(tryReserve).toHaveBeenCalledTimes(1);
    expect((await opened).ok).toBe(true);
  });

  it('propagates a rejected header read as a rejection, not a refusal, and reserves nothing', async () => {
    const ledger = new WorkspaceMemoryLedger(IMAGE);
    const before = ledger.snapshot();
    const file = pngFile();
    const failure = new Error('read failed');
    vi.spyOn(file, 'slice').mockReturnValue({ arrayBuffer: () => Promise.reject(failure) } as unknown as Blob);

    await expect(reserveFileOpen(file, ledger)).rejects.toBe(failure);

    expect(ledger.snapshot()).toEqual(before);
    expect(ledger.snapshot().openReservations).toBe(0);
  });

  it('refuses a non-PNG file without reserving', async () => {
    const ledger = new WorkspaceMemoryLedger(IMAGE);
    const file = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])], 'a.jpg');
    expect(await reserveFileOpen(file, ledger)).toMatchObject({ ok: false, reason: 'unsupported-format' });
    expect(ledger.snapshot().openReservations).toBe(0);
  });
});

describe('openRefusalMessage', () => {
  it('names the file and says over-budget may be temporary', () => {
    const msg = openRefusalMessage({ ok: false, reason: 'over-budget', needed: 16384, available: 100 }, 'big.png');
    expect(msg).toContain('big.png');
    expect(msg).toMatch(/temporary/);
    expect(msg).toMatch(/save or export/);
  });

  it('gives a distinct readable message for each other reason', () => {
    const reasons = [
      'incomplete',
      'unsupported-format',
      'invalid-header',
      'over-width',
      'over-height',
      'invalid-size',
      'size-mismatch',
    ] as const;
    const messages = reasons.map((reason) => openRefusalMessage({ ok: false, reason }, 'x.png'));
    expect(new Set(messages).size).toBe(reasons.length);
    for (const m of messages) {
      expect(m).toContain('x.png');
      expect(m).not.toMatch(/temporary/);
    }
  });
});
