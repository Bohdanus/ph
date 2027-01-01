/**
 * Inventory of what a PSD import loses (PEWORK-1334). Every case is a file written by the pinned `ag-psd` (or its
 * bytes patched where the codec cannot write the feature) and read by the real importer. The table for readers is
 * docs/PSD-IMPORT-LOSSES.md. These tests pin CURRENT behaviour; they are not a statement of what the import should do,
 * and no fixture was made or compared in Photoshop.
 *
 * "SILENT" in a name means the loss produces no warning, so the user is told nothing. A case that starts to fail
 * because a warning appeared is an improvement: move it to the warned list and update the table.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readPsd, writePsd, type BlendMode, type ImageResources, type Layer as PsdLayer, type Psd } from 'ag-psd';

import { loadDocumentFile } from '../image-load-save-utils.ts';
import { loadPsd, type PsdDocument } from '../psd-utils.ts';

const RED = [200, 10, 10, 255];
const CLEAR = [0, 0, 0, 0];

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

const raster = (...rgba: number[]) => ({ width: rgba.length / 4, height: 1, data: new Uint8ClampedArray(rgba) });
const red = (extra: Partial<PsdLayer> = {}): PsdLayer => ({ name: 'L', imageData: raster(...RED), ...extra });
const px = (value: number) => ({ units: 'Pixels' as const, value });
const black = { r: 0, g: 0, b: 0 };
const fill = { type: 'color' as const, color: { r: 9, g: 8, b: 7 } };

/** A 2 x 1 document. */
const file = (children: PsdLayer[], extra: Partial<Psd> = {}) =>
  writePsd({ width: 2, height: 1, children, ...extra }, { noBackground: true });

const layersOf = (document: PsdDocument) => Object.values(document.layers);
const pixelsOf = (document: PsdDocument) =>
  layersOf(document).map(({ bitmap, pos }) =>
    Array.from((bitmap as HTMLCanvasElement).getContext('2d')!.getImageData(0, 0, pos.width, pos.height).data)
  );

const u16 = (value: number) => [value >> 8, value & 255];
const u32 = (value: number) => [...u16(value >>> 16), ...u16(value & 0xffff)];

/** The same file with one more image resource, for resources the codec cannot write. */
function withResource(buffer: ArrayBuffer, id: number, data: number[]): ArrayBuffer {
  const bytes = Array.from(new Uint8Array(buffer));
  const lengthAt = 26 + 4 + new DataView(buffer).getUint32(26);
  const length = new DataView(buffer).getUint32(lengthAt);
  const resource = [0x38, 0x42, 0x49, 0x4d, ...u16(id), 0, 0, ...u32(data.length), ...data];
  return new Uint8Array([
    ...bytes.slice(0, lengthAt),
    ...u32(length + resource.length),
    ...resource,
    ...bytes.slice(lengthAt + 4),
  ]).buffer;
}

/** A 2 x 1 file with no layer records, only an uncompressed composite of `channels` planes. */
const flattened = (channels: number[][], mode: 1 | 3 = 3) =>
  new Uint8Array([
    ...[0x38, 0x42, 0x50, 0x53, ...u16(1), 0, 0, 0, 0, 0, 0, ...u16(channels.length)],
    ...[...u32(1), ...u32(2), ...u16(8), ...u16(mode)],
    ...[...u32(0), ...u32(0), ...u32(0), ...u16(0)],
    ...channels.flat(),
  ]).buffer;

const unsupported = (key: string) => `"L": ${key} is unsupported and is not preserved; appearance may differ.`;
const NO_RASTER = '"L": No raster preview; kept as a transparent 1x1 layer.';
const FLATTENED_GROUP =
  '"G": Group flattened to leaf layers; group isolation, blending and opacity fidelity are not preserved.';
const COMPOSITE = 'No leaf layers; imported the flattened composite image.';

it('control: a plain raster layer loses nothing and warns about nothing', async () => {
  const imported = await loadPsd(file([red()]));
  expect(imported.warnings).toEqual([]);
  expect(pixelsOf(imported)).toEqual([RED]);
});

describe('warned: a layer keeps its raw pixels and the feature is dropped', () => {
  const cases: [string, Partial<PsdLayer>, string[]][] = [
    [
      'raster mask hiding the pixel',
      { mask: { top: 0, left: 0, bottom: 1, right: 1, defaultColor: 0, imageData: raster(0, 0, 0, 255) } },
      [unsupported('mask')],
    ],
    ['vector mask', { vectorMask: { paths: [] } }, [unsupported('vectorMask')]],
    [
      'layer effect',
      {
        effects: {
          dropShadow: [
            { enabled: true, size: px(1), distance: px(1), angle: 1, color: black, opacity: 1, blendMode: 'multiply' },
          ],
        },
      },
      [unsupported('effects')],
    ],
    ['clipping', { clipping: true }, [unsupported('clipping')]],
    [
      'vector fill and stroke',
      { vectorFill: fill, vectorStroke: { strokeEnabled: true, fillEnabled: true, lineWidth: px(1), content: fill } },
      [unsupported('vectorFill'), unsupported('vectorStroke')],
    ],
    ['knockout', { knockout: true }, [unsupported('knockout')]],
    ['frame animation state', { animationFrames: [{ frames: [1], enable: false }] }, [unsupported('animationFrames')]],
    [
      'editable text',
      { text: { text: 'hi' } },
      ['"L": Text is imported as a raster preview; editable text is not preserved.'],
    ],
  ];
  it.each(cases)('%s', async (_name, feature, warnings) => {
    const imported = await loadPsd(file([red(feature)]));
    expect(imported.warnings).toEqual(warnings);
    expect(pixelsOf(imported)).toEqual([RED]);
    expect(layersOf(imported)[0]).toMatchObject({ visible: true, opacity: 1, blendMode: 'source-over' });
  });

  it.each<BlendMode>([
    'dissolve',
    'linear burn',
    'darker color',
    'linear dodge',
    'lighter color',
    'vivid light',
    'linear light',
    'pin light',
    'hard mix',
    'subtract',
    'divide',
  ])('blend mode %s becomes Normal', async (blendMode) => {
    const imported = await loadPsd(file([red({ blendMode })]));
    expect(imported.warnings).toEqual([`"L": Blend mode "${blendMode}" is unsupported; using normal.`]);
    expect(layersOf(imported)[0].blendMode).toBe('source-over');
  });

  it('a position-only lock becomes a full layer lock', async () => {
    const imported = await loadPsd(file([red({ protected: { position: true } })]));
    expect(imported.warnings).toEqual(['"L": Photoshop lock flags are represented by a single full-layer lock.']);
    expect(layersOf(imported)[0].locked).toBe(true);
  });
});

describe('warned: a layer without pixels becomes a transparent 1 x 1', () => {
  it.each<[string, Partial<PsdLayer>, string[]]>([
    ['an empty layer', {}, [NO_RASTER]],
    ['an adjustment layer', { adjustment: { type: 'invert' } }, [unsupported('adjustment'), NO_RASTER]],
    ['a fill layer', { vectorFill: fill }, [unsupported('vectorFill'), NO_RASTER]],
  ])('%s, and the good composite in the file is not used', async (_name, feature, warnings) => {
    const imported = await loadPsd(
      file([{ name: 'L', ...feature }], { imageData: raster(1, 2, 3, 255, 4, 5, 6, 255) })
    );
    // No warning says that a merged composite exists and was left out.
    expect(imported.warnings).toEqual(warnings);
    expect(pixelsOf(imported)).toEqual([CLEAR]);
  });
});

describe('warned: groups', () => {
  it('group opacity is multiplied into each child, so two overlapping opaque children give .75, not .5', async () => {
    const imported = await loadPsd(
      file([{ name: 'G', opacity: 128 / 255, blendMode: 'normal', children: [red(), red()] }])
    );
    expect(imported.warnings).toEqual([FLATTENED_GROUP]);
    expect(layersOf(imported).map(({ name, opacity }) => [name, opacity])).toEqual([
      ['L', 128 / 255],
      ['L', 128 / 255],
    ]);
    // Source-over of the imported layers, against the group composited alone and then faded.
    const sourceOver = layersOf(imported).reduce((alpha, { opacity }) => alpha + opacity * (1 - alpha), 0);
    expect(sourceOver).toBeCloseTo(0.75, 2);
    expect(128 / 255).toBeCloseTo(0.5, 2);
  });

  it('the blend mode, mask, clipping and effects of a group reach none of its children', async () => {
    const imported = await loadPsd(
      file([
        {
          name: 'G',
          blendMode: 'multiply',
          clipping: true,
          mask: { top: 0, left: 0, bottom: 0, right: 0, defaultColor: 0 },
          effects: { disabled: true },
          children: [red()],
        },
      ])
    );
    expect(imported.warnings).toEqual([
      ...['mask', 'effects', 'clipping'].map((key) => unsupported(key).replace('"L"', '"G"')),
      FLATTENED_GROUP, // The lost blend mode is covered only by this general text; Multiply is not named.
    ]);
    expect(pixelsOf(imported)).toEqual([RED]);
    expect(layersOf(imported)[0].blendMode).toBe('source-over');
  });

  it('an artboard loses its frame and its background colour', async () => {
    const artboard = { rect: { top: 0, left: 0, bottom: 1, right: 2 }, color: { r: 1, g: 2, b: 3 } };
    const imported = await loadPsd(file([{ name: 'G', artboard, children: [red()] }]));
    expect(imported.warnings).toEqual([unsupported('artboard').replace('"L"', '"G"'), FLATTENED_GROUP]);
    expect(layersOf(imported)).toHaveLength(1);
  });

  it('an empty group disappears, and the text says "flattened", not removed', async () => {
    const imported = await loadPsd(file([{ name: 'G', children: [] }, red()]));
    expect(imported.warnings).toEqual([FLATTENED_GROUP]);
    expect(layersOf(imported).map(({ name }) => name)).toEqual(['L']);
  });

  it('the composite is used only when no leaf layer exists at all', async () => {
    const composite = [1, 2, 3, 255, 4, 5, 6, 255];
    const imported = await loadPsd(file([{ name: 'G', children: [] }], { imageData: raster(...composite) }));
    expect(imported.warnings).toEqual([FLATTENED_GROUP, COMPOSITE]);
    expect(pixelsOf(imported)).toEqual([composite]);
  });
});

describe('warned: document features the codec reads and the importer drops', () => {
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
  it.each<[string, ImageResources, string]>([
    [
      'guides',
      { gridAndGuidesInformation: { guides: [{ location: 1, direction: 'vertical' }] } },
      'Guides are not preserved.',
    ],
    [
      'layer comps',
      { layerComps: { list: [{ id: 1, name: 'comp', capturedInfo: 1 }] } },
      'Layer comps are not preserved.',
    ],
    [
      'frame animation',
      {
        animations: {
          frames: [
            { id: 1, delay: 1 },
            { id: 2, delay: 1 },
          ],
          animations: [{ id: 0, frames: [1, 2] }],
        },
      },
      'Animation is not preserved.',
    ],
    ['video timeline', { timelineInformation: timeline(true) }, 'Animation is not preserved.'],
    [
      'non-square pixels',
      { pixelAspectRatio: { aspect: 2 } },
      'Non-square pixels are shown as square; appearance may differ.',
    ],
  ])('%s', async (_name, imageResources, warning) => {
    const imported = await loadPsd(file([red()], { imageResources }));
    expect(imported.warnings).toEqual([warning]);
    expect(pixelsOf(imported)).toEqual([RED]);
  });

  it('notes', async () => {
    const box = { left: 0, top: 0, right: 1, bottom: 1 };
    const note = { open: false, iconLocation: box, popupLocation: box, color: black, author: 'a', name: 'n' };
    const annotations = [{ ...note, type: 'text' as const, date: 'D:20260101000000', data: 'note' }];
    expect((await loadPsd(file([red()], { annotations }))).warnings).toEqual(['Notes are not preserved.']);
  });

  it('links between layers', async () => {
    const imported = await loadPsd(file([red({ linkGroup: 1 }), red({ name: 'M', linkGroup: 1 }), red({ name: 'N' })]));
    expect(imported.warnings).toEqual([
      '"L": The link to other layers is not preserved.',
      '"M": The link to other layers is not preserved.',
    ]);
  });

  it('control: the same resources in their empty or default state do not warn', async () => {
    const imageResources: ImageResources = {
      gridAndGuidesInformation: { guides: [] },
      layerComps: { list: [] },
      animations: { frames: [{ id: 1, delay: 1 }], animations: [{ id: 0, frames: [1] }] },
      pixelAspectRatio: { aspect: 1 },
      timelineInformation: timeline(false),
    };
    const buffer = file([red()], { imageResources });
    expect(Object.keys(readPsd(buffer, { useRawData: true }).imageResources ?? {})).toEqual(
      expect.arrayContaining(Object.keys(imageResources))
    );
    expect((await loadPsd(buffer)).warnings).toEqual([]);
  });
});

describe('a file with no layer records imports its composite', () => {
  const rgb = [
    [10, 20],
    [30, 40],
    [50, 60],
  ];
  const EXTRA = 'Extra channels are not preserved, and the first is applied to the composite as transparency.';

  it('control: three channels are exact', async () => {
    const imported = await loadPsd(flattened(rgb));
    expect(imported.warnings).toEqual([COMPOSITE]);
    expect(pixelsOf(imported)).toEqual([[10, 30, 50, 255, 20, 40, 60, 255]]);
  });

  it('a fourth channel (a saved selection or spot color) becomes transparency', async () => {
    const imported = await loadPsd(flattened([...rgb, [0, 128]]));
    expect(imported.warnings).toEqual([COMPOSITE, EXTRA]);
    expect(pixelsOf(imported)).toEqual([[10, 30, 50, 0, 20, 40, 60, 128]]);
  });

  it('a fifth channel is dropped, and the fourth still becomes transparency', async () => {
    const imported = await loadPsd(flattened([...rgb, [0, 128], [77, 88]]));
    expect(imported.warnings).toEqual([COMPOSITE, EXTRA]);
    expect(pixelsOf(imported)).toEqual([[10, 30, 50, 0, 20, 40, 60, 128]]);
  });

  it('grayscale is converted, and its extra channel is dropped without damage and is named', async () => {
    const imported = await loadPsd(
      flattened(
        [
          [10, 20],
          [0, 128],
        ],
        1
      )
    );
    expect(imported.warnings).toEqual([
      'Grayscale PSD converted to RGB.',
      COMPOSITE,
      'Extra channels are not preserved.',
    ]);
    expect(pixelsOf(imported)).toEqual([[10, 10, 10, 255, 20, 20, 20, 255]]);
  });

  it('SILENT: a composite cut short is filled with zeros, and only the general composite text is shown', async () => {
    const imported = await loadPsd(flattened(rgb.slice(0, 2)).slice(0, -2));
    expect(imported.warnings).toEqual([COMPOSITE]);
  });
});

describe('profile metadata warning', () => {
  it('warns when an ICC profile is dropped while preserving the original pixels', async () => {
    const imported = await loadPsd(withResource(file([red()]), 1039, Array(128).fill(1)));
    expect(imported.warnings).toEqual(['Embedded PSD color profile is not preserved; appearance may differ.']);
    expect(pixelsOf(imported)).toEqual([RED]);
  });

  it('passes the profile warning through the document loader', async () => {
    const buffer = withResource(file([red()]), 1039, Array(128).fill(1));
    const response = await loadDocumentFile(new File([buffer], 'profile.psd'));
    if (!('document' in response)) throw new Error('Expected PSD document');
    expect(response.document.warnings).toEqual(['Embedded PSD color profile is not preserved; appearance may differ.']);
  });
});

describe('SILENT: losses the user is not told about', () => {
  it('a saved path (resource 2000) is dropped', async () => {
    const imported = await loadPsd(withResource(file([red()]), 2000, Array(26).fill(0)));
    expect(imported.warnings).toEqual([]);
  });

  it.each<[string, ImageResources]>([
    ['the names of saved alpha channels', { alphaChannelNames: ['Selection'], alphaIdentifiers: [3] }],
    [
      'a different resolution for each axis',
      {
        resolutionInfo: {
          horizontalResolution: 300,
          horizontalResolutionUnit: 'PPI',
          widthUnit: 'Inches',
          verticalResolution: 150,
          verticalResolutionUnit: 'PPI',
          heightUnit: 'Inches',
        },
      },
    ],
    ['XMP metadata', { xmpMetadata: '<x/>' }],
    ['slices', { slices: [{ bounds: { left: 0, top: 0, right: 2, bottom: 1 }, groupName: 'g', slices: [] }] }],
  ])('%s are read by the codec and dropped', async (_name, imageResources) => {
    const buffer = file([red()], { imageResources });
    expect(readPsd(buffer, { useRawData: true }).imageResources).toMatchObject(imageResources);
    const imported = await loadPsd(buffer);
    expect(imported.warnings).toEqual([]);
    expect(Object.keys(imported).sort()).toEqual(['layers', 'size', 'warnings']);
  });

  it('a layer color label is dropped', async () => {
    expect((await loadPsd(file([red({ layerColor: 'red' })]))).warnings).toEqual([]);
  });

  it('a Photoshop Background (a bottom layer without transparency) becomes an ordinary unlocked layer', async () => {
    const buffer = writePsd({ width: 1, height: 1, children: [red({ name: 'Background' })] });
    const channels = readPsd(buffer, { useRawData: true }).children![0].rawData!.channels.map(({ id }) => id);
    expect(channels).not.toContain(-1);
    const imported = await loadPsd(buffer);
    expect(imported.warnings).toEqual([]);
    expect(layersOf(imported)[0]).toMatchObject({ isBedrock: false, locked: false });
  });
});

it('the document loader hands the warnings on unchanged', async () => {
  const buffer = file([red({ clipping: true })]);
  const response = await loadDocumentFile(new File([buffer], 'lossy.psd'));
  if (!('document' in response)) throw new Error('not a PSD');
  expect(response.document.warnings).toEqual([unsupported('clipping')]);
});
