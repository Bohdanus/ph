/**
 * PEWORK-1025: the consent ledger (ADR 0008).
 *
 * A consent record says: this browsing session (one tab) answered Download for this set, these missing files and this
 * many bytes. It authorises downloads only for the session that gave it, so a racing tab never consents for another
 * tab even when the storage behind the ledger is shared. A record is single-use: it is consumed when the set becomes
 * ready (so a re-download after eviction asks again), revoked on Cancel, on Dismiss of a failure and when a silent
 * download starts; after a failure it stays until then, so an explicit Retry of the same or a smaller question does
 * not ask again.
 *
 * PRODUCTION IS MEMORY-ONLY (the default storage): consent lives as long as the tab, so a reload is a new session by
 * construction. The storage port exists for tests (shared storage proves the per-session rule). Whatever storage
 * returns is untrusted: a record that does not parse, does not match the schema, or a read that throws is no consent.
 */
import { consentCovers } from './plan.ts';
import type { ConsentKey } from './types.ts';

export interface ConsentStorage {
  read(key: string): string | null;
  write(key: string, value: string): void;
  remove(key: string): void;
}

export const CONSENT_STORAGE_PREFIX = 'ph.model-consent.v1:';
const HASH = /^[0-9a-f]{64}$/;
const MAX_RECORD_CHARS = 8192;

export type ConsentRecord = Readonly<{
  v: 1;
  sessionId: string;
  key: ConsentKey;
  /** Milliseconds since the epoch, from the injected clock. */
  grantedAt: number;
}>;

export function memoryConsentStorage(): ConsentStorage & { entries(): ReadonlyMap<string, string> } {
  const map = new Map<string, string>();
  return {
    read: (key) => map.get(key) ?? null,
    write: (key, value) => void map.set(key, value),
    remove: (key) => void map.delete(key),
    entries: () => new Map(map),
  };
}

function parseRecord(text: string | null): ConsentRecord | null {
  if (text === null || text.length > MAX_RECORD_CHARS) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const r = value as Record<string, unknown>;
  const key = r.key as Record<string, unknown> | null | undefined;
  if (r.v !== 1 || typeof r.sessionId !== 'string' || r.sessionId === '' || !Number.isFinite(r.grantedAt)) return null;
  if (typeof key !== 'object' || key === null) return null;
  const { setId, digests, totalBytes } = key;
  if (typeof setId !== 'string' || !HASH.test(setId)) return null;
  if (!Number.isSafeInteger(totalBytes) || (totalBytes as number) < 1) return null;
  if (!Array.isArray(digests) || digests.length === 0 || !digests.every((d) => typeof d === 'string' && HASH.test(d))) {
    return null;
  }
  return Object.freeze({
    v: 1,
    sessionId: r.sessionId,
    grantedAt: r.grantedAt as number,
    key: Object.freeze({ setId, digests: Object.freeze([...(digests as string[])]), totalBytes: totalBytes as number }),
  });
}

export class ConsentLedger {
  private readonly sessionId: string;
  private readonly storage: ConsentStorage;
  private readonly now: () => number;

  constructor(sessionId: string, storage: ConsentStorage = memoryConsentStorage(), now: () => number = () => 0) {
    this.sessionId = sessionId;
    this.storage = storage;
    this.now = now;
  }

  private slot(setId: string): string {
    // One slot per session and set: a racing tab's answer neither counts for this tab nor overwrites its record.
    return `${CONSENT_STORAGE_PREFIX}${encodeURIComponent(this.sessionId)}:${setId}`;
  }

  /** Record that this session answered Download for exactly `key`. Replaces this session's earlier record for the set. */
  grant(key: ConsentKey): void {
    const record: ConsentRecord = { v: 1, sessionId: this.sessionId, key, grantedAt: this.now() };
    this.storage.write(this.slot(key.setId), JSON.stringify(record));
  }

  /** The record this session holds for the set, or null (another session's record is not ours). */
  recordFor(setId: string): ConsentRecord | null {
    let text: string | null;
    try {
      text = this.storage.read(this.slot(setId));
    } catch {
      return null;
    }
    const record = parseRecord(text);
    return record !== null && record.sessionId === this.sessionId && record.key.setId === setId ? record : null;
  }

  /** Whether this session has consented to a question that covers `key`. */
  covers(key: ConsentKey): boolean {
    const record = this.recordFor(key.setId);
    return record !== null && consentCovers(record.key, key);
  }

  /** The set became ready: the consent is used up. Only this session's record is removed. */
  consume(setId: string): void {
    if (this.recordFor(setId) !== null) this.storage.remove(this.slot(setId));
  }

  /** The user cancelled: forget this session's consent for the set. */
  revoke(setId: string): void {
    this.consume(setId);
  }
}
