/**
 * Pins gaps found by the independent review of 24 Dec 2026 for PEWORK-1136 (4b6c1de09).
 *
 * The card says "check the decoder contract ... before treating any differing dimensions as malformed". The landed
 * tests inject decoder results, so nothing in the repository states what the real decoder returns. This file pins it
 * (ag-psd 31.0.3, read with the options loadPsd uses): getLayerImageData sizes its raster from the layer's DECLARED
 * bounds, so decoded width/height equal right - left and bottom - top, and a zero-extent layer yields no raster. That
 * is why the decoded-canvas charge added by 4b6c1de09 is defence in depth against a decoder change rather than a guard
 * a real file can reach. If ag-psd ever starts returning another size, this fails first and the charge becomes live.
 *
 * Kills nothing in the mutation run (it pins a premise, not a line). It also checks, through loadPsd, that the
 * application canvas of every imported layer has exactly the decoder's raster size.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCompositeImageData, getLayerImageData, readPsd, writePsd, type Layer as PsdLayer } from 'ag-psd';

import { loadPsd } from '../psd-utils.ts';

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    const { width, height } = this;
    return {
      canvas: this,
      createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: vi.fn(),
      getImageData: () => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
    } as unknown as CanvasRenderingContext2D;
  });
});
afterEach(() => vi.restoreAllMocks());

const raster = (width: number, height: number) => ({
  width,
  height,
  data: new Uint8ClampedArray(width * height * 4).fill(200),
});

const children: PsdLayer[] = [
  { name: 'one', left: 0, top: 0, imageData: raster(1, 1) },
  { name: 'offset', left: 3, top: -2, imageData: raster(5, 3) },
  { name: 'negative', left: -4, top: -4, imageData: raster(2, 7) },
  { name: 'wide', left: 10, top: 10, imageData: raster(37, 2) },
];

describe('ag-psd layer raster size (the premise of the decoded-canvas charge)', () => {
  it('returns, for every layer, a raster whose size equals its declared bounds', () => {
    const buffer = writePsd({ width: 64, height: 64, children }, { noBackground: true });
    const psd = readPsd(buffer, { useRawData: true, skipThumbnail: true, skipLinkedFilesData: true });
    expect(psd.children).toHaveLength(children.length);
    for (const layer of psd.children ?? []) {
      const width = (layer.right ?? 0) - (layer.left ?? 0);
      const height = (layer.bottom ?? 0) - (layer.top ?? 0);
      const decoded = getLayerImageData(layer);
      expect(decoded, layer.name).toBeDefined();
      expect([decoded!.width, decoded!.height], layer.name).toEqual([width, height]);
    }
  });

  it('gives a layer without pixels no raster, which loadPsd keeps as a 1 x 1 placeholder', async () => {
    const buffer = writePsd(
      { width: 8, height: 8, children: [{ name: 'empty', left: 2, top: 2 }, ...children.slice(0, 1)] },
      { noBackground: true }
    );
    const psd = readPsd(buffer, { useRawData: true, skipThumbnail: true, skipLinkedFilesData: true });
    const empty = psd.children?.find((layer) => layer.name === 'empty');
    expect(empty).toBeDefined();
    expect(getLayerImageData(empty!)).toBeUndefined();

    const document = await loadPsd(buffer);
    const sizes = Object.values(document.layers).map((layer) => [
      layer.name,
      layer.bitmap?.width,
      layer.bitmap?.height,
    ]);
    expect(sizes).toContainEqual(['empty', 1, 1]);
    expect(sizes).toContainEqual(['one', 1, 1]);
  });

  it('imports each layer onto an application canvas of exactly the decoder raster size', async () => {
    const buffer = writePsd({ width: 64, height: 64, children }, { noBackground: true });
    const document = await loadPsd(buffer);
    const bySize = Object.fromEntries(
      Object.values(document.layers).map((layer) => [layer.name, [layer.bitmap?.width, layer.bitmap?.height]])
    );
    expect(bySize).toEqual({ one: [1, 1], offset: [5, 3], negative: [2, 7], wide: [37, 2] });
  });
});

describe('ag-psd real no-leaf composite contract at Open', () => {
  // PSD v1: header + empty color-mode/resources/layer-mask sections +
  // uncompressed RGB composite. No layer record is synthesized by a writer.
  function leaflessRgb() {
    const bytes = new Uint8Array(26 + 12 + 2 + 8 * 8 * 3);
    const view = new DataView(bytes.buffer);
    bytes.set([56, 66, 80, 83]); // 8BPS
    view.setUint16(4, 1);
    view.setUint16(12, 3);
    view.setUint32(14, 8);
    view.setUint32(18, 8);
    view.setUint16(22, 8);
    view.setUint16(24, 3);
    // zero all section lengths, raw compression, and pixel planes
    return bytes.buffer;
  }

  it.each([
    ['no layer records', leaflessRgb],
    [
      'empty group',
      () =>
        writePsd(
          { width: 8, height: 8, children: [{ name: 'empty group', children: [] }], imageData: raster(8, 8) },
          { noBackground: true }
        ),
    ],
  ] as const)(
    'imports the real composite when there are %s and refuses omitted composite bytes',
    async (_label, make) => {
      const bytes = make();
      const decoded = readPsd(bytes, { useRawData: true, skipThumbnail: true, skipLinkedFilesData: true });
      const composite = getCompositeImageData(decoded);
      expect(composite && [composite.width, composite.height, composite.data.length]).toEqual([8, 8, 8 * 8 * 4]);
      const opened = await loadPsd(bytes);
      expect(Object.values(opened.layers).map(({ name }) => name)).toEqual(['Composite']);
      expect(opened.warnings).toContain('No leaf layers; imported the flattened composite image.');
      const raw = (decoded as typeof decoded & { rawCompositeData?: Uint8Array }).rawCompositeData;
      expect(raw?.byteLength).toBeGreaterThan(0);
      const truncated = bytes.slice(0, raw!.byteOffset);
      await expect(loadPsd(truncated)).rejects.toThrow();
    }
  );

  it.each([undefined, []] as const)(
    'keeps a placeholder leaf generated by ag-psd when child list is %s',
    async (childList) => {
      const bytes = writePsd(
        { width: 8, height: 8, ...(childList ? { children: [...childList] } : {}), imageData: raster(8, 8) },
        { noBackground: true }
      );
      const decoded = readPsd(bytes, { useRawData: true, skipThumbnail: true, skipLinkedFilesData: true });
      expect(decoded.children).toHaveLength(1);
      expect(Object.values((await loadPsd(bytes)).layers)).toHaveLength(1);
    }
  );
});
