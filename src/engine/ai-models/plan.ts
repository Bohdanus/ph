/**
 * PEWORK-1025: the first-use decision (ADR 0008).
 *
 * `planFirstUse` is pure: given a validated set and what the device holds per asset, it says whether the feature can
 * run now (`ready`), may fetch without a dialog (`silent-download`), must ask (`needs-consent`) or cannot download at
 * all (`blocked`). The owner's small-download rule is applied to the AGGREGATE of every required uncached asset, never
 * per asset: two 300,000-byte files are one 600,000-byte question, not two silent fetches. And a set whose whole
 * install reaches the threshold is never silent, even for a small remainder after part of it was stored.
 */
import {
  CONSENT_THRESHOLD_BYTES,
  type AssetCacheState,
  type ConsentKey,
  type DisabledReason,
  type FirstUsePlan,
  type ModelSet,
  type PlannedAsset,
} from './types.ts';

/** Set-level reasons block even a fully cached set: a not-admitted model never runs. */
const SET_LEVEL_BLOCKS = new Set(['not-admitted', 'test-fixture-outside-tests']);

const isByteCount = (bytes: unknown): bytes is number =>
  typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0;

const assetByteCount = (bytes: unknown): number | null => (isByteCount(bytes) && bytes > 0 ? bytes : null);

function sumAssetBytes(assets: readonly { bytes: number | null }[]): number | null {
  let total = 0;
  for (const asset of assets) {
    const bytes = assetByteCount(asset.bytes);
    if (bytes === null || bytes > Number.MAX_SAFE_INTEGER - total) return null;
    total += bytes;
  }
  return total;
}

/** True when `bytes` needs the dialog. Exactly the threshold needs it (owner rule: strictly less is silent). */
export const needsConsentFor = (bytes: number | null): boolean =>
  !isByteCount(bytes) || bytes >= CONSENT_THRESHOLD_BYTES;

const freezePlan = (plan: FirstUsePlan): FirstUsePlan =>
  Object.freeze({
    ...plan,
    missing: Object.freeze([...plan.missing]),
    reasons: Object.freeze([...plan.reasons]),
  });

/**
 * @param cached state per asset id; an id that is not present is `absent`. `ready` means the vault manifest matches
 * and (for the session) the file was verified; `bundled` means the file ships with the app, or is a shared runtime
 * file installed by another set (its own vault family), and never counts. Silent needs BOTH the missing total and the
 * set's install total (every non-bundled file, stored or not) under the threshold.
 */
export function planFirstUse(set: ModelSet, cached: ReadonlyMap<string, AssetCacheState>): FirstUsePlan {
  const setBlocks = set.disabled.filter((r) => r.assetId === null && SET_LEVEL_BLOCKS.has(r.code));
  const missing: PlannedAsset[] = [];
  for (const asset of set.assets) {
    const state = cached.get(asset.id) ?? 'absent';
    if (state === 'ready' || state === 'bundled') continue;
    missing.push(
      Object.freeze({ id: asset.id, role: asset.role, bytes: assetByteCount(asset.bytes), sha256: asset.sha256, state })
    );
  }
  const total = sumAssetBytes(missing);

  if (setBlocks.length > 0) {
    return freezePlan({ kind: 'blocked', missing, totalMissingBytes: total, reasons: setBlocks, consentKey: null });
  }
  if (missing.length === 0) {
    return freezePlan({ kind: 'ready', missing, totalMissingBytes: 0, reasons: [], consentKey: null });
  }
  const missingIds = new Set(missing.map((m) => m.id));
  const reasons: DisabledReason[] = set.disabled.filter((r) => r.assetId === null || missingIds.has(r.assetId));
  if (total === null) {
    const uncounted = missing.filter((asset) => asset.bytes === null);
    for (const asset of uncounted) {
      if (reasons.some((reason) => reason.code === 'unknown-size' && reason.assetId === asset.id)) continue;
      reasons.push(
        Object.freeze({ code: 'unknown-size', assetId: asset.id, detail: 'exact positive byte count is not known' })
      );
    }
    if (uncounted.length === 0) {
      reasons.push(
        Object.freeze({ code: 'unknown-size', assetId: null, detail: 'total download size cannot be counted exactly' })
      );
    }
  }
  if (reasons.length > 0 || total === null || set.setId === null) {
    return freezePlan({ kind: 'blocked', missing, totalMissingBytes: total, reasons, consentKey: null });
  }
  // The silent path is for SMALL FEATURES, not for small remainders: a set whose whole install (every file it needs
  // that is not shipped with the app, stored ones included) reaches the threshold always asks, so a consent-sized set
  // cannot be completed silently after a Cancel, a failure or an eviction of part of it. Stored files still shrink
  // the figure the dialog discloses.
  const install = sumAssetBytes(set.assets.filter((asset) => cached.get(asset.id) !== 'bundled'));
  const consentKey: ConsentKey = Object.freeze({
    setId: set.setId,
    digests: Object.freeze(missing.map((m) => m.sha256 as string).sort()),
    totalBytes: total,
  });
  return freezePlan({
    kind: needsConsentFor(total) || needsConsentFor(install) ? 'needs-consent' : 'silent-download',
    missing,
    totalMissingBytes: total,
    reasons: [],
    consentKey,
  });
}

/** A stable text form of a consent key, for storage and comparisons. */
export const consentKeyText = (key: ConsentKey): string => `${key.setId}|${key.totalBytes}|${key.digests.join(',')}`;

export const sameConsentKey = (a: ConsentKey, b: ConsentKey): boolean => consentKeyText(a) === consentKeyText(b);

/**
 * Whether a consent given for `granted` also covers `wanted`: the same set, no file that was not disclosed, and no
 * more bytes than were disclosed. This is how a retry after a partial failure (some files already stored) proceeds
 * without asking again; anything that grows or changes the question needs a new answer.
 */
export function consentCovers(granted: ConsentKey, wanted: ConsentKey): boolean {
  if (granted.setId !== wanted.setId) return false;
  if (wanted.totalBytes > granted.totalBytes) return false;
  const disclosed = new Set(granted.digests);
  return wanted.digests.every((d) => disclosed.has(d));
}
