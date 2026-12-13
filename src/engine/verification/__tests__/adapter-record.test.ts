import { describe, expect, it } from 'vitest';

import { describeAdapter, judgeAdapter, type AdapterRecord } from '../adapter-record.ts';
import {
  emptyCapabilitySnapshot,
  takeCapabilitySnapshot,
  type SnapshotEnvironment,
} from '../../capability/snapshot.ts';
import { CI_LIKE_ADAPTER, FakeGpu } from '../../capability/__tests__/fake-gpu.ts';
import { availableGpu, makeSnapshot } from '../../capability/__tests__/fixtures.ts';

const snapshotWith = (gpu: ReturnType<typeof availableGpu>) => makeSnapshot({ gpu });

function environment(gpu: FakeGpu | undefined): SnapshotEnvironment {
  return {
    probe: {
      environment: 'window',
      gpu: gpu as unknown as GPU | undefined,
      hardwareConcurrency: 8,
      offscreenCanvas: true,
    },
    deviceMemory: 8,
    crossOriginIsolated: false,
    sharedArrayBuffer: function SharedArrayBuffer() {},
    storage: { estimate: async () => ({ quota: 1, usage: 0 }), getDirectory: async () => ({}) },
    locks: { request: async () => undefined },
    performanceMemory: { jsHeapSizeLimit: 1 },
  };
}

describe('describeAdapter: software or hardware', () => {
  it('calls an adapter the browser labels a fallback software, because of the flag', () => {
    const record = describeAdapter(
      snapshotWith(
        availableGpu({ isFallbackAdapter: true, vendor: 'acme', architecture: 'acme-arch', description: '' })
      )
    );
    expect(record).toMatchObject({
      status: 'available',
      kind: 'software',
      kindBasis: 'fallback-flag',
      isFallbackAdapter: true,
    });
  });

  it('calls the CI adapter software by its name when the browser does not label it: google / swiftshader', () => {
    const record = describeAdapter(
      snapshotWith(
        availableGpu({ isFallbackAdapter: false, vendor: 'google', architecture: 'swiftshader', description: '' })
      )
    );
    expect(record).toMatchObject({
      kind: 'software',
      kindBasis: 'software-name',
      vendor: 'google',
      architecture: 'swiftshader',
    });
  });

  it('recognises each known CPU rasterizer name, in any case, in vendor, architecture or description', () => {
    const named = [
      { architecture: 'SwiftShader' },
      { description: 'llvmpipe (LLVM 15)' },
      { vendor: 'mesa', description: 'lavapipe' },
      { description: 'softpipe' },
      { description: 'Microsoft Basic Render Driver' },
      { architecture: 'WARP' },
    ];
    for (const fixture of named) {
      const record = describeAdapter(
        snapshotWith(
          availableGpu({ isFallbackAdapter: false, vendor: '', architecture: '', description: '', ...fixture })
        )
      );
      expect(record, JSON.stringify(fixture)).toMatchObject({ kind: 'software', kindBasis: 'software-name' });
    }
  });

  it('calls Apple metal-3 and an NVIDIA card hardware, with the honest basis: not labelled software', () => {
    for (const [vendor, architecture] of [
      ['apple', 'metal-3'],
      ['nvidia', 'ampere'],
    ]) {
      const record = describeAdapter(
        snapshotWith(availableGpu({ isFallbackAdapter: false, vendor, architecture, description: '' }))
      );
      expect(record).toMatchObject({
        status: 'available',
        kind: 'hardware',
        kindBasis: 'not-labelled-software',
        isFallbackAdapter: false,
      });
    }
  });

  it('treats a browser that gives no fallback label as hardware unless the name says otherwise', () => {
    const record = describeAdapter(
      snapshotWith(availableGpu({ isFallbackAdapter: null, vendor: 'apple', architecture: 'metal-3' }))
    );
    expect(record).toMatchObject({ kind: 'hardware', isFallbackAdapter: null });
  });

  it('records the adapter facts a run is read against: features, shader-f16, limits', () => {
    const software = describeAdapter(
      snapshotWith(
        availableGpu({
          isFallbackAdapter: true,
          adapterFeatures: ['timestamp-query', 'subgroups', 'float32-filterable'],
          limits: { adapterLimits: { maxTextureDimension2D: 8192, maxComputeWorkgroupStorageSize: 32768 } },
        })
      )
    );
    expect(software).toMatchObject({
      features: ['float32-filterable', 'subgroups', 'timestamp-query'],
      shaderF16: false,
      maxTextureDimension2D: 8192,
      maxComputeWorkgroupStorageSize: 32768,
    });
    const f16 = describeAdapter(snapshotWith(availableGpu({ adapterFeatures: ['shader-f16', 'subgroups'] })));
    expect(f16).toMatchObject({ shaderF16: true });
  });

  it('gives null limits when the snapshot has none', () => {
    const record = describeAdapter(snapshotWith(availableGpu({ limits: null })));
    expect(record).toMatchObject({ maxTextureDimension2D: null, maxComputeWorkgroupStorageSize: null });
  });
});

describe('describeAdapter: no adapter', () => {
  it('names the snapshot status that explains it', () => {
    for (const status of ['absent', 'no-adapter', 'device-failed', 'unknown'] as const) {
      expect(describeAdapter(makeSnapshot({ gpu: { status } }))).toEqual({ status: 'none', reason: status });
    }
  });

  it('says no-snapshot for a missing snapshot, and never throws', () => {
    expect(describeAdapter(null)).toEqual({ status: 'none', reason: 'no-snapshot' });
    expect(describeAdapter(undefined)).toEqual({ status: 'none', reason: 'no-snapshot' });
    expect(describeAdapter({} as never)).toEqual({ status: 'none', reason: 'no-snapshot' });
    expect(describeAdapter(emptyCapabilitySnapshot())).toEqual({ status: 'none', reason: 'unknown' });
  });
});

describe('describeAdapter on a snapshot taken through src/engine/capability', () => {
  it('reads the CI-like fake adapter: not software, no shader-f16, the offered limits', async () => {
    const snapshot = await takeCapabilitySnapshot(environment(new FakeGpu(CI_LIKE_ADAPTER)));
    expect(describeAdapter(snapshot)).toMatchObject({
      status: 'available',
      kind: 'hardware',
      vendor: 'ci-vendor',
      features: ['float32-filterable', 'subgroups', 'timestamp-query'],
      shaderF16: false,
      maxTextureDimension2D: 16384,
      maxComputeWorkgroupStorageSize: 32768,
    });
  });

  it('reads a fake SwiftShader fallback as software', async () => {
    const gpu = new FakeGpu({
      ...CI_LIKE_ADAPTER,
      isFallbackAdapter: true,
      info: { vendor: 'google', architecture: 'swiftshader', description: '' },
    });
    expect(describeAdapter(await takeCapabilitySnapshot(environment(gpu)))).toMatchObject({
      kind: 'software',
      kindBasis: 'fallback-flag',
    });
  });

  it('reads a GPU with no adapter and one whose device cannot be made as no adapter', async () => {
    expect(describeAdapter(await takeCapabilitySnapshot(environment(new FakeGpu({ noAdapter: true }))))).toEqual({
      status: 'none',
      reason: 'no-adapter',
    });
    expect(describeAdapter(await takeCapabilitySnapshot(environment(undefined)))).toEqual({
      status: 'none',
      reason: 'absent',
    });
    expect(
      describeAdapter(
        await takeCapabilitySnapshot(environment(new FakeGpu({ ...CI_LIKE_ADAPTER, rejectRequestDevice: true })))
      )
    ).toEqual({ status: 'none', reason: 'device-failed' });
  });
});

describe('judgeAdapter', () => {
  const hardware = describeAdapter(
    snapshotWith(availableGpu({ isFallbackAdapter: false, vendor: 'apple', architecture: 'metal-3' }))
  );
  const software = describeAdapter(
    snapshotWith(availableGpu({ isFallbackAdapter: true, vendor: 'google', architecture: 'swiftshader' }))
  );
  const none: AdapterRecord = { status: 'none', reason: 'no-adapter' };

  it('FAILS a strict run with no adapter, whatever the profile, and says WebGL2 working does not count', () => {
    for (const profile of ['auto', 'software'] as const) {
      const verdict = judgeAdapter(none, { profile, strict: true });
      expect(verdict.verdict).toBe('fail');
      expect(verdict.detail).toContain('no-adapter');
      expect(verdict.detail).toContain('WebGL2');
    }
  });

  it('SKIPS a non-strict run with no adapter, recording why', () => {
    const verdict = judgeAdapter(none, { profile: 'auto', strict: false });
    expect(verdict).toEqual({ verdict: 'skip', detail: 'no usable WebGPU adapter (no-adapter)' });
  });

  it('passes software under auto and under software, and hardware under auto', () => {
    expect(judgeAdapter(software, { profile: 'auto', strict: true }).verdict).toBe('pass');
    expect(judgeAdapter(software, { profile: 'software', strict: true }).verdict).toBe('pass');
    const onHardware = judgeAdapter(hardware, { profile: 'auto', strict: true });
    expect(onHardware.verdict).toBe('pass');
    expect(onHardware.detail).toBe('apple / metal-3 (hardware)');
  });

  it('FAILS the software profile when the adapter is hardware: the flags did not take effect', () => {
    const verdict = judgeAdapter(hardware, { profile: 'software', strict: true });
    expect(verdict.verdict).toBe('fail');
    expect(verdict.detail).toContain('profile software');
    expect(verdict.detail).toContain('apple / metal-3 (hardware)');
    // And the same under a non-strict policy: a mislabelled run is never quietly accepted.
    expect(judgeAdapter(hardware, { profile: 'software', strict: false }).verdict).toBe('fail');
  });

  describe('the webgl2 profile asks for NO adapter', () => {
    it('passes a run whose adapter is absent or answered null, strict or not, and says it is what the profile requires', () => {
      for (const reason of ['no-adapter', 'absent']) {
        for (const strict of [true, false]) {
          const verdict = judgeAdapter({ status: 'none', reason }, { profile: 'webgl2', strict });
          expect(verdict.verdict, `${reason} strict=${strict}`).toBe('pass');
          expect(verdict.detail).toContain(reason);
          expect(verdict.detail).toContain('webgl2 profile requires');
        }
      }
    });

    it('FAILS a run that has a WebGPU adapter, hardware or software: the flags did not take effect', () => {
      for (const adapter of [hardware, software]) {
        for (const strict of [true, false]) {
          const verdict = judgeAdapter(adapter, { profile: 'webgl2', strict });
          expect(verdict.verdict).toBe('fail');
          expect(verdict.detail).toContain('profile webgl2');
          expect(verdict.detail).toContain('did not take effect');
        }
      }
      expect(judgeAdapter(hardware, { profile: 'webgl2', strict: true }).detail).toContain('apple / metal-3, hardware');
      expect(judgeAdapter(software, { profile: 'webgl2', strict: true }).detail).toContain(
        'google / swiftshader, software'
      );
    });

    it('FAILS a probe that did not finish: device-failed, unknown and no-snapshot do not show WebGPU is off', () => {
      for (const reason of ['device-failed', 'unknown', 'no-snapshot', 'not-probed', '']) {
        const verdict = judgeAdapter({ status: 'none', reason }, { profile: 'webgl2', strict: true });
        expect(verdict.verdict, reason).toBe('fail');
        expect(verdict.detail).toContain('failed probe');
      }
    });

    it('does not change what the other profiles decide about the same record', () => {
      expect(judgeAdapter(none, { profile: 'auto', strict: true }).verdict).toBe('fail');
      expect(judgeAdapter(none, { profile: 'software', strict: true }).verdict).toBe('fail');
      expect(judgeAdapter(none, { profile: 'auto', strict: false }).verdict).toBe('skip');
      expect(judgeAdapter(hardware, { profile: 'auto', strict: true }).verdict).toBe('pass');
    });
  });

  it('names an adapter with no vendor or architecture without printing "undefined"', () => {
    const blank = describeAdapter(
      snapshotWith(availableGpu({ isFallbackAdapter: false, vendor: '', architecture: '', description: '' }))
    );
    expect(judgeAdapter(blank, { profile: 'auto', strict: true }).detail).toBe(
      'unknown vendor / unknown architecture (hardware)'
    );
  });
});
