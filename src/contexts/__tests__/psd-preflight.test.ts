import { beforeEach, describe, expect, it, vi } from 'vitest';
import { writePsd, type Layer as PsdLayer } from 'ag-psd';

import { loadPsd } from '../psd-utils.ts';
import { MAX_PSD_PIXELS } from '../../util/raster-limits.ts';

/**
 * Admission of a layered PSD before the codec runs. Every fixture is a few kilobytes: oversized
 * geometry is only declared, and large byte arrays the real codec asks for are recorded and
 * replaced by small ones, so no test makes a large allocation.
 */
const codec = vi.hoisted(() => ({ readPsd: vi.fn(), getLayerImageData: vi.fn() }));
vi.mock('ag-psd', async (importActual) => {
  const actual = await importActual<typeof import('ag-psd')>();
  codec.readPsd.mockImplementation(actual.readPsd);
  codec.getLayerImageData.mockImplementation(actual.getLayerImageData);
  return { ...actual, ...codec };
});

beforeEach(() => {
  codec.readPsd.mockClear();
  codec.getLayerImageData.mockClear();
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(
    () =>
      ({
        createImageData: (width: number, height: number) => ({
          width,
          height,
          data: new Uint8ClampedArray(width * height * 4),
        }),
        putImageData: () => undefined,
      }) as unknown as CanvasRenderingContext2D
  );
});

const u16 = (...values: number[]) => values.flatMap((value) => [(value >>> 8) & 255, value & 255]);
const u32 = (...values: number[]) => values.flatMap((value) => [...u16(value >>> 16), ...u16(value & 0xffff)]);
const text = (value: string) => [...value].map((char) => char.charCodeAt(0));
const section = (bytes: number[]) => [...u32(bytes.length), ...bytes];
const block = (key: string, bytes: number[]) => [...text('8BIM'), ...text(key), ...section(bytes)];
const divider = (type: number) => block('lsct', u32(type));

function record(width: number, height: number, extra: number[] = [], channels: [id: number, length: number][] = []) {
  return [
    ...u32(0, 0, height, width),
    ...u16(channels.length),
    ...channels.flatMap(([id, length]) => [...u16(id), ...u32(length)]),
    ...text('8BIMnorm'),
    ...[255, 0, 0, 0],
    ...section([...u32(0), ...u32(0), ...[3, 65, 65, 65], ...extra]),
  ];
}

const layerInfo = (records: number[][], channelData: number[] = []) => {
  const bytes = [...u16(records.length), ...records.flat(), ...channelData];
  return bytes.length % 2 ? [...bytes, 0] : bytes;
};

function psd(records: number[][], globalBlocks: number[] = [], channelData: number[] = []): ArrayBuffer {
  return new Uint8Array([
    ...text('8BPS'),
    ...u16(1, 0, 0, 0, 3),
    ...u32(1, 1),
    ...u16(8, 3),
    ...section([]),
    ...section([]),
    ...section([...section(layerInfo(records, channelData)), ...section([]), ...globalBlocks]),
  ]).buffer;
}

/** Sizes the codec asks `Uint8Array` for; anything above a megabyte is recorded, then replaced by a small one. */
async function largeByteArrays(run: () => Promise<unknown>) {
  const requested: number[] = [];
  const Original = globalThis.Uint8Array;
  globalThis.Uint8Array = new Proxy(Original, {
    construct(target, args, newTarget) {
      if (typeof args[0] === 'number' && args[0] > 1024 * 1024) {
        requested.push(args[0]);
        // The codec only fills or retains these, so a small array stands in for the real size.
        return new target(65536);
      }
      return Reflect.construct(target, args, newTarget) as object;
    },
  });
  try {
    const result = await run().catch((error: unknown) => error);
    return { requested, result };
  } finally {
    globalThis.Uint8Array = Original;
  }
}

describe('PSD layer admission before the codec', () => {
  it('refuses an over-budget layer total without decoding the layers that would have fitted', async () => {
    const half = record(8192, 4096);
    await expect(loadPsd(psd([record(1, 1), half, half]))).rejects.toThrow('64 megapixel total raster budget');
    expect(codec.readPsd).not.toHaveBeenCalled();
    expect(codec.getLayerImageData).not.toHaveBeenCalled();
  });

  it('refuses a single oversized layer before the codec', async () => {
    await expect(loadPsd(psd([record(8193, 8192)]))).rejects.toThrow('Unsupported PSD dimensions');
    expect(codec.readPsd).not.toHaveBeenCalled();
  });

  it('refuses more than 2000 layers before the codec', async () => {
    await expect(loadPsd(psd(Array.from({ length: 2001 }, () => record(0, 0))))).rejects.toThrow('too many layers');
    expect(codec.readPsd).not.toHaveBeenCalled();
  });

  it('counts the records after one with an empty extra-data section, as the codec reads them', async () => {
    const bare = record(0, 0).slice(0, -(record(0, 0).length - 16 - 2 - 12));
    const noExtra = [...bare, ...u32(0)];
    // A large `top` read as a mask length runs past the file, which used to end the walk.
    const far = [...u32(0x7ffffff0, 0, 0x7ffffff0, 0), ...record(0, 0).slice(16)];
    const records = [noExtra, ...Array.from({ length: 2001 }, () => far)];
    await expect(loadPsd(psd(records))).rejects.toThrow('too many layers');
    expect(codec.readPsd).not.toHaveBeenCalled();
  });

  it('adds layers in a second layer-info block to the same total', async () => {
    const half = record(8192, 4096);
    const extra = block('Lr16', layerInfo([half]));
    await expect(loadPsd(psd([half], extra))).rejects.toThrow('budget');
    expect(codec.readPsd).not.toHaveBeenCalled();
  });

  it('admits the exact pixel budget', async () => {
    codec.getLayerImageData.mockReturnValueOnce(undefined).mockReturnValueOnce(undefined);
    expect(1 + 8192 * 8191 + 8191).toBe(MAX_PSD_PIXELS);
    const { layers } = await loadPsd(psd([record(8192, 8191), record(8191, 1)]));
    expect(Object.keys(layers)).toHaveLength(2);
  });

  it('does not count group end markers, or charge group geometry, as the importer does not', async () => {
    // 1000 groups holding one layer each: 2000 layers for the importer, 3000 records in the file.
    const group = [record(8192, 8192, divider(3)), record(0, 0), record(8192, 8192, divider(1))];
    const { layers } = await loadPsd(psd(Array.from({ length: 1000 }, () => group).flat()));
    expect(Object.keys(layers)).toHaveLength(1000);
  });

  it('admits deeply nested real codec output and refuses it one layer past the limit', async () => {
    const nested = (depth: number) => {
      let child: PsdLayer = { name: 'Leaf' };
      for (let i = 0; i < depth; i++) child = { name: `Group ${i}`, opened: true, children: [child] };
      return { width: 1, height: 1, children: [child] };
    };
    expect(Object.keys((await loadPsd(writePsd(nested(1999)))).layers)).toHaveLength(1);
    codec.readPsd.mockClear();
    await expect(loadPsd(writePsd(nested(2000)))).rejects.toThrow('too many layers');
    expect(codec.readPsd).not.toHaveBeenCalled();
  });

  it('leaves a malformed layer section to the codec error', async () => {
    const bytes = psd([record(1, 1)]);
    // Blend signature of the only record: 26 header, 8 empty sections, 8 lengths, 2 count, 18 bounds.
    new DataView(bytes).setUint32(62, 0);
    await expect(loadPsd(bytes)).rejects.toThrow('Invalid signature');
    expect(codec.readPsd).toHaveBeenCalledTimes(1);
  });
});

describe('PSD codec side allocations', () => {
  const pattern = (top: number, left: number, bottom: number, right: number) => {
    const body = [...u32(1, 3), ...u16(0, 0), ...u32(0), 0, ...u32(3, 0, top, left, bottom, right, 0), ...u32(0, 0)];
    while (body.length % 4) body.push(0);
    return block('Patt', section(body));
  };

  it('never allocates pattern rasters, which the importer does not use', async () => {
    // The first pattern has inverted bounds, which would credit the codec's own memory limit.
    const patterns = [...pattern(8192, 0, 0, 8192), ...pattern(0, 0, 8192, 8192)];
    const { requested, result } = await largeByteArrays(() => loadPsd(psd([record(0, 0)], patterns)));
    expect(requested).toEqual([]);
    expect(Object.keys((result as { layers: object }).layers)).toHaveLength(1);
    expect((result as { warnings: string[] }).warnings.join()).not.toContain('Patt');
  });

  it('bounds the padding for blocks that claim data past the end of the file', async () => {
    const effect = [...u32(0, 55), 0, ...u32(1, 0, 0, 0, 0, 1, 1, 8, 0), ...u32(0, 1, 0, 90_000_000), ...u16(0), 0];
    const claims = block('FEid', [...u32(3), ...Array.from({ length: 6 }, () => effect).flat()]);
    const { requested } = await largeByteArrays(() => loadPsd(psd([record(0, 0)], claims)));
    expect(requested.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(MAX_PSD_PIXELS * 4);
    expect(requested).not.toEqual([]);
  });

  it('still opens a layer whose last channel is cut short, without codec debug warnings', async () => {
    const cut = record(1, 1, [], [[0, 40]]);
    const { layers, warnings } = await loadPsd(psd([cut], [], [0, 0, 9, 9]));
    expect(Object.keys(layers)).toHaveLength(1);
    expect(warnings).toEqual([]);
  });
});
