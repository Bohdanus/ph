import { describe, expect, it } from 'vitest';

import {
  BUFFER_COPY_DST,
  BUFFER_COPY_SRC,
  BUFFER_STORAGE,
  BUFFER_UNIFORM,
  TEXTURE_COPY_SRC,
  TEXTURE_STORAGE,
} from '../gpu-common.ts';
import { createRgba16StoreRunner, RGBA16_STORE_WGSL } from '../gpu-rgba16-store.ts';
import { createFakeDevice, type FakeBuffer, type FakeDevice, type FakeOptions } from './fake-gpu-device.ts';

/** The GPU's part: fill the texture copy's destination with a pattern that names each texel's place. */
const markerCopy: FakeOptions['onTextureToBuffer'] = ({ buffer, bytesPerRow, size }) => {
  const halves = new Uint16Array(buffer.bytes.buffer);
  const rowHalves = bytesPerRow / 2;
  for (let y = 0; y < size.height; y++) {
    for (let x = 0; x < size.width; x++) {
      for (let c = 0; c < 4; c++) halves[y * rowHalves + x * 4 + c] = y * 1000 + x * 4 + c;
    }
  }
  // Padding bytes: poison, so a runner that returns them is caught.
  for (let y = 0; y < size.height; y++) {
    for (let h = size.width * 4; h < rowHalves; h++) halves[y * rowHalves + h] = 0xdead;
  }
};

const rgba = (width: number, height: number) => Float32Array.from({ length: width * height * 4 }, (_, i) => i / 7);

describe('rgba16 store runner: the shader', () => {
  it('stores a storage buffer into an rgba16float write-only storage texture with 16 x 16 workgroups', () => {
    expect(RGBA16_STORE_WGSL).toContain('texture_storage_2d<rgba16float, write>');
    expect(RGBA16_STORE_WGSL).toContain('@workgroup_size(16, 16)');
    expect(RGBA16_STORE_WGSL).toContain('var<storage, read> src: array<f32>');
    expect(RGBA16_STORE_WGSL).toContain('var<uniform> dims: Dims');
    expect(RGBA16_STORE_WGSL).toContain('if (id.x >= dims.width || id.y >= dims.height)');
    expect(RGBA16_STORE_WGSL).toContain('let i = (id.y * dims.width + id.x) * 4u;');
  });
});

describe('rgba16 store runner: compilation', () => {
  it('counts only error messages from the shader module', async () => {
    const device = createFakeDevice({
      messages: [
        { type: 'error', message: 'a' },
        { type: 'warning', message: 'b' },
        { type: 'error', message: 'c' },
        { type: 'info', message: 'd' },
      ],
    });
    const runner = await createRgba16StoreRunner(device);
    expect(runner.compilationErrors).toBe(2);
    expect(device.trace.shaderCodes).toEqual([RGBA16_STORE_WGSL]);
    expect(device.trace.pipelines).toEqual([{ entryPoint: 'main' }]);
  });

  it('reports no errors for a clean module', async () => {
    expect((await createRgba16StoreRunner(createFakeDevice())).compilationErrors).toBe(0);
  });
});

describe('rgba16 store runner: run', () => {
  const setup = async (width: number, height: number) => {
    const device: FakeDevice = createFakeDevice({ onTextureToBuffer: markerCopy });
    const runner = await createRgba16StoreRunner(device);
    const input = rgba(width, height);
    const result = await runner.run(input, width, height);
    return { device, input, result };
  };

  it('creates what the stated route needs, with the right sizes, flags and bindings', async () => {
    const { device, input } = await setup(33, 2);
    const [source, dims, readback, staging] = device.trace.buffers as FakeBuffer[];
    expect(source!.size).toBe(33 * 2 * 4 * 4);
    expect(source!.usage).toBe(BUFFER_STORAGE | BUFFER_COPY_DST);
    expect(Array.from(new Float32Array(source!.bytes.buffer))).toEqual(Array.from(input));
    expect(dims!.size).toBe(16);
    expect(dims!.usage).toBe(BUFFER_UNIFORM | BUFFER_COPY_DST);
    expect(Array.from(new Uint32Array(dims!.bytes.buffer))).toEqual([33, 2, 0, 0]);
    // 33 texels * 8 bytes = 264, padded to 512, for 2 rows.
    expect(readback!.size).toBe(1024);
    expect(readback!.usage).toBe(BUFFER_COPY_SRC | BUFFER_COPY_DST);
    expect(staging!.size).toBe(1024);

    expect(device.trace.textures).toHaveLength(1);
    const texture = device.trace.textures[0]!;
    expect(texture.size).toEqual({ width: 33, height: 2 });
    expect(texture.format).toBe('rgba16float');
    expect(texture.usage).toBe(TEXTURE_STORAGE | TEXTURE_COPY_SRC);

    expect(device.trace.dispatches).toHaveLength(1);
    const dispatch = device.trace.dispatches[0]!;
    expect(dispatch.pipeline).toBe('main');
    expect(dispatch.groups).toEqual([3, 1, 1]);
    expect([...dispatch.bindings.keys()].sort()).toEqual([0, 1, 2]);
    expect(dispatch.bindings.get(0)).toBe(source);
    expect(dispatch.bindings.get(1)).toBe(dims);
    expect(dispatch.bindings.get(2)).toBe(texture);
    expect(device.trace.copies).toEqual([
      { kind: 'texture', bytesPerRow: 512 },
      { kind: 'buffer', bytes: 1024 },
    ]);
  });

  it('dispatches one 16 x 16 workgroup per 16 texels on each axis, rounded up', async () => {
    expect((await setup(96, 64)).device.trace.dispatches[0]!.groups).toEqual([6, 4, 1]);
    expect((await setup(17, 16)).device.trace.dispatches[0]!.groups).toEqual([2, 1, 1]);
    expect((await setup(16, 17)).device.trace.dispatches[0]!.groups).toEqual([1, 2, 1]);
    expect((await setup(1, 1)).device.trace.dispatches[0]!.groups).toEqual([1, 1, 1]);
  });

  it('returns every texel in order and none of the row padding', async () => {
    const { result } = await setup(33, 2);
    expect(result).toBeInstanceOf(Uint16Array);
    expect(result).toHaveLength(33 * 2 * 4);
    for (let y = 0; y < 2; y++) {
      for (let x = 0; x < 33; x++) {
        for (let c = 0; c < 4; c++) expect(result[(y * 33 + x) * 4 + c]).toBe(y * 1000 + x * 4 + c);
      }
    }
    expect(result.includes(0xdead)).toBe(false);
  });

  it('needs no padding trimmed for a row that is already aligned: 96 texels of 8 bytes', async () => {
    const { result, device } = await setup(96, 3);
    expect(device.trace.copies[0]).toEqual({ kind: 'texture', bytesPerRow: 768 });
    expect(result).toHaveLength(96 * 3 * 4);
    expect(result[(2 * 96 + 95) * 4 + 3]).toBe(2 * 1000 + 95 * 4 + 3);
  });

  it('destroys every buffer and texture it created, on every run', async () => {
    const device = createFakeDevice({ onTextureToBuffer: markerCopy });
    const runner = await createRgba16StoreRunner(device);
    await runner.run(rgba(8, 8), 8, 8);
    await runner.run(rgba(8, 8), 8, 8);
    expect(device.trace.buffers).toHaveLength(8);
    expect(device.trace.buffers.every((b) => b.destroyed)).toBe(true);
    expect(device.trace.textures).toHaveLength(2);
    expect(device.trace.textures.every((t) => t.destroyed)).toBe(true);
    expect(device.trace.shaderCodes).toHaveLength(1);
  });

  it('rejects a size that does not match the samples, or is not a positive integer, before touching the device', async () => {
    const device = createFakeDevice({ onTextureToBuffer: markerCopy });
    const runner = await createRgba16StoreRunner(device);
    await expect(runner.run(rgba(2, 2), 3, 2)).rejects.toThrow(/do not fill 3 x 2/);
    // Too many samples is as wrong as too few: nothing past the texture may be silently ignored.
    await expect(runner.run(rgba(2, 2), 1, 1)).rejects.toThrow(/do not fill 1 x 1/);
    await expect(runner.run(new Float32Array(0), 0, 0)).rejects.toThrow(/positive integer/);
    await expect(runner.run(rgba(1, 1), 1.5, 1)).rejects.toThrow(/positive integer/);
    await expect(runner.run(rgba(1, 1), -1, 1)).rejects.toThrow(/positive integer/);
    expect(device.trace.buffers).toHaveLength(0);
    expect(device.trace.textures).toHaveLength(0);
  });
});
