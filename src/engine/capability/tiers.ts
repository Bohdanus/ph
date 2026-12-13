/**
 * Deterministic tier choice (PEWORK-211). `chooseTier` is a pure function of a snapshot and an
 * optional override: no clock, no randomness, no global. The same snapshot gives the same tier,
 * budget and record every time, and the record says how each input was used.
 *
 * The tiers are in tier-table.ts. The rules below are deliberately conservative: every rule can only
 * move the result from desktop to mobile, and desktop needs every input to agree. `deviceMemory` is
 * non-standard, secure-context only, coarsened to a power of two and clamped, and Safari and Firefox
 * support is unverified, so it can veto desktop but can never grant it alone.
 *
 * Desktop requires ALL of:
 *  1. the adapter, when there is one, is not a software fallback: `isFallbackAdapter` is not true and
 *     the adapter's vendor, architecture and description do not name a known software renderer
 *     (SwiftShader and Microsoft's Basic Render Driver among them; some software adapters are not
 *     labelled, which is why the name is checked too);
 *  2. the adapter, when there is one, offers `maxBufferSize` and `maxStorageBufferBindingSize` of at
 *     least the desktop budget (256 MiB), and the device it granted met every limit that was requested
 *     (an unreadable offer, or no device at all, counts as not holding);
 *  3. `deviceMemory` is not known to be 4 GiB or less (unknown is allowed, see 4);
 *  4. `hardwareConcurrency` is known and at least 4 when `deviceMemory` is known, and at least 8 when
 *     it is not. Memory alone never selects desktop, and without a memory hint more cores must vouch.
 *  5. the machine is not a touch tablet: when `deviceMemory` is UNKNOWN and `maxTouchPoints` is 2 or
 *     more, the result is mobile. iPadOS Safari reports a Macintosh user agent, no `deviceMemory`, 8 or
 *     more cores and `maxTouchPoints` 5, so rules 1 to 4 alone would pass an iPad as a desktop. A KNOWN
 *     `deviceMemory` switches this rule off: a touch laptop on Chrome reports its memory, and stays
 *     desktop-capable. A `maxTouchPoints` of 0 or 1, or an unknown one, changes nothing (a Mac reports
 *     0, and 1 is not evidence of a multi-touch screen).
 *
 * `performance.memory.jsHeapSizeLimit` (Chromium only, non-standard) is recorded in the snapshot and in
 * the result's inputs, and takes no part in any rule: no tier choice depends on it, alone or with
 * anything else.
 *
 * A page with no WebGPU at all skips rules 1 and 2 (there is no atlas to hold) and is decided by
 * rules 3 and 4.
 *
 * The user override picks the tier and wins over all of the above, and the result records it as the
 * source. It does not lift the storage cap below: a tiny quota still lowers the budget.
 *
 * Storage watermarks come from `navigator.storage.estimate().quota`, which read 10 GiB in headless
 * Chromium and is not representative. The planning quota is that value capped at 2 GiB, so an
 * optimistic estimate cannot put the watermarks out of reach, and an UNKNOWN or malformed quota is
 * planned at the 512 MiB floor, the smallest quota at which the desktop budget still fits under the
 * soft watermark (512 MiB * 0.5 = 256 MiB). A MEASURED quota below the floor is used as measured and
 * lowers the budget: tile bytes may not exceed the soft watermark, with a floor of 16 tiles (8 MiB)
 * so the budget never reaches zero. Nothing here throws on a tiny, zero or absent quota.
 */
import type { CapabilitySnapshot } from './snapshot.ts';
import { isTierName, TIERS, TILE_BYTES, type TierName } from './tier-table.ts';

export const TIER_RULES = Object.freeze({
  /** Known `deviceMemory` at or below this forces mobile. */
  lowDeviceMemoryGiB: 4,
  /** Fewest logical cores for desktop when `deviceMemory` is known. */
  minCoresWithMemoryHint: 4,
  /** Fewest logical cores for desktop when `deviceMemory` is unknown. */
  minCoresWithoutMemoryHint: 8,
  /** With no `deviceMemory`, this many touch points or more mean a touch tablet: mobile. */
  minTouchPointsForTablet: 2,
});

export const QUOTA_RULES = Object.freeze({
  /** Planning quota when the quota is unknown or malformed: 512 MiB. */
  floorBytes: 536_870_912,
  /** Largest quota planned against: 2 GiB. Larger reported quotas are not trusted further. */
  ceilingBytes: 2_147_483_648,
  softFraction: 0.5,
  hardFraction: 0.8,
  /** The budget never drops below this many tiles (8 MiB), however small the quota. */
  minTileBudget: 16,
});

export type StorageWatermarks = {
  /** `unknown-floor`: no usable quota, planned at the floor. `measured-capped`: quota above the ceiling. */
  basis: 'unknown-floor' | 'measured' | 'measured-capped';
  planningQuotaBytes: number;
  softBytes: number;
  hardBytes: number;
};

export type QuotaLevel = 'unknown' | 'ok' | 'soft' | 'hard';

function nonNegativeFinite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Soft and hard watermarks, in bytes, from a measured quota (null or malformed when unknown). */
export function storageWatermarks(quotaBytes: unknown): StorageWatermarks {
  const measured = nonNegativeFinite(quotaBytes);
  let basis: StorageWatermarks['basis'] = 'measured';
  let planning: number;
  if (measured === null) {
    basis = 'unknown-floor';
    planning = QUOTA_RULES.floorBytes;
  } else if (measured > QUOTA_RULES.ceilingBytes) {
    basis = 'measured-capped';
    planning = QUOTA_RULES.ceilingBytes;
  } else {
    planning = measured;
  }
  return {
    basis,
    planningQuotaBytes: planning,
    softBytes: Math.floor(planning * QUOTA_RULES.softFraction),
    hardBytes: Math.floor(planning * QUOTA_RULES.hardFraction),
  };
}

/** Where `usageBytes` stands against the watermarks. At exactly a watermark, that watermark is reached. */
export function quotaLevel(usageBytes: unknown, watermarks: StorageWatermarks): QuotaLevel {
  const usage = nonNegativeFinite(usageBytes);
  if (usage === null) return 'unknown';
  if (usage >= watermarks.hardBytes) return 'hard';
  if (usage >= watermarks.softBytes) return 'soft';
  return 'ok';
}

export type TierReason =
  | 'software-adapter'
  | 'software-adapter-name'
  | 'adapter-limits-unknown'
  | 'adapter-limits-below-desktop-atlas'
  | 'device-limits-mismatch'
  | 'device-memory-low'
  | 'cores-unknown'
  | 'cores-low'
  | 'cores-low-for-unknown-memory'
  | 'touch-device-without-memory-hint';

export type TierChoice = {
  tier: TierName;
  source: 'auto' | 'override';
  /** What the rules alone chose, whether or not an override replaced it. */
  autoTier: TierName;
  /** Tiles and bytes after the storage cap. */
  tileBudget: number;
  byteBudget: number;
  /** The tier table's own figures, before the storage cap. */
  tierTiles: number;
  tierBytes: number;
  budgetLoweredBy: 'quota' | null;
  /** True when the 16-tile floor, not the quota, set the budget. */
  tileFloorApplied: boolean;
  storage: StorageWatermarks;
  /** Every rule that moved `autoTier` to mobile. Empty when the rules chose desktop. */
  reasons: TierReason[];
  /** How each input was used. Values are the ones read, not the ones assumed. */
  inputs: {
    override: 'none' | 'applied' | 'invalid-ignored';
    deviceMemory: { valueGiB: number | null; use: 'unknown' | 'low-forces-mobile' | 'above-low-threshold' };
    hardwareConcurrency: {
      value: number | null;
      minimum: number;
      use: 'unknown-forces-mobile' | 'below-minimum-forces-mobile' | 'meets-minimum';
    };
    maxTouchPoints: {
      value: number | null;
      /** The count at which a machine with no `deviceMemory` is judged a touch tablet. */
      tabletMinimum: number;
      use: 'unknown' | 'memory-known-not-applied' | 'below-tablet-minimum' | 'touch-tablet-forces-mobile';
    };
    fallbackAdapter: {
      labelled: boolean | null;
      nameMatchesSoftware: boolean;
      use: 'not-applicable' | 'software-forces-mobile' | 'not-software';
    };
    adapterLimits: {
      maxBufferSize: number | null;
      maxStorageBufferBindingSize: number | null;
      desktopNeedBytes: number;
      deviceLimitMismatches: number;
      use:
        | 'not-applicable'
        | 'unknown-forces-mobile'
        | 'below-desktop-atlas-forces-mobile'
        | 'device-mismatch-forces-mobile'
        | 'holds-desktop-atlas';
    };
    quota: { quotaBytes: number | null; basis: StorageWatermarks['basis']; lowersBudget: boolean };
    /** `performance.memory.jsHeapSizeLimit`: Chromium-only and non-standard, so it is shown here and never decides. */
    jsHeapLimit: { bytes: number | null; use: 'recorded-only' };
  };
};

/** Names that identify a software renderer. Only ever makes the result more conservative. */
const SOFTWARE_ADAPTER_NAME = /swiftshader|llvmpipe|lavapipe|softpipe|microsoft basic render/i;

function namesSoftwareAdapter(adapter: { vendor?: unknown; architecture?: unknown; description?: unknown } | null) {
  if (!adapter) return false;
  return [adapter.vendor, adapter.architecture, adapter.description].some(
    (value) => typeof value === 'string' && SOFTWARE_ADAPTER_NAME.test(value)
  );
}

function positiveFinite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : null;
}

/**
 * Chooses the tier for `snapshot`. `override` is a user's choice; any value that is not a tier name
 * is ignored and recorded as such. A missing or malformed snapshot reads as all unknown, so the
 * result is mobile. Never throws.
 */
export function chooseTier(snapshot: CapabilitySnapshot | null | undefined, override?: unknown): TierChoice {
  const memory = positiveFinite(snapshot?.deviceMemoryGiB);
  const cores = positiveInt(snapshot?.hardwareConcurrency);
  const touchPoints = nonNegativeInt(snapshot?.maxTouchPoints);
  const gpu = snapshot?.gpu;
  const available = gpu?.status === 'available' ? gpu : null;
  const reasons: TierReason[] = [];

  // Rule 1: software adapters.
  const labelled = available && typeof available.isFallbackAdapter === 'boolean' ? available.isFallbackAdapter : null;
  const nameMatchesSoftware = namesSoftwareAdapter(available?.adapter ?? null);
  if (labelled === true) reasons.push('software-adapter');
  if (nameMatchesSoftware) reasons.push('software-adapter-name');

  // Rule 2: the adapter must be able to hold the desktop atlas, and the device must have granted
  // what was requested.
  const desktopNeed = TIERS.desktop.bytes;
  const limits = available?.limits ?? null;
  const offered = limits?.adapterLimits ?? null;
  const maxBufferSize = nonNegativeFinite(offered?.maxBufferSize);
  const maxStorageBinding = nonNegativeFinite(offered?.maxStorageBufferBindingSize);
  const mismatches = limits && Array.isArray(limits.limitMismatches) ? limits.limitMismatches.length : 0;
  let limitsUse: TierChoice['inputs']['adapterLimits']['use'] = 'not-applicable';
  if (available) {
    if (maxBufferSize === null || maxStorageBinding === null) {
      limitsUse = 'unknown-forces-mobile';
      reasons.push('adapter-limits-unknown');
    } else if (maxBufferSize < desktopNeed || maxStorageBinding < desktopNeed) {
      limitsUse = 'below-desktop-atlas-forces-mobile';
      reasons.push('adapter-limits-below-desktop-atlas');
    } else if (mismatches > 0) {
      limitsUse = 'device-mismatch-forces-mobile';
      reasons.push('device-limits-mismatch');
    } else {
      limitsUse = 'holds-desktop-atlas';
    }
  }

  // Rule 3: deviceMemory can only veto.
  let memoryUse: TierChoice['inputs']['deviceMemory']['use'] = 'unknown';
  if (memory !== null) {
    if (memory <= TIER_RULES.lowDeviceMemoryGiB) {
      memoryUse = 'low-forces-mobile';
      reasons.push('device-memory-low');
    } else {
      memoryUse = 'above-low-threshold';
    }
  }

  // Rule 4: cores must vouch, and more of them when there is no memory hint.
  const minCores = memory === null ? TIER_RULES.minCoresWithoutMemoryHint : TIER_RULES.minCoresWithMemoryHint;
  let coresUse: TierChoice['inputs']['hardwareConcurrency']['use'] = 'meets-minimum';
  if (cores === null) {
    coresUse = 'unknown-forces-mobile';
    reasons.push('cores-unknown');
  } else if (cores < minCores) {
    coresUse = 'below-minimum-forces-mobile';
    reasons.push(memory === null ? 'cores-low-for-unknown-memory' : 'cores-low');
  }

  // Rule 5: with no memory hint, a multi-touch screen means a tablet. A known memory figure ends this rule.
  let touchUse: TierChoice['inputs']['maxTouchPoints']['use'] = 'below-tablet-minimum';
  if (touchPoints === null) {
    touchUse = 'unknown';
  } else if (memory !== null) {
    touchUse = 'memory-known-not-applied';
  } else if (touchPoints >= TIER_RULES.minTouchPointsForTablet) {
    touchUse = 'touch-tablet-forces-mobile';
    reasons.push('touch-device-without-memory-hint');
  }

  const autoTier: TierName = reasons.length === 0 ? 'desktop' : 'mobile';
  const overrideUse =
    override === undefined || override === null ? 'none' : isTierName(override) ? 'applied' : 'invalid-ignored';
  const tier: TierName = isTierName(override) ? override : autoTier;

  // Storage: watermarks, and the cap they put on the tile budget.
  const storage = storageWatermarks(snapshot?.storage?.quotaBytes);
  const spec = TIERS[tier];
  const quotaTiles = Math.floor(storage.softBytes / TILE_BYTES);
  const fitted = Math.min(spec.tiles, quotaTiles);
  const tileBudget = Math.max(QUOTA_RULES.minTileBudget, fitted);
  const lowered = tileBudget < spec.tiles;

  return {
    tier,
    source: overrideUse === 'applied' ? 'override' : 'auto',
    autoTier,
    tileBudget,
    byteBudget: tileBudget * TILE_BYTES,
    tierTiles: spec.tiles,
    tierBytes: spec.bytes,
    budgetLoweredBy: lowered ? 'quota' : null,
    tileFloorApplied: fitted < QUOTA_RULES.minTileBudget,
    storage,
    reasons,
    inputs: {
      override: overrideUse,
      deviceMemory: { valueGiB: memory, use: memoryUse },
      hardwareConcurrency: { value: cores, minimum: minCores, use: coresUse },
      maxTouchPoints: { value: touchPoints, tabletMinimum: TIER_RULES.minTouchPointsForTablet, use: touchUse },
      fallbackAdapter: {
        labelled,
        nameMatchesSoftware,
        use: !available
          ? 'not-applicable'
          : labelled === true || nameMatchesSoftware
            ? 'software-forces-mobile'
            : 'not-software',
      },
      adapterLimits: {
        maxBufferSize,
        maxStorageBufferBindingSize: maxStorageBinding,
        desktopNeedBytes: desktopNeed,
        deviceLimitMismatches: mismatches,
        use: limitsUse,
      },
      quota: {
        quotaBytes: nonNegativeFinite(snapshot?.storage?.quotaBytes),
        basis: storage.basis,
        lowersBudget: lowered,
      },
      jsHeapLimit: { bytes: positiveFinite(snapshot?.jsHeapLimitBytes), use: 'recorded-only' },
    },
  };
}

/**
 * The only tier-derived value that may leave the process: `desktop` or `mobile`. Never adapter
 * vendor, architecture, description or exact memory. Reflects an override, because that is the tier
 * the app is running in.
 */
export function telemetryTier(snapshot: CapabilitySnapshot | null | undefined, override?: unknown): TierName {
  return chooseTier(snapshot, override).tier;
}
