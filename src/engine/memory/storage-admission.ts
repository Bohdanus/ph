import { checkedBytes } from './architecture-workspace-memory-ledger.ts';

export type StorageEstimate = Readonly<{ quota?: number; usage?: number }>;

export type StorageWriteEstimate =
  Readonly<{ status: 'unknown' }> | Readonly<{ status: 'fits' | 'short'; availableBytes: number }>;

/** A browser estimate can inform a warning. The IndexedDB write is the authoritative admission. */
export function assessStorageWrite(bytes: number, estimate?: StorageEstimate): StorageWriteEstimate {
  checkedBytes(bytes, 'storage write bytes');
  const { quota, usage } = estimate ?? {};
  if (
    quota === undefined ||
    usage === undefined ||
    !Number.isSafeInteger(quota) ||
    !Number.isSafeInteger(usage) ||
    quota < 0 ||
    usage < 0 ||
    usage > quota
  ) {
    return { status: 'unknown' };
  }
  const availableBytes = quota - usage;
  return { status: bytes <= availableBytes ? 'fits' : 'short', availableBytes };
}
