import { describe, expect, it } from 'vitest';
import { readPsd, writePsd } from 'ag-psd';
import { psdProfileWarning } from '../psd-profile-warning.ts';
import { GRAY_PROFILE, SRGB_PROFILE, WIDE_RGB_PROFILE } from './fixtures/psd-metadata-profiles.ts';

const u16 = (n: number) => [n >>> 8, n & 255];
const u32 = (n: number) => [...u16(n >>> 16), ...u16(n & 65535)];
const resource = (id: number, data: number[], name: number[] = []) => [
  0x38,
  0x42,
  0x49,
  0x4d,
  ...u16(id),
  name.length,
  ...name,
  ...((name.length + 1) % 2 ? [0] : []),
  ...u32(data.length),
  ...data,
  ...(data.length % 2 ? [0] : []),
];
const file = (resources: number[]) =>
  new Uint8Array([...Array(26).fill(0), ...u32(0), ...u32(resources.length), ...resources]).buffer;
const unknown = 'PSD color profile metadata could not be inspected; appearance may differ.';

/** Insert a resource into a valid PSD made by the installed decoder's writer. */
function validPsdWithResource(record: number[]): ArrayBuffer {
  const plain = writePsd({
    width: 1,
    height: 1,
    imageData: { width: 1, height: 1, data: new Uint8ClampedArray([10, 20, 30, 255]) },
  });
  const original = new Uint8Array(plain);
  const view = new DataView(plain);
  const start = 30 + view.getUint32(26);
  const inserted = Uint8Array.from(record);
  const result = new Uint8Array(original.length + inserted.length);
  result.set(original.subarray(0, start + 4));
  new DataView(result.buffer).setUint32(start, view.getUint32(start) + inserted.length);
  result.set(inserted, start + 4);
  result.set(original.subarray(start + 4), start + 4 + inserted.length);
  return result.buffer;
}

describe('PSD profile resource inspection', () => {
  it.each([SRGB_PROFILE, WIDE_RGB_PROFILE, GRAY_PROFILE])('recognizes the PE1335 real profile fixture', (encoded) => {
    const bytes = Array.from(Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0)));
    expect(psdProfileWarning(file(resource(1039, bytes)))).toMatch(/profile is not preserved/);
  });
  it('distinguishes no tag, a false untagged flag, an explicit flag and an embedded profile', () => {
    expect(psdProfileWarning(file([]))).toBeUndefined();
    expect(psdProfileWarning(file(resource(1041, [0])))).toBeUndefined();
    expect(psdProfileWarning(file(resource(1041, [1])))).toMatch(/untagged status is not preserved/);
    expect(psdProfileWarning(file(resource(1039, [1, 2, 3], [65, 66])))).toMatch(/profile is not preserved/);
  });

  it('reports uncertainty for duplicates, contradictions and malformed flags', () => {
    expect(psdProfileWarning(file([...resource(1039, [1]), ...resource(1039, [2])]))).toBe(unknown);
    expect(psdProfileWarning(file([...resource(1039, [1]), ...resource(1041, [1])]))).toBe(unknown);
    expect(psdProfileWarning(file([...resource(1041, [0]), ...resource(1041, [1])]))).toBe(unknown);
    expect(psdProfileWarning(file(resource(1041, [2])))).toBe(unknown);
    expect(psdProfileWarning(file(resource(1041, [])))).toBe(unknown);
    expect(psdProfileWarning(file(resource(1039, [])))).toBe(unknown);
  });

  it('checks section-relative names, lengths and padding without reading outside the section', () => {
    const r = resource(1039, [1]);
    for (let i = 1; i < r.length; i++) expect(psdProfileWarning(file(r.slice(0, i)))).toBe(unknown);
    expect(psdProfileWarning(file([...r.slice(0, 8), ...u32(0xffffffff)]))).toBe(unknown);
    expect(psdProfileWarning(file([0, ...r.slice(1)]))).toBe(unknown);
  });

  it('bounds record scanning and rejects truncated section framing', () => {
    const withinLimit = Array.from({ length: 4096 }, () => resource(1005, [])).flat();
    expect(psdProfileWarning(file(withinLimit))).toBeUndefined();
    const records = Array.from({ length: 4097 }, () => resource(1005, [])).flat();
    expect(psdProfileWarning(file(records))).toBe(unknown);
    expect(psdProfileWarning(file([]).slice(0, 32))).toBe(unknown);
    const bytes = new Uint8Array(file([]));
    new DataView(bytes.buffer).setUint32(30, 0xffffffff);
    expect(psdProfileWarning(bytes.buffer)).toBe(unknown);
  });

  it('keeps accepted nonstandard resource signatures uncertain even when a profile tag is present', () => {
    for (const signature of ['MeSa', 'PHUT']) {
      for (const [id, payload] of [
        [2999, [1, 2]],
        [1039, [1, 2]],
        [1041, [1]],
      ] as const) {
        const record = resource(id, [...payload]);
        record.splice(0, 4, ...Array.from(signature, (character) => character.charCodeAt(0)));
        const input = validPsdWithResource(record);
        expect(
          readPsd(input, { useRawData: true, skipLayerImageData: true, skipCompositeImageData: true })
        ).toMatchObject({
          width: 1,
          height: 1,
        });
        expect(psdProfileWarning(input)).toBe(unknown);
      }
    }
  });

  it('distinguishes canonical resources in valid decoder-readable PSD files', () => {
    for (const [id, payload, expected] of [
      [2999, [1, 2], undefined],
      [1039, [1, 2], 'Embedded PSD color profile is not preserved; appearance may differ.'],
      [
        1041,
        [1],
        'PSD explicitly has no color profile; its untagged status is not preserved and appearance may differ.',
      ],
    ] as const) {
      const input = validPsdWithResource(resource(id, [...payload]));
      expect(
        readPsd(input, { useRawData: true, skipLayerImageData: true, skipCompositeImageData: true })
      ).toMatchObject({
        width: 1,
        height: 1,
      });
      expect(psdProfileWarning(input)).toBe(expected);
    }
  });

  it('does not report definite loss when a later record is malformed', () => {
    expect(psdProfileWarning(file([...resource(1039, [1]), 0]))).toBe(unknown);
  });
});
