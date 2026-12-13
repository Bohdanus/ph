import { describe, expect, it } from 'vitest';

import {
  GPU_HARNESS_ENV,
  GPU_PROFILE_ENV,
  GPU_PROFILES,
  gpuLaunchArgs,
  isStrictHarness,
  profileRequiresNoAdapter,
  resolveGpuProfile,
  SOFTWARE_ADAPTER_ARGS,
  WEBGL2_ONLY_ARGS,
} from '../launch-profile.ts';

describe('resolveGpuProfile', () => {
  it('treats an unset or empty variable as auto', () => {
    expect(resolveGpuProfile(undefined)).toEqual({ ok: true, profile: 'auto' });
    expect(resolveGpuProfile(null)).toEqual({ ok: true, profile: 'auto' });
    expect(resolveGpuProfile('')).toEqual({ ok: true, profile: 'auto' });
  });

  it('accepts exactly the three profiles', () => {
    expect(GPU_PROFILES).toEqual(['auto', 'software', 'webgl2']);
    expect(resolveGpuProfile('auto')).toEqual({ ok: true, profile: 'auto' });
    expect(resolveGpuProfile('software')).toEqual({ ok: true, profile: 'software' });
    expect(resolveGpuProfile('webgl2')).toEqual({ ok: true, profile: 'webgl2' });
  });

  it('refuses a typo or another case instead of falling back to auto, and names what it was given', () => {
    for (const bad of [
      'sofware',
      'Software',
      'SOFTWARE',
      ' software',
      'software ',
      'hardware',
      'swiftshader',
      '1',
      'WebGL2',
      'webgl',
      'webgl2 ',
      'webgl-2',
    ]) {
      const choice = resolveGpuProfile(bad);
      expect(choice.ok, bad).toBe(false);
      if (!choice.ok) {
        expect(choice.reason).toContain(JSON.stringify(bad));
        expect(choice.reason).toContain(GPU_PROFILE_ENV);
        expect(choice.reason).toContain('auto, software, webgl2');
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

  it('webgl2 is the software profile minus both WebGPU switches: software WebGL2 and no adapter', () => {
    expect(gpuLaunchArgs('webgl2')).toEqual(['--enable-unsafe-swiftshader', '--use-angle=swiftshader']);
    // Every switch of the webgl2 profile is one the software profile also uses, so the WebGL2 half is the same.
    for (const arg of WEBGL2_ONLY_ARGS) expect(SOFTWARE_ADAPTER_ARGS).toContain(arg);
  });

  it('webgl2 carries nothing that enables a WebGPU adapter, and does not touch the --disable-features list', () => {
    // Measured on Chrome 158: adding --enable-unsafe-webgpu brings the SwiftShader adapter back, and
    // --use-webgpu-adapter names one. A --disable-features= switch would also replace Playwright's own list.
    for (const arg of gpuLaunchArgs('webgl2')) {
      expect(arg, arg).not.toMatch(/webgpu/i);
      expect(arg, arg).not.toMatch(/^--(disable|enable)-features/);
    }
    // The software profile is the one that DOES carry them, so the assertion above is not vacuous.
    expect(SOFTWARE_ADAPTER_ARGS.filter((arg) => /webgpu/i.test(arg))).toEqual([
      '--enable-unsafe-webgpu',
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
    const webgl2 = gpuLaunchArgs('webgl2');
    webgl2.push('--bogus');
    webgl2[0] = '--changed';
    expect(gpuLaunchArgs('webgl2')).toEqual([...WEBGL2_ONLY_ARGS]);
  });

  it('every flag is a double-dash switch and none repeats', () => {
    for (const list of [SOFTWARE_ADAPTER_ARGS, WEBGL2_ONLY_ARGS]) {
      for (const arg of list) expect(arg.startsWith('--')).toBe(true);
      expect(new Set(list).size).toBe(list.length);
    }
  });
});

describe('profileRequiresNoAdapter', () => {
  it('is true for webgl2 only: it is the one profile whose purpose is to have no WebGPU adapter', () => {
    expect(profileRequiresNoAdapter('webgl2')).toBe(true);
    expect(profileRequiresNoAdapter('auto')).toBe(false);
    expect(profileRequiresNoAdapter('software')).toBe(false);
    // Covers every known profile, so a fourth one cannot be added without deciding this.
    expect(GPU_PROFILES.filter(profileRequiresNoAdapter)).toEqual(['webgl2']);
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
