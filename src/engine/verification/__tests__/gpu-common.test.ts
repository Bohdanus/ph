import { describe, expect, it } from 'vitest';

import {
  BUFFER_COPY_DST,
  BUFFER_COPY_SRC,
  BUFFER_MAP_READ,
  BUFFER_STORAGE,
  BUFFER_UNIFORM,
  MAP_MODE_READ,
  paddedBytesPerRow,
  readBuffer,
  ROW_ALIGNMENT,
  TEXTURE_COPY_SRC,
  TEXTURE_STORAGE,
} from '../gpu-common.ts';
import { createFakeDevice, type FakeBuffer } from './fake-gpu-device.ts';

describe('gpu-common: usage flags', () => {
  it('are the numbers the WebGPU specification gives GPUBufferUsage, GPUTextureUsage and GPUMapMode', () => {
    // GPUBufferUsage: MAP_READ 1, COPY_SRC 4, COPY_DST 8, UNIFORM 0x40, STORAGE 0x80.
    expect([BUFFER_MAP_READ, BUFFER_COPY_SRC, BUFFER_COPY_DST, BUFFER_UNIFORM, BUFFER_STORAGE]).toEqual([
      0x01, 0x04, 0x08, 0x40, 0x80,
    ]);
    // GPUTextureUsage: COPY_SRC 1, STORAGE_BINDING 8. GPUMapMode: READ 1.
    expect([TEXTURE_COPY_SRC, TEXTURE_STORAGE, MAP_MODE_READ]).toEqual([0x01, 0x08, 0x01]);
    expect(ROW_ALIGNMENT).toBe(256);
  });
});

describe('gpu-common: paddedBytesPerRow', () => {
  it('rounds a texture row up to a multiple of 256 bytes, and leaves an aligned row alone', () => {
    // rgba16float is 8 bytes a texel.
    expect(paddedBytesPerRow(1, 8)).toBe(256);
    expect(paddedBytesPerRow(32, 8)).toBe(256);
    expect(paddedBytesPerRow(33, 8)).toBe(512);
    expect(paddedBytesPerRow(96, 8)).toBe(768);
    expect(paddedBytesPerRow(1311, 8)).toBe(10496);
    expect(paddedBytesPerRow(64, 4)).toBe(256);
    expect(paddedBytesPerRow(65, 4)).toBe(512);
  });
});

describe('gpu-common: readBuffer', () => {
  it('copies the bytes through a mappable staging buffer and destroys it', async () => {
    const device = createFakeDevice();
    const source = device.createBuffer({ size: 16, usage: BUFFER_COPY_SRC }) as unknown as FakeBuffer;
    source.bytes.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    const copy = await readBuffer(device, source as unknown as GPUBuffer, 12);
    expect(Array.from(new Uint8Array(copy))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const staging = device.trace.buffers[1]!;
    expect(staging.size).toBe(12);
    expect(staging.usage).toBe(BUFFER_MAP_READ | BUFFER_COPY_DST);
    expect(staging.destroyed).toBe(true);
    expect(device.trace.copies).toEqual([{ kind: 'buffer', bytes: 12 }]);
    expect(device.trace.submits).toBe(1);
  });

  it('destroys the staging buffer when the mapping is rejected, and passes the error on', async () => {
    const device = createFakeDevice({ mapError: new Error('device lost') });
    const source = device.createBuffer({ size: 8, usage: BUFFER_COPY_SRC }) as unknown as FakeBuffer;
    await expect(readBuffer(device, source as unknown as GPUBuffer, 8)).rejects.toThrow('device lost');
    expect(device.trace.buffers).toHaveLength(2);
    expect(device.trace.buffers[1]!.destroyed).toBe(true);
  });

  it('returns a copy that survives unmap(): the mapped range itself is detached by it', async () => {
    const device = createFakeDevice();
    const source = device.createBuffer({ size: 8, usage: BUFFER_COPY_SRC }) as unknown as FakeBuffer;
    source.bytes.set([9, 8, 7, 6, 5, 4, 3, 2]);
    const copy = await readBuffer(device, source as unknown as GPUBuffer, 8);
    expect(copy.byteLength).toBe(8);
    expect(Array.from(new Uint8Array(copy))).toEqual([9, 8, 7, 6, 5, 4, 3, 2]);
    // The fake itself: the range a reader keeps without copying is empty once unmapped.
    const staging = device.createBuffer({ size: 4, usage: BUFFER_MAP_READ | BUFFER_COPY_DST });
    const range = staging.getMappedRange();
    expect(range.byteLength).toBe(4);
    staging.unmap();
    expect(range.byteLength).toBe(0);
  });
});
