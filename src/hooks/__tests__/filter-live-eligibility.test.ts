import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isLiveFilterCandidate,
  matchesFilterLiveQualification,
  type FilterLiveQualification,
} from '../filter-live-eligibility.ts';

const gpu = vi.hoisted(() => ({ renderer: null as string | null }));
vi.mock('../../filters/webgl2-filter-runner.ts', () => ({
  getWebGL2FilterRunner: () => ({ hardwareRenderer: gpu.renderer }),
}));

afterEach(() => vi.unstubAllEnvs());

describe('live filter admission', () => {
  it('requires native qualification in production and an identified renderer in the development pilot', () => {
    gpu.renderer = 'Apple GPU';
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_FILTER_LIVE_PILOT', '1');
    expect(isLiveFilterCandidate('blur.gaussian', 640, 480)).toBe(false);
    vi.stubEnv('DEV', true);
    expect(isLiveFilterCandidate('blur.gaussian', 640, 480)).toBe(true);
    gpu.renderer = null;
    expect(isLiveFilterCandidate('blur.gaussian', 640, 480)).toBe(false);
  });

  it.each(['blur.gaussian', 'sharpen.unsharp-mask', 'other.high-pass', 'other.fringe-reduction'] as const)(
    'limits the %s pilot to the existing raster limit',
    (type) => {
      vi.stubEnv('DEV', true);
      vi.stubEnv('VITE_FILTER_LIVE_PILOT', '1');
      gpu.renderer = 'hardware';
      expect(isLiveFilterCandidate(type, 6000, 4000)).toBe(true);
      expect(isLiveFilterCandidate(type, 5000, 5000)).toBe(true);
      expect(isLiveFilterCandidate(type, 5001, 5000)).toBe(false);
    }
  );

  it('keeps sliced filters and invalid extents on the explicit path', () => {
    vi.stubEnv('DEV', true);
    vi.stubEnv('VITE_FILTER_LIVE_PILOT', '1');
    gpu.renderer = 'hardware';
    expect(isLiveFilterCandidate('noise.median', 10, 10)).toBe(false);
    expect(isLiveFilterCandidate('blur.gaussian', 0, 10)).toBe(false);
    expect(isLiveFilterCandidate('blur.gaussian', Infinity, 10)).toBe(false);
    expect(isLiveFilterCandidate('blur.gaussian', 1.5, 10)).toBe(false);
  });

  it('requires matching evidence, environment, filter and size limits', () => {
    const entry: FilterLiveQualification = {
      type: 'blur.gaussian',
      renderer: 'gpu',
      userAgent: 'browser',
      maxPixels: 100,
      maxSide: 20,
      evidence: 'receipt.json',
    };
    const matches = (width: number, height: number, renderer = 'gpu', browser = 'browser') =>
      matchesFilterLiveQualification('blur.gaussian', width, height, renderer, browser, [entry]);
    expect(matches(10, 10)).toBe(true);
    expect(matches(11, 10)).toBe(false);
    expect(matches(21, 1)).toBe(false);
    expect(matches(10, 10, 'other')).toBe(false);
    expect(matches(10, 10, 'gpu', 'other')).toBe(false);
    expect(matchesFilterLiveQualification('other.high-pass', 10, 10, 'gpu', 'browser', [entry])).toBe(false);
    expect(
      matchesFilterLiveQualification('blur.gaussian', 10, 10, 'gpu', 'browser', [{ ...entry, evidence: '' }])
    ).toBe(false);
  });
});
