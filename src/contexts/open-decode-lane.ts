/**
 * PEWORK-1504: the one custody shared by File > Open and drag-and-drop, so two large images are never decoded at
 * once. A claim is held from the start of the decode until the decoded image has been published or refused: an
 * `<img>` may defer its pixel decode to the `createImageBitmap` that publishing runs, so ending custody at the
 * loader's promise would let the next decode overlap it.
 *
 * At most one request waits, as its `File` alone. The latest approved file wins: it replaces the waiting one, and
 * the result of the one being decoded is discarded unpublished.
 */
import type { ImageUploadResponse } from './useFile.tsx';

/** `replaced`: a later file was chosen. `overtaken`: the document changed before this file could be decoded. */
export type OpenDropReason = 'replaced' | 'overtaken' | 'failed';

export interface OpenClaim {
  readonly data: ImageUploadResponse;
  /** False once a newer approved file has been chosen, or the owner is gone. */
  isLatest: () => boolean;
  /** Ends the custody, so a waiting file starts decoding. Safe to call twice. */
  release: () => void;
}

export interface OpenDecodeLane {
  /**
   * Resolves with the claim on this file's decoded data, or `null` when it was dropped. Rejects when the decode
   * fails. `isWanted` is asked before the decode starts, which for a waiting file is when its turn comes.
   */
  enter: (file: File, isWanted: () => boolean) => Promise<OpenClaim | null>;
  mount: () => void;
  /** Settles the waiting request and forgets its file. A decode already running cannot be stopped; it is discarded. */
  unmount: () => void;
}

interface LaneReports {
  dropped: (fileName: string, reason: OpenDropReason) => void;
  /** A request started on an idle lane: earlier reports are about finished business. */
  started: () => void;
}

interface Waiting {
  file: File;
  sequence: number;
  isWanted: () => boolean;
  settle: (claim: OpenClaim | null) => void;
  fail: (error: unknown) => void;
}

/** Frees the pixels of a result that nothing else has seen. */
function discard(data: ImageUploadResponse) {
  if ('image' in data) {
    data.image.removeAttribute?.('src');
    return;
  }
  if (!('document' in data)) return;
  for (const layer of Object.values(data.document.layers)) {
    const raster = layer.bitmap as { getContext?: unknown; width: number; height: number } | null | undefined;
    if (!raster?.getContext) continue;
    raster.width = 0;
    raster.height = 0;
  }
}

export function createOpenDecodeLane(
  decode: (file: File) => Promise<ImageUploadResponse>,
  reports: LaneReports
): OpenDecodeLane {
  let busy = false;
  let mounted = true;
  let latest = 0;
  let waiting: Waiting | null = null;

  async function run(file: File, sequence: number): Promise<OpenClaim | null> {
    busy = true;
    const isLatest = () => mounted && sequence === latest;
    let data: ImageUploadResponse;
    try {
      data = await decode(file);
    } catch (error) {
      const current = isLatest();
      next();
      if (current) {
        reports.dropped(file.name, 'failed');
        throw error;
      }
      console.error('Failed to load image:', error);
      if (mounted) reports.dropped(file.name, 'replaced');
      return null;
    }
    if (!isLatest()) {
      discard(data);
      if (mounted) reports.dropped(file.name, 'replaced');
      next();
      return null;
    }
    let released = false;
    return {
      data,
      isLatest,
      release: () => {
        if (released) return;
        released = true;
        next();
      },
    };
  }

  function next() {
    busy = false;
    const request = waiting;
    waiting = null;
    if (!request) return;
    if (!request.isWanted()) {
      reports.dropped(request.file.name, 'overtaken');
      request.settle(null);
      return;
    }
    run(request.file, request.sequence).then(request.settle, request.fail);
  }

  return {
    enter: (file, isWanted) => {
      if (!mounted) return Promise.resolve(null);
      // A request that can no longer open supersedes nothing.
      if (!isWanted()) {
        reports.dropped(file.name, 'overtaken');
        return Promise.resolve(null);
      }
      const sequence = ++latest;
      if (!busy) {
        reports.started();
        return run(file, sequence);
      }
      if (waiting) {
        reports.dropped(waiting.file.name, 'replaced');
        waiting.settle(null);
      }
      return new Promise((settle, fail) => {
        waiting = { file, sequence, isWanted, settle, fail };
      });
    },
    mount: () => {
      mounted = true;
    },
    unmount: () => {
      mounted = false;
      const request = waiting;
      waiting = null;
      request?.settle(null);
    },
  };
}

const heldUploads = new WeakMap<ImageUploadResponse, () => void>();

/** Keeps the custody with the data a picker request resolved with, until `publishUpload` has published it. */
export function holdUpload(data: ImageUploadResponse, release: () => void) {
  heldUploads.set(data, release);
}

/** Publishes what a picker request resolved with, then ends its custody, however publishing went. */
export async function publishUpload<T>(data: ImageUploadResponse, publish: () => Promise<T>): Promise<T> {
  try {
    return await publish();
  } finally {
    const release = heldUploads.get(data);
    heldUploads.delete(data);
    release?.();
  }
}
