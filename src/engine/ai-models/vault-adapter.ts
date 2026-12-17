/**
 * PEWORK-1025: the seam between the consent session and the model vault (ADR 0008).
 *
 * The vault's `ensureModel` already does the transfer correctly: one exclusive lock per model file
 * (`downloadLockName`), a re-read of the disk after the lock is granted (so a second tab finds the file ready and
 * fetches nothing), cleanup of partial files, a quota check, incremental SHA-256 while the bytes arrive, and the
 * manifest written last. This adapter builds its `VaultEnv` for one asset from two ports, adds what the vault leaves to
 * its environment, and reports why a `corrupt` result happened:
 *
 * - the request is fixed: GET, no credentials, no referrer, no redirects, no cache, nothing but the pinned URL (no
 *   image data can be attached: the port takes no body);
 * - chunks are bounded to `VAULT_CHUNK_BYTES`, and a stream that runs past the pinned length is cut one byte past it
 *   and aborted, so at most one extra byte reaches storage before the vault rejects it;
 * - the stream is aborted on every exit that is not a complete download.
 */
import {
  VAULT_CHUNK_BYTES,
  downloadLockName,
  type DiskView,
  type ModelManifest,
  type ReadEnv,
  type VaultEnv,
  type Wait,
} from '../../util/model-vault.ts';

/** The only request shape a model download may use. The real transport must pass these to `fetch` unchanged. */
export type TransportRequest = Readonly<{
  url: string;
  method: 'GET';
  credentials: 'omit';
  referrerPolicy: 'no-referrer';
  redirect: 'error';
  cache: 'no-store';
  mode: 'cors';
  /** Exact bytes expected; the transport may use it to refuse early, the adapter enforces it regardless. */
  expectedBytes: number;
  sha256: string;
}>;

export interface ModelStream {
  /** The next chunk, or null at the end; throws on a network error. */
  next(): Uint8Array | null;
  /** Stop the transfer; idempotent. */
  abort(): void;
}

/** Every network access of a model download goes through this one method. */
export interface ModelNetwork {
  open(request: TransportRequest): ModelStream;
}

/** Storage and locks, per vault manifest (one per asset). The real implementation is OPFS plus Web Locks. */
export interface ModelStoragePort {
  readDisk(file: ModelManifest): DiskView;
  /** Remove the file and its manifest, the manifest first. */
  removeModel(file: ModelManifest): void;
  freeBytes(): number;
  /** Throws `QuotaExceededError` when the quota is used up. */
  append(file: ModelManifest, chunk: Uint8Array): void;
  writeManifest(file: ModelManifest, text: string): void;
  readChunk(file: ModelManifest, offset: number, length: number): Uint8Array;
  /** Ask for an exclusive lock; `granted` becomes true when it is ours. */
  requestLock(name: string): { granted: Wait };
  /** Release a held lock or withdraw a pending request. */
  releaseLock(name: string): void;
}

export const TRANSPORT_DEFAULTS = Object.freeze({
  method: 'GET',
  credentials: 'omit',
  referrerPolicy: 'no-referrer',
  redirect: 'error',
  cache: 'no-store',
  mode: 'cors',
} as const);

export type IntegrityFault = 'oversize' | 'truncated' | 'digest-mismatch';

export type AssetDownload = Readonly<{
  env: VaultEnv;
  /** Why a `corrupt` result happened, from the bytes the adapter saw. */
  integrityFault(): IntegrityFault;
  /** Whether the network port was opened for this asset. */
  opened(): boolean;
  /** Whether `network.open` threw (it runs outside the vault's own catch). */
  openFailed(): boolean;
  /** Abort the stream (if open) and release or withdraw the lock (if requested). Idempotent. */
  dispose(): void;
}>;

export function createAssetDownload(
  storage: ModelStoragePort,
  network: ModelNetwork,
  file: ModelManifest,
  hooks: Readonly<{ cancelled: () => boolean; progress: (loaded: number, total: number) => void }>
): AssetDownload {
  const lockName = downloadLockName(file);
  let stream: ModelStream | null = null;
  let lockOutstanding = false;
  let received = 0;
  let pending: Uint8Array | null = null;
  let oversize = false;
  let ended = false;
  let opened = false;
  let openFailed = false;

  const abortStream = (): void => {
    if (stream !== null) {
      stream.abort();
      stream = null;
    }
  };

  const env: VaultEnv = {
    readDisk: () => storage.readDisk(file),
    removeModel: () => storage.removeModel(file),
    freeBytes: () => storage.freeBytes(),
    requestDownloadLock: () => {
      lockOutstanding = true;
      return storage.requestLock(lockName);
    },
    releaseDownloadLock: () => {
      if (!lockOutstanding) return;
      lockOutstanding = false;
      storage.releaseLock(lockName);
    },
    openStream: () => {
      received = 0;
      pending = null;
      oversize = false;
      ended = false;
      opened = true;
      try {
        stream = network.open(
          Object.freeze({ url: file.sourceUrl, ...TRANSPORT_DEFAULTS, expectedBytes: file.bytes, sha256: file.sha256 })
        );
      } catch (error) {
        openFailed = true;
        throw error;
      }
    },
    fetchNext: () => {
      if (pending === null || pending.length === 0) {
        if (stream === null) return null;
        const chunk = stream.next();
        if (chunk === null) {
          ended = true;
          stream = null;
          return null;
        }
        const before = received;
        received += chunk.length;
        if (received > file.bytes) {
          // Keep exactly one byte past the pinned length: enough for the vault to see the overrun, no more.
          oversize = true;
          pending = chunk.subarray(0, file.bytes + 1 - before);
          abortStream();
        } else {
          pending = chunk;
        }
      }
      const out = pending.subarray(0, VAULT_CHUNK_BYTES);
      pending = pending.subarray(out.length);
      return out;
    },
    append: (chunk) => storage.append(file, chunk),
    writeManifest: (text) => {
      abortStream();
      storage.writeManifest(file, text);
    },
    progress: (loaded, total) => hooks.progress(loaded, total),
    cancelled: () => hooks.cancelled(),
  };

  return Object.freeze({
    env,
    integrityFault: (): IntegrityFault =>
      oversize ? 'oversize' : ended && received < file.bytes ? 'truncated' : 'digest-mismatch',
    opened: () => opened,
    openFailed: () => openFailed,
    dispose: () => {
      abortStream();
      env.releaseDownloadLock();
    },
  });
}

/** Read access to one stored asset, for `verifyFile`. */
export const readEnvFor = (storage: ModelStoragePort, file: ModelManifest): ReadEnv => ({
  readChunk: (offset, length) => storage.readChunk(file, offset, length),
});
