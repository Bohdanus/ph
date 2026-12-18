import { describe, expect, it } from 'vitest';

import {
  classifyWebGLRenderer,
  MAX_RENDERER_TEXT,
  parseAngleBackend,
  parseAngleDriver,
  type WebGLRendererInput,
} from '../webgl-renderer-record.ts';

// Real strings, typed by hand from the browsers that produce them (ADR 0005 recorded the M3 one).
const M3 = 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)';
const RTX = 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3080 (0x00002206) Direct3D11 vs_5_0 ps_5_0, D3D11)';
const SWIFTSHADER = 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)';

const live = (renderer: string, vendor = 'Google Inc.', extra: Partial<WebGLRendererInput> = {}) =>
  classifyWebGLRenderer({ available: true, unmasked: true, vendor, renderer, maxTextureSize: 16384, ...extra });

describe('classifyWebGLRenderer: hardware', () => {
  it('calls the ADR 0005 Apple M3 Pro string hardware on ANGLE Metal, with its driver part', () => {
    expect(live(M3, 'Google Inc. (Apple)')).toEqual({
      kind: 'hardware',
      basis: 'not-labelled-software',
      vendor: 'Google Inc. (Apple)',
      renderer: M3,
      unmasked: true,
      angleBackend: 'metal',
      driver: 'Unspecified Version',
      maxTextureSize: 16384,
    });
  });

  it('calls a Windows NVIDIA string hardware on D3D11', () => {
    expect(live(RTX)).toMatchObject({ kind: 'hardware', angleBackend: 'd3d11', driver: 'D3D11' });
  });

  it('calls an unknown, unmasked name hardware, saying only that it is not labelled software', () => {
    expect(live('Acme Raster 9000')).toMatchObject({
      kind: 'hardware',
      basis: 'not-labelled-software',
      angleBackend: null,
      driver: null,
    });
  });
});

describe('classifyWebGLRenderer: software names (each one alone must classify software)', () => {
  // One row per name in the reused WebGPU list and in the WebGL-only list; dropping any name turns its row red.
  const rows: Array<[string, string, string]> = [
    ['SwiftShader (ANGLE on Vulkan)', 'Google Inc. (Google)', SWIFTSHADER],
    ['Google SwiftShader (legacy GL string)', 'Google Inc.', 'Google SwiftShader'],
    ['llvmpipe', 'Mesa', 'llvmpipe (LLVM 15.0.7, 256 bits)'],
    ['ANGLE on llvmpipe', 'Google Inc. (Mesa)', 'ANGLE (Mesa, llvmpipe (LLVM 15.0.7 256 bits), OpenGL 4.5)'],
    ['lavapipe', 'Mesa', 'lavapipe'],
    ['softpipe', 'Mesa', 'softpipe'],
    ['WARP', 'Acme', 'WARP adapter'],
    [
      'Microsoft Basic Render Driver',
      'Google Inc. (Microsoft)',
      'ANGLE (Microsoft, Microsoft Basic Render Driver (0x0000008C) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    ],
    ['the word software', 'Apple', 'Apple Software Renderer'],
    ['the SwiftShader device id alone', 'Acme', 'ANGLE (Acme, Vulkan 1.3.0 (Device (0x0000C0DE)), driver)'],
    ['Subzero alone', 'Acme', 'Subzero JIT'],
    ['Mesa OffScreen', 'Mesa', 'Mesa OffScreen'],
    ['a Microsoft vendor alone', 'Microsoft', 'Some Display Adapter'],
  ];
  for (const [name, vendor, renderer] of rows) {
    it(`software: ${name}`, () => {
      expect(live(renderer, vendor)).toMatchObject({ kind: 'software', basis: 'software-name' });
    });
  }

  it('matches in any case', () => {
    expect(live('SWIFTSHADER')).toMatchObject({ kind: 'software' });
    expect(live('LlVmPiPe')).toMatchObject({ kind: 'software' });
  });

  it('a software name wins even over a masked string', () => {
    expect(live('Google SwiftShader', 'Google Inc.', { unmasked: false })).toMatchObject({ kind: 'software' });
  });

  it('records the ANGLE backend of a software string too', () => {
    expect(live(SWIFTSHADER)).toMatchObject({ angleBackend: 'vulkan', driver: 'SwiftShader driver' });
  });
});

describe('classifyWebGLRenderer: virtual GPUs are not hardware', () => {
  const rows: Array<[string, string]> = [
    ['Apple', 'ANGLE (Apple, ANGLE Metal Renderer: Apple Paravirtual device, Unspecified Version)'],
    ['VMware, Inc.', 'SVGA3D; build: RELEASE'],
    ['Mesa', 'virgl (Intel)'],
    ['Oracle', 'VirtualBox Graphics Adapter'],
    ['Red Hat', 'QXL'],
  ];
  for (const [vendor, renderer] of rows) {
    it(`virtual: ${renderer}`, () => {
      expect(live(renderer, vendor)).toMatchObject({ kind: 'virtual', basis: 'virtual-name' });
    });
  }
});

describe('classifyWebGLRenderer: unknown and none', () => {
  it('a masked renderer (no debug extension) is unknown, not hardware', () => {
    expect(live('WebKit WebGL', 'WebKit', { unmasked: false })).toMatchObject({ kind: 'unknown', basis: 'masked' });
  });

  it('a renderer that claims to be unmasked but reads as the masked string is unknown', () => {
    expect(live('WebKit WebGL')).toMatchObject({ kind: 'unknown', basis: 'masked' });
  });

  it('an unknown name with no unmasked flag is unknown', () => {
    expect(live(M3, 'Google Inc. (Apple)', { unmasked: undefined })).toMatchObject({ kind: 'unknown' });
  });

  it('an empty or whitespace renderer is unknown', () => {
    expect(live('')).toMatchObject({ kind: 'unknown', basis: 'no-renderer-string' });
    expect(live('   ')).toMatchObject({ kind: 'unknown', basis: 'no-renderer-string' });
  });

  it('no context is none, whatever strings come with it', () => {
    expect(classifyWebGLRenderer({ available: false, renderer: M3, unmasked: true })).toMatchObject({
      kind: 'none',
      basis: 'no-context',
    });
  });
});

describe('classifyWebGLRenderer: hostile input', () => {
  it('never throws and gives none for non-objects', () => {
    for (const value of [null, undefined, 42, 'ANGLE', [], () => 1]) {
      expect(classifyWebGLRenderer(value as never).kind).toBe('none');
    }
  });

  it('only the exact `true` counts as available and unmasked', () => {
    expect(classifyWebGLRenderer({ available: 1, unmasked: true, renderer: M3 }).kind).toBe('none');
    expect(classifyWebGLRenderer({ available: true, unmasked: 'yes', renderer: M3 }).kind).toBe('unknown');
  });

  it('treats a non-string renderer as absent, even one whose toString names a GPU', () => {
    const sneaky = { toString: () => M3 };
    expect(classifyWebGLRenderer({ available: true, unmasked: true, renderer: sneaky })).toMatchObject({
      kind: 'unknown',
      renderer: '',
    });
  });

  it('reads each field once, so a getter cannot answer twice', () => {
    let reads = 0;
    const input = {
      available: true,
      unmasked: true,
      vendor: 'Acme',
      get renderer() {
        reads += 1;
        return reads === 1 ? M3 : 'Google SwiftShader';
      },
    };
    const record = classifyWebGLRenderer(input);
    expect(reads).toBe(1);
    expect(record).toMatchObject({ kind: 'hardware', renderer: M3 });
  });

  it('clips an enormous string and stays total', () => {
    const record = live(`${'A'.repeat(10_000)} llvmpipe`);
    expect(record.renderer.length).toBe(MAX_RENDERER_TEXT);
    // The software name sat past the clip, so what is kept names nothing: hardware by the honesty rule.
    expect(record.kind).toBe('hardware');
  });

  it('believes only a safe-integer MAX_TEXTURE_SIZE in 1..65536', () => {
    for (const bad of [0, -1, 1.5, 65_537, Number.NaN, Infinity, '16384', null]) {
      expect(live(M3, 'Apple', { maxTextureSize: bad }).maxTextureSize).toBeNull();
    }
    expect(live(M3, 'Apple', { maxTextureSize: 1 }).maxTextureSize).toBe(1);
    expect(live(M3, 'Apple', { maxTextureSize: 65_536 }).maxTextureSize).toBe(65_536);
  });

  it('returns a frozen record', () => {
    expect(Object.isFrozen(live(M3))).toBe(true);
  });
});

describe('parseAngleBackend and parseAngleDriver', () => {
  it.each([
    [M3, 'metal'],
    [RTX, 'd3d11'],
    ['ANGLE (Intel, Intel(R) HD Graphics Direct3D9Ex vs_3_0 ps_3_0, d3d9)', 'd3d9'],
    [SWIFTSHADER, 'vulkan'],
    ['ANGLE (Qualcomm, Adreno (TM) 640, OpenGL ES 3.2)', 'opengles'],
    ['ANGLE (NVIDIA Corporation, NVIDIA GeForce GTX 1080/PCIe/SSE2, OpenGL 4.5.0 NVIDIA 535.104)', 'opengl'],
    ['ANGLE (Foo, Bar, Baz)', 'unknown'],
  ] as const)('%s -> %s', (renderer, backend) => {
    expect(parseAngleBackend(renderer)).toBe(backend);
  });

  it('is null for a string that is not ANGLE', () => {
    expect(parseAngleBackend('Apple M3 Pro')).toBeNull();
    expect(parseAngleDriver('Apple M3 Pro')).toBeNull();
    expect(parseAngleBackend('xANGLE (Apple, Metal, v)')).toBeNull();
  });

  it('takes the last top-level component, not one inside parentheses', () => {
    expect(parseAngleDriver(SWIFTSHADER)).toBe('SwiftShader driver');
    expect(parseAngleDriver('ANGLE (A, B (x, y))')).toBe('B (x, y)');
    expect(parseAngleDriver('ANGLE (single)')).toBeNull();
    expect(parseAngleDriver('ANGLE (A, )')).toBeNull();
  });
});
