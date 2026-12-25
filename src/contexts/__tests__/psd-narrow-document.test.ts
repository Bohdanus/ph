import { beforeAll, describe, expect, it } from 'vitest';
import { initializeCanvas, readPsd, writePsd, type PixelData } from 'ag-psd';

/**
 * PEWORK-1439: does a PSD written with the locked ag-psd (31.0.3) lose the alpha of a partly transparent composite?
 *
 * Reproduced with the real writer on tiny documents, and decoded here by a small independent reader of the
 * merged-image section (header, three length-prefixed sections, compression word, RLE row counts), not by readPsd.
 * The answer is narrower than the report that opened the card, and wider than alpha:
 *
 * - Layer pixels are exact at widths 1 to 4 (checked below, at height 3).
 * - The merged image is complete, and keeps its alpha exactly, when the document is at least 3 px wide.
 * - ag-psd sizes its RLE scratch buffer as max(largest layer, 8 * width * height + 2 * height) bytes. Narrow rows
 *   encode larger than they are (1 px: 2 bytes per channel row, 2 px: 3 bytes), so for a document 1 px wide (any
 *   channel count), or 2 px wide with an alpha channel (4 channels), the merged image needs more than the buffer
 *   holds, the writes past its end are dropped silently by the typed array, and the file declares more RLE bytes
 *   than it contains. A reader sees zeros for what is missing: in a 2x2 document with a translucent first pixel the
 *   merged alphas read back as 255, 0, 0, 0 instead of 128, 255, 0, 64, and in a 1 px wide opaque document a colour
 *   channel is lost too. A layer larger than the document hides the defect (the buffer is sized for the layer), so
 *   exposure in the app depends on layer geometry; the layers here are the size of the document.
 * - The source of ag-psd 34.2.9 sizes the buffer from the worst case (read, not run).
 *
 * The cases the locked writer gets wrong are pinned as they are today: each asserts the section is cut short, so
 * it fails on the day ag-psd is upgraded past the defect, and whoever upgrades then moves them to the complete list.
 * Export is not changed here: the card says not to before the loss is proven and then to route it to the PSD export
 * owner. Not checked against Photoshop or another reader. The test hands ag-psd `imageData` where savePsd hands it a
 * canvas, with the options savePsd passes.
 */

beforeAll(() => {
  initializeCanvas(
    (width: number, height: number) => ({ width, height }) as unknown as HTMLCanvasElement,
    (width: number, height: number) =>
      ({ width, height, data: new Uint8ClampedArray(width * height * 4), colorSpace: 'srgb' }) as unknown as ImageData
  );
});

function pixels(width: number, height: number, alpha: boolean): PixelData {
  const data = new Uint8ClampedArray(width * height * 4);
  const alphas = [128, 255, 0, 64, 200];
  for (let index = 0; index < width * height; index += 1) {
    data.set(
      [(index * 40 + 20) & 255, (index * 90 + 7) & 255, (index * 13 + 100) & 255, alpha ? alphas[index % 5] : 255],
      index * 4
    );
  }
  return { width, height, data };
}

function write(width: number, height: number, alpha: boolean): Uint8Array {
  const merged = pixels(width, height, alpha);
  const layer = pixels(width, height, alpha);
  return new Uint8Array(
    writePsd(
      {
        width,
        height,
        imageData: merged,
        children: [{ name: 'Layer 1', left: 0, top: 0, right: width, bottom: height, imageData: layer }],
      },
      // The options savePsd passes (it hands over a canvas where this hands over imageData).
      { trimImageData: false, noBackground: true }
    )
  );
}

/** What the merged-image section says it holds, and what the file actually holds. */
function mergedSection(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const channels = view.getUint16(12);
  const height = view.getUint32(14);
  const width = view.getUint32(18);
  let offset = 26;
  for (let section = 0; section < 3; section += 1) offset += 4 + view.getUint32(offset);
  const compression = view.getUint16(offset);
  offset += 2;
  if (compression === 0) {
    return { channels, width, height, declaredBytes: channels * width * height, presentBytes: bytes.length - offset };
  }
  expect(compression).toBe(1);
  let declaredBytes = 0;
  for (let row = 0; row < channels * height; row += 1) declaredBytes += view.getUint16(offset + row * 2);
  const presentBytes = bytes.length - offset - channels * height * 2;
  return { channels, width, height, declaredBytes, presentBytes };
}

const WIDTHS = [1, 2, 3, 4, 5, 8];
const HEIGHTS = [1, 2, 3, 4];

/** The pinned writer's boundary: any 1 px wide document, and a 2 px wide one with an alpha channel. */
const writerTruncates = (width: number, alpha: boolean) => width === 1 || (width === 2 && alpha);

describe('PSD merged image of a narrow document (PEWORK-1439)', () => {
  describe('the merged-image section', () => {
    for (const alpha of [false, true]) {
      for (const width of WIDTHS) {
        for (const height of HEIGHTS) {
          const label = `${width}x${height} ${alpha ? 'with alpha' : 'opaque'}`;
          if (writerTruncates(width, alpha)) {
            it(`${label}: is cut short by the locked writer (move to the complete cases when ag-psd is upgraded)`, () => {
              const section = mergedSection(write(width, height, alpha));
              expect(section.channels).toBe(alpha ? 4 : 3);
              expect(section.presentBytes).toBeLessThan(section.declaredBytes);
            });
          } else {
            it(`${label}: every promised RLE byte is present`, () => {
              const section = mergedSection(write(width, height, alpha));
              expect(section.channels).toBe(alpha ? 4 : 3);
              expect(section.presentBytes).toBe(section.declaredBytes);
            });
          }
        }
      }
    }
  });

  const signedLayerCount = (bytes: Uint8Array) => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 26;
    for (let section = 0; section < 2; section += 1) offset += 4 + view.getUint32(offset);
    offset += 4; // layer and mask information length
    offset += 4; // layer info length
    return view.getInt16(offset);
  };

  it('an opaque document has three channels and a partly transparent one has a fourth for the merged alpha', () => {
    expect(mergedSection(write(8, 4, false)).channels).toBe(3);
    expect(mergedSection(write(8, 4, true)).channels).toBe(4);
  });

  it('marks merged transparency with a negative layer count, and only then', () => {
    expect(signedLayerCount(write(8, 4, true))).toBe(-1);
    expect(signedLayerCount(write(8, 4, false))).toBe(1);
  });

  describe('what a reader sees', () => {
    const read = (width: number, height: number, alpha: boolean) =>
      readPsd(write(width, height, alpha).slice().buffer, { useImageData: true, skipLayerImageData: false });

    it('keeps the layer pixels exact at widths 1 to 4, whatever the merged image did', () => {
      for (const width of [1, 2, 3, 4]) {
        for (const alpha of [false, true]) {
          const source = pixels(width, 3, alpha);
          const layerData = read(width, 3, alpha).children?.[0]?.imageData;
          expect(layerData, `${width}x3 layer pixels`).toBeDefined();
          expect(Array.from(layerData!.data), `${width}x3 ${alpha ? 'alpha' : 'opaque'}`).toEqual(
            Array.from(source.data)
          );
        }
      }
    });

    it('keeps the merged alpha exactly, and the colour within the matte rounding, from 3 px wide', () => {
      for (const width of [3, 4, 8]) {
        const source = pixels(width, 4, true);
        const merged = read(width, 4, true).imageData!;
        for (let index = 0; index < width * 4; index += 1) {
          const at = index * 4;
          expect(merged.data[at + 3], `alpha of pixel ${index} at width ${width}`).toBe(source.data[at + 3]);
          if (source.data[at + 3] === 0) continue;
          for (let channel = 0; channel < 3; channel += 1) {
            // Colour is stored against a white matte and un-mated on read: rounding at low alpha. The largest
            // difference seen is 4 levels; 5 leaves one level of headroom.
            expect(Math.abs(merged.data[at + channel] - source.data[at + channel])).toBeLessThanOrEqual(5);
          }
        }
      }
    });

    it('loses the merged alpha of a 2x2 partly transparent document: the writer cut the file short', () => {
      const source = pixels(2, 2, true);
      const merged = read(2, 2, true).imageData!;
      const alphas = [3, 7, 11, 15].map((at) => merged.data[at]);
      const expected = [3, 7, 11, 15].map((at) => source.data[at]);
      expect(expected).toEqual([128, 255, 0, 64]);
      // Today what the file does not hold reads as zero. When ag-psd is upgraded this assertion fails: delete it.
      expect(alphas).not.toEqual(expected);
    });
  });
});
