/** PEWORK-1335: synthetic inputs, not Photoshop-produced fixtures or a color-managed renderer. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeCanvas, readPsd, writePsd, type Layer as PsdLayer, type PixelData } from 'ag-psd';

import { loadPsd, savePsd, type PsdDocument } from '../psd-utils.ts';
import { psdBackgroundMarker } from '../psd-background.ts';
import {
  ENCODED_GRAY,
  ENCODED_RGB,
  GRAY_PROFILE,
  GRAY_TO_SRGB_REFERENCE,
  SRGB_PROFILE,
  WIDE_RGB_PROFILE,
  WIDE_TO_SRGB_REFERENCE,
} from './fixtures/psd-metadata-profiles.ts';

// Store actual copied bytes. The fixture uses only unscaled, opaque, same-origin strips;
// this is not a browser compositing or color-management implementation.
beforeEach(() => {
  const contexts = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>();
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(function (this: HTMLCanvasElement) {
    let context = contexts.get(this);
    if (!context) {
      const bytes = new Uint8ClampedArray(this.width * this.height * 4);
      context = {
        canvas: this,
        globalAlpha: 1,
        globalCompositeOperation: 'source-over',
        save: () => undefined,
        restore: () => undefined,
        translate: () => undefined,
        transform: () => undefined,
        createImageData: (width: number, height: number) => ({
          width,
          height,
          data: new Uint8ClampedArray(width * height * 4),
        }),
        putImageData: (image: PixelData) => bytes.set(image.data),
        getImageData: () => ({ width: this.width, height: this.height, data: bytes.slice() }),
        drawImage: (source: HTMLCanvasElement, ...coordinates: number[]) => {
          expect([source.width, source.height]).toEqual([this.width, this.height]);
          expect(coordinates).toEqual(coordinates.length === 2 ? [0, 0] : [0, 0, this.width, this.height]);
          bytes.set(source.getContext('2d')!.getImageData(0, 0, source.width, source.height).data);
        },
      } as unknown as CanvasRenderingContext2D;
      contexts.set(this, context);
    }
    return context;
  });
  initializeCanvas(
    (width, height) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      return canvas;
    },
    (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }) as ImageData
  );
});

const rgba = (rgb: number[][]) => rgb.flatMap((pixel) => [...pixel, 255]);
const STRIP = rgba(ENCODED_RGB);
const SIZE = { width: ENCODED_RGB.length, height: 1 };
const layer = (name: string, extra: Partial<PsdLayer> = {}): PsdLayer => ({
  name,
  imageData: { ...SIZE, data: new Uint8ClampedArray(STRIP) },
  ...extra,
});
const pixels = (opened: PsdDocument) =>
  Object.values(opened.layers).map(({ bitmap }) => [
    ...(bitmap as HTMLCanvasElement).getContext('2d')!.getImageData(0, 0, SIZE.width, SIZE.height).data,
  ]);
const decode = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
const resourceStart = (view: DataView) => 30 + view.getUint32(26);

function resources(buffer: ArrayBuffer): Map<number, Uint8Array> {
  const view = new DataView(buffer);
  const start = resourceStart(view);
  const end = start + 4 + view.getUint32(start);
  const found = new Map<number, Uint8Array>();
  let cursor = start + 4;
  while (cursor < end) {
    expect(view.getUint32(cursor)).toBe(0x3842494d); // 8BIM
    const id = view.getUint16(cursor + 4);
    const nameSize = 1 + view.getUint8(cursor + 6);
    const sizeAt = cursor + 6 + nameSize + (nameSize % 2);
    const dataSize = view.getUint32(sizeAt);
    const next = sizeAt + 4 + dataSize + (dataSize % 2);
    expect(next).toBeLessThanOrEqual(end);
    expect(found.has(id)).toBe(false);
    found.set(id, new Uint8Array(buffer, sizeAt + 4, dataSize));
    cursor = next;
  }
  expect(cursor).toBe(end);
  return found;
}

function embedProfile(buffer: ArrayBuffer, profile: Uint8Array): ArrayBuffer {
  // Resource 1039: ICC profile. Empty Pascal name with padding; payload padded to even length.
  const source = new Uint8Array(buffer);
  const sourceView = new DataView(buffer);
  const start = resourceStart(sourceView);
  const resourceLength = 12 + profile.length + (profile.length % 2);
  const result = new Uint8Array(source.length + resourceLength);
  result.set(source.subarray(0, start + 4));
  const view = new DataView(result.buffer);
  view.setUint32(start, sourceView.getUint32(start) + resourceLength);
  view.setUint32(start + 4, 0x3842494d);
  view.setUint16(start + 8, 1039);
  view.setUint32(start + 12, profile.length);
  result.set(profile, start + 16);
  result.set(source.subarray(start + 4), start + 4 + resourceLength);
  return result.buffer;
}

describe('tagged and untagged RGB: preserve encoded-sample comparisons without claiming appearance', () => {
  const plain = () => writePsd({ ...SIZE, children: [layer('Swatches')] }, { noBackground: true });
  const untagged = () =>
    writePsd(
      {
        ...SIZE,
        children: [layer('Swatches')],
        imageResources: { iccUntaggedProfile: true },
      },
      { noBackground: true }
    );

  it.each([
    ['sRGB', decode(SRGB_PROFILE)],
    ['synthetic wide RGB', decode(WIDE_RGB_PROFILE)],
  ] as const)('has a real %s ICC resource, without changing any encoded layer samples', (_name, profile) => {
    const input = embedProfile(plain(), profile);
    expect(resources(plain()).has(1039)).toBe(false);
    expect(resources(input).get(1039)).toEqual(profile);
    const profileView = new DataView(profile.buffer, profile.byteOffset, profile.byteLength);
    expect(profileView.getUint32(0)).toBe(profile.byteLength);
    expect(profileView.getUint32(16)).toBe(0x52474220); // RGB
    expect(profileView.getUint32(36)).toBe(0x61637370); // acsp
    const decoded = readPsd(input, { useImageData: true });
    expect([...decoded.children![0].imageData!.data]).toEqual(STRIP);
    // The pinned codec does not surface resource 1039 in its image-resources descriptor.
    expect(decoded.imageResources).toEqual(readPsd(plain(), { useImageData: true }).imageResources);
  });

  it('distinguishes no tag from explicit untagged and from two embedded profiles at the file boundary', async () => {
    const cases = [
      plain(),
      untagged(),
      embedProfile(plain(), decode(SRGB_PROFILE)),
      embedProfile(plain(), decode(WIDE_RGB_PROFILE)),
    ];
    expect(resources(cases[0]).has(1041)).toBe(false);
    expect([...resources(cases[1]).get(1041)!]).toEqual([1]);
    expect(readPsd(cases[1], { useImageData: true }).imageResources?.iccUntaggedProfile).toBe(true);
    expect(resources(cases[2]).get(1039)).not.toEqual(resources(cases[3]).get(1039));
    // Independent LittleCMS conversion of the exact profile bytes; same numbers are not same appearance.
    expect(rgba(WIDE_TO_SRGB_REFERENCE)).not.toEqual(STRIP);
    const dropped = 'Embedded PSD color profile is not preserved; appearance may differ.';
    const warnings = [
      [],
      ['PSD explicitly has no color profile; its untagged status is not preserved and appearance may differ.'],
      [dropped],
      [dropped],
    ];
    for (const [index, input] of cases.entries()) {
      const opened = await loadPsd(input);
      // The metadata is still dropped, now with a warning; the samples stay as the file has them.
      expect(pixels(opened)).toEqual([STRIP]);
      expect(opened.warnings).toEqual(warnings[index]);
      const exported = await savePsd(opened.layers, opened.size);
      expect(resources(exported).has(1039)).toBe(false);
      expect(resources(exported).has(1041)).toBe(false);
      expect([...readPsd(exported, { useImageData: true }).children![0].imageData!.data]).toEqual(STRIP);
    }
  });
});

describe('profile metadata independent of pixel mode and resolution', () => {
  it('distinguishes real gray-profile conversion from current byte replication', async () => {
    // A flat, single-channel, raw 8-bit grayscale PSD with no layer records.
    const flat = new Uint8Array([
      0x38,
      0x42,
      0x50,
      0x53,
      0,
      1,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      1,
      0,
      0,
      0,
      1,
      0,
      0,
      0,
      SIZE.width,
      0,
      8,
      0,
      1,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      ...ENCODED_GRAY,
    ]).buffer;
    const profile = decode(GRAY_PROFILE);
    const input = embedProfile(flat, profile);
    expect(resources(input).get(1039)).toEqual(profile);
    expect(new DataView(profile.buffer).getUint32(16)).toBe(0x47524159); // GRAY
    const repeated = rgba(ENCODED_GRAY.map((sample) => [sample, sample, sample]));
    expect(repeated).not.toEqual(rgba(GRAY_TO_SRGB_REFERENCE));
    const opened = await loadPsd(input);
    expect(pixels(opened)).toEqual([repeated]);
    expect(opened.warnings).toEqual([
      'Embedded PSD color profile is not preserved; appearance may differ.',
      'Grayscale PSD converted to RGB.',
      'No leaf layers; imported the flattened composite image.',
    ]);
    const exported = await savePsd(opened.layers, opened.size);
    expect(resources(exported).has(1039)).toBe(false);
    expect(readPsd(exported, { useImageData: true }).colorMode).toBe(3);
    expect([...readPsd(exported, { useImageData: true }).children![0].imageData!.data]).toEqual(repeated);
  });

  it.each([72, 300])('keeps %i PPI through roundtrip separately from the lost ICC profile', async (ppi) => {
    const source = writePsd(
      {
        ...SIZE,
        children: [layer('Swatches')],
        imageResources: {
          resolutionInfo: {
            horizontalResolution: ppi,
            horizontalResolutionUnit: 'PPI',
            widthUnit: 'Inches',
            verticalResolution: ppi,
            verticalResolutionUnit: 'PPI',
            heightUnit: 'Inches',
          },
        },
      },
      { noBackground: true }
    );
    const tagged = embedProfile(source, decode(WIDE_RGB_PROFILE));
    const opened = await loadPsd(tagged);
    expect(opened.resolution).toBe(ppi);
    expect(opened.size).toEqual(SIZE);
    const exported = await savePsd(opened.layers, opened.size, undefined, undefined, opened.resolution);
    expect(resources(exported).get(1005)).toEqual(resources(source).get(1005));
    expect(resources(exported).has(1039)).toBe(false);
    const reopened = await loadPsd(exported);
    expect(reopened.resolution).toBe(ppi);
    expect(pixels(reopened)).toEqual([STRIP]);
  });
});

describe('distinct layer metadata in a file, and current app projection', () => {
  const protection = [
    { transparency: false, composite: false, position: false },
    { transparency: true, composite: false, position: false },
    { transparency: false, composite: true, position: false },
    { transparency: false, composite: false, position: true },
    { transparency: true, composite: true, position: true },
  ];
  const names = ['Unlocked', 'Transparency', 'Image', 'Position', 'All'];

  it('retains independently encoded locks and hidden layer through codec decode; app exports a coarser lock', async () => {
    const source = writePsd(
      {
        ...SIZE,
        children: protection.map((protectedFlags, index) =>
          layer(names[index], {
            protected: protectedFlags,
            transparencyProtected: protectedFlags.transparency,
            hidden: index === 3,
          })
        ),
      },
      { noBackground: true }
    );
    const decoded = readPsd(source, { useImageData: true });
    expect(decoded.children!.map((child) => child.protected)).toEqual(protection);
    expect(decoded.children!.map((child) => !!child.transparencyProtected)).toEqual([false, true, false, false, true]);
    expect(decoded.children!.map((child) => !!child.hidden)).toEqual([false, false, false, true, false]);

    const opened = await loadPsd(source);
    expect(Object.values(opened.layers).map(({ name, locked, visible }) => [name, locked, visible])).toEqual(
      names.map((name, index) => [name, index !== 0, index !== 3])
    );
    expect(opened.warnings).toEqual(
      names.slice(1).map((name) => `"${name}": Photoshop lock flags are represented by a single full-layer lock.`)
    );
    const exported = await savePsd(opened.layers, opened.size);
    const reopened = readPsd(exported, { useImageData: true });
    expect(reopened.children!.map((child) => child.protected)).toEqual(
      names.map((_name, index) => ({ transparency: false, composite: index !== 0, position: index !== 0 }))
    );
    expect(reopened.children!.map((child) => !!child.transparencyProtected)).toEqual([false, true, true, true, true]);
    expect(reopened.children!.map((child) => !!child.hidden)).toEqual([false, false, false, true, false]);
    expect(reopened.children!.map((child) => [...child.imageData!.data])).toEqual(names.map(() => STRIP));
  });

  it('separates a no-transparency-channel bottom layer from an equally opaque ordinary one', async () => {
    const document = { ...SIZE, children: [layer('Background')] };
    const first = writePsd(document);
    const ordinary = writePsd(document, { noBackground: true });
    const channelIds = (file: ArrayBuffer) =>
      readPsd(file, { useRawData: true }).children![0].rawData!.channels.map(({ id }) => id);
    expect(channelIds(first)).not.toContain(-1);
    expect(channelIds(ordinary)).toContain(-1);
    for (const file of [first, ordinary]) {
      const opened = await loadPsd(file);
      expect(pixels(opened)).toEqual([STRIP]);
      expect(Object.values(opened.layers)[0]).toMatchObject({ isBedrock: false, locked: false });
      expect(psdBackgroundMarker(opened.layers)).toBeUndefined();
    }
    const marker = { version: 1, layerCount: 1, backgroundIndex: 0 };
    const recovered = await loadPsd(ordinary, { background: marker });
    expect(psdBackgroundMarker(recovered.layers)).toEqual(marker);
    const exported = await savePsd(recovered.layers, recovered.size);
    expect(channelIds(exported)).toContain(-1);
    expect(psdBackgroundMarker((await loadPsd(exported)).layers)).toBeUndefined();
    expect(psdBackgroundMarker((await loadPsd(exported, { background: marker })).layers)).toEqual(marker);
  });
});
