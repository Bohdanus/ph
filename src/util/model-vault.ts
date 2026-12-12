/**
 * Model vault (PEWORK-215): the shared store for ONNX model files, as a manifest schema, a classification of what
 * is on disk, the download protocol under a lock, an eviction plan and a license admission rule. Pure functions
 * and small state machines; nothing imports it yet and it touches no browser API (OPFS and Web Locks are behind
 * `VaultEnv`). See docs/briefs/model-vault.md.
 *
 * COMMIT. A model is `ready` only when its manifest exists, and the manifest is written last, after the byte
 * length and the SHA-256 of the whole file were checked. `FileSystemFileHandle.move()` exists in Chromium only, so
 * there is no rename: the bytes go to their final name and a file without a manifest is a partial download that
 * the next holder of the download lock deletes.
 *
 * HASH. The digest is computed while the bytes arrive, with the incremental `Sha256` of `./sha256.ts`, so the peak
 * memory of a download or of a later check is one chunk, not the model (`crypto.subtle.digest` takes the whole buffer).
 */
import { Sha256, toHex } from './sha256.ts';

export const KIB = 1024;
export const MIB = 1024 * KIB;

export const MANIFEST_SCHEMA = 1;
/** Quota kept free of everything a download writes. */
export const VAULT_HEADROOM_BYTES = 64 * MIB;
/** Versions of one model family kept at most. */
export const MAX_VERSIONS_PER_FAMILY = 2;
/** The chunk a download or a check processes at a time. */
export const VAULT_CHUNK_BYTES = 1 * MIB;
/** The largest model accepted (a 32-bit file length). */
export const MAX_MODEL_BYTES = 2 ** 31 - 1;

export type LicenseInfo = Readonly<{
  /** SPDX identifier of the weights' license, or `unknown`. */
  spdx: string;
  commercialUse: 'yes' | 'no' | 'unknown';
  /** Where the original weights came from, for a repackaged file: a URL or a name. */
  weightsOrigin: string;
  /**
   * `documented`: the datasets are named and their terms were read. `undocumented`: the card names none.
   * `unknown`: named, but their terms were not read or are unclear.
   */
  trainingData: 'documented' | 'undocumented' | 'unknown';
  /** ISO date the license was read from the model card; empty when it was not. */
  reviewedOn: string;
}>;

export type ModelManifest = Readonly<{
  schema: typeof MANIFEST_SCHEMA;
  family: string;
  version: string;
  file: string;
  /** Lower-case hex SHA-256 of the whole file. */
  sha256: string;
  bytes: number;
  sourceUrl: string;
  license: LicenseInfo;
}>;

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const HASH = /^[0-9a-f]{64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export type Validation = Readonly<{ ok: true; manifest: ModelManifest }> | Readonly<{ ok: false; errors: string[] }>;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Check an unknown value (parsed JSON) against the manifest schema. */
export function validateManifest(value: unknown): Validation {
  const errors: string[] = [];
  if (!isRecord(value)) return { ok: false, errors: ['manifest is not an object'] };
  if (value.schema !== MANIFEST_SCHEMA) errors.push(`schema must be ${MANIFEST_SCHEMA}`);
  for (const key of ['family', 'version', 'file'] as const) {
    const v = value[key];
    if (typeof v !== 'string' || !NAME.test(v) || v.includes('..')) errors.push(`${key} must be a plain name`);
  }
  if (typeof value.sha256 !== 'string' || !HASH.test(value.sha256))
    errors.push('sha256 must be 64 lower-case hex digits');
  // Number.isInteger is false for anything that is not a number, so no separate type check is needed.
  const bytes = value.bytes as number;
  if (!Number.isInteger(bytes) || bytes < 1 || bytes > MAX_MODEL_BYTES) {
    errors.push(`bytes must be an integer from 1 to ${MAX_MODEL_BYTES}`);
  }
  if (typeof value.sourceUrl !== 'string' || !isHttps(value.sourceUrl)) errors.push('sourceUrl must be an https URL');
  const license = value.license;
  if (!isRecord(license)) {
    errors.push('license is missing');
  } else {
    if (typeof license.spdx !== 'string' || license.spdx === '') errors.push('license.spdx must be a non-empty string');
    if (!['yes', 'no', 'unknown'].includes(String(license.commercialUse)))
      errors.push('license.commercialUse is invalid');
    if (typeof license.weightsOrigin !== 'string') errors.push('license.weightsOrigin must be a string');
    if (!['documented', 'undocumented', 'unknown'].includes(String(license.trainingData))) {
      errors.push('license.trainingData is invalid');
    }
    if (typeof license.reviewedOn !== 'string' || (license.reviewedOn !== '' && !isIsoDate(license.reviewedOn))) {
      errors.push('license.reviewedOn must be empty or an ISO date');
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, manifest: value as unknown as ModelManifest };
}

/** `YYYY-MM-DD` that is a real calendar day. */
function isIsoDate(text: string): boolean {
  if (!DATE.test(text)) return false;
  const [year, month, day] = text.split('-').map(Number) as [number, number, number];
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  // A month or day out of range rolls the date into another month; two digits cannot roll it a whole year.
  return date.getUTCMonth() === month - 1;
}

function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

export type Admission = Readonly<{ status: 'admitted' | 'blocked' | 'needs-review'; reasons: string[] }>;

/**
 * Whether a model may be offered. Admitted: a known license, commercial use allowed, read from the model card (a
 * review date), and training data whose terms were read. Blocked: commercial use is not allowed. Anything else
 * needs a review first.
 */
export function admission(manifest: ModelManifest): Admission {
  const l = manifest.license;
  if (l.commercialUse === 'no') return { status: 'blocked', reasons: [`${l.spdx} does not allow commercial use`] };
  const reasons: string[] = [];
  if (l.spdx === 'unknown') reasons.push('license is unknown');
  if (l.commercialUse === 'unknown') reasons.push('commercial use is not established');
  if (l.reviewedOn === '') reasons.push('license was not read from the model card');
  if (l.trainingData !== 'documented') reasons.push('training data terms are not established');
  return reasons.length > 0 ? { status: 'needs-review', reasons } : { status: 'admitted', reasons: [] };
}

export const modelDirectory = (m: Pick<ModelManifest, 'family' | 'version'>): string =>
  `models/${m.family}/${m.version}`;
export const downloadLockName = (m: Pick<ModelManifest, 'family' | 'version'>): string =>
  `model-download:${m.family}/${m.version}`;
/** A session holds this lock shared while it uses the model; deleting needs it exclusive. */
export const useLockName = (m: Pick<ModelManifest, 'family' | 'version'>): string =>
  `model-use:${m.family}/${m.version}`;

// ---------------------------------------------------------------------------------------------
// What is on disk

export type DiskView = Readonly<{
  /** Bytes of the model file, or null when there is none. */
  fileBytes: number | null;
  /** Text of the manifest file, or null when there is none. */
  manifestText: string | null;
}>;

export type VaultState = 'absent' | 'evicted' | 'partial' | 'ready' | 'corrupt';

/**
 * What the vault holds for a model. `ready`: a manifest equal to the expected one and a file of its length.
 * `partial`: a file with no valid manifest (a download that never finished). `corrupt`: a manifest whose file has
 * another length, or a manifest that is not the expected one. `evicted`: nothing on disk for a model that was
 * ready before (the browser took it). `absent`: nothing, and never held. A manifest that does not parse, with no
 * file, counts as nothing.
 */
export function classifyDisk(expected: ModelManifest, disk: DiskView, wasReady = false): VaultState {
  const noManifest = disk.manifestText === null;
  if (disk.fileBytes === null && noManifest) return wasReady ? 'evicted' : 'absent';
  let manifest: Validation | null = null;
  if (disk.manifestText !== null) {
    try {
      manifest = validateManifest(JSON.parse(disk.manifestText));
    } catch {
      manifest = null;
    }
  }
  if (manifest === null || !manifest.ok) return disk.fileBytes === null ? (wasReady ? 'evicted' : 'absent') : 'partial';
  if (disk.fileBytes === null) return 'evicted';
  const same =
    manifest.manifest.sha256 === expected.sha256 &&
    manifest.manifest.bytes === expected.bytes &&
    manifest.manifest.family === expected.family &&
    manifest.manifest.version === expected.version &&
    manifest.manifest.file === expected.file;
  return same && disk.fileBytes === expected.bytes ? 'ready' : 'corrupt';
}

// ---------------------------------------------------------------------------------------------
// Download protocol

/** A condition a step waits for before it may run. */
export type Wait = () => boolean;

export type EnsureResult = 'ready' | 'not-admitted' | 'no-space' | 'offline' | 'corrupt' | 'cancelled' | 'failed';

export interface VaultEnv {
  readDisk(): DiskView;
  /** Remove the model file and its manifest, the manifest first: a kill in between then leaves a `partial` file. */
  removeModel(): void;
  freeBytes(): number;
  /** Ask for the exclusive download lock; the returned `granted` becomes true when it is ours. */
  requestDownloadLock(): { granted: Wait };
  releaseDownloadLock(): void;
  /** Open the download stream. */
  openStream(): void;
  /** The next chunk of the download, or null at the end; throws on a network error. */
  fetchNext(): Uint8Array | null;
  /** Append to the model file; throws `QuotaExceededError` when the quota is used up. */
  append(chunk: Uint8Array): void;
  /** Write the manifest, the last step of a download. */
  writeManifest(text: string): void;
  progress(loaded: number, total: number): void;
  cancelled(): boolean;
}

const errorName = (error: unknown): string =>
  typeof error === 'object' && error !== null && 'name' in error ? String((error as { name: unknown }).name) : '';

/**
 * Make the model ready: nothing to do if it is, otherwise take the download lock, look again (another tab may have
 * finished while this one waited), delete what a killed download left, check the quota, stream the bytes into the
 * file while hashing them, and write the manifest if the length and the digest are right. Yields between storage
 * and network calls (and a `Wait` while the lock is requested) so that other tabs can run.
 */
export function* ensureModel(env: VaultEnv, spec: ModelManifest): Generator<Wait | undefined, EnsureResult> {
  if (admission(spec).status !== 'admitted') return 'not-admitted';
  if (classifyDisk(spec, env.readDisk()) === 'ready') return 'ready';
  yield;
  const lock = env.requestDownloadLock();
  yield lock.granted;
  try {
    const disk = env.readDisk();
    yield;
    if (classifyDisk(spec, disk) === 'ready') return 'ready';
    if (disk.fileBytes !== null || disk.manifestText !== null) {
      env.removeModel();
      yield;
    }
    if (env.freeBytes() < spec.bytes + VAULT_HEADROOM_BYTES) return 'no-space';
    yield;
    env.openStream();
    const hash = new Sha256();
    let written = 0;
    for (;;) {
      if (env.cancelled()) {
        env.removeModel();
        return 'cancelled';
      }
      let chunk: Uint8Array | null;
      try {
        chunk = env.fetchNext();
      } catch {
        env.removeModel();
        return 'offline';
      }
      yield;
      if (chunk === null) break;
      try {
        env.append(chunk);
      } catch (error) {
        env.removeModel();
        return errorName(error) === 'QuotaExceededError' ? 'no-space' : 'failed';
      }
      hash.update(chunk);
      written += chunk.length;
      env.progress(written, spec.bytes);
      yield;
      if (written > spec.bytes) break;
    }
    if (toHex(hash.digest()) !== spec.sha256) {
      env.removeModel();
      return 'corrupt';
    }
    env.writeManifest(JSON.stringify(spec));
    yield;
    return 'ready';
  } finally {
    env.releaseDownloadLock();
  }
}

/** Read access for a check of the file on disk. */
export interface ReadEnv {
  readChunk(offset: number, length: number): Uint8Array;
}

/**
 * Hash the file on disk, a chunk at a time, and compare with the manifest: the check for a flipped bit that the
 * length alone cannot see. Yields after every chunk; the memory is one chunk.
 */
export function* verifyFile(
  env: ReadEnv,
  spec: ModelManifest,
  chunkBytes = VAULT_CHUNK_BYTES
): Generator<void, 'ok' | 'corrupt'> {
  const hash = new Sha256();
  for (let offset = 0; offset < spec.bytes; offset += chunkBytes) {
    const length = Math.min(chunkBytes, spec.bytes - offset);
    const chunk = env.readChunk(offset, length);
    if (chunk.length !== length) return 'corrupt';
    hash.update(chunk);
    yield;
  }
  return toHex(hash.digest()) === spec.sha256 ? 'ok' : 'corrupt';
}

/** Run a step generator to its result with nothing else interleaved. */
export function runToEnd<T>(steps: Generator<unknown, T>): T {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
  }
}

// ---------------------------------------------------------------------------------------------
// Eviction

export type VaultEntry = Readonly<{
  family: string;
  version: string;
  bytes: number;
  /** Milliseconds since the epoch, or any increasing counter. */
  lastUsed: number;
  /** A session holds the use lock. */
  inUse: boolean;
}>;

export type EvictionPlan = Readonly<{
  /** Entries to delete, in order. */
  evict: readonly VaultEntry[];
  /** True when room could not be made: every candidate is in use or there is not enough to free. */
  blocked: boolean;
}>;

const sameEntry = (a: VaultEntry, b: { family: string; version: string }): boolean =>
  a.family === b.family && a.version === b.version;

/**
 * Which entries to delete before storing `incoming`. Each family keeps at most `maxVersions` versions, the
 * incoming one included: the least recently used others go first. Then, if the free bytes do not cover the incoming
 * bytes plus the headroom, the least recently used of the remaining entries (any family, the replaced version
 * excepted) go until they do. A model in use is never
 * deleted, and neither is the incoming one (a version being replaced is deleted by the download itself).
 */
export function planEviction(
  entries: readonly VaultEntry[],
  incoming: { family: string; version: string; bytes: number },
  freeBytes: number,
  maxVersions = MAX_VERSIONS_PER_FAMILY,
  headroom = VAULT_HEADROOM_BYTES
): EvictionPlan {
  const others = entries.filter((e) => !sameEntry(e, incoming));
  const evict: VaultEntry[] = [];
  let blocked = false;
  const lru = (a: VaultEntry, b: VaultEntry): number => a.lastUsed - b.lastUsed;

  const sameFamily = others.filter((e) => e.family === incoming.family).sort(lru);
  let excess = sameFamily.length + 1 - maxVersions;
  for (const entry of sameFamily) {
    if (excess <= 0) break;
    if (entry.inUse) continue;
    evict.push(entry);
    excess--;
  }
  if (excess > 0) blocked = true;

  let free = freeBytes + evict.reduce((sum, e) => sum + e.bytes, 0);
  const need = incoming.bytes + headroom;
  if (free < need) {
    const rest = others.filter((e) => !evict.includes(e) && !e.inUse).sort(lru);
    for (const entry of rest) {
      if (free >= need) break;
      evict.push(entry);
      free += entry.bytes;
    }
    if (free < need) blocked = true;
  }
  return { evict, blocked };
}
