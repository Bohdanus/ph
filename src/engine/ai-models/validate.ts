/**
 * PEWORK-1025: validation of a packaged model-set manifest (ADR 0008).
 *
 * `validateModelSet` reads an untrusted value once and either returns a frozen `ModelSet` or refuses it with typed
 * reasons. It never throws: accessors are not invoked (a getter is `malformed`), and every field is read from a
 * snapshot of own data properties. A structurally valid set can still be undownloadable; that is not a refusal but
 * `set.disabled`, which the dialog shows as a disabled Download: unknown size or digest, unknown provenance, a host
 * that is not allowlisted, a source of record that is not fetchable, a candidate that is not admitted.
 *
 * The production allowlist is empty and test fixtures are refused unless the caller says it runs under test, so no
 * set in this slice can reach a real host.
 */
import { MAX_MODEL_BYTES, admission, type LicenseInfo, type ModelManifest } from '../../util/model-vault.ts';
import { sha256, toHex } from '../../util/sha256.ts';
import {
  MAX_DISPLAY_NAME_CHARS,
  MAX_PROVIDER_CHARS,
  MAX_PURPOSE_CHARS,
  MAX_SET_ASSETS,
  MAX_URL_CHARS,
  MODEL_BACKENDS,
  MODEL_SET_SCHEMA,
  MODEL_SET_STATUSES,
  type AssetRole,
  type DisabledCode,
  type DisabledReason,
  type ModelAsset,
  type ModelBackend,
  type ModelSet,
  type ModelSetStatus,
  type SetRefusal,
  type SetRefusalCode,
  type SetValidation,
} from './types.ts';

export type ValidateOptions = Readonly<{
  /** Exact lower-case host names a download may reach. Production: none. */
  allowedHosts?: readonly string[];
  /** Accept `status: 'test-fixture'` as downloadable. Tests only. */
  allowTestFixtures?: boolean;
}>;

const SET_KEYS = new Set([
  'schema',
  'family',
  'version',
  'status',
  'displayName',
  'purpose',
  'provider',
  'backend',
  'assets',
]);
const ASSET_KEYS = new Set(['id', 'role', 'file', 'version', 'url', 'fetchable', 'bytes', 'sha256', 'license']);
const LICENSE_KEYS = new Set(['spdx', 'commercialUse', 'weightsOrigin', 'trainingData', 'reviewedOn']);
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const HASH = /^[0-9a-f]{64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
// C0 and C1 controls (line breaks included: the purpose is one line) and bidirectional overrides, which could make
// a disclosure read differently from what it says.
// eslint-disable-next-line no-control-regex
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/;
/** Path segments that name a moving target rather than a pinned artifact. */
const MUTABLE_SEGMENTS = new Set(['latest', 'main', 'master', 'head', 'nightly', 'current']);

const refusal = (code: SetRefusalCode, assetId: string | null, detail: string): SetRefusal =>
  Object.freeze({ code, assetId, detail });
const reason = (code: DisabledCode, assetId: string | null, detail: string): DisabledReason =>
  Object.freeze({ code, assetId, detail });

type Plain = Readonly<{ fields: Record<string, unknown> }> | Readonly<{ extra: string }> | null;

/** At most five key names, each cut to 40 characters, for a refusal detail of bounded size. */
function describeKeys(keys: readonly string[], total: number): string {
  const shown = keys.slice(0, 5).map((k) => (k.length > 40 ? `${k.slice(0, 40)}...` : k));
  return total > shown.length ? `${shown.join(', ')} (+${total - shown.length} more)` : shown.join(', ');
}

/**
 * Own data properties of a plain object with only `allowed` keys: `{ fields }`; unknown keys: `{ extra }` (a bounded
 * description); not a plain object, a symbol key or an accessor: null. Accessors are never invoked, and an object
 * with more keys than `allowed` is refused before any descriptor is read, so the work is bounded by the schema.
 */
function readPlain(value: unknown, allowed: ReadonlySet<string>): Plain {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  const keys = Reflect.ownKeys(value);
  const unknown: string[] = [];
  for (const key of keys) {
    if (typeof key !== 'string') return null;
    if (!allowed.has(key)) {
      unknown.push(key);
      if (unknown.length >= 5) break;
    }
  }
  if (unknown.length > 0 || keys.length > allowed.size) {
    return { extra: describeKeys(unknown, keys.length > allowed.size ? keys.length - allowed.size : unknown.length) };
  }
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys as string[]) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) return null;
    out[key] = descriptor.value;
  }
  return { fields: out };
}

/** Elements of a plain array of at most `max` items, or null. Accessors and holes are refused. */
function readArray(value: unknown, max: number): unknown[] | 'too-long' | null {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return null;
  const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
  const length: unknown = lengthDescriptor?.value;
  if (typeof length !== 'number') return null;
  if (length > max) return 'too-long';
  const out: unknown[] = [];
  for (let i = 0; i < length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    if (!descriptor || !('value' in descriptor)) return null;
    out.push(descriptor.value);
  }
  if (Reflect.ownKeys(value).length !== length + 1) return null;
  return out;
}

const isName = (v: unknown): v is string => typeof v === 'string' && NAME.test(v) && !v.includes('..');

function isText(v: unknown, max: number): v is string {
  return typeof v === 'string' && v.trim() === v && v.length > 0 && v.length <= max && !UNSAFE_TEXT.test(v);
}

function isIsoDate(text: string): boolean {
  if (!DATE.test(text)) return false;
  const [year, month, day] = text.split('-').map(Number) as [number, number, number];
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function parseLicense(value: unknown, assetId: string, out: SetRefusal[]): LicenseInfo | null {
  const plain = readPlain(value, LICENSE_KEYS);
  if (!plain) {
    out.push(refusal('bad-license', assetId, 'license must be a plain object'));
    return null;
  }
  if ('extra' in plain) {
    out.push(refusal('unknown-key', assetId, `license has unknown keys: ${plain.extra}`));
    return null;
  }
  const fields = plain.fields;
  const { spdx, commercialUse, weightsOrigin, trainingData, reviewedOn } = fields;
  const ok =
    typeof spdx === 'string' &&
    spdx.length > 0 &&
    spdx.length <= 64 &&
    !UNSAFE_TEXT.test(spdx) &&
    (commercialUse === 'yes' || commercialUse === 'no' || commercialUse === 'unknown') &&
    typeof weightsOrigin === 'string' &&
    weightsOrigin.length <= MAX_URL_CHARS &&
    !UNSAFE_TEXT.test(weightsOrigin) &&
    (trainingData === 'documented' || trainingData === 'undocumented' || trainingData === 'unknown') &&
    typeof reviewedOn === 'string' &&
    (reviewedOn === '' || isIsoDate(reviewedOn));
  if (!ok) {
    out.push(refusal('bad-license', assetId, 'license fields are invalid'));
    return null;
  }
  return Object.freeze({ spdx, commercialUse, weightsOrigin, trainingData, reviewedOn });
}

/** The https URL with no credentials, port, query or fragment, or a refusal. */
function checkUrl(url: unknown, version: string, assetId: string, out: SetRefusal[]): URL | null {
  if (typeof url !== 'string' || url.length > MAX_URL_CHARS || UNSAFE_TEXT.test(url)) {
    out.push(refusal('bad-url', assetId, 'url must be a string of at most 2048 safe characters'));
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    out.push(refusal('bad-url', assetId, 'url does not parse'));
    return null;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.port !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    url.includes('?') ||
    url.includes('#')
  ) {
    out.push(refusal('bad-url', assetId, 'url must be https with no credentials, port, query or fragment'));
    return null;
  }
  // Canonical only: what is checked is exactly what is fetched. This refuses an explicit :443, upper-case hosts,
  // backslashes, a missing `//`, dot segments and anything the parser would rewrite.
  if (parsed.href !== url) {
    out.push(refusal('bad-url', assetId, 'url must be in canonical form'));
    return null;
  }
  const segments = parsed.pathname.slice(1).split('/');
  // Plain names only: no percent-encoding (`%6Catest`, `latest%2F`), no empty or dot segments.
  if (!segments.every(isName)) {
    out.push(refusal('bad-url', assetId, 'every url path segment must be a plain name'));
    return null;
  }
  if (segments.some((s) => MUTABLE_SEGMENTS.has(s.toLowerCase()))) {
    out.push(refusal('mutable-url', assetId, 'url names a moving version (latest, main, ...)'));
    return null;
  }
  if (!segments.includes(version)) {
    out.push(refusal('mutable-url', assetId, `url does not pin version ${version} as a path segment`));
    return null;
  }
  return parsed;
}

type ParsedAsset = { asset: ModelAsset; host: string };

function parseAsset(value: unknown, index: number, out: SetRefusal[]): ParsedAsset | null {
  const plain = readPlain(value, ASSET_KEYS);
  if (!plain) {
    out.push(refusal('malformed', null, `assets[${index}] must be a plain object`));
    return null;
  }
  if ('extra' in plain) {
    out.push(refusal('unknown-key', null, `assets[${index}] has unknown keys: ${plain.extra}`));
    return null;
  }
  const fields = plain.fields;
  const id = fields.id;
  if (!isName(id) || id.length > 64) {
    out.push(refusal('bad-asset', null, `assets[${index}].id must be a plain name`));
    return null;
  }
  const { role, file, version, url, fetchable, bytes, sha256: digest } = fields;
  const before = out.length;
  if (role !== 'weights' && role !== 'runtime') out.push(refusal('bad-asset', id, 'role must be weights or runtime'));
  if (!isName(file)) out.push(refusal('bad-asset', id, 'file must be a plain name'));
  if (!isName(version)) out.push(refusal('bad-asset', id, 'version must be a plain name'));
  if (typeof fetchable !== 'boolean') out.push(refusal('bad-asset', id, 'fetchable must be a boolean'));
  if (bytes !== null && (!Number.isInteger(bytes) || (bytes as number) < 1 || (bytes as number) > MAX_MODEL_BYTES)) {
    out.push(refusal('bad-asset', id, `bytes must be null or an integer from 1 to ${MAX_MODEL_BYTES}`));
  }
  if (digest !== null && (typeof digest !== 'string' || !HASH.test(digest))) {
    out.push(refusal('bad-asset', id, 'sha256 must be null or 64 lower-case hex digits'));
  }
  const license = parseLicense(fields.license, id, out);
  const parsedUrl = isName(version) ? checkUrl(url, version, id, out) : null;
  if (out.length !== before || license === null || parsedUrl === null) return null;
  const asset: ModelAsset = Object.freeze({
    id,
    role: role as AssetRole,
    file: file as string,
    version: version as string,
    url: url as string,
    fetchable: fetchable as boolean,
    bytes: bytes as number | null,
    sha256: digest as string | null,
    license,
  });
  return { asset, host: parsedUrl.hostname };
}

/** The model-vault manifest of one asset of known size and digest; the vault stores and locks per asset. */
export function assetManifest(
  set: Pick<ModelSet, 'family' | 'version'>,
  asset: ModelAsset & { bytes: number; sha256: string }
): ModelManifest {
  return Object.freeze({
    schema: 1 as const,
    family: set.family,
    version: `${set.version}.${asset.id}`,
    file: asset.file,
    sha256: asset.sha256,
    bytes: asset.bytes,
    sourceUrl: asset.url,
    license: asset.license,
  });
}

export const hasKnownSize = (asset: ModelAsset): asset is ModelAsset & { bytes: number; sha256: string } =>
  asset.bytes !== null && asset.sha256 !== null;

/** SHA-256 of the sorted asset digests joined by a line feed: the identity consent is given for. */
export function setDigest(digests: readonly string[]): string {
  const text = [...digests].sort().join('\n');
  return toHex(sha256(new TextEncoder().encode(text)));
}

export function validateModelSet(value: unknown, options: ValidateOptions = {}): SetValidation {
  try {
    return validateUnguarded(value, options);
  } catch {
    // Only a Proxy whose traps throw gets here: every plain read above is of a data property.
    return refuse([refusal('malformed', null, 'model set could not be read')]);
  }
}

function validateUnguarded(value: unknown, options: ValidateOptions): SetValidation {
  const allowedHosts = new Set((options.allowedHosts ?? []).map((h) => h.toLowerCase()));
  const plain = readPlain(value, SET_KEYS);
  if (!plain) return refuse([refusal('malformed', null, 'model set must be a plain object')]);
  if ('extra' in plain) return refuse([refusal('unknown-key', null, `unknown keys: ${plain.extra}`)]);
  const fields = plain.fields;
  if (fields.schema !== MODEL_SET_SCHEMA) {
    return refuse([refusal('unsupported-schema', null, `schema must be ${MODEL_SET_SCHEMA}`)]);
  }

  const out: SetRefusal[] = [];
  const { family, version, status, displayName, purpose, provider, backend } = fields;
  if (!isName(family)) out.push(refusal('bad-text', null, 'family must be a plain name'));
  if (!isName(version)) out.push(refusal('bad-text', null, 'version must be a plain name'));
  if (!MODEL_SET_STATUSES.includes(status as ModelSetStatus)) out.push(refusal('bad-text', null, 'status is invalid'));
  if (!isText(displayName, MAX_DISPLAY_NAME_CHARS)) out.push(refusal('bad-text', null, 'displayName is invalid'));
  if (!isText(purpose, MAX_PURPOSE_CHARS)) out.push(refusal('bad-text', null, 'purpose must be one short line'));
  if (!isText(provider, MAX_PROVIDER_CHARS)) out.push(refusal('bad-text', null, 'provider is invalid'));
  if (!MODEL_BACKENDS.includes(backend as ModelBackend)) out.push(refusal('bad-text', null, 'backend is invalid'));

  const rawAssets = readArray(fields.assets, MAX_SET_ASSETS);
  if (rawAssets === 'too-long') {
    out.push(refusal('too-many-assets', null, `a set lists at most ${MAX_SET_ASSETS} assets`));
    return refuse(out);
  }
  if (rawAssets === null || rawAssets.length === 0) {
    out.push(refusal('malformed', null, 'assets must be a non-empty plain array'));
    return refuse(out);
  }
  const parsed: ParsedAsset[] = [];
  rawAssets.forEach((raw, i) => {
    const asset = parseAsset(raw, i, out);
    if (asset) parsed.push(asset);
  });
  if (out.length > 0) return refuse(out);

  const ids = new Set<string>();
  const digests = new Set<string>();
  for (const { asset } of parsed) {
    if (ids.has(asset.id)) out.push(refusal('duplicate-asset', asset.id, 'asset id repeats'));
    ids.add(asset.id);
    if (asset.sha256 !== null) {
      if (digests.has(asset.sha256)) out.push(refusal('duplicate-asset', asset.id, 'asset digest repeats'));
      digests.add(asset.sha256);
    }
  }
  if (!parsed.some((p) => p.asset.role === 'weights')) out.push(refusal('no-weights', null, 'a set needs weights'));
  if (out.length > 0) return refuse(out);

  parsed.sort((a, b) => (a.asset.id < b.asset.id ? -1 : a.asset.id > b.asset.id ? 1 : 0));
  const assets = parsed.map((p) => p.asset);
  const setStatus = status as ModelSetStatus;
  const setFamily = family as string;
  const setVersion = version as string;

  const disabled: DisabledReason[] = [];
  if (setStatus === 'candidate-not-admitted') {
    disabled.push(reason('not-admitted', null, 'candidate model, not admitted'));
  }
  if (setStatus === 'test-fixture' && options.allowTestFixtures !== true) {
    disabled.push(reason('test-fixture-outside-tests', null, 'test fixture used outside tests'));
  }
  for (const { asset, host } of parsed) {
    if (asset.bytes === null) disabled.push(reason('unknown-size', asset.id, 'exact size is not known'));
    if (asset.sha256 === null) disabled.push(reason('unknown-digest', asset.id, 'SHA-256 is not known'));
    if (asset.license.weightsOrigin === '' || asset.license.spdx === 'unknown') {
      disabled.push(reason('unknown-provenance', asset.id, 'origin or license is not known'));
    }
    if (!allowedHosts.has(host.toLowerCase())) {
      disabled.push(reason('host-not-allowlisted', asset.id, `${host} is not an allowed download host`));
    }
    if (!asset.fetchable) disabled.push(reason('not-fetchable', asset.id, 'source of record only'));
    if (setStatus === 'admitted' && hasKnownSize(asset)) {
      const verdict = admission(assetManifest({ family: setFamily, version: setVersion }, asset));
      if (verdict.status !== 'admitted') {
        disabled.push(reason('not-admitted', asset.id, `license ${verdict.status}: ${verdict.reasons.join('; ')}`));
      }
    }
  }

  const known = assets.every((a) => a.sha256 !== null);
  const sized = assets.every((a) => a.bytes !== null);
  const set: ModelSet = Object.freeze({
    schema: MODEL_SET_SCHEMA,
    family: setFamily,
    version: setVersion,
    status: setStatus,
    displayName: displayName as string,
    purpose: purpose as string,
    provider: provider as string,
    backend: backend as ModelBackend,
    assets: Object.freeze(assets),
    setId: known ? setDigest(assets.map((a) => a.sha256 as string)) : null,
    sourceHosts: Object.freeze([...new Set(parsed.map((p) => p.host))].sort()),
    totalBytes: sized ? assets.reduce((sum, a) => sum + (a.bytes as number), 0) : null,
    disabled: Object.freeze(disabled),
  });
  return Object.freeze({ ok: true as const, set });
}

function refuse(refusals: readonly SetRefusal[]): SetValidation {
  return Object.freeze({ ok: false as const, refusals: Object.freeze([...refusals]) });
}
