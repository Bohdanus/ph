import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_CREATABLE_DOCUMENT_PIXELS } from '../raster-utils.ts';
import { encodeSvg, MAX_SVG_SOURCE_BYTES, svgSourceByteLength } from '../svg-utils.ts';

function canvasOf(width: number, height: number, dataUrl = 'data:image/png;base64,pixels') {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const toDataURL = vi.spyOn(canvas, 'toDataURL').mockReturnValue(dataUrl);
  return { canvas, toDataURL };
}

describe('SVG encoding', () => {
  it('wraps the flattened canvas PNG in a valid SVG image', async () => {
    const { canvas } = canvasOf(12, 8);

    const blob = encodeSvg(canvas);

    expect(blob.type).toBe('image/svg+xml');
    await expect(blob.text()).resolves.toContain('<svg xmlns="http://www.w3.org/2000/svg" width="12" height="8"');
    await expect(blob.text()).resolves.toContain('data:image/png;base64,pixels');
  });

  it('produces a well-formed document with a viewBox, an image element and a closing tag', async () => {
    const { canvas } = canvasOf(12, 8);

    const svg = await encodeSvg(canvas).text();

    expect(svg).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="8" viewBox="0 0 12 8">' +
        '<image href="data:image/png;base64,pixels" width="12" height="8" /></svg>'
    );
    expect(svg.match(/<svg\b/g)).toHaveLength(1);
    expect(svg.match(/<\/svg>/g)).toHaveLength(1);
    expect(svg).not.toContain('<script');
  });

  it('always flattens to a PNG data URL regardless of the canvas format argument', () => {
    const { canvas, toDataURL } = canvasOf(4, 4);

    encodeSvg(canvas);

    expect(toDataURL).toHaveBeenCalledExactlyOnceWith('image/png');
  });

  it('rejects canvases whose PNG encoder returns the browser failure sentinel', () => {
    const { canvas, toDataURL } = canvasOf(8, 8, 'data:,');

    expect(() => encodeSvg(canvas)).toThrow('SVG image could not encode the canvas as a PNG data URL');
    expect(toDataURL).toHaveBeenCalledExactlyOnceWith('image/png');
  });

  it.each(['', 'data:image/jpeg;base64,abc', 'data:image/png,abc'])(
    'rejects a non-PNG-base64 encoder result %s',
    (dataUrl) => {
      const { canvas } = canvasOf(8, 8, dataUrl);
      expect(() => encodeSvg(canvas)).toThrow('SVG image could not encode the canvas as a PNG data URL');
    }
  );

  it('allows canvases at the 100 MP document ceiling', () => {
    const { canvas, toDataURL } = canvasOf(10_000, 10_000);

    expect(encodeSvg(canvas).type).toBe('image/svg+xml');
    expect(toDataURL).toHaveBeenCalledExactlyOnceWith('image/png');
  });

  it('rejects oversized canvases before reading back pixels', () => {
    const { canvas, toDataURL } = canvasOf(MAX_CREATABLE_DOCUMENT_PIXELS + 1, 1);

    expect(() => encodeSvg(canvas)).toThrow(
      `SVG image is too large to save (${MAX_CREATABLE_DOCUMENT_PIXELS + 1}×1). Maximum is ${MAX_CREATABLE_DOCUMENT_PIXELS} pixels.`
    );
    expect(toDataURL).not.toHaveBeenCalled();
  });

  it.each([
    { width: 1, height: 1 },
    { width: 1, height: 64 },
    { width: 64, height: 1 },
    { width: 800, height: 600 },
  ])('carries $width x $height through the width, height, viewBox and image attributes', async ({ width, height }) => {
    const { canvas } = canvasOf(width, height);

    const svg = await encodeSvg(canvas).text();

    expect(svg).toContain(`width="${width}"`);
    expect(svg).toContain(`height="${height}"`);
    expect(svg).toContain(`viewBox="0 0 ${width} ${height}"`);
    expect(svg).toContain(`<image href="data:image/png;base64,pixels" width="${width}" height="${height}" />`);
  });

  it('embeds the data URL verbatim without XML-escaping it', async () => {
    const dataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const { canvas } = canvasOf(2, 2, dataUrl);

    const svg = await encodeSvg(canvas).text();

    expect(svg).toContain(`href="${dataUrl}"`);
    // The base64 data URL is embedded verbatim, without XML entity escaping.
    expect(svg).not.toContain('&amp;');
    expect(svg).not.toContain('&quot;');
  });

  it('rejects a non-square canvas whose total area exceeds the pixel ceiling', () => {
    const height = Math.max(1, Math.floor(Math.sqrt(MAX_CREATABLE_DOCUMENT_PIXELS)));
    const width = Math.floor(MAX_CREATABLE_DOCUMENT_PIXELS / height) + 1;
    const { canvas, toDataURL } = canvasOf(width, height);

    expect(() => encodeSvg(canvas)).toThrow(
      `SVG image is too large to save (${width}×${height}). Maximum is ${MAX_CREATABLE_DOCUMENT_PIXELS} pixels.`
    );
    expect(toDataURL).not.toHaveBeenCalled();
  });

  it('verifies blob content is well-formed SVG with correct MIME type', async () => {
    const { canvas } = canvasOf(16, 16);

    const blob = encodeSvg(canvas);

    expect(blob.type).toBe('image/svg+xml');
    const text = await blob.text();
    expect(text).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(text).toContain('width="16"');
    expect(text).toContain('height="16"');
    expect(text).toContain('viewBox="0 0 16 16"');
    expect(text).toContain('<image href="data:image/png;base64,pixels" width="16" height="16" />');
  });
});

describe('SVG encoding: size decided before the document is built', () => {
  // A real 3x2 RGBA PNG with distinct, partly transparent pixels, so a swapped width/height or a
  // mangled data URL cannot match by accident.
  const REAL_PNG_DATA_URL =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAAIElEQVR4nGP4z8DAwPCfoYGB4f9/Bi4ROQcQ/9fvP/8BYWAI6Zf9RJsAAAAASUVORK5CYII=';

  /** The document exactly as encodeSvg produced it before the size check moved ahead of the string. */
  const legacyDocument = (width: number, height: number, dataUrl: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><image href="${dataUrl}" width="${width}" height="${height}" /></svg>`;

  const trackBlobs = () => {
    const RealBlob = Blob;
    const constructed: unknown[][] = [];
    vi.stubGlobal(
      'Blob',
      class TrackedBlob extends RealBlob {
        constructor(parts?: BlobPart[], options?: BlobPropertyBag) {
          super(parts, options);
          constructed.push(parts ?? []);
        }
      }
    );
    return constructed;
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('writes byte-for-byte the document the single-string version wrote, for a real asymmetric PNG', async () => {
    const { canvas } = canvasOf(3, 2, REAL_PNG_DATA_URL);

    const blob = encodeSvg(canvas);

    expect(await blob.text()).toBe(legacyDocument(3, 2, REAL_PNG_DATA_URL));
    expect(blob.type).toBe('image/svg+xml');
    expect(blob.size).toBe(legacyDocument(3, 2, REAL_PNG_DATA_URL).length);
  });

  it('passes the data URL to Blob as its own part, not folded into one large string', () => {
    const { canvas } = canvasOf(3, 2, REAL_PNG_DATA_URL);
    const constructed = trackBlobs();

    encodeSvg(canvas);

    expect(constructed).toHaveLength(1);
    expect(constructed[0]).toHaveLength(3);
    expect(constructed[0]?.[1]).toBe(REAL_PNG_DATA_URL);
  });

  it.each([
    { width: 1, height: 1 },
    { width: 3, height: 2 },
    { width: 2, height: 3 },
    { width: 12345, height: 6789 },
    { width: 10_000, height: 10_000 },
  ])('svgSourceByteLength equals the real document length for $width x $height', ({ width, height }) => {
    expect(svgSourceByteLength(width, height, REAL_PNG_DATA_URL.length)).toBe(
      legacyDocument(width, height, REAL_PNG_DATA_URL).length
    );
  });

  it('decides exact-limit and one-over lengths without allocating a large string', () => {
    const overhead = svgSourceByteLength(1, 1, 0);
    expect(svgSourceByteLength(1, 1, MAX_SVG_SOURCE_BYTES - overhead)).toBe(MAX_SVG_SOURCE_BYTES);
    expect(svgSourceByteLength(1, 1, MAX_SVG_SOURCE_BYTES - overhead + 1)).toBe(MAX_SVG_SOURCE_BYTES + 1);
    const constructed = trackBlobs();
    // Only the length and prefix are read before refusal; no giant fixture is allocated.
    const oversized = {
      length: MAX_SVG_SOURCE_BYTES - overhead + 1,
      startsWith: (prefix: string) => prefix === 'data:image/png;base64,',
    } as unknown as string;
    const { canvas } = canvasOf(1, 1, oversized);
    expect(() => encodeSvg(canvas)).toThrow(
      `SVG image is too large to save (${MAX_SVG_SOURCE_BYTES + 1} bytes). Maximum is ${MAX_SVG_SOURCE_BYTES} bytes.`
    );
    expect(constructed).toHaveLength(0);
  });

  it('accepts the exact limit using the same length decision without allocating a large string', () => {
    const overhead = svgSourceByteLength(1, 1, 0);
    const atLimit = {
      length: MAX_SVG_SOURCE_BYTES - overhead,
      startsWith: (prefix: string) => prefix === 'data:image/png;base64,',
      toString: () => 'data:image/png;base64,small-fixture',
    } as unknown as string;
    const constructed = trackBlobs();
    const { canvas } = canvasOf(1, 1, atLimit);
    encodeSvg(canvas);
    expect(constructed).toHaveLength(1);
    expect(constructed[0]?.[1]).toBe(atLimit);
  });

  it('keeps the default ceiling at MAX_SVG_SOURCE_BYTES when no limit is passed', () => {
    const { canvas } = canvasOf(1, 1, 'data:image/png;base64,pixels');
    expect(encodeSvg(canvas).size).toBe(svgSourceByteLength(1, 1, 'data:image/png;base64,pixels'.length));
    expect(svgSourceByteLength(1, 1, MAX_SVG_SOURCE_BYTES)).toBeGreaterThan(MAX_SVG_SOURCE_BYTES);
  });
});
