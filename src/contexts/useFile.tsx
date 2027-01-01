import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import { rememberSaveFreshness } from './save-freshness.ts';
import { issueSaveReceipt } from './save-receipt.ts';
import {
  createOpenDecodeLane,
  holdUpload,
  type OpenClaim,
  type OpenDropReason,
  type OpenCustody,
  type OpenReservation,
} from './open-decode-lane.ts';
import {
  isDocumentGestureOpen,
  subscribeDocumentGesture,
  subscribeHeldOperationRefusal,
  cancelHeldDocumentOperation,
  heldDocumentOperation,
  type DocumentOperationTicket,
} from '../hooks/document-gesture.ts';
import { openPhysicalScope, pageView, type HeavyRelease } from './open-physical-scope.ts';
import { downloadBlob, loadDocumentFile, saveImageToDisk } from './image-load-save-utils.ts';
import { exportCanvasSize, renderExportCanvas } from './export-canvas.ts';
import {
  getExportMemoryPolicy,
  isExportMemoryGateActive,
  isFormatGated,
  reserveExportMemory,
  type ExportMemoryLease,
} from './export-memory-gate.ts';
import type { PsdDocument } from './psd-utils.ts';
import type { LayersRecord } from './layer-types.ts';
import type { Size } from './general-types.ts';
import type { DocumentFrame } from './document-frame.ts';
import SaveDialog from '../components/SaveDialog/SaveDialog.tsx';
import NewImageDialog from '../components/NewImageDialog/NewImageDialog.tsx';
import type { NewDocumentBlankParams } from './tool-types.ts';
import { stripOutputFileExtension } from '../constants/imageFormats.ts';
import {
  useOptionalStore,
  type StoreData,
  getForceLegacyMode,
  type DurablePresentationReason,
} from './StoreContext.tsx';
import { durableLayerPresentationMismatch } from './durable-render-projection.ts';
import type { HistoryItem } from './history-types.ts';
import { composeDurableDocument } from './durable-compositor.ts';
import { replayDurableAtCursor } from './durable-replay.ts';
import { getAssetRegistry } from './asset-registry.ts';
import { durableExportRecords } from './export-canvas.ts';
import { documentFrameEquals } from './document-frame.ts';
import { layersDifferOnlyByPresentation } from './layer-presentation.ts';
import { SaveDialogLiveStoreContext, type ConnectLiveStore, type LiveStoreReader } from './save-dialog-live-store.tsx';

import { ensureAvifEncoderReady } from './avif-utils.ts';

export type ImageUploadResponse =
  | { fileName: string; document: PsdDocument }
  | {
      image: HTMLImageElement;
      fileName: string;
      /** Pixels per inch; absent when the file names none that is usable. */
      resolution?: number;
    };

export type ImageSaveInput = {
  fileName: string;
  format?: string;
  layers: LayersRecord;
  size: Size;
  documentFrame?: DocumentFrame;
};

export type ImageSaveResponse = {
  fileName: string;
  format: string;
  quality?: number;
  /**
   * Set only when the live document is no longer the state the file holds (PEWORK-1429): `edited` when an edit or a
   * History step landed while the Save ran, `replaced` when another document is live. Absent when nothing changed.
   */
  documentSinceSave?: 'edited' | 'replaced';
};

export interface FileContextType {
  /**
   * `refuseSubmit` is asked at each press of Create. While it answers with a message, the dialog stays with what was typed,
   * shows the message and answers nothing.
   */
  openNewImageDialog: (refuseSubmit?: () => string | null) => Promise<NewDocumentBlankParams | null>;
  /**
   * Settles with the data decoded from the file THIS request picked, or null. A decode that outlives a newer document
   * replacement still settles with its own data, so the caller takes `documentImportRevision()` when the request
   * starts and hands it to `setImageFromUpload` as `startedAtRevision`; that is what drops the late decode.
   *
   * With a `request`, the one decode custody (PEWORK-1504) stays held after this resolves with data: the caller must
   * publish that data through `publishUpload`, or no later file is decoded. Without one it ends with the decode.
   *
   * The first picker wins (PEWORK-1642): this settles with null, and changes nothing, when a picker is already waiting, when
   * the request's `reservation` is not the live hold (given back, replaced, taken over by a file, unmounted or never taken: this
   * is checked before `isWanted` is asked, and again after it) or `isWanted` says no. A request with no hold takes the custody
   * itself and is refused, and told, when it is taken. Nothing of a waiting request, the resolver or the page is touched, and
   * a refused request asks its command nothing, before that is settled.
   */
  openLoadImageDialog: (request?: OpenRequest) => Promise<ImageUploadResponse | null>;
  /**
   * The dropped-file half of that custody. The caller must `release` the claim once it has published or refused. With the
   * `reservation` its command took before its first question the file continues that hold; without one it takes the custody
   * itself, or is refused when it is taken.
   */
  decodeForOpen: (
    file: File,
    isWanted: () => boolean,
    reservation?: OpenReservation | null
  ) => Promise<OpenClaim | null>;
  /**
   * Takes the one open custody (PEWORK-1642) synchronously, BEFORE a command's first question, chooser or request count, or
   * returns `null` when another open or drop holds it (the user is told) or the workspace shell takes no document. The caller
   * `release`s it from every exit, and hands it on in `OpenRequest` or to `decodeForOpen`.
   */
  reserveOpen: () => OpenReservation | null;
  /**
   * For a command that does its own decode (Add Photo): turns the hold `reserveOpen` gave it into the decode custody of `name`
   * and returns what ends it when that decode has settled, or `null` when the hold is no longer the custody (nothing started).
   */
  beginOpen: (reservation: OpenReservation | null | undefined, name: string) => OpenCustody | null;
  openSaveImageDialog: (data: ImageSaveInput) => Promise<ImageSaveResponse | null>;
}

export interface OpenRequest {
  /** False once the document has been replaced since this request began, so its file is not worth decoding. */
  isWanted: () => boolean;
  /** The hold the command took with `reserveOpen`; the file this request picks continues it. */
  reservation?: OpenReservation | null;
}

interface WaitingUpload {
  input: HTMLInputElement;
  request: OpenRequest | undefined;
  /** The hold the file this picker chooses continues: the request's own, or the one a requestless call took itself. */
  reservation: OpenReservation;
  stopListening: () => void;
  settle: (claim: OpenClaim | null) => void;
}

function createOpenFileInput(document: Document): HTMLInputElement {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*,.psd,.tif,.tiff,.bmp,.gif,.avif,.ico,.svg';
  input.dataset.testid = 'file-open-input';
  return input;
}

function openDropMessage(fileName: string, reason: OpenDropReason): string {
  const notOpened = `"${fileName}" was not opened`;
  if (reason === 'overtaken') {
    return `${notOpened} because the open document changed first. Choose it again if you still want it.`;
  }
  return `${notOpened}: it could not be loaded.`;
}

/** What a command refused for a pending edit is told: the edit is still running, and it can be cancelled from the notice or with Escape. */
export const HELD_EDIT_NOTICE = 'An edit is still being applied. Wait for it to finish, or cancel it.';

/**
 * Said when a command finds the open custody taken: nothing was queued, so the user is told to try again. Held for a minute,
 * only its ending or a reload frees it; before a file is chosen, a question or a chooser that is not showing is the cause.
 */
function openBusyMessage(
  holder: string | null,
  stuck: boolean,
  unconfirmed = false,
  topology = false,
  heavy = false
): string {
  if (heavy) return 'The document is still being prepared. Try again once it has finished.';
  if (topology) return 'A photo is being switched or closed. Try again once it has finished.';
  if (unconfirmed) {
    return 'The memory of an earlier image could not be confirmed freed, so saving and opening may be blocked. If you have to reload the page, unsaved changes may be lost.';
  }
  if (!holder) {
    return stuck
      ? 'Another open is still waiting for a file or an answer. If nothing is showing and you have to reload the page, unsaved changes may be lost.'
      : 'An image is still being opened. Try again once it has finished.';
  }
  if (stuck)
    return `"${holder}" is still opening, so saving and opening may be blocked. If you have to reload the page, unsaved changes may be lost.`;
  return `"${holder}" is still being opened. Try again once it has finished.`;
}

type FileInputStoreSnapshot = Pick<
  StoreData,
  'documentId' | 'documentRevision' | 'branchRevision' | 'historyIndex' | 'layers' | 'totalSize' | 'documentFrame'
>;

function presentationBoundsAreSame(left: LayersRecord, right: LayersRecord): boolean {
  const ids = Object.keys(left);
  return (
    ids.length === Object.keys(right).length &&
    ids.every((id) => {
      const leftBounds = left[id]?.presentationBounds;
      const rightBounds = right[id]?.presentationBounds;
      if (!leftBounds || !rightBounds) return leftBounds === rightBounds;
      return (
        leftBounds.x === rightBounds.x &&
        leftBounds.y === rightBounds.y &&
        leftBounds.width === rightBounds.width &&
        leftBounds.height === rightBounds.height
      );
    })
  );
}

function layersMatchFileInputSnapshot(previous: LayersRecord, current: LayersRecord): boolean {
  // A Save dialog can remain open while the renderer replaces disposable cache
  // records (including ImageBitmap-backed durable presentations). Export must
  // then read the current records, never the potentially retired staged cache.
  // Keep geometry fixed and compare every non-cache field through the shared
  // presentation-only guard.
  return layersDifferOnlyByPresentation(previous, current) && presentationBoundsAreSame(previous, current);
}

function currentLayersForFileInput(
  current: StoreData | null,
  opened: FileInputStoreSnapshot | null,
  input: Pick<ImageSaveInput, 'layers' | 'size' | 'documentFrame'>
): LayersRecord {
  if (!opened) return input.layers;
  if (
    !current ||
    current.documentId !== opened.documentId ||
    current.documentRevision !== opened.documentRevision ||
    current.branchRevision !== opened.branchRevision ||
    current.historyIndex !== opened.historyIndex ||
    current.totalSize.width !== opened.totalSize.width ||
    current.totalSize.height !== opened.totalSize.height ||
    !documentFrameEquals(current.documentFrame, opened.documentFrame) ||
    current.totalSize.width !== input.size.width ||
    current.totalSize.height !== input.size.height ||
    (input.documentFrame !== undefined && !documentFrameEquals(input.documentFrame, opened.documentFrame)) ||
    !layersMatchFileInputSnapshot(input.layers, opened.layers) ||
    !layersMatchFileInputSnapshot(opened.layers, current.layers)
  ) {
    throw new Error('The document changed while the Save dialog was open. Close and reopen it before exporting.');
  }
  // Presentation-only promotion can replace a staged ImageBitmap while the
  // dialog is open. Use the current records once their logical state is proven
  // identical, so export never reads the retired cache from the staged record.
  return current.layers;
}

/**
 * Whether the live document moved on from the exported state while the encode ran. Uses the export's own freshness
 * check, so a presentation-only change still counts as the same document and an unaccepted History step does not.
 */
function documentSinceSave(
  current: StoreData | null,
  opened: FileInputStoreSnapshot | null,
  input: ImageSaveInput
): ImageSaveResponse['documentSinceSave'] {
  if (opened && current && current.documentId !== opened.documentId) return 'replaced';
  try {
    currentLayersForFileInput(current, opened, input);
    return undefined;
  } catch {
    return 'edited';
  }
}

/**
 * Check if the prefix up to and including cursor has any duplicate history entry IDs.
 * Per ADR-0002 / durable-export-cursor-freshness-review: a duplicate ID in the prefix
 * means legacy applies both repeats but durable converter skips one, so the cursor
 * mapping is offset. A fresh document is still wrong in this case.
 */
function prefixHasRepeatedId(history: readonly HistoryItem[] | undefined, cursor: number): boolean {
  if (!history || history.length === 0) return false;
  const seen = new Set<string>();
  for (let i = 0; i <= cursor && i < history.length; i++) {
    const entry = history[i];
    if (entry.id && seen.has(entry.id)) {
      return true;
    }
    if (entry.id) seen.add(entry.id);
  }
  return false;
}

/**
 * G5b cursor check per durable-export-cursor-freshness-review (ADR-0002).
 * Returns null if the durable document should be refused, otherwise returns the cursor.
 * Checks:
 * 1. Mapped cursor matches (via presentation.cursor === document.cursor)
 * 2. Doc built at current history revision (via documentRevision/branchRevision)
 * 3. Same history index (via cursor check)
 * 4. No skipped/duplicate row in prefix
 */
function checkDurableExportCursorG5b(
  store: StoreData,
  input: Pick<ImageSaveInput, 'layers' | 'size' | 'documentFrame'>
): number | null {
  const document = store.durableDocument;
  const selector = store.renderSelector;
  const presentation = store.durablePresentation;
  const projection = store.durableRenderProjection;
  const frameMatches =
    input.documentFrame && store.documentFrame
      ? documentFrameEquals(input.documentFrame, store.documentFrame)
      : input.documentFrame === store.documentFrame;

  // Basic validity checks
  if (
    store.durableStatus !== 'current' ||
    !document ||
    store.layers !== input.layers ||
    store.totalSize.width !== input.size.width ||
    store.totalSize.height !== input.size.height ||
    !frameMatches ||
    document.documentId !== store.documentId ||
    document.documentRevision !== store.documentRevision ||
    document.branchRevision !== store.branchRevision ||
    presentation.status !== 'durable' ||
    presentation.reason !== null ||
    selector.source !== 'durable' ||
    selector.documentId !== store.documentId ||
    selector.documentRevision !== store.documentRevision ||
    selector.branchRevision !== store.branchRevision ||
    selector.historyCursor !== store.historyIndex ||
    !documentFrameEquals(selector.frame, store.documentFrame) ||
    !projection ||
    projection.status !== 'durable' ||
    projection.documentId !== document.documentId ||
    projection.documentRevision !== document.documentRevision ||
    projection.branchRevision !== document.branchRevision ||
    projection.durableRevision !== document.durableRevision ||
    projection.historyCursor !== presentation.cursor ||
    !documentFrameEquals(projection.frame, store.documentFrame)
  ) {
    return null;
  }

  // G5b: mapped cursor matches (presentation.cursor === document.cursor)
  if (presentation.cursor !== document.cursor) {
    return null;
  }

  // G5b: doc built at current history revision (documentRevision + branchRevision)
  // This is already checked above via documentRevision/branchRevision

  // G5b: no skipped/duplicate row in prefix
  if (prefixHasRepeatedId(store.history, store.historyIndex)) {
    return null;
  }

  // This is deliberately the cursor accepted for the durable presentation.
  // It need not equal historyIndex: legacy rows can map to the preceding
  // durable entry (for example, the opening-document row maps to cursor -1).
  return presentation.cursor;
}

function durableExportCursor(
  store: StoreData | null,
  input: Pick<ImageSaveInput, 'layers' | 'size' | 'documentFrame'>
): number | null {
  if (getForceLegacyMode()) return null;
  if (!store) return null;
  return checkDurableExportCursorG5b(store, input);
}

function replayMatchesDurableExportSnapshot(
  replay: ReturnType<typeof replayDurableAtCursor>,
  store: StoreData,
  cursor: number
): boolean {
  const document = store.durableDocument;
  return (
    document !== null &&
    replay.documentId === document.documentId &&
    replay.documentRevision === document.documentRevision &&
    replay.branchRevision === document.branchRevision &&
    replay.durableRevision === document.durableRevision &&
    replay.cursor === cursor &&
    documentFrameEquals(replay.frame, store.documentFrame) &&
    replay.totalSize.width === store.totalSize.width &&
    replay.totalSize.height === store.totalSize.height
  );
}

/**
 * Export fingerprint for freshness check per durable-export-cursor-freshness-review (ADR-0002).
 * Captured before and after composition to detect staleness.
 */
interface ExportFingerprint {
  status: 'current';
  durableRevision: number;
  documentRevision: number;
  branchRevision: number;
  historyIndex: number;
  cursor: number;
  documentId: string;
  layerIds: readonly string[];
  frame: { x: number; y: number; width: number; height: number };
  gateReason: DurablePresentationReason | null;
}

function captureExportFingerprint(store: StoreData, cursor: number): ExportFingerprint | null {
  if (store.durableStatus !== 'current' || !store.durableDocument) return null;
  const doc = store.durableDocument;
  const projection = store.durableRenderProjection;
  if (!projection || projection.status !== 'durable') return null;

  // Get ordered layer IDs from the projection
  const layerIds = Object.keys(projection.layers).sort();

  return {
    status: 'current',
    durableRevision: doc.durableRevision,
    documentRevision: store.documentRevision,
    branchRevision: store.branchRevision,
    historyIndex: store.historyIndex,
    cursor,
    documentId: store.documentId,
    layerIds,
    frame: {
      x: store.documentFrame.x,
      y: store.documentFrame.y,
      width: store.documentFrame.width,
      height: store.documentFrame.height,
    },
    gateReason: store.durablePresentation.reason,
  };
}

function fingerprintsMatch(a: ExportFingerprint | null, b: ExportFingerprint | null): boolean {
  if (!a || !b) return false;
  return (
    a.status === b.status &&
    a.durableRevision === b.durableRevision &&
    a.documentRevision === b.documentRevision &&
    a.branchRevision === b.branchRevision &&
    a.historyIndex === b.historyIndex &&
    a.cursor === b.cursor &&
    a.documentId === b.documentId &&
    a.layerIds.length === b.layerIds.length &&
    a.layerIds.every((id, i) => id === b.layerIds[i]) &&
    a.frame.x === b.frame.x &&
    a.frame.y === b.frame.y &&
    a.frame.width === b.frame.width &&
    a.frame.height === b.frame.height &&
    a.gateReason === b.gateReason
  );
}

const FileContext = createContext<FileContextType | undefined>(undefined);

type FileProviderProps = PropsWithChildren;

// FileProvider is a persistent provider that owns the hidden DOM used for file I/O
export const FileProvider = ({ children }: FileProviderProps) => {
  const storeContext = useOptionalStore();
  const store = storeContext?.[0] ?? null;
  const latestStoreRef = useRef(store);
  useEffect(() => {
    latestStoreRef.current = store;
  }, [store]);
  // PEWORK-1075: the real app mounts this provider ABOVE StoreProvider, so `store` is null there. The live store
  // reaches the Save dialog through `SaveDialogLiveStoreBridge` instead (see save-dialog-live-store.tsx).
  const liveStoreReaderRef = useRef<LiveStoreReader | null>(null);
  const connectLiveStore = useCallback<ConnectLiveStore>((reader) => {
    liveStoreReaderRef.current = reader;
    return () => {
      if (liveStoreReaderRef.current === reader) liveStoreReaderRef.current = null;
    };
  }, []);
  const getCurrentStoreSnapshot = useCallback((): StoreData | null => {
    const observed = latestStoreRef.current;
    if (observed) return observed.getCurrentState?.() ?? observed;
    return liveStoreReaderRef.current?.() ?? null;
  }, []);
  // UNCHANGED ROLLOUT GUARD (PEWORK-269): durable export is selected only from an ANCESTOR store, as before
  // PEWORK-1075. A snapshot read through the bridge serves freshness and the current records, never the durable route.
  const durableEligibleSnapshot = useCallback(
    (snapshot: StoreData | null): StoreData | null => (latestStoreRef.current ? snapshot : null),
    []
  );
  // PEWORK-581: asked before a dialog or picker is shown and before a picked file is decoded. The app's store sits below
  // this provider, so the question reaches it over the same bridge as the live state.
  const isWorkspaceShell = useCallback(
    () => (latestStoreRef.current?.isWorkspaceShell ?? liveStoreReaderRef.current?.isWorkspaceShell)?.() === true,
    []
  );
  const filePickerHostRef = useRef<HTMLSpanElement>(null);
  const fileInputStoreSnapshotRef = useRef<FileInputStoreSnapshot | null>(null);

  const [showNewDialog, setShowNewDialog] = useState(false);
  const [showSaveDialog, setShowSaveDialog] = useState(false);
  const [fileInput, setFileInput] = useState<ImageSaveInput | null>(null);

  // PEWORK-1504: one decode at a time across the picker and drops; what was dropped or refused is said here.
  const [openNotices, setOpenNotices] = useState<string[]>([]);
  // Who a refused command was told is opening; it goes away when the custody does.
  const [openBusy, setOpenBusy] = useState<{
    holder: string | null;
    stuck: boolean;
    unconfirmed?: boolean;
    topology?: boolean;
    heavy?: boolean;
  } | null>(null);
  const [openLane] = useState(() => {
    const say = (message: string) =>
      setOpenNotices((shown) => (shown.includes(message) ? shown : [...shown, message].slice(-3)));
    return createOpenDecodeLane(
      (file, isWanted) => loadDocumentFile(file, { isWanted }),
      {
        // A command that starts is admitted past the question about unconfirmed memory only if it decodes nothing or the memory is
        // confirmed by now, so it ends that notice; an unrelated custody ending does not (see `idle`).
        started: () => {
          setOpenNotices([]);
          setOpenBusy((current) => (current?.unconfirmed ? null : current));
        },
        // The same notice again is the same state, so a write refused again and again does not render again and again.
        busy: (holder, stuck, reason) =>
          setOpenBusy((current) => {
            const topology = reason === 'topology';
            const heavy = reason === 'heavy';
            return current &&
              !current.unconfirmed &&
              current.holder === holder &&
              current.stuck === stuck &&
              Boolean(current.topology) === topology &&
              Boolean(current.heavy) === heavy
              ? current
              : { holder, stuck, topology, heavy };
          }),
        unconfirmed: () => setOpenBusy({ holder: null, stuck: true, unconfirmed: true }),
        // The command that drew first settles first: a file chosen beside a stroke, a drag or a pending edit is not decoded.
        gestureOpen: () => say('A stroke or an edit is still in progress. Finish it, then open the file again.'),
        // The custody ended: a notice that a command was refused for want of it is out of date, but not the one that says memory is
        // not confirmed freed, which only a confirmation (a command that starts) ends.
        idle: () => setOpenBusy((current) => (current?.unconfirmed ? current : null)),
        dropped: (fileName, reason) => {
          if (reason !== 'failed') return say(openDropMessage(fileName, reason));
          // A lone failure stays as silent as it has been; after a dropped file it says why nothing opened.
          const message = openDropMessage(fileName, reason);
          setOpenNotices((shown) => (shown.length === 0 || shown.includes(message) ? shown : [...shown, message]));
        },
      },
      // A provider that is replaced while its decode is still running leaves that decode's memory with the page, not with it.
      openPhysicalScope(),
      isDocumentGestureOpen
    );
  });
  useEffect(() => {
    openLane.mount();
    return () => openLane.unmount();
  }, [openLane]);
  // PEWORK-1633: a command refused because an edit is still being applied is said here, in the same notice a refused Open is, and
  // the notice goes when the edit does. It is told only what the refusal says; it decides nothing.
  // The edit the notice was last said about: the notice and its Cancel belong to that one, not to whatever holds the claim later.
  const noticeOperationRef = useRef<DocumentOperationTicket | null>(null);
  useEffect(() => {
    const offRefusal = subscribeHeldOperationRefusal(() => {
      noticeOperationRef.current = heldDocumentOperation();
      setOpenNotices((shown) => (shown.includes(HELD_EDIT_NOTICE) ? shown : [...shown, HELD_EDIT_NOTICE].slice(-3)));
    });
    const offGesture = subscribeDocumentGesture(() => {
      if (noticeOperationRef.current === null || heldDocumentOperation() === noticeOperationRef.current) return;
      noticeOperationRef.current = null;
      setOpenNotices((shown) =>
        shown.includes(HELD_EDIT_NOTICE) ? shown.filter((n) => n !== HELD_EDIT_NOTICE) : shown
      );
    });
    return () => {
      offRefusal();
      offGesture();
    };
  }, []);
  const decodeForOpen = useCallback(
    (file: File, isWanted: () => boolean, reservation?: OpenReservation | null) =>
      openLane.enter(file, () => !isWorkspaceShell() && isWanted(), reservation),
    [openLane, isWorkspaceShell]
  );
  const reserveOpen = useCallback(() => (isWorkspaceShell() ? null : openLane.reserve()), [openLane, isWorkspaceShell]);
  const beginOpen = useCallback(
    (reservation: OpenReservation | null | undefined, name: string) => openLane.begin(reservation, name),
    [openLane]
  );

  // Resolver refs allow promise-based API for consumers
  const uploadResolverRef = useRef<WaitingUpload | null>(null);
  const newResolverRef = useRef<((data: NewDocumentBlankParams | null) => void) | null>(null);
  const newRefusalRef = useRef<(() => string | null) | undefined>(undefined);
  const saveResolverRef = useRef<((res: ImageSaveResponse | null) => void) | null>(null);
  // Identity of the Save request the dialog currently serves: bumped by every open, so an encode that outlives
  // its dialog (closed, reopened or replaced) can tell it is stale (PEWORK-301). A close alone needs no bump: it
  // clears the resolver, so a stale completion has nothing left to settle.
  const saveOperationRef = useRef(0);
  // The same identity as render state, so a dialog replaced under the SAME file name still remounts (the key is built
  // from the file name alone otherwise) and cannot inherit the old request's `saving` or error state.
  const [saveDialogGeneration, setSaveDialogGeneration] = useState(0);

  // Native input events can finish only the request that owns that element.
  // Taking it before decoding preserves the separate in-flight decode lifetime.
  const takeWaitingUpload = useCallback((input?: HTMLInputElement) => {
    const waiting = uploadResolverRef.current;
    if (!waiting || (input && waiting.input !== input)) return null;
    uploadResolverRef.current = null;
    waiting.stopListening();
    return waiting;
  }, []);

  const setFilePickerHost = useCallback(
    (host: HTMLSpanElement | null) => {
      filePickerHostRef.current = host;
      if (!host) takeWaitingUpload()?.settle(null);
      else if (!host.firstChild) host.append(createOpenFileInput(host.ownerDocument));
    },
    [takeWaitingUpload]
  );

  // Pre-warm AVIF encoder WASM to eliminate first-encode fetch latency (~3.5MB)
  useEffect(() => {
    ensureAvifEncoderReady().catch((err: unknown) => console.warn('AVIF encoder pre-warm failed:', err));
  }, []);

  const handleFileInputChange = useCallback(
    async (input: HTMLInputElement) => {
      const waiting = takeWaitingUpload(input);
      if (!waiting) return;

      const file = input.files?.[0];
      // The File stays valid after clearing the input.
      input.value = '';
      if (!file || isWorkspaceShell()) {
        waiting.settle(null);
        return;
      }

      try {
        waiting.settle(await decodeForOpen(file, waiting.request?.isWanted ?? (() => true), waiting.reservation));
      } catch (error) {
        console.error('Failed to load image:', error);
        waiting.settle(null);
      }
    },
    [decodeForOpen, isWorkspaceShell, takeWaitingUpload]
  );

  const openNewImageDialog = useCallback(
    (refuseSubmit?: () => string | null) => {
      // One New dialog at a time. A second request while one is shown is refused with null instead of overwriting the
      // first resolver: overwritten, the first caller would never settle and Create could only reach the newer one
      // (PEWORK-613). The refused caller treats it like a cancel; the shown dialog keeps its own request.
      // No dialog in the workspace shell either, which can create nothing.
      if (newResolverRef.current || isWorkspaceShell()) return Promise.resolve<NewDocumentBlankParams | null>(null);
      newRefusalRef.current = refuseSubmit;
      setShowNewDialog(true);
      return new Promise<NewDocumentBlankParams | null>((resolve) => {
        newResolverRef.current = resolve;
      });
    },
    [isWorkspaceShell]
  );

  // A provider that goes away with a New dialog waiting settles that request as cancelled rather than leaving the
  // caller's promise pending for good.
  useEffect(
    () => () => {
      const waiting = newResolverRef.current;
      newResolverRef.current = null;
      waiting?.(null);
    },
    []
  );

  const openLoadImageDialog = useCallback(
    (request?: OpenRequest) => {
      const refusedAt = () => Promise.resolve<ImageUploadResponse | null>(null);
      if (isWorkspaceShell() || !filePickerHostRef.current) return refusedAt();
      // Admission comes before the resolver, the input or the page is touched, and before any question is asked of the
      // command. A request carrying a hold must carry the live one; the first picker wins, so one that is waiting is never
      // cancelled, replaced or answered by a later request, whatever it holds. A request with no hold of its own (the legacy
      // call) takes the custody itself, and is refused, and told, when it is taken.
      if (request?.reservation && (!openLane.holds(request.reservation) || uploadResolverRef.current))
        return refusedAt();
      const own = request?.reservation ? null : openLane.reserve();
      const reservation = request?.reservation ?? own;
      if (!reservation) return refusedAt();
      const refuse = () => {
        own?.release();
        return refusedAt();
      };
      let wanted: boolean;
      try {
        wanted = request?.isWanted() ?? true;
      } catch (error) {
        console.error('Failed to open the file picker:', error);
        return refuse();
      }
      // Asked again after the question, which may have given the hold back, replaced it, entered with it or taken the provider
      // down: only the live hold of a request that is still wanted, with nothing waiting, may touch the picker.
      if (isWorkspaceShell()) return refuse();
      const host = filePickerHostRef.current;
      if (!wanted || !openLane.holds(reservation) || uploadResolverRef.current || !host) return refuse();

      // Each request uses a new element so an old chooser's event cannot target
      // the new request. Attach and click synchronously to keep user activation.
      let input: HTMLInputElement;
      try {
        input = createOpenFileInput(host.ownerDocument);
      } catch (error) {
        console.error('Failed to open the file picker:', error);
        return refuse();
      }
      return new Promise<ImageUploadResponse | null>((resolve) => {
        const change = () => void handleFileInputChange(input);
        const cancel = () => takeWaitingUpload(input)?.settle(null);
        uploadResolverRef.current = {
          input,
          request,
          reservation,
          stopListening: () => {
            input.removeEventListener('change', change);
            input.removeEventListener('cancel', cancel);
          },
          settle: (claim) => {
            try {
              if (claim && request) holdUpload(claim);
              else claim?.release();
            } finally {
              // A hold the picker took itself ends here unless a decode took it over; a request's own is its command's to end.
              own?.release();
            }
            resolve(claim?.data ?? null);
          },
        };
        input.addEventListener('change', change);
        input.addEventListener('cancel', cancel);
        try {
          host.replaceChildren(input);
          input.click();
        } catch {
          cancel();
        }
      });
    },
    [handleFileInputChange, isWorkspaceShell, openLane, takeWaitingUpload]
  );

  const openSaveImageDialog = useCallback(
    (input: ImageSaveInput) => {
      const current = getCurrentStoreSnapshot();
      fileInputStoreSnapshotRef.current = current
        ? {
            documentId: current.documentId,
            documentRevision: current.documentRevision,
            branchRevision: current.branchRevision,
            historyIndex: current.historyIndex,
            layers: current.layers,
            totalSize: { ...current.totalSize },
            documentFrame: { ...current.documentFrame },
          }
        : null;
      // A request replaced without a close settles once with null, like a close does.
      saveResolverRef.current?.(null);
      saveResolverRef.current = null;
      saveOperationRef.current += 1;
      setSaveDialogGeneration(saveOperationRef.current);
      setFileInput(input);
      setShowSaveDialog(true);
      return new Promise<ImageSaveResponse | null>((resolve) => {
        saveResolverRef.current = resolve;
      });
    },
    [getCurrentStoreSnapshot]
  );

  const value = useMemo(
    () => ({ openNewImageDialog, openLoadImageDialog, decodeForOpen, reserveOpen, beginOpen, openSaveImageDialog }),
    [openNewImageDialog, openLoadImageDialog, decodeForOpen, reserveOpen, beginOpen, openSaveImageDialog]
  );

  async function handleImageSave({ fileName, format, quality }: ImageSaveResponse): Promise<ImageSaveResponse | null> {
    let durableComposite: Awaited<ReturnType<typeof composeDurableDocument>> | undefined;
    let exportCanvas: HTMLCanvasElement | undefined;
    const composites = new Set<NonNullable<typeof durableComposite>>();
    const retirement = {};
    let physicalSettled = false;
    // PEDEC-27 / PEWORK-290: the export's admission, held until the encode and download have finished.
    let exportLease: ExportMemoryLease | undefined;
    let releasePhysical: HeavyRelease | null = null;
    // The request this encode belongs to. Past this point the dialog may be closed or reopened under it.
    const operation = saveOperationRef.current;
    const isCurrentRequest = () => saveOperationRef.current === operation;
    try {
      releasePhysical = pageView().holdHeavy('Save/export');
      if (!releasePhysical)
        throw new Error('Save refused: another operation or unsettled physical memory holds the editor');
      const input = fileInput!;
      const { size, documentFrame } = input;
      let layers = input.layers;
      let exportLayers = layers;
      let exportSize = size;
      let exportFrame = documentFrame;
      const openedStoreSnapshot = fileInputStoreSnapshotRef.current;
      const current = getCurrentStoreSnapshot();
      layers = currentLayersForFileInput(current, openedStoreSnapshot, input);
      exportLayers = layers;
      // Only history changes it, and the line above has refused any other history than the opened one.
      const resolution = current?.documentResolution ?? null;
      const named: [resolution?: number] = resolution !== null ? [resolution] : [];
      // Durable export skips the runtime cache. Keep that fast path limited to
      // the exact layer map supplied to and captured by Save, still current at
      // export time. Otherwise export the current live records through legacy.
      const durableCursor =
        openedStoreSnapshot &&
        input.layers === openedStoreSnapshot.layers &&
        current?.layers === openedStoreSnapshot.layers
          ? durableExportCursor(durableEligibleSnapshot(current), { layers, size, documentFrame })
          : null;
      // PEDEC-27 / PEWORK-290: ask the shared workspace ledger for the export's whole peak BEFORE anything
      // allocates, the durable composition below included, and hold it until the encode and download are done
      // (released in `finally`, on every exit). A refusal throws here like any export failure, so the Save dialog
      // shows its message and keeps the user's format, quality and file name. With no qualified policy, or for a
      // format this gate does not admit (PSD rasterizes through its own canvases), nothing is reserved.
      const memoryPolicy = getExportMemoryPolicy();
      const durableAttempt = Boolean(current?.durableDocument) && durableCursor !== null;
      if (isExportMemoryGateActive(memoryPolicy)) {
        const admitted = exportCanvasSize(size, documentFrame);
        const gated = isFormatGated(memoryPolicy, format);
        // A format this gate does not admit as a whole (PSD, a raster format the profile omits) still has its
        // durable composition allocate here first, so that part alone is admitted.
        if (gated || (durableAttempt && (memoryPolicy.compositorCopies ?? 0) > 0)) {
          exportLease = reserveExportMemory(memoryPolicy, admitted.width, admitted.height, {
            format,
            durable: durableAttempt,
            composeOnly: !gated,
          });
        }
      }
      let durableExportSelected = false;
      let durableExportSnapshot: StoreData | null = null;
      let fingerprintBefore: ExportFingerprint | null = null;
      let fingerprintAfter: ExportFingerprint | null = null;
      if (current?.durableDocument && durableCursor !== null) {
        try {
          const replay = replayDurableAtCursor(current.durableDocument, durableCursor);
          const replayMatchesSnapshot = replayMatchesDurableExportSnapshot(replay, current, durableCursor);
          // The compositor materializes visible layers only. PSD must keep legacy
          // records whenever a hidden layer could otherwise lose its pixel data.
          const hiddenLayersBlockPsd =
            format === 'psd' && Object.values(replay.layers).some(({ snapshot }) => !snapshot.visible);
          const replayLayerIds = Object.keys(replay.layers);
          const layerSetMatchesLegacy =
            replayLayerIds.length === Object.keys(layers).length && replayLayerIds.every((layerId) => layers[layerId]);
          const pixelApprovedForExport =
            replayMatchesSnapshot &&
            !hiddenLayersBlockPsd &&
            layerSetMatchesLegacy &&
            Object.values(replay.layers).every((replayLayer) => {
              const existing = layers[replayLayer.snapshot.id];
              return (
                existing !== undefined &&
                durableLayerPresentationMismatch(replayLayer, existing, replayLayer.snapshot.pos) === null
              );
            });
          if (pixelApprovedForExport) {
            // Capture fingerprint BEFORE composition (per ADR-0002 freshness check)
            fingerprintBefore = captureExportFingerprint(current, durableCursor);

            const composite = await composeDurableDocument(replay, {
              documentId: current.documentId,
              baselineAssetGeneration: getAssetRegistry().getDocumentGeneration(current.documentId),
              operationSetRevision: current.durableDocument.durableRevision,
              assetRegistry: getAssetRegistry(),
              operationOwner: releasePhysical,
            });
            durableComposite = composite;
            composites.add(composite);

            // Capture fingerprint AFTER composition
            const afterCurrent = getCurrentStoreSnapshot();
            if (!afterCurrent) {
              composite.release();
              composites.delete(composite);
              durableComposite = undefined;
              layers = currentLayersForFileInput(getCurrentStoreSnapshot(), openedStoreSnapshot, input);
              exportLayers = layers;
              exportSize = size;
              exportFrame = documentFrame;
            } else {
              fingerprintAfter = captureExportFingerprint(afterCurrent, durableCursor);

              // Freshness check: fingerprints must match (per ADR-0002)
              if (!fingerprintsMatch(fingerprintBefore, fingerprintAfter)) {
                composite.release();
                composites.delete(composite);
                durableComposite = undefined;
                layers = currentLayersForFileInput(getCurrentStoreSnapshot(), openedStoreSnapshot, input);
                exportLayers = layers;
                exportSize = size;
                exportFrame = documentFrame;
              } else {
                layers = currentLayersForFileInput(afterCurrent, openedStoreSnapshot, input);
                const materializedBoundsApprovedForExport = Object.values(replay.layers).every((replayLayer) => {
                  if (!replayLayer.snapshot.visible) return true;
                  const existing = layers[replayLayer.snapshot.id];
                  const materialized = composite.layers[replayLayer.snapshot.id];
                  return (
                    existing !== undefined &&
                    materialized !== undefined &&
                    durableLayerPresentationMismatch(replayLayer, existing, materialized.bounds) === null
                  );
                });
                if (!materializedBoundsApprovedForExport) {
                  composite.release();
                  composites.delete(composite);
                  durableComposite = undefined;
                  exportLayers = layers;
                  exportSize = size;
                  exportFrame = documentFrame;
                } else {
                  const latest = getCurrentStoreSnapshot();
                  layers = currentLayersForFileInput(latest, openedStoreSnapshot, input);
                  if (
                    !latest ||
                    latest.layers !== current.layers ||
                    latest.durableDocument !== current.durableDocument ||
                    latest.renderSelector !== current.renderSelector ||
                    latest.durablePresentation !== current.durablePresentation ||
                    latest.durableRenderProjection !== current.durableRenderProjection ||
                    durableExportCursor(latest, { layers, size, documentFrame }) !== durableCursor
                  ) {
                    composite.release();
                    composites.delete(composite);
                    durableComposite = undefined;
                    exportLayers = layers;
                    exportSize = size;
                    exportFrame = documentFrame;
                  } else {
                    const records = durableExportRecords(replay, composite);
                    exportLayers = records.layers;
                    exportSize = records.size;
                    exportFrame = records.frame;
                    durableExportSelected = true;
                    durableExportSnapshot = latest;
                  }
                }
              }
            }
          }
        } catch {
          // A composition cleanup failure is not permission to allocate a fallback beside it.
          if (pageView().hasUnsettledMemory())
            throw new Error('Save refused: durable composition retirement is unsettled');
          if (durableComposite) {
            durableComposite.release();
            composites.delete(durableComposite);
          }
          durableComposite = undefined;
          layers = currentLayersForFileInput(getCurrentStoreSnapshot(), openedStoreSnapshot, input);
          exportLayers = layers;
          exportSize = size;
          exportFrame = documentFrame;
        }
      }

      if (format === 'psd') {
        const { savePsd } = await import('./psd-utils.ts');
        const refreshSnapshotBeforeRasterize = (): LayersRecord | undefined => {
          const latest = getCurrentStoreSnapshot();
          layers = currentLayersForFileInput(latest, openedStoreSnapshot, input);
          if (durableExportSelected) {
            if (
              !latest ||
              !durableExportSnapshot ||
              latest.durableStatus !== 'current' ||
              latest.layers !== durableExportSnapshot.layers ||
              latest.durableDocument !== durableExportSnapshot.durableDocument ||
              latest.renderSelector !== durableExportSnapshot.renderSelector ||
              latest.durablePresentation !== durableExportSnapshot.durablePresentation ||
              latest.durableRenderProjection !== durableExportSnapshot.durableRenderProjection ||
              durableExportCursor(latest, { layers, size, documentFrame }) !== durableCursor
            ) {
              throw new Error(
                'The document changed while the Save dialog was open. Close and reopen it before exporting.'
              );
            }
            return undefined;
          }
          exportLayers = layers;
          return layers;
        };
        refreshSnapshotBeforeRasterize();
        if (pageView().retryUnsettledMemory()) throw new Error('Save refused: physical memory retirement is unsettled');
        const buffer = exportFrame
          ? await savePsd(exportLayers, exportSize, exportFrame, refreshSnapshotBeforeRasterize, ...named)
          : await savePsd(exportLayers, exportSize, undefined, refreshSnapshotBeforeRasterize, ...named);
        downloadBlob(new Blob([buffer], { type: 'image/vnd.adobe.photoshop' }), fileName, 'psd');
      } else {
        // Rendered here rather than handed in, so the encoded pixels are the DOCUMENT at
        // DOCUMENT resolution whatever the display canvas is doing. See export-canvas.ts.
        // The size actually exported can differ from the admitted one (a durable replay frame); cover it too,
        // still before renderExportCanvas creates any canvas. Held until saveImageToDisk settles.
        if (exportLease) {
          const exported = exportCanvasSize(exportSize, exportFrame);
          exportLease.ensure(exported.width, exported.height, { format, durable: durableExportSelected });
        }
        if (pageView().retryUnsettledMemory()) throw new Error('Save refused: physical memory retirement is unsettled');
        exportCanvas = renderExportCanvas(exportLayers, exportSize, exportFrame);
        await saveImageToDisk(exportCanvas, fileName, format, quality, ...named);
      }
      if (isCurrentRequest()) {
        const sinceNow = () => documentSinceSave(getCurrentStoreSnapshot(), openedStoreSnapshot, input);
        const since = sinceNow();
        const response: ImageSaveResponse = {
          fileName,
          format,
          ...(quality === undefined ? {} : { quality }),
          ...(since ? { documentSinceSave: since } : {}),
        };
        // The receipt is the writer's: it names the document the dialog opened on and the cursor that state was captured at,
        // which is what the file holds. A writer with no live document to capture issues none.
        const receipt = openedStoreSnapshot
          ? issueSaveReceipt({
              documentId: openedStoreSnapshot.documentId,
              fileName,
              cursor: {
                documentRevision: openedStoreSnapshot.documentRevision,
                branchRevision: openedStoreSnapshot.branchRevision,
                historyIndex: openedStoreSnapshot.historyIndex,
              },
            })
          : null;
        saveResolverRef.current?.(rememberSaveFreshness(response, sinceNow, receipt));
        saveResolverRef.current = null;
        // The teardown belongs to the success branch, NOT to `finally`. A `finally` runs on
        // every exit, so it conflated "the attempt finished" with "the save worked" and tore
        // the dialog down on a failure exactly as it does on a success: the user lost the
        // chance to change format/quality and retry, and had to redo the whole export.
        // Leaving both calls here is also what makes a retry work at all — `fileInput` stays
        // staged, so the second attempt encodes the same `{ layers, size, documentFrame }`,
        // and the dialog's `key` is derived from `fileInput.fileName`, so an unchanged input
        // means no remount and the user's own `fileName`/`format`/`jpegQuality` edits are
        // still on screen.
        setShowSaveDialog(false);
        setFileInput(null);
        fileInputStoreSnapshotRef.current = null;
      }
      return quality === undefined ? { fileName, format } : { fileName, format, quality };
    } catch (error) {
      // Resolve the caller's promise with null so openSaveImageDialog callers
      // (AppKeyboardShortcuts, DesktopHeader, etc.) treat the attempt as a non-save and
      // skip their save-state dispatch. Clearing the resolver first keeps retries from
      // settling an already-completed promise. Re-throw so SaveDialog's own catch block
      // can surface the detailed error message and keep the dismiss affordance.
      if (isCurrentRequest()) {
        saveResolverRef.current?.(null);
        saveResolverRef.current = null;
      }
      throw error;
    } finally {
      try {
        if (releasePhysical) {
          pageView().retire(retirement, () => {
            if (!physicalSettled) {
              for (const composite of composites) {
                try {
                  composite.release();
                } catch (error) {
                  console.error('Save composition cleanup failed', error);
                  if (!(
                    composite.backingSettled?.() ??
                    (composite.bitmap.width === 0 && composite.bitmap.height === 0)
                  ))
                    continue;
                }
                if (composite.backingSettled && !composite.backingSettled()) continue;
                composites.delete(composite);
              }
              if (exportCanvas) {
                try {
                  exportCanvas.width = 0;
                } catch {
                  /* Retry this exact canvas. */
                }
                try {
                  exportCanvas.height = 0;
                } catch {
                  /* Retry this exact canvas. */
                }
                if (exportCanvas.width === 0 && exportCanvas.height === 0) exportCanvas = undefined;
              }
              if (composites.size > 0 || exportCanvas || pageView().hasOtherRetirements(retirement)) return false;
              physicalSettled = true;
            }
            exportLease?.release();
            return true;
          });
        }
      } finally {
        releasePhysical?.();
      }
    }
  }

  const handleNewImageCreate = (data: NewDocumentBlankParams) => {
    // Resolve the waiting promise (if any) with data or undefined
    newResolverRef.current?.(data);
    newResolverRef.current = null;
    setShowNewDialog(false);
  };

  const refuseNewImage = () => newRefusalRef.current?.() ?? null;

  const handleNewImageClose = () => {
    newResolverRef.current?.(null);
    newResolverRef.current = null;
    setShowNewDialog(false);
  };

  const handleSaveClose = () => {
    saveResolverRef.current?.(null);
    saveResolverRef.current = null;
    setShowSaveDialog(false);
    setFileInput(null);
    fileInputStoreSnapshotRef.current = null;
  };

  return (
    <FileContext.Provider value={value}>
      <SaveDialogLiveStoreContext.Provider value={connectLiveStore}>{children}</SaveDialogLiveStoreContext.Provider>
      <span ref={setFilePickerHost} hidden />
      {showNewDialog && (
        <NewImageDialog onClose={handleNewImageClose} onCreate={handleNewImageCreate} refuseSubmit={refuseNewImage} />
      )}
      {showSaveDialog && (
        <SaveDialog
          key={`${stripOutputFileExtension(fileInput?.fileName ?? '')}#${saveDialogGeneration}`}
          proposedName={`${stripOutputFileExtension(fileInput?.fileName ?? '')} (copy)`}
          onClose={handleSaveClose}
          onSave={handleImageSave}
        />
      )}
      {(openNotices.length > 0 || openBusy !== null) && (
        // At the top, clear of the footer's photo carousel.
        <div className="fixed top-14 left-1/2 z-[100] flex max-w-[min(90vw,32rem)] -translate-x-1/2 items-start gap-3 rounded bg-gray-900 px-4 py-2 text-sm text-white shadow-lg">
          <span role="status" aria-live="polite" data-testid="file-open-notice">
            {openNotices.map((notice) => (
              <span className="block" key={notice}>
                {notice}
              </span>
            ))}
            {openBusy !== null && (
              <span className="block">
                {openBusyMessage(
                  openBusy.holder,
                  openBusy.stuck,
                  openBusy.unconfirmed,
                  openBusy.topology,
                  openBusy.heavy
                )}
              </span>
            )}
          </span>
          {openNotices.includes(HELD_EDIT_NOTICE) && (
            // The cancel a touch or on-screen-keyboard user can reach (the Escape key is the other): the same deliberate cancel.
            <button
              type="button"
              className="font-semibold underline"
              onClick={() => {
                if (noticeOperationRef.current) cancelHeldDocumentOperation(noticeOperationRef.current);
              }}
            >
              Cancel edit
            </button>
          )}
          <button
            type="button"
            aria-label="Dismiss message"
            className="font-semibold"
            onClick={() => {
              setOpenNotices([]);
              setOpenBusy(null);
            }}
          >
            ×
          </button>
        </div>
      )}
    </FileContext.Provider>
  );
};

/**
 * The file context when there is one. A provider that must share the Open custody (Add Photo) reads it here, so a tree without
 * a FileProvider keeps working as it did, with no cross-provider hold.
 */
export const useOptionalFile = (): FileContextType | undefined => useContext(FileContext);

export const useFile = (): FileContextType => {
  const ctx = useContext(FileContext);
  if (!ctx) {
    throw new Error('useFile must be used within a FileProvider');
  }
  return ctx;
};
