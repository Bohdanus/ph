import { describe, expect, it } from 'vitest';
import { filterDialogGpuRefusal, filterGpuRefusal, filterMenuGpuRefusal } from '../filter-gpu-refusal.ts';

/** Review of PEWORK-1027 (non-author): sentences written out, not derived from filterGpuRefusal itself. */

const label = 'Gaussian Blur';
const NO_WEBGL2 =
  'Gaussian Blur needs the GPU (WebGL2), and it is not available in this browser. This filter does not run without a GPU. Nothing was changed.';

describe('review: refusals that the existing table only checks against themselves', () => {
  it('a blocked GPU with no WebGL2 says WebGL2 is missing, not that it could not be set up', () => {
    expect(filterGpuRefusal('no-webgl2', label, { blocked: true }).message).toBe(NO_WEBGL2);
    expect(filterMenuGpuRefusal({ state: 'blocked', reason: 'no-webgl2' }, label)?.message).toBe(NO_WEBGL2);
    expect(filterMenuGpuRefusal({ state: 'blocked', reason: null }, label)?.message).toBe(NO_WEBGL2);
    expect(
      filterDialogGpuRefusal({ gpuAvailable: false, gpuState: { state: 'blocked', reason: null } }, label)?.message
    ).toBe(NO_WEBGL2);
  });

  it('an unknown texture limit (null, as the type allows) leaves the limit out of the sentence', () => {
    expect(filterGpuRefusal('texture-limit', label, { width: 9, height: 1, gpuMaxSide: null }).message).toBe(
      'Gaussian Blur cannot run on this GPU for a layer 9 x 1 pixels: a side is over its texture limit. Nothing was changed.'
    );
  });
});
