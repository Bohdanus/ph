import { describe, expect, it } from 'vitest';

import {
  GPU_HARNESS_ENV,
  GPU_PROFILE_ENV,
  GPU_PROFILES,
  gpuLaunchArgs,
  isStrictHarness,
  resolveGpuProfile,
  SOFTWARE_ADAPTER_ARGS,
} from '../launch-profile.ts';

describe('resolveGpuProfile', () => {
  it('treats an unset or empty variable as auto', () => {
    expect(resolveGpuProfile(undefined)).toEqual({ ok: true, profile: 'auto' });
    expect(resolveGpuProfile(null)).toEqual({ ok: true, profile: 'auto' });
    expect(resolveGpuProfile('')).toEqual({ ok: true, profile: 'auto' });
  });

  it('accepts exactly the two profiles', () => {
    expect(GPU_PROFILES).toEqual(['auto', 'software']);
    expect(resolveGpuProfile('auto')).toEqual({ ok: true, profile: 'auto' });
    expect(resolveGpuProfile('software')).toEqual({ ok: true, profile: 'software' });
  });

  it('refuses a typo or another case instead of falling back to auto, and names what it was given', () => {
    for (const bad of ['sofware', 'Software', 'SOFTWARE', ' software', 'software ', 'hardware', 'swiftshader', '1']) {
      const choice = resolveGpuProfile(bad);
      expect(choice.ok, bad).toBe(false);
      if (!choice.ok) {
        expect(choice.reason).toContain(JSON.stringify(bad));
        expect(choice.reason).toContain(GPU_PROFILE_ENV);
        expect(choice.reason).toContain('auto, software');
      }
    }
  });

  it('refuses a value that is not a string, and never throws', () => {
    for (const bad of [0, 1, true, false, {}, [], Symbol.iterator]) {
      expect(() => resolveGpuProfile(bad)).not.toThrow();
      expect(resolveGpuProfile(bad).ok).toBe(false);
    }
  });
});

describe('gpuLaunchArgs', () => {
  it('adds nothing for auto: the browser is launched as the shared configuration launches it', () => {
    expect(gpuLaunchArgs('auto')).toEqual([]);
  });

  it('forces the software adapter for WebGPU and WebGL2 with the four flags the measurement used', () => {
    expect(gpuLaunchArgs('software')).toEqual([
      '--enable-unsafe-webgpu',
      '--enable-unsafe-swiftshader',
      '--use-angle=swiftshader',
      '--use-webgpu-adapter=swiftshader',
    ]);
  });

  it('returns a fresh array: changing it cannot change the next profile', () => {
    const first = gpuLaunchArgs('software');
    first.push('--bogus');
    first[0] = '--changed';
    expect(gpuLaunchArgs('software')).toEqual([...SOFTWARE_ADAPTER_ARGS]);
    expect(gpuLaunchArgs('software')).not.toContain('--bogus');
    const none = gpuLaunchArgs('auto');
    none.push('--x');
    expect(gpuLaunchArgs('auto')).toEqual([]);
  });

  it('every flag is a double-dash switch and none repeats', () => {
    for (const arg of SOFTWARE_ADAPTER_ARGS) expect(arg.startsWith('--')).toBe(true);
    expect(new Set(SOFTWARE_ADAPTER_ARGS).size).toBe(SOFTWARE_ADAPTER_ARGS.length);
  });
});

describe('isStrictHarness', () => {
  it('is true only for the exact value "strict"', () => {
    expect(GPU_HARNESS_ENV).toBe('PH_GPU_HARNESS');
    expect(isStrictHarness('strict')).toBe(true);
    for (const other of [undefined, null, '', 'Strict', 'STRICT', '1', 'true', true, 1, 'strict ']) {
      expect(isStrictHarness(other), String(other)).toBe(false);
    }
  });
});
