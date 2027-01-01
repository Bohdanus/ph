import { describe, expect, it } from 'vitest';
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
    const records = Array.from({ length: 4097 }, () => resource(1005, [])).flat();
    expect(psdProfileWarning(file(records))).toBe(unknown);
    expect(psdProfileWarning(file([]).slice(0, 32))).toBe(unknown);
    const bytes = new Uint8Array(file([]));
    new DataView(bytes.buffer).setUint32(30, 0xffffffff);
    expect(psdProfileWarning(bytes.buffer)).toBe(unknown);
  });
});
