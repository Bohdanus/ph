import generateCss from 'css-tree/generator';
import parseCss from 'css-tree/parser';
import walkCss from 'css-tree/walker';
import type { ImageUploadResponse } from './useFile.tsx';
import { resolveImageFormat, withFileExtension } from '../constants/imageFormats.ts';
import { MAX_CREATABLE_DOCUMENT_PIXELS } from './raster-utils.ts';
import { checkPngHeader } from './png-header-check.ts';
import type { DocumentResolution } from './document-resolution.ts';
import { readRasterResolution, withRasterResolution } from './raster-density.ts';
import { pageView } from './open-physical-scope.ts';
import { MAX_SVG_SOURCE_BYTES } from './svg-utils.ts';

const TIFF_MIME_TYPES = new Set(['image/tif', 'image/tiff', 'image/x-tiff']);
const BMP_MIME_TYPES = new Set(['image/bmp', 'image/x-bmp', 'image/x-ms-bmp']);
const ICO_MIME_TYPES = new Set(['image/ico', 'image/x-icon', 'image/vnd.microsoft.icon']);
const BROWSER_IMAGE_EXTENSIONS = /\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp)$/i;
const GIF_HEADER_BYTES = 13;
// Opening a GIF has no encoded file-size limit, so this bounds the preflight walk. A full data sub-block is 256 bytes on
// the wire, so 2^20 counted blocks admit about 256 MiB of ordinary animation (the size of the JPEG scan bound), while a
// file of tiny sub-blocks is still refused after a fixed amount of work.
const MAX_GIF_BLOCKS = 1_048_576;
const SVG_DEFAULT_WIDTH = 300;
const SVG_DEFAULT_HEIGHT = 150;
const MAX_PNG_CHUNKS = 65_536;
const MAX_WEBP_CHUNKS = 65_536;
const MAX_JPEG_SEGMENTS = 65_536;
const MAX_JPEG_FIRST_SCAN_BYTES = 256 * 1024 * 1024;
const BLOB_HEADER_PAGE_BYTES = 64 * 1024;
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
const XML_NAMESPACE = 'http://www.w3.org/XML/1998/namespace';

const XLINK_NAMESPACE = 'http://www.w3.org/1999/xlink';
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const MAX_CSS_ANALYSIS_NODES = 20_000;
const MAX_CSS_ANALYSIS_SOURCE_CHARACTERS = 4 * 1024 * 1024;
const MAX_CSS_ANALYSIS_VALUE_CHARACTERS = 8 * 1024 * 1024;
const MAX_CSS_VARIABLE_REFERENCES = 50_000;
const CSS_URL_FUNCTIONS = new Set(['url']);
const CSS_IMAGE_STRING_FUNCTIONS = new Set(['image-set', '-webkit-image-set', 'image']);
const CSS_RESOURCE_PROPERTIES = new Set([
  'background',
  'background-image',
  'border-image',
  'border-image-source',
  'clip-path',
  'content',
  'cursor',
  'fill',
  'filter',
  'list-style',
  'list-style-image',
  'marker',
  'marker-end',
  'marker-mid',
  'marker-start',
  'mask',
  'mask-border',
  'mask-border-source',
  'mask-image',
  'offset',
  'offset-path',
  'shape-outside',
  'src',
  'stroke',
  '-webkit-clip-path',
  '-moz-mask',
  '-moz-mask-image',
  '-webkit-border-image',
  '-webkit-border-image-source',
  '-webkit-filter',
  '-webkit-mask',
  '-webkit-mask-box-image',
  '-webkit-mask-box-image-source',
  '-webkit-mask-image',
]);

type CssWalkRecord = Record<string, unknown> & { type: string };

const asCssWalkRecord = (value: unknown): CssWalkRecord | null => {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  return typeof record.type === 'string' ? (record as CssWalkRecord) : null;
};

const cssWalkStringField = (node: CssWalkRecord, field: string): string | null =>
  typeof node[field] === 'string' ? (node[field] as string) : null;

const cssWalkChildren = (node: CssWalkRecord): unknown[] | null => {
  const children = node.children;
  if (typeof children !== 'object' || children === null) return null;
  const toArray = (children as Record<string, unknown>).toArray;
  if (typeof toArray !== 'function') return null;
  const result = toArray.call(children);
  return Array.isArray(result) ? result : null;
};

// These nodes are returned by parseCss; the narrow runtime record guard above ensures that
// malformed walker values fail closed before generation. Keep this cast at the generator boundary
// because walkCss's callback is intentionally treated as unknown here.
const generateCssFromParsedNode = (node: CssWalkRecord): string =>
  generateCss(node as unknown as Parameters<typeof generateCss>[0]);

const CSS_INERT_VARIABLE_PROPERTIES = new Set([
  'background-color',
  'block-size',
  'color',
  'color-interpolation',
  'color-interpolation-filters',
  'color-rendering',
  'display',
  'dominant-baseline',
  'fill-opacity',
  'fill-rule',
  'flood-color',
  'flood-opacity',
  'font',
  'font-family',
  'font-size',
  'font-style',
  'font-weight',
  'height',
  'inline-size',
  'margin',
  'margin-block',
  'margin-block-end',
  'margin-block-start',
  'margin-bottom',
  'margin-inline',
  'margin-inline-end',
  'margin-inline-start',
  'margin-left',
  'margin-right',
  'margin-top',
  'max-block-size',
  'max-height',
  'max-inline-size',
  'max-width',
  'min-block-size',
  'min-height',
  'min-inline-size',
  'min-width',
  'opacity',
  'paint-order',
  'pointer-events',
  'shape-rendering',
  'stop-color',
  'stop-opacity',
  'stroke-opacity',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-miterlimit',
  'stroke-width',
  'text-anchor',
  'transform',
  'vector-effect',
  'visibility',
  'width',
]);
const SVG_URL_PRESENTATION_ATTRIBUTES = new Set([
  'background-image',
  'clip-path',
  'cursor',
  'fill',
  'filter',
  'marker',
  'marker-end',
  'marker-mid',
  'marker-start',
  'mask',
  'mask-image',
  'stroke',
]);
const SVG_VECTOR_URL_PROPERTIES = new Set([
  'clip-path',
  'fill',
  'filter',
  'marker',
  'marker-end',
  'marker-mid',
  'marker-start',
  'mask',
  'mask-image',
  'offset',
  'offset-path',
  'stroke',
]);
const SVG_HREF_RESOURCE_ELEMENTS = new Set([
  'filter',
  'image',
  'lineargradient',
  'marker',
  'mask',
  'mpath',
  'pattern',
  'radialgradient',
  'textpath',
  'use',
]);
const HTML_RESOURCE_ATTRIBUTES = new Map([
  ['audio', new Set(['src'])],
  ['embed', new Set(['src'])],
  ['frame', new Set(['src'])],
  ['iframe', new Set(['src'])],
  ['img', new Set(['src', 'srcset'])],
  ['input', new Set(['src'])],
  ['link', new Set(['href'])],
  ['object', new Set(['data'])],
  ['script', new Set(['src'])],
  ['source', new Set(['src', 'srcset'])],
  ['track', new Set(['src'])],
  ['video', new Set(['poster', 'src'])],
]);

type CssCustomPropertyDefinition = {
  value: string;
  dataBaseInScope: boolean;
  references: string[];
};

type CssVariableSink = {
  property: string;
  dataBaseInScope: boolean;
  references: string[];
};

type CssResourceAnalysis = {
  customProperties: Map<string, CssCustomPropertyDefinition[]>;
  sinks: CssVariableSink[];
  nodeCount: number;
  sourceCharacters: number;
  valueCharactersParsed: number;
  variableReferenceCount: number;
};

function asciiAt(signature: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...signature.subarray(offset, offset + length));
}

function mimeEssence(value: string): string {
  return value.split(';', 1)[0].trim().toLowerCase();
}

/**
 * `isWanted` (PEWORK-1642) is asked before each page is read from the Blob: a preflight of a file nobody wants any more stops at
 * its next read instead of walking up to tens of thousands of chunk headers. A page read that has started is not stopped.
 */
function createBlobHeaderReader(
  blob: Blob,
  boundary: number,
  pageBytes = BLOB_HEADER_PAGE_BYTES,
  isWanted?: () => boolean
) {
  let pageStart = -1;
  let page = new Uint8Array();

  return async (offset: number, length: number): Promise<Uint8Array> => {
    const end = offset + length;
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      !Number.isSafeInteger(end) ||
      offset < 0 ||
      length < 0 ||
      end > boundary ||
      boundary > blob.size
    ) {
      throw new Error('Image header exceeds its container boundary');
    }
    if (offset < pageStart || end > pageStart + page.length) {
      checkImageRequest(isWanted);
      pageStart = offset;
      page = new Uint8Array(await blob.slice(offset, Math.min(boundary, offset + pageBytes)).arrayBuffer());
    }
    const pageOffset = offset - pageStart;
    if (pageOffset + length > page.length) throw new Error('Image header is truncated');
    return page.subarray(pageOffset, pageOffset + length);
  };
}

function readUint32LittleEndian(bytes: Uint8Array, offset = 0): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, true);
}

function readUint24LittleEndian(bytes: Uint8Array, offset = 0): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16);
}

function assertWithinDocumentPixelBudget(width: number, height: number, format: 'JPEG' | 'WebP'): void {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`${format} image has invalid dimensions`);
  }
  const pixels = width * height;
  if (!Number.isSafeInteger(pixels) || pixels > MAX_CREATABLE_DOCUMENT_PIXELS) {
    throw new Error(
      `${format} image is too large to open (${width}×${height}). Maximum is ${MAX_CREATABLE_DOCUMENT_PIXELS} pixels.`
    );
  }
}

type WebpDimensions = { width: number; height: number; alphaUsed?: boolean };

function webpVp8Dimensions(header: Uint8Array, chunkSize: number): WebpDimensions {
  if (chunkSize < 10 || header.length < 10) throw new Error('WebP image has a truncated VP8 frame header');
  if (header[3] !== 0x9d || header[4] !== 0x01 || header[5] !== 0x2a) {
    throw new Error('WebP image has an invalid VP8 key-frame signature');
  }
  const frameTag = header[0]! | (header[1]! << 8) | (header[2]! << 16);
  const isKeyFrame = (frameTag & 1) === 0;
  const version = (frameTag >>> 1) & 0x07;
  const isShown = ((frameTag >>> 4) & 1) === 1;
  const firstPartitionSize = frameTag >>> 5;
  if (!isKeyFrame || version > 3 || !isShown || firstPartitionSize > chunkSize - 10) {
    throw new Error('WebP image has an invalid VP8 frame header');
  }
  const width = (header[6]! | (header[7]! << 8)) & 0x3fff;
  const height = (header[8]! | (header[9]! << 8)) & 0x3fff;
  return { width, height };
}

function webpVp8lDimensions(header: Uint8Array, chunkSize: number): WebpDimensions {
  if (chunkSize < 5 || header.length < 5 || header[0] !== 0x2f) {
    throw new Error('WebP image has an invalid VP8L header');
  }
  const packedDimensions = readUint32LittleEndian(header, 1);
  if (packedDimensions >>> 29 !== 0) throw new Error('WebP image has an unsupported VP8L version');
  return {
    width: (packedDimensions & 0x3fff) + 1,
    height: ((packedDimensions >>> 14) & 0x3fff) + 1,
    alphaUsed: ((packedDimensions >>> 28) & 1) !== 0,
  };
}

async function preflightWebpAnimationFrame(
  readHeader: (offset: number, length: number) => Promise<Uint8Array>,
  consumeChunk: () => void,
  payloadOffset: number,
  payloadEnd: number,
  canvasDimensions: { width: number; height: number }
): Promise<boolean> {
  if (payloadEnd - payloadOffset < 16) throw new Error('WebP image has a truncated animation frame');
  const frameHeader = await readHeader(payloadOffset, 16);
  const x = readUint24LittleEndian(frameHeader, 0) * 2;
  const y = readUint24LittleEndian(frameHeader, 3) * 2;
  const width = readUint24LittleEndian(frameHeader, 6) + 1;
  const height = readUint24LittleEndian(frameHeader, 9) + 1;
  if ((frameHeader[15]! & 0xfc) !== 0) {
    throw new Error('WebP animation frame has nonzero reserved flags');
  }
  if (x + width > canvasDimensions.width || y + height > canvasDimensions.height) {
    throw new Error('WebP animation frame exceeds its canvas');
  }

  let offset = payloadOffset + 16;
  let alphaSeen = false;
  let bitstreamDimensions: WebpDimensions | undefined;
  while (offset < payloadEnd) {
    consumeChunk();
    if (offset + 8 > payloadEnd) throw new Error('WebP animation frame has a truncated subchunk');
    const chunkHeader = await readHeader(offset, 8);
    const chunkType = asciiAt(chunkHeader, 0, 4);
    const chunkSize = readUint32LittleEndian(chunkHeader, 4);
    const dataOffset = offset + 8;
    const dataEnd = dataOffset + chunkSize;
    const paddedEnd = dataEnd + (chunkSize % 2);
    if (!Number.isSafeInteger(dataEnd) || paddedEnd > payloadEnd) {
      throw new Error('WebP animation frame has an invalid subchunk boundary');
    }
    if (chunkSize % 2 === 1 && (await readHeader(dataEnd, 1))[0] !== 0) {
      throw new Error('WebP animation frame has an invalid RIFF padding byte');
    }

    if (chunkType === 'ALPH') {
      if (alphaSeen || bitstreamDimensions || chunkSize < 1) {
        throw new Error('WebP animation frame has an invalid alpha subchunk');
      }
      alphaSeen = true;
    } else if (chunkType === 'VP8 ' || chunkType === 'VP8L') {
      if (bitstreamDimensions || (chunkType === 'VP8L' && alphaSeen)) {
        throw new Error('WebP animation frame has an invalid bitstream sequence');
      }
      bitstreamDimensions =
        chunkType === 'VP8 '
          ? webpVp8Dimensions(await readHeader(dataOffset, 10), chunkSize)
          : webpVp8lDimensions(await readHeader(dataOffset, 5), chunkSize);
      if (bitstreamDimensions.width !== width || bitstreamDimensions.height !== height) {
        throw new Error('WebP animation frame dimensions do not match its frame header');
      }
    } else if (!bitstreamDimensions) {
      throw new Error('WebP animation frame has an unsupported subchunk before its bitstream');
    }

    offset = paddedEnd;
  }
  if (offset !== payloadEnd || !bitstreamDimensions) {
    throw new Error('WebP animation frame has no complete image bitstream');
  }
  return alphaSeen || bitstreamDimensions.alphaUsed === true;
}

async function preflightWebp(file: File, isWanted?: () => boolean): Promise<void> {
  const signature = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (signature.length < 12 || asciiAt(signature, 0, 4) !== 'RIFF' || asciiAt(signature, 8, 4) !== 'WEBP') {
    throw new Error('WebP image has an invalid RIFF header');
  }
  const riffSize = readUint32LittleEndian(signature, 4);
  const riffEnd = riffSize + 8;
  if (riffSize < 12 || riffSize % 2 !== 0 || !Number.isSafeInteger(riffEnd) || riffEnd > file.size) {
    throw new Error('WebP image has an invalid RIFF size');
  }

  const readHeader = createBlobHeaderReader(file, riffEnd, undefined, isWanted);
  let offset = 12;
  let chunkCount = 0;
  let isExtended = false;
  let hasAnimation = false;
  let hasAnimationControl = false;
  let animationFrameCount = 0;
  let sawAlpha = false;
  let sawIccp = false;
  let sawExif = false;
  let sawXmp = false;
  let imageDataSeen = false;
  let imageHasAlpha = false;
  let canvasDimensions: { width: number; height: number } | undefined;
  let imageDimensions: WebpDimensions | undefined;

  while (offset < riffEnd) {
    if (++chunkCount > MAX_WEBP_CHUNKS || offset + 8 > riffEnd) {
      throw new Error('WebP image has an invalid or excessive chunk sequence');
    }
    const firstChunk = chunkCount === 1;
    const chunkHeader = await readHeader(offset, 8);
    const chunkType = asciiAt(chunkHeader, 0, 4);
    const chunkSize = readUint32LittleEndian(chunkHeader, 4);
    const payloadOffset = offset + 8;
    const payloadEnd = payloadOffset + chunkSize;
    const paddedEnd = payloadEnd + (chunkSize % 2);
    if (!Number.isSafeInteger(payloadEnd) || paddedEnd > riffEnd) {
      throw new Error('WebP image has an invalid chunk boundary');
    }
    if (chunkSize % 2 === 1 && (await readHeader(payloadEnd, 1))[0] !== 0) {
      throw new Error('WebP image has an invalid RIFF padding byte');
    }

    if (firstChunk) {
      if (chunkType === 'VP8X') {
        if (chunkSize !== 10) throw new Error('WebP image has an invalid VP8X header');
        const vp8x = await readHeader(payloadOffset, 10);
        const flags = vp8x[0]!;
        if ((flags & 0xc1) !== 0 || vp8x[1] !== 0 || vp8x[2] !== 0 || vp8x[3] !== 0) {
          throw new Error('WebP image has invalid reserved VP8X bits');
        }
        hasAnimation = (flags & 0x02) !== 0;
        canvasDimensions = {
          width: readUint24LittleEndian(vp8x, 4) + 1,
          height: readUint24LittleEndian(vp8x, 7) + 1,
        };
        assertWithinDocumentPixelBudget(canvasDimensions.width, canvasDimensions.height, 'WebP');
        isExtended = true;
      } else if (chunkType === 'VP8 ') {
        imageDimensions = webpVp8Dimensions(await readHeader(payloadOffset, 10), chunkSize);
        assertWithinDocumentPixelBudget(imageDimensions.width, imageDimensions.height, 'WebP');
      } else if (chunkType === 'VP8L') {
        imageDimensions = webpVp8lDimensions(await readHeader(payloadOffset, 5), chunkSize);
        assertWithinDocumentPixelBudget(imageDimensions.width, imageDimensions.height, 'WebP');
      } else {
        throw new Error('WebP image has an unsupported first chunk');
      }
    } else {
      if (chunkType === 'VP8X') throw new Error('WebP image contains a duplicate VP8X chunk');
      if (chunkType === 'ANIM') {
        if (!hasAnimation) {
          // The WebP container specification says to ignore ANIM when its VP8X feature flag is unset.
        } else if (hasAnimationControl || chunkSize !== 6) {
          throw new Error('WebP image has an invalid animation control chunk');
        } else {
          hasAnimationControl = true;
        }
      } else if (chunkType === 'ANMF') {
        if (!hasAnimation || !hasAnimationControl || !canvasDimensions) {
          throw new Error('WebP image has an animation frame without animation control');
        }
        imageHasAlpha ||= await preflightWebpAnimationFrame(
          readHeader,
          () => {
            if (++chunkCount > MAX_WEBP_CHUNKS) {
              throw new Error('WebP image has an excessive chunk sequence');
            }
          },
          payloadOffset,
          payloadEnd,
          canvasDimensions
        );
        animationFrameCount += 1;
        imageDataSeen = true;
      }
      if (hasAnimation && (chunkType === 'VP8 ' || chunkType === 'VP8L')) {
        throw new Error('Animated WebP image has a top-level image bitstream');
      }
      if (!hasAnimation && (chunkType === 'VP8 ' || chunkType === 'VP8L')) {
        if (imageDimensions) throw new Error('WebP image contains multiple image bitstreams');
        if (sawAlpha && chunkType !== 'VP8 ') {
          throw new Error('WebP alpha subchunk must precede a lossy VP8 bitstream');
        }
        imageDataSeen = true;
        imageDimensions =
          chunkType === 'VP8 '
            ? webpVp8Dimensions(await readHeader(payloadOffset, 10), chunkSize)
            : webpVp8lDimensions(await readHeader(payloadOffset, 5), chunkSize);
        imageHasAlpha = imageDimensions.alphaUsed === true;
        assertWithinDocumentPixelBudget(imageDimensions.width, imageDimensions.height, 'WebP');
        if (
          canvasDimensions &&
          (imageDimensions.width !== canvasDimensions.width || imageDimensions.height !== canvasDimensions.height)
        ) {
          throw new Error('WebP image dimensions do not match its VP8X canvas');
        }
      }

      if (chunkType === 'ICCP') {
        if (!isExtended || sawIccp || sawAlpha || imageDataSeen || hasAnimationControl || animationFrameCount > 0) {
          throw new Error('WebP image has an ICC profile in an invalid position');
        }
        sawIccp = true;
      } else if (chunkType === 'ALPH') {
        if (!isExtended || hasAnimation || sawAlpha || imageDataSeen || chunkSize < 1) {
          throw new Error('WebP image has an alpha chunk in an invalid position');
        }
        sawAlpha = true;
      } else if (chunkType === 'EXIF') {
        if (!isExtended || sawExif) throw new Error('WebP image has EXIF in an invalid position');
        sawExif = true;
      } else if (chunkType === 'XMP ') {
        if (!isExtended || sawXmp) throw new Error('WebP image has XMP in an invalid position');
        sawXmp = true;
      }
    }

    offset = paddedEnd;
  }

  const validAnimation = hasAnimation && hasAnimationControl && animationFrameCount > 0 && !imageDimensions;
  const validStillImage = !hasAnimation && imageDimensions != null;
  const featureFlags = isExtended ? (await readHeader(20, 1))[0]! : 0;
  if (
    isExtended &&
    (((featureFlags & 0x20) !== 0) !== sawIccp ||
      ((featureFlags & 0x10) !== 0) !== (sawAlpha || imageHasAlpha) ||
      ((featureFlags & 0x08) !== 0) !== sawExif ||
      ((featureFlags & 0x04) !== 0) !== sawXmp)
  ) {
    throw new Error('WebP VP8X feature flags do not match the image chunks');
  }
  if (offset !== riffEnd || (!validAnimation && !validStillImage) || (isExtended && !canvasDimensions)) {
    throw new Error('WebP image has an incomplete chunk sequence');
  }
}

const JPEG_SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
const JPEG_DIFFERENTIAL_SOF_MARKERS = new Set([0xc5, 0xc6, 0xc7, 0xcd, 0xce, 0xcf]);
const JPEG_STANDALONE_MARKERS = new Set([0xd8, 0xd9, 0x01, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7]);

async function readJpegFrameDimensions(
  readHeader: (offset: number, length: number) => Promise<Uint8Array>,
  lengthOffset: number,
  segmentLength: number
): Promise<{ width: number; height: number }> {
  const framePrefix = await readHeader(lengthOffset + 2, Math.min(segmentLength - 2, 6));
  if (framePrefix.length < 6) throw new Error('JPEG image has a truncated frame header');
  const componentCount = framePrefix[5]!;
  if (componentCount === 0 || segmentLength !== 8 + 3 * componentCount) {
    throw new Error('JPEG image has an invalid frame header length');
  }
  return {
    height: (framePrefix[1]! << 8) | framePrefix[2]!,
    width: (framePrefix[3]! << 8) | framePrefix[4]!,
  };
}

async function rejectJpegDnlInFirstScan(
  readHeader: (offset: number, length: number) => Promise<Uint8Array>,
  scanOffset: number,
  fileSize: number
): Promise<void> {
  let offset = scanOffset;
  let scannedBytes = 0;
  let previousByteWasMarkerPrefix = false;
  while (offset < fileSize) {
    const page = await readHeader(
      offset,
      Math.min(BLOB_HEADER_PAGE_BYTES, fileSize - offset, MAX_JPEG_FIRST_SCAN_BYTES - scannedBytes + 1)
    );
    scannedBytes += page.length;
    if (scannedBytes > MAX_JPEG_FIRST_SCAN_BYTES) {
      throw new Error('JPEG first scan exceeds the preflight scan limit');
    }
    for (const byte of page) {
      if (!previousByteWasMarkerPrefix) {
        previousByteWasMarkerPrefix = byte === 0xff;
        continue;
      }
      if (byte === 0xff) continue;
      previousByteWasMarkerPrefix = false;
      if (byte === 0x00 || (byte >= 0xd0 && byte <= 0xd7)) continue;
      if (byte === 0xdc) throw new Error('JPEG DNL dimensions cannot be safely preflighted');
      return;
    }
    offset += page.length;
  }
  throw new Error('JPEG image has an unterminated first scan');
}

async function preflightJpeg(file: File, isWanted?: () => boolean): Promise<{ width: number; height: number }> {
  const readHeader = createBlobHeaderReader(file, file.size, undefined, isWanted);
  let header = await readHeader(0, 2);
  if (header[0] !== 0xff || header[1] !== 0xd8) throw new Error('JPEG image has an invalid SOI marker');

  let offset = 2;
  let dimensions: { width: number; height: number } | undefined;
  let frameCount = 0;
  let markerCount = 0;

  while (offset < file.size) {
    if (++markerCount > MAX_JPEG_SEGMENTS) {
      throw new Error('JPEG image has an excessive number of markers');
    }
    header = await readHeader(offset, 2);
    if (header[0] !== 0xff) throw new Error('JPEG image has an invalid marker segment');
    let marker = header[1];

    while (marker === 0xff) {
      if (++markerCount > MAX_JPEG_SEGMENTS) {
        throw new Error('JPEG image has an excessive number of markers');
      }
      offset += 1;
      if (offset + 1 >= file.size) throw new Error('JPEG image is truncated at marker start');
      header = await readHeader(offset, 2);
      if (header[0] !== 0xff) throw new Error('JPEG image has an invalid marker segment');
      marker = header[1];
    }

    if (marker === 0x00) throw new Error('JPEG image has a stuffed zero at a marker boundary');

    if (JPEG_STANDALONE_MARKERS.has(marker)) {
      offset += 2;
      continue;
    }

    if (marker === 0xda) {
      if (!dimensions) throw new Error('JPEG image has a scan marker before its frame header');
      const lengthOffset = offset + 2;
      if (lengthOffset + 2 > file.size) throw new Error('JPEG image is truncated at scan length');
      const lengthBytes = await readHeader(lengthOffset, 2);
      const scanLength = (lengthBytes[0] << 8) | lengthBytes[1];
      if (scanLength < 8 || lengthOffset + scanLength > file.size) {
        throw new Error('JPEG image has an invalid scan header');
      }
      await rejectJpegDnlInFirstScan(readHeader, lengthOffset + scanLength, file.size);
      return dimensions;
    }

    offset += 2;
    if (offset + 2 > file.size) throw new Error('JPEG image is truncated at segment length');
    const lengthBytes = await readHeader(offset, 2);
    const segmentLength = (lengthBytes[0] << 8) | lengthBytes[1];
    if (segmentLength < 2 || offset + segmentLength > file.size) {
      throw new Error('JPEG image has an invalid segment length');
    }

    if (marker === 0xde) {
      throw new Error('JPEG hierarchical images cannot be safely preflighted');
    }

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (JPEG_DIFFERENTIAL_SOF_MARKERS.has(marker)) {
        throw new Error('JPEG differential images cannot be safely preflighted');
      }
      if (frameCount > 0) throw new Error('JPEG image contains multiple frame headers');
      const frameDimensions = await readJpegFrameDimensions(readHeader, offset, segmentLength);
      if (frameDimensions.height === 0 || frameDimensions.width === 0) {
        throw new Error('JPEG image has a deferred dimension that requires a DNL marker');
      }
      assertWithinDocumentPixelBudget(frameDimensions.width, frameDimensions.height, 'JPEG');
      dimensions ??= frameDimensions;
      frameCount += 1;
    }

    offset += segmentLength;
  }

  if (!dimensions) throw new Error('JPEG image has no frame header');
  return dimensions;
}

async function rejectOversizedGif(file: File, isWanted?: () => boolean): Promise<void> {
  const header = new Uint8Array(await file.slice(0, GIF_HEADER_BYTES).arrayBuffer());
  if (header.length < GIF_HEADER_BYTES) return;

  const signature = asciiAt(header, 0, 6);
  if (signature !== 'GIF87a' && signature !== 'GIF89a') return;

  const width = header[6] | (header[7] << 8);
  const height = header[8] | (header[9] << 8);
  if (width * height > MAX_CREATABLE_DOCUMENT_PIXELS) {
    throw new Error(
      `GIF image is too large to open (${width}×${height}). Maximum is ${MAX_CREATABLE_DOCUMENT_PIXELS} pixels.`
    );
  }

  const readHeader = createBlobHeaderReader(file, file.size, 4 * 1024, isWanted);
  const descriptor = await readHeader(0, GIF_HEADER_BYTES);
  let offset = GIF_HEADER_BYTES;
  let blockCount = 0;
  let canvasWidth = width;
  let canvasHeight = height;
  const consumeBlock = () => {
    if (++blockCount > MAX_GIF_BLOCKS) throw new Error('GIF has too many blocks to inspect');
  };

  const skipSubBlocks = async (start: number): Promise<number> => {
    let cursor = start;
    while (true) {
      consumeBlock();
      const length = (await readHeader(cursor, 1))[0]!;
      cursor += 1;
      if (length === 0) return cursor;
      const end = cursor + length;
      if (!Number.isSafeInteger(end) || end > file.size) throw new Error('GIF has a truncated data sub-block');
      cursor = end;
    }
  };

  // Color tables and sub-block payloads are skipped by checked lengths. Only fixed-size block
  // headers and sub-block length bytes are read, through the existing bounded Blob header cursor.
  if ((descriptor[10]! & 0x80) !== 0) {
    offset += 3 * 2 ** ((descriptor[10]! & 0x07) + 1);
    if (offset > file.size) throw new Error('GIF has a truncated global color table');
  }

  let sawTrailer = false;
  while (offset < file.size) {
    consumeBlock();
    const introducer = (await readHeader(offset, 1))[0]!;
    offset += 1;
    if (introducer === 0x3b) {
      sawTrailer = true;
      break;
    }
    if (introducer === 0x21) {
      // Extensions all contain a label followed by size-prefixed data sub-blocks.
      await readHeader(offset, 1);
      offset = await skipSubBlocks(offset + 1);
      continue;
    }
    if (introducer !== 0x2c) throw new Error('GIF has an invalid block introducer');

    const imageDescriptor = await readHeader(offset, 9);
    const frameX = imageDescriptor[0]! | (imageDescriptor[1]! << 8);
    const frameY = imageDescriptor[2]! | (imageDescriptor[3]! << 8);
    const frameWidth = imageDescriptor[4]! | (imageDescriptor[5]! << 8);
    const frameHeight = imageDescriptor[6]! | (imageDescriptor[7]! << 8);
    if (frameWidth < 1 || frameHeight < 1) throw new Error('GIF image has invalid frame dimensions');
    const framePixels = frameWidth * frameHeight;
    if (framePixels > MAX_CREATABLE_DOCUMENT_PIXELS) {
      throw new Error(
        `GIF frame is too large to open (${frameWidth}×${frameHeight}). Maximum is ${MAX_CREATABLE_DOCUMENT_PIXELS} pixels.`
      );
    }
    // Decoders can expand the logical screen to include an offset frame. Track the
    // union across frames as well as each frame's own allocation.
    canvasWidth = Math.max(canvasWidth, frameX + frameWidth);
    canvasHeight = Math.max(canvasHeight, frameY + frameHeight);
    if (canvasWidth * canvasHeight > MAX_CREATABLE_DOCUMENT_PIXELS) {
      throw new Error(
        `GIF canvas is too large to open (${canvasWidth}×${canvasHeight}). Maximum is ${MAX_CREATABLE_DOCUMENT_PIXELS} pixels.`
      );
    }

    offset += 9;
    const imageFlags = imageDescriptor[8]!;
    if ((imageFlags & 0x80) !== 0) {
      offset += 3 * 2 ** ((imageFlags & 0x07) + 1);
      if (offset > file.size) throw new Error('GIF has a truncated local color table');
    }
    await readHeader(offset, 1); // LZW minimum code size
    offset = await skipSubBlocks(offset + 1);
  }
  if (!sawTrailer) throw new Error('GIF is missing its trailer');
}

function svgLengthInPixels(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (trimmed.toLowerCase() === 'auto' || trimmed.endsWith('%')) return undefined;
  const match =
    /^\s*([+]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(px|in|cm|mm|pt|pc|q|em|rem|ex|ch|vw|vh|vmin|vmax)?\s*$/i.exec(
      value
    );
  if (!match) throw new Error(`SVG image has an unsupported intrinsic dimension: ${value.trim()}`);

  const length = Number(match[1]);
  if (!Number.isFinite(length) || length <= 0) {
    throw new Error(`SVG image has invalid intrinsic dimension: ${value.trim()}`);
  }
  // Relative lengths resolve against browser defaults: 1em = 1rem = 16px, 1ex = 1ch = 8px, and a 1280 x 720 reference
  // viewport for vw, vh, vmin and vmax (PEWORK-457; the owner decision of 18 Dec).
  const scale = (
    {
      px: 1,
      in: 96,
      cm: 96 / 2.54,
      mm: 96 / 25.4,
      pt: 96 / 72,
      pc: 16,
      q: 96 / 101.6,
      em: 16,
      rem: 16,
      ex: 8,
      ch: 8,
      vw: 12.8,
      vh: 7.2,
      vmin: 7.2,
      vmax: 12.8,
    } as const
  )[
    (match[2] ?? 'px').toLowerCase() as
      'px' | 'in' | 'cm' | 'mm' | 'pt' | 'pc' | 'q' | 'em' | 'rem' | 'ex' | 'ch' | 'vw' | 'vh' | 'vmin' | 'vmax'
  ];
  return length * scale;
}

function cssDimension(style: string, property: 'width' | 'height'): string | null {
  const declarations = cssDeclarations(stripCssComments(style)).filter((item) => item.property === property);
  return declarations.filter((item) => item.important).at(-1)?.value ?? declarations.at(-1)?.value ?? null;
}

function decodeCssEscapes(value: string): string {
  return value.replace(
    /\\(?:\r\n|[\n\r\f])|\\([\da-f]{1,6})(?:\r\n|\s)?|\\([^\r\n\f])/gi,
    (_match, hex: string, escaped: string) => {
      if (!hex) return escaped ?? '';
      const codePoint = Number.parseInt(hex, 16);
      return codePoint === 0 || codePoint > 0x10ffff ? '\uFFFD' : String.fromCodePoint(codePoint);
    }
  );
}

function cssEscapeEnd(source: string, backslashIndex: number): number {
  let index = backslashIndex + 1;
  if (/[\da-f]/i.test(source[index] ?? '')) {
    for (let count = 0; count < 6 && /[\da-f]/i.test(source[index] ?? ''); count += 1) index += 1;
    if (source[index] === '\r' && source[index + 1] === '\n') index += 2;
    else if (/\s/.test(source[index] ?? '')) index += 1;
  } else if (source[index] === '\r' && source[index + 1] === '\n') {
    index += 2;
  } else if (index < source.length) {
    index += 1;
  }
  return Math.max(backslashIndex, index - 1);
}

function cssDeclarations(style: string): Array<{ property: string; value: string; important: boolean }> {
  const declarations: Array<{ property: string; value: string; important: boolean }> = [];
  let start = 0;
  let quote = '';
  for (let index = 0; index <= style.length; index += 1) {
    const character = style[index];
    if (quote) {
      if (character === '\\') index = cssEscapeEnd(style, index);
      else if (character === quote || /[\r\n\f]/.test(character ?? '')) quote = '';
    } else if (character === '\\') index = cssEscapeEnd(style, index);
    else if (character === '"' || character === "'") quote = character;
    else if (character === ';' || index === style.length) {
      const declaration = style.slice(start, index);
      const colon = declaration.indexOf(':');
      if (colon >= 0) {
        const rawValue = declaration.slice(colon + 1).trim();
        const importantStart = cssImportantStart(rawValue);
        declarations.push({
          property: decodeCssEscapes(declaration.slice(0, colon)).trim().toLowerCase(),
          value: (importantStart === null ? rawValue : rawValue.slice(0, importantStart)).trim(),
          important: importantStart !== null,
        });
      }
      start = index + 1;
    }
  }
  return declarations;
}

function cssImportantStart(value: string): number | null {
  const stripped = stripCssComments(value);
  let quote = '';
  for (let index = 0; index < stripped.length; index += 1) {
    const character = stripped[index];
    if (quote) {
      if (character === '\\') index = cssEscapeEnd(stripped, index);
      else if (character === quote || /[\r\n\f]/.test(character)) quote = '';
      continue;
    }
    if (character === '\\') index = cssEscapeEnd(stripped, index);
    else if (character === '"' || character === "'") quote = character;
    else if (character === '!' && decodeCssEscapes(stripped.slice(index + 1).trim()).toLowerCase() === 'important') {
      return index;
    }
  }
  return null;
}

function cssFunctionTokenStart(source: string, startAt: number, names: ReadonlySet<string>): number | null {
  const previousCharacter = source[startAt - 1];
  if (
    startAt > 0 &&
    (/[\w-]/.test(previousCharacter ?? '') ||
      (previousCharacter?.charCodeAt(0) ?? 0) >= 0x80 ||
      previousCharacter === '\\')
  ) {
    return null;
  }

  let identifier = '';
  let index = startAt;
  while (index < source.length) {
    const character = source[index];
    if (character === '\\') {
      const end = cssEscapeEnd(source, index);
      identifier += decodeCssEscapes(source.slice(index, end + 1));
      index = end + 1;
    } else if (/[a-z-]/i.test(character ?? '')) {
      identifier += character;
      index += 1;
    } else {
      break;
    }
    if (identifier.length > 32) return null;
  }

  return names.has(identifier.toLowerCase()) && source[index] === '(' ? index : null;
}

function cssUrlTokenStart(source: string, startAt: number): number | null {
  return cssFunctionTokenStart(source, startAt, CSS_URL_FUNCTIONS);
}

function cssFunctionEnd(source: string, opening: number): number | null {
  const closers = [')'];
  let quote = '';
  let comment = false;
  for (let index = opening + 1; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (comment) {
      if (character === '*' && next === '/') {
        comment = false;
        index += 1;
      }
    } else if (quote) {
      if (character === '\\') index = cssEscapeEnd(source, index);
      else if (character === quote || /[\r\n\f]/.test(character ?? '')) quote = '';
    } else if (character === '/' && next === '*') {
      comment = true;
      index += 1;
    } else if (character === '"' || character === "'") quote = character;
    else if (character === '\\') index = cssEscapeEnd(source, index);
    else if (character === '(') closers.push(')');
    else if (character === '[') closers.push(']');
    else if (character === '{') closers.push('}');
    else if (character === ')' || character === ']' || character === '}') {
      if (closers.pop() !== character) return null;
      if (closers.length === 0) return index;
    }
  }
  return null;
}

function isDataUrl(value: string): boolean {
  try {
    return new URL(value, 'https://svg-resource.invalid/').protocol.toLowerCase() === 'data:';
  } catch {
    const normalized = removeAsciiUrlTabsAndNewlines(value);
    let start = 0;
    while (start < normalized.length && normalized.charCodeAt(start) <= 0x20) start += 1;
    return normalized.slice(start, start + 5).toLowerCase() === 'data:';
  }
}

function removeAsciiUrlTabsAndNewlines(value: string): string {
  return value.replaceAll('\t', '').replaceAll('\n', '').replaceAll('\r', '');
}

function cssContainsDataUrlString(source: string): boolean {
  let quote = '';
  let start = -1;
  let comment = false;

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (comment) {
      if (character === '*' && next === '/') {
        comment = false;
        index += 1;
      }
    } else if (quote) {
      if (character === '\\') index = cssEscapeEnd(source, index);
      else if (character === quote) {
        if (isDataUrl(decodeCssEscapes(source.slice(start, index)).trim())) return true;
        quote = '';
      } else if (/[\r\n\f]/.test(character ?? '')) {
        return true;
      }
    } else if (character === '/' && next === '*') {
      comment = true;
      index += 1;
    } else if (character === '"' || character === "'") {
      quote = character;
      start = index + 1;
    } else if (character === '\\') {
      index = cssEscapeEnd(source, index);
    }
  }

  return quote !== '';
}

function cssVariableReferences(
  source: string,
  analysis: CssResourceAnalysis
): { references: string[]; valid: boolean; parsedCharacters: number } {
  const references: string[] = [];
  const pendingValues = [source];
  let parsedCharacters = 0;

  while (pendingValues.length > 0) {
    const value = pendingValues.pop()!;
    parsedCharacters += value.length;
    if (parsedCharacters > MAX_CSS_ANALYSIS_VALUE_CHARACTERS) {
      return { references, valid: false, parsedCharacters };
    }
    if (!value.toLowerCase().includes('var') && !value.includes('\\')) continue;

    let parseError = false;
    let valueAst;
    try {
      valueAst = parseCss(value, {
        context: 'value',
        onParseError: () => {
          parseError = true;
        },
      });
    } catch {
      return { references, valid: false, parsedCharacters };
    }
    if (parseError) return { references, valid: false, parsedCharacters };

    const fallbackValues: string[] = [];
    let invalidVar = false;
    try {
      walkCss(valueAst, (rawNode: unknown) => {
        analysis.nodeCount += 1;
        if (analysis.nodeCount > MAX_CSS_ANALYSIS_NODES) {
          invalidVar = true;
          return walkCss.break;
        }
        const node = asCssWalkRecord(rawNode);
        if (!node) {
          invalidVar = true;
          return walkCss.break;
        }
        if (node.type !== 'Function') return;
        const functionName = cssWalkStringField(node, 'name');
        if (functionName === null) {
          invalidVar = true;
          return walkCss.break;
        }
        if (decodeCssEscapes(functionName).toLowerCase() !== 'var') return;
        const children = cssWalkChildren(node);
        if (!children) {
          invalidVar = true;
          return walkCss.break;
        }
        let name: string | undefined;
        let commaIndex = -1;
        for (let index = 0; index < children.length; index += 1) {
          const child = asCssWalkRecord(children[index]);
          if (!child) {
            invalidVar = true;
            return walkCss.break;
          }
          if (child.type === 'Operator') {
            const operatorValue = cssWalkStringField(child, 'value');
            if (operatorValue === null) {
              invalidVar = true;
              return walkCss.break;
            }
            if (operatorValue !== ',') {
              invalidVar = true;
              return walkCss.break;
            }
            commaIndex = index;
            break;
          }
          if (child.type === 'WhiteSpace' || child.type === 'Comment') continue;
          if (!name && child.type === 'Identifier') {
            const identifier = cssWalkStringField(child, 'name');
            if (identifier === null) {
              invalidVar = true;
              return walkCss.break;
            }
            name = decodeCssEscapes(identifier);
            continue;
          }
          invalidVar = true;
          return walkCss.break;
        }

        if (!name?.startsWith('--') || name.length <= 2) {
          invalidVar = true;
          return walkCss.break;
        }
        references.push(name);
        if (references.length > MAX_CSS_VARIABLE_REFERENCES) {
          invalidVar = true;
          return walkCss.break;
        }
        if (commaIndex >= 0) {
          for (const rawFallback of children.slice(commaIndex + 1)) {
            const child = asCssWalkRecord(rawFallback);
            if (!child) {
              invalidVar = true;
              return walkCss.break;
            }
            if (child.type === 'Raw') {
              const fallback = cssWalkStringField(child, 'value');
              if (fallback === null) {
                invalidVar = true;
                return walkCss.break;
              }
              fallbackValues.push(fallback);
            }
          }
        }
        return undefined;
      });
    } catch {
      return { references, valid: false, parsedCharacters };
    }
    if (invalidVar || pendingValues.length + fallbackValues.length > MAX_CSS_VARIABLE_REFERENCES) {
      return { references, valid: false, parsedCharacters };
    }
    pendingValues.push(...fallbackValues);
  }

  return { references, valid: true, parsedCharacters };
}

function normalizeCssProperty(property: string): string {
  const decoded = decodeCssEscapes(stripCssComments(property)).trim();
  return decoded.startsWith('--') ? decoded : decoded.toLowerCase();
}

function isCssVariableResourceSink(property: string): boolean {
  const normalized = property.toLowerCase();
  return CSS_RESOURCE_PROPERTIES.has(normalized) || !CSS_INERT_VARIABLE_PROPERTIES.has(normalized);
}

function createCssResourceAnalysis(): CssResourceAnalysis {
  return {
    customProperties: new Map(),
    sinks: [],
    nodeCount: 0,
    sourceCharacters: 0,
    valueCharactersParsed: 0,
    variableReferenceCount: 0,
  };
}

function collectCssDeclaration(
  analysis: CssResourceAnalysis,
  rawProperty: string,
  value: string,
  dataBaseInScope: boolean
): boolean {
  const property = normalizeCssProperty(rawProperty);
  if (!property) return true;

  const parsedReferences = cssVariableReferences(value, analysis);
  analysis.valueCharactersParsed += parsedReferences.parsedCharacters;
  if (!parsedReferences.valid || analysis.valueCharactersParsed > MAX_CSS_ANALYSIS_VALUE_CHARACTERS) return true;
  analysis.variableReferenceCount += parsedReferences.references.length;
  if (analysis.variableReferenceCount > MAX_CSS_VARIABLE_REFERENCES) return true;

  if (property.startsWith('--')) {
    const definitions = analysis.customProperties.get(property) ?? [];
    definitions.push({ value, dataBaseInScope, references: parsedReferences.references });
    analysis.customProperties.set(property, definitions);
    return false;
  }

  if (cssUrlReferencesData(value, property, dataBaseInScope)) return true;
  if (parsedReferences.references.length > 0 && isCssVariableResourceSink(property)) {
    analysis.sinks.push({ property, dataBaseInScope, references: parsedReferences.references });
  }
  return false;
}

function collectCssVariableSinkOnly(
  analysis: CssResourceAnalysis,
  property: string,
  value: string,
  dataBaseInScope: boolean
): boolean {
  const parsedReferences = cssVariableReferences(value, analysis);
  analysis.valueCharactersParsed += parsedReferences.parsedCharacters;
  if (!parsedReferences.valid || analysis.valueCharactersParsed > MAX_CSS_ANALYSIS_VALUE_CHARACTERS) return true;
  analysis.variableReferenceCount += parsedReferences.references.length;
  if (analysis.variableReferenceCount > MAX_CSS_VARIABLE_REFERENCES) return true;
  if (parsedReferences.references.length > 0 && isCssVariableResourceSink(property)) {
    analysis.sinks.push({ property, dataBaseInScope, references: parsedReferences.references });
  }
  return false;
}

function collectCssAtRule(
  analysis: CssResourceAnalysis,
  name: string,
  params: string,
  dataBaseInScope: boolean
): boolean {
  const normalizedName = decodeCssEscapes(name).toLowerCase();
  if (normalizedName === 'namespace') return false;
  if (cssUrlReferencesData(params, undefined, dataBaseInScope)) return true;
  if (normalizedName === 'import' && cssContainsDataUrlString(params)) return true;

  const parsedReferences = cssVariableReferences(params, analysis);
  analysis.valueCharactersParsed += parsedReferences.parsedCharacters;
  if (!parsedReferences.valid || analysis.valueCharactersParsed > MAX_CSS_ANALYSIS_VALUE_CHARACTERS) return true;
  analysis.variableReferenceCount += parsedReferences.references.length;
  if (analysis.variableReferenceCount > MAX_CSS_VARIABLE_REFERENCES) return true;
  if (normalizedName === 'import' && parsedReferences.references.length > 0) {
    analysis.sinks.push({ property: '@import', dataBaseInScope, references: parsedReferences.references });
  }
  return false;
}

function collectCssSource(
  analysis: CssResourceAnalysis,
  source: string,
  dataBaseInScope: boolean,
  isDeclarationList = false
): boolean {
  analysis.sourceCharacters += source.length;
  if (analysis.sourceCharacters > MAX_CSS_ANALYSIS_SOURCE_CHARACTERS) return true;

  let parseError = false;
  let root;
  try {
    root = parseCss(isDeclarationList ? `svg { ${source} }` : source, {
      onParseError: () => {
        parseError = true;
      },
    });
  } catch {
    return true;
  }
  if (parseError) return true;

  const stopWalk = Symbol('stop CSS resource walk');
  try {
    walkCss(root, (rawNode: unknown) => {
      analysis.nodeCount += 1;
      if (analysis.nodeCount > MAX_CSS_ANALYSIS_NODES) throw stopWalk;
      const node = asCssWalkRecord(rawNode);
      if (!node) throw stopWalk;
      if (node.type === 'Declaration') {
        const property = cssWalkStringField(node, 'property');
        const value = asCssWalkRecord(node.value);
        if (!property || !value) throw stopWalk;
        if (collectCssDeclaration(analysis, property, generateCssFromParsedNode(value), dataBaseInScope)) {
          throw stopWalk;
        }
      } else if (node.type === 'Atrule') {
        const name = cssWalkStringField(node, 'name');
        const prelude = node.prelude === undefined || node.prelude === null ? null : asCssWalkRecord(node.prelude);
        if (name === null || (node.prelude !== undefined && node.prelude !== null && !prelude)) throw stopWalk;
        if (collectCssAtRule(analysis, name, prelude ? generateCssFromParsedNode(prelude) : '', dataBaseInScope)) {
          throw stopWalk;
        }
      }
    });
  } catch {
    return true;
  }
  return false;
}

function hasUnsafeCssVariableFlow(analysis: CssResourceAnalysis): boolean {
  let traversalSteps = 0;
  for (const sink of analysis.sinks) {
    const states = new Map<string, 'visiting' | 'visited'>();
    for (const rootName of sink.references) {
      const stack: Array<{ name: string; exiting: boolean }> = [{ name: rootName, exiting: false }];
      while (stack.length > 0) {
        traversalSteps += 1;
        if (traversalSteps > MAX_CSS_VARIABLE_REFERENCES) return true;
        const current = stack.pop();
        if (!current) continue;
        if (current.exiting) {
          states.set(current.name, 'visited');
          continue;
        }

        const state = states.get(current.name);
        if (state === 'visiting') return true;
        if (state === 'visited') continue;
        states.set(current.name, 'visiting');
        stack.push({ name: current.name, exiting: true });

        const definitions = analysis.customProperties.get(current.name) ?? [];
        for (const definition of definitions) {
          if (
            cssUrlReferencesData(definition.value, sink.property, sink.dataBaseInScope || definition.dataBaseInScope) ||
            cssContainsDataUrlString(definition.value)
          ) {
            return true;
          }
          for (const reference of definition.references) {
            stack.push({ name: reference, exiting: false });
          }
        }
      }
    }
  }
  return false;
}

function cssUrlTokenEnd(source: string, startAt: number): number | null {
  const opening = cssUrlTokenStart(source, startAt);
  return opening === null ? null : cssFunctionEnd(source, opening);
}

function cssFunctionUnsafeImageString(source: string, opening: number, end: number): string | undefined {
  let quote = '';
  let start = 0;
  for (let index = opening + 1; index < end; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (quote) {
      if (character === '\\') index = cssEscapeEnd(source, index);
      else if (character === quote || /[\r\n\f]/.test(character ?? '')) {
        const value = decodeCssEscapes(source.slice(start, index)).trim();
        if (character === quote && (isDataUrl(value) || value.startsWith('#'))) return value;
        quote = '';
      }
    } else if (character === '/' && next === '*') {
      const commentEnd = source.indexOf('*/', index + 2);
      if (commentEnd < 0) return 'data:';
      index = commentEnd + 1;
    } else if (character === '"' || character === "'") {
      quote = character;
      start = index + 1;
    } else if (character === '\\') index = cssEscapeEnd(source, index);
  }
  return undefined;
}

function cssPropertyAt(source: string, targetIndex: number): string | undefined {
  let statementStart = 0;
  let colon = -1;
  let parentheses = 0;
  let brackets = 0;
  let quote = '';
  let comment = false;

  for (let index = 0; index < targetIndex; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (comment) {
      if (character === '*' && next === '/') {
        comment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (character === '\\') index = cssEscapeEnd(source, index);
      else if (character === quote || /[\r\n\f]/.test(character ?? '')) quote = '';
      continue;
    }
    if (character === '/' && next === '*') {
      comment = true;
      index += 1;
    } else if (character === '"' || character === "'") quote = character;
    else if (character === '\\') index = cssEscapeEnd(source, index);
    else if (character === '(') parentheses += 1;
    else if (character === ')' && parentheses > 0) parentheses -= 1;
    else if (character === '[') brackets += 1;
    else if (character === ']' && brackets > 0) brackets -= 1;
    else if (parentheses === 0 && brackets === 0 && (character === ';' || character === '{' || character === '}')) {
      statementStart = index + 1;
      colon = -1;
    } else if (parentheses === 0 && brackets === 0 && character === ':' && colon < 0) colon = index;
  }

  if (colon < statementStart) return undefined;
  return decodeCssEscapes(stripCssComments(source.slice(statementStart, colon)))
    .trim()
    .toLowerCase();
}

function cssUrlIsNamespaceDeclaration(source: string, targetIndex: number): boolean {
  const boundary = Math.max(
    source.lastIndexOf('{', targetIndex),
    source.lastIndexOf('}', targetIndex),
    source.lastIndexOf(';', targetIndex)
  );
  return /^@namespace(?:\s|$)/i.test(stripCssComments(source.slice(boundary + 1, targetIndex)).trim());
}

function cssUrlReferencesData(source: string, propertyHint?: string, dataBaseInScope = false): boolean {
  let quote = '';
  let comment = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (comment) {
      if (character === '*' && next === '/') {
        comment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (character === '\\') index = cssEscapeEnd(source, index);
      else if (character === quote || /[\r\n\f]/.test(character ?? '')) quote = '';
      continue;
    }
    if (character === '/' && next === '*') {
      comment = true;
      index += 1;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }

    const imageFunction = cssFunctionTokenStart(source, index, CSS_IMAGE_STRING_FUNCTIONS);
    if (imageFunction !== null) {
      const end = cssFunctionEnd(source, imageFunction);
      if (end === null) return true;
      const unsafeString = cssFunctionUnsafeImageString(source, imageFunction, end);
      if (unsafeString) {
        return true;
      }
      if (
        dataBaseInScope &&
        /^(?:image-set|-webkit-image-set|image)$/i.test(source.slice(index, imageFunction).trim())
      ) {
        return true;
      }
    }

    if (!isCssUrlToken(source, index)) {
      if (character === '\\') index = cssEscapeEnd(source, index);
      continue;
    }

    const opening = cssUrlTokenStart(source, index);
    const end = cssUrlTokenEnd(source, index);
    if (opening === null || end === null) return true;
    let reference = source.slice(opening + 1, end).trim();
    if (
      reference.length >= 2 &&
      ((reference.startsWith('"') && reference.endsWith('"')) || (reference.startsWith("'") && reference.endsWith("'")))
    ) {
      reference = reference.slice(1, -1);
    }
    reference = decodeCssEscapes(stripCssComments(reference, '')).trim();
    const property = propertyHint ?? cssPropertyAt(source, index);
    if (isDataUrl(reference) && cssUrlIsNamespaceDeclaration(source, index)) {
      index = end;
      continue;
    }
    if (
      !reference ||
      isDataUrl(reference) ||
      (dataBaseInScope && !/^[a-z][a-z0-9+.-]*:/i.test(reference) && !reference.startsWith('//'))
    ) {
      return true;
    }
    if (reference.startsWith('#')) {
      if (dataBaseInScope) return true;
      if (property && !SVG_VECTOR_URL_PROPERTIES.has(property)) return true;
    }
    index = end;
  }
  return false;
}

function isCssUrlToken(source: string, index: number): boolean {
  return cssUrlTokenStart(source, index) !== null;
}

function stripCssComments(source: string, replacement = ' '): string {
  source = source.replace(/\r\n?/g, '\n').replace(/\f/g, '\n');
  let result = '';
  let quote = '';
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (quote) {
      result += character;
      if (character === '\\') {
        const escapeEnd = cssEscapeEnd(source, index);
        result += source.slice(index + 1, escapeEnd + 1);
        index = escapeEnd;
      } else if (character === quote || /[\r\n\f]/.test(character)) quote = '';
    } else if (character === '"' || character === "'") {
      quote = character;
      result += character;
    } else if (character === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      if (end < 0) break;
      result += replacement;
      index = end + 1;
    } else if (character === '\\') {
      const escapeEnd = cssEscapeEnd(source, index);
      result += source.slice(index, escapeEnd + 1);
      index = escapeEnd;
    } else {
      result += character;
    }
  }
  return result;
}

const CSS_SIZING_PROPERTIES = new Set([
  'width',
  'height',
  'min-width',
  'min-height',
  'inline-size',
  'block-size',
  'min-inline-size',
  'min-block-size',
  'aspect-ratio',
]);

function hasCssSizingDeclarations(body: string): boolean {
  let start = 0;
  let quote = '';
  for (let index = 0; index <= body.length; index += 1) {
    const character = body[index];
    if (quote) {
      if (character === '\\') index = cssEscapeEnd(body, index);
      else if (character === quote || /[\r\n\f]/.test(character ?? '')) quote = '';
      continue;
    }
    if (isCssUrlToken(body, index)) {
      const end = cssUrlTokenEnd(body, index);
      if (end === null) return true;
      index = end;
      continue;
    }
    if (character === '\\') index = cssEscapeEnd(body, index);
    else if (character === '"' || character === "'") quote = character;
    else if (character === ';' || index === body.length) {
      const declaration = body.slice(start, index);
      const colon = declaration.indexOf(':');
      if (colon >= 0 && CSS_SIZING_PROPERTIES.has(decodeCssEscapes(declaration.slice(0, colon)).trim().toLowerCase())) {
        return true;
      }
      start = index + 1;
    }
  }
  return false;
}

function nextCssRule(source: string, startAt: number): { prelude: string; body: string; next: number } | null {
  let start = startAt;
  let opening = -1;
  let quote = '';
  let comment = false;
  let delimiters = 0;

  for (let index = startAt; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (comment) {
      if (character === '*' && next === '/') {
        comment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (character === '\\') index = cssEscapeEnd(source, index);
      else if (character === quote || /[\r\n\f]/.test(character ?? '')) quote = '';
      continue;
    }
    if (isCssUrlToken(source, index)) {
      const end = cssUrlTokenEnd(source, index);
      if (end === null) return { prelude: '', body: '', next: source.length };
      index = end;
      continue;
    }
    if (character === '/' && next === '*') {
      comment = true;
      index += 1;
    } else if (character === '"' || character === "'") quote = character;
    else if (character === '\\') index = cssEscapeEnd(source, index);
    else if (character === '(' || character === '[') delimiters += 1;
    else if ((character === ')' || character === ']') && delimiters > 0) delimiters -= 1;
    else if (delimiters === 0 && (character === ';' || character === '}')) start = index + 1;
    else if (delimiters === 0 && character === '{') {
      opening = index;
      break;
    }
  }

  if (opening < 0) return null;
  let depth = 1;
  delimiters = 0;
  quote = '';
  comment = false;
  for (let index = opening + 1; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (comment) {
      if (character === '*' && next === '/') {
        comment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (character === '\\') index = cssEscapeEnd(source, index);
      else if (character === quote || /[\r\n\f]/.test(character ?? '')) quote = '';
      continue;
    }
    if (isCssUrlToken(source, index)) {
      const end = cssUrlTokenEnd(source, index);
      if (end === null) return { prelude: '', body: '', next: source.length };
      index = end;
      continue;
    }
    if (character === '/' && next === '*') {
      comment = true;
      index += 1;
    } else if (character === '"' || character === "'") quote = character;
    else if (character === '\\') index = cssEscapeEnd(source, index);
    else if (character === '(' || character === '[') delimiters += 1;
    else if ((character === ')' || character === ']') && delimiters > 0) delimiters -= 1;
    else if (delimiters === 0 && character === '{') depth += 1;
    else if (delimiters === 0 && character === '}' && --depth === 0) {
      return {
        prelude: source.slice(start, opening).trim(),
        body: source.slice(opening + 1, index),
        next: index + 1,
      };
    }
  }
  return { prelude: '', body: '', next: source.length };
}

function hasUnsupportedInlineSizing(style: string): boolean {
  return cssDeclarations(stripCssComments(style)).some(
    ({ property }) => CSS_SIZING_PROPERTIES.has(property) && property !== 'width' && property !== 'height'
  );
}

function hasCssImport(css: string): boolean {
  let quote = '';
  let comment = false;
  let depth = 0;
  for (let index = 0; index < css.length; index += 1) {
    const character = css[index];
    const next = css[index + 1];
    if (comment) {
      if (character === '*' && next === '/') {
        comment = false;
        index += 1;
      }
      continue;
    }
    if (quote) {
      if (character === '\\') index = cssEscapeEnd(css, index);
      else if (character === quote || /[\r\n\f]/.test(character ?? '')) quote = '';
      continue;
    }
    if (character === '/' && next === '*') {
      comment = true;
      index += 1;
    } else if (character === '"' || character === "'") quote = character;
    else if (character === '\\') index = cssEscapeEnd(css, index);
    else if (character === '{') depth += 1;
    else if (character === '}' && depth > 0) depth -= 1;
    else if (character === '@' && depth === 0) {
      const start = index + 1;
      let end = start;
      while (end < css.length && (/[\w-]/.test(css[end]) || css[end] === '\\')) {
        if (css[end] === '\\') end = cssEscapeEnd(css, end);
        end += 1;
      }
      if (decodeCssEscapes(css.slice(start, end)).toLowerCase() === 'import') return true;
      index = end - 1;
    }
  }
  return false;
}

function stylesheetSizesRoot(css: string, root: Element, inheritedRoot = false): boolean {
  if (hasCssImport(css)) return true;
  let offset = 0;
  while (offset < css.length) {
    const rule = nextCssRule(css, offset);
    if (!rule) return false;
    if (!rule.prelude) return true;
    offset = rule.next;
    if (rule.prelude.startsWith('@')) {
      if (/^@media\s+not\s+all$/i.test(rule.prelude)) continue;
      if (inheritedRoot && hasCssSizingDeclarations(rule.body)) return true;
      if (stylesheetSizesRoot(rule.body, root, inheritedRoot)) return true;
    } else {
      let matchesRoot = inheritedRoot;
      try {
        matchesRoot ||= root.matches(rule.prelude);
      } catch {
        return true;
      }
      if (matchesRoot && hasCssSizingDeclarations(rule.body)) return true;
      if (stylesheetSizesRoot(rule.body, root, matchesRoot)) return true;
    }
  }
  return false;
}

function hasUnsafeSvgResources(document: Document): boolean {
  const unnamespacedSvg = !document.documentElement.namespaceURI;
  const dataBaseScopes = new WeakMap<Element, boolean>();
  const cssAnalysis = createCssResourceAnalysis();
  const pending: Array<{ element: Element; inherited: boolean }> = [
    { element: document.documentElement, inherited: false },
  ];
  while (pending.length > 0) {
    const { element, inherited } = pending.pop()!;
    const inDataBaseScope = inherited || isDataUrl((element.getAttributeNS(XML_NAMESPACE, 'base') ?? '').trim());
    dataBaseScopes.set(element, inDataBaseScope);
    for (const child of element.children) pending.push({ element: child, inherited: inDataBaseScope });
  }

  for (const element of document.querySelectorAll('*')) {
    const elementName = element.localName.toLowerCase();
    const dataBaseInScope = dataBaseScopes.get(element) ?? false;
    const isSvgElement = element.namespaceURI === SVG_NAMESPACE || (unnamespacedSvg && element.namespaceURI === null);
    if (isSvgElement && elementName === 'foreignobject') return true;
    if (isSvgElement && elementName === 'feimage') return true;
    if (element.namespaceURI === HTML_NAMESPACE) {
      const resourceAttributes = HTML_RESOURCE_ATTRIBUTES.get(elementName);
      if (
        resourceAttributes &&
        [...element.attributes].some((attribute) => {
          const name = attribute.localName.toLowerCase();
          if (!resourceAttributes.has(name)) return false;
          const value = attribute.value.trim();
          return (
            !value || isDataUrl(value) || (name === 'srcset' && /data:/i.test(removeAsciiUrlTabsAndNewlines(value)))
          );
        })
      ) {
        return true;
      }
    }

    const inlineStyle = element.getAttribute('style');
    if (inlineStyle && collectCssSource(cssAnalysis, inlineStyle, dataBaseInScope, true)) return true;

    if (!isSvgElement) continue;

    if (SVG_HREF_RESOURCE_ELEMENTS.has(elementName)) {
      const href = element.getAttribute('href') ?? element.getAttributeNS(XLINK_NAMESPACE, 'href');
      if (href !== null) {
        const value = href.trim();
        if (
          !value ||
          isDataUrl(value) ||
          (elementName === 'image' && value.startsWith('#')) ||
          (dataBaseInScope && !/^[a-z][a-z0-9+.-]*:/i.test(value) && !value.startsWith('//'))
        ) {
          return true;
        }
      }
    }

    for (const attribute of [...element.attributes]) {
      if (
        SVG_URL_PRESENTATION_ATTRIBUTES.has(attribute.localName.toLowerCase()) &&
        collectCssDeclaration(cssAnalysis, attribute.localName, attribute.value, dataBaseInScope)
      ) {
        return true;
      }
    }

    if (['animate', 'animatecolor', 'animatemotion', 'animatetransform', 'set'].includes(elementName)) {
      const target = element.getAttribute('attributeName')?.trim();
      const separator = target?.indexOf(':') ?? -1;
      const targetLocalName = separator >= 0 ? target?.slice(separator + 1) : target;
      const normalizedTargetLocalName = targetLocalName?.startsWith('--')
        ? targetLocalName
        : targetLocalName?.toLowerCase();
      const targetPrefix = separator >= 0 ? target?.slice(0, separator) : undefined;
      const targetNamespace = targetPrefix ? element.lookupNamespaceURI(targetPrefix) : null;
      const targetsHref = targetLocalName === 'href' && (!targetPrefix || targetNamespace === XLINK_NAMESPACE);
      const rawValues = ['by', 'from', 'to', 'values'].map((name) => element.getAttribute(name) ?? '');
      const values = [
        ...rawValues.slice(0, 3),
        ...(element.hasAttribute('values') ? (element.getAttribute('values') ?? '').split(';') : []),
      ];
      let targetElement = element.parentElement;
      const targetReference = element.getAttribute('href') ?? element.getAttributeNS(XLINK_NAMESPACE, 'href');
      if (targetReference && isDataUrl(targetReference.trim())) return true;
      if (targetReference?.startsWith('#')) {
        try {
          targetElement = document.getElementById(decodeURIComponent(targetReference.slice(1))) ?? targetElement;
        } catch {
          return true;
        }
      }
      if (targetsHref && values.some((value) => isDataUrl(value.trim()))) {
        return true;
      }
      if (
        targetsHref &&
        targetElement &&
        (targetElement.namespaceURI === SVG_NAMESPACE || (unnamespacedSvg && targetElement.namespaceURI === null)) &&
        ['image', 'feimage', 'use'].includes(targetElement.localName.toLowerCase()) &&
        values.some((value) => value.trim())
      ) {
        return true;
      }
      if (
        !targetPrefix &&
        normalizedTargetLocalName === 'style' &&
        rawValues.some((value) => value && collectCssSource(cssAnalysis, value, dataBaseInScope, true))
      ) {
        return true;
      }
      if (
        !targetPrefix &&
        normalizedTargetLocalName &&
        normalizedTargetLocalName !== 'style' &&
        (normalizedTargetLocalName.startsWith('--') ||
          SVG_URL_PRESENTATION_ATTRIBUTES.has(normalizedTargetLocalName) ||
          CSS_RESOURCE_PROPERTIES.has(normalizedTargetLocalName) ||
          isCssVariableResourceSink(normalizedTargetLocalName)) &&
        values.some((value) => {
          const knownResourceProperty =
            SVG_URL_PRESENTATION_ATTRIBUTES.has(normalizedTargetLocalName) ||
            CSS_RESOURCE_PROPERTIES.has(normalizedTargetLocalName);
          return normalizedTargetLocalName.startsWith('--') || knownResourceProperty
            ? collectCssDeclaration(cssAnalysis, normalizedTargetLocalName, value, dataBaseInScope)
            : collectCssVariableSinkOnly(cssAnalysis, normalizedTargetLocalName, value, dataBaseInScope);
        })
      ) {
        return true;
      }
    }
  }

  for (const style of document.querySelectorAll('style')) {
    if (collectCssSource(cssAnalysis, style.textContent ?? '', dataBaseScopes.get(style) ?? false)) return true;
  }
  return hasUnsafeCssVariableFlow(cssAnalysis);
}

function svgDimension(root: Element, property: 'width' | 'height'): number | undefined {
  const style = root.getAttribute('style') ?? '';
  const styled = cssDimension(style, property);
  const hasInlineDeclaration = styled !== null;
  const value = hasInlineDeclaration ? styled : root.getAttribute(property);
  return svgLengthInPixels(value);
}

function svgRootSizing(root: Element): { width: number; height: number } {
  const viewBox = root
    .getAttribute('viewBox')
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  const aspect =
    viewBox?.length === 4 && viewBox.every(Number.isFinite) && viewBox[2] > 0 && viewBox[3] > 0
      ? viewBox[2] / viewBox[3]
      : undefined;
  const width = svgDimension(root, 'width');
  const height = svgDimension(root, 'height');

  if (width !== undefined && height !== undefined) return { width, height };
  if (width !== undefined) return { width, height: aspect ? width / aspect : SVG_DEFAULT_HEIGHT };
  if (height !== undefined) return { width: aspect ? height * aspect : SVG_DEFAULT_WIDTH, height };
  if (aspect) {
    return aspect >= SVG_DEFAULT_WIDTH / SVG_DEFAULT_HEIGHT
      ? { width: SVG_DEFAULT_WIDTH, height: SVG_DEFAULT_WIDTH / aspect }
      : { width: SVG_DEFAULT_HEIGHT * aspect, height: SVG_DEFAULT_HEIGHT };
  }
  return { width: SVG_DEFAULT_WIDTH, height: SVG_DEFAULT_HEIGHT };
}

function isCompleteStaticPng(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 8 || !PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let chunkCount = 0;
  let hasImageData = false;

  while (offset + 12 <= bytes.byteLength && chunkCount < MAX_PNG_CHUNKS) {
    const length = view.getUint32(offset, false);
    const chunkEnd = offset + 12 + length;
    if (chunkEnd > bytes.byteLength) return false;
    const type = asciiAt(bytes, offset + 4, 4);
    if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') return false;
    if (type === 'IDAT') hasImageData = true;
    if (type === 'IEND') return length === 0 && hasImageData && chunkEnd === bytes.byteLength;
    offset = chunkEnd;
    chunkCount += 1;
  }

  return false;
}

function flattenedPngFromSvg(root: Element, width: number, height: number, sourceText: string): Blob | undefined {
  const rootAttributes = [...root.attributes].map((attribute) => attribute.name).sort();
  if (
    root.namespaceURI !== SVG_NAMESPACE ||
    root.localName !== 'svg' ||
    rootAttributes.join(',') !== 'height,viewBox,width,xmlns' ||
    root.getAttribute('xmlns') !== SVG_NAMESPACE
  ) {
    return undefined;
  }

  const rootWidth = root.getAttribute('width') ?? '';
  const rootHeight = root.getAttribute('height') ?? '';
  const parsedWidth = /^(?:[1-9]\d*)$/.test(rootWidth) ? Number(rootWidth) : undefined;
  const parsedHeight = /^(?:[1-9]\d*)$/.test(rootHeight) ? Number(rootHeight) : undefined;
  if (
    !Number.isSafeInteger(parsedWidth) ||
    !Number.isSafeInteger(parsedHeight) ||
    parsedWidth !== width ||
    parsedHeight !== height
  ) {
    return undefined;
  }

  const viewBox = (root.getAttribute('viewBox') ?? '')
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (viewBox.length !== 4 || viewBox[0] !== 0 || viewBox[1] !== 0 || viewBox[2] !== width || viewBox[3] !== height) {
    return undefined;
  }

  if (root.childNodes.length !== 1 || root.firstChild?.nodeType !== 1) return undefined;
  const image = root.firstElementChild;
  if (!image || image.namespaceURI !== SVG_NAMESPACE || image.localName !== 'image' || image.childNodes.length !== 0) {
    return undefined;
  }
  const imageAttributes = [...image.attributes].map((attribute) => attribute.name).sort();
  if (
    imageAttributes.join(',') !== 'height,href,width' ||
    image.getAttribute('width') !== rootWidth ||
    image.getAttribute('height') !== rootHeight
  ) {
    return undefined;
  }

  const href = image.getAttribute('href') ?? '';
  // One run over the alphabet and a length test, not a repeated group of four: the matcher keeps a backtracking frame
  // per group, which overflows the stack for a PNG of a few megabytes.
  const base64 = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/i.exec(href)?.[1];
  if (!base64 || base64.length % 4 !== 0) return undefined;
  const canonicalSource = `<svg xmlns="${SVG_NAMESPACE}" width="${rootWidth}" height="${rootHeight}" viewBox="0 0 ${width} ${height}"><image href="${href}" width="${rootWidth}" height="${rootHeight}" /></svg>`;
  if (sourceText !== canonicalSource) return undefined;

  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const decodedLength = (base64.length / 4) * 3 - padding;
  if (!Number.isSafeInteger(decodedLength) || decodedLength < 33 || decodedLength > MAX_SVG_SOURCE_BYTES) {
    return undefined;
  }

  let headerBinary: string;
  try {
    headerBinary = atob(base64.slice(0, 44));
  } catch {
    return undefined;
  }
  if (headerBinary.length !== 33) return undefined;
  const header = Uint8Array.from(headerBinary, (character) => character.charCodeAt(0));
  const pngHeader = checkPngHeader(header);
  if (pngHeader.kind === 'invalid') return undefined;
  const { width: pngWidth, height: pngHeight } = pngHeader;
  if (pngHeader.kind === 'too-large') {
    throw new Error(
      `SVG embedded PNG is too large to open (${pngWidth}×${pngHeight}). Maximum is ${MAX_CREATABLE_DOCUMENT_PIXELS} pixels.`
    );
  }
  if (pngWidth !== width || pngHeight !== height) {
    throw new Error('SVG flattened PNG dimensions do not match the SVG canvas');
  }

  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    return undefined;
  }
  if (binary.length !== decodedLength) return undefined;
  // An indexed loop into one array of exactly this length, whose buffer goes to the Blob as it is.
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  if (!isCompleteStaticPng(bytes)) throw new Error('SVG flattened PNG must be a complete, non-animated PNG');
  return new Blob([bytes.buffer], { type: 'image/png' });
}

async function rejectOversizedPng(file: File, existingHeader?: Uint8Array, isWanted?: () => boolean): Promise<void> {
  const header = existingHeader ?? new Uint8Array(await file.slice(0, 33).arrayBuffer());
  const pngHeader = checkPngHeader(header);
  if (pngHeader.kind === 'invalid') throw new Error('PNG image has an invalid IHDR');
  const { width, height } = pngHeader;
  if (pngHeader.kind === 'too-large') {
    throw new Error(
      `PNG image is too large to open (${width}×${height}). Maximum is ${MAX_CREATABLE_DOCUMENT_PIXELS} pixels.`
    );
  }

  let offset = 8;
  let chunkCount = 0;
  while (offset + 8 <= file.size && chunkCount < MAX_PNG_CHUNKS) {
    checkImageRequest(isWanted);
    const chunkHeader = new Uint8Array(await file.slice(offset, offset + 8).arrayBuffer());
    if (chunkHeader.byteLength !== 8) throw new Error('PNG image has an invalid chunk sequence');
    const view = new DataView(chunkHeader.buffer, chunkHeader.byteOffset, chunkHeader.byteLength);
    const length = view.getUint32(0, false);
    const type = asciiAt(chunkHeader, 4, 4);
    if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') {
      throw new Error('Animated PNG images are not supported');
    }
    const chunkEnd = offset + 12 + length;
    if (chunkEnd > file.size) throw new Error('PNG image has an invalid chunk sequence');
    if (type === 'IEND') {
      if (length !== 0) throw new Error('PNG image has an invalid IEND chunk');
      return;
    }
    offset = chunkEnd;
    chunkCount += 1;
  }

  throw new Error('PNG image has an invalid or excessive chunk sequence');
}

async function rejectOversizedSvg(file: File, mimeType: string, isWanted?: () => boolean): Promise<Blob | undefined> {
  if (file.size > MAX_SVG_SOURCE_BYTES) {
    throw new Error(`SVG source exceeds the ${MAX_SVG_SOURCE_BYTES} byte import limit`);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  // The whole source has been read: the decode, the XML parse and the flattening are what a stale load must not start.
  checkImageRequest(isWanted);
  const isUtf16Le = (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0x3c && bytes[1] === 0x00);
  const isUtf16Be = (bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0x00 && bytes[1] === 0x3c);
  const hasUtf8Bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const signatureEncoding = isUtf16Le ? 'utf-16le' : isUtf16Be ? 'utf-16be' : hasUtf8Bom ? 'utf-8' : undefined;
  const declaredEncoding = xmlDeclaredEncoding(bytes, isUtf16Le, isUtf16Be, hasUtf8Bom);
  const mimeEncoding = /(?:^|;)\s*charset\s*=\s*["']?([^;"']+)/i.exec(mimeType)?.[1]?.trim();
  const encoding = signatureEncoding ?? mimeEncoding ?? declaredEncoding ?? 'utf-8';
  let text: string;
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`SVG image uses an unsupported or invalid text encoding: ${encoding}`);
  }
  const document = new DOMParser().parseFromString(text, 'image/svg+xml');
  const root = document.documentElement;
  if (root.localName.toLowerCase() !== 'svg' || (root.namespaceURI && root.namespaceURI !== SVG_NAMESPACE)) {
    throw new Error('SVG image has invalid XML dimensions');
  }
  const inlineStyle = root.getAttribute('style') ?? '';
  if (hasUnsupportedInlineSizing(inlineStyle)) {
    throw new Error('SVG image uses unsupported CSS sizing that cannot be safely preflighted');
  }
  const stylesheetSizing = [...document.querySelectorAll('style')].some((style) => {
    if (style.getAttribute('media')?.trim().toLowerCase() === 'not all') return false;
    return stylesheetSizesRoot(stripCssComments(style.textContent ?? ''), root);
  });
  const externalStylesheet =
    document.querySelector('style[href], link[rel~="stylesheet"]') !== null ||
    [...document.childNodes].some((node) => node.nodeType === 7 && node.nodeName.toLowerCase() === 'xml-stylesheet');
  if (stylesheetSizing || externalStylesheet) {
    throw new Error('SVG image uses stylesheet sizing that cannot be safely preflighted');
  }
  const { width, height } = svgRootSizing(root);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('SVG image has invalid intrinsic dimensions');
  }
  if (width * height > MAX_CREATABLE_DOCUMENT_PIXELS) {
    throw new Error(
      `SVG image is too large to open (${width}×${height}). Maximum is ${MAX_CREATABLE_DOCUMENT_PIXELS} pixels.`
    );
  }

  const flattenedPng = flattenedPngFromSvg(root, width, height, text);
  if (flattenedPng) return flattenedPng;
  if (hasUnsafeSvgResources(document)) {
    throw new Error('SVG image uses an embedded resource that cannot be safely preflighted');
  }
  return undefined;
}

function xmlDeclaredEncoding(
  bytes: Uint8Array,
  isUtf16Le: boolean,
  isUtf16Be: boolean,
  hasUtf8Bom: boolean
): string | undefined {
  const stride = isUtf16Le || isUtf16Be ? 2 : 1;
  const hasUtf16Bom = (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);
  const start = hasUtf16Bom ? 2 : hasUtf8Bom ? 3 : 0;
  const charAt = (index: number) => {
    const offset = start + index * stride;
    if (offset + stride > bytes.length) return '';
    return String.fromCharCode(
      stride === 1
        ? bytes[offset]
        : isUtf16Le
          ? bytes[offset] | (bytes[offset + 1] << 8)
          : (bytes[offset] << 8) | bytes[offset + 1]
    );
  };
  if (Array.from('<?xml').some((character, index) => charAt(index) !== character)) return undefined;

  let index = 5;
  while (index < Math.floor((bytes.length - start) / stride)) {
    while (/\s/.test(charAt(index))) index += 1;
    if (charAt(index) === '?' && charAt(index + 1) === '>') return undefined;
    const nameStart = index;
    while (/[\w:.-]/.test(charAt(index))) index += 1;
    if (index === nameStart) {
      index += 1;
      continue;
    }
    const name = Array.from({ length: index - nameStart }, (_, offset) => charAt(nameStart + offset)).join('');
    while (/\s/.test(charAt(index))) index += 1;
    if (charAt(index) !== '=') continue;
    index += 1;
    while (/\s/.test(charAt(index))) index += 1;
    const quote = charAt(index);
    if (quote !== '"' && quote !== "'") continue;
    index += 1;
    const valueStart = index;
    while (index < Math.floor((bytes.length - start) / stride) && charAt(index) !== quote) index += 1;
    if (name === 'encoding') {
      return Array.from({ length: index - valueStart }, (_, offset) => charAt(valueStart + offset)).join('');
    }
    index += 1;
  }
  return undefined;
}

function validateDecodedImageDimensions(image: HTMLImageElement): void {
  const width = image.naturalWidth || image.width;
  const height = image.naturalHeight || image.height;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('Image has invalid dimensions to open');
  }
  if (width * height > MAX_CREATABLE_DOCUMENT_PIXELS) {
    throw new Error(
      `Image is too large to open (${width}×${height}). Maximum is ${MAX_CREATABLE_DOCUMENT_PIXELS} pixels.`
    );
  }
}

function hasTiffSignature(signature: Uint8Array): boolean {
  return (
    signature.length >= 4 &&
    ((signature[0] === 0x49 &&
      signature[1] === 0x49 &&
      (signature[2] === 0x2a || signature[2] === 0x2b) &&
      signature[3] === 0x00) ||
      (signature[0] === 0x4d &&
        signature[1] === 0x4d &&
        signature[2] === 0x00 &&
        (signature[3] === 0x2a || signature[3] === 0x2b)))
  );
}

function isTiffFile(file: File, signature: Uint8Array): boolean {
  return (
    /\.(?:tif|tiff)$/i.test(file.name) || TIFF_MIME_TYPES.has(file.type.toLowerCase()) || hasTiffSignature(signature)
  );
}

function isBmpFile(file: File, signature: Uint8Array): boolean {
  return /\.bmp$/i.test(file.name) || BMP_MIME_TYPES.has(file.type.toLowerCase()) || asciiAt(signature, 0, 2) === 'BM';
}

function isGifFile(file: File, signature: Uint8Array): boolean {
  return /\.gif$/i.test(file.name) || file.type.toLowerCase() === 'image/gif' || asciiAt(signature, 0, 3) === 'GIF';
}

function isAvifFile(file: File, signature: Uint8Array): boolean {
  if (/\.avif$/i.test(file.name) || file.type.toLowerCase() === 'image/avif') return true;
  if (asciiAt(signature, 4, 4) !== 'ftyp') return false;
  for (let offset = 8; offset + 4 <= signature.length; offset += 4) {
    if (asciiAt(signature, offset, 4) === 'avif' || asciiAt(signature, offset, 4) === 'avis') return true;
  }
  return false;
}

function isIcoFile(file: File, signature: Uint8Array): boolean {
  return (
    /\.ico$/i.test(file.name) ||
    ICO_MIME_TYPES.has(file.type.toLowerCase()) ||
    (signature.length >= 4 && signature[0] === 0 && signature[1] === 0 && signature[2] === 1 && signature[3] === 0)
  );
}

function isSvgFile(file: File, signature: Uint8Array): boolean {
  if (/\.svg$/i.test(file.name) || mimeEssence(file.type) === 'image/svg+xml') return true;
  const utf16Le = (signature[0] === 0xff && signature[1] === 0xfe) || (signature[0] === 0x3c && signature[1] === 0x00);
  const utf16Be = (signature[0] === 0xfe && signature[1] === 0xff) || (signature[0] === 0x00 && signature[1] === 0x3c);
  const header = new TextDecoder(utf16Le ? 'utf-16le' : utf16Be ? 'utf-16be' : 'utf-8')
    .decode(signature)
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase();
  return (
    header.startsWith('<svg') ||
    (header.startsWith('<?xml') && (header.includes('<svg') || file.type.toLowerCase().startsWith('image/')))
  );
}

export interface LoadDocumentOptions {
  /**
   * False once the load is not wanted any more (the Open lane's provider was torn down): asked after each wait that comes
   * before an expensive step, so a file whose sniff, loader import or payload read was still running spends no codec or
   * decode on a result nobody will take. Below that, the per-format preflights of an image ask it before each further Blob read
   * (each chunk header of a PNG, each page of a header walk, the parse of an SVG source once it is read, each chunk header of
   * the density scan of a PNG or JPEG), and a decoded image that nobody will take is freed and the load ends as superseded.
   * Once false it stays false. A read or decode that has already started cannot be stopped: it runs to its end and its owner
   * frees what it made.
   */
  isWanted?: () => boolean;
}

const LOAD_SUPERSEDED = 'The file load was superseded before it was decoded';

/** Ends a load that is not wanted any more. A read or decode already started must still settle; this only stops the next step. */
function checkImageRequest(isWanted?: () => boolean) {
  if (isWanted && !isWanted()) throw new Error(LOAD_SUPERSEDED);
}

export async function loadDocumentFile(file: File, options: LoadDocumentOptions = {}): Promise<ImageUploadResponse> {
  const { isWanted } = options;
  const stillWanted = () => checkImageRequest(isWanted);
  // A decode that was already running cannot be stopped; its result is this load's own, so when nobody will take it any
  // more it is freed here and the load ends as superseded.
  const takeIfWanted = <Decoded extends { removeAttribute(name: string): void }>(image: Decoded): Decoded => {
    try {
      stillWanted();
    } catch (error) {
      image.removeAttribute('src');
      throw error;
    }
    return image;
  };
  const signatureBuffer = await file.slice(0, 64).arrayBuffer();
  stillWanted();
  const signature = new Uint8Array(signatureBuffer);
  if (/\.psd$/i.test(file.name) || asciiAt(signature, 0, 4) === '8BPS' || file.type === 'image/vnd.adobe.photoshop') {
    const { loadPsd, validatePsdHeader } = await import('./psd-utils.ts');
    stillWanted();
    validatePsdHeader(signatureBuffer);
    const buffer = await file.arrayBuffer();
    stillWanted();
    if (pageView().retryUnsettledMemory()) throw new Error('Physical memory retirement is unsettled');
    return { fileName: file.name, document: await (isWanted ? loadPsd(buffer, { isWanted }) : loadPsd(buffer)) };
  }
  if (isTiffFile(file, signature)) {
    const { loadTiffFile } = await import('./tiff-utils.ts');
    stillWanted();
    if (pageView().retryUnsettledMemory()) throw new Error('Physical memory retirement is unsettled');
    const image = await (isWanted ? loadTiffFile(file, stillWanted) : loadTiffFile(file));
    return { fileName: file.name, image: takeIfWanted(image) };
  }
  if (isBmpFile(file, signature)) {
    const { loadBmpFile } = await import('./bmp-utils.ts');
    stillWanted();
    if (pageView().retryUnsettledMemory()) throw new Error('Physical memory retirement is unsettled');
    const image = await (isWanted ? loadBmpFile(file, stillWanted) : loadBmpFile(file)).catch((error: unknown) => {
      stillWanted();
      throw error;
    });
    return { fileName: file.name, image: takeIfWanted(image) };
  }
  if (isAvifFile(file, signature)) {
    const { loadAvifFile } = await import('./avif-utils.ts');
    stillWanted();
    if (pageView().retryUnsettledMemory()) throw new Error('Physical memory retirement is unsettled');
    const image = await (isWanted ? loadAvifFile(file, stillWanted) : loadAvifFile(file)).catch((error: unknown) => {
      stillWanted();
      throw error;
    });
    return { fileName: file.name, image: takeIfWanted(image) };
  }
  if (isIcoFile(file, signature)) {
    const { loadIcoFile } = await import('./ico-utils.ts');
    stillWanted();
    if (pageView().retryUnsettledMemory()) throw new Error('Physical memory retirement is unsettled');
    return { fileName: file.name, image: takeIfWanted(await loadIcoFile(file)) };
  }
  if (isGifFile(file, signature)) {
    return { fileName: file.name, image: takeIfWanted(await loadImageFile(file, 'image/gif', isWanted)) };
  }
  if (isSvgFile(file, signature)) {
    const mimeType = mimeEssence(file.type) === 'image/svg+xml' ? file.type : 'image/svg+xml';
    return { fileName: file.name, image: takeIfWanted(await loadImageFile(file, mimeType, isWanted)) };
  }
  const image = takeIfWanted(await loadImageFile(file, undefined, isWanted));
  // The density scan is read-only and answers null when it is stopped; whether anyone still wants the file is asked again
  // after it, so a request that ended meanwhile frees the decoded image once and ends as superseded.
  const resolution = await readRasterResolution(file, isWanted);
  takeIfWanted(image);
  return { fileName: file.name, image, ...(resolution !== null ? { resolution } : {}) };
}

function reportDownloadCleanupFailure(action: string, error: unknown) {
  try {
    console.error(`downloadBlob: ${action} failed`, error);
  } catch {
    // Diagnostics must not replace the operation result.
  }
}

function removeDownloadLink(link: HTMLAnchorElement) {
  try {
    link.remove();
  } catch (removeError) {
    try {
      const parent = link.parentNode;
      if (!parent) return;
      parent.removeChild(link);
    } catch (fallbackError) {
      reportDownloadCleanupFailure('anchor removal', removeError);
      reportDownloadCleanupFailure('anchor removal fallback', fallbackError);
    }
  }
}

export function downloadBlob(blob: Blob, fileName: string, extension: string) {
  const url = URL.createObjectURL(blob);
  let link: HTMLAnchorElement | null = null;
  let clickAttempted = false;
  let primaryFailure: { error: unknown } | null = null;

  try {
    link = document.createElement('a');
    link.href = url;
    link.download = withFileExtension(fileName, extension);
    document.body.appendChild(link);
    clickAttempted = true;
    link.click();
  } catch (error) {
    primaryFailure = { error };
  } finally {
    if (link) removeDownloadLink(link);
    try {
      setTimeout(() => {
        try {
          URL.revokeObjectURL(url);
        } catch (error) {
          reportDownloadCleanupFailure('object URL revocation', error);
        }
      }, 1000);
    } catch (error) {
      reportDownloadCleanupFailure('object URL revocation scheduling', error);
      // Never revoke early after attempting the click: the browser may still need the URL.
      // Use the independent interval API as a delayed fallback after any click attempt.
      // If every asynchronous scheduler is unavailable, retaining the URL is safer than
      // revoking it while the browser may still be consuming the download.
      if (!clickAttempted) {
        try {
          URL.revokeObjectURL(url);
        } catch (revokeError) {
          reportDownloadCleanupFailure('object URL revocation', revokeError);
        }
      } else {
        try {
          let revocationAttempted = false;
          const fallbackTimer = setInterval(() => {
            if (revocationAttempted) return;
            revocationAttempted = true;
            try {
              clearInterval(fallbackTimer);
            } catch (clearError) {
              reportDownloadCleanupFailure('object URL revocation fallback timer cleanup', clearError);
              try {
                clearTimeout(fallbackTimer);
              } catch (fallbackClearError) {
                reportDownloadCleanupFailure('object URL revocation fallback timeout cleanup', fallbackClearError);
              }
            }
            try {
              URL.revokeObjectURL(url);
            } catch (revokeError) {
              reportDownloadCleanupFailure('object URL revocation', revokeError);
            }
          }, 1000);
        } catch (fallbackError) {
          reportDownloadCleanupFailure('object URL revocation fallback scheduling', fallbackError);
        }
      }
    }
  }

  if (primaryFailure) throw primaryFailure.error;
}

export const loadImageFile = async (
  file: File,
  detectedMimeType?: string,
  isWanted?: () => boolean
): Promise<HTMLImageElement> => {
  if (!file || (!detectedMimeType && !file.type.startsWith('image/') && !BROWSER_IMAGE_EXTENSIONS.test(file.name))) {
    throw new Error('Not an image file');
  }

  const isGif =
    detectedMimeType?.toLowerCase() === 'image/gif' ||
    file.type.toLowerCase() === 'image/gif' ||
    /\.gif$/i.test(file.name);
  // PEWORK-1642: `isWanted` is asked before every read that follows another wait, down to each page of a header walk
  // (the caller asked just before it entered). Nothing here stops a read that has begun; the next one is not started for a
  // load nobody wants.
  if (isGif) await rejectOversizedGif(file, isWanted);
  const svgMimeType = detectedMimeType ?? file.type;
  const isSvg = mimeEssence(svgMimeType) === 'image/svg+xml' || /\.svg$/i.test(file.name);
  const flattenedPng = isSvg ? await rejectOversizedSvg(file, svgMimeType, isWanted) : undefined;
  let isPng = false;
  let isWebp = false;
  let isJpeg = false;
  if (!isSvg) {
    checkImageRequest(isWanted);
    const pngHeader = new Uint8Array(await file.slice(0, 33).arrayBuffer());
    const hasPngSignature = PNG_SIGNATURE.every((byte, index) => pngHeader[index] === byte);
    isPng = mimeEssence(svgMimeType) === 'image/png' || /\.png$/i.test(file.name) || hasPngSignature;
    if (isPng) await rejectOversizedPng(file, pngHeader, isWanted);
    const hasJpegSignature = pngHeader[0] === 0xff && pngHeader[1] === 0xd8;
    const hasWebpSignature =
      pngHeader.length >= 12 && asciiAt(pngHeader, 0, 4) === 'RIFF' && asciiAt(pngHeader, 8, 4) === 'WEBP';
    const claimsWebp = mimeEssence(svgMimeType) === 'image/webp' || (!detectedMimeType && /\.webp$/i.test(file.name));
    const claimsJpeg =
      mimeEssence(svgMimeType) === 'image/jpeg' ||
      /\.jpe?g$/i.test(file.name) ||
      (hasJpegSignature && mimeEssence(svgMimeType) === 'image/jpeg');
    isWebp = !isPng && (hasWebpSignature || (claimsWebp && !hasJpegSignature));
    if (isWebp) {
      checkImageRequest(isWanted);
      await preflightWebp(file, isWanted);
    }
    isJpeg = !isPng && !isWebp && (hasJpegSignature || (claimsJpeg && !hasWebpSignature));
    if (isJpeg) await preflightJpeg(file, isWanted);
  }

  checkImageRequest(isWanted);
  const source = flattenedPng ?? (detectedMimeType ? new Blob([file], { type: detectedMimeType }) : file);

  // These formats stay on the native decoder path after their existing admission checks, so
  // opening a GIF does not create a base64 copy of the complete source.
  // A flattened self-export is already a checked PNG: an object URL decodes it without a second base64 copy.
  if (flattenedPng || isGif || isPng || isWebp || isJpeg) {
    const loadImage = (url: string): Promise<HTMLImageElement> =>
      new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('Failed to load image'));
        if (pageView().retryUnsettledMemory()) throw new Error('Physical memory retirement is unsettled');
        checkImageRequest(isWanted);
        if (pageView().hasUnsettledMemory()) throw new Error('Physical memory retirement is unsettled');
        img.src = url;
      });
    const url = URL.createObjectURL(source);
    try {
      const image = await loadImage(url);
      validateDecodedImageDimensions(image);
      return image;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      if (isWanted && !isWanted()) return reject(new Error(LOAD_SUPERSEDED));
      const img = new Image();
      img.onload = () => {
        try {
          validateDecodedImageDimensions(img);
          resolve(img);
        } catch (error) {
          reject(error);
        }
      };
      img.onerror = () => {
        reject(new Error('Failed to load image'));
      };
      try {
        if (pageView().retryUnsettledMemory()) throw new Error('Physical memory retirement is unsettled');
        checkImageRequest(isWanted);
        if (pageView().hasUnsettledMemory()) throw new Error('Physical memory retirement is unsettled');
        img.src = e.target?.result as string;
      } catch (error) {
        reject(error);
      }
    };
    reader.onerror = () => {
      reject(new Error('Failed to read file'));
    };
    reader.readAsDataURL(source);
  });
};

export async function saveImageToDisk(
  canvas: HTMLCanvasElement,
  fileName: string,
  format: string,
  quality?: number,
  /** The document's pixels per inch. PNG and JPEG carry it; the other formats are written without it. */
  resolution: DocumentResolution = null
): Promise<void> {
  const imageFormat = resolveImageFormat(format);
  if (imageFormat.encoding !== 'canvas') {
    let blob: Blob | undefined;
    switch (imageFormat.encoding) {
      case 'tiff': {
        const { encodeTiff } = await import('./tiff-utils.ts');
        blob = await encodeTiff(canvas);
        break;
      }
      case 'bmp': {
        const { encodeBmp } = await import('./bmp-utils.ts');
        blob = await encodeBmp(canvas);
        break;
      }
      case 'gif': {
        const { encodeGif } = await import('./gif-utils.ts');
        blob = await encodeGif(canvas);
        break;
      }
      case 'avif': {
        const { encodeAvif } = await import('./avif-utils.ts');
        blob = await encodeAvif(canvas);
        break;
      }
      case 'ico': {
        const { encodeIco } = await import('./ico-utils.ts');
        blob = await encodeIco(canvas);
        break;
      }
      case 'svg': {
        const { encodeSvg } = await import('./svg-utils.ts');
        blob = encodeSvg(canvas);
        break;
      }
    }
    if (!blob) throw new Error(`Unsupported image format: ${format}`);
    downloadBlob(blob, fileName, imageFormat.extension);
    return;
  }

  return new Promise((resolve, reject) => {
    // Create a blob from the canvas and trigger download
    const handleBlob = (blob: Blob | null) => {
      if (blob) {
        // `toBlob` may answer an unsupported MIME type with a PNG (HTML Standard, canvas.toBlob), and the
        // blob reports what it really holds. Saving that under the requested extension would hand the user a
        // mislabelled file and report success, so a blob that names another type is refused. A blob with no
        // type says nothing either way and is kept.
        const returnedType = mimeEssence(blob.type);
        if (returnedType && returnedType !== imageFormat.mimeType) {
          reject(
            new Error(
              `This browser cannot encode ${imageFormat.label} (it returned ${returnedType}). Choose another format.`
            )
          );
          return;
        }
        const download = (encoded: Blob) => {
          downloadBlob(encoded, fileName, imageFormat.extension);
          resolve();
        };
        if (resolution !== null) {
          withRasterResolution(blob, resolution).then(download).catch(reject);
          return;
        }
        try {
          download(blob);
        } catch (error) {
          reject(error);
        }
      } else {
        reject(new Error('Failed to create blob from canvas'));
      }
    };

    try {
      const normalizedQuality =
        quality === undefined || !Number.isFinite(quality) ? undefined : Math.min(1, Math.max(0, quality));
      if (imageFormat.supportsQuality && normalizedQuality !== undefined) {
        canvas.toBlob(handleBlob, imageFormat.mimeType, normalizedQuality);
      } else {
        canvas.toBlob(handleBlob, imageFormat.mimeType);
      }
    } catch (error) {
      reject(error);
    }
  });
}
