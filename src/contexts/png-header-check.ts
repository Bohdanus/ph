/**
 * PEWORK-289: the importer's decision about a PNG header, made by the one shared parser.
 *
 * `preflightPngHeader` (src/engine/memory/png-open-preflight.ts) is the only place that knows what a valid PNG
 * header is. This adapter turns its outcome into the three answers the importer's two call sites need, so that
 * what a user sees does not change: "invalid IHDR", "too large to open (W×H)", or carry on with the size.
 *
 * Why `too-large` also covers widths above the PNG specification's 2^31 - 1 and a raster that is not a safe
 * integer: the importer's former private parser read a 32-bit width and let the pixel-count check reject it, so
 * those headers always produced the "too large" message. The primitive reports them as `invalid`, because its
 * reason order verifies the CRC and the field values first, a CRC-valid header that gets that far is a genuine
 * oversized image, and its declared size is read back from the same bytes for the message.
 */
import { preflightPngHeader } from '../engine/memory/png-open-preflight.ts';
import { MAX_CREATABLE_DOCUMENT_PIXELS } from '../util/raster-limits.ts';

export type PngHeaderCheck =
  | { kind: 'invalid' }
  | { kind: 'too-large'; width: number; height: number }
  | { kind: 'ok'; width: number; height: number };

/** Decide on the first bytes of a PNG (at most 33 are read). Never throws for any byte content. */
export function checkPngHeader(header: Uint8Array): PngHeaderCheck {
  const outcome = preflightPngHeader(header);
  if (outcome.kind === 'png') {
    const { width, height } = outcome;
    return width * height > MAX_CREATABLE_DOCUMENT_PIXELS
      ? { kind: 'too-large', width, height }
      : { kind: 'ok', width, height };
  }
  if (outcome.kind === 'invalid' && (outcome.reason === 'dimension-too-large' || outcome.reason === 'rgba8-overflow')) {
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    return { kind: 'too-large', width: view.getUint32(16, false), height: view.getUint32(20, false) };
  }
  return { kind: 'invalid' };
}
