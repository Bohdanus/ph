/**
 * PEWORK-211, the decode-entrypoint audit: every place application source turns an image into 8-bit
 * pixels (HTMLImageElement, `new Image`, `createImageBitmap`, `getImageData`, an image codec
 * package), each classified by someone who read it. A NEW site fails this test until it is added to
 * `ALLOWED_SITES` with a kind and a reason, and a site that disappears fails it too, so the list
 * cannot rot into a record of code that is gone.
 *
 * What this test is NOT. The audit's other half, "fail if an 8-bit path is used for a 16-bit file",
 * needs a 16-bit decoder to route files to, and PEWORK-126 (PNG16 and TIFF16 decode) has not landed.
 * Until it does there is nothing to assert against except the list below: the entries marked
 * `sees16Bit: 'yes'` are the paths that accept a 16-bit file and quantise it, and
 * `PATHS_THAT_QUANTISE_16_BIT_FILES` pins exactly which they are. When PEWORK-126 lands, those entries
 * are the ones to re-route, and this test is where the change shows up.
 *
 * The audit document is docs/implementation/ph-decode-entrypoints.md. Every `file-decode` entry must
 * be named there, so the document and the list cannot drift apart.
 *
 * Line numbers are deliberately absent everywhere: a site is a file, an enclosing function and a
 * primitive, which survive edits that move code.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  isProductionSourcePath,
  packageOf,
  scanSource,
  scanTree,
  type Primitive,
  type Site,
} from './decode-scanner.ts';

const REPOSITORY_ROOT = join(import.meta.dirname, '../../../..');
const AUDIT_DOCUMENT = 'docs/implementation/ph-decode-entrypoints.md';

type Kind =
  /** Turns the bytes of a user's file (open, drop) or clipboard blob (paste) into pixels, or is the loader that returns the result. */
  | 'file-decode'
  /** Consumes a value that has already been decoded to 8 bits. Cannot see a file. */
  | 'decoded-image-plumbing'
  /** Reads pixels back from a canvas that already exists. 8-bit by construction; never sees a file. */
  | 'canvas-readback'
  /** Copies a canvas or bitmap into an ImageBitmap. Never sees a file. */
  | 'bitmap-copy'
  /** Decodes or draws only to make a small preview. Its output is never written into a document or a saved file. */
  | 'preview-only'
  /** Writes a file; the only read it makes is of the canvas being saved. */
  | 'encoder'
  /** Names `HTMLImageElement` in a type and nothing else. */
  | 'type-only';

type Trigger = 'open' | 'drop' | 'paste';

type Entry = {
  file: string;
  /** The enclosing function, or `*` for every site of this primitive in the file. */
  symbol: string;
  primitive: Primitive;
  /** For a `decoder-import`, the module specifier. */
  specifier?: string;
  count: number;
  kind: Kind;
  /** `file-decode` only: the user actions that reach it. */
  triggers?: readonly Trigger[];
  /** `file-decode` only: whether the input can be a 16-bit file that this site then reduces to 8 bits. */
  sees16Bit?: 'yes' | 'no';
  reason: string;
};

const READBACK =
  'Reads pixels of a document canvas that already exists, so the data is 8-bit before this code runs; it never opens a file.';

const readback = (file: string, count: number): Entry => ({
  file,
  symbol: '*',
  primitive: 'getImageData',
  count,
  kind: 'canvas-readback',
  reason: READBACK,
});

const typeOnly = (file: string, symbol: string, count = 1): Entry => ({
  file,
  symbol,
  primitive: 'HTMLImageElement',
  count,
  kind: 'type-only',
  reason: 'A type annotation for a value the browser has already decoded to 8 bits.',
});

const bitmapCopy = (file: string, symbol: string, count: number, reason: string): Entry => ({
  file,
  symbol,
  primitive: 'createImageBitmap',
  count,
  kind: 'bitmap-copy',
  reason,
});

/** The reviewed list. The comparer below fails on anything that is not here, and on anything here that is gone. */
const ALLOWED_SITES: readonly Entry[] = [
  // ---- ADD PHOTO: a second static PNG, admitted by its header before the loader runs (PEWORK-628) -
  typeOnly('src/contexts/SecondPhotoProvider.tsx', 'SecondPhotoProvider'),
  bitmapCopy(
    'src/contexts/SecondPhotoProvider.tsx',
    'SecondPhotoProvider',
    2,
    'Feature check and copy of the <img> loadDocumentFile already decoded from a header-admitted static PNG; this call opens no file.'
  ),

  // ---- OPEN, DROP and PASTE: the loaders ---------------------------------------------------------
  {
    file: 'src/contexts/image-load-save-utils.ts',
    symbol: 'loadImageFile',
    primitive: 'new-Image',
    count: 1,
    kind: 'file-decode',
    triggers: ['open', 'drop', 'paste'],
    sees16Bit: 'yes',
    reason:
      'PNG and GIF: format preflight, then a scoped blob URL into new Image(); GIF retains the first-frame behavior. SVG and types without their own loader use a FileReader data URL. rejectOversizedPng reads a PNG header bit depth only to validate it, then the browser decodes a 16-bit PNG to 8 bits.',
  },
  {
    file: 'src/contexts/image-load-save-utils.ts',
    symbol: 'loadImage',
    primitive: 'new-Image',
    count: 1,
    kind: 'file-decode',
    triggers: ['open', 'drop', 'paste'],
    sees16Bit: 'no',
    reason: 'WebP and JPEG: blob URL into new Image(). Browsers decode neither format above 8 bits.',
  },
  {
    file: 'src/contexts/image-load-save-utils.ts',
    symbol: 'loadImageFile',
    primitive: 'HTMLImageElement',
    count: 1,
    kind: 'file-decode',
    triggers: ['open', 'drop', 'paste'],
    sees16Bit: 'yes',
    reason: 'The loader every non-special type goes through; it returns an HTMLImageElement.',
  },
  typeOnly('src/contexts/image-load-save-utils.ts', 'loadImage'),
  typeOnly('src/contexts/image-load-save-utils.ts', 'validateDecodedImageDimensions'),
  {
    file: 'src/contexts/tiff-utils.ts',
    symbol: 'tiffCanvasToImage',
    primitive: 'new-Image',
    count: 1,
    kind: 'file-decode',
    triggers: ['open', 'drop', 'paste'],
    sees16Bit: 'yes',
    reason:
      'TIFF: UTIF decodes, the 16-bit RGB path (convertTiffRgb16ToRgba) and tiffPageToRgba reduce samples to RGBA8 by hand, the 8-bit canvas is encoded to a PNG blob and decoded again by new Image(). Paste reaches it only through signature sniffing: the clipboard MIME allow-list excludes TIFF, but a blob typed as an allowed MIME whose bytes are TIFF is routed here by loadDocumentFile.',
  },
  {
    file: 'src/contexts/tiff-utils.ts',
    symbol: 'tiffCanvasToImage',
    primitive: 'HTMLImageElement',
    count: 1,
    kind: 'file-decode',
    triggers: ['open', 'drop', 'paste'],
    sees16Bit: 'yes',
    reason: 'Return type of the TIFF canvas-to-image step.',
  },
  {
    file: 'src/contexts/tiff-utils.ts',
    symbol: 'loadTiffFile',
    primitive: 'HTMLImageElement',
    count: 1,
    kind: 'file-decode',
    triggers: ['open', 'drop', 'paste'],
    sees16Bit: 'yes',
    reason: 'The TIFF loader entry point; it returns an HTMLImageElement.',
  },
  {
    file: 'src/contexts/avif-utils.ts',
    symbol: 'loadAvifFile',
    primitive: 'HTMLImageElement',
    count: 1,
    kind: 'file-decode',
    triggers: ['open', 'drop', 'paste'],
    sees16Bit: 'yes',
    reason:
      '@jsquash/avif decode() returns ImageData, which is RGBA8, so a 10 or 12-bit AVIF is reduced inside the codec; the result is then drawn to a canvas and re-decoded through a PNG data URL. Not exercised with a high-bit-depth AVIF in this ticket. Paste reaches it only through signature sniffing, as for TIFF.',
  },
  {
    file: 'src/contexts/bmp-utils.ts',
    symbol: 'loadBmpFile',
    primitive: 'HTMLImageElement',
    count: 1,
    kind: 'file-decode',
    triggers: ['open', 'drop', 'paste'],
    sees16Bit: 'no',
    reason:
      'Hand-written BMP decoder into RGBA8. BMP has no 16-bit-per-channel mode (its 16-bit modes are 5-6-5 packed colour).',
  },
  {
    file: 'src/contexts/ico-utils.ts',
    symbol: 'loadIcoFile',
    primitive: 'new-Image',
    count: 1,
    kind: 'file-decode',
    triggers: ['open', 'drop', 'paste'],
    sees16Bit: 'yes',
    reason:
      'ICO with a PNG entry: blob URL into new Image(), so a 16-bit PNG entry would be reduced by the browser. ICO PNG entries are 8-bit by convention.',
  },
  {
    file: 'src/contexts/ico-utils.ts',
    symbol: 'loadIcoFile',
    primitive: 'HTMLImageElement',
    count: 2,
    kind: 'file-decode',
    triggers: ['open', 'drop', 'paste'],
    sees16Bit: 'yes',
    reason:
      'The ICO loader entry point and its decoded value; ICO with a DIB entry goes through the hand-written BMP-icon decoder.',
  },
  {
    file: 'src/contexts/raster-utils.ts',
    symbol: 'loadImageSource',
    primitive: 'new-Image',
    count: 1,
    kind: 'decoded-image-plumbing',
    reason: 'Loads a PNG data URL the app itself wrote from RGBA8 pixels (AVIF, BMP and ICO-DIB results).',
  },
  typeOnly('src/contexts/raster-utils.ts', 'loadImageSource'),
  typeOnly('src/contexts/raster-utils.ts', 'imageDataToImage'),
  {
    file: 'src/contexts/raster-frame.ts',
    symbol: 'read',
    primitive: 'getImageData',
    count: 1,
    kind: 'canvas-readback',
    reason: 'Compares decoded replay rasters in tiles of at most 1024 per side for a History switch; opens no file.',
  },
  {
    file: 'src/contexts/raster-utils.ts',
    symbol: 'getCanvasImageData',
    primitive: 'getImageData',
    count: 1,
    kind: 'canvas-readback',
    reason: 'Reads a canvas for the AVIF encoder; never opens a file.',
  },
  {
    file: 'src/contexts/useSelectionClipboard.ts',
    symbol: 'decodePreflightedClipboardImage',
    primitive: 'createImageBitmap',
    count: 1,
    kind: 'file-decode',
    triggers: ['paste'],
    sees16Bit: 'no',
    reason:
      'Paste (Ctrl+V, async clipboard read): a BMP blob goes to createImageBitmap directly, every other allowed type goes through loadDocumentFile first and this call then receives its HTMLImageElement. The 16-bit exposure is upstream in the loaders above; Chromium also sanitises clipboard images to 8-bit PNG (not verified here).',
  },
  // ---- PREVIEWS: small pictures that never become document pixels ------------------------------
  {
    file: 'src/components/PhotoCarousel/photoThumbnail.ts',
    symbol: 'renderInBrowser',
    primitive: 'createImageBitmap',
    count: 1,
    kind: 'preview-only',
    reason:
      'Photo carousel thumbnails (PEWORK-1024): decodes a Blob at a size of at most 256 px on the long edge so a cell can show the photo, then encodes that to a small WebP for an object URL. It is a display preview: the result is never loaded into a document, a layer or a saved file, so a 16-bit source reduced to 8 bits here loses nothing that is kept. The carousel does not feed it a Blob: its source is a small canvas copied from the live document canvas (useWorkspaceThumbnails.ts).',
  },
  // ---- OPEN and DROP: what happens to the decoded image ------------------------------------------
  {
    file: 'src/hooks/useApp.ts',
    symbol: 'immutableRaster',
    primitive: 'createImageBitmap',
    count: 2,
    kind: 'decoded-image-plumbing',
    reason:
      'setImageFromUpload turns the loader HTMLImageElement into an immutable ImageBitmap for the new document layer. Its input is already 8-bit.',
  },
  {
    file: 'src/contexts/useLayer.ts',
    symbol: 'immutableRaster',
    primitive: 'createImageBitmap',
    count: 2,
    kind: 'decoded-image-plumbing',
    reason:
      'createLayerFromBitmap makes a mutable source immutable. A pasted ImageBitmap is returned unchanged; an HTMLImageElement or canvas is copied. Input is already 8-bit.',
  },
  bitmapCopy(
    'src/contexts/useLayer.ts',
    'mergeLayers',
    1,
    'Snapshots the composited document canvas for Merge Layers.'
  ),
  bitmapCopy(
    'src/contexts/asset-registry.ts',
    'registerBaselineAsync',
    1,
    'Adopts a mutable raster source as an immutable asset.'
  ),
  typeOnly('src/contexts/asset-registry.ts', 'sourceType', 2),
  bitmapCopy(
    'src/contexts/layer-presentation.ts',
    'materializePresentationBitmap',
    1,
    'Promotes a layer presentation canvas to a bitmap cache.'
  ),
  bitmapCopy('src/contexts/materialization-bitmap.ts', 'toOwnedBitmap', 2, 'Copies a canvas into an owned bitmap.'),
  bitmapCopy(
    'src/contexts/durable-compositor.ts',
    'composeOwnedDocument',
    1,
    'Copies the already-rendered document-frame canvas into a fresh bitmap under the exact heavy producer and its frame/result custody; no file or clipboard bytes enter this conversion.'
  ),
  typeOnly('src/contexts/general-types.ts', '<module>'),
  typeOnly('src/contexts/useFile.tsx', '<module>'),
  // ---- image codec packages ----------------------------------------------------------------------
  {
    file: 'src/contexts/avif-utils.ts',
    symbol: '<module>',
    primitive: 'decoder-import',
    specifier: '@jsquash/avif/codec/enc/avif_enc.wasm?url',
    count: 1,
    kind: 'encoder',
    reason: 'Vite asset URL for the AVIF encoder WASM; no decoding occurs at import.',
  },
  {
    file: 'src/contexts/avif-utils.ts',
    symbol: '<module>',
    primitive: 'decoder-import',
    specifier: '@jsquash/avif/codec/enc/avif_enc_mt.wasm?url',
    count: 1,
    kind: 'encoder',
    reason: 'Vite asset URL for the AVIF encoder WASM; no decoding occurs at import.',
  },
  {
    file: 'src/contexts/avif-utils.ts',
    symbol: '<module>',
    primitive: 'decoder-import',
    specifier: '@jsquash/avif',
    count: 1,
    kind: 'file-decode',
    triggers: ['open', 'drop', 'paste'],
    sees16Bit: 'yes',
    reason: 'AVIF decode (and encode). See loadAvifFile.',
  },
  {
    file: 'src/contexts/tiff-utils.ts',
    symbol: '<module>',
    primitive: 'decoder-import',
    specifier: 'utif',
    count: 1,
    kind: 'file-decode',
    triggers: ['open', 'drop', 'paste'],
    sees16Bit: 'yes',
    reason: 'TIFF decode (and encode). See loadTiffFile.',
  },
  {
    file: 'src/contexts/psd-utils.ts',
    symbol: '<module>',
    primitive: 'decoder-import',
    specifier: 'ag-psd',
    count: 1,
    kind: 'type-only',
    reason: 'A type import (the Layer and BlendMode types); no code runs.',
  },
  {
    file: 'src/contexts/psd-utils.ts',
    symbol: 'loadPsd',
    primitive: 'decoder-import',
    specifier: 'ag-psd',
    count: 1,
    kind: 'file-decode',
    triggers: ['open', 'drop'],
    sees16Bit: 'no',
    reason:
      'PSD decode. The header bit depth is checked first and anything but 8 is refused ("Only 8-bit PSD documents are supported"), so a 16-bit PSD is rejected, not reduced.',
  },
  {
    file: 'src/contexts/psd-utils.ts',
    symbol: 'savePsd',
    primitive: 'decoder-import',
    specifier: 'ag-psd',
    count: 1,
    kind: 'encoder',
    reason: 'PSD encode (savePsd writes a file; it does not read one).',
  },
  {
    file: 'src/contexts/avif-utils.ts',
    symbol: '<module>',
    primitive: 'decoder-import',
    specifier: '@jsquash/avif/encode',
    count: 1,
    kind: 'encoder',
    reason: 'Pre-warms the AVIF encoder; the encode subpath does not decode.',
  },
  {
    file: 'src/contexts/tiff-utils.ts',
    symbol: 'encodeTiff',
    primitive: 'getImageData',
    count: 1,
    kind: 'encoder',
    reason: 'Reads the canvas being saved as TIFF.',
  },
  // ---- canvas readback in tools, selection code and the compositor -------------------------------
  readback('src/components/Main/CropToolArea.tsx', 1),
  readback('src/components/Main/DrawToolArea.tsx', 1),
  readback('src/components/Main/FillToolArea.tsx', 2),
  readback('src/contexts/background-layer.ts', 2),
  readback('src/contexts/delete-cropped.ts', 1),
  readback('src/contexts/layer-pixel-hit.ts', 2),
  readback('src/contexts/layer-renderer.ts', 2),
  readback('src/contexts/materialization.ts', 1),
  readback('src/contexts/raster-backing.ts', 3),
  readback('src/hooks/filter-layer-raster.ts', 1),
  readback('src/hooks/useRect.ts', 1),
  readback('src/tools/blur.ts', 2),
  readback('src/tools/cloneStamp.ts', 3),
  readback('src/tools/color-sampler-readback.ts', 2),
  readback('src/tools/colorReplacement.ts', 2),
  readback('src/tools/curves.ts', 1),
  readback('src/tools/dodgeBurn.ts', 2),
  readback('src/tools/eraser.ts', 5),
  readback('src/tools/fill.ts', 1),
  readback('src/tools/filter.ts', 1),
  readback('src/tools/gradient.ts', 2),
  readback('src/tools/healingBrush.ts', 2),
  readback('src/tools/invert.ts', 1),
  readback('src/tools/moveSelection.ts', 1),
  readback('src/tools/patch.ts', 2),
  readback('src/tools/redEye.ts', 1),
  readback('src/tools/sharpen.ts', 3),
  readback('src/tools/smudge.ts', 2),
  readback('src/tools/smudgePickup.ts', 2),
  readback('src/tools/smudgeV2.ts', 4),
  readback('src/tools/sponge.ts', 2),
  readback('src/tools/spotHealing.ts', 2),
  readback('src/tools/text.ts', 1),
  readback('src/tools/transform.ts', 1),
  readback('src/util/canvas-image-data.ts', 2),
  readback('src/util/selection.ts', 2),
];

/**
 * Packages imported by application source, and what each is. A package that is not here fails the
 * census until somebody says whether it decodes images.
 */
const REVIEWED_PACKAGES: Readonly<Record<string, string>> = {
  react: 'UI, not an image codec',
  'react-dom': 'UI, not an image codec',
  uuid: 'identifiers',
  'lodash-es': 'object helpers',
  'css-tree': 'CSS parsing for SVG sanitising; does not decode pixels',
  pako: 'inflate for TIFF Deflate and PSD ZIP channels; it decompresses bytes, it does not produce pixels',
  gifenc: 'GIF encoder only',
  utif: 'TIFF decode and encode',
  'ag-psd': 'PSD decode and encode',
  '@jsquash/avif': 'AVIF decode and encode',
};

/** The paths a 16-bit file can enter and be reduced to 8 bits, until PEWORK-126 gives it somewhere better to go. */
const PATHS_THAT_QUANTISE_16_BIT_FILES = [
  'src/contexts/avif-utils.ts loadAvifFile',
  'src/contexts/avif-utils.ts <module> decoder-import @jsquash/avif',
  'src/contexts/ico-utils.ts loadIcoFile',
  'src/contexts/image-load-save-utils.ts loadImageFile',
  'src/contexts/tiff-utils.ts <module> decoder-import utif',
  'src/contexts/tiff-utils.ts loadTiffFile',
  'src/contexts/tiff-utils.ts tiffCanvasToImage',
];

// -------------------------------------------------------------------------------------------------
// The comparer
// -------------------------------------------------------------------------------------------------

const siteKey = (site: Pick<Site, 'file' | 'symbol' | 'primitive' | 'specifier'>) =>
  [site.file, site.symbol, site.primitive, site.specifier ?? ''].join('|');

/** Problems with an allow-list's own shape, independent of any source. */
function entryProblems(entries: readonly Entry[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const key = siteKey(entry);
    if (seen.has(key)) problems.push(`duplicate entry ${key}`);
    seen.add(key);
    if (!Number.isInteger(entry.count) || entry.count < 1) problems.push(`entry ${key} needs a count of at least 1`);
    if (entry.reason.trim().length < 20) problems.push(`entry ${key} needs a reason`);
    if (entry.primitive === 'decoder-import' && !entry.specifier) problems.push(`entry ${key} needs a specifier`);
    if (entry.kind === 'file-decode') {
      if (!entry.triggers || entry.triggers.length === 0) problems.push(`file-decode entry ${key} needs triggers`);
      if (entry.sees16Bit !== 'yes' && entry.sees16Bit !== 'no')
        problems.push(`file-decode entry ${key} needs sees16Bit`);
    } else if (entry.triggers || entry.sees16Bit) {
      problems.push(`entry ${key} is not a file-decode but carries triggers or sees16Bit`);
    }
  }
  // A file's sites for one primitive are covered either by one `*` entry or by named symbols, never both.
  const wildcard = new Set(
    entries.filter((e) => e.symbol === '*').map((e) => `${e.file}|${e.primitive}|${e.specifier ?? ''}`)
  );
  for (const entry of entries) {
    if (entry.symbol !== '*' && wildcard.has(`${entry.file}|${entry.primitive}|${entry.specifier ?? ''}`)) {
      problems.push(`entry ${siteKey(entry)} is also covered by a wildcard entry`);
    }
  }
  return problems;
}

/** Everything that differs between what was found and what was reviewed. Empty means they agree. */
function compareSites(sites: readonly Site[], entries: readonly Entry[]): string[] {
  const problems = entryProblems(entries);
  const found = new Map<string, number>();
  for (const site of sites) found.set(siteKey(site), (found.get(siteKey(site)) ?? 0) + 1);

  const wildcards = new Map<string, Entry>();
  const named = new Map<string, Entry>();
  for (const entry of entries) {
    if (entry.symbol === '*') wildcards.set(`${entry.file}|${entry.primitive}|${entry.specifier ?? ''}`, entry);
    else named.set(siteKey(entry), entry);
  }

  const wildcardTotals = new Map<string, number>();
  for (const [key, count] of found) {
    const [file, symbol, primitive, specifier] = key.split('|');
    void symbol;
    const wildcard = wildcards.get(`${file}|${primitive}|${specifier}`);
    if (wildcard) {
      const wildKey = `${file}|${primitive}|${specifier}`;
      wildcardTotals.set(wildKey, (wildcardTotals.get(wildKey) ?? 0) + count);
      continue;
    }
    const entry = named.get(key);
    if (!entry) problems.push(`unclassified decode site ${key} x${count}`);
    else if (entry.count !== count) problems.push(`decode site ${key} is x${count}, reviewed as x${entry.count}`);
  }
  for (const [wildKey, entry] of wildcards) {
    const total = wildcardTotals.get(wildKey) ?? 0;
    if (total === 0) problems.push(`reviewed site ${siteKey(entry)} no longer exists`);
    else if (total !== entry.count) problems.push(`decode sites ${wildKey} are x${total}, reviewed as x${entry.count}`);
  }
  for (const [key, entry] of named) {
    if (!found.has(key)) problems.push(`reviewed site ${key} no longer exists (reviewed as x${entry.count})`);
  }
  return problems.sort();
}

// -------------------------------------------------------------------------------------------------
// Tests of the scanner, on fixtures
// -------------------------------------------------------------------------------------------------

const scan = (text: string, file = 'src/fixture.ts') => scanSource(file, text);
const summary = (sites: readonly Site[]) =>
  sites.map((s) => `${s.symbol} ${s.primitive}${s.specifier ? ` ${s.specifier}` : ''}`);

describe('the decode scanner finds each primitive (positive controls)', () => {
  it('finds new Image() and names its function', () => {
    const { sites } = scan('export function loadIt(src: string) { const image = new Image(); image.src = src; }');
    expect(summary(sites)).toEqual(['loadIt new-Image']);
  });

  it('finds new ImageDecoder()', () => {
    expect(summary(scan('const decode = () => new ImageDecoder({ data, type })').sites)).toEqual([
      'decode new-ImageDecoder',
    ]);
  });

  it('finds createImageBitmap called, called through globalThis, and merely referenced', () => {
    const { sites } = scan(`
      async function a(b: Blob) { return createImageBitmap(b); }
      async function b(c: Blob) { return globalThis.createImageBitmap(c); }
      function c() { const create = globalThis.createImageBitmap; return create; }
    `);
    expect(summary(sites)).toEqual(['a createImageBitmap', 'b createImageBitmap', 'c createImageBitmap']);
  });

  it('finds getImageData as a method call', () => {
    expect(
      summary(scan('function read(ctx: CanvasRenderingContext2D) { return ctx.getImageData(0, 0, 1, 1); }').sites)
    ).toEqual(['read getImageData']);
  });

  it('finds HTMLImageElement in a type position', () => {
    expect(
      summary(scan('export async function load(): Promise<HTMLImageElement> { throw new Error(); }').sites)
    ).toEqual(['load HTMLImageElement']);
  });

  it('finds document.createElement("img") in either case', () => {
    expect(summary(scan(`function a() { return document.createElement('img'); }`).sites)).toEqual(['a img-element']);
    expect(summary(scan(`function b() { return document.createElement("IMG"); }`).sites)).toEqual(['b img-element']);
  });

  it('finds a static import, a dynamic import and a re-export of a codec package', () => {
    const { sites, packages } = scan(`
      import { decode } from '@jsquash/avif';
      import type { Layer } from 'ag-psd';
      export * from 'utif';
      async function load() { return import('ag-psd'); }
    `);
    expect(summary(sites)).toEqual([
      '<module> decoder-import @jsquash/avif',
      '<module> decoder-import ag-psd',
      '<module> decoder-import utif',
      'load decoder-import ag-psd',
    ]);
    expect(packages).toEqual(['@jsquash/avif', 'ag-psd', 'utif']);
  });

  it('finds sites in TSX', () => {
    const { sites } = scanSource(
      'src/Component.tsx',
      `export const Panel = () => { const draw = (c: HTMLCanvasElement) => c.getContext('2d')?.getImageData(0, 0, 1, 1); return <div onClick={() => draw} />; };`
    );
    expect(summary(sites)).toEqual(['draw getImageData']);
  });

  it('finds a site inside a JSX expression, which only parses as TSX', () => {
    const { sites } = scanSource('src/Panel.tsx', 'export const Panel = () => <div>{new Image()}</div>;');
    expect(summary(sites)).toEqual(['Panel new-Image']);
  });

  it('counts every occurrence', () => {
    const { sites } = scan(
      'function f(a: CanvasRenderingContext2D) { a.getImageData(0,0,1,1); a.getImageData(1,1,1,1); }'
    );
    expect(sites).toHaveLength(2);
  });
});

describe('the decode scanner ignores what only looks like a site (negative controls)', () => {
  const none = (text: string) => expect(scan(text).sites).toEqual([]);

  it('ignores line and block comments', () => {
    none(`// new Image() and getImageData\n/* createImageBitmap(HTMLImageElement) */\nconst x = 1;`);
  });

  it('ignores JSDoc', () => {
    none(`/** Uses \`ctx.getImageData\` and \`new Image()\`. */ export const x = 1;`);
  });

  it('ignores strings, template text and error messages', () => {
    none(`throw new Error('createImageBitmap is required to import a mutable raster source');`);
    none('const s = `new Image() then getImageData`;');
    none(`const t = "HTMLImageElement";`);
  });

  it('ignores near misses by name', () => {
    none(`const a = new ImageData(1, 1); const b = new Images(); function getImageDataSafe() {} const c = myImage;`);
    none(`const d = createImageBitmapLater; const e = obj.getImageDatas;`);
  });

  it('ignores other elements and other imports', () => {
    none(`const c = document.createElement('canvas'); const d = document.createElement('div');`);
    expect(
      scan(
        `import React from 'react'; import { isEqual } from 'lodash-es'; import x from './utif.ts'; import y from '@/contexts/ag-psd.ts';`
      ).sites
    ).toEqual([]);
  });

  it('does not treat a lookalike package as a codec', () => {
    expect(
      scan(`import a from 'lodash-es'; import b from 'react-dom/client'; import c from 'css-tree/parser';`).sites
    ).toEqual([]);
  });

  it('ignores createElement with an argument that is not the literal "img"', () => {
    none(`function f(img: string) { return document.createElement(img); }`);
    none(`function g() { return document.createElement(\`img\${1}\`); }`);
  });

  it('ignores a dynamic import whose specifier is not a literal', () => {
    none(`async function f(name: string) { return import(name); }`);
  });
});

describe('the decode scanner names the enclosing symbol', () => {
  const symbols = (text: string) => scan(text).sites.map((s) => s.symbol);

  it('uses a function declaration', () => expect(symbols('function outer() { new Image(); }')).toEqual(['outer']));
  it('uses a const arrow function', () =>
    expect(symbols('const outer = async () => { new Image(); };')).toEqual(['outer']));
  it('uses a const function expression', () =>
    expect(symbols('const outer = function () { new Image(); };')).toEqual(['outer']));
  it('uses a class method', () => expect(symbols('class A { load() { new Image(); } }')).toEqual(['load']));
  it('uses an accessor', () => expect(symbols('class A { get image() { return new Image(); } }')).toEqual(['image']));
  it('uses the nearest named function of several', () =>
    expect(symbols('function outer() { const inner = () => { new Image(); }; }')).toEqual(['inner']));
  it('looks through anonymous callbacks to the named function around them', () =>
    expect(symbols('function outer() { reader.onload = (e) => { new Image(); }; }')).toEqual(['outer']));
  it('uses <module> at top level', () => expect(symbols('const image = new Image();')).toEqual(['<module>']));
  it('uses <module> for an import', () => expect(symbols(`import x from 'utif';`)).toEqual(['<module>']));
});

describe('packageOf', () => {
  const cases: [string, string | null][] = [
    ['react', 'react'],
    ['react-dom/client', 'react-dom'],
    ['@jsquash/avif/encode', '@jsquash/avif'],
    ['@jsquash/avif', '@jsquash/avif'],
    ['lodash-es', 'lodash-es'],
    ['./local.ts', null],
    ['../up.ts', null],
    ['@/contexts/layer-types.ts', null],
    ['/abs.ts', null],
    ['node:fs', null],
  ];
  for (const [specifier, expected] of cases) {
    it(`${specifier} -> ${expected}`, () => expect(packageOf(specifier)).toBe(expected));
  }
});

describe('isProductionSourcePath', () => {
  const yes = ['src/tools/eraser.ts', 'src/components/Main/Main.tsx', 'src/engine/capability/snapshot.ts'];
  const no = [
    'src/tools/__tests__/eraser.test.ts',
    'src/__tests__/fixtures/pixelCanvas.ts',
    'src/engine/capability/__tests__/decode-scanner.ts',
    'src/test/setup.ts',
    'src/util/thing.test.ts',
    'src/util/thing.spec.tsx',
    'src/types/css-tree-subpaths.d.ts',
    'src/styles/app.scss',
    'src/assets/logo.svg',
    'README.md',
  ];
  for (const path of yes) it(`includes ${path}`, () => expect(isProductionSourcePath(path)).toBe(true));
  for (const path of no) it(`excludes ${path}`, () => expect(isProductionSourcePath(path)).toBe(false));
  it('treats Windows separators the same way', () => {
    expect(isProductionSourcePath('src\\tools\\__tests__\\a.test.ts')).toBe(false);
    expect(isProductionSourcePath('src\\tools\\a.ts')).toBe(true);
  });
});

// -------------------------------------------------------------------------------------------------
// Tests of the comparer, on fixtures
// -------------------------------------------------------------------------------------------------

const site = (file: string, symbol: string, primitive: Primitive, specifier?: string): Site => ({
  file,
  symbol,
  primitive,
  ...(specifier ? { specifier } : {}),
});

const REASON = 'A reason that is long enough to count.';

const entry = (over: Partial<Entry> & Pick<Entry, 'file' | 'symbol' | 'primitive'>): Entry => ({
  count: 1,
  kind: 'canvas-readback',
  reason: REASON,
  ...over,
});

describe('compareSites', () => {
  const a = entry({ file: 'src/a.ts', symbol: 'read', primitive: 'getImageData' });

  it('agrees when found and reviewed match', () => {
    expect(compareSites([site('src/a.ts', 'read', 'getImageData')], [a])).toEqual([]);
  });

  it('fails on a new site in a file that has other reviewed sites (positive control)', () => {
    const problems = compareSites(
      [site('src/a.ts', 'read', 'getImageData'), site('src/a.ts', 'newPath', 'new-Image')],
      [a]
    );
    expect(problems).toEqual(['unclassified decode site src/a.ts|newPath|new-Image| x1']);
  });

  it('fails on a new site of a reviewed primitive in a different function', () => {
    const problems = compareSites(
      [site('src/a.ts', 'read', 'getImageData'), site('src/a.ts', 'other', 'getImageData')],
      [a]
    );
    expect(problems).toEqual(['unclassified decode site src/a.ts|other|getImageData| x1']);
  });

  it('fails when a reviewed function gains a second site', () => {
    const problems = compareSites(
      [site('src/a.ts', 'read', 'getImageData'), site('src/a.ts', 'read', 'getImageData')],
      [a]
    );
    expect(problems).toEqual(['decode site src/a.ts|read|getImageData| is x2, reviewed as x1']);
  });

  it('fails when a reviewed site is gone', () => {
    expect(compareSites([], [a])).toEqual([
      'reviewed site src/a.ts|read|getImageData| no longer exists (reviewed as x1)',
    ]);
  });

  it('fails when a reviewed function loses one of two sites', () => {
    const two = entry({ file: 'src/a.ts', symbol: 'read', primitive: 'getImageData', count: 2 });
    expect(compareSites([site('src/a.ts', 'read', 'getImageData')], [two])).toEqual([
      'decode site src/a.ts|read|getImageData| is x1, reviewed as x2',
    ]);
  });

  it('distinguishes primitives and files', () => {
    expect(compareSites([site('src/b.ts', 'read', 'getImageData')], [a])).toHaveLength(2);
    expect(compareSites([site('src/a.ts', 'read', 'createImageBitmap')], [a])).toHaveLength(2);
  });

  it('distinguishes the specifier of a decoder import', () => {
    const psd = entry({ file: 'src/p.ts', symbol: '<module>', primitive: 'decoder-import', specifier: 'ag-psd' });
    expect(compareSites([site('src/p.ts', '<module>', 'decoder-import', 'ag-psd')], [psd])).toEqual([]);
    expect(compareSites([site('src/p.ts', '<module>', 'decoder-import', 'utif')], [psd])).toHaveLength(2);
  });

  describe('wildcard entries', () => {
    const wild = entry({ file: 'src/t.ts', symbol: '*', primitive: 'getImageData', count: 3 });

    it('cover every function in the file, by total', () => {
      expect(
        compareSites(
          [
            site('src/t.ts', 'one', 'getImageData'),
            site('src/t.ts', 'two', 'getImageData'),
            site('src/t.ts', 'two', 'getImageData'),
          ],
          [wild]
        )
      ).toEqual([]);
    });

    it('fail when the total grows', () => {
      const sites = ['a', 'b', 'c', 'd'].map((f) => site('src/t.ts', f, 'getImageData'));
      expect(compareSites(sites, [wild])).toEqual(['decode sites src/t.ts|getImageData| are x4, reviewed as x3']);
    });

    it('fail when the total shrinks', () => {
      const sites = ['a', 'b'].map((f) => site('src/t.ts', f, 'getImageData'));
      expect(compareSites(sites, [wild])).toEqual(['decode sites src/t.ts|getImageData| are x2, reviewed as x3']);
    });

    it('fail when the file no longer has the primitive', () => {
      expect(compareSites([], [wild])).toEqual(['reviewed site src/t.ts|*|getImageData| no longer exists']);
    });

    it('do not cover a different primitive in the same file', () => {
      const sites = [site('src/t.ts', 'a', 'getImageData'), site('src/t.ts', 'a', 'new-Image')];
      expect(compareSites(sites, [{ ...wild, count: 1 }])).toEqual([
        'unclassified decode site src/t.ts|a|new-Image| x1',
      ]);
    });
  });

  describe('the shape of the list itself', () => {
    it('rejects a duplicate entry', () => {
      expect(compareSites([site('src/a.ts', 'read', 'getImageData')], [a, a])).toContain(
        'duplicate entry src/a.ts|read|getImageData|'
      );
    });
    it('rejects a zero or fractional count', () => {
      for (const count of [0, 1.5, -1]) {
        expect(compareSites([], [{ ...a, count }]).some((p) => p.includes('needs a count'))).toBe(true);
      }
    });
    it('rejects an entry with no real reason', () => {
      for (const reason of ['', '   ', 'ok']) {
        expect(compareSites([site('src/a.ts', 'read', 'getImageData')], [{ ...a, reason }])).toEqual([
          'entry src/a.ts|read|getImageData| needs a reason',
        ]);
      }
    });
    it('requires a specifier on a decoder import', () => {
      const bad = entry({ file: 'src/p.ts', symbol: '<module>', primitive: 'decoder-import' });
      expect(compareSites([], [bad]).some((p) => p.includes('needs a specifier'))).toBe(true);
    });
    it('requires triggers and a 16-bit answer on a file-decode entry', () => {
      const bare = entry({ file: 'src/a.ts', symbol: 'load', primitive: 'new-Image', kind: 'file-decode' });
      const problems = compareSites([site('src/a.ts', 'load', 'new-Image')], [bare]);
      expect(problems).toEqual([
        'file-decode entry src/a.ts|load|new-Image| needs sees16Bit',
        'file-decode entry src/a.ts|load|new-Image| needs triggers',
      ]);
      expect(
        compareSites([site('src/a.ts', 'load', 'new-Image')], [{ ...bare, triggers: ['open'], sees16Bit: 'yes' }])
      ).toEqual([]);
      expect(
        compareSites([site('src/a.ts', 'load', 'new-Image')], [{ ...bare, triggers: [], sees16Bit: 'no' }])
      ).toHaveLength(1);
    });
    it('rejects triggers on something that is not a file decode', () => {
      expect(compareSites([site('src/a.ts', 'read', 'getImageData')], [{ ...a, triggers: ['open'] }])).toEqual([
        'entry src/a.ts|read|getImageData| is not a file-decode but carries triggers or sees16Bit',
      ]);
    });
    it('rejects a named entry that a wildcard already covers', () => {
      const wild = entry({ file: 'src/a.ts', symbol: '*', primitive: 'getImageData' });
      expect(compareSites([site('src/a.ts', 'read', 'getImageData')], [wild, a])).toEqual([
        'entry src/a.ts|read|getImageData| is also covered by a wildcard entry',
      ]);
    });
  });
});

// -------------------------------------------------------------------------------------------------
// The repository
// -------------------------------------------------------------------------------------------------

describe('the repository decode sites', () => {
  const tree = scanTree(REPOSITORY_ROOT);

  it('are every one reviewed, and every reviewed one still exists', () => {
    expect(compareSites(tree.sites, ALLOWED_SITES)).toEqual([]);
  }, 30_000);

  it('are not an empty scan passing by accident', () => {
    expect(tree.sites.length).toBeGreaterThan(60);
    const keys = new Set(tree.sites.map(siteKey));
    for (const must of [
      'src/contexts/image-load-save-utils.ts|loadImageFile|new-Image|',
      'src/contexts/image-load-save-utils.ts|loadImage|new-Image|',
      'src/contexts/useSelectionClipboard.ts|decodePreflightedClipboardImage|createImageBitmap|',
      'src/contexts/tiff-utils.ts|<module>|decoder-import|utif',
      'src/contexts/psd-utils.ts|loadPsd|decoder-import|ag-psd',
      'src/tools/eraser.ts|eraseInto|getImageData|',
    ]) {
      expect(keys.has(must), must).toBe(true);
    }
  });

  it('never include a test file', () => {
    for (const s of tree.sites) expect(isProductionSourcePath(s.file), s.file).toBe(true);
  });

  it('import only reviewed packages', () => {
    expect(tree.packages.filter((pkg) => !(pkg in REVIEWED_PACKAGES))).toEqual([]);
    expect(Object.keys(REVIEWED_PACKAGES).filter((pkg) => !tree.packages.includes(pkg))).toEqual([]);
  });

  it('classify every file-decode entry with its triggers, and name the three user actions', () => {
    const decodeEntries = ALLOWED_SITES.filter((e) => e.kind === 'file-decode');
    expect(decodeEntries.length).toBeGreaterThan(10);
    const triggers = new Set(decodeEntries.flatMap((e) => e.triggers ?? []));
    expect([...triggers].sort()).toEqual(['drop', 'open', 'paste']);
  });

  it('pin exactly which paths accept a 16-bit file and reduce it to 8 bits', () => {
    const lossy = ALLOWED_SITES.filter((e) => e.kind === 'file-decode' && e.sees16Bit === 'yes').map((e) =>
      e.primitive === 'decoder-import' ? `${e.file} ${e.symbol} decoder-import ${e.specifier}` : `${e.file} ${e.symbol}`
    );
    expect([...new Set(lossy)].sort()).toEqual([...PATHS_THAT_QUANTISE_16_BIT_FILES].sort());
  });

  it('are all named in the audit document', () => {
    const text = readFileSync(join(REPOSITORY_ROOT, AUDIT_DOCUMENT), 'utf8');
    const missing: string[] = [];
    for (const e of ALLOWED_SITES.filter((x) => x.kind === 'file-decode')) {
      if (!text.includes(e.file) || (e.symbol !== '<module>' && !text.includes(e.symbol))) missing.push(siteKey(e));
    }
    expect(missing).toEqual([]);
  });

  it('are in a document that says plainly that the 16-bit half is not written yet', () => {
    const text = readFileSync(join(REPOSITORY_ROOT, AUDIT_DOCUMENT), 'utf8');
    expect(text).toContain('PEWORK-126');
    expect(text.replace(/\s+/g, ' ')).toContain('cannot be written until PEWORK-126 lands');
  });
});
