/**
 * Edges of the document-level loss warnings (PEWORK-1334) that `psd-utils.loss-inventory.test.ts` leaves open.
 * Files are written by the pinned `ag-psd` and read by the real importer, as there.
 *
 * - A feature warns exactly at its threshold: animation needs two frames or an enabled timeline, not one frame or a
 *   disabled timeline; non-square pixels warn for any aspect other than exactly 1, above and below it; links warn for
 *   any non-zero link group, enabled or not, on a layer and on a group.
 * - Each document feature warns ONCE however much of it there is (two guides in two directions, three layer comps,
 *   two notes), while links warn once per linked layer, named.
 * - Document warnings come before layer warnings, in the order of the table in docs/PSD-IMPORT-LOSSES.md.
 * - An RGB file with three channels, or a layered file whatever its channels, never gets the extra-channel warning;
 *   four and six channels in an RGB file with no layers get it once.
 * - What the new warnings do not do: they change no layer, no pixel and no position of the imported document.
 *
 * Kills (found by mutation): a threshold moved by one (`> 1` frames, `> 3` channels, `!== 1` aspect, the `.length` of
 * guides, comps and notes), an aspect below 1 that is ignored, a feature that warns twice or only the first of several
 * document warnings kept, two document warnings in the wrong order, a link warning that skips a group, a disabled link
 * or a group other than 1, and a new warning that changes an imported layer.
 * Lives under src/, so no meta-test registration is needed.
 */
import { writePsd, type ImageResources, type Layer as PsdLayer, type Psd } from 'ag-psd';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { loadPsd, type PsdDocument } from '../psd-utils.ts';

beforeEach(() => {
  // A canvas that only stores the pixels put into it: the importer does nothing else with one.
  const contexts = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>();
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(function (this: HTMLCanvasElement) {
    let context = contexts.get(this);
    if (!context) {
      let stored = new Uint8ClampedArray(this.width * this.height * 4);
      context = {
        createImageData: (width: number, height: number) => ({
          width,
          height,
          data: new Uint8ClampedArray(width * height * 4),
        }),
        putImageData: (image: ImageData) => {
          stored = new Uint8ClampedArray(image.data);
        },
        getImageData: () => ({ data: stored }),
      } as unknown as CanvasRenderingContext2D;
      contexts.set(this, context);
    }
    return context;
  });
});

const RED = [200, 10, 10, 255];
const red = (extra: Partial<PsdLayer> = {}): PsdLayer => ({
  name: 'L',
  imageData: { width: 1, height: 1, data: new Uint8ClampedArray(RED) },
  ...extra,
});
const file = (children: PsdLayer[], extra: Partial<Psd> = {}) =>
  writePsd({ width: 2, height: 1, children, ...extra }, { noBackground: true });
const layersOf = (document: PsdDocument) => Object.values(document.layers);
const shape = (document: PsdDocument) =>
  layersOf(document).map(({ name, pos, opacity, visible, locked, blendMode }) => ({
    name,
    pos,
    opacity,
    visible,
    locked,
    blendMode,
  }));

const u16 = (value: number) => [value >> 8, value & 255];
const u32 = (value: number) => [...u16(value >>> 16), ...u16(value & 0xffff)];
/** A 2 x 1 file with no layer records, only an uncompressed composite of `channels` planes. */
const flattened = (channels: number[][]) =>
  new Uint8Array([
    ...[0x38, 0x42, 0x50, 0x53, ...u16(1), 0, 0, 0, 0, 0, 0, ...u16(channels.length)],
    ...[...u32(1), ...u32(2), ...u16(8), ...u16(3)],
    ...[...u32(0), ...u32(0), ...u32(0), ...u16(0)],
    ...channels.flat(),
  ]).buffer;

const GUIDES = 'Guides are not preserved.';
const COMPS = 'Layer comps are not preserved.';
const ANIMATION = 'Animation is not preserved.';
const NOTES = 'Notes are not preserved.';
const NON_SQUARE = 'Non-square pixels are shown as square; appearance may differ.';
const LINK = 'The link to other layers is not preserved.';
const EXTRA = 'Extra channels are not preserved, and the first is applied to the composite as transparency.';
const COMPOSITE = 'No leaf layers; imported the flattened composite image.';

const time = (numerator: number) => ({ numerator, denominator: 1 });
const timeline = (enabled: boolean): ImageResources['timelineInformation'] => ({
  enabled,
  frameStep: { numerator: 1, denominator: 30 },
  frameRate: 30,
  time: time(0),
  duration: time(1),
  workInTime: time(0),
  workOutTime: time(1),
  repeats: 1,
  hasMotion: false,
  globalTracks: [],
  audioClipGroups: [],
});
const frames = (count: number): ImageResources['animations'] => ({
  frames: Array.from({ length: count }, (_, index) => ({ id: index + 1, delay: 1 })),
  animations: [{ id: 0, frames: Array.from({ length: count }, (_, index) => index + 1) }],
});
const warningsOf = async (imageResources: ImageResources) =>
  (await loadPsd(file([red()], { imageResources }))).warnings;

describe('thresholds of the document-level warnings', () => {
  it('animation: one frame alone, or a disabled timeline alone, is no animation; two frames or an enabled timeline are', async () => {
    expect(await warningsOf({ animations: frames(1) })).toEqual([]);
    expect(await warningsOf({ timelineInformation: timeline(false) })).toEqual([]);
    expect(await warningsOf({ animations: frames(1), timelineInformation: timeline(false) })).toEqual([]);
    expect(await warningsOf({ animations: frames(2) })).toEqual([ANIMATION]);
    expect(await warningsOf({ animations: frames(5) })).toEqual([ANIMATION]);
    expect(await warningsOf({ timelineInformation: timeline(true) })).toEqual([ANIMATION]);
    expect(await warningsOf({ animations: frames(1), timelineInformation: timeline(true) })).toEqual([ANIMATION]);
    // Both at once is still one warning.
    expect(await warningsOf({ animations: frames(3), timelineInformation: timeline(true) })).toEqual([ANIMATION]);
  });

  it('non-square pixels: exactly 1 is square, any other aspect warns, narrower and wider', async () => {
    expect(await warningsOf({ pixelAspectRatio: { aspect: 1 } })).toEqual([]);
    expect(await warningsOf({ pixelAspectRatio: { aspect: 2 } })).toEqual([NON_SQUARE]);
    expect(await warningsOf({ pixelAspectRatio: { aspect: 0.5 } })).toEqual([NON_SQUARE]);
    expect(await warningsOf({ pixelAspectRatio: { aspect: 0.9091 } })).toEqual([NON_SQUARE]);
    expect(await warningsOf({ pixelAspectRatio: { aspect: 1.0667 } })).toEqual([NON_SQUARE]);
  });

  it('a block with nothing in it is no loss: no guides, no comps, no notes', async () => {
    expect(await warningsOf({ gridAndGuidesInformation: { guides: [] } })).toEqual([]);
    expect(await warningsOf({ layerComps: { list: [] } })).toEqual([]);
    // The codec writes and reads a notes block that holds no note, and reads it back as an empty list.
    expect((await loadPsd(file([red()], { annotations: [] }))).warnings).toEqual([]);
  });

  it('each document feature warns once however much of it there is', async () => {
    const guides = {
      gridAndGuidesInformation: {
        guides: [
          { location: 1, direction: 'vertical' as const },
          { location: 2, direction: 'horizontal' as const },
        ],
      },
    };
    expect(await warningsOf(guides)).toEqual([GUIDES]);
    const comps = { layerComps: { list: [1, 2, 3].map((id) => ({ id, name: `c${id}`, capturedInfo: 1 })) } };
    expect(await warningsOf(comps)).toEqual([COMPS]);
    const box = { left: 0, top: 0, right: 1, bottom: 1 };
    const note = {
      open: false,
      iconLocation: box,
      popupLocation: box,
      color: { r: 0, g: 0, b: 0 },
      author: 'a',
      name: 'n',
    };
    const annotations = [1, 2].map((n) => ({
      ...note,
      type: 'text' as const,
      date: 'D:20260101000000',
      data: `note ${n}`,
    }));
    expect((await loadPsd(file([red()], { annotations }))).warnings).toEqual([NOTES]);
  });
});

describe('links between layers', () => {
  it('warn for each linked layer and group by name, for any non-zero link group, enabled or not', async () => {
    const imported = await loadPsd(
      file([
        red({ name: 'A', linkGroup: 1 }),
        red({ name: 'B', linkGroup: 7, linkGroupEnabled: false }),
        red({ name: 'C', linkGroup: 0 }),
        red({ name: 'D' }),
        { name: 'G', linkGroup: 3, children: [red({ name: 'E' })] },
      ])
    );
    expect(imported.warnings).toEqual([
      `"A": ${LINK}`,
      `"B": ${LINK}`,
      `"G": ${LINK}`,
      '"G": Group flattened to leaf layers; group isolation, blending and opacity fidelity are not preserved.',
    ]);
    expect(layersOf(imported).map(({ name }) => name)).toEqual(['A', 'B', 'C', 'D', 'E']);
  });

  it('do not change an imported layer: the same file without the link imports the same layers', async () => {
    const linked = await loadPsd(file([red({ name: 'A', linkGroup: 1 }), red({ name: 'B', linkGroup: 1 })]));
    const plain = await loadPsd(file([red({ name: 'A' }), red({ name: 'B' })]));
    expect(shape(linked)).toEqual(shape(plain));
    expect(plain.warnings).toEqual([]);
  });
});

describe('order of the warnings', () => {
  it('lists the document features first, in the order of the table, then the layers', async () => {
    const box = { left: 0, top: 0, right: 1, bottom: 1 };
    const imported = await loadPsd(
      file([red({ linkGroup: 1, clipping: true })], {
        imageResources: {
          gridAndGuidesInformation: { guides: [{ location: 1, direction: 'vertical' }] },
          layerComps: { list: [{ id: 1, name: 'c', capturedInfo: 1 }] },
          animations: frames(2),
          pixelAspectRatio: { aspect: 2 },
        },
        annotations: [
          {
            type: 'text',
            open: false,
            iconLocation: box,
            popupLocation: box,
            color: { r: 0, g: 0, b: 0 },
            author: 'a',
            name: 'n',
            date: 'D:20260101000000',
            data: 'note',
          },
        ],
      })
    );
    expect(imported.warnings).toEqual([
      GUIDES,
      COMPS,
      ANIMATION,
      NOTES,
      NON_SQUARE,
      '"L": clipping is unsupported and is not preserved; appearance may differ.',
      `"L": ${LINK}`,
    ]);
    expect(layersOf(imported)).toHaveLength(1);
  });
});

describe('extra channels in a file with no layer records', () => {
  const plane = (a: number, b: number) => [a, b];
  const rgb = [plane(10, 20), plane(30, 40), plane(50, 60)];

  it('warn once for four channels and for six, and never for three', async () => {
    expect((await loadPsd(flattened(rgb))).warnings).toEqual([COMPOSITE]);
    expect((await loadPsd(flattened([...rgb, plane(0, 128)]))).warnings).toEqual([COMPOSITE, EXTRA]);
    expect((await loadPsd(flattened([...rgb, plane(0, 128), plane(1, 2), plane(3, 4)]))).warnings).toEqual([
      COMPOSITE,
      EXTRA,
    ]);
  });

  it('never warn for a layered file, whatever the document says about its channels', async () => {
    const imported = await loadPsd(file([red()]));
    expect(imported.warnings).toEqual([]);
  });
});
