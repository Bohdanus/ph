// REVIEW (PEWORK-1029): proposed test, NEW FILE (vitest.e2e.config.ts).
// Paste location: e2e/bench/__tests__/filter-cost-page.software.review.unit.test.ts
// Kills RV5: `gpuInfo().software` reverted from `classifyWebGLRenderer(...).kind === 'software'` to the old
// `/swiftshader|llvmpipe|software|basic render/i` regex. The 5 software strings in filter-cost-page.unit.test.ts
// all contain a word the OLD regex knows, so that revert passes all 91 existing tests. The names below are the ones
// only the shared classifier knows (WEBGL_ONLY_SOFTWARE_NAMES).
import { afterEach, describe, expect, it, vi } from 'vitest';

type PageModule = typeof import('../filter-cost-page');

function installGl(renderer: string, vendor: string) {
  const parameters = new Map<number, unknown>([
    [37446, renderer],
    [37445, vendor],
    [3379, 16384],
    [34024, 8192],
  ]);
  const gl = {
    RENDERER: 7937,
    VENDOR: 7936,
    MAX_TEXTURE_SIZE: 3379,
    MAX_RENDERBUFFER_SIZE: 34024,
    getExtension: vi.fn((name: string) =>
      name === 'WEBGL_debug_renderer_info' ? { UNMASKED_RENDERER_WEBGL: 37446, UNMASKED_VENDOR_WEBGL: 37445 } : null
    ),
    getParameter: vi.fn((parameter: number) => parameters.get(parameter)),
  };
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext = vi.fn(() => gl);
    }
  );
  vi.stubGlobal('navigator', { userAgent: 'TestAgent/1.0', hardwareConcurrency: 12, deviceMemory: 16 });
}

describe('gpuInfo: software names only the shared classifier knows', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['ANGLE (Google, Vulkan 1.3.0 (0x0000C0DE), Vulkan driver)', 'Google Inc. (Google)'],
    ['Mesa Offscreen', 'Brian Paul'],
    ['ANGLE (Google, Vulkan 1.3.0 (Subzero Device), driver)', 'Google Inc. (Google)'],
    ['Plain Adapter', 'Subzero Labs'],
  ])('flags software GL: %s / %s', async (renderer, vendor) => {
    vi.resetModules();
    const page: PageModule = await import('../filter-cost-page');
    installGl(renderer, vendor);
    expect(page.gpuInfo()).toMatchObject({ webgl2: true, unmasked: true, software: true });
  });
});
