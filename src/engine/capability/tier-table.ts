/**
 * The memory tiers (PEWORK-211), as data. `tiers.ts` chooses between them.
 *
 * A tile is 256 x 256 texels of rgba16float: 256 * 256 * 8 = 524,288 bytes. A tier is a tile count
 * and the bytes those tiles occupy:
 *
 *   desktop  512 tiles  = 512 * 524,288 = 268,435,456 bytes (256 MiB)
 *   mobile   192 tiles  = 192 * 524,288 = 100,663,296 bytes ( 96 MiB)
 *
 * "mobile" is the tablet and low-memory tier, not a phone layout: the product supports desktop and
 * tablet devices only. Budgets assume rgba16float tiles; the worker's default rgba32float banks hold
 * twice the bytes per tile, so the same byte budget holds half the tiles there.
 */
import type { LimitSet } from './device-limits.ts';

/** Bytes of one 256 x 256 rgba16float tile. */
export const TILE_BYTES = 524_288;

export type TierName = 'desktop' | 'mobile';

export type TierSpec = Readonly<{ name: TierName; tiles: number; bytes: number }>;

export const TIERS: Readonly<Record<TierName, TierSpec>> = Object.freeze({
  desktop: Object.freeze({ name: 'desktop', tiles: 512, bytes: 268_435_456 }),
  mobile: Object.freeze({ name: 'mobile', tiles: 192, bytes: 100_663_296 }),
});

export const TIER_NAMES: readonly TierName[] = Object.freeze(['desktop', 'mobile']);

export function isTierName(value: unknown): value is TierName {
  return value === 'desktop' || value === 'mobile';
}

/**
 * The device limits a tier's atlas needs: a buffer able to hold the tier's bytes, both as a buffer
 * and as one storage binding (page, staging and readback buffers are sized to the tier budget).
 * Pipelines add their own needs to this when they land.
 */
export function pipelineNeedsForTier(tier: TierName): LimitSet {
  const bytes = TIERS[tier].bytes;
  return { maxBufferSize: bytes, maxStorageBufferBindingSize: bytes };
}
