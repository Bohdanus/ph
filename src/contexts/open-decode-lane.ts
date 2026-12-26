/**
 * PEWORK-1504: the one custody shared by File > Open and drag-and-drop, so two large images are never decoded at
 * once. A claim is held from the start of the decode until the decoded image has been published or refused: an
 * `<img>` may defer its pixel decode to the `createImageBitmap` that publishing runs, so ending custody at the
 * loader's promise would let the next decode overlap it.
 *
 * At most one request waits, as its `File` alone. The latest approved file wins: it replaces the waiting one, and
 * the one being loaded neither asks anything nor publishes. Elapsed time never ends a custody: a load may be stuck
 * and still holding its memory, so after `OPEN_STUCK_AFTER_MS` the user is only told that a reload is needed.
 */
import type { ReplacementApproval } from './UnsavedChangesContext.tsx';
import type { ImageUploadResponse } from './useFile.tsx';

/** How long a chosen file waits behind one that has not finished, before the user is told to reload. */
export const OPEN_STUCK_AFTER_MS = 60_000;

/** `replaced`: a later file was chosen. `overtaken`: the document changed before this file could be decoded. */
export type OpenDropReason = 'replaced' | 'overtaken' | 'failed';

export interface OpenClaim {
  readonly data: ImageUploadResponse;
  /** The approval to publish under. Once a later file has been chosen it neither asks anything nor allows it. */
  guard: (approval?: ReplacementApproval) => ReplacementApproval;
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
  /** The file a chosen one is waiting behind, or null when nothing waits. */
  waiting: (fileName: string | null) => void;
  /** The file waited on has taken too long: only its finishing, or a reload, opens another. */
  stuck: (fileName: string) => void;
  /** A request started on an idle lane: earlier reports are about finished business. */
  started: () => void;
}

interface Chosen {
  name: string;
  identity: string;
}

interface Waiting {
  file: File;
  sequence: number;
  isWanted: () => boolean;
  settle: (claim: OpenClaim | null) => void;
  fail: (error: unknown) => void;
}

/** Tells one chosen file from another without keeping hold of it. */
const identityOf = (file: File) => `${file.size}:${file.lastModified}:${file.name}`;

/** Frees the pixels of a result that no document holds. */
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
  let mounted = true;
  let latest = 0;
  let latestIdentity = '';
  /** The name of the file that has the custody, or null when the lane is idle. */
  let holder: string | null = null;
  let waiting: Waiting | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The holder has been waited on for the whole bound. */
  let overdue = false;

  /** Names a superseded file, unless the file that superseded it is the same one. */
  function replaced({ name, identity }: Chosen) {
    if (identity !== latestIdentity) reports.dropped(name, 'replaced');
  }

  function stopWaitClock() {
    clearTimeout(timer);
    timer = undefined;
    overdue = false;
  }

  function reportOverdue() {
    overdue = true;
    if (holder !== null && waiting) reports.stuck(holder);
  }

  function claimOn(data: ImageUploadResponse, chosen: Chosen, isLatest: () => boolean): OpenClaim {
    let released = false;
    let refused = false;
    const stillLatest = () => {
      if (isLatest()) return true;
      refused = true;
      return false;
    };
    return {
      data,
      guard: (approval) => ({
        isCurrent: () => stillLatest() && (approval?.isCurrent() ?? true),
        renew: async () => stillLatest() && (approval ? await approval.renew() : true) && stillLatest(),
      }),
      release: () => {
        if (released) return;
        released = true;
        // The custody is handed on even when freeing or naming the refused file throws.
        try {
          if (refused) {
            discard(data);
            if (mounted) replaced(chosen);
          }
        } finally {
          next();
        }
      },
    };
  }

  /** Takes the custody for `file`. It is handed on only when this load, and any publication of it, has ended. */
  async function run(file: File, sequence: number): Promise<OpenClaim | null> {
    const chosen = { name: file.name, identity: identityOf(file) };
    holder = chosen.name;
    const isLatest = () => mounted && sequence === latest;
    let data: ImageUploadResponse;
    try {
      data = await decode(file);
    } catch (error) {
      const current = isLatest();
      next();
      if (current) {
        reports.dropped(chosen.name, 'failed');
        throw error;
      }
      console.error('Failed to load image:', error);
      if (mounted) replaced(chosen);
      return null;
    }
    if (!isLatest()) {
      try {
        discard(data);
        if (mounted) replaced(chosen);
      } finally {
        next();
      }
      return null;
    }
    return claimOn(data, chosen, isLatest);
  }

  function next() {
    holder = null;
    stopWaitClock();
    const request = waiting;
    waiting = null;
    if (!request) return;
    // The request is out of the queue: it is started or settled even when the notice about it throws.
    try {
      reports.waiting(null);
    } finally {
      take(request);
    }
  }

  /** Gives the custody to the request that waited for it, or settles it when it can no longer open. */
  function take(request: Waiting) {
    if (!request.isWanted()) {
      try {
        reports.dropped(request.file.name, 'overtaken');
      } finally {
        request.settle(null);
      }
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
      latestIdentity = identityOf(file);
      const busyWith = holder;
      if (busyWith === null) {
        reports.started();
        return run(file, sequence);
      }
      if (waiting) {
        replaced({ name: waiting.file.name, identity: identityOf(waiting.file) });
        waiting.settle(null);
      }
      return new Promise((settle, fail) => {
        waiting = { file, sequence, isWanted, settle, fail };
        if (overdue) {
          reports.stuck(busyWith);
          return;
        }
        reports.waiting(busyWith);
        timer ??= setTimeout(reportOverdue, OPEN_STUCK_AFTER_MS);
      });
    },
    mount: () => {
      mounted = true;
    },
    unmount: () => {
      mounted = false;
      stopWaitClock();
      const request = waiting;
      waiting = null;
      request?.settle(null);
    },
  };
}

const heldUploads = new WeakMap<ImageUploadResponse, OpenClaim>();

/** Keeps the custody with the data a picker request resolved with, until `publishUpload` has published it. */
export function holdUpload(claim: OpenClaim) {
  heldUploads.set(claim.data, claim);
}

/** Publishes what a picker request resolved with, then ends its custody, however publishing went. */
export async function publishUpload<T>(
  data: ImageUploadResponse,
  publish: (guard: (approval?: ReplacementApproval) => ReplacementApproval | undefined) => Promise<T>
): Promise<T> {
  const claim = heldUploads.get(data);
  heldUploads.delete(data);
  try {
    return await publish(claim ? claim.guard : (approval) => approval);
  } finally {
    claim?.release();
  }
}
