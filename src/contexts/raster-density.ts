/**
 * The resolution a PNG or JPEG file names, read and written without decoding or re-encoding a pixel.
 *
 * PNG says it in the `pHYs` chunk, in whole pixels per metre. JPEG says it in the JFIF header, in whole
 * pixels per inch or per centimetre. A JPEG that has it only in EXIF, as most camera files do, opens
 * without one. Reading never throws: anything absent, malformed or out of range is null, and only
 * fixed-size pieces of the file are read, whatever lengths it claims. A caller that no longer wants the answer
 * can say so: the scan then reads no further chunk and answers null, as for any file that names nothing.
 */
import { crc32 } from '../engine/memory/png-open-preflight.ts';
import { CM_PER_INCH, squareResolution, toDocumentResolution, type DocumentResolution } from './document-resolution.ts';

const METRES_PER_INCH = CM_PER_INCH / 100;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** The signature (8) and the IHDR chunk (25), which is always first. */
const PNG_HEADER_BYTES = 33;
/** Length, type, 9 bytes of data and CRC. */
const PHYS_CHUNK_BYTES = 21;
const MAX_CHUNKS_BEFORE_PIXELS = 64;
/** SOI and a JFIF APP0 up to its density fields. */
const JFIF_BYTES = 18;

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const ascii = (bytes: Uint8Array, start: number, length: number) =>
  String.fromCharCode(...bytes.subarray(start, start + length));
const read = async (blob: Blob, start: number, length: number) =>
  new Uint8Array(await blob.slice(start, start + length).arrayBuffer());

/**
 * Where the PNG's `pHYs` chunk starts, with its bytes, or null. It must come before the pixels. `wanted` is asked before each
 * chunk header is read; a read that has started is not stopped.
 */
async function findPhys(
  png: Blob,
  wanted: () => boolean = () => true
): Promise<{ offset: number; bytes: Uint8Array } | null> {
  let offset = PNG_HEADER_BYTES;
  for (let count = 0; count < MAX_CHUNKS_BEFORE_PIXELS; count += 1) {
    if (!wanted()) return null;
    const bytes = await read(png, offset, PHYS_CHUNK_BYTES);
    if (bytes.length < PHYS_CHUNK_BYTES) return null;
    const type = ascii(bytes, 4, 4);
    if (type === 'IDAT' || type === 'IEND') return null;
    const length = view(bytes).getUint32(0);
    if (type === 'pHYs') return length === 9 ? { offset, bytes } : null;
    offset += 12 + length;
  }
  return null;
}

/** Whole pixels per metre as ppi. 300 ppi is stored as 11811, which reads back as 300 and not 299.9994. */
function ppiFromMetres(perMetre: number): number {
  const ppi = perMetre * METRES_PER_INCH;
  const whole = Math.round(ppi);
  return Math.round(whole / METRES_PER_INCH) === perMetre ? whole : ppi;
}

function jfifResolution(head: Uint8Array): DocumentResolution {
  const unit = head[13];
  const scale = unit === 1 ? 1 : unit === 2 ? CM_PER_INCH : null;
  // Unit 0 gives only the shape of a pixel.
  if (scale === null) return null;
  return squareResolution(view(head).getUint16(14) * scale, view(head).getUint16(16) * scale);
}

const isPng = (head: Uint8Array) => PNG_SIGNATURE.every((byte, index) => head[index] === byte);
const isJpeg = (head: Uint8Array) => head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
const isJfif = (head: Uint8Array) =>
  head.length === JFIF_BYTES && isJpeg(head) && head[3] === 0xe0 && ascii(head, 6, 5) === 'JFIF\0';

/**
 * The resolution a PNG or JPEG file names, or null. Null for every other format too, and for a scan that `isWanted` ended
 * before it found the chunk: it is not an error, the caller asks again whether it still wants the file. `isWanted` is
 * read as monotonic, as everywhere in the Open lane: once false it stays false, so a stopped scan is never taken for an answer.
 */
export async function readRasterResolution(file: Blob, isWanted?: () => boolean): Promise<DocumentResolution> {
  try {
    const head = await read(file, 0, JFIF_BYTES);
    if (isJfif(head)) return jfifResolution(head);
    if (!isPng(head)) return null;
    const phys = await findPhys(file, isWanted);
    // Unit 1 is the metre; unit 0 gives only the shape of a pixel.
    if (!phys || phys.bytes[16] !== 1) return null;
    const values = view(phys.bytes);
    return squareResolution(ppiFromMetres(values.getUint32(8)), ppiFromMetres(values.getUint32(12)));
  } catch {
    return null;
  }
}

function physChunk(ppi: number) {
  const chunk = new Uint8Array(PHYS_CHUNK_BYTES);
  const perMetre = Math.round(ppi / METRES_PER_INCH);
  view(chunk).setUint32(0, 9);
  chunk.set([0x70, 0x48, 0x59, 0x73], 4);
  view(chunk).setUint32(8, perMetre);
  view(chunk).setUint32(12, perMetre);
  chunk[16] = 1;
  view(chunk).setUint32(17, crc32(chunk, 4, 17));
  return chunk;
}

/**
 * An encoded PNG or JPEG with its resolution set to `resolution`, in place of any the encoder wrote.
 * The image data is carried over as it is. Without a resolution, and for any other content, it is the
 * same blob. JPEG holds whole numbers, so 299.5 ppi is written as 300.
 */
export async function withRasterResolution(blob: Blob, resolution: DocumentResolution): Promise<Blob> {
  const ppi = toDocumentResolution(resolution);
  if (ppi === null) return blob;
  const head = await read(blob, 0, JFIF_BYTES);
  const options = { type: blob.type };
  if (isPng(head)) {
    const phys = await findPhys(blob);
    const start = phys?.offset ?? PNG_HEADER_BYTES;
    return new Blob(
      [blob.slice(0, start), physChunk(ppi), blob.slice(phys ? start + PHYS_CHUNK_BYTES : start)],
      options
    );
  }
  if (!isJpeg(head)) return blob;
  // SOI, APP0, length 16, "JFIF", version 1.01, unit ppi, both densities, no thumbnail.
  const jfif = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0]);
  const hasJfif = isJfif(head);
  if (hasJfif) jfif.set(head.subarray(0, 13));
  view(jfif).setUint16(14, Math.round(ppi));
  view(jfif).setUint16(16, Math.round(ppi));
  return hasJfif
    ? new Blob([jfif.subarray(0, JFIF_BYTES), blob.slice(JFIF_BYTES)], options)
    : new Blob([jfif, blob.slice(2)], options);
}
