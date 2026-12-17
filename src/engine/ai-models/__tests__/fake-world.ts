/**
 * PEWORK-1025: a fake device shared by any number of tabs: vault files, exclusive locks with a FIFO queue, a quota,
 * and a network that records EVERY call (open, next, abort) with the tab that made it. Nothing here does I/O.
 */
import { modelDirectory, type DiskView, type ModelManifest } from '../../../util/model-vault.ts';
import type { ModelNetwork, ModelStoragePort, ModelStream, TransportRequest } from '../vault-adapter.ts';

export type NetCall =
  | Readonly<{ kind: 'open'; tab: string; request: TransportRequest }>
  | Readonly<{ kind: 'next'; tab: string; url: string }>
  | Readonly<{ kind: 'abort'; tab: string; url: string }>;

export type Fault = Readonly<{
  /** Throw a network error after this many chunks. */
  failAfterChunks?: number;
  /** Serve this many extra bytes after the payload. */
  extraBytes?: number;
  /** Stop this many bytes short. */
  truncateBy?: number;
  /** Flip the first byte of the served copy. */
  flipFirstByte?: boolean;
}>;

type Stored = { data: Uint8Array | null; manifest: string | null };

const named = (name: string): Error => Object.assign(new Error(name), { name });

export class FakeWorld {
  readonly files = new Map<string, Stored>();
  readonly locks = new Map<string, { holder: string | null; queue: string[] }>();
  readonly net: NetCall[] = [];
  readonly storageCalls: string[] = [];
  readonly faults = new Map<string, Fault>();
  /** The largest size each file reached, by vault key. */
  readonly peakBytes = new Map<string, number>();
  /** The largest single chunk ever appended. */
  maxAppend = 0;
  chunkBytes = 100_000;
  /** When set, `append` throws an error of this name (for example `QuotaExceededError`). */
  appendError: string | null = null;
  free: number;
  private readonly serve: ReadonlyMap<string, Uint8Array>;

  constructor(serve: ReadonlyMap<string, Uint8Array>, free = 1 << 30) {
    this.serve = serve;
    this.free = free;
  }

  static key(file: ModelManifest): string {
    return `${modelDirectory(file)}/${file.file}`;
  }

  opens(tab?: string): TransportRequest[] {
    return this.net.flatMap((c) => (c.kind === 'open' && (tab === undefined || c.tab === tab) ? [c.request] : []));
  }

  private slot(file: ModelManifest): Stored {
    const key = FakeWorld.key(file);
    let s = this.files.get(key);
    if (!s) {
      s = { data: null, manifest: null };
      this.files.set(key, s);
    }
    return s;
  }

  /** What the browser does under storage pressure: the file and its manifest disappear. */
  evict(file: ModelManifest): void {
    const s = this.slot(file);
    this.free += s.data?.length ?? 0;
    s.data = null;
    s.manifest = null;
  }

  stored(file: ModelManifest): Stored {
    return this.slot(file);
  }

  private lock(name: string): { holder: string | null; queue: string[] } {
    let l = this.locks.get(name);
    if (!l) {
      l = { holder: null, queue: [] };
      this.locks.set(name, l);
    }
    return l;
  }

  heldLocks(): string[] {
    return [...this.locks].flatMap(([name, l]) => (l.holder !== null || l.queue.length > 0 ? [name] : []));
  }

  storage(tab: string): ModelStoragePort {
    const log = (what: string): void => void this.storageCalls.push(`${tab}:${what}`);
    return {
      readDisk: (file): DiskView => {
        log('readDisk');
        const s = this.slot(file);
        return { fileBytes: s.data ? s.data.length : null, manifestText: s.manifest };
      },
      removeModel: (file) => {
        log('removeModel');
        this.evict(file);
      },
      freeBytes: () => {
        log('freeBytes');
        return this.free;
      },
      append: (file, chunk) => {
        log('append');
        if (this.appendError !== null) throw named(this.appendError);
        this.maxAppend = Math.max(this.maxAppend, chunk.length);
        if (this.free < chunk.length) throw named('QuotaExceededError');
        const s = this.slot(file);
        const next = new Uint8Array((s.data?.length ?? 0) + chunk.length);
        if (s.data) next.set(s.data, 0);
        next.set(chunk, s.data?.length ?? 0);
        s.data = next;
        const key = FakeWorld.key(file);
        this.peakBytes.set(key, Math.max(this.peakBytes.get(key) ?? 0, next.length));
        this.free -= chunk.length;
      },
      writeManifest: (file, text) => {
        log('writeManifest');
        this.slot(file).manifest = text;
      },
      readChunk: (file, offset, length) => {
        log('readChunk');
        return (this.slot(file).data ?? new Uint8Array(0)).slice(offset, offset + length);
      },
      requestLock: (name) => {
        log('requestLock');
        const l = this.lock(name);
        if (l.holder === null) l.holder = tab;
        else l.queue.push(tab);
        return { granted: () => l.holder === tab };
      },
      releaseLock: (name) => {
        log('releaseLock');
        const l = this.lock(name);
        if (l.holder === tab) l.holder = l.queue.shift() ?? null;
        else l.queue = l.queue.filter((t) => t !== tab);
      },
    };
  }

  network(tab: string): ModelNetwork {
    return {
      open: (request): ModelStream => {
        this.net.push({ kind: 'open', tab, request });
        const source = this.serve.get(request.url);
        const fault = this.faults.get(request.url) ?? {};
        let data = source ? source.slice() : new Uint8Array(0);
        if (fault.flipFirstByte && data.length > 0) data[0] = (data[0] ?? 0) ^ 0xff;
        if (fault.truncateBy) data = data.slice(0, Math.max(0, data.length - fault.truncateBy));
        if (fault.extraBytes) {
          const longer = new Uint8Array(data.length + fault.extraBytes);
          longer.set(data, 0);
          longer.fill(7, data.length);
          data = longer;
        }
        let cursor = 0;
        let chunks = 0;
        let aborted = false;
        return {
          next: () => {
            this.net.push({ kind: 'next', tab, url: request.url });
            if (aborted) throw named('AbortError');
            if (fault.failAfterChunks !== undefined && chunks >= fault.failAfterChunks) throw named('NetworkError');
            if (cursor >= data.length) return null;
            const chunk = data.slice(cursor, cursor + this.chunkBytes);
            cursor += chunk.length;
            chunks++;
            return chunk;
          },
          abort: () => {
            this.net.push({ kind: 'abort', tab, url: request.url });
            aborted = true;
          },
        };
      },
    };
  }
}
