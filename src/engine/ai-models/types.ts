/**
 * PEWORK-1025: types of the AI model download consent core (ADR 0008).
 *
 * A `ModelSet` is everything one feature must have on the device before it can run: the weights and any runtime
 * files that are not shipped with the app. Consent is asked for a set, never for its parts, so a large install cannot
 * be split into small silent downloads. Nothing here touches a browser API.
 */
import type { LicenseInfo, VaultState } from '../../util/model-vault.ts';

export const MODEL_SET_SCHEMA = 1;

/**
 * Owner rule of 17 Dec 2026: an aggregate first-use download of strictly fewer bytes than this may start on
 * intentional feature use without a dialog; this many bytes or more (or an unknown size) needs the disclosure and an
 * explicit Download.
 */
export const CONSENT_THRESHOLD_BYTES = 500_000;

/** The most assets one set may list (a bound on hostile input, not a product limit). */
export const MAX_SET_ASSETS = 16;
export const MAX_DISPLAY_NAME_CHARS = 80;
export const MAX_PURPOSE_CHARS = 120;
export const MAX_PROVIDER_CHARS = 80;
export const MAX_URL_CHARS = 2048;

export type AssetRole = 'weights' | 'runtime';

/** The execution backend a set was packaged for. */
export type ModelBackend = 'wasm-cpu' | 'webgl2' | 'webgpu';
export const MODEL_BACKENDS: readonly ModelBackend[] = ['wasm-cpu', 'webgl2', 'webgpu'];

/**
 * `test-fixture`: synthetic data used by tests only; refused unless the validator is told it runs under test.
 * `candidate-not-admitted`: a real model under evaluation, recorded as data; never downloadable.
 * `admitted`: a set that passed review; each asset must still pass `admission()` of the model vault.
 */
export type ModelSetStatus = 'test-fixture' | 'candidate-not-admitted' | 'admitted';
export const MODEL_SET_STATUSES: readonly ModelSetStatus[] = ['test-fixture', 'candidate-not-admitted', 'admitted'];

export type ModelAsset = Readonly<{
  id: string;
  role: AssetRole;
  /** File name in the vault directory (`models/<family>/<version>/<file>`). */
  file: string;
  /** Pinned artifact version; it must also appear as a path segment of `url`. */
  version: string;
  /** Source of record. Fetched only when `fetchable` and its host is allowlisted. */
  url: string;
  fetchable: boolean;
  /** Exact bytes, or null when unknown (then the set cannot be downloaded). */
  bytes: number | null;
  /** Lower-case hex SHA-256, or null when unknown (then the set cannot be downloaded). */
  sha256: string | null;
  /** The model license for weights, the runtime license for runtime files. */
  license: LicenseInfo;
}>;

/** Why a valid set may not be downloaded. Shown as a disabled Download, never as a silent fetch. */
export type DisabledCode =
  | 'not-admitted'
  | 'test-fixture-outside-tests'
  | 'unknown-size'
  | 'unknown-digest'
  | 'unknown-provenance'
  | 'host-not-allowlisted'
  | 'not-fetchable';

export type DisabledReason = Readonly<{ code: DisabledCode; assetId: string | null; detail: string }>;

/** Why a value is not a model set at all. */
export type SetRefusalCode =
  | 'malformed'
  | 'unsupported-schema'
  | 'unknown-key'
  | 'bad-text'
  | 'bad-asset'
  | 'bad-url'
  | 'mutable-url'
  | 'bad-license'
  | 'duplicate-asset'
  | 'no-weights'
  | 'too-many-assets';

export type SetRefusal = Readonly<{ code: SetRefusalCode; assetId: string | null; detail: string }>;

export type ModelSet = Readonly<{
  schema: typeof MODEL_SET_SCHEMA;
  family: string;
  version: string;
  status: ModelSetStatus;
  displayName: string;
  /** One line, shown in the dialog. */
  purpose: string;
  provider: string;
  backend: ModelBackend;
  /** Sorted by id. */
  assets: readonly ModelAsset[];
  /** SHA-256 hex of the sorted asset digests joined by `\n`; null when any digest is unknown. */
  setId: string | null;
  /** Distinct source hosts, sorted. */
  sourceHosts: readonly string[];
  /** Sum of all asset bytes, or null when any is unknown. */
  totalBytes: number | null;
  /** Empty when the set may be downloaded. Set-level reasons have `assetId: null`. */
  disabled: readonly DisabledReason[];
}>;

export type SetValidation =
  Readonly<{ ok: true; set: ModelSet }> | Readonly<{ ok: false; refusals: readonly SetRefusal[] }>;

/**
 * What the device holds for one asset: the vault states, plus `bundled` for a file shipped with the app or a shared
 * runtime file another set installed.
 */
export type AssetCacheState = VaultState | 'bundled';

export type PlanKind = 'ready' | 'silent-download' | 'needs-consent' | 'blocked';

export type PlannedAsset = Readonly<{
  id: string;
  role: AssetRole;
  bytes: number | null;
  sha256: string | null;
  state: AssetCacheState;
}>;

/**
 * What a consent is for. Two keys are the same consent only when all three fields are equal; any change (another
 * set, another missing file, another total) is a new question for the user.
 */
export type ConsentKey = Readonly<{ setId: string; digests: readonly string[]; totalBytes: number }>;

export type FirstUsePlan = Readonly<{
  kind: PlanKind;
  /** Assets that must be fetched before first use, in set order. */
  missing: readonly PlannedAsset[];
  /** Sum of the missing bytes; null when any missing size is unknown. */
  totalMissingBytes: number | null;
  /** Why the plan is `blocked`; empty otherwise. */
  reasons: readonly DisabledReason[];
  /** Present for `silent-download` and `needs-consent`. */
  consentKey: ConsentKey | null;
}>;
