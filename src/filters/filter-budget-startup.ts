import { setFilterBudgetProfile } from './filter-admission.ts';
import { qualifyFilterBudgetProfile, type FilterBudgetRefusalKind } from './filter-budget-profile.ts';

/**
 * PEWORK-1033 (FLT-WIRE1): THE ONE PLACE a filter budget profile enters the app. Nothing else in production calls
 * `setFilterBudgetProfile` (`filter-run-admission.test.ts` scans for that).
 *
 * The admission gate's memory and time budgets stay inactive until this installs a profile that
 * `qualifyFilterBudgetProfile` accepts for the hardware the page runs on; `needs-gpu` and the texture limit are
 * checked without one. No profile is committed: none has been measured yet (the local stress harness, PEWORK-1029,
 * produces the receipts), so nothing calls this at startup today. The startup owner calls it once, with the
 * committed profile, its reviewed digest, its receipts and the fingerprint read from this browser (brief
 * `docs/briefs/filter-budget-admission.md`, "src/contexts startup"); reading that fingerprint and where the
 * receipts live are open owner decisions.
 *
 * Fails closed: a profile that does not qualify removes any profile installed before it, so the budgets of other
 * hardware never apply here. Never throws.
 */

export type FilterBudgetProfileSource = Readonly<{
  profile: unknown;
  /** The reviewed digest committed beside the profile. */
  expectedDigest: unknown;
  receipts: unknown;
  /** The fingerprint of the hardware this page runs on. */
  observedFingerprint: unknown;
}>;

export type FilterBudgetInstall =
  | Readonly<{ installed: true; digest: string }>
  | Readonly<{ installed: false; kind: FilterBudgetRefusalKind | 'no-profile'; detail: string }>;

/** Install the profile `source` names, or (with null) remove the one installed; the budgets are then off. */
export function installFilterBudgetProfile(source: FilterBudgetProfileSource | null): FilterBudgetInstall {
  if (source === null) {
    setFilterBudgetProfile(null);
    return Object.freeze({ installed: false, kind: 'no-profile', detail: 'no profile: the budgets are off' });
  }
  let qualification: ReturnType<typeof qualifyFilterBudgetProfile>;
  try {
    qualification = qualifyFilterBudgetProfile(source);
  } catch {
    setFilterBudgetProfile(null);
    return Object.freeze({ installed: false, kind: 'invalid-input', detail: 'the source cannot be read' });
  }
  if (!qualification.ok) {
    setFilterBudgetProfile(null);
    return Object.freeze({ installed: false, kind: qualification.kind, detail: qualification.detail });
  }
  if (!setFilterBudgetProfile(qualification.profile)) {
    setFilterBudgetProfile(null);
    return Object.freeze({
      installed: false,
      kind: 'invalid-profile',
      detail: 'the qualified profile was not accepted',
    });
  }
  return Object.freeze({ installed: true, digest: qualification.profile.digest });
}
