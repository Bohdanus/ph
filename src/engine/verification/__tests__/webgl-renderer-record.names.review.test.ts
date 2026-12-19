// REVIEW (PEWORK-1029): proposed test, NEW FILE.
// Paste location: src/engine/verification/__tests__/webgl-renderer-record.names.review.test.ts
// Kills these mutants of webgl-renderer-record.ts (all SURVIVED the 45 existing tests at HEAD):
//   W02 `webkit webgl|mozilla|generic renderer` -> `webkit webgl|mozilla`
//   W05 VIRTUAL_GPU_NAMES loses the `vmware` alternative (the existing VMware case also says SVGA3D)
//   W09 the virtual-name test moved ahead of the software-name test (precedence pinned by the module comment:
//       "A software name wins over everything else")
import { describe, expect, it } from 'vitest';

import { classifyWebGLRenderer, VIRTUAL_GPU_NAMES } from '../webgl-renderer-record.ts';

const live = (renderer: string, vendor = 'Some Vendor', unmasked = true) =>
  classifyWebGLRenderer({ available: true, vendor, renderer, unmasked, maxTextureSize: 16384 });

describe('classifyWebGLRenderer: masked names', () => {
  it.each(['WebKit WebGL', 'Mozilla', 'Generic Renderer', 'generic renderer', 'GENERIC RENDERER'])(
    'a generic string %j is unknown even when the page claims it was unmasked',
    (renderer) => {
      expect(live(renderer)).toMatchObject({ kind: 'unknown', basis: 'masked' });
    }
  );
});

describe('classifyWebGLRenderer: every virtual-GPU name alone makes the GPU virtual', () => {
  // Each alternative of VIRTUAL_GPU_NAMES, in the vendor field and in the renderer field, with nothing else that
  // would classify it (no ANGLE wrapper, no software name).
  const alternatives = VIRTUAL_GPU_NAMES.source.split('|').map((part) => part.replace(/\\/g, ''));
  it('reads the alternatives from the exported pattern (10 of them)', () => {
    expect(alternatives).toEqual([
      'paravirtual',
      'vmware',
      'svga3d',
      'virtualbox',
      'virgl',
      'virtio',
      'parallels',
      'hyper-v',
      'qxl',
      'bochs',
    ]);
  });
  it.each(['paravirtual', 'vmware', 'svga3d', 'virtualbox', 'virgl', 'virtio', 'parallels', 'hyper-v', 'qxl', 'bochs'])(
    '%s',
    (name) => {
      expect(live('Plain Adapter', `${name} Inc.`)).toMatchObject({ kind: 'virtual', basis: 'virtual-name' });
      expect(live(`${name} Adapter`, 'Plain Vendor')).toMatchObject({ kind: 'virtual', basis: 'virtual-name' });
    }
  );
});

describe('classifyWebGLRenderer: precedence', () => {
  it('a software name wins over a virtual name in the same string (virgl on llvmpipe)', () => {
    expect(live('virgl (llvmpipe (LLVM 15.0.7, 256 bits))', 'Mesa')).toMatchObject({
      kind: 'software',
      basis: 'software-name',
    });
  });
});
