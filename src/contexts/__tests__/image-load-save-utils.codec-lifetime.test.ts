/**
 * PEWORK-1710: the document loader with the real TIFF, BMP and AVIF loaders. A load that stops being wanted while the
 * codec's own first read is pending goes no further; the same read left wanted reaches the next step. The loader tests
 * mock the codecs and the codec tests call them directly, so only this file joins the two.
 */
import UTIF from 'utif';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadDocumentFile } from '../image-load-save-utils.ts';

const { decode } = vi.hoisted(() => ({ decode: vi.fn() }));
vi.mock('@jsquash/avif', () => ({ decode, encode: vi.fn() }));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn() }));

const SUPERSEDED = 'The file load was superseded before it was decoded';
const BMP_HEADER_BYTES = 54;

const text = (value: string) => Uint8Array.from(value, (character) => character.charCodeAt(0));

/** A 1x1 24-bit BMP, valid enough for the bounded preflight to ask for its payload. */
function tinyBmp() {
  const bytes = new Uint8Array(BMP_HEADER_BYTES + 4);
  const view = new DataView(bytes.buffer);
  bytes.set(text('BM'));
  view.setUint32(2, bytes.length, true);
  view.setUint32(10, BMP_HEADER_BYTES, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, 1, true);
  view.setInt32(22, 1, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 24, true);
  view.setUint32(34, 4, true);
  return bytes;
}

/** A little-endian TIFF with one empty directory, so the parser has something to read. */
const tinyTiff = () => Uint8Array.from([0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

type Format = {
  label: string;
  name: string;
  bytes: () => Uint8Array;
  /** Watches the first step after the codec's own read, and returns its spy. */
  nextStep: () => ReturnType<typeof vi.fn>;
};

const fullBmpRead = vi.fn();
const formats: Format[] = [
  {
    label: 'TIFF',
    name: 'photo.tif',
    bytes: tinyTiff,
    nextStep: () =>
      vi.spyOn(UTIF as unknown as { _readIFD: () => number }, '_readIFD') as unknown as ReturnType<typeof vi.fn>,
  },
  {
    label: 'BMP',
    name: 'photo.bmp',
    bytes: tinyBmp,
    nextStep: () => fullBmpRead.mockRejectedValue(new Error('stop at the payload read')),
  },
  {
    label: 'AVIF',
    name: 'photo.avif',
    bytes: () => text('xxxxftypavifavifmif1'),
    nextStep: () => decode.mockRejectedValue(new Error('stop at the decoder')),
  },
];

/**
 * A file whose codec read is held: the BMP header slice, or the whole file for the others. The loader's own sniff is
 * answered at once, and any later slice of a BMP is its payload.
 */
function heldFile(name: string, bytes: Uint8Array) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reading = vi.fn();
  const held = async () => {
    reading();
    await gate;
    return bytes.slice().buffer;
  };
  const file = new File([bytes.slice()], name);
  let sniffed = false;
  vi.spyOn(file, 'arrayBuffer').mockImplementation(held);
  vi.spyOn(file, 'slice').mockImplementation((start = 0, end = bytes.length) => {
    const answer = async () => bytes.slice(start, end).buffer;
    if (!sniffed) {
      sniffed = true;
      return { arrayBuffer: answer } as unknown as Blob;
    }
    return { arrayBuffer: end === BMP_HEADER_BYTES ? held : fullBmpRead } as unknown as Blob;
  });
  return { file, reading, release };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe.each(formats)('a $label load held at the codec’s own read', ({ name, bytes, nextStep }) => {
  it('goes no further once it is no longer wanted', async () => {
    const next = nextStep();
    const { file, reading, release } = heldFile(name, bytes());
    let wanted = true;
    const loading = loadDocumentFile(file, { isWanted: () => wanted });
    await vi.waitFor(() => expect(reading).toHaveBeenCalledOnce());

    wanted = false;
    release();

    await expect(loading).rejects.toThrow(SUPERSEDED);
    expect(next).not.toHaveBeenCalled();
  });

  it('control: reaches the next step when it stays wanted', async () => {
    const next = nextStep();
    const { file, reading, release } = heldFile(name, bytes());
    const loading = loadDocumentFile(file, { isWanted: () => true });
    await vi.waitFor(() => expect(reading).toHaveBeenCalledOnce());

    release();

    await expect(loading).rejects.not.toThrow(SUPERSEDED);
    expect(next).toHaveBeenCalled();
  });
});
