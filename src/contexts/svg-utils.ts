import { MAX_CREATABLE_DOCUMENT_PIXELS } from './raster-utils.ts';

export const MAX_SVG_SOURCE_BYTES = 64 * 1024 * 1024;

const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';

/**
 * The fixed text around the embedded data URL. Every character is ASCII, so `string.length`, UTF-8 bytes
 * and the length of the document `encodeSvg` has always produced are the same number.
 */
function svgWrapper(width: number, height: number): readonly [prefix: string, suffix: string] {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><image href="`,
    `" width="${width}" height="${height}" /></svg>`,
  ];
}

/** Exact size in bytes of the SVG document for a canvas of this size and a data URL of this length. */
export function svgSourceByteLength(width: number, height: number, dataUrlLength: number): number {
  const [prefix, suffix] = svgWrapper(width, height);
  return prefix.length + dataUrlLength + suffix.length;
}

export function encodeSvg(canvas: HTMLCanvasElement): Blob {
  const { width, height } = canvas;
  if (width * height > MAX_CREATABLE_DOCUMENT_PIXELS) {
    throw new Error(
      `SVG image is too large to save (${width}×${height}). Maximum is ${MAX_CREATABLE_DOCUMENT_PIXELS} pixels.`
    );
  }
  const dataUrl = canvas.toDataURL('image/png');
  if (!dataUrl.startsWith(PNG_DATA_URL_PREFIX)) {
    throw new Error('SVG image could not encode the canvas as a PNG data URL');
  }
  // Decide from the exact length BEFORE any second large string or Blob exists.
  const byteLength = svgSourceByteLength(width, height, dataUrl.length);
  if (byteLength > MAX_SVG_SOURCE_BYTES) {
    throw new Error(`SVG image is too large to save (${byteLength} bytes). Maximum is ${MAX_SVG_SOURCE_BYTES} bytes.`);
  }
  const [prefix, suffix] = svgWrapper(width, height);
  return new Blob([prefix, dataUrl, suffix], { type: 'image/svg+xml' });
}
