import type { RegisteredFilterType } from '../filters/filter-registry.ts';
import { MAX_RASTER_FILTER_PIXELS } from '../util/raster-filter-limit.ts';
import { getWebGL2FilterRunner } from '../filters/webgl2-filter-runner.ts';

export const LIVE_FILTER_MAX_LATENCY_MS = 1000;

const LIVE_FILTERS: readonly RegisteredFilterType[] = [
  'blur.gaussian',
  'sharpen.unsharp-mask',
  'other.high-pass',
  'other.fringe-reduction',
];

/**
 * A qualification covers the full parameter range for the filter, including
 * selection, preview, publication and visible paint on the named environment.
 * Evidence must identify the tested commit, browser, renderer and image sizes.
 */
export type FilterLiveQualification = Readonly<{
  type: RegisteredFilterType;
  renderer: string;
  userAgent: string;
  maxPixels: number;
  maxSide: number;
  evidence: string;
}>;

// Add entries only after native interaction and replay measurements pass.
export const FILTER_LIVE_QUALIFICATIONS: readonly FilterLiveQualification[] = [];

export function matchesFilterLiveQualification(
  type: RegisteredFilterType,
  width: number,
  height: number,
  renderer: string,
  userAgent: string,
  qualifications: readonly FilterLiveQualification[]
): boolean {
  return qualifications.some(
    (entry) =>
      entry.type === type &&
      entry.renderer === renderer &&
      entry.userAgent === userAgent &&
      Boolean(entry.evidence.trim()) &&
      width * height <= entry.maxPixels &&
      Math.max(width, height) <= entry.maxSide
  );
}

/**
 * Renderer identification is a capability hint. Production requires native
 * qualification. The development-only pilot permits measuring unqualified
 * environments without enabling them in a production build.
 */
export function isLiveFilterCandidate(type: RegisteredFilterType, width: number, height: number): boolean {
  if (!LIVE_FILTERS.includes(type)) return false;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) return false;
  if (width * height > MAX_RASTER_FILTER_PIXELS) return false;
  const renderer = getWebGL2FilterRunner()?.hardwareRenderer;
  if (!renderer) return false;
  if (import.meta.env.DEV && import.meta.env.VITE_FILTER_LIVE_PILOT === '1') return true;
  return (
    typeof navigator !== 'undefined' &&
    matchesFilterLiveQualification(type, width, height, renderer, navigator.userAgent, FILTER_LIVE_QUALIFICATIONS)
  );
}
