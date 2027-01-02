import UTIF from 'utif';
import { Inflate } from 'pako';
import { MAX_TIFF_BYTES, MAX_TIFF_PIXELS } from '../util/raster-limits.ts';
import { retireScratch } from './retire-scratch.ts';
import { pageView } from './open-physical-scope.ts';

type IfdTags = Record<string, unknown>;
type TiffTagValues = ArrayLike<unknown>;
type TiffByteReader = {
  readUshort(data: Uint8Array, offset: number): number;
  readUint(data: Uint8Array, offset: number): number;
};
type TiffIfdReader = (
  bin: TiffByteReader,
  data: Uint8Array,
  offset: number,
  ifds: unknown[],
  depth: number,
  debug: boolean
) => number;
type TiffParserInternals = typeof UTIF & {
  _readIFD: TiffIfdReader;
  _binBE: TiffByteReader;
  _binLE: TiffByteReader;
};
type TiffPage = Parameters<typeof UTIF.decodeImage>[1];
type TiffDecompressor = (
  image: TiffPage,
  ifds: unknown,
  data: Uint8Array,
  sourceOffset: number,
  compressedLength: number,
  compression: number,
  target: Uint8Array,
  targetOffset: number,
  fillOrder: number
) => void;
type TiffDecodeWithDecompressor = typeof UTIF.decode & { _decompress: TiffDecompressor };

/** TIFF tile work is capped because the decoder visits every declared tile. */
const MIN_TILE = 16;
const MAX_TIFF_TILES = 16_384;
const MAX_TIFF_SEGMENTS = 16_384;
const MAX_LZW_SCRATCH_BYTES = 16 * 1024;
const MAX_LZW_SEGMENT_BYTES = 512 * 1024 * 1024 - 1024;
const MAX_DEFLATE_CHUNK_BYTES = 64 * 1024;
const MAX_TIFF_NESTED_BYTES = 32 * 1024 * 1024;
const MAX_TIFF_METADATA_BYTES = 64 * 1024 * 1024;
const MAX_TIFF_IMAGE_ENCODING_SCRATCH_BYTES = 64 * 1024 * 1024;
const MAX_COMPRESSED_SEGMENT_OVERHEAD = 64 * 1024;
// UTIF.encodeImage stores raster bytes at offset 1000 in the uncompressed TIFF it writes.
const TIFF_ENCODER_RASTER_OFFSET = 1000;
const REVERSED_BYTE = new Uint8Array(256);
for (let value = 0; value < REVERSED_BYTE.length; value += 1) {
  let input = value;
  let reversed = 0;
  for (let bit = 0; bit < 8; bit += 1) {
    reversed = (reversed << 1) | (input & 1);
    input >>>= 1;
  }
  REVERSED_BYTE[value] = reversed;
}
// Only codecs with explicit input, output, and work bounds are dispatched. UTIF's CCITT,
// JPEG, and private raw-camera decoders allocate or loop outside the target buffer.
const SUPPORTED_TIFF_COMPRESSION = new Set([1, 5, 8, 32773]);

function assertPixelBudget(width: number, height: number, action: 'open' | 'save') {
  if (!Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(height) || height < 1) {
    throw new Error('TIFF image has invalid dimensions');
  }
  if (width * height > MAX_TIFF_PIXELS) {
    throw new Error(`TIFF image is too large to ${action} (${width}×${height}). Maximum is ${MAX_TIFF_PIXELS} pixels.`);
  }
}

function assertByteBudget(bytes: number | null, width: number, height: number) {
  if (bytes === null || bytes > MAX_TIFF_BYTES) {
    throw new Error(
      'TIFF image is too large to open (' +
        width +
        '\u00d7' +
        height +
        '). ' +
        'Decoding it would need more than ' +
        MAX_TIFF_BYTES / 1_000_000 +
        ' MB, over the TIFF budget.'
    );
  }
}

function tagValues(page: IfdTags, tag: string): TiffTagValues | undefined {
  const value = page[tag];
  if (Array.isArray(value)) {
    return value;
  }
  if (ArrayBuffer.isView(value) && typeof (value as { length?: unknown }).length === 'number') {
    return value as unknown as TiffTagValues;
  }
  return undefined;
}

function hasTag(page: IfdTags, tag: string): boolean {
  return Object.prototype.hasOwnProperty.call(page, tag);
}

function tagValue(page: IfdTags, tag: string): number | undefined {
  const values = tagValues(page, tag);
  const value = values?.[0];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function assertIntegerTagValues(
  page: IfdTags,
  tag: string,
  { minimum = 0, scalar = false }: { minimum?: number; scalar?: boolean } = {}
): TiffTagValues | undefined {
  if (!hasTag(page, tag)) {
    return undefined;
  }
  const values = tagValues(page, tag);
  if (!values || values.length === 0 || (scalar && values.length !== 1)) {
    throw new Error(
      'TIFF file is malformed: tag ' + tag + ' must contain ' + (scalar ? 'one' : 'one or more') + ' integer values.'
    );
  }
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) {
      throw new Error(
        'TIFF file is malformed: tag ' + tag + ' values must be safe integers greater than or equal to ' + minimum + '.'
      );
    }
  }
  return values;
}

/**
 * Preflight the UTIF parser before it allocates arrays from IFD counts and offsets. The Proxy
 * preserves UTIF.decode's static decoder helpers, and active IFD depth also covers nested maker notes.
 */
function decodeWithBoundedIfdReader(buffer: ArrayBuffer) {
  const parser = UTIF as unknown as TiffParserInternals;
  const originalReadIfd = parser._readIFD;
  const originalDecode = parser.decode;
  if (typeof originalReadIfd !== 'function' || typeof originalDecode !== 'function') {
    throw new Error('TIFF decoder does not expose its IFD reader');
  }

  const typeBytes: Record<number, number> = {
    1: 1,
    2: 1,
    3: 2,
    4: 4,
    5: 8,
    6: 1,
    7: 1,
    8: 2,
    9: 4,
    10: 8,
    11: 4,
    12: 8,
    13: 4,
  };
  const maxIfdDepth = 32;
  const maxIfdVisits = 1024;
  const maxIfdEntries = 65_536;
  const maxTagValues = 1_000_000;
  const seenOffsets = new WeakMap<ArrayBuffer, Set<number>>();
  const parsedBuffers = new WeakSet<ArrayBuffer>();
  const nestedByteBudget = buffer.byteLength + MAX_TIFF_NESTED_BYTES;
  let totalParsedBytes = 0;
  let ifdVisits = 0;
  let totalEntries = 0;
  let totalTagValues = 0;
  let activeIfdDepth = 0;

  try {
    parser._readIFD = (bin, currentData, offset, ifds, depth, debug) => {
      if (
        depth > maxIfdDepth ||
        activeIfdDepth > maxIfdDepth ||
        ifdVisits >= maxIfdVisits ||
        !Number.isSafeInteger(offset) ||
        offset < 8 ||
        offset > currentData.length - 2
      ) {
        throw new Error('TIFF file is malformed: IFD directory location or nesting is out of bounds.');
      }
      let offsets = seenOffsets.get(currentData.buffer as ArrayBuffer);
      if (!offsets) {
        offsets = new Set<number>();
        seenOffsets.set(currentData.buffer as ArrayBuffer, offsets);
      }
      if (offsets.has(offset)) {
        throw new Error('TIFF file is malformed: IFD directory graph contains a cycle or duplicate offset.');
      }
      offsets.add(offset);
      ifdVisits += 1;

      const entryCount = bin.readUshort(currentData, offset);
      const tableBytes = 2 + entryCount * 12 + 4;
      if (
        !Number.isSafeInteger(tableBytes) ||
        offset > currentData.length - tableBytes ||
        totalEntries + entryCount > maxIfdEntries
      ) {
        throw new Error('TIFF file is malformed: IFD entry table exceeds the source buffer or parser budget.');
      }
      totalEntries += entryCount;

      for (let index = 0; index < entryCount; index += 1) {
        const entryOffset = offset + 2 + index * 12;
        const type = bin.readUshort(currentData, entryOffset + 2);
        const count = bin.readUint(currentData, entryOffset + 4);
        const bytesPerValue = typeBytes[type];
        if (count === 0) continue;
        if (bytesPerValue === undefined) {
          throw new Error('TIFF file is malformed: IFD contains an unsupported value type.');
        }
        const valueBytes = count * bytesPerValue;
        if (!Number.isSafeInteger(valueBytes)) {
          throw new Error('TIFF file is malformed: IFD value size is not a safe integer.');
        }
        totalTagValues += count;
        if (totalTagValues > maxTagValues) {
          throw new Error('TIFF file is malformed: IFD values exceed the parser budget.');
        }
        if (valueBytes > 4) {
          const valueOffset = bin.readUint(currentData, entryOffset + 8);
          if (valueOffset > currentData.length || valueBytes > currentData.length - valueOffset) {
            throw new Error('TIFF file is malformed: IFD value lies outside the source buffer.');
          }
        }
      }

      activeIfdDepth += 1;
      try {
        return originalReadIfd(bin, currentData, offset, ifds, depth, debug);
      } finally {
        activeIfdDepth -= 1;
      }
    };

    parser.decode = new Proxy(originalDecode, {
      apply(target, thisArgument, argumentsList) {
        const candidate = argumentsList[0];
        if (!(candidate instanceof ArrayBuffer)) {
          throw new Error('TIFF decoder requires an ArrayBuffer.');
        }
        if (!parsedBuffers.has(candidate)) {
          if (
            !Number.isSafeInteger(candidate.byteLength) ||
            candidate.byteLength > nestedByteBudget - totalParsedBytes
          ) {
            throw new Error('TIFF file is malformed: nested metadata exceeds the parser byte budget.');
          }
          parsedBuffers.add(candidate);
          totalParsedBytes += candidate.byteLength;
        }
        return Reflect.apply(target, thisArgument, argumentsList);
      },
    });

    return parser.decode(buffer);
  } finally {
    parser._readIFD = originalReadIfd;
    parser.decode = originalDecode;
  }
}

/**
 * BitsPerSample carries one entry per sample. UTIF multiplies the row length by the first value
 * and the array length, so mismatched counts or channel widths do not have a safe decode layout.
 */
function assertSamplesAgree(page: IfdTags) {
  const bitsPerSample = assertIntegerTagValues(page, 't258', { minimum: 1 });
  const samplesPerPixel = assertIntegerTagValues(page, 't277', { minimum: 1, scalar: true });

  const sampleCount = (samplesPerPixel?.[0] as number | undefined) ?? 1;
  if (bitsPerSample && bitsPerSample.length !== sampleCount) {
    throw new Error(
      'TIFF file is malformed: it declares ' +
        bitsPerSample.length +
        ' bits-per-sample values for ' +
        sampleCount +
        ' samples per pixel.'
    );
  }
  if (sampleCount > 5 || (bitsPerSample && bitsPerSample.length > 5)) {
    throw new Error('TIFF sample count is not supported by this decoder.');
  }
  if (bitsPerSample && bitsPerSample.length > 0) {
    for (let index = 0; index < bitsPerSample.length; index += 1) {
      if ((bitsPerSample[index] as number) > 32) {
        throw new Error('TIFF file is malformed: BitsPerSample values may not exceed 32.');
      }
    }
  }
}

/**
 * TIFF tile geometry must be a positive multiple of 16 and stay within the page-wide tile budget.
 */
function assertTilesAreUsable(page: IfdTags) {
  const tileWidth = assertIntegerTagValues(page, 't322', { minimum: 1, scalar: true });
  const tileLength = assertIntegerTagValues(page, 't323', { minimum: 1, scalar: true });
  const hasTileWidth = tileWidth !== undefined;
  const hasTileLength = tileLength !== undefined;

  if (hasTileWidth !== hasTileLength) {
    throw new Error('TIFF file is malformed: TileWidth and TileLength must be declared together.');
  }
  if (!hasTileWidth || !hasTileLength) {
    return;
  }

  const width = tileWidth[0] as number;
  const height = tileLength[0] as number;
  if (width < MIN_TILE || height < MIN_TILE || width % MIN_TILE !== 0 || height % MIN_TILE !== 0) {
    throw new Error(
      'TIFF file is malformed: it declares a ' +
        width +
        'x' +
        height +
        ' tile. ' +
        'TileWidth and TileLength are multiples of ' +
        MIN_TILE +
        '.'
    );
  }
}

/**
 * Validate every tag UTIF reads while setting up or decompressing a raster. A present but
 * unreadable tag must not fall through to a default that changes the decoder path.
 */
function assertDecoderTagValues(page: IfdTags, width: number, height: number) {
  const compressionTags = assertIntegerTagValues(page, 't259', { minimum: 1, scalar: true });
  const compression = (compressionTags?.[0] as number | undefined) ?? 1;
  if (!SUPPORTED_TIFF_COMPRESSION.has(compression)) {
    throw new Error('TIFF compression method ' + compression + ' is not supported.');
  }
  const photometricTags = assertIntegerTagValues(page, 't262', { minimum: 0, scalar: true });
  if (!photometricTags) {
    throw new Error('TIFF file is malformed: PhotometricInterpretation is missing.');
  }
  const photometric = photometricTags[0] as number;
  if (![0, 1, 2, 3, 5].includes(photometric)) {
    throw new Error('TIFF PhotometricInterpretation ' + photometric + ' is not supported.');
  }
  const bitsPerSample = tagValues(page, 't258');
  const samplesPerPixel = tagValue(page, 't277') ?? 1;
  const sampleBits = bitsPerSample ? (bitsPerSample[0] as number | undefined) : 1;
  const sampleFormats = assertIntegerTagValues(page, 't339', { minimum: 1 });
  if (sampleFormats) {
    if (sampleFormats.length !== 1 && sampleFormats.length !== samplesPerPixel) {
      throw new Error('TIFF SampleFormat values must match SamplesPerPixel.');
    }
    for (let index = 0; index < sampleFormats.length; index += 1) {
      if (sampleFormats[index] !== 1) {
        throw new Error('TIFF SampleFormat must describe unsigned integer samples.');
      }
    }
  }
  if (hasTag(page, 't33422')) {
    throw new Error('TIFF CFA pattern data is not supported.');
  }
  if (bitsPerSample) {
    for (let index = 0; index < bitsPerSample.length; index += 1) {
      if (bitsPerSample[index] !== sampleBits) {
        throw new Error('TIFF BitsPerSample values must agree for this decoder.');
      }
    }
  }
  if (
    (photometric === 0 && samplesPerPixel !== 1) ||
    (photometric === 1 && samplesPerPixel !== 1) ||
    (photometric === 2 && samplesPerPixel !== 3 && samplesPerPixel !== 4) ||
    (photometric === 3 && (samplesPerPixel !== 1 || sampleBits !== 8)) ||
    (photometric === 5 && samplesPerPixel !== 4)
  ) {
    throw new Error('TIFF sample layout is not supported for its PhotometricInterpretation.');
  }
  if (
    (photometric === 0 && sampleBits !== undefined && ![1, 4, 8].includes(sampleBits)) ||
    (photometric === 1 && sampleBits !== undefined && ![1, 2, 8, 16].includes(sampleBits)) ||
    (photometric === 2 && ![8, 16].includes(sampleBits ?? 0)) ||
    (photometric === 3 && sampleBits !== 8) ||
    (photometric === 5 && sampleBits !== 8)
  ) {
    throw new Error('TIFF BitsPerSample layout is not supported for its PhotometricInterpretation.');
  }
  const extraSamples = assertIntegerTagValues(page, 't338', { minimum: 0 });
  if (photometric === 2 && samplesPerPixel === 4) {
    if (!extraSamples || extraSamples.length !== 1 || ![0, 1, 2].includes(extraSamples[0] as number)) {
      throw new Error('TIFF RGB data with four samples needs one supported ExtraSamples value.');
    }
  } else if (extraSamples) {
    throw new Error('TIFF ExtraSamples is not supported for this sample layout.');
  }

  if (photometric === 3) {
    const colorMap = assertIntegerTagValues(page, 't320', { minimum: 0 });
    if (!colorMap || colorMap.length !== 768) {
      throw new Error('TIFF palette images need a 768-value ColorMap.');
    }
  }

  const fillOrderTags = assertIntegerTagValues(page, 't266', { minimum: 1, scalar: true });
  const planarConfigurationTags = assertIntegerTagValues(page, 't284', { minimum: 1, scalar: true });
  const predictorTags = assertIntegerTagValues(page, 't317', { minimum: 1, scalar: true });
  const rowsPerStripTags = assertIntegerTagValues(page, 't278', { minimum: 1, scalar: true });
  if (fillOrderTags && fillOrderTags[0] !== 1 && fillOrderTags[0] !== 2) {
    throw new Error('TIFF file is malformed: FillOrder must be 1 or 2.');
  }
  if (fillOrderTags?.[0] === 2 && (compression !== 1 || sampleBits !== 1 || (photometric !== 0 && photometric !== 1))) {
    throw new Error('TIFF FillOrder 2 is supported only for uncompressed one-bit grayscale data.');
  }
  if (planarConfigurationTags && planarConfigurationTags[0] !== 1) {
    throw new Error('TIFF PlanarConfiguration 2 is not supported by this decoder.');
  }
  if (predictorTags && predictorTags[0] !== 1 && predictorTags[0] !== 2) {
    throw new Error('TIFF file is malformed: Predictor must be 1 or 2.');
  }
  if (predictorTags?.[0] === 2 && ![8, 16].includes(sampleBits ?? 0)) {
    throw new Error('TIFF horizontal differencing requires 8-bit or 16-bit samples.');
  }
  if (predictorTags?.[0] === 2 && compression !== 5 && compression !== 8) {
    throw new Error('TIFF horizontal differencing is supported only with LZW or Deflate.');
  }

  const stripOffsets = assertIntegerTagValues(page, 't273', { minimum: 0 });
  const stripByteCounts = assertIntegerTagValues(page, 't279', { minimum: 1 });
  const tileOffsets = assertIntegerTagValues(page, 't324', { minimum: 0 });
  const tileByteCounts = assertIntegerTagValues(page, 't325', { minimum: 1 });
  const tileWidthValues = assertIntegerTagValues(page, 't322', { minimum: 1, scalar: true });
  const tileLengthValues = assertIntegerTagValues(page, 't323', { minimum: 1, scalar: true });
  const tileMode = tileWidthValues !== undefined || tileLengthValues !== undefined;

  if (tileMode) {
    if (!tileWidthValues || !tileLengthValues || !tileOffsets || !tileByteCounts) {
      throw new Error('TIFF file is malformed: tiled images need tile geometry, offsets, and byte counts.');
    }
    if (stripOffsets || stripByteCounts) {
      throw new Error('TIFF file is malformed: tiled images may not also declare strip data.');
    }

    const tileWidth = tileWidthValues[0] as number;
    const tileLength = tileLengthValues[0] as number;
    const expectedTiles = Math.ceil(width / tileWidth) * Math.ceil(height / tileLength);
    if (
      !Number.isSafeInteger(expectedTiles) ||
      tileOffsets.length !== expectedTiles ||
      tileByteCounts.length !== expectedTiles
    ) {
      throw new Error('TIFF file is malformed: tile offset and byte-count arrays do not match tile geometry.');
    }
    return;
  }

  if (tileOffsets || tileByteCounts) {
    throw new Error('TIFF file is malformed: tile offsets and byte counts need tile geometry.');
  }
  if (!stripOffsets || stripOffsets.length === 0) {
    throw new Error('TIFF file is malformed: strip offsets are missing.');
  }

  const rowsPerStrip = (rowsPerStripTags?.[0] as number | undefined) ?? height;
  const effectiveRowsPerStrip = Math.min(rowsPerStrip, height);
  const expectedStrips = Math.ceil(height / effectiveRowsPerStrip);
  if (!Number.isSafeInteger(expectedStrips) || stripOffsets.length !== expectedStrips) {
    throw new Error('TIFF file is malformed: strip offset count does not match image height and RowsPerStrip.');
  }
  if (stripByteCounts && stripByteCounts.length !== stripOffsets.length) {
    throw new Error('TIFF file is malformed: strip offset and byte-count arrays have different lengths.');
  }
  if (compression !== 1 && !stripByteCounts) {
    throw new Error('TIFF file is malformed: compressed strips need byte counts.');
  }
  if (!stripByteCounts && stripOffsets.length !== 1) {
    throw new Error('TIFF file is malformed: multiple strips need byte counts.');
  }
}

/**
 * Predict the TIFF decode pipeline's peak live allocations. The decode phase holds the source,
 * UTIF's page/tile targets, parser metadata, and codec scratch. Conversion holds the page and RGBA
 * array; before PNG encoding, the source, page raster, and copied ImageData are released. The final
 * phase holds the canvas backing store, encoded PNG Blob, and decoded HTML image.
 */
function predictDecodeBytes(page: IfdTags, width: number, height: number, sourceByteLength: number): number | null {
  const bitsPerSample = tagValues(page, 't258');
  const compression = tagValue(page, 't259') ?? 1;
  const bitsPerPixel = bitsPerSample
    ? Math.min(32, bitsPerSample[0] as number) * bitsPerSample.length
    : (tagValue(page, 't277') ?? 1);

  if (!Number.isFinite(bitsPerPixel) || bitsPerPixel <= 0) {
    return null;
  }

  const pageBytes = height * Math.ceil((width * bitsPerPixel) / 8);
  const rgbaBytes = width * height * 4;
  const tileWidth = tagValue(page, 't322');
  const decoderScratchBytes =
    compression === 5 ? MAX_LZW_SCRATCH_BYTES : compression === 8 ? MAX_DEFLATE_CHUNK_BYTES + 32 * 1024 : 0;
  if (!Number.isSafeInteger(decoderScratchBytes)) {
    return null;
  }

  let tileBytes = 0;
  if (tileWidth !== undefined) {
    const tileLength = tagValue(page, 't323');
    if (tileLength === undefined) {
      return null;
    }
    tileBytes = Math.ceil((tileWidth * tileLength * bitsPerPixel) / 8);
    const tileCount = Math.ceil(width / tileWidth) * Math.ceil(height / tileLength);
    const tileResetWorkBytes = tileBytes * tileCount;
    if (
      !Number.isSafeInteger(tileCount) ||
      tileCount > MAX_TIFF_TILES ||
      !Number.isSafeInteger(tileBytes) ||
      !Number.isSafeInteger(tileResetWorkBytes) ||
      tileResetWorkBytes > MAX_TIFF_BYTES
    ) {
      return null;
    }
  }

  // PNG's worst-case DEFLATE expansion is small; include row filters, block headers, and metadata.
  const pngOverheadBytes = height + Math.ceil(rgbaBytes / 1000) + 64 * 1024;
  const decodePeakBytes = sourceByteLength + pageBytes + tileBytes + decoderScratchBytes + MAX_TIFF_METADATA_BYTES;
  const rgbaPeakBytes = pageBytes + rgbaBytes + MAX_TIFF_METADATA_BYTES;
  const imagePeakBytes = rgbaBytes * 3 + pngOverheadBytes + MAX_TIFF_IMAGE_ENCODING_SCRATCH_BYTES;
  const peakBytes = Math.max(decodePeakBytes, rgbaPeakBytes, imagePeakBytes);
  return Number.isSafeInteger(peakBytes) ? peakBytes : null;
}

/**
 * Everything the budget can know before the decode: the page's own pixel count, the sample
 * counts, the tile geometry, and the size of the buffer `UTIF.decodeImage` is about to allocate
 * from them. The tile geometry is checked before it is costed, so the byte figure below is always
 * a real allocation and never an unbounded loop count.
 */
function assertEncodedTiffFitsDecodeBudget(width: number, height: number) {
  const rgbaBytes = width * height * 4;
  const encodedTiffBytes = rgbaBytes + TIFF_ENCODER_RASTER_OFFSET;
  const predictedDecodeBytes = predictDecodeBytes(
    { t258: [8, 8, 8, 8], t259: [1], t277: [4] },
    width,
    height,
    encodedTiffBytes
  );
  if (predictedDecodeBytes === null || predictedDecodeBytes > MAX_TIFF_BYTES) {
    throw new Error(
      'TIFF image is too large to save (' +
        width +
        '\u00d7' +
        height +
        '). ' +
        'Saving it would exceed the ' +
        MAX_TIFF_BYTES / 1_000_000 +
        ' MB TIFF reopen budget.'
    );
  }
}

function assertIfdWithinBudget(page: IfdTags, width: number, height: number, sourceByteLength: number) {
  assertPixelBudget(width, height, 'open');
  assertSamplesAgree(page);
  assertTilesAreUsable(page);
  const decodedByteBudget = predictDecodeBytes(page, width, height, sourceByteLength);
  assertByteBudget(decodedByteBudget, width, height);
  assertDecoderTagValues(page, width, height);
}

/**
 * UTIF's Deflate path materializes the entire inflated stream before copying it into the target
 * buffer. Stream directly into that already-budgeted target instead, rejecting any output chunk
 * that would cross the buffer boundary. UTIF performs endian conversion and predictors in the tail
 * of `_decompress`; calling the original with compression=1 over the in-place bytes preserves that
 * tail without running its unbounded Deflate branch again.
 */
function undoHorizontalPredictor(
  target: Uint8Array,
  targetOffset: number,
  rowBytes: number,
  rowCount: number,
  pixelsPerRow: number,
  samplesPerPixel: number,
  bitsPerSample: number
) {
  const bytesPerSample = bitsPerSample / 8;
  const sampleCount = pixelsPerRow * samplesPerPixel;
  for (let row = 0; row < rowCount; row += 1) {
    const rowOffset = targetOffset + row * rowBytes;
    for (let sample = samplesPerPixel; sample < sampleCount; sample += 1) {
      const offset = rowOffset + sample * bytesPerSample;
      const previousOffset = offset - samplesPerPixel * bytesPerSample;
      if (bitsPerSample === 8) {
        target[offset] = (target[offset] + target[previousOffset]) & 0xff;
      } else {
        const value = target[offset] | (target[offset + 1] << 8);
        const previous = target[previousOffset] | (target[previousOffset + 1] << 8);
        const restored = (value + previous) & 0xffff;
        target[offset] = restored & 0xff;
        target[offset + 1] = restored >>> 8;
      }
    }
  }
}

/** Decode one TIFF LZW segment with bounded dictionary and output storage. */
function decodeTiffLzwSegment(
  source: Uint8Array,
  target: Uint8Array,
  targetOffset: number,
  expectedOutputBytes: number
) {
  const targetEnd = targetOffset + expectedOutputBytes;
  if (
    !Number.isSafeInteger(targetOffset) ||
    targetOffset < 0 ||
    targetOffset > target.length ||
    !Number.isSafeInteger(expectedOutputBytes) ||
    expectedOutputBytes <= 0 ||
    expectedOutputBytes > target.length - targetOffset
  ) {
    throw new Error('TIFF LZW output has invalid target geometry.');
  }

  // Prefix and suffix links avoid UTIF's shared 2 MB phrase buffer, which valid streams can
  // exhaust as they grow KwKwK phrases. The decoder now uses a fixed dictionary and stack.
  const prefix = new Int16Array(4096);
  const suffix = new Uint8Array(4096);
  const phrase = new Uint8Array(4096);
  for (let code = 0; code < 256; code += 1) {
    suffix[code] = code;
  }

  let bitOffset = 0;
  let codeWidth = 9;
  let nextCode = 258;
  let previousCode = -1;
  let outputOffset = targetOffset;

  const readCode = () => {
    if (bitOffset + codeWidth > source.length * 8) {
      throw new Error('TIFF LZW stream exceeds its compressed segment.');
    }
    const byteOffset = bitOffset >>> 3;
    const value = (source[byteOffset] << 16) | ((source[byteOffset + 1] ?? 0) << 8) | (source[byteOffset + 2] ?? 0);
    const code = (value >>> (24 - (bitOffset & 7) - codeWidth)) & ((1 << codeWidth) - 1);
    bitOffset += codeWidth;
    return code;
  };

  let decodedFirstByte = 0;
  const buildPhrase = (code: number) => {
    let currentCode = code;
    let length = 0;
    while (currentCode >= 256) {
      if (currentCode >= nextCode || currentCode >= 4096 || length >= phrase.length - 1) {
        throw new Error('TIFF LZW dictionary code is invalid.');
      }
      phrase[length] = suffix[currentCode];
      length += 1;
      currentCode = prefix[currentCode];
    }
    if (currentCode < 0 || currentCode > 255 || length >= phrase.length) {
      throw new Error('TIFF LZW dictionary code is invalid.');
    }
    phrase[length] = currentCode;
    length += 1;
    decodedFirstByte = currentCode;
    return length;
  };

  while (true) {
    const code = readCode();
    if (code === 256) {
      codeWidth = 9;
      nextCode = 258;
      previousCode = -1;
      continue;
    }
    if (code === 257) {
      if (outputOffset - targetOffset !== expectedOutputBytes) {
        throw new Error('TIFF LZW output does not match its strip geometry.');
      }
      return;
    }

    if (previousCode < 0) {
      if (code >= 256) {
        throw new Error('TIFF LZW dictionary code is invalid.');
      }
      if (outputOffset >= targetEnd) {
        throw new Error('TIFF LZW output exceeds its target buffer.');
      }
      target[outputOffset] = code;
      outputOffset += 1;
      previousCode = code;
      continue;
    }

    const isNextCode = code === nextCode;
    if (code > nextCode || (isNextCode && nextCode >= 4096)) {
      throw new Error('TIFF LZW dictionary code is invalid.');
    }
    const decodedLength = buildPhrase(isNextCode ? previousCode : code);
    const firstByte = decodedFirstByte;
    const outputLength = decodedLength + (isNextCode ? 1 : 0);
    if (outputLength > targetEnd - outputOffset) {
      throw new Error('TIFF LZW output exceeds its target buffer.');
    }
    for (let index = decodedLength - 1; index >= 0; index -= 1) {
      target[outputOffset] = phrase[index];
      outputOffset += 1;
    }
    if (isNextCode) {
      target[outputOffset] = firstByte;
      outputOffset += 1;
    }

    if (nextCode < 4096) {
      prefix[nextCode] = previousCode;
      suffix[nextCode] = firstByte;
      nextCode += 1;
      // TIFF's LZW early-change boundary matches UTIF's `totl + 1 == 1 << bits` rule.
      if (codeWidth < 12 && nextCode + 1 === 1 << codeWidth) {
        codeWidth += 1;
      }
    }
    previousCode = code;
  }
}

function decodeImageWithBoundedCompression(buffer: ArrayBuffer, page: TiffPage) {
  const decoder = UTIF.decode as TiffDecodeWithDecompressor;
  const originalDecompress = decoder._decompress;
  if (typeof originalDecompress !== 'function') {
    throw new Error('TIFF decoder does not expose its decompressor');
  }

  const tags = page as unknown as IfdTags;
  const pageWidth = tagValue(tags, 't256');
  const pageHeight = tagValue(tags, 't257');
  if (pageWidth === undefined || pageHeight === undefined) {
    throw new Error('TIFF image has invalid dimensions');
  }

  const tileWidth = tagValue(tags, 't322');
  const tileHeight = tagValue(tags, 't323');
  const tiled = tileWidth !== undefined && tileHeight !== undefined;
  const declaredRowsPerStrip = tagValue(tags, 't278') ?? pageHeight;
  const effectiveRowsPerStrip = Math.min(declaredRowsPerStrip, pageHeight);
  const originalRowsPerStrip = tags.t278;

  const bitsPerPixel = () => {
    const bits = tagValues(tags, 't258');
    return bits ? Math.min(32, bits[0] as number) * bits.length : (tagValue(tags, 't277') ?? 1);
  };

  const compression = tagValue(tags, 't259') ?? 1;
  const offsetValues = tagValues(tags, tiled ? 't324' : 't273');
  const byteCountValues = tagValues(tags, tiled ? 't325' : 't279');
  if (!offsetValues) {
    throw new Error('TIFF raster segment offsets are missing.');
  }
  const expectedSegmentCount = tiled
    ? Math.ceil(pageWidth / tileWidth!) * Math.ceil(pageHeight / tileHeight!)
    : Math.ceil(pageHeight / effectiveRowsPerStrip);
  if (
    !Number.isSafeInteger(expectedSegmentCount) ||
    expectedSegmentCount !== offsetValues.length ||
    expectedSegmentCount > MAX_TIFF_SEGMENTS
  ) {
    throw new Error('TIFF raster segment count exceeds its decoder budget.');
  }

  const rasterBitsPerPixel = bitsPerPixel();
  const stripRowBytes = Math.ceil((pageWidth * rasterBitsPerPixel) / 8);
  const tileRowBytes = tiled ? Math.ceil((tileWidth! * rasterBitsPerPixel) / 8) : 0;
  if (
    !Number.isSafeInteger(rasterBitsPerPixel) ||
    rasterBitsPerPixel <= 0 ||
    !Number.isSafeInteger(stripRowBytes) ||
    stripRowBytes <= 0 ||
    (tiled && (!Number.isSafeInteger(tileRowBytes) || tileRowBytes <= 0))
  ) {
    throw new Error('TIFF raster segment geometry is malformed.');
  }

  const segments: Array<{
    sourceOffset: number;
    compressedLength: number;
    expectedOutputBytes: number;
    rowCount: number;
  }> = [];
  let totalCompressedBytes = 0;
  let totalSegmentOutputBytes = 0;
  for (let index = 0; index < expectedSegmentCount; index += 1) {
    const rowCount = tiled ? tileHeight! : Math.min(effectiveRowsPerStrip, pageHeight - index * effectiveRowsPerStrip);
    const rowBytes = tiled ? tileRowBytes : stripRowBytes;
    const expectedOutputBytes = rowBytes * rowCount;
    const sourceOffset = offsetValues[index] as number;
    const compressedLength = (byteCountValues?.[index] as number | undefined) ?? expectedOutputBytes;
    if (
      !Number.isSafeInteger(expectedOutputBytes) ||
      expectedOutputBytes <= 0 ||
      !Number.isSafeInteger(sourceOffset) ||
      sourceOffset < 0 ||
      !Number.isSafeInteger(compressedLength) ||
      compressedLength <= 0 ||
      sourceOffset > buffer.byteLength ||
      compressedLength > buffer.byteLength - sourceOffset
    ) {
      throw new Error('TIFF raster segment lies outside its source or target bounds.');
    }
    if (compression === 1 && compressedLength !== expectedOutputBytes) {
      throw new Error('TIFF uncompressed segment byte count does not match its geometry.');
    }
    if (compression === 5 && compressedLength > MAX_LZW_SEGMENT_BYTES) {
      throw new Error('TIFF LZW segment exceeds the decoder bit-offset limit.');
    }
    if (compression !== 1) {
      const segmentBudget = expectedOutputBytes * 4 + MAX_COMPRESSED_SEGMENT_OVERHEAD;
      if (!Number.isSafeInteger(segmentBudget) || compressedLength > segmentBudget) {
        throw new Error('TIFF compressed segment exceeds its decode budget.');
      }
    }
    totalCompressedBytes += compressedLength;
    totalSegmentOutputBytes += expectedOutputBytes;
    if (!Number.isSafeInteger(totalCompressedBytes) || !Number.isSafeInteger(totalSegmentOutputBytes)) {
      throw new Error('TIFF raster work exceeds its decode budget.');
    }
    segments.push({ sourceOffset, compressedLength, expectedOutputBytes, rowCount });
  }
  if (compression !== 1) {
    const totalCompressedBudget = Math.min(
      MAX_TIFF_BYTES,
      totalSegmentOutputBytes * 4 + MAX_COMPRESSED_SEGMENT_OVERHEAD
    );
    if (!Number.isSafeInteger(totalCompressedBudget) || totalCompressedBytes > totalCompressedBudget) {
      throw new Error('TIFF raster work exceeds its decode budget.');
    }
  }

  if (hasTag(tags, 't278')) {
    tags.t278 = [effectiveRowsPerStrip];
  }
  let segmentIndex = 0;

  const boundedDecompress: TiffDecompressor = (
    image,
    ifds,
    data,
    sourceOffset,
    compressedLength,
    compression,
    target,
    targetOffset,
    fillOrder
  ) => {
    const segment = segments[segmentIndex];
    if (!segment) {
      throw new Error('TIFF decoder requested more raster segments than its tags declare.');
    }
    segmentIndex += 1;
    if (
      sourceOffset !== segment.sourceOffset ||
      compression !== (tagValue(tags, 't259') ?? 1) ||
      (compression !== 1 && compressedLength !== segment.compressedLength)
    ) {
      throw new Error('TIFF decoder raster segment does not match its validated tags.');
    }
    sourceOffset = segment.sourceOffset;
    compressedLength = segment.compressedLength;
    if (
      !Number.isSafeInteger(sourceOffset) ||
      sourceOffset < 0 ||
      !Number.isSafeInteger(compressedLength) ||
      compressedLength < 0 ||
      sourceOffset > data.length ||
      compressedLength > data.length - sourceOffset
    ) {
      throw new Error('TIFF compressed segment is outside the source buffer.');
    }
    if (!Number.isSafeInteger(targetOffset) || targetOffset < 0 || targetOffset > target.length) {
      throw new Error('TIFF decompressed segment is outside the target buffer.');
    }

    const remaining = target.length - targetOffset;

    const originalWidth = image.width;
    const originalHeight = image.height;
    const imageTags = image as unknown as IfdTags;
    const originalImageRows = imageTags.t278;
    let rowBytes = 0;
    let rowCount = 0;

    if (tiled) {
      image.width = tileWidth!;
      image.height = tileHeight!;
      rowBytes = tileRowBytes;
      rowCount = tileHeight!;
      imageTags.t278 = [rowCount];
    } else {
      rowBytes = stripRowBytes;
      rowCount = segment.rowCount;
      if (
        !Number.isSafeInteger(rowBytes) ||
        rowBytes <= 0 ||
        targetOffset % rowBytes !== 0 ||
        targetOffset > target.length
      ) {
        throw new Error('TIFF strip geometry is malformed.');
      }
      imageTags.t278 = [rowCount];
    }

    const expectedOutputBytes = segment.expectedOutputBytes;
    const predictor = tagValue(tags, 't317') ?? 1;
    const samplesPerPixel = tagValue(tags, 't277') ?? 1;
    const sampleBits = tagValue(tags, 't258') ?? 1;

    const restoreGeometry = () => {
      image.width = originalWidth;
      image.height = originalHeight;
      if (originalImageRows === undefined) {
        delete imageTags.t278;
      } else {
        imageTags.t278 = originalImageRows;
      }
    };

    const applyPostprocessing = () => {
      // UTIF's tail also reconstructs Predictor 2. Keep its endian conversion, but mask the
      // predictor tag so the bounded implementation below is the only one that restores samples.
      const imageWithoutPredictor = new Proxy(image, {
        get: (view, property, receiver) => (property === 't317' ? undefined : Reflect.get(view, property, receiver)),
      });
      originalDecompress(imageWithoutPredictor, ifds, target, targetOffset, 0, 1, target, targetOffset, fillOrder);
      if (predictor === 2) {
        undoHorizontalPredictor(
          target,
          targetOffset,
          rowBytes,
          rowCount,
          tiled ? tileWidth! : pageWidth,
          samplesPerPixel,
          sampleBits
        );
      }
    };

    try {
      if (!Number.isSafeInteger(expectedOutputBytes) || expectedOutputBytes <= 0 || expectedOutputBytes > remaining) {
        throw new Error('TIFF decompressed segment has invalid geometry.');
      }
      if (expectedOutputBytes > remaining || (!tiled && rowBytes * rowCount !== expectedOutputBytes)) {
        throw new Error('TIFF decompressed segment has invalid geometry.');
      }

      if (compression === 1) {
        target.set(data.subarray(sourceOffset, sourceOffset + compressedLength), targetOffset);
        if (fillOrder === 2) {
          for (let index = targetOffset; index < targetOffset + expectedOutputBytes; index += 1) {
            target[index] = REVERSED_BYTE[target[index]];
          }
        }
        applyPostprocessing();
        return;
      }

      if (compression === 8) {
        const source = new Uint8Array(data.buffer, data.byteOffset + sourceOffset, compressedLength);
        const inflater = new Inflate({
          windowBits: 15,
          chunkSize: Math.max(1, Math.min(MAX_DEFLATE_CHUNK_BYTES, expectedOutputBytes)),
        });
        let bytesWritten = 0;
        inflater.onData = (chunk) => {
          if (chunk.length > expectedOutputBytes - bytesWritten) {
            throw new Error('TIFF Deflate output exceeds its target buffer.');
          }
          target.set(chunk, targetOffset + bytesWritten);
          bytesWritten += chunk.length;
        };

        const completed = inflater.push(source, true);
        if (!completed || inflater.err !== 0 || !inflater.ended) {
          const detail = inflater.msg ? ': ' + inflater.msg : '';
          throw new Error('Failed to decode TIFF Deflate stream' + detail + '.');
        }
        if (bytesWritten !== expectedOutputBytes) {
          throw new Error('TIFF Deflate output does not match its strip geometry.');
        }
        applyPostprocessing();
        return;
      }

      if (compression === 5) {
        const source = data.subarray(sourceOffset, sourceOffset + compressedLength);
        decodeTiffLzwSegment(source, target, targetOffset, expectedOutputBytes);
        applyPostprocessing();
        return;
      }

      if (compression === 32773) {
        let inputOffset = 0;
        let outputOffset = targetOffset;
        while (inputOffset < compressedLength) {
          const controlByte = data[sourceOffset + inputOffset];
          inputOffset += 1;
          const control = controlByte < 128 ? controlByte : controlByte - 256;
          if (control >= 0) {
            const count = control + 1;
            if (count > compressedLength - inputOffset) {
              throw new Error('TIFF PackBits literal exceeds its compressed segment.');
            }
            if (count > expectedOutputBytes - (outputOffset - targetOffset)) {
              throw new Error('TIFF PackBits output exceeds its target buffer.');
            }
            target.set(data.subarray(sourceOffset + inputOffset, sourceOffset + inputOffset + count), outputOffset);
            inputOffset += count;
            outputOffset += count;
          } else if (control >= -127) {
            if (inputOffset >= compressedLength) {
              throw new Error('TIFF PackBits repeat exceeds its compressed segment.');
            }
            const count = 1 - control;
            if (count > expectedOutputBytes - (outputOffset - targetOffset)) {
              throw new Error('TIFF PackBits output exceeds its target buffer.');
            }
            target.fill(data[sourceOffset + inputOffset], outputOffset, outputOffset + count);
            inputOffset += 1;
            outputOffset += count;
          }
        }
        if (outputOffset - targetOffset !== expectedOutputBytes) {
          throw new Error('TIFF PackBits output does not match its strip geometry.');
        }
        applyPostprocessing();
        return;
      }

      throw new Error('TIFF compression method ' + compression + ' is not supported.');
    } finally {
      restoreGeometry();
    }
  };

  decoder._decompress = boundedDecompress;
  try {
    UTIF.decodeImage(buffer, page);
    if (segmentIndex !== segments.length) {
      throw new Error('TIFF decoder did not consume all raster segments.');
    }
  } finally {
    decoder._decompress = originalDecompress;
    if (originalRowsPerStrip === undefined) {
      delete tags.t278;
    } else {
      tags.t278 = originalRowsPerStrip;
    }
  }
}

/** Convert supported TIFF ExtraSamples values into straight-alpha canvas pixels. */
function normalizeTiffRgba(page: IfdTags, rgba: Uint8Array): Uint8Array {
  if (tagValue(page, 't262') !== 2 || tagValue(page, 't277') !== 4) {
    return rgba;
  }
  const extraSample = tagValue(page, 't338');
  if (extraSample === 0) {
    for (let offset = 3; offset < rgba.length; offset += 4) {
      rgba[offset] = 255;
    }
    return rgba;
  }
  if (extraSample !== 1) {
    return rgba;
  }
  for (let offset = 0; offset < rgba.length; offset += 4) {
    const alpha = rgba[offset + 3];
    if (alpha === 0) {
      rgba[offset] = 0;
      rgba[offset + 1] = 0;
      rgba[offset + 2] = 0;
      continue;
    }
    rgba[offset] = Math.min(255, Math.round((rgba[offset] * 255) / alpha));
    rgba[offset + 1] = Math.min(255, Math.round((rgba[offset + 1] * 255) / alpha));
    rgba[offset + 2] = Math.min(255, Math.round((rgba[offset + 2] * 255) / alpha));
  }
  return rgba;
}

/** Convert RGB16 directly so associated alpha is normalized before low sample bytes are discarded. */
function convertTiffRgb16ToRgba(page: TiffPage, width: number, height: number): Uint8Array | undefined {
  const tags = page as unknown as IfdTags;
  if (tagValue(tags, 't262') !== 2 || tagValue(tags, 't258') !== 16) {
    return undefined;
  }
  const samplesPerPixel = tagValue(tags, 't277');
  const extraSample = samplesPerPixel === 4 ? tagValue(tags, 't338') : undefined;
  if (samplesPerPixel !== 4 || extraSample !== 1) {
    return undefined;
  }
  const data = tags.data;
  if (!(data instanceof Uint8Array) || data.byteLength !== width * height * samplesPerPixel * 2) {
    throw new Error('TIFF RGB16 raster has an invalid sample buffer.');
  }
  if (typeof tags.isLE !== 'boolean') {
    throw new Error('TIFF decoder did not identify the sample byte order.');
  }

  const hasAlpha = true;
  const associatedAlpha = true;
  const rgba = new Uint8Array(width * height * 4);
  // UTIF normalizes decoded 16-bit samples to little-endian; isLE records source file order.
  const readSample = (offset: number) => data[offset] | (data[offset + 1] << 8);
  const to8Bit = (sample: number) => Math.round((sample * 255) / 65535);

  for (let pixel = 0; pixel < width * height; pixel += 1) {
    const sourceOffset = pixel * samplesPerPixel * 2;
    const targetOffset = pixel * 4;
    const alpha = hasAlpha ? readSample(sourceOffset + 6) : 65535;
    let red = readSample(sourceOffset);
    let green = readSample(sourceOffset + 2);
    let blue = readSample(sourceOffset + 4);
    if (associatedAlpha) {
      if (alpha === 0) {
        red = 0;
        green = 0;
        blue = 0;
      } else {
        red = Math.min(65535, Math.round((red * 65535) / alpha));
        green = Math.min(65535, Math.round((green * 65535) / alpha));
        blue = Math.min(65535, Math.round((blue * 65535) / alpha));
      }
    }
    rgba[targetOffset] = to8Bit(red);
    rgba[targetOffset + 1] = to8Bit(green);
    rgba[targetOffset + 2] = to8Bit(blue);
    rgba[targetOffset + 3] = hasAlpha ? to8Bit(alpha) : 255;
  }
  return rgba;
}

function tiffPageToRgba(page: TiffPage, width: number, height: number): Uint8Array {
  const rgb16 = convertTiffRgb16ToRgba(page, width, height);
  return rgb16 ?? normalizeTiffRgba(page as unknown as IfdTags, UTIF.toRGBA8(page));
}

/**
 * Orientation (TIFF 6.0 tag 274) is optional metadata. Absent, malformed (not exactly one value) or outside 1..8 all
 * read as 1, the stored orientation, so a file that opens today keeps opening exactly as it does.
 */
function readIfdOrientation(page: IfdTags): number {
  const values = tagValues(page, 't274');
  const value = values?.length === 1 ? tagValue(page, 't274') : undefined;
  return value !== undefined && Number.isInteger(value) && value >= 1 && value <= 8 ? value : 1;
}

/** Orientations 5 to 8 turn the image a quarter turn, so the visual width is the stored height. */
const swapsAxes = (orientation: number) => orientation >= 5;

/**
 * Write the stored pixels into the destination raster in their visual position. Each stored pixel (x, y) lands at
 * `start + x * xStep + y * yStep` (in pixels) of a row-major raster as wide as the visual width.
 * TIFF 6.0 names where the stored row 0 and column 0 sit: 2 mirrors columns, 3 turns 180 degrees, 4 mirrors rows,
 * 5 transposes, 6 turns 90 degrees clockwise, 7 transverses, 8 turns 90 degrees counter-clockwise.
 */
function copyOrientedRgba(
  target: Uint8ClampedArray,
  data: Uint8Array,
  width: number,
  height: number,
  orientation: number
) {
  const visualWidth = swapsAxes(orientation) ? height : width;
  const steps: Record<number, [start: number, xStep: number, yStep: number]> = {
    2: [width - 1, -1, visualWidth],
    3: [(height - 1) * visualWidth + width - 1, -1, -visualWidth],
    4: [(height - 1) * visualWidth, 1, -visualWidth],
    5: [0, visualWidth, 1],
    6: [height - 1, visualWidth, -1],
    7: [(width - 1) * visualWidth + height - 1, -visualWidth, -1],
    8: [(width - 1) * visualWidth, -visualWidth, 1],
  };
  const [start, xStep, yStep] = steps[orientation];
  let source = 0;
  for (let y = 0; y < height; y += 1) {
    let destination = start + y * yStep;
    for (let x = 0; x < width; x += 1) {
      const offset = destination * 4;
      target[offset] = data[source];
      target[offset + 1] = data[source + 1];
      target[offset + 2] = data[source + 2];
      target[offset + 3] = data[source + 3];
      source += 4;
      destination += xStep;
    }
  }
}

/**
 * View the decoded raster as ImageData without copying it; `putImageData` only reads it. Null where the
 * platform cannot (no constructor, or a buffer it refuses), and the caller copies as before.
 */
function viewAsImageData(data: Uint8Array, width: number, height: number): ImageData | null {
  try {
    const view = new Uint8ClampedArray(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
    return new ImageData(view, width, height);
  } catch {
    return null;
  }
}

function copyTiffRgbaToCanvas(
  context: CanvasRenderingContext2D,
  data: Uint8Array,
  width: number,
  height: number,
  orientation: number
) {
  const swapped = swapsAxes(orientation);
  let imageData = orientation === 1 ? viewAsImageData(data, width, height) : null;
  if (!imageData) {
    imageData = context.createImageData(swapped ? height : width, swapped ? width : height);
    if (orientation === 1) imageData.data.set(data);
    else copyOrientedRgba(imageData.data, data, width, height, orientation);
  }
  context.putImageData(imageData, 0, 0);
}

function tiffRgbaToCanvas(data: Uint8Array, width: number, height: number, orientation: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  try {
    canvas.width = swapsAxes(orientation) ? height : width;
    canvas.height = swapsAxes(orientation) ? width : height;
    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('Unable to create a canvas for TIFF decoding');
    }
    copyTiffRgbaToCanvas(context, data, width, height, orientation);
  } catch (error) {
    retireScratch(canvas);
    throw error;
  }
  return canvas;
}

/** Encode the raster through a Blob URL so large inputs do not create a base64 data URI. */
function tiffCanvasToImage(canvas: HTMLCanvasElement, checkWanted?: () => void): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    let objectUrl: string | undefined;
    const revokeObjectUrl = () => {
      if (objectUrl === undefined) {
        return;
      }
      const allocatedUrl = objectUrl;
      objectUrl = undefined;
      try {
        URL.revokeObjectURL(allocatedUrl);
      } catch {
        // Releasing an already-revoked browser URL must not hide the image result.
      }
    };

    try {
      canvas.toBlob((blob) => {
        // The finished Blob does not need the canvas. It goes back before the image loads: a full-size raster each.
        const givenBack = retireScratch(canvas);
        try {
          checkWanted?.();
          if (!blob) {
            reject(new Error('Failed to encode TIFF image as PNG'));
            return;
          }
          if (!givenBack) {
            reject(new Error('Unable to release the canvas used for TIFF decoding'));
            return;
          }
          // Another raster of the page may have become owed while the encoder ran: load nothing on top of it. The retry
          // runs outside code, so ask again whether the file is still wanted.
          const owed = () => reject(new Error('Physical memory retirement is unsettled'));
          if (pageView().retryUnsettledMemory()) return owed();
          checkWanted?.();
          if (pageView().hasUnsettledMemory()) return owed();
          const imageUrl = URL.createObjectURL(blob);
          objectUrl = imageUrl;
          const image = new Image();
          image.onload = () => {
            revokeObjectUrl();
            resolve(image);
          };
          image.onerror = () => {
            revokeObjectUrl();
            reject(new Error('Failed to decode TIFF image'));
          };
          image.src = imageUrl;
        } catch (error) {
          revokeObjectUrl();
          reject(error instanceof Error ? error : new Error('Failed to decode TIFF image'));
        }
      }, 'image/png');
    } catch (error) {
      retireScratch(canvas);
      revokeObjectUrl();
      reject(error instanceof Error ? error : new Error('Failed to encode TIFF image as PNG'));
    }
  });
}

/**
 * Read dimensions directly from the first IFD before `UTIF.decodeImage` allocates its page buffer.
 * Missing, empty, or invalid dimension tags are rejected before that allocation begins.
 */
function readIfdDimensions(page: IfdTags): [number, number] {
  const widthValues = assertIntegerTagValues(page, 't256', { minimum: 1, scalar: true });
  const heightValues = assertIntegerTagValues(page, 't257', { minimum: 1, scalar: true });
  if (!widthValues || !heightValues) {
    throw new Error('TIFF image has invalid dimensions');
  }

  return [widthValues[0] as number, heightValues[0] as number];
}

export async function loadTiffFile(file: Blob, checkWanted?: () => void): Promise<HTMLImageElement> {
  if (!Number.isSafeInteger(file.size) || file.size > MAX_TIFF_BYTES) {
    throw new Error(`TIFF file is too large to open (${file.size} bytes). Maximum is ${MAX_TIFF_BYTES} bytes.`);
  }
  checkWanted?.();
  let buffer: ArrayBuffer | null;
  try {
    buffer = await file.arrayBuffer();
  } finally {
    // The payload read owns its work until settlement. Do not start parsing a stale read.
    checkWanted?.();
  }
  const pages = decodeWithBoundedIfdReader(buffer);
  let page = pages[0] as (TiffPage & IfdTags) | undefined;

  if (!page) {
    throw new Error('TIFF file contains no image pages');
  }

  // Validate source dimensions before UTIF copies them onto the page or allocates its raster.
  const [width, height] = readIfdDimensions(page);
  assertIfdWithinBudget(page, width, height, buffer.byteLength);
  const orientation = readIfdOrientation(page);

  decodeImageWithBoundedCompression(buffer, page);
  if (page.width !== width || page.height !== height) {
    throw new Error('TIFF image has invalid dimensions');
  }
  buffer = null;
  let rgba: Uint8Array | null = tiffPageToRgba(page, width, height);
  if (rgba.byteLength !== width * height * 4) {
    throw new Error('TIFF image conversion produced an invalid RGBA buffer.');
  }
  delete (page as IfdTags).data;
  page = undefined;
  pages.length = 0;
  const canvas = tiffRgbaToCanvas(rgba, width, height, orientation);
  rgba = null;
  return tiffCanvasToImage(canvas, checkWanted).catch((error: unknown) => {
    checkWanted?.();
    throw error;
  });
}

export async function encodeTiff(canvas: HTMLCanvasElement): Promise<Blob> {
  // The pixel ceiling is the whole of the save-side budget, and this is the only place that
  // says so. The same reasoning as the loader: whatever this build writes, it has to be able to
  // read back, so a canvas the app will not create is refused here rather than saved into a file
  // `loadTiffFile` then rejects. `getImageData` below hands UTIF four bytes per pixel and UTIF's
  // own IFD declares `t258: [8, 8, 8, 8]`, so the raster the encoder builds is exactly
  // `width * height * 4` — and at the pixel ceiling that is `MAX_TIFF_PIXELS * 4`, half of
  // `MAX_TIFF_BYTES`, so the byte ceiling provably cannot bind and a second guard on it would
  // be a check no input can fail.
  assertPixelBudget(canvas.width, canvas.height, 'save');
  assertEncodedTiffFitsDecodeBudget(canvas.width, canvas.height);

  const context = canvas.getContext('2d');
  if (!context) {
    throw new Error('Unable to read canvas pixels for TIFF encoding');
  }

  const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
  // `getImageData` yields unassociated (straight) alpha, but UTIF's default IFD declares
  // ExtraSamples (tag 338) as 1 — associated, i.e. premultiplied. Every reader that honours
  // the tag then multiplies the colour by alpha a second time, so feathered edges and soft
  // masks gain a dark halo in Photoshop, Lightroom and Preview. Declare 2, the truth.
  const buffer = UTIF.encodeImage(data, canvas.width, canvas.height, { t338: [2] });
  return new Blob([buffer], { type: 'image/tiff' });
}
