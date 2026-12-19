/**
 * Advisory origin-storage admission. Browser estimates are approximate and may change
 * concurrently. A successful check never guarantees an IndexedDB write will succeed.
 */
export type StorageEstimateFn = () => Promise<{ quota?: number; usage?: number }>;
export type StorageAdmissionOptions = Readonly<{
  estimate?: StorageEstimateFn;
  maxWriteBytes?: number;
  minimumHeadroomBytes?: number;
}>;

export class StorageAdmissionError extends Error {
  constructor(readonly code: 'invalid' | 'unknown' | 'quota', message: string) {
    super(message);
    this.name = 'StorageAdmissionError';
  }
}

const MiB = 1024 * 1024;
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

export async function admitStorageWrite(bytes: number, options: StorageAdmissionOptions = {}): Promise<void> {
  const max = options.maxWriteBytes ?? 256 * MiB;
  const minimum = options.minimumHeadroomBytes ?? 64 * MiB;
  if (!count(bytes) || !count(max) || !count(minimum) || bytes > max) {
    throw new StorageAdmissionError('invalid', 'Storage write exceeds the configured bound');
  }
  const estimate = options.estimate ??
    (typeof navigator !== 'undefined' && navigator.storage?.estimate
      ? () => navigator.storage.estimate()
      : undefined);
  if (!estimate) throw new StorageAdmissionError('unknown', 'Storage quota is unavailable');
  const { quota, usage } = await estimate();
  if (!count(quota) || !count(usage) || usage > quota) {
    throw new StorageAdmissionError('unknown', 'Storage quota estimate is unavailable or invalid');
  }
  // Keep at least a quarter of origin quota unused, plus a fixed floor when possible.
  const headroom = Math.max(minimum, Math.ceil(quota / 4));
  const usable = Math.max(0, quota - usage - headroom);
  if (bytes > usable || (bytes > 0 && usable === 0)) {
    throw new StorageAdmissionError('quota', 'Insufficient estimated origin storage');
  }
}
