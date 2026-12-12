import { describe, expect, it } from 'vitest';

import { HALO, SEAM_CANVAS_HEIGHT, SEAM_CANVAS_WIDTH } from '../chart-seam-torture.ts';
import { BUFFER_COPY_DST, BUFFER_COPY_SRC, BUFFER_STORAGE, BUFFER_UNIFORM } from '../gpu-common.ts';
import { createGpuSeamRunner, SEAM_TILE_COUNT, SEAM_WGSL, SEAM_WORKING_SIZE } from '../gpu-seam.ts';
import { createFakeDevice, type FakeBuffer } from './fake-gpu-device.ts';

const PIXELS = SEAM_CANVAS_WIDTH * SEAM_CANVAS_HEIGHT;

/** The GPU's part: the column pass writes a recognisable value into every output pixel. */
const writeMarkers = (dispatch: { pipeline: string; bindings: Map<number, unknown> }) => {
  if (dispatch.pipeline !== 'cols_pass') return;
  const out = dispatch.bindings.get(4) as FakeBuffer;
  const view = new Float32Array(out.bytes.buffer);
  for (let i = 0; i < view.length; i++) view[i] = i / 8;
};

const source = () => Float32Array.from({ length: PIXELS }, (_, i) => (i % 97) / 97);

describe('gpu seam: geometry', () => {
  it('has 12 tiles of 256 on a 1024 x 768 canvas and a 272-pixel working buffer: tile plus 8 on each side', () => {
    expect(SEAM_TILE_COUNT).toBe(12);
    expect(SEAM_WORKING_SIZE).toBe(272);
    expect(HALO).toBe(8);
  });
});

describe('gpu seam: the shader', () => {
  it('states the chart geometry as constants: canvas, tiles, halo, working size, kernel, selection', () => {
    for (const line of [
      'const W: i32 = 1024;',
      'const H: i32 = 768;',
      'const TILE: i32 = 256;',
      'const TILES_X: i32 = 4;',
      'const PAD: i32 = 8;',
      'const PW: i32 = 272;',
      'const KR: i32 = 8;',
      'const KN: i32 = 17;',
      'const SEL_X0: i32 = 61;',
      'const SEL_X1: i32 = 834;',
      'const SEL_Y0: i32 = 53;',
      'const SEL_Y1: i32 = 572;',
    ]) {
      expect(SEAM_WGSL).toContain(line);
    }
  });

  it('has the two entry points with 16 x 16 workgroups, and the bindings each uses', () => {
    expect(SEAM_WGSL).toContain('fn rows_pass(');
    expect(SEAM_WGSL).toContain('fn cols_pass(');
    expect(SEAM_WGSL.match(/@workgroup_size\(16, 16, 1\)/g)).toHaveLength(2);
    for (const binding of [0, 1, 2, 3, 4]) expect(SEAM_WGSL).toContain(`@binding(${binding})`);
    expect(SEAM_WGSL).toContain('var<uniform> params: Params');
    expect(SEAM_WGSL).toContain('let cx = clamp(tx0 - PAD + wi, tx0 - h, tx0 + TILE - 1 + h);');
    expect(SEAM_WGSL).toContain('let cy = clamp(ty0 - PAD + wj, ty0 - h, ty0 + TILE - 1 + h);');
  });
});

describe('gpu seam: compilation', () => {
  it('counts error messages and builds both pipelines from one module', async () => {
    const device = createFakeDevice({
      messages: [
        { type: 'error', message: 'x' },
        { type: 'warning', message: 'y' },
      ],
    });
    const runner = await createGpuSeamRunner(device);
    expect(runner.compilationErrors).toBe(1);
    expect(device.trace.shaderCodes).toEqual([SEAM_WGSL]);
    expect(device.trace.pipelines.map((p) => p.entryPoint).sort()).toEqual(['cols_pass', 'rows_pass']);
  });
});

describe('gpu seam: run', () => {
  const run = async (halo: number, input = source()) => {
    const device = createFakeDevice({ onDispatch: writeMarkers });
    const runner = await createGpuSeamRunner(device);
    const result = await runner.run(input, halo);
    return { device, input, result };
  };

  it('creates the buffers of the stated sizes and flags, in order', async () => {
    const { device } = await run(8);
    const [src, kernel, params, rows, out, staging] = device.trace.buffers as FakeBuffer[];
    expect(src!.size).toBe(PIXELS * 4);
    expect(src!.usage).toBe(BUFFER_STORAGE | BUFFER_COPY_DST);
    expect(kernel!.size).toBe(17 * 4);
    expect(kernel!.usage).toBe(BUFFER_STORAGE | BUFFER_COPY_DST);
    expect(params!.size).toBe(16);
    expect(params!.usage).toBe(BUFFER_UNIFORM | BUFFER_COPY_DST);
    // 12 tiles of 272 x 272 float32.
    expect(rows!.size).toBe(12 * 272 * 272 * 4);
    expect(rows!.usage).toBe(BUFFER_STORAGE);
    expect(out!.size).toBe(PIXELS * 4);
    expect(out!.usage).toBe(BUFFER_STORAGE | BUFFER_COPY_SRC);
    expect(staging!.size).toBe(PIXELS * 4);
  });

  it('uploads the source, the exact binomial weights C(16, k) / 65536 and the halo', async () => {
    const input = source();
    const { device } = await run(5, input);
    const [src, kernel, params] = device.trace.buffers as FakeBuffer[];
    expect(new Float32Array(src!.bytes.buffer)).toEqual(input);
    const weights = Array.from(new Float32Array(kernel!.bytes.buffer));
    const choose = [1, 16, 120, 560, 1820, 4368, 8008, 11440, 12870, 11440, 8008, 4368, 1820, 560, 120, 16, 1];
    expect(weights).toEqual(choose.map((c) => c / 65536));
    expect(weights.reduce((a, b) => a + b, 0)).toBe(1);
    expect(Array.from(new Int32Array(params!.bytes.buffer))).toEqual([5, 0, 0, 0]);
  });

  it('dispatches the row pass over every tile, then the column pass over the canvas, binding what each uses', async () => {
    const { device } = await run(8);
    const [rowsPass, colsPass] = device.trace.dispatches;
    expect(device.trace.dispatches).toHaveLength(2);
    expect(rowsPass!.pipeline).toBe('rows_pass');
    // 272 / 16 = 17 groups a side, 12 tiles in z.
    expect(rowsPass!.groups).toEqual([17, 17, 12]);
    expect([...rowsPass!.bindings.keys()].sort()).toEqual([0, 1, 2, 3]);
    expect(colsPass!.pipeline).toBe('cols_pass');
    expect(colsPass!.groups).toEqual([64, 48, 1]);
    expect([...colsPass!.bindings.keys()].sort()).toEqual([0, 1, 2, 4]);
    const [src, kernel, params, rows, out] = device.trace.buffers;
    expect(rowsPass!.bindings.get(0)).toBe(src);
    expect(rowsPass!.bindings.get(1)).toBe(kernel);
    expect(rowsPass!.bindings.get(2)).toBe(rows);
    expect(rowsPass!.bindings.get(3)).toBe(params);
    expect(colsPass!.bindings.get(2)).toBe(rows);
    expect(colsPass!.bindings.get(4)).toBe(out);
    expect(device.trace.submits).toBe(2);
  });

  it('returns what the column pass wrote, as a 1024 x 768 float32 image', async () => {
    const { result } = await run(8);
    expect(result).toBeInstanceOf(Float32Array);
    expect(result).toHaveLength(PIXELS);
    expect(result[0]).toBe(0);
    expect(result[1000]).toBe(125);
    expect(result[PIXELS - 1]).toBe((PIXELS - 1) / 8);
  });

  it('accepts every halo from 0 to 8 and destroys everything it created', async () => {
    for (const halo of [0, 4, 8]) {
      const { device } = await run(halo);
      expect(device.trace.buffers).toHaveLength(6);
      expect(device.trace.buffers.every((b) => b.destroyed)).toBe(true);
    }
  });

  it('rejects a halo that is not an integer from 0 to 8, and a source of the wrong size, before creating anything', async () => {
    const device = createFakeDevice({ onDispatch: writeMarkers });
    const runner = await createGpuSeamRunner(device);
    for (const bad of [-1, 9, 4.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(runner.run(source(), bad)).rejects.toThrow(/halo/);
    }
    await expect(runner.run(new Float32Array(100), 8)).rejects.toThrow(/not a 1024 x 768 canvas/);
    expect(device.trace.buffers).toHaveLength(0);
    expect(device.trace.dispatches).toHaveLength(0);
  });
});
