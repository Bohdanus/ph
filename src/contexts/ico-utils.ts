import { decodeBmp } from './bmp-utils.ts';
import { canvasToPngBlob, imageDataToImage } from './raster-utils.ts';

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ICO_HEADER_SIZE = 6;
const ICO_DIRECTORY_ENTRY_SIZE = 16;
// Match the existing BMP import preflight's 1 MiB pixel-offset ceiling. DIB headers are metadata,
// not payload; this keeps even an otherwise in-range ICO entry from making us read an unbounded
// header before the pixel geometry and required ranges can be checked.
const MAX_DIB_HEADER_SIZE = 1024 * 1024;

/**
 * The largest edge an ICO can express. A directory entry stores each axis in one byte, where a
 * stored `0` means 256 rather than 0, so 256 is the format's own maximum and not a round number
 * this app chose. It is declared once because both halves of the format have to agree on it: an
 * entry that opens at 512×512 and then cannot be saved back is a file the app accepts and then
 * refuses to write.
 */
const MAX_EDGE = 256;

/**
 * One ceiling for every geometry an ICO can present, on the way in and on the way out. The two
 * halves of `loadIcoFile` reach their geometry differently — a DIB declares it in a header, a PNG
 * entry only in the stream the browser decodes — so the shared helper is what makes "opens, and can
 * be saved back" one property rather than two coincidental ones.
 */
function assertWithinMaxEdge(width: number, height: number, action: 'open' | 'save') {
  // The integer test is not decoration. A PNG entry's geometry arrives from the browser rather
  // than from a header this module parses, and `undefined < 1` and `undefined > 256` are both
  // false — so a shape guard written only with the range comparisons waves an unreadable geometry
  // straight through, which is the same defect the AVIF budget had.
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error(`ICO image has invalid dimensions to ${action} (${width}×${height}).`);
  }
  if (width > MAX_EDGE || height > MAX_EDGE) {
    if (action === 'save') {
      throw new Error('ICO dimensions cannot exceed 256 pixels');
    }
    throw new Error(`ICO image is too large to open (${width}×${height}). Maximum is ${MAX_EDGE} pixels per axis.`);
  }
}

/**
 * Width and height from a PNG's IHDR chunk, which the format requires to be the first chunk after
 * the signature: 8 signature bytes, a 4-byte length, a 4-byte type, then the two 4-byte big-endian
 * values. Reading them here is a pure byte decode — it is how the ceiling on this branch can be
 * enforced before the browser allocates the raster rather than after.
 *
 * Returns `null` when the header is not the shape described, which leaves the caller to fall back
 * on the browser-reported geometry: a malformed IHDR is the decoder's error to report, not this
 * guard's to invent.
 */
function pngDimensions(data: Uint8Array): [number, number] | null {
  if (data.length < 24) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const chunkType = String.fromCharCode(data[12], data[13], data[14], data[15]);
  if (chunkType !== 'IHDR') return null;
  return [view.getUint32(16), view.getUint32(20)];
}

function isPng(data: Uint8Array): boolean {
  return PNG_SIGNATURE.every((byte, index) => data[index] === byte);
}

function ensureRange(view: DataView, offset: number, length: number) {
  if (offset < 0 || offset + length > view.byteLength) throw new Error('Invalid ICO file');
}

type IcoDibLayout = {
  dibSize: number;
  width: number;
  height: number;
  bitsPerPixel: number;
  compression: number;
  paletteCount: number;
  rowStride: number;
  xorSize: number;
  maskStride: number;
  payloadSize: number;
  auxiliarySize: number;
  pixelDataOffset: number;
  requiredEntrySize: number;
};

/** Compute every byte range decodeBmpIcon can touch from the fixed-size metadata prefix. */
function inspectDibLayout(header: Uint8Array, entrySize: number): IcoDibLayout {
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  ensureRange(view, 0, 40);
  const dibSize = view.getUint32(0, true);
  const width = view.getInt32(4, true);
  const rawHeight = view.getInt32(8, true);
  const bitsPerPixel = view.getUint16(14, true);
  const compression = view.getUint32(16, true);
  const colorsUsed = view.getUint32(32, true);
  if (dibSize < 40) throw new Error('Invalid ICO bitmap dimensions');
  if (width <= 0 || rawHeight <= 0 || rawHeight % 2 !== 0) {
    throw new Error('Invalid ICO bitmap dimensions');
  }
  // The geometry a BMP-shaped DIB decodes to, against the same ceiling `encodeIco` enforces on
  // the way out. Checked on the declared axes rather than on the directory entry, because the
  // entry's zero-byte-means-256 convention is a property of the *directory* — a DIB declares real
  // dimensions, and it is those that reach `decodeBmp`.
  assertWithinMaxEdge(width, rawHeight / 2, 'open');
  const height = rawHeight / 2;
  if (dibSize > MAX_DIB_HEADER_SIZE) throw new Error('Invalid ICO file');

  const paletteCount = bitsPerPixel <= 8 ? colorsUsed || 1 << bitsPerPixel : 0;
  const paletteSize = paletteCount * 4;
  const rowStride = Math.ceil((width * bitsPerPixel) / 32) * 4;
  const xorSize = rowStride * height;
  // The AND mask is 1 bpp and, like the XOR rows, padded to a DWORD per row (PEWORK-1069).
  const maskStride = Math.ceil(width / 32) * 4;
  const payloadSize = xorSize + maskStride * height;
  // A 40-byte BI_BITFIELDS DIB is followed by the three RGB mask DWORDs, and the alpha DWORD
  // that grows the block to 16 bytes is an optional extension the format does not require. In
  // an ICO the masks sit outside the header, so `dibSize` is 40 in both forms and cannot tell
  // them apart: the only discriminator is whether the entry still holds the XOR rows and the
  // AND mask that follow the wider block. Where both fit, the 4-byte difference is
  // unobservable, so the wider reading is the default and the narrower one the fallback. Preserve
  // that existing rule here; trailing bytes that make the two layouts ambiguous remain a named
  // compatibility issue in ico-utils.bitfields12-trailing.open-defect.test.ts.
  let auxiliarySize = 0;
  if (compression === 3 && dibSize === 40) {
    const wideBlockSize = dibSize + 16 + paletteSize;
    auxiliarySize = bitsPerPixel === 32 && wideBlockSize + payloadSize <= entrySize ? 16 : 12;
  }
  const pixelDataOffset = dibSize + auxiliarySize + paletteSize;
  const requiredEntrySize = pixelDataOffset + payloadSize;
  if (
    !Number.isSafeInteger(rowStride) ||
    !Number.isSafeInteger(xorSize) ||
    !Number.isSafeInteger(maskStride) ||
    !Number.isSafeInteger(payloadSize) ||
    !Number.isSafeInteger(requiredEntrySize) ||
    requiredEntrySize > entrySize
  ) {
    throw new Error('Invalid ICO file');
  }

  // decodeBmp's own header refusals, in its order and with its messages, raised before the pixel
  // bytes are read. They follow the range check so a short entry is still reported as invalid.
  if (view.getUint16(12, true) !== 1) throw new Error('Invalid BMP dimensions');
  if (![1, 4, 8, 16, 24, 32].includes(bitsPerPixel)) throw new Error('Unsupported BMP color depth');
  if (compression !== 0 && !(compression === 3 && (bitsPerPixel === 16 || bitsPerPixel === 32))) {
    throw new Error('Unsupported BMP compression');
  }
  if (bitsPerPixel <= 8 && paletteCount > 1 << bitsPerPixel) throw new Error('Invalid BMP palette');
  // decodeBmp reads external masks after a 40-byte header, or masks embedded in a header of at
  // least 52 bytes. Sizes 41-51 have no supported mask layout.
  if (compression === 3 && dibSize > 40 && dibSize < 52) throw new Error('Invalid BMP pixel data offset');

  return {
    dibSize,
    width,
    height,
    bitsPerPixel,
    compression,
    paletteCount,
    rowStride,
    xorSize,
    maskStride,
    payloadSize,
    auxiliarySize,
    pixelDataOffset,
    requiredEntrySize,
  };
}

function decodeBmpIcon(data: Uint8Array): ReturnType<typeof decodeBmp> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const layout = inspectDibLayout(data, data.byteLength);
  const { width, height, xorSize, maskStride, payloadSize, auxiliarySize, pixelDataOffset } = layout;
  ensureRange(view, pixelDataOffset, payloadSize);

  const synthetic = new ArrayBuffer(14 + pixelDataOffset + xorSize);
  const syntheticView = new DataView(synthetic);
  syntheticView.setUint16(0, 0x4d42, true);
  syntheticView.setUint32(2, synthetic.byteLength, true);
  syntheticView.setUint32(10, 14 + pixelDataOffset, true);
  new Uint8Array(synthetic, 14, pixelDataOffset).set(data.subarray(0, pixelDataOffset));
  const syntheticDib = new DataView(synthetic, 14);
  syntheticDib.setInt32(8, height, true);
  // The 16-byte mask block is the BITMAPV3INFOHEADER layout (40 header bytes plus four mask DWORDs, the
  // last one alpha). `decodeBmp` reads the alpha DWORD only for a header declaring 56 bytes, and an ICO
  // always declares 40, so without this the explicit alpha was dropped and only the AND mask survived.
  if (auxiliarySize === 16) syntheticDib.setUint32(0, 56, true);
  new Uint8Array(synthetic, 14 + pixelDataOffset).set(data.subarray(pixelDataOffset, pixelDataOffset + xorSize));

  const decoded = decodeBmp(synthetic);
  // A 32-bpp BI_RGB icon carries its transparency in the fourth byte of each XOR pixel, which `decodeBmp` rightly
  // ignores for a plain BMP (PEWORK-1886). An icon whose fourth bytes are all zero does not use it, and keeps
  // only its AND mask.
  let hasXorAlpha = false;
  if (layout.bitsPerPixel === 32 && layout.compression === 0) {
    for (let at = pixelDataOffset + 3; !hasXorAlpha && at < pixelDataOffset + xorSize; at += 4) {
      hasXorAlpha = data[at] !== 0;
    }
  }
  const maskOffset = pixelDataOffset + xorSize;
  for (let sourceY = 0; sourceY < height; sourceY++) {
    const targetY = height - sourceY - 1;
    const rowOffset = maskOffset + sourceY * maskStride;
    for (let x = 0; x < width; x++) {
      const alphaOffset = (targetY * width + x) * 4 + 3;
      if (hasXorAlpha) decoded.data[alphaOffset] = data[pixelDataOffset + sourceY * layout.rowStride + x * 4 + 3];
      const maskByte = data[rowOffset + Math.floor(x / 8)];
      if (((maskByte >> (7 - (x % 8))) & 1) === 1) decoded.data[alphaOffset] = 0;
    }
  }
  return decoded;
}

export async function loadIcoFile(file: Blob, checkWanted?: () => void): Promise<HTMLImageElement> {
  const read = async (blob: Blob, start: number, end: number) => {
    checkWanted?.();
    try {
      return await blob.slice(start, end).arrayBuffer();
    } finally {
      checkWanted?.();
    }
  };

  const takeDecoded = async (pending: Promise<HTMLImageElement>) => {
    const image = await pending.catch((error: unknown) => {
      checkWanted?.();
      throw error;
    });
    try {
      checkWanted?.();
    } catch (error) {
      image.removeAttribute('src');
      throw error;
    }
    return image;
  };

  if (file.size < ICO_HEADER_SIZE + ICO_DIRECTORY_ENTRY_SIZE) throw new Error('Invalid ICO file');
  const header = new DataView(await read(file, 0, ICO_HEADER_SIZE));
  ensureRange(header, 0, ICO_HEADER_SIZE);
  if (header.getUint16(0, true) !== 0 || header.getUint16(2, true) !== 1 || header.getUint16(4, true) < 1) {
    throw new Error('Invalid ICO header');
  }

  const imageCount = header.getUint16(4, true);
  const directorySize = imageCount * ICO_DIRECTORY_ENTRY_SIZE;
  const directoryEnd = ICO_HEADER_SIZE + directorySize;
  if (!Number.isSafeInteger(directoryEnd) || directoryEnd > file.size) throw new Error('Invalid ICO file');
  const directory = new DataView(await read(file, ICO_HEADER_SIZE, directoryEnd));
  ensureRange(directory, 0, directorySize);
  // Only entries whose payload is a nonempty range inside the file take part in the ranking. A file
  // cut short breaks the directory's promise for the entries at its tail and for nothing else, so
  // ranking first and validating only the winner turned one truncated frame into a refused file.
  // This screens where the bytes are, not whether they decode: the chosen entry is still the only
  // one handed to a decoder, and its PNG/DIB checks below still refuse it outright.
  let bestEntryOffset = -1;
  let bestArea = 0;
  for (let index = 0; index < imageCount; index++) {
    const entryOffset = index * ICO_DIRECTORY_ENTRY_SIZE;
    const size = directory.getUint32(entryOffset + 8, true);
    const offset = directory.getUint32(entryOffset + 12, true);
    if (size === 0 || offset + size > file.size) continue;
    const width = directory.getUint8(entryOffset) || 256;
    const height = directory.getUint8(entryOffset + 1) || 256;
    const area = width * height;
    // Strictly greater, so among equal areas the first listed entry keeps winning.
    if (area > bestArea) {
      bestArea = area;
      bestEntryOffset = entryOffset;
    }
  }
  if (bestEntryOffset < 0) throw new Error('Invalid ICO file');

  const imageSize = directory.getUint32(bestEntryOffset + 8, true);
  const imageOffset = directory.getUint32(bestEntryOffset + 12, true);
  const selected = file.slice(imageOffset, imageOffset + imageSize);
  const prefix = new Uint8Array(await read(selected, 0, 24));
  if (!isPng(prefix)) {
    // Refuse malformed metadata before reading pixels or allocating a BMP/canvas buffer. A valid
    // ICO DIB is at most 256×256 and uses one of BMP's supported colour depths, so the checked
    // header + palette + XOR + AND range is bounded independently of the directory's file size.
    const dibHeader = new Uint8Array(await read(selected, 0, 40));
    const layout = inspectDibLayout(dibHeader, imageSize);
    const image = new Uint8Array(await read(selected, 0, layout.requiredEntrySize));
    if (image.byteLength !== layout.requiredEntrySize) throw new Error('Invalid ICO file');
    return takeDecoded(imageDataToImage(decodeBmpIcon(image), 'Failed to decode ICO image'));
  }

  // Before the blob URL, so before the browser's decode. A 4096×4096 PNG entry is a ~2-6 MB file
  // that rasterises to 67 MB, and the ceiling has to be able to see that without paying for it.
  const declared = pngDimensions(prefix);
  if (declared) {
    assertWithinMaxEdge(declared[0], declared[1], 'open');
  }

  const png = selected.slice(0, selected.size, 'image/png');
  const url = URL.createObjectURL(png);
  try {
    const decoded = await takeDecoded(
      new Promise<HTMLImageElement>((resolve, reject) => {
        const imageElement = new Image();
        imageElement.onload = () => resolve(imageElement);
        imageElement.onerror = () => reject(new Error('Failed to decode ICO image'));
        imageElement.src = url;
      })
    );
    // The authority, and the only one that can see a PNG whose IHDR was unreadable. It cannot be
    // the only one: the check above is what stops the raster being allocated at all.
    assertWithinMaxEdge(decoded.naturalWidth, decoded.naturalHeight, 'open');
    return decoded;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function encodeIco(canvas: HTMLCanvasElement): Promise<Blob> {
  // Before the encode, not after it: `canvasToPngBlob` rasterises the whole canvas through
  // `toBlob`, so `Save as ICO` on a 10000×10000 document would pay a full PNG encode of 400 MB of
  // RGBA — and allocate it — only to be refused by the geometry check below. The canvas carries its
  // own geometry, so the guard costs two comparisons.
  assertWithinMaxEdge(canvas.width, canvas.height, 'save');
  const { width, height } = canvas;

  // The PNG goes into the file as a Blob part, so its bytes are never read into JavaScript here.
  const png = await canvasToPngBlob(canvas);
  if (png.size > 0xffffffff) throw new Error('ICO image data is too large to save');

  const headerSize = 6;
  const directorySize = 16;
  const imageOffset = headerSize + directorySize;
  const buffer = new ArrayBuffer(imageOffset);
  const view = new DataView(buffer);
  view.setUint16(0, 0, true);
  view.setUint16(2, 1, true);
  view.setUint16(4, 1, true);
  view.setUint8(6, width === 256 ? 0 : width);
  view.setUint8(7, height === 256 ? 0 : height);
  view.setUint8(8, 0);
  view.setUint8(9, 0);
  view.setUint16(10, 1, true);
  view.setUint16(12, 32, true);
  view.setUint32(14, png.size, true);
  view.setUint32(18, imageOffset, true);
  return new Blob([buffer, png], { type: 'image/x-icon' });
}
