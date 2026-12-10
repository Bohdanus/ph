import { describe, expect, it } from 'vitest';

import { applyTileOperationOracle, runTileOperation } from '../cpu/tile-ops';
import {
  chooseExecutionPath,
  parseCapabilityReport,
  PROBED_STORAGE_FORMATS,
  probeCapabilities,
  type ProbeEnvironment,
} from '../capabilities';
import { parseWorkerRequest, parseWorkerResponse, WorkerProtocolError } from '../../contracts/worker-protocol';

const ID = { sessionId: 's', documentId: 'd', generation: 1 };

function ramp(width: number, height: number): Float32Array {
  const p = new Float32Array(width * height * 4);
  for (let i = 0; i < p.length; i++) p[i] = (i % 17) / 8 - 0.5;
  return p;
}

describe('CPU tile operations', () => {
  it.each([1, 2, 3, 7, 64])('banded run matches the oracle with %i rows per band', async (bandRows) => {
    const input = { width: 5, height: 9, pixels: ramp(5, 9) };
    for (const op of [{ kind: 'invert-rgb' as const }, { kind: 'gain-rgb' as const, gain: -2.5 }]) {
      const outcome = await runTileOperation(op, input, { bandRows });
      expect(outcome.status).toBe('done');
      if (outcome.status === 'done') {
        expect(Array.from(outcome.output.pixels)).toEqual(Array.from(applyTileOperationOracle(op, input).pixels));
      }
    }
  });

  it('copies alpha through untouched and leaves the input unchanged', async () => {
    const input = { width: 2, height: 1, pixels: new Float32Array([0.2, 0.4, 0.6, 0.3, 1.5, -0.25, 0, 0]) };
    const outcome = await runTileOperation({ kind: 'invert-rgb' }, input);
    expect(outcome.status).toBe('done');
    if (outcome.status !== 'done') return;
    expect(Array.from(outcome.output.pixels)).toEqual(
      [1 - Math.fround(0.2), 1 - Math.fround(0.4), 1 - Math.fround(0.6), Math.fround(0.3), -0.5, 1.25, 1, 0].map(
        Math.fround
      )
    );
    expect(Array.from(input.pixels)).toEqual(Array.from(new Float32Array([0.2, 0.4, 0.6, 0.3, 1.5, -0.25, 0, 0])));
  });

  it('stops at a checkpoint that answers false', async () => {
    const seen: number[] = [];
    const outcome = await runTileOperation(
      { kind: 'invert-rgb' },
      { width: 1, height: 10, pixels: ramp(1, 10) },
      { bandRows: 3, checkpoint: (rows) => (seen.push(rows), rows < 6) }
    );
    expect(outcome).toEqual({ status: 'cancelled' });
    expect(seen).toEqual([3, 6]);
  });

  it('refuses overflow to infinity and NaN input', async () => {
    const big = { width: 1, height: 1, pixels: new Float32Array([3e38, 0, 0, 1]) };
    expect(await runTileOperation({ kind: 'gain-rgb', gain: 10 }, big)).toEqual({ status: 'non-finite', index: 0 });
    const nan = { width: 1, height: 1, pixels: new Float32Array([0, 0, 0, Number.NaN]) };
    expect(await runTileOperation({ kind: 'invert-rgb' }, nan)).toEqual({ status: 'non-finite', index: 3 });
  });
});

describe('worker protocol parsing', () => {
  const execute = {
    ...ID,
    type: 'execute',
    operationId: 'op',
    algorithmVersion: 1,
    operation: { kind: 'gain-rgb', gain: 2 },
    input: { width: 1, height: 1, pixels: new Float32Array(4) },
  };

  it('keeps only known fields', () => {
    const parsed = parseWorkerRequest({ ...execute, extra: 1, operation: { ...execute.operation, junk: true } });
    expect(parsed).toEqual(execute);
    expect('extra' in parsed).toBe(false);
  });

  it.each([
    ['missing session', { ...execute, sessionId: '' }],
    ['zero generation', { ...execute, generation: 0 }],
    ['fractional generation', { ...execute, generation: 1.5 }],
    ['unknown type', { ...execute, type: 'paint' }],
    ['unknown operation', { ...execute, operation: { kind: 'blur' } }],
    ['infinite gain', { ...execute, operation: { kind: 'gain-rgb', gain: Infinity } }],
    ['wrong pixel count', { ...execute, input: { width: 2, height: 1, pixels: new Float32Array(4) } }],
    ['plain array pixels', { ...execute, input: { width: 1, height: 1, pixels: [0, 0, 0, 0] } }],
    ['oversized tile', { ...execute, input: { width: 4097, height: 1, pixels: new Float32Array(4097 * 4) } }],
  ])('rejects %s', (_name, value) => {
    expect(() => parseWorkerRequest(value)).toThrow(WorkerProtocolError);
  });

  it('rejects a tile whose buffer was transferred away (detached)', () => {
    const pixels = new Float32Array(4);
    structuredClone(pixels.buffer, { transfer: [pixels.buffer] });
    expect(pixels.length).toBe(0);
    expect(() => parseWorkerRequest({ ...execute, input: { width: 1, height: 1, pixels } })).toThrow(
      /width x height x 4/
    );
  });

  it('validates responses, including progress bounds and error codes', () => {
    expect(() =>
      parseWorkerResponse({ ...ID, type: 'progress', operationId: 'o', completedRows: 3, totalRows: 2 })
    ).toThrow();
    expect(() => parseWorkerResponse({ ...ID, type: 'error', operationId: null, code: 'oops', message: '' })).toThrow();
    expect(
      parseWorkerResponse({ ...ID, type: 'error', operationId: null, code: 'internal', message: 'm' })
    ).toMatchObject({
      code: 'internal',
    });
  });
});

/** A WebGPU double whose layout validation follows the 9 Dec SwiftShader matrix (PEWORK-212). */
function fakeGpu(options: { adapter?: boolean; deviceFails?: boolean; features?: string[]; fallback?: boolean } = {}) {
  const readWrite = new Set(['r32float', 'r32uint']);
  const writeOnly = new Set(['rgba8unorm', 'rgba16float', 'rgba32float', 'r32float', 'r32uint']);
  let destroyed = 0;
  let requested: string[] = [];
  const gpu = {
    async requestAdapter() {
      if (options.adapter === false) return null;
      return {
        features: new Set(options.features ?? []),
        isFallbackAdapter: options.fallback,
        info: { vendor: 'google', architecture: 'swiftshader', description: '' },
        async requestDevice(desc: { requiredFeatures: string[] }) {
          if (options.deviceFails) throw new Error('device lost at birth');
          requested = desc.requiredFeatures;
          let scopeError: object | null = null;
          return {
            features: new Set(desc.requiredFeatures),
            limits: {
              maxTextureDimension2D: 8192,
              maxStorageBufferBindingSize: 134217728,
              maxBufferSize: 268435456,
              maxComputeWorkgroupStorageSize: 16384,
              maxStorageTexturesPerShaderStage: 4,
            },
            pushErrorScope() {
              scopeError = null;
            },
            async popErrorScope() {
              return scopeError;
            },
            createBindGroupLayout(layout: { entries: { storageTexture: { access: string; format: string } }[] }) {
              const { access, format } = layout.entries[0].storageTexture;
              if (format === 'r8unorm') throw new TypeError('unknown enum'); // an enum value the browser lacks
              const ok = access === 'read-write' ? readWrite.has(format) : writeOnly.has(format);
              if (!ok) scopeError = { message: `${format} does not support ${access}` };
              return {};
            },
            destroy() {
              destroyed++;
            },
          };
        },
      };
    },
  };
  return { gpu: gpu as unknown as GPU, destroyed: () => destroyed, requested: () => requested };
}

const env = (gpu: GPU | undefined): ProbeEnvironment => ({
  environment: 'worker',
  gpu,
  hardwareConcurrency: 8,
  offscreenCanvas: true,
});

describe('capability probe', () => {
  it('reports absence, no adapter and device failure without throwing', async () => {
    expect((await probeCapabilities(env(undefined))).webgpu).toEqual({ status: 'absent' });
    expect((await probeCapabilities(env(fakeGpu({ adapter: false }).gpu))).webgpu).toEqual({ status: 'no-adapter' });
    expect((await probeCapabilities(env(fakeGpu({ deviceFails: true }).gpu))).webgpu).toEqual({
      status: 'device-failed',
      message: 'device lost at birth',
    });
  });

  it('records storage layout validation per format and access, and destroys the device', async () => {
    const fake = fakeGpu({ features: ['texture-formats-tier1', 'timestamp-query'], fallback: false });
    const report = await probeCapabilities(env(fake.gpu));
    expect(report.webgpu.status).toBe('available');
    if (report.webgpu.status !== 'available') return;
    expect(Object.keys(report.webgpu.layoutValidates).sort()).toEqual([...PROBED_STORAGE_FORMATS].sort());
    expect(report.webgpu.layoutValidates.rgba16float).toEqual({ writeOnly: true, readWrite: false });
    expect(report.webgpu.layoutValidates.r32float).toEqual({ writeOnly: true, readWrite: true });
    expect(report.webgpu.layoutValidates.r16float).toEqual({ writeOnly: false, readWrite: false });
    expect(report.webgpu.layoutValidates.r8unorm).toEqual({ writeOnly: false, readWrite: false });
    // Only offered features that matter are requested; others are listed but not enabled.
    expect(fake.requested()).toEqual(['texture-formats-tier1']);
    expect(report.webgpu.adapterFeatures).toEqual(['texture-formats-tier1', 'timestamp-query']);
    expect(report.webgpu.enabledFeatures).toEqual(['texture-formats-tier1']);
    expect(report.webgpu.isFallbackAdapter).toBe(false);
    expect(fake.destroyed()).toBe(1);
  });

  it('a real probe result passes parseCapabilityReport, and one missing a format does not', async () => {
    const report = await probeCapabilities(env(fakeGpu().gpu));
    expect(parseCapabilityReport(JSON.parse(JSON.stringify(report)))).toEqual(report);
    const broken = JSON.parse(JSON.stringify(report));
    delete broken.webgpu.layoutValidates.r16float;
    expect(() => parseCapabilityReport(broken)).toThrow(/r16float/);
  });

  it('leaves isFallbackAdapter null when the browser does not say', async () => {
    const report = await probeCapabilities(env(fakeGpu().gpu));
    expect(report.webgpu.status === 'available' && report.webgpu.isFallbackAdapter).toBeNull();
  });

  it('parseCapabilityReport rejects unknown shapes', () => {
    expect(() => parseCapabilityReport(null)).toThrow();
    expect(() => parseCapabilityReport({ version: 1, environment: 'gpu', webgpu: { status: 'absent' } })).toThrow();
    expect(() => parseCapabilityReport({ version: 1, environment: 'worker', webgpu: { status: 'maybe' } })).toThrow();
    expect(() => parseCapabilityReport({ version: 1, environment: 'worker', webgpu: { status: 'available' } })).toThrow(
      /missing adapter/
    );
  });
});

describe('execution path choice', () => {
  it('refuses without a worker, whatever the GPU offers', () => {
    expect(chooseExecutionPath({ workerReady: false, report: null, format: 'rgba16f' }).path).toBe('refuse');
  });

  it.each(['rgba8-unorm', 'rgba16-unorm', 'rgba16f', 'rgba32f'] as const)(
    'runs %s on the worker CPU with or without WebGPU',
    async (format) => {
      for (const gpu of [undefined, fakeGpu().gpu]) {
        const report = await probeCapabilities(env(gpu));
        expect(chooseExecutionPath({ workerReady: true, report, format }).path).toBe('worker-cpu');
      }
    }
  );
});
