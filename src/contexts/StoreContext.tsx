import { pageView, type HeavyRelease } from './open-physical-scope.ts';
import { finishDisposals } from './disposal-errors.ts';
import {
  createEditorAuthority,
  submitOwnWrite,
  type EditorAuthority,
  type EditorOperation,
} from './editor-authority.ts';
import { WorkspaceProviderWithAuthority } from './WorkspaceContext.tsx';
import {
  announceForegroundRefusal,
  foregroundAdmits,
  foregroundRunningResult,
  holdForegroundMemory,
} from './foreground-authority.ts';
import { beginAcceptance, isIssuedReceipt, type ResultReceipt } from './open-decode-lane.ts';
import {
  isLiveParkedReleaseReceipt,
  spendParkedReleaseReceipt,
  type ParkedReleaseReceipt,
} from './parked-release-receipt.ts';
import { spendSaveReceipt, type SaveReceipt } from './save-receipt.ts';
import React, {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useReducer,
  useState,
  type Dispatch,
} from 'react';
import { isEqual } from 'lodash-es';
import {
  DEFAULT_TOOL,
  MERGE_ACTION,
  NEW_LAYER_ACTION,
  OPEN_DOCUMENT_ACTION,
  REORDER_ACTION,
  REPLACE_LAYER_SOURCE_ACTION,
  SET_DOCUMENT_FRAME_ACTION,
  SET_DOCUMENT_RESOLUTION_ACTION,
} from '../util/constants.ts';
import { readClientViewportRect } from '../util/client-viewport.ts';
import { clearTextRasterCache } from '../tools/text.ts';

import type { ReactNode, RefObject } from 'react';
import type { Layer, LayerId, LayerPreviewRecord, LayersRecord } from './layer-types.ts';
import type {
  BitmapSource,
  ClearedSelectionState,
  Selection,
  SelectionClipboard,
  SelectionDraftState,
  SelectionSourceTool,
  Size,
} from './general-types.ts';
import {
  absoluteViewZoom,
  clampAbsoluteViewZoom,
  DEFAULT_VIEW_STATE,
  minimumSliderZoomForDocumentSize,
  preserveViewScaleCompensationAcrossDisplayScaleChange,
  relativeViewZoomForMagnification,
  resetViewTransformPreservingPreferences,
  viewStateRef,
  type ViewState,
} from './view-state.ts';
import type { ToolArgs, ToolName } from './tool-types.ts';
import type { HistoryItem } from './history-types.ts';
import { updateHistoryTimeline, type HistoryTimeline } from './history-timeline.ts';
import { buildHistoryReplay, type HistoryReplayBuild } from './history-replay-build.ts';
import { detachLayersForPaint } from './paint-view.ts';
import { RasterFrameMismatchError } from './raster-frame.ts';
import { currentDevicePixelRatio } from '../hooks/useDevicePixelRatio.ts';
import {
  cloneDocumentFrame,
  documentFrameEquals,
  documentFrameFromSize,
  documentFrameSize,
  type DocumentFrame,
} from './document-frame.ts';
import { toDocumentResolution, type DocumentResolution } from './document-resolution.ts';
import { createHistoryItem } from './history-utils.ts';
import { getSortedLayersArray, MissingInsertionAnchorError, reorderLayers } from './layer-utils.ts';
import {
  collectDurableAssetIds,
  refreezeDurableDocument,
  type DurableDocument,
  type DurableHistoryEntry,
  type DurableLayerSnapshot,
} from './history-model.ts';
import {
  convertLegacyHistorySafely,
  type DeferredAssetSettlement,
  deriveReplaceLayerSourceEntry,
  durableSourceKindForTool,
  type DurableConversionStatus,
  type MigrationDiagnostic,
} from './history-adapter.ts';
import {
  decideDurableAppend,
  deriveCreateLayerEntry,
  deriveMergeDocumentEntry,
  deriveReorderLayersEntry,
  durableAppendDiagnostic,
  type SourceBackedEntryContext,
} from './history-append.ts';
import {
  replayDurableAtCursor,
  replayDurableDocument,
  type DurableReplayLayer,
  type DurableReplayResult,
} from './durable-replay.ts';
import { composeDurableDocument, DurableCompositionRefusal, type DurableComposite } from './durable-compositor.ts';
import { getWorkspaceLedger } from './open-admission-gate.ts';
import {
  durableLayerPresentationMismatch,
  projectDurableRender,
  type DurableRenderProjection,
} from './durable-render-projection.ts';
import { UNINITIALIZED_DOCUMENT_ID } from '../engine/workspace/store-session.ts';
import { getAssetRegistry, type DocumentAssetTransaction } from './asset-registry.ts';
import { containFit } from '../util/contain-fit.ts';
import { useResizeObserverRAF } from '../hooks/useResizeObserver.ts';
import { captureDocumentSlice, applyDocumentSlice, isDocumentSlice, type DocumentSlice } from './document-slice.ts';
import { reportQuietly } from './quiet-report.ts';
import { SelectionClipboardCharge } from './selection-clipboard-charge.ts';
import { useDevicePixelRatio } from '../hooks/useDevicePixelRatio.ts';
import { hydrateToolSettingsFromStorage } from '../util/tool-settings-storage.ts';
import {
  type BitmapLease,
  closePresentationBitmap,
  DocumentPresentationScope,
  isSamePresentationCanvas,
  layersDifferOnlyByPresentation,
  layersDifferOnlyByPresentationAndIdentityAffine,
  materializePresentationBitmap,
  type LayerPresentationBatch,
  type LayerPresentationPromotion,
  type LayerPresentationRequest,
} from './layer-presentation.ts';

/**
 * `current` describes an exact, transactionally converted shadow; `stale`
 * means runtime state changed outside that conversion; `unavailable` means
 * conversion failed and no durable shadow may be consumed.
 *
 * INVARIANT: `stale` must mean "the durable document is no longer a faithful
 * projection of the history", and nothing else. `buildDurableDocument` below
 * converts the history entries and reads exactly seven pieces of store state as
 * conversion inputs: `documentId`, `documentRevision`, `branchRevision`,
 * `totalSize` (as `initialSize`), `documentFrame` (as `initialFrame`),
 * `documentResolution` (as `initialResolution`), and `durableDocument.durableRevision`. Those are the only inputs whose movement
 * can make a stored durable document unfaithful, so a transition that writes
 * none of them must not downgrade the status.
 *
 * Two consequences make the narrow rule safe rather than merely optimistic:
 *
 * 1. Runtime layers and selection state never reach the converted document.
 *    `DurableBaseline.activeLayerId` is derived from the FIRST history entry
 *    (`history-adapter.ts` `snapshotFromDocumentSource`), never from
 *    `state.activeLayerId`, and `DurableBaseline.selections` is derived from the
 *    history timeline by the shared rule in `selection-baseline.ts` — the first
 *    enabled `SELECTION_ACTION` entry's `previousSelectionState` — never from live
 *    store state. A selection
 *    can therefore only enter the document through a `SELECTION_ACTION` history
 *    entry, and a layer operation only through a history entry. This holds
 *    whichever rule seeds the baseline, because both read the timeline.
 * 2. Non-current statuses are sticky. Every action that writes one of the seven
 *    inputs either marks a current shadow `stale` or reconverts and writes the
 *    resulting status, so no non-reconverting transition can clear a `stale`,
 *    `partial`, or `unavailable` state. A transition that stops marking `stale`
 *    therefore cannot unblock a publication that a genuine divergence or
 *    conversion diagnostic had blocked.
 *
 * The append gate (`decideDurableAppend`, reached at the `base:` argument of the
 * `COMMIT_DOCUMENT_EDIT` dispatcher branch) additionally re-checks
 * `documentId`, `documentRevision` and `branchRevision` against the live state,
 * and a publish extends the stored document without reconverting it — so the
 * gate depends on input freshness, not on the reconversion being byte-stable
 * (conversion mints fresh `AssetId`s from the asset registry's identity cache).
 */
export type DurableDocumentStatus = DurableConversionStatus | 'stale';

type DurableProjection = {
  document: DurableDocument | null;
  status: DurableDocumentStatus;
  diagnostics: readonly MigrationDiagnostic[];
  legacyCursorToDurableCursor?: readonly number[];
  /** Set by a conversion that deferred its asset settlement to the caller, which kept or refused what it converted. */
  settlement?: DeferredAssetSettlement;
};

export type DurablePresentationStatus = 'unpublished' | 'durable' | 'legacy-fallback';
export type DurablePresentationReason =
  | 'unsupported-source'
  | 'ownership-unproven'
  | 'frame-parity-unproven'
  | 'materialization-refused'
  | 'layer-coverage'
  | 'renderer-incompatible'
  | 'stale';

export type DurablePresentationRecord = Readonly<{
  status: DurablePresentationStatus;
  cursor: number | null;
  reason: DurablePresentationReason | null;
  detail?: string;
}>;

export type DurableNavigationPresentationOutcome =
  | Readonly<{ status: 'durable'; layers: LayersRecord; frame: DocumentFrame; cursor: number }>
  | Readonly<{ status: 'legacy-fallback'; reason: DurablePresentationReason; cursor: number }>
  | Readonly<{ status: 'stale'; reason: 'stale'; cursor: number }>;

/**
 * Canvas navigation has exactly one complete presentation authority. `pending`
 * deliberately writes nothing, preserving the prior canvas until publication
 * accepts either the durable projection or the replayed legacy layers.
 */
export type RenderSelector = Readonly<{
  source: 'legacy' | 'pending' | 'durable';
  documentId: string;
  documentRevision: number;
  branchRevision: number;
  historyCursor: number;
  frame: DocumentFrame;
}>;

/** Force all durable paths to fall back to legacy. For emergency rollback and testing. */
let forceLegacyMode = false;

export function setForceLegacyMode(enabled: boolean): void {
  forceLegacyMode = enabled;
}

export function getForceLegacyMode(): boolean {
  return forceLegacyMode;
}

const EMPTY_DURABLE_PRESENTATION: DurablePresentationRecord = Object.freeze({
  status: 'unpublished',
  cursor: null,
  reason: null,
});

type DurablePresentationPublication = Readonly<{
  documentId: string;
  documentRevision: number;
  branchRevision: number;
  historyIndex: number;
  durableRevision: number;
  /** Background append publication may accept the already-visible legacy selector. */
  allowLegacySelector: boolean;
  record: DurablePresentationRecord;
}>;

type HistoryReplayPresentationToken = Readonly<{
  attemptId: number;
  documentId: string;
  documentRevision: number;
  branchRevision: number;
  historyIndex: number;
}>;

export function durablePresentationMismatch(
  replayLayer: DurableReplayLayer,
  existing: Layer,
  bounds: Layer['pos']
): string | null {
  return durableLayerPresentationMismatch(replayLayer, existing, bounds);
}

export function durablePresentationIsRendererIdentical(
  replayLayer: DurableReplayLayer,
  existing: Layer,
  bounds: Layer['pos']
): boolean {
  return durablePresentationMismatch(replayLayer, existing, bounds) === null;
}

export type StoreData = {
  // refs
  canvasRef: RefObject<HTMLCanvasElement | null>;
  toolOverlayRef: RefObject<HTMLCanvasElement | null>;
  rectOverlayRef: RefObject<HTMLCanvasElement | null>;
  selectionAntsOverlayRef: RefObject<HTMLCanvasElement | null>;
  containerRef: RefObject<HTMLDivElement | null>;

  currentArgs: React.RefObject<ToolArgs>;
  currentArgsForCommit: React.RefObject<ToolArgs>;
  transientToolPreview: React.RefObject<boolean>;
  clearPreviewLayers: () => void;
  /**
   * Promotion of a disposable presentation cache. The bitmaps are materialized
   * asynchronously and published only while the requesting layers still hold
   * those exact canvases, so no runtime layer is mutated outside a reducer
   * publication. Pass every layer a single commit produced in one call.
   */
  promoteLayerPresentation: (request: LayerPresentationRequest | readonly LayerPresentationRequest[]) => void;
  /** Internal presentation publication; logical layer state is checked by the store. */
  publishRuntimePresentation: (layers: LayersRecord) => void;
  /** Internal adoption registration; the action is not part of public dispatch. */
  adoptLayerBitmaps: (bitmaps: readonly BitmapSource[], lease?: BitmapLease) => void;
  /**
   * Whether `candidate` is the operation THIS Store's authority issued and it is still the current, ready one. Only an observation: it
   * gives no operation, permit or authority, so a hook can tell a command of this Store from a genuine one of another Store.
   */
  ownsReadyOperation: (candidate: unknown) => boolean;
  /**
   * Publishes the plan of a History command held by `operation`: the timeline and the presentation of its target as one transition.
   * `paint` draws the visible canvas for the layers and the document frame the Store is about to publish, synchronously, and says
   * whether it did; a refusal of it leaves the accepted state as it was. Dormant: nothing calls it until the command that holds the
   * page is issued (PEWORK-1672). The plan is a request by row identity and the state it was chosen against, not a timeline and not
   * a replay: the Store reads it once at the offer (what the caller does to its own objects afterwards is not its input), derives
   * the timeline from the accepted rows, makes the replay itself from those rows (there is nothing for a caller to offer: no layer,
   * frame, selection or pixel), and takes one offer per operation, whatever it came to (a refusal ends the intent; a fresh command has a fresh operation).
   *
   * What the host owes it: `plan.base` read from `getCurrentState()`; `operation.release()` in a `finally` after the outcome and
   * never inside `paint`, followed by whatever the page could not do while the command held it (the display backing grows only
   * once nothing holds the page); and, after ANY refusal once `paint` has been called, a redraw of the accepted state while the
   * page is still held, since the canvas may already show the target.
   */
  publishHistoryPlan: (
    plan: HistoryPlan,
    operation: EditorOperation,
    paint: (layers: LayersRecord, frame: DocumentFrame) => boolean
  ) => Promise<HistoryPlanOutcome>;
  publishDurableNavigationPresentation: (attemptId?: number) => Promise<DurableNavigationPresentationOutcome>;
  /** Starts a unique replay attempt scoped to a document generation. */
  beginHistoryReplayPresentation: (documentId: string, documentRevision: number) => number;
  /** True only while the supplied attempt is the current, unfinished replay. */
  isHistoryReplayPresentationCurrent: (attemptId: number) => boolean;
  /** Whether this document generation has replay work waiting for publication or finalization. */
  hasPendingHistoryReplayPresentation: (documentId: string, documentRevision: number) => boolean;
  /** Ends the current attempt without retiring caches when its publication became stale. */
  cancelHistoryReplayPresentation: (attemptId: number) => void;
  /** Retire replay-departed caches after accepted pixels or a completed rollback. */
  finalizeHistoryReplayPresentation: (token: HistoryReplayPresentationToken) => boolean;
  // Transient previews are document-scoped, not hook-instance-scoped. This
  // lets toolbars, export, and tool switching share one draft transaction.
  previewLayers: React.MutableRefObject<Record<LayerId, LayerPreviewRecord>>;

  // file / image state
  hasImage: boolean;
  hasUnsavedChanges: boolean;
  fileName: string;
  totalSize: Size;
  documentFrame: DocumentFrame;
  /** Pixels per inch, or null when none is set (`document-resolution.ts`). */
  documentResolution: DocumentResolution;

  // tool state (that changes not so frequently)
  toolName: ToolName;

  // layers
  layers: LayersRecord;
  deletedLayers: LayersRecord;
  activeLayerId: LayerId | null;

  // selections (supports multiple selections for future extensions)
  selections: Selection[];
  activeSelectionId: string | null;
  selectionDraft: SelectionDraftState;
  selectionCleared: ClearedSelectionState | null;
  selectionClipboard: SelectionClipboard | null;

  // history
  history: HistoryItem[];
  historyIndex: number;
  documentId: string;
  documentRevision: number;
  branchRevision: number;
  /** Durable logical document used by successful navigation/export; legacy history remains the structural fallback. */
  durableDocument: DurableDocument | null;
  /** A non-current sidecar must never be used as a replay or export input. */
  durableStatus: DurableDocumentStatus;
  durableDiagnostics: readonly MigrationDiagnostic[];
  /** Dev-only evidence of the last durable navigation publication decision. */
  durablePresentation: DurablePresentationRecord;
  /**
   * A leased, runtime-shaped durable render snapshot. Canvas navigation may
   * select it, but export and logical replay remain legacy-authoritative.
   */
  durableRenderProjection: DurableRenderProjection | null;
  /** The complete authority selected for desktop/tablet canvas navigation. */
  renderSelector: RenderSelector;
  viewStateRef: { current: ViewState };
  viewState: ViewState;
  setViewState: (partial: Partial<ViewState>) => void;

  // colors
  color: string;
  backgroundColor: string;

  // // misc
  // zoomDataRef: React.MutableRefObject<ZoomData>;
  // setZoomData: (d: ZoomData) => void;
};

type StoreUpdates = Partial<
  Omit<
    StoreData,
    | 'history'
    | 'historyIndex'
    | 'documentId'
    | 'documentRevision'
    | 'branchRevision'
    | 'durableDocument'
    | 'durableStatus'
    | 'durableDiagnostics'
    | 'durableRenderProjection'
    | 'promoteLayerPresentation'
    | 'publishRuntimePresentation'
    | 'adoptLayerBitmaps'
    | 'ownsReadyOperation'
    | 'publishHistoryPlan'
    | 'beginHistoryReplayPresentation'
    | 'finalizeHistoryReplayPresentation'
  >
>;

/**
 * `BATCH_UPDATES` is the intended shape of a metadata-only batch. The action
 * keeps the wider legacy payload for compatibility with existing callers; no
 * production writer uses it for layer, frame, selection, or history state.
 */
export type StoreMetadataUpdates = Pick<StoreUpdates, 'fileName' | 'hasImage' | 'hasUnsavedChanges'>;

type ReorderLayersIntent = {
  layerToMoveId: LayerId;
  afterWhichLayerId?: LayerId | null;
};

type ReorderLayersIntentAction = {
  type: 'REORDER_LAYERS';
  /** Callers provide intent only; the store owns the history and projection metadata. */
  payload: ReorderLayersIntent;
  historyItem?: never;
  durableProjection?: never;
};

type ReorderLayersCommittedAction = {
  type: 'REORDER_LAYERS';
  payload: ReorderLayersIntent;
  /** Dispatcher-owned metadata keeps the reducer and fast path on one history item and conversion. */
  historyItem: HistoryItem;
  durableProjection: DurableProjection;
};

type ReorderLayersAction = ReorderLayersIntentAction | ReorderLayersCommittedAction;

type CommitDocumentEditIntentPayload = {
  updates?: StoreUpdates;
  historyItem: HistoryItem;
  /** The durable entry the append boundary planned for this edit. */
  durableEntry?: DurableHistoryEntry | null;
  /** Diagnostics from the append boundary; they are folded into the projection. */
  durableDiagnostics?: readonly MigrationDiagnostic[];
  durableDocument?: never;
  durableStatus?: never;
};

type CommitDocumentEditCommittedPayload = Omit<CommitDocumentEditIntentPayload, 'durableDocument' | 'durableStatus'> & {
  durableDocument: DurableDocument | null;
  durableStatus: DurableDocumentStatus;
  durableDiagnostics: readonly MigrationDiagnostic[];
};

type ApplyHistoryReplayIntentPayload = {
  updates: StoreUpdates;
  timeline: HistoryTimeline;
  durableDiagnostics?: readonly MigrationDiagnostic[];
  /** Compensation-only: restore the dirty state captured before a refused replay. */
  preserveHasUnsavedChanges?: boolean;
  durableDocument?: never;
  durableStatus?: never;
};

type ApplyHistoryReplayCommittedPayload = Omit<ApplyHistoryReplayIntentPayload, 'durableDocument' | 'durableStatus'> & {
  durableDocument: DurableDocument | null;
  durableStatus: DurableDocumentStatus;
  durableDiagnostics: readonly MigrationDiagnostic[];
  /** Dispatcher-owned: only navigation starts in a hold-before-paint state. */
  renderSelector?: RenderSelector;
};

type ReplaceDocumentIntentPayload = {
  documentId: string;
  updates: StoreUpdates;
  history: HistoryItem[];
  historyIndex?: number;
  /**
   * Keep the outgoing document alive as a parked, switchable document instead of disposing it (PEWORK-578). Only meaningful
   * when the id changes; the caller captures the outgoing slice with `captureDocumentSlice(getCurrentState())` first.
   */
  retainOutgoing?: boolean;
  /** An Open's replacement carries the receipt of the file it publishes; the Store accepts it at the commit. */
  result?: ResultReceipt;
  durableDiagnostics?: readonly MigrationDiagnostic[];
  durableDocument?: never;
  durableStatus?: never;
};

type ReplaceDocumentCommittedPayload = Omit<ReplaceDocumentIntentPayload, 'durableDocument' | 'durableStatus'> & {
  durableDocument: DurableDocument | null;
  durableStatus: DurableDocumentStatus;
  durableDiagnostics: readonly MigrationDiagnostic[];
};

export type Action =
  | { type: 'SET_HAS_IMAGE'; payload: boolean }
  | { type: 'SET_HAS_UNSAVED_CHANGES'; payload: boolean }
  | { type: 'SET_FILE_NAME'; payload: string }
  | { type: 'SET_ORIGINAL_IMAGE'; payload: boolean }
  | { type: 'SET_SIZE'; payload: Size }
  | { type: 'SET_TOOL_NAME'; payload: ToolName }
  | { type: 'SET_LAYERS'; payload: LayersRecord }
  | { type: 'SET_ACTIVE_LAYER'; payload: LayerId | null }
  | { type: 'ADD_LAYER'; payload: { layers: LayersRecord; activeLayerId: LayerId } }
  | { type: 'PROMOTE_LAYER_PRESENTATIONS'; payload: LayerPresentationBatch }
  | ReorderLayersAction
  /**
   * Document metadata only, such as save state. Layer, frame, selection, and
   * history mutations have their own actions, so a history writer can never be
   * hidden inside a metadata batch.
   */
  | { type: 'BATCH_UPDATES'; payload: StoreUpdates }
  /**
   * What an accepted Save reports back, as an exact receipt instead of a metadata batch (PEWORK-1749). The receipt is the Save
   * writer's own (see `save-receipt.ts`) and is spent here, once; a payload nobody issued, or one already spent, changes nothing.
   * It renames only the document the file was written from, and marks it saved only when the writer says nothing changed since and
   * the document is still at the cursor the file was captured at. A receipt for any other document, a reopened one included,
   * changes nothing. It is metadata only: no projection, presentation or render selector is touched.
   */
  | { type: 'APPLY_SAVE_RECEIPT'; payload: { receipt: SaveReceipt; markSaved: boolean } }
  | {
      type: 'COMMIT_DOCUMENT_EDIT';
      payload: CommitDocumentEditIntentPayload | CommitDocumentEditCommittedPayload;
    }
  | {
      type: 'APPLY_HISTORY_REPLAY';
      payload: ApplyHistoryReplayIntentPayload | ApplyHistoryReplayCommittedPayload;
    }
  | {
      type: 'REPLACE_DOCUMENT';
      payload: ReplaceDocumentIntentPayload | ReplaceDocumentCommittedPayload;
    }
  /**
   * Make a PARKED document the live one, reinstating its own id, revision and history (not minting a new one), and park the
   * document that was live, if there is one. Refused with no state change unless `incoming` is a parked document.
   */
  | { type: 'SWITCH_DOCUMENT'; payload: { incoming: DocumentSlice } }
  /**
   * End the LIVE document and leave the store with no document (the empty workspace), for closing the last photo. The id is
   * disposed like any departing document; the revision keeps counting so nothing from the closed document can match it again.
   * Refused with no state change when there is no real live document or a history replay is unpublished.
   */
  | { type: 'CLOSE_LIVE_DOCUMENT' }
  /**
   * Park the LIVE document and leave the store with no live one: the workspace shell (PEWORK-581). It allocates and disposes
   * nothing; the caller captures the slice first, then ends that document with RELEASE_PARKED_DOCUMENT or returns to one with
   * SWITCH_DOCUMENT. Refused with no state change when there is no real live document or a history replay is unpublished.
   */
  | { type: 'PARK_LIVE_DOCUMENT' }
  /** End a parked document's lifetime: its assets and presentation caches are released. Refused for a live or unknown id. */
  | { type: 'RELEASE_PARKED_DOCUMENT'; payload: { documentId: string; receipt: ParkedReleaseReceipt } }
  | {
      type: 'SET_DURABLE_STATUS';
      payload: { status: DurableDocumentStatus; diagnostics: readonly MigrationDiagnostic[] };
    }
  | { type: 'SET_COLOR'; payload: string }
  | { type: 'SET_BACKGROUND_COLOR'; payload: string }
  | { type: 'SWAP_COLORS' }
  | { type: 'RESET_COLORS' }
  | { type: 'SET_SELECTIONS'; payload: Selection[] }
  | { type: 'ADD_SELECTION'; payload: Selection }
  | { type: 'COMMIT_SELECTION'; payload: Selection }
  | { type: 'UPDATE_SELECTION'; payload: Selection }
  | { type: 'MOVE_SELECTION'; payload: Selection }
  | { type: 'SET_ACTIVE_SELECTION'; payload: string | null }
  | { type: 'START_SELECTION_DRAFT'; payload: { sourceTool: SelectionSourceTool } }
  | { type: 'CANCEL_SELECTION_DRAFT' }
  | { type: 'SET_SELECTION_CLIPBOARD'; payload: SelectionClipboard | null }
  | { type: 'MARK_SELECTION_COPIED'; payload: { id: string } }
  | { type: 'CLEAR_SELECTIONS' };

type InternalAction =
  | { type: 'PUBLISH_RUNTIME_PRESENTATION'; payload: { layers: LayersRecord } }
  | { type: 'ADOPT_LAYER_BITMAPS'; payload: { bitmaps: readonly BitmapSource[]; lease?: BitmapLease } }
  | {
      type: 'SET_DURABLE_PRESENTATION';
      payload: DurablePresentationPublication & {
        projection: DurableRenderProjection | null;
        runtimeLayers?: LayersRecord;
      };
    }
  | HistoryPlanCommit;

/**
 * What the private History command writes (PEWORK-1672): the published timeline and, when its target has one, the presentation of
 * that target, as ONE transition. It is not the public `APPLY_HISTORY_REPLAY`, which arms a selector that a later record resolves,
 * and it is permit-only while a command holds the page, so nothing but the command that holds it can write it. `replay` is the same
 * committed payload as that action's, without a selector of its own: the reducer arms the pending one only for a presentation that can
 * resolve it. `presentation` is null when the target is shown through the legacy layers (the durable sidecar is not current).
 * Accepted whole or refused whole: the state comes back as it was when either half is refused.
 */
export type HistoryPlanCommit = {
  type: 'COMMIT_HISTORY_PLAN';
  payload: {
    replay: Omit<ApplyHistoryReplayCommittedPayload, 'renderSelector'>;
    presentation: {
      record: DurablePresentationRecord;
      projection: DurableRenderProjection | null;
      /** The runtime layers as the plan leaves them, with the composed bitmaps laid over them. */
      runtimeLayers?: LayersRecord;
    } | null;
  };
};

/**
 * What a History command asks for, by the identity of a row and nothing else: the Store derives the timeline from it and from the
 * accepted rows, so a timeline, a cursor or a branch that the accepted history does not lead to cannot be asked for. `jump` is Undo,
 * Redo and a click on a row (the rows and the branch stay, the cursor moves to that row); `toggle` flips the enabled flag of that row
 * through the same rule as every other toggle (the cursor stays, the rows and the branch are recomputed).
 */
export type HistoryRequest = Readonly<{ kind: 'jump' | 'toggle'; historyId: string }>;

/**
 * The plan of one History command (PEWORK-1672): the row it asks for, and the accepted rows the caller chose it against. It carries
 * no replay: the Store makes the replay itself, from its own accepted state, with the same builder the hook's navigation calls, so
 * there is no layer, frame, selection or pixel for a caller to offer. It is sealed synchronously at the offer (the Store keeps its
 * own copies of what it reads), and the timeline is derived from the accepted rows.
 */
export type HistoryPlan = Readonly<{
  /**
   * The accepted state the request was made against; it has to be unchanged when the plan is committed. Read from
   * `getCurrentState()`: the rows of a rendered state are a different array from the ones the dispatcher holds after any accepted
   * write. It only expresses what the caller saw: the rows the timeline is derived from are the accepted ones (judged identical to the
   * state the replay is then made from), and the Store takes no layer, frame, selection or pixel from it.
   */
  base: Readonly<Pick<StoreData, 'documentId' | 'documentRevision' | 'branchRevision' | 'historyIndex' | 'history'>>;
  request: HistoryRequest;
}>;
/** A plan as the Store holds it after reading it once: its own copies. */
type SealedHistoryPlan = Readonly<{
  base: HistoryPlan['base'];
  request: HistoryRequest;
}>;
/**
 * Why the replay of a plan could not be made from the accepted rows: a layer would lose its place in the stack ('anchor-missing'), a
 * switch would leave a later edit outside the pixels it now gets ('raster-changed') or that could not be checked
 * ('raster-unchecked'), or replay failed for another reason ('failed').
 */
export type HistoryReplayFailure = 'anchor-missing' | 'raster-changed' | 'raster-unchecked' | 'failed';
/**
 * Why a plan was not published: the command no longer holds the page ready ('operation'), the accepted document moved or the Store
 * went away ('stale'), its durable conversion was refused ('conversion'), memory owed by an earlier command is not settled
 * ('memory': before any private replay, before the drawing and, asked again after it, at the commit, whatever the presentation),
 * the visible canvas could not be drawn ('paint'), the replay the accepted rows lead to could not be made ('replay', with why), or
 * the plan is not one the accepted rows lead to, cannot be read, or does not reduce over the state it names ('incoherent': the same
 * plan over the same state will be refused again, which a race is not). In every case nothing was published and nothing of what
 * the command took is owed; the canvas is the exception, see `publishHistoryPlan`.
 */
export type HistoryPlanOutcome =
  | Readonly<{ status: 'published'; presentation: 'durable' | 'legacy' }>
  | Readonly<{ status: 'refused'; reason: 'operation' | 'stale' | 'conversion' | 'memory' | 'paint' | 'incoherent' }>
  | Readonly<{ status: 'refused'; reason: 'replay'; failure: HistoryReplayFailure }>;
/** What the commit of one plan needs beyond its data, held against the exact action: only the command that made it can commit it. */
type HistoryPlanContext = {
  holdings: readonly { bitmap: BitmapSource; release: () => void }[];
  operation: EditorOperation;
  paint: (layers: LayersRecord, frame: DocumentFrame) => boolean;
  refusal: 'memory' | 'paint' | 'stale' | 'incoherent' | 'operation' | null;
};

type StoreAction = Action | InternalAction;

export type PublicAction = Action;
/** Exact public action identities whose authoritative state was installed; cleanup cannot revoke this receipt. */
const acceptedEditActions = new WeakSet<object>();
export function wasDocumentEditAccepted(action: PublicAction): boolean {
  return acceptedEditActions.has(action);
}

export type StoreDispatch = Dispatch<PublicAction>;
type ReplayAnchor = {
  attempt: number;
  rollback: ApplyHistoryReplayIntentPayload;
  cursor: number;
  branch: number;
  entries: StoreData['history'];
  /** A rollback for this attempt threw, so the store may still hold a state that was never painted. */
  rollbackThrew?: boolean;
  /** `rollback` was built on such a state: restoring it verifies nothing, only an accepted paint ends the attempt. */
  unverified?: boolean;
};
type StoreContextState = StoreData & {
  replayAnchor?: { current: ReplayAnchor | null };
  /** Read-only view, for a memory census, of what this store's presentation scope still holds. */
  censusPresentationHoldings: () => ReturnType<DocumentPresentationScope['censusHoldings']>;
  /** PEWORK-1538: the clipboard's hold on the memory ledger. Empty while there is no ledger. */
  selectionClipboardCharge: SelectionClipboardCharge;
  getCurrentState: () => StoreData;
  isStoreMounted: () => boolean;
  /**
   * True while the releases of an accepted transition run: the Store then refuses every other document edit. A writer asks it
   * before it drops a preview or a draft for an edit that would be refused.
   */
  isReleasingBackings?: () => boolean;
  /**
   * True while no document is live but others are parked, read from the dispatcher's own state. The store then refuses every
   * action that `SHELL_ACTION_POLICY` does not allow.
   */
  isWorkspaceShell: () => boolean;
};
type StoreContextValue = [StoreContextState, StoreDispatch];

/**
 * The action kinds `dispatchAction` handles itself, in the order the chain below
 * tests them.
 *
 * Each one either needs a side effect the reducer cannot perform — asset
 * transactions, bitmap liveness, closing a superseded cache — or must publish a
 * committed payload whose durable fields only the dispatcher can compute. A kind
 * that needs neither belongs in the reducer, and this list is where saying so is
 * checked: `dispatchAction`'s trailing assertion only compiles while the chain
 * above covers exactly these names, so deleting a branch or adding one without
 * adding the name here fails `npm run tsc` rather than quietly changing which
 * transitions bypass the default.
 *
 * The exported name is the list a test pins, not a second place to register a
 * kind: the assertion at the end of `dispatchAction` is what ties it to the
 * branches.
 */
export const INTERCEPTED_STORE_ACTION_TYPES = [
  'PROMOTE_LAYER_PRESENTATIONS',
  'ADOPT_LAYER_BITMAPS',
  'PUBLISH_RUNTIME_PRESENTATION',
  'REORDER_LAYERS',
  'COMMIT_DOCUMENT_EDIT',
  'APPLY_HISTORY_REPLAY',
  'COMMIT_HISTORY_PLAN',
  'REPLACE_DOCUMENT',
  'SWITCH_DOCUMENT',
  'RELEASE_PARKED_DOCUMENT',
  'CLOSE_LIVE_DOCUMENT',
  'PARK_LIVE_DOCUMENT',
] as const satisfies readonly StoreAction['type'][];

const INTERCEPTED_STORE_ACTIONS: ReadonlySet<StoreAction['type']> = new Set(INTERCEPTED_STORE_ACTION_TYPES);

/**
 * What each action kind may do in the workspace shell, where no document is live but others are parked (PEWORK-581). There is
 * nothing to edit there, and a document published there would be live beside parked photos without a session that owns it, so a
 * kind is refused unless it is one of these:
 *  - SWITCH_DOCUMENT and RELEASE_PARKED_DOCUMENT, the two ways out: make a parked photo live, or end one;
 *  - the tool, the colours and the selection clipboard, which every photo shares and no document owns;
 *  - PROMOTE_LAYER_PRESENTATIONS, which matches no layer here and so closes the late bitmap instead of leaking it;
 *  - ADOPT_LAYER_BITMAPS, which changes no state but takes ownership of a raster whose edit was refused, so that it is closed
 *    when a photo becomes live unless another document owns it too. A leased one stays under the document it names.
 * The record is exhaustive, so a new kind does not compile until it is decided here.
 */
export const SHELL_ACTION_POLICY = {
  SET_HAS_IMAGE: 'refused',
  SET_HAS_UNSAVED_CHANGES: 'refused',
  SET_FILE_NAME: 'refused',
  SET_ORIGINAL_IMAGE: 'refused',
  SET_SIZE: 'refused',
  SET_TOOL_NAME: 'allowed',
  SET_LAYERS: 'refused',
  SET_ACTIVE_LAYER: 'refused',
  ADD_LAYER: 'refused',
  PROMOTE_LAYER_PRESENTATIONS: 'allowed',
  REORDER_LAYERS: 'refused',
  BATCH_UPDATES: 'refused',
  APPLY_SAVE_RECEIPT: 'refused',
  COMMIT_DOCUMENT_EDIT: 'refused',
  APPLY_HISTORY_REPLAY: 'refused',
  REPLACE_DOCUMENT: 'refused',
  SWITCH_DOCUMENT: 'allowed',
  RELEASE_PARKED_DOCUMENT: 'allowed',
  CLOSE_LIVE_DOCUMENT: 'refused',
  PARK_LIVE_DOCUMENT: 'refused',
  SET_DURABLE_STATUS: 'refused',
  SET_COLOR: 'allowed',
  SET_BACKGROUND_COLOR: 'allowed',
  SWAP_COLORS: 'allowed',
  RESET_COLORS: 'allowed',
  SET_SELECTIONS: 'refused',
  ADD_SELECTION: 'refused',
  COMMIT_SELECTION: 'refused',
  UPDATE_SELECTION: 'refused',
  MOVE_SELECTION: 'refused',
  SET_ACTIVE_SELECTION: 'refused',
  START_SELECTION_DRAFT: 'refused',
  CANCEL_SELECTION_DRAFT: 'refused',
  SET_SELECTION_CLIPBOARD: 'allowed',
  MARK_SELECTION_COPIED: 'refused',
  CLEAR_SELECTIONS: 'refused',
  PUBLISH_RUNTIME_PRESENTATION: 'refused',
  ADOPT_LAYER_BITMAPS: 'allowed',
  SET_DURABLE_PRESENTATION: 'refused',
  COMMIT_HISTORY_PLAN: 'refused',
} as const satisfies Record<StoreAction['type'], 'allowed' | 'refused'>;

/**
 * What each action kind may do while a foreground decode holds the page (PEWORK-1749, PEDEC-50; see `foreground-authority.ts`).
 * An Open, a drop, Add Photo or a Recover that is decoding owns the editor until it ends, and the Store, not each caller, decides:
 *  - 'owner': refused unless the publication that is running holds the custody that is decoding. A caller that skipped the disabled
 *    controls, a keyboard shortcut or a stale handle is refused here, with the same silence the workspace shell gives.
 *  - 'settle': always admitted, because refusing it would strand something or because it is not an edit of the document: the
 *    promotion, adoption, release and cancel kinds that give a raster or a draft back, the durable save status an admitted write
 *    reports, and the colours and the selection clipboard that no document owns (the shell policy says the same of them).
 * Nothing here is classified as a pure view: pan and zoom do not pass through the Store's actions. The record is exhaustive, so a
 * new kind does not compile until it is decided here.
 */
export const FOREGROUND_ACTION_POLICY = {
  SET_HAS_IMAGE: 'owner',
  SET_HAS_UNSAVED_CHANGES: 'owner',
  SET_FILE_NAME: 'owner',
  SET_ORIGINAL_IMAGE: 'owner',
  SET_SIZE: 'owner',
  SET_TOOL_NAME: 'owner',
  SET_LAYERS: 'owner',
  SET_ACTIVE_LAYER: 'owner',
  ADD_LAYER: 'owner',
  PROMOTE_LAYER_PRESENTATIONS: 'settle',
  REORDER_LAYERS: 'owner',
  BATCH_UPDATES: 'owner',
  // The one document write that is not the decoding command's own: a Save that finished while a file decodes reports the document it
  // wrote, and the Store applies it only to that document, only as far as the document still matches it (see the reducer).
  APPLY_SAVE_RECEIPT: 'settle',
  COMMIT_DOCUMENT_EDIT: 'owner',
  APPLY_HISTORY_REPLAY: 'owner',
  REPLACE_DOCUMENT: 'owner',
  SWITCH_DOCUMENT: 'owner',
  RELEASE_PARKED_DOCUMENT: 'settle',
  CLOSE_LIVE_DOCUMENT: 'owner',
  PARK_LIVE_DOCUMENT: 'owner',
  SET_DURABLE_STATUS: 'settle',
  SET_COLOR: 'settle',
  SET_BACKGROUND_COLOR: 'settle',
  SWAP_COLORS: 'settle',
  RESET_COLORS: 'settle',
  SET_SELECTIONS: 'owner',
  ADD_SELECTION: 'owner',
  COMMIT_SELECTION: 'owner',
  UPDATE_SELECTION: 'owner',
  MOVE_SELECTION: 'owner',
  SET_ACTIVE_SELECTION: 'owner',
  START_SELECTION_DRAFT: 'owner',
  CANCEL_SELECTION_DRAFT: 'settle',
  SET_SELECTION_CLIPBOARD: 'settle',
  MARK_SELECTION_COPIED: 'owner',
  CLEAR_SELECTIONS: 'owner',
  PUBLISH_RUNTIME_PRESENTATION: 'owner',
  ADOPT_LAYER_BITMAPS: 'settle',
  SET_DURABLE_PRESENTATION: 'settle',
  COMMIT_HISTORY_PLAN: 'owner',
} as const satisfies Record<StoreAction['type'], 'owner' | 'settle'>;

/**
 * What each action kind may do while a semantic command (a History command) holds the page, waiting for an earlier holder or not
 * (PEWORK-1672, PEMSG-10978, PEMSG-11124, PEMSG-11198). The command is the only writer: an independent write that lands beside it,
 * or between its steps, would be replayed over or lost, so every kind that is not the command's own is decided here:
 *  - 'refused': refused unless it is the exact action the command permitted for itself, once (`EditorAuthority.permit`). Every
 *    'owner' kind, and the 'settle' kinds that are a generic state change rather than a settlement: the durable status (it clears
 *    the accepted projection; only the command's own terminal recovery reports it), the selection clipboard (no substitute for a
 *    Copy while the command owns the page; a Copy that already finished has dispatched before the page was taken) and the cancel of
 *    a selection draft (no new draft starts, and a stale cancel is not the command's).
 *  - 'allowed': what only settles an earlier owner's obligation, or is no document's state. The presentation kinds finish or
 *    discard what an earlier optional holder had already issued (no new producer is admitted while the page is held, so nothing new
 *    arrives), the save and parked-release kinds act only on the exact receipt of an operation that was already accepted, and the
 *    colours belong to no document, so a colour change neither waits nor supersedes the command.
 *  - 'leased': the adoption of rasters is admitted only when it is the leased release of an adoption that already holds them: giving
 *    them back must stay reachable, and a raw adoption is a publication of the document.
 * The record is exhaustive, so a new kind does not compile until it is decided here, and a kind that the foreground policy calls an
 * 'owner' write cannot be 'allowed' (the census in StoreContext.operation-admission pins that).
 */
export const OPERATION_ACTION_POLICY = {
  SET_HAS_IMAGE: 'refused',
  SET_HAS_UNSAVED_CHANGES: 'refused',
  SET_FILE_NAME: 'refused',
  SET_ORIGINAL_IMAGE: 'refused',
  SET_SIZE: 'refused',
  SET_TOOL_NAME: 'refused',
  SET_LAYERS: 'refused',
  SET_ACTIVE_LAYER: 'refused',
  ADD_LAYER: 'refused',
  PROMOTE_LAYER_PRESENTATIONS: 'allowed',
  REORDER_LAYERS: 'refused',
  BATCH_UPDATES: 'refused',
  APPLY_SAVE_RECEIPT: 'allowed',
  COMMIT_DOCUMENT_EDIT: 'refused',
  APPLY_HISTORY_REPLAY: 'refused',
  REPLACE_DOCUMENT: 'refused',
  SWITCH_DOCUMENT: 'refused',
  RELEASE_PARKED_DOCUMENT: 'allowed',
  CLOSE_LIVE_DOCUMENT: 'refused',
  PARK_LIVE_DOCUMENT: 'refused',
  SET_DURABLE_STATUS: 'refused',
  SET_COLOR: 'allowed',
  SET_BACKGROUND_COLOR: 'allowed',
  SWAP_COLORS: 'allowed',
  RESET_COLORS: 'allowed',
  SET_SELECTIONS: 'refused',
  ADD_SELECTION: 'refused',
  COMMIT_SELECTION: 'refused',
  UPDATE_SELECTION: 'refused',
  MOVE_SELECTION: 'refused',
  SET_ACTIVE_SELECTION: 'refused',
  START_SELECTION_DRAFT: 'refused',
  CANCEL_SELECTION_DRAFT: 'refused',
  SET_SELECTION_CLIPBOARD: 'refused',
  MARK_SELECTION_COPIED: 'refused',
  CLEAR_SELECTIONS: 'refused',
  PUBLISH_RUNTIME_PRESENTATION: 'refused',
  ADOPT_LAYER_BITMAPS: 'leased',
  SET_DURABLE_PRESENTATION: 'allowed',
  COMMIT_HISTORY_PLAN: 'refused',
} as const satisfies Record<StoreAction['type'], 'refused' | 'allowed' | 'leased'>;

type UninterceptedActionType = Exclude<StoreAction['type'], (typeof INTERCEPTED_STORE_ACTION_TYPES)[number]>;

/** Photoshop's Default Foreground and Background Colors: black over white. */
export const DEFAULT_FOREGROUND_COLOR = '#000000';
export const DEFAULT_BACKGROUND_COLOR = '#ffffff';

const StoreContext = createContext<StoreContextValue | undefined>(undefined);
const AuthorityContext = createContext<EditorAuthority | null>(null);

const initialState: StoreData = {
  canvasRef: { current: null },
  toolOverlayRef: { current: null },
  rectOverlayRef: { current: null },
  selectionAntsOverlayRef: { current: null },
  containerRef: { current: null },
  viewStateRef,
  viewState: DEFAULT_VIEW_STATE,
  setViewState: () => undefined,

  currentArgs: { current: {} as ToolArgs },
  currentArgsForCommit: { current: {} as ToolArgs },
  transientToolPreview: { current: false },
  clearPreviewLayers: () => undefined,
  promoteLayerPresentation: () => undefined,
  publishRuntimePresentation: () => undefined,
  adoptLayerBitmaps: () => undefined,
  ownsReadyOperation: () => false,
  publishHistoryPlan: async () => ({ status: 'refused', reason: 'stale' }),
  publishDurableNavigationPresentation: async () => ({ status: 'legacy-fallback', reason: 'stale', cursor: -1 }),
  beginHistoryReplayPresentation: () => 0,
  isHistoryReplayPresentationCurrent: () => true,
  hasPendingHistoryReplayPresentation: () => false,
  cancelHistoryReplayPresentation: () => undefined,
  finalizeHistoryReplayPresentation: () => false,
  previewLayers: { current: {} },

  hasImage: false,
  hasUnsavedChanges: false,
  fileName: '',
  totalSize: { width: 0, height: 0 },
  documentFrame: { x: 0, y: 0, width: 0, height: 0 },
  documentResolution: null,

  toolName: (DEFAULT_TOOL as ToolName) ?? 'reposition',

  layers: {} as LayersRecord,
  deletedLayers: {} as LayersRecord,
  activeLayerId: null,

  selections: [],
  activeSelectionId: null,
  selectionDraft: { status: 'idle' },
  selectionCleared: null,
  selectionClipboard: null,

  history: [],
  historyIndex: 0,
  documentId: 'uninitialized',
  documentRevision: 0,
  branchRevision: 0,
  durableDocument: null,
  durableStatus: 'unavailable',
  durableDiagnostics: [],
  durablePresentation: EMPTY_DURABLE_PRESENTATION,
  durableRenderProjection: null,
  renderSelector: {
    source: 'legacy',
    documentId: 'uninitialized',
    documentRevision: 0,
    branchRevision: 0,
    historyCursor: 0,
    frame: { x: 0, y: 0, width: 0, height: 0 },
  },

  color: DEFAULT_FOREGROUND_COLOR,
  backgroundColor: DEFAULT_BACKGROUND_COLOR,
};

function normalizeDurableProjection(projection: DurableProjection): DurableProjection {
  // Partial and unavailable projections are diagnostic states only. Keeping
  // their document out of StoreData prevents navigation, export, reorder, and
  // tool hydration from treating an inexact shadow as authoritative.
  return projection.status === 'current' ? projection : { ...projection, document: null };
}

/**
 * The settler of a deferred conversion's assets, for one edit: it settles them against what the edit published (a document: they
 * are kept, and the document's other assets reconciled) or against nothing (`null`: only the conversion's own registrations are
 * released). It runs at most once, however many exits of the edit reach for it. A failure to settle is reported and never replaces
 * what was going to happen (an error already leaving, or a publication that has been made): it records that the settlement was
 * attempted, and nothing more. It does not say that anything was physically retired: a copy whose close throws is forgotten by the
 * registry when its baseline is detached, and what survives of that failure is this report. A projection that did not defer has
 * nothing left to settle.
 */
function conversionSettler(projection: DurableProjection): (published: DurableDocument | null) => void {
  const settlement = projection.settlement;
  let settled = false;
  return (published) => {
    if (!settlement || settled) return;
    // Marked before it runs: a settlement that throws part-way is reported, never run again.
    settled = true;
    try {
      if (published) settlement.commit(published);
      else settlement.rollback();
    } catch (error) {
      // A report that cannot be made must not replace the error that was already leaving.
      reportQuietly('Unable to settle the assets of a durable conversion', error);
    }
  };
}

function appendBoundaryDiagnostics(
  projection: DurableProjection,
  diagnostics: readonly MigrationDiagnostic[]
): DurableProjection {
  const merged: DurableProjection = {
    ...projection,
    diagnostics: [...projection.diagnostics, ...diagnostics],
  };
  // Boundary errors describe an append that the durable side cannot trust. A
  // warning is deliberately retained without changing a current document into
  // an unavailable one; severity is part of the diagnostic contract.
  const hasError = diagnostics.some((diagnostic) => diagnostic.severity === 'error');
  if (!hasError) return normalizeDurableProjection(merged);

  // Entry-level conversion failures describe an inexact history projection and
  // use the diagnostic-only partial state. Append-contract mismatches and
  // thrown conversion failures are stronger boundary/infrastructure failures
  // and remain unavailable. Both paths withhold the document.
  const hasInfrastructureFailure = diagnostics.some(
    (diagnostic) => diagnostic.code === 'conversion-failed' || diagnostic.code === 'durable-append-mismatch'
  );
  return {
    ...merged,
    document: null,
    status: hasInfrastructureFailure ? 'unavailable' : 'partial',
  };
}

function projectionMatchesPresentation(
  projection: DurableRenderProjection | null,
  publication: DurablePresentationPublication
): boolean {
  if (publication.record.status !== 'durable') return projection === null;
  return (
    projection !== null &&
    projection.status === 'durable' &&
    projection.documentId === publication.documentId &&
    projection.documentRevision === publication.documentRevision &&
    projection.branchRevision === publication.branchRevision &&
    projection.historyCursor === publication.record.cursor &&
    projection.durableRevision === publication.durableRevision
  );
}

function legacyRenderSelector(
  documentId: string,
  documentRevision: number,
  branchRevision: number,
  historyCursor: number,
  frame: DocumentFrame
): RenderSelector {
  return {
    source: 'legacy',
    documentId,
    documentRevision,
    branchRevision,
    historyCursor,
    frame: cloneDocumentFrame(frame),
  };
}

function pendingRenderSelector(state: StoreData): RenderSelector {
  return {
    ...legacyRenderSelector(
      state.documentId,
      state.documentRevision,
      state.branchRevision,
      state.historyIndex,
      state.documentFrame
    ),
    source: 'pending',
  };
}

function selectorMatchesPublication(
  state: StoreData,
  publication: DurablePresentationPublication,
  projection: DurableRenderProjection | null
): boolean {
  const selector = state.renderSelector;
  // Navigation must arm a pending selector first; only background append
  // publication may accept the legacy selector that is already painting.
  if (
    (selector.source !== 'pending' && !(publication.allowLegacySelector && selector.source === 'legacy')) ||
    selector.documentId !== publication.documentId ||
    selector.documentRevision !== publication.documentRevision ||
    selector.branchRevision !== publication.branchRevision ||
    selector.historyCursor !== publication.historyIndex ||
    !documentFrameEquals(selector.frame, state.documentFrame)
  ) {
    return false;
  }
  return (
    publication.record.status !== 'durable' ||
    (projection !== null && documentFrameEquals(projection.frame, selector.frame))
  );
}

/**
 * The one post-transition projection, shared by every path that publishes a
 * new timeline: the `COMMIT_DOCUMENT_EDIT` reducer branch, the dispatcher's
 * commit fast path, the `APPLY_HISTORY_REPLAY` reducer branch, the dispatcher's
 * replay path, and the store-owned reorder action.
 *
 * The dispatcher bypasses the reducer and pre-computes `latestStateRef` so a
 * second dispatch in the same React batch is decided against the state the
 * first one produced. When that copy was hand-written it silently dropped
 * `hasUnsavedChanges`, so after an undo the ref disagreed with the published
 * state. One function removes the class of bug rather than the instance.
 */
function projectPublishedTimeline(
  state: StoreData,
  payload: {
    updates?: StoreUpdates;
    timeline: HistoryTimeline;
    durableDocument: DurableDocument | null;
    durableStatus: DurableDocumentStatus;
    durableDiagnostics: readonly MigrationDiagnostic[];
    preserveHasUnsavedChanges?: boolean;
    renderSelector?: RenderSelector;
  }
): StoreData {
  const updates = payload.updates ?? {};
  const nextFrame = updates.documentFrame;
  const documentFrame = nextFrame ? cloneDocumentFrame(nextFrame) : state.documentFrame;
  const durable = normalizeDurableProjection({
    document: payload.durableDocument,
    status: payload.durableStatus,
    diagnostics: payload.durableDiagnostics,
  });
  return {
    ...state,
    ...updates,
    ...(nextFrame ? { documentFrame, totalSize: documentFrameSize(documentFrame) } : {}),
    history: [...payload.timeline.entries],
    historyIndex: payload.timeline.cursor,
    branchRevision: payload.timeline.branchRevision,
    durableDocument: durable.document,
    durableStatus: durable.status,
    durableDiagnostics: durable.diagnostics,
    durablePresentation: EMPTY_DURABLE_PRESENTATION,
    durableRenderProjection: null,
    renderSelector:
      payload.renderSelector ??
      legacyRenderSelector(
        state.documentId,
        state.documentRevision,
        payload.timeline.branchRevision,
        payload.timeline.cursor,
        documentFrame
      ),
    hasUnsavedChanges: payload.preserveHasUnsavedChanges
      ? (updates.hasUnsavedChanges ?? state.hasUnsavedChanges)
      : true,
  };
}

/**
 * Whether a replacement has the shape of the Open of this file: it holds an image, a layer and a History entry, and carries the name
 * of the file. A receipt authorizes the publication of the file it names, not any document a caller builds with it in hand. This is a
 * structural check, refused before anything changes; it does not prove that the layer's pixels are the decoded ones.
 */
function isOpenOf(
  data: ResultReceipt['data'],
  payload: Pick<ReplaceDocumentIntentPayload, 'updates' | 'history'>
): boolean {
  const { updates, history } = payload;
  return (
    updates.hasImage === true &&
    Object.keys(updates.layers ?? {}).length > 0 &&
    history.length > 0 &&
    updates.fileName === data.fileName
  );
}

function replacementFrame(
  state: StoreData,
  payload: Pick<ReplaceDocumentIntentPayload, 'updates' | 'history'>
): DocumentFrame {
  const updates = payload.updates;
  if (updates.documentFrame) return cloneDocumentFrame(updates.documentFrame);
  if (updates.totalSize) return documentFrameFromSize(updates.totalSize);

  const baseline = payload.history[0]?.documentSource;
  if (baseline?.frame) return cloneDocumentFrame(baseline.frame);
  if (baseline?.size) return documentFrameFromSize(baseline.size);
  return cloneDocumentFrame(state.documentFrame);
}

/** One projection for both the reducer and REPLACE_DOCUMENT's dispatcher fast path. */
function projectReplacedDocument(
  state: StoreData,
  payload: Pick<ReplaceDocumentIntentPayload, 'documentId' | 'updates' | 'history' | 'historyIndex'>,
  projection: DurableProjection
): StoreData {
  const nextFrame = replacementFrame(state, payload);
  const durable = normalizeDurableProjection(projection);
  return {
    ...state,
    ...payload.updates,
    documentFrame: cloneDocumentFrame(nextFrame),
    totalSize: documentFrameSize(nextFrame),
    // Never the outgoing document's: a replacement that names none has none.
    documentResolution: toDocumentResolution(payload.updates.documentResolution),
    documentId: payload.documentId,
    documentRevision: state.documentRevision + 1,
    branchRevision: 0,
    durableDocument: durable.document,
    durableStatus: durable.status,
    durableDiagnostics: durable.diagnostics,
    durablePresentation: EMPTY_DURABLE_PRESENTATION,
    durableRenderProjection: null,
    renderSelector: legacyRenderSelector(
      payload.documentId,
      state.documentRevision + 1,
      0,
      payload.historyIndex ?? payload.history.length - 1,
      nextFrame
    ),
    history: payload.history,
    historyIndex: payload.historyIndex ?? payload.history.length - 1,
  };
}

function createReorderHistoryItem(intent: ReorderLayersIntent): HistoryItem {
  return createHistoryItem({
    layerId: intent.layerToMoveId,
    actionName: REORDER_ACTION,
    args: { layerToMoveId: intent.layerToMoveId, afterWhichLayerId: intent.afterWhichLayerId },
  });
}

/**
 * The live record's layer order, bottom first: index 0 is the bottom of the
 * stack, which is the same sequence `reorderLayers` mutates, `replayHistory`
 * replays, and the durable converter processes in the same sequence. Numeric
 * values stay sparse because older source-backed creates derive names from them.
 *
 * Read here, at the store, rather than in the hook: a drag dispatches 200 ms
 * after the row that started it was rendered, so a closure's copy of the layer
 * record is stale by exactly the interval in which a rename or a second reorder
 * can land.
 *
 * This is `getSortedLayersArray` rather than a local sort on purpose. The order
 * this reads IS the feature — everything downstream is derived from the sequence
 * it produces — so a private copy of the comparator would be a second
 * implementation of a load-bearing rule, and the parity test would pin the test's
 * copy rather than this one.
 */
function layerOrderBottomFirst(layers: LayersRecord): LayerId[] {
  return getSortedLayersArray(layers).map((layer) => layer.id);
}

function durableLayersAtCursor(document: DurableDocument | null): Map<LayerId, DurableLayerSnapshot> {
  if (!document) return new Map();
  const replayed = replayDurableDocument(document, document.cursor);
  return new Map(Object.entries(replayed.layers).map(([id, layer]) => [id, layer.snapshot]));
}

function sourceBackedEntryContext(
  state: StoreData,
  historyItem: HistoryItem,
  registry: ReturnType<typeof getAssetRegistry>
): SourceBackedEntryContext | null {
  if (historyItem.actionName !== NEW_LAYER_ACTION && historyItem.actionName !== MERGE_ACTION) {
    return null;
  }
  const candidate = historyItem.layerSource ?? historyItem.args;
  const candidateRecord = candidate as { kind?: unknown; args?: unknown } | undefined;
  if (candidateRecord?.kind === 'tool') {
    const toolName = (candidateRecord.args as { toolName?: unknown } | undefined)?.toolName;
    if (typeof toolName !== 'string' || !durableSourceKindForTool(toolName)) return null;
  }
  return {
    documentId: state.documentId,
    registry,
    preLayers: durableLayersAtCursor(state.durableStatus === 'current' ? state.durableDocument : null),
    liveLayers: state.layers,
  };
}

function reorderLayersFromState(layers: LayersRecord, intent: ReorderLayersIntent): LayersRecord {
  if (!layers[intent.layerToMoveId]) return layers;
  if (intent.afterWhichLayerId && !layers[intent.afterWhichLayerId]) return layers;

  const reorderedLayers = Object.fromEntries(
    Object.entries(layers).map(([id, layer]) => [id, { ...layer, pos: { ...layer.pos } }])
  ) as LayersRecord;

  // Legacy replay treats an absent mover or anchor as a no-op. Avoid calling the
  // mutating helper in that case so the store keeps the same no-throw semantics.
  reorderLayers({
    layers: reorderedLayers,
    layerToMoveId: intent.layerToMoveId,
    afterWhichLayerId: intent.afterWhichLayerId,
  });
  return reorderedLayers;
}

function commitSelection(state: StoreData, selection: Selection): StoreData {
  const committedSelection: Selection = {
    ...selection,
    isActive: true,
    lifecycle: 'committed',
    geometry: selection.geometry ?? 'polygon',
  };

  // No durable input moves: `ADD_SELECTION`/`COMMIT_SELECTION` write only
  // selection state, append no history entry, and the conversion never reads
  // selection state (see the `DurableDocumentStatus` invariant).
  return {
    ...state,
    selections: [...state.selections.map((current) => ({ ...current, isActive: false })), committedSelection],
    activeSelectionId: committedSelection.id,
    selectionDraft: { status: 'idle' },
    selectionCleared: null,
  };
}

function updateCommittedSelection(state: StoreData, selection: Selection): StoreData {
  const committedSelection: Selection = {
    ...selection,
    lifecycle: 'committed',
    geometry: selection.geometry ?? 'polygon',
  };

  // No durable input moves, for the same reason as `commitSelection`. These
  // transitions are the common case while a selection is being dragged, so
  // downgrading here would make an ordinary crop append fall back to a
  // whole-timeline reconversion.
  return {
    ...state,
    selections: state.selections.map((current) =>
      current.id === committedSelection.id ? committedSelection : current
    ),
    activeSelectionId: committedSelection.isActive ? committedSelection.id : state.activeSelectionId,
    selectionDraft: { status: 'idle' },
  };
}

function reducer(state: StoreData, action: StoreAction): StoreData {
  switch (action.type) {
    case 'SET_HAS_IMAGE':
      return { ...state, hasImage: action.payload };
    case 'SET_HAS_UNSAVED_CHANGES':
      return { ...state, hasUnsavedChanges: action.payload };
    case 'SET_FILE_NAME':
      return { ...state, fileName: action.payload };
    case 'SET_ORIGINAL_IMAGE':
      // Typed no-op. No writer dispatches this and `StoreData` carries no
      // original-image record, so the arm exists to keep the switch exhaustive;
      // deleting the action kind is the change that removes it (see the arm's
      // registration sites in `StoreContext.boundary-gates.test.ts`).
      return state;
    case 'SET_SIZE':
      if (state.totalSize.width === action.payload.width && state.totalSize.height === action.payload.height) {
        return state;
      }
      // `totalSize` is the conversion's `initialSize`, so this genuinely moves a
      // durable input. It is the only transition outside the three document
      // writers that does, which is why the append gate relies on it invalidating.
      return {
        ...state,
        totalSize: action.payload,
        durableStatus: state.durableStatus === 'current' ? 'stale' : state.durableStatus,
        durablePresentation: EMPTY_DURABLE_PRESENTATION,
        durableRenderProjection: null,
        renderSelector: legacyRenderSelector(
          state.documentId,
          state.documentRevision,
          state.branchRevision,
          state.historyIndex,
          state.documentFrame
        ),
      };
    case 'SET_TOOL_NAME':
      return { ...state, toolName: action.payload };
    case 'SET_LAYERS':
      // Kept conservative on purpose. Runtime layers are not one of the six
      // conversion inputs, but no production writer dispatches this action; a
      // layer create/remove/reorder reaches the document through a history entry
      // in `COMMIT_DOCUMENT_EDIT`, which reconverts. Marking here costs nothing
      // and means a future layer writer cannot be assumed to arrive on a
      // reconverting path.
      return {
        ...state,
        layers: action.payload,
        durableStatus: state.durableStatus === 'current' ? 'stale' : state.durableStatus,
        durablePresentation: EMPTY_DURABLE_PRESENTATION,
        durableRenderProjection: null,
        renderSelector: legacyRenderSelector(
          state.documentId,
          state.documentRevision,
          state.branchRevision,
          state.historyIndex,
          state.documentFrame
        ),
      };
    case 'SET_ACTIVE_LAYER':
      if (
        state.activeLayerId === action.payload ||
        (action.payload !== null &&
          (typeof action.payload !== 'string' ||
            !Object.prototype.hasOwnProperty.call(state.layers, action.payload) ||
            !state.layers[action.payload]))
      ) {
        return state;
      }
      // Focus only. The converted document's active layer is derived from the
      // first history entry, so this writes no durable input.
      return { ...state, activeLayerId: action.payload };
    case 'ADD_LAYER':
      // Conservative, as for `SET_LAYERS`: zero production dispatch, and a real
      // layer create is a history append that reconverts.
      return {
        ...state,
        layers: action.payload.layers,
        activeLayerId: action.payload.activeLayerId,
        durableStatus: state.durableStatus === 'current' ? 'stale' : state.durableStatus,
        durablePresentation: EMPTY_DURABLE_PRESENTATION,
        durableRenderProjection: null,
        renderSelector: legacyRenderSelector(
          state.documentId,
          state.documentRevision,
          state.branchRevision,
          state.historyIndex,
          state.documentFrame
        ),
        hasUnsavedChanges: true,
      };
    case 'PUBLISH_RUNTIME_PRESENTATION':
      // Presentation-only publication of already-known layer records. The
      // dispatcher proves the payload differs from the stored layers only by a
      // promoted cache, so this transition cannot move durable logical state,
      // records no history, and does not invalidate the durable projection.
      return { ...state, layers: action.payload.layers };
    case 'SET_DURABLE_PRESENTATION': {
      const publication = action.payload;
      if (
        state.documentId !== publication.documentId ||
        state.documentRevision !== publication.documentRevision ||
        state.branchRevision !== publication.branchRevision ||
        state.historyIndex !== publication.historyIndex ||
        state.durableStatus !== 'current' ||
        state.durableDocument?.durableRevision !== publication.durableRevision ||
        !projectionMatchesPresentation(action.payload.projection, publication) ||
        !selectorMatchesPublication(state, publication, action.payload.projection)
      ) {
        return state;
      }
      const renderSelector: RenderSelector = {
        ...state.renderSelector,
        source: publication.record.status === 'durable' ? 'durable' : 'legacy',
        frame:
          publication.record.status === 'durable'
            ? cloneDocumentFrame(action.payload.projection!.frame)
            : cloneDocumentFrame(state.documentFrame),
      };
      return {
        ...state,
        layers: publication.runtimeLayers ?? state.layers,
        durablePresentation: Object.freeze({ ...publication.record }),
        durableRenderProjection: action.payload.projection,
        renderSelector,
      };
    }
    case 'COMMIT_HISTORY_PLAN': {
      const { replay, presentation } = action.payload;
      const published = projectPublishedTimeline(state, replay);
      if (!presentation) return published;
      // The pending selector is armed only when a durable document stands to resolve it (a document is only ever kept when its
      // status is current); the publication then has to name exactly the state the timeline produced, and its projection has to be
      // the one of that document. Defensive: the command builds a presentation only for such a document.
      if (!published.durableDocument) return state;
      const armed = { ...published, renderSelector: pendingRenderSelector(published) };
      const presented = reducer(armed, {
        type: 'SET_DURABLE_PRESENTATION',
        payload: {
          documentId: armed.documentId,
          documentRevision: armed.documentRevision,
          branchRevision: armed.branchRevision,
          historyIndex: armed.historyIndex,
          durableRevision: armed.durableDocument!.durableRevision,
          allowLegacySelector: false,
          record: presentation.record,
          projection: presentation.projection,
          runtimeLayers: presentation.runtimeLayers,
        },
      });
      return presented === armed ? state : presented;
    }
    case 'PROMOTE_LAYER_PRESENTATIONS': {
      // One transition for every promotion a commit produced. The dispatcher
      // already filtered out superseded canvases; the identity re-check keeps the
      // reducer pure and correct on its own. A bitmap that misses here is still
      // owned by the presentation scope, so it is closed on document release.
      let published = state.layers;
      for (const { layerId, canvas, bitmap } of action.payload.promotions) {
        const layer = published[layerId];
        if (!isSamePresentationCanvas(layer, canvas)) continue;
        if (published === state.layers) published = { ...state.layers };
        published[layerId] = { ...layer, bitmap, tmpCanvas: null };
      }
      return published === state.layers ? state : { ...state, layers: published };
    }
    case 'ADOPT_LAYER_BITMAPS':
      // Ownership bookkeeping, not a transition: the dispatcher registers the
      // rasters with the presentation scope and deliberately does not forward
      // this action here. The arm is a no-op that keeps the switch exhaustive,
      // so a new action kind cannot be added without a transition of its own.
      return state;
    case 'APPLY_SAVE_RECEIPT': {
      const { receipt, markSaved } = action.payload;
      // Another document is live (a replacement, a reopened copy, another photo): this Save is not about it.
      if (state.documentId !== receipt.documentId) return state;
      const atSavedCursor =
        state.documentRevision === receipt.cursor.documentRevision &&
        state.branchRevision === receipt.cursor.branchRevision &&
        state.historyIndex === receipt.cursor.historyIndex;
      // Marked saved only when nothing has moved since the file's state was captured; otherwise the document takes the name and
      // stays unsaved (PEWORK-1429). Metadata only, so nothing the renderer holds is invalidated by a Save.
      return markSaved && atSavedCursor
        ? { ...state, fileName: receipt.fileName, hasUnsavedChanges: false }
        : { ...state, fileName: receipt.fileName };
    }
    case 'BATCH_UPDATES':
      // Metadata-only in production (the sole writer passes `fileName` and
      // `hasUnsavedChanges`). The wider legacy payload type still admits
      // `totalSize` and `documentFrame`, which are durable inputs, so this
      // transition stays conservatively stale-marking rather than trusting the
      // current callers to stay narrow.
      return {
        ...state,
        ...action.payload,
        durableStatus: state.durableStatus === 'current' ? 'stale' : state.durableStatus,
        durablePresentation: EMPTY_DURABLE_PRESENTATION,
        durableRenderProjection: null,
        renderSelector: legacyRenderSelector(
          state.documentId,
          state.documentRevision,
          state.branchRevision,
          state.historyIndex,
          state.documentFrame
        ),
      };
    case 'REORDER_LAYERS': {
      if (!action.historyItem || !action.durableProjection) return state;
      const historyItem = action.historyItem;
      const timeline = updateHistoryTimeline(
        { entries: state.history, cursor: state.historyIndex, branchRevision: state.branchRevision },
        { type: 'append', entry: historyItem }
      );
      const durableProjection = action.durableProjection;
      return projectPublishedTimeline(state, {
        updates: { layers: reorderLayersFromState(state.layers, action.payload) },
        timeline,
        durableDocument: durableProjection.document,
        durableStatus: durableProjection.status,
        durableDiagnostics: durableProjection.diagnostics,
      });
    }
    case 'COMMIT_DOCUMENT_EDIT': {
      if (
        action.payload.durableDocument === undefined ||
        action.payload.durableStatus === undefined ||
        action.payload.durableDiagnostics === undefined
      )
        return state;
      const committedPayload = action.payload as CommitDocumentEditCommittedPayload;
      const timeline = updateHistoryTimeline(
        { entries: state.history, cursor: state.historyIndex, branchRevision: state.branchRevision },
        { type: 'append', entry: committedPayload.historyItem }
      );
      return projectPublishedTimeline(state, { ...committedPayload, timeline });
    }
    case 'APPLY_HISTORY_REPLAY': {
      if (
        action.payload.durableDocument === undefined ||
        action.payload.durableStatus === undefined ||
        action.payload.durableDiagnostics === undefined
      )
        return state;
      return projectPublishedTimeline(state, action.payload as ApplyHistoryReplayCommittedPayload);
    }
    case 'REPLACE_DOCUMENT': {
      if (
        action.payload.durableDocument === undefined ||
        action.payload.durableStatus === undefined ||
        action.payload.durableDiagnostics === undefined
      )
        return state;
      const committedPayload = action.payload as ReplaceDocumentCommittedPayload;
      return projectReplacedDocument(state, committedPayload, {
        document: committedPayload.durableDocument,
        status: committedPayload.durableStatus,
        diagnostics: committedPayload.durableDiagnostics,
      });
    }
    // The dispatcher decides whether a switch is admitted; by the time it reaches the reducer the slice is a parked document.
    case 'SWITCH_DOCUMENT':
      return applyDocumentSlice(state, action.payload.incoming);
    // A release only touches the asset registry and the presentation scope, which the dispatcher owns.
    case 'RELEASE_PARKED_DOCUMENT':
      return state;
    // Both leave the store with no live document; what becomes of the departing one is the dispatcher's.
    case 'CLOSE_LIVE_DOCUMENT':
    case 'PARK_LIVE_DOCUMENT':
      return {
        ...applyDocumentSlice(state, captureDocumentSlice(initialState)),
        documentRevision: state.documentRevision + 1,
        renderSelector: { ...initialState.renderSelector, documentRevision: state.documentRevision + 1 },
      };
    case 'SET_COLOR':
      return { ...state, color: action.payload };
    case 'SET_BACKGROUND_COLOR':
      return { ...state, backgroundColor: action.payload };
    // Both colour transitions read the pair from `state`, not from a caller's render: two
    // presses inside one render must compose, and one dispatch is one render.
    case 'SWAP_COLORS':
      return { ...state, color: state.backgroundColor, backgroundColor: state.color };
    case 'RESET_COLORS':
      if (state.color === DEFAULT_FOREGROUND_COLOR && state.backgroundColor === DEFAULT_BACKGROUND_COLOR) return state;
      return { ...state, color: DEFAULT_FOREGROUND_COLOR, backgroundColor: DEFAULT_BACKGROUND_COLOR };
    case 'SET_DURABLE_STATUS':
      return {
        ...state,
        durableDocument: action.payload.status === 'current' ? state.durableDocument : null,
        durableStatus: action.payload.status,
        durableDiagnostics: action.payload.diagnostics,
        durablePresentation: EMPTY_DURABLE_PRESENTATION,
        durableRenderProjection: null,
        renderSelector: legacyRenderSelector(
          state.documentId,
          state.documentRevision,
          state.branchRevision,
          state.historyIndex,
          state.documentFrame
        ),
      };
    case 'SET_SELECTIONS':
      // Selection state only; no durable input moves.
      return {
        ...state,
        selections: action.payload,
        activeSelectionId: action.payload.find((selection) => selection.isActive)?.id ?? null,
      };
    case 'ADD_SELECTION':
    case 'COMMIT_SELECTION':
      return commitSelection(state, action.payload);
    case 'UPDATE_SELECTION':
    case 'MOVE_SELECTION':
      return updateCommittedSelection(state, action.payload);
    case 'SET_ACTIVE_SELECTION':
      // Selection focus only; no durable input moves.
      return {
        ...state,
        activeSelectionId: action.payload,
        selections: state.selections.map((selection) => ({ ...selection, isActive: selection.id === action.payload })),
      };
    case 'START_SELECTION_DRAFT':
      return {
        ...state,
        selectionDraft: { status: 'draft', sourceTool: action.payload.sourceTool },
      };
    case 'CANCEL_SELECTION_DRAFT':
      if (state.selectionDraft.status === 'idle') {
        return state;
      }

      return { ...state, selectionDraft: { status: 'idle' } };
    case 'SET_SELECTION_CLIPBOARD':
      return {
        ...state,
        selectionClipboard: action.payload,
      };
    case 'MARK_SELECTION_COPIED':
      // Selection metadata only; the clipboard itself already never invalidated.
      return {
        ...state,
        selections: state.selections.map((selection) =>
          selection.id === action.payload.id
            ? {
                ...selection,
                metadata: {
                  ...selection.metadata,
                  copiedAtVersion: (selection.metadata?.copiedAtVersion ?? 0) + 1,
                },
              }
            : selection
        ),
      };
    case 'CLEAR_SELECTIONS':
      // Selection state only; no durable input moves.
      return {
        ...state,
        selections: [],
        activeSelectionId: null,
        selectionDraft: { status: 'idle' },
        selectionCleared: { status: 'cleared', version: (state.selectionCleared?.version ?? 0) + 1 },
      };
    default: {
      // Load-bearing, and the `never` is the point: `StoreAction` is a closed
      // union, so a kind added to `Action` or `InternalAction` without an arm
      // above fails `tsc` here rather than reaching the caller as a dispatch that
      // quietly does nothing. `return state` is kept so a runtime untyped caller
      // still gets the no-op the old `default` gave it, because `useReducer` must
      // not throw inside a render. The two arms that exist only to be written down
      // — `SET_ORIGINAL_IMAGE` and `ADOPT_LAYER_BITMAPS` — are named above in
      // their alphabetical positions rather than here.
      const _exhaustive: never = action;
      void _exhaustive;
      return state;
    }
  }
}

function buildDurableDocument(
  state: StoreData,
  history: readonly HistoryItem[],
  historyCursor: number,
  branchRevision: number,
  // A caller that can still refuse what it converts settles the conversion's assets itself, against what it published.
  deferAssetSettlement = false
) {
  let deferred: DeferredAssetSettlement | undefined;
  try {
    const converted = convertLegacyHistorySafely(history, {
      deferAssetSettlement,
      documentId: state.documentId,
      documentRevision: state.documentRevision,
      branchRevision,
      durableRevision: (state.durableStatus === 'current' ? (state.durableDocument?.durableRevision ?? 0) : 0) + 1,
      initialSize: state.totalSize,
      initialFrame: state.documentFrame,
      initialResolution: state.documentResolution,
    });
    // From here a throw would orphan a deferred settlement that nobody was handed, so it is kept to be rolled back below.
    deferred = converted.settlement;
    // A partial conversion may expose an exact prefix for diagnostics, but the
    // store has no partial authority. Release that independent asset owner
    // before returning the diagnostic-only projection.
    converted.safePrefix?.release();
    const cursor =
      Number.isInteger(historyCursor) && historyCursor >= 0
        ? (converted.legacyCursorToDurableCursor[historyCursor] ?? -1)
        : -1;
    return {
      status: converted.status,
      // `converted.document` is already a deep-frozen copy this module froze, and the
      // cursor is the only field that moves here, so the navigation write reuses the
      // baseline and the whole timeline instead of deep-copying both to change a
      // number. Any other base falls back to the full freeze.
      document: converted.document ? refreezeDurableDocument(converted.document, { cursor }) : null,
      diagnostics: converted.diagnostics,
      legacyCursorToDurableCursor: converted.legacyCursorToDurableCursor,
      ...(converted.settlement ? { settlement: converted.settlement } : {}),
    };
  } catch (error) {
    try {
      deferred?.rollback();
    } catch (settleError) {
      reportQuietly('Unable to release the assets of a durable conversion that failed', settleError);
    }
    return {
      status: 'unavailable' as const,
      document: null,
      diagnostics: [
        {
          severity: 'error' as const,
          code: 'conversion-failed' as const,
          message: error instanceof Error ? error.message : String(error),
        },
      ],
      legacyCursorToDurableCursor: [],
    };
  }
}

/**
 * Every raster the document still names, from anywhere a later read can reach it.
 *
 * An adopted raster — one a writer minted for an import, a merge, or a
 * document import — has three aliases, not one: the layer's own `bitmap`, the
 * `source` object the layer stores verbatim, and the `layerSource`/`args`
 * reference a `MERGE_ACTION` or an import entry retains rather than copies. So
 * `history-replay` reads the same bitmap back on undo, and a liveness set built
 * from `layer.bitmap` alone would let the scope close a bitmap replay is about
 * to use.
 *
 * `tmpCanvas` is included for the same reason: a preview canvas is not owned by
 * the scope, but it IS reachable, and keeping it out of the set would only ever
 * make the set smaller and the scope more eager to close.
 */
function imageSourceBitmap(value: unknown): BitmapSource | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as { kind?: unknown; bitmap?: BitmapSource };
  return candidate.kind === 'image' && candidate.bitmap ? candidate.bitmap : null;
}

/**
 * The runtime layers with the composed bitmaps laid over them: each visible replay layer takes its materialized bitmap as its
 * presentation cache and its bounds, and nothing else of it changes. Refused with the composition's own typed refusal when the layer
 * sequence differs from the replay's, when the materialization does not cover exactly the visible layers, or when a layer is not
 * renderer-identical to what the replay says it is. Pure: it reads, and allocates no resource.
 */
function presentComposedLayers(
  replay: DurableReplayResult,
  runtimeLayers: LayersRecord,
  materialized: DurableComposite['layers']
): LayersRecord {
  const nextLayers = { ...runtimeLayers };
  const visibleLayerIds = Object.values(replay.layers)
    .filter(({ snapshot }) => snapshot.visible)
    .sort((left, right) => left.snapshot.order - right.snapshot.order)
    .map(({ snapshot }) => snapshot.id);
  const replayLayerIds = Object.values(replay.layers)
    .sort((left, right) => left.snapshot.order - right.snapshot.order)
    .map(({ snapshot }) => snapshot.id);
  const runtimeLayerIds = Object.values(runtimeLayers)
    .sort((left, right) => left.order - right.order)
    .map(({ id }) => id);
  if (!isEqual(runtimeLayerIds, replayLayerIds)) {
    throw new DurableCompositionRefusal(
      'renderer-incompatible',
      'Durable presentation layer sequence or set differs from the runtime layer set'
    );
  }
  const materializedLayerIds = Object.keys(materialized);
  if (
    materializedLayerIds.length !== visibleLayerIds.length ||
    visibleLayerIds.some((layerId) => !materialized[layerId])
  ) {
    throw new DurableCompositionRefusal(
      'layer-coverage',
      'Durable presentation did not cover every visible replay layer'
    );
  }
  for (const layerId of visibleLayerIds) {
    const layer = materialized[layerId];
    if (!layer || !layer.bitmap) {
      throw new DurableCompositionRefusal('layer-coverage', `Durable presentation layer ${layerId} is missing`);
    }
    const existing = nextLayers[layerId];
    if (!existing) {
      throw new DurableCompositionRefusal(
        'layer-coverage',
        `Durable presentation layer ${layerId} is absent from legacy replay`
      );
    }
    const rendererMismatch = durablePresentationMismatch(replay.layers[layerId], existing, layer.bounds);
    if (rendererMismatch) {
      throw new DurableCompositionRefusal(
        'renderer-incompatible',
        `Durable presentation layer ${layerId} is not renderer-identical: ${rendererMismatch}`
      );
    }
    nextLayers[layerId] = { ...existing, tmpCanvas: layer.bitmap, presentationBounds: layer.bounds };
  }
  return nextLayers;
}

/** A presentation may change only how a layer is presented, never its logical state. */
function assertPresentationOnly(current: LayersRecord, next: LayersRecord): void {
  if (!layersDifferOnlyByPresentation(current, next)) {
    throw new DurableCompositionRefusal('renderer-incompatible', 'Durable presentation changed logical layer state');
  }
}

/**
 * The plan as this Store reads it, once, synchronously: the request and the accepted rows it names by identity. Whatever the caller
 * does to its own objects afterwards is not the Store's input. Null when the plan cannot be read as one (the caller's object
 * throws, or the request is not of a known kind).
 */
function sealHistoryPlan(plan: HistoryPlan): SealedHistoryPlan | null {
  try {
    const { base, request } = plan;
    // Each field of the request is read once, and what is judged is what is frozen: a getter that answers differently the second time
    // (a jump when it is judged, another kind when it is used) would otherwise be derived as a kind that was never validated. An
    // absent request throws here, and is the plan that cannot be read.
    const { kind, historyId } = request;
    if (kind !== 'jump' && kind !== 'toggle') return null;
    return Object.freeze({
      base: Object.freeze({
        documentId: base.documentId,
        documentRevision: base.documentRevision,
        branchRevision: base.branchRevision,
        historyIndex: base.historyIndex,
        history: base.history,
      }),
      request: Object.freeze({ kind, historyId }),
    });
  } catch {
    return null;
  }
}

/** Why the replay of a plan could not be made, as the hook's navigation tells its user: by what the replay threw. */
function historyReplayFailure(error: unknown): HistoryReplayFailure {
  // A bounded walk: a cause chain that leads back to itself is no reason to hold the page for ever.
  for (let cause = error, depth = 0; cause instanceof Error && depth < 16; cause = cause.cause, depth += 1) {
    if (cause instanceof MissingInsertionAnchorError) return 'anchor-missing';
  }
  if (error instanceof RasterFrameMismatchError) return error.unchecked ? 'raster-unchecked' : 'raster-changed';
  return 'failed';
}

/**
 * The timeline a request leads to from the accepted rows: null when the row is not one of them, when it would disable the opening
 * row, or when it would show a disabled opening row (the rules of the hook's own navigation and toggle). The rows are those the
 * accepted state holds (the caller has just judged the plan's base against it).
 */
function deriveHistoryTimeline(base: SealedHistoryPlan['base'], request: HistoryRequest): HistoryTimeline | null {
  const rows = base.history;
  const at = rows.findIndex((row) => row.id === request.historyId);
  if (at < 0) return null;
  const opening = (row: HistoryItem | undefined) => row?.actionName === OPEN_DOCUMENT_ACTION;
  // The opening row is the document's baseline: no command disables it.
  if (request.kind === 'toggle' && at === 0 && opening(rows[0]) && !rows[0].disabled) return null;
  const timeline: HistoryTimeline =
    request.kind === 'jump'
      ? { entries: rows, cursor: at, branchRevision: base.branchRevision }
      : updateHistoryTimeline(
          { entries: rows, cursor: base.historyIndex, branchRevision: base.branchRevision },
          { type: 'toggle-disabled', entryId: request.historyId }
        );
  // A disabled opening row has no prior document state: showing it would publish an empty canvas from a clickable row.
  const target = timeline.entries[timeline.cursor];
  if (timeline.cursor === 0 && target?.disabled && opening(target)) return null;
  return timeline;
}

function durablePresentationGateReason(
  history: readonly HistoryItem[],
  cursor: number
): DurablePresentationReason | null {
  if (forceLegacyMode) return 'ownership-unproven';
  for (const entry of history.slice(0, Math.min(cursor + 1, history.length))) {
    if (entry.disabled) continue;
    if (entry.actionName === SET_DOCUMENT_FRAME_ACTION) return 'frame-parity-unproven';
    if (
      entry.actionName === NEW_LAYER_ACTION ||
      entry.actionName === MERGE_ACTION ||
      entry.actionName === REPLACE_LAYER_SOURCE_ACTION
    ) {
      return 'ownership-unproven';
    }
    if (
      entry.actionName === OPEN_DOCUMENT_ACTION &&
      entry.documentSource &&
      Object.values(entry.documentSource.layers).some((layer) => layer.source?.kind === 'image')
    ) {
      return 'ownership-unproven';
    }
  }
  return null;
}

function isEligibleSourceBackedCreateAppend(history: readonly HistoryItem[], cursor: number): boolean {
  if (forceLegacyMode) return false;
  if (cursor < 0) return false;
  const entry = history[cursor];
  if (!entry || entry.disabled || entry.actionName !== NEW_LAYER_ACTION) return false;
  const source = entry.layerSource ?? entry.args;
  if (!source || typeof source !== 'object') return false;
  const kind = (source as { kind?: unknown }).kind;
  return (kind === 'image' || kind === 'blank') && durablePresentationGateReason(history, cursor - 1) === null;
}

function collectLivePresentationBitmaps(
  next: LayersRecord,
  history: readonly HistoryItem[],
  projection: DurableRenderProjection | null,
  held: LayersRecord = {}
): Set<BitmapSource> {
  const live = new Set<BitmapSource>();
  const add = (bitmap: BitmapSource | null | undefined) => {
    if (bitmap) live.add(bitmap);
  };
  const addLayerAliases = (layer: Layer) => {
    add(layer.bitmap);
    add(layer.tmpCanvas);
    add(imageSourceBitmap(layer.source));
  };
  for (const layer of Object.values(next)) addLayerAliases(layer);
  for (const layer of Object.values(held)) addLayerAliases(layer);
  if (projection) {
    for (const layer of Object.values(projection.layers)) addLayerAliases(layer);
  }
  for (const entry of history) {
    add(imageSourceBitmap(entry.layerSource));
    add(imageSourceBitmap(entry.args));
    if (entry.documentSource) {
      for (const layer of Object.values(entry.documentSource.layers)) addLayerAliases(layer);
    }
  }
  return live;
}

/**
 * Closes the caches the transition left behind, and only those.
 *
 * `previous` is deliberately not consulted. It used to supply the candidates,
 * which was right when every cache in the scope had been `previous[].bitmap` at
 * the moment it was replaced, and is wrong now that the scope also owns adopted
 * rasters: one can leave the store's reach through a history truncation without
 * ever appearing in a previous record. Candidacy now comes from the scope's own
 * published set, vetoed by the liveness set above.
 *
 * Every caller has already published its transition, so a failed disposal is
 * reported here: thrown, it would make a committed edit look refused.
 *
 * `held` is the rollback anchor of an unaccepted navigation. A publication that keeps the timeline passes it, because that
 * navigation can still restore those layers. An edit or a replacement ends that possibility and does not.
 */
function retireDepartedPresentationBitmaps(
  presentationScope: DocumentPresentationScope,
  documentId: string,
  state: StoreData,
  held?: ReplayAnchor | null
): void {
  // The release block refuses a document change from a cleanup callback, so this is a second line of defence: a sweep must never
  // use another document's reachability.
  if (state.documentId !== documentId) return;
  // The thunk is the cost control, not a style choice: `state` is the post-transition
  // record, and a document the scope has published nothing for has nothing to
  // retire, so walking the unbounded history to answer a question that cannot change
  // the outcome is the regression this defers behind the scope's ownership check.
  try {
    presentationScope.retireUnreferenced(documentId, () =>
      collectLivePresentationBitmaps(
        state.layers,
        state.history,
        state.durableRenderProjection,
        held?.rollback.updates.layers
      )
    );
  } catch (error) {
    console.error('Unable to retire departed presentation bitmaps; the transition is committed', error);
  }
}

/** Ids whose candidate record is not the stored record, added or removed ids included. */
/** A document can be parked only if it has a real identity: the pre-document placeholder cannot. */
function canPark(state: StoreData): boolean {
  return isDocumentSlice(captureDocumentSlice(state));
}

function divergentLayerIds(current: LayersRecord, next: LayersRecord): string[] {
  return [...new Set([...Object.keys(current), ...Object.keys(next)])]
    .filter((id) => !Object.is(current[id], next[id]))
    .sort();
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const devicePixelRatio = useDevicePixelRatio();
  // refs
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const toolOverlayRef = useRef<HTMLCanvasElement | null>(null);
  const rectOverlayRef = useRef<HTMLCanvasElement | null>(null);
  const selectionAntsOverlayRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [, forceViewStateUpdate] = useState(0);
  const setViewState = (partial: Partial<ViewState>) => {
    const changesViewTransform = ['panX', 'panY', 'zoom', 'rotation'].some((key) => key in partial);
    const fitToScreen = partial.fitToScreen ?? (changesViewTransform ? false : viewStateRef.current.fitToScreen);
    const nextViewState = { ...viewStateRef.current, ...partial, fitToScreen };
    if (fitToScreen) delete nextViewState.minimumZoomOverride;
    viewStateRef.current = nextViewState;
    forceViewStateUpdate((value) => value + 1);
  };

  const currentArgsRef = useRef<ToolArgs>({} as ToolArgs);
  const currentArgsForCommitRef = useRef<ToolArgs>({} as ToolArgs);
  const transientToolPreviewRef = useRef(false);
  const previewLayersRef = useRef<Record<LayerId, LayerPreviewRecord>>({});
  const clearPreviewLayers = () => {
    previewLayersRef.current = {};
  };

  // Keep live DOM refs out of the reducer initializer; expose them after state updates.
  const [storeState, rawDispatch] = useReducer(reducer, initialState, (state) => {
    // Load the tool preference snapshot synchronously before CurrentToolProvider's
    // lazy initializer clones `lastSavedSettings` from the singleton.
    hydrateToolSettingsFromStorage();
    return state;
  });
  const previousPresentedFrameRef = useRef({
    documentId: storeState.documentId,
    documentRevision: storeState.documentRevision,
    frame: storeState.documentFrame ?? documentFrameFromSize(storeState.totalSize),
    viewport: null as Size | null,
    devicePixelRatio,
  });
  const reconcileViewScaleForWorkspace = useCallback(() => {
    const nextFrame = storeState.documentFrame ?? documentFrameFromSize(storeState.totalSize);
    const previous = previousPresentedFrameRef.current;
    const rect = containerRef.current ? readClientViewportRect(containerRef.current) : null;
    if (!rect || rect.width <= 0 || rect.height <= 0) return;

    const viewport = { width: rect.width, height: rect.height };
    const sameDocument = previous.documentId === storeState.documentId;
    const sameFrame = documentFrameEquals(previous.frame, nextFrame);
    const viewportChanged =
      previous.viewport !== null &&
      (previous.viewport.width !== viewport.width || previous.viewport.height !== viewport.height);
    const devicePixelRatioChanged = previous.devicePixelRatio !== devicePixelRatio;
    const frameChanged = !sameFrame;
    const shouldPreserveMagnification =
      previous.viewport !== null &&
      sameDocument &&
      ((sameFrame && !viewStateRef.current.fitToScreen && (viewportChanged || devicePixelRatioChanged)) ||
        (frameChanged && previous.documentRevision === storeState.documentRevision));

    if (shouldPreserveMagnification) {
      const previousFitScale = containFit(previous.viewport!, documentFrameSize(previous.frame)).scale;
      const nextFitScale = containFit(viewport, documentFrameSize(nextFrame)).scale;
      const nextCompensation = preserveViewScaleCompensationAcrossDisplayScaleChange(
        viewStateRef.current.zoom,
        viewStateRef.current.fitScaleCompensation,
        previousFitScale,
        nextFitScale,
        previous.devicePixelRatio,
        devicePixelRatio
      );
      const currentViewState = viewStateRef.current;
      const nextFitToScreen = frameChanged ? false : currentViewState.fitToScreen;
      const priorMagnification = absoluteViewZoom(currentViewState, previousFitScale, previous.devicePixelRatio);
      const priorMinimumZoom = minimumSliderZoomForDocumentSize(previous.frame);
      const preservesSubpixelScale =
        currentViewState.fitToScreen ||
        currentViewState.minimumZoomOverride !== undefined ||
        priorMagnification < priorMinimumZoom * (1 - 1e-9);
      const nextMagnification = absoluteViewZoom(
        { ...currentViewState, fitScaleCompensation: nextCompensation },
        nextFitScale,
        devicePixelRatio
      );
      const nextMinimumZoom = minimumSliderZoomForDocumentSize(nextFrame);
      const carriesMinimumZoomOverride = currentViewState.minimumZoomOverride !== undefined;
      const startsMinimumZoomOverride =
        !carriesMinimumZoomOverride &&
        (priorMagnification < priorMinimumZoom * (1 - 1e-9) ||
          (preservesSubpixelScale && nextMagnification < nextMinimumZoom));
      const nextMinimumZoomOverride = frameChanged
        ? carriesMinimumZoomOverride
          ? currentViewState.minimumZoomOverride
          : startsMinimumZoomOverride
            ? priorMagnification
            : undefined
        : currentViewState.minimumZoomOverride;
      const boundedMagnification =
        frameChanged && !preservesSubpixelScale
          ? clampAbsoluteViewZoom(nextMagnification, nextMinimumZoom)
          : nextMagnification;
      const nextZoom =
        boundedMagnification === nextMagnification
          ? currentViewState.zoom
          : relativeViewZoomForMagnification(boundedMagnification, nextFitScale, nextCompensation, devicePixelRatio);
      if (
        nextCompensation !== currentViewState.fitScaleCompensation ||
        nextZoom !== currentViewState.zoom ||
        nextFitToScreen !== currentViewState.fitToScreen ||
        nextMinimumZoomOverride !== currentViewState.minimumZoomOverride
      ) {
        const nextViewState = {
          ...currentViewState,
          zoom: nextZoom,
          fitScaleCompensation: nextCompensation,
          fitToScreen: nextFitToScreen,
          minimumZoomOverride: nextMinimumZoomOverride,
        };
        if (nextMinimumZoomOverride === undefined) delete nextViewState.minimumZoomOverride;
        viewStateRef.current = nextViewState;
        forceViewStateUpdate((value) => value + 1);
      }
    }

    previousPresentedFrameRef.current = {
      documentId: storeState.documentId,
      documentRevision: storeState.documentRevision,
      frame: nextFrame,
      viewport,
      devicePixelRatio,
    };
  }, [
    containerRef,
    devicePixelRatio,
    storeState.documentFrame,
    storeState.documentId,
    storeState.documentRevision,
    storeState.totalSize,
  ]);
  useLayoutEffect(() => {
    reconcileViewScaleForWorkspace();
  }, [reconcileViewScaleForWorkspace]);
  // ResizeObserver is a trigger; view-scale preservation must use the same client viewport as fit.
  useResizeObserverRAF(containerRef, () => reconcileViewScaleForWorkspace());
  // Dispatch writes this ref before queuing each React update so later same-turn
  // actions rebase on the logical state. A concurrent render can represent an
  // older lane snapshot; syncing from it in an effect would rewind accepted work.
  const latestStateRef = useRef(storeState);
  const queuedAppendRef = useRef<{ state: StoreData; document: DurableDocument } | null>(null);
  const drainQueuedAppendRef = useRef<() => void>(() => undefined);
  const getCurrentState = useCallback(() => latestStateRef.current, []);
  const [authority] = useState(createEditorAuthority);
  // Documents that are open but not live (PEWORK-578). Their assets and presentation caches must outlive the id change that
  // would normally release them; only a switch back or an explicit release ends them.
  const parkedDocumentIdsRef = useRef<Set<string>>(new Set());
  // A failed release remains unavailable for switching until its cleanup is retried.
  const releasingDocumentIdsRef = useRef<Set<string>>(new Set());
  const activeReleasesRef = useRef<Set<string>>(new Set());
  // Photos with a release step that threw. Their memory charge stays until the provider goes.
  const failedReleasesRef = useRef<Set<string>>(new Set());
  // Documents the dispatcher disposed whose memory charge waits for their bitmaps to close.
  const departedDocumentsRef = useRef<Set<string>>(new Set());
  const liveDisposalRef = useRef(false);
  // PEWORK-1664: held from the publication of a transition until its last release has returned or thrown. A release callback is
  // synchronous, so an edit made from one would be accepted in the middle of the older transition's cleanup.
  const releasingBackingsRef = useRef(false);
  // The page is the authority: a release callback that executes in ANY Store of it, or one retried later by another provider, refuses
  // an owner edit here too. The ref stays as the transitional safety for the synchronous sites of this provider.
  const isReleasingBackings = useCallback(() => releasingBackingsRef.current || pageView().releaseExecuting(), []);
  /** Runs releases that belong to an accepted transition outside `dispatchAction`, which holds the same block for its own. */
  const whileReleasing = useCallback((release: () => void) => {
    const outer = releasingBackingsRef.current;
    releasingBackingsRef.current = true;
    try {
      pageView().runRelease(release);
    } finally {
      releasingBackingsRef.current = outer;
    }
  }, []);
  const isStoreMountedRef = useRef(true);
  // The commits of History plans this provider's own command has in flight, by the exact action, and the ones the Store accepted.
  const historyPlans = useMemo(
    () => ({
      contexts: new WeakMap<HistoryPlanCommit, HistoryPlanContext>(),
      accepted: new WeakSet<HistoryPlanCommit>(),
      // The operations that have been offered a plan: one offer per operation, whatever it came to. A second composition in flight
      // would double the native peak for a result that cannot win, and an offer after a refusal or a debt would resume an intent the
      // command has ended (a fresh command has a fresh operation).
      attempted: new WeakSet<EditorOperation>(),
    }),
    []
  );
  const replayAnchor = useRef<ReplayAnchor | null>(null);
  const historyReplayAttemptRef = useRef(0);
  const historyReplayAttemptPendingRef = useRef(false);
  const historyReplayAttemptDocumentIdRef = useRef<string | null>(null);
  const historyReplayAttemptDocumentRevisionRef = useRef<number | null>(null);
  const isHistoryReplayPresentationCurrent = (attemptId: number) =>
    historyReplayAttemptPendingRef.current && attemptId === historyReplayAttemptRef.current;
  // A navigation has not published yet while its attempt is pending, and also while a semantic command (a History command) holds
  // the page: a command that replays privately has no attempt before its one publication, and a Save, an autosave or a photo census
  // that read the document in between would certify a state the command is about to replace (PEWORK-1672).
  const hasPendingHistoryReplayPresentation = (documentId: string, documentRevision: number) =>
    pageView().operationHeld() ||
    (historyReplayAttemptPendingRef.current &&
      historyReplayAttemptDocumentIdRef.current === documentId &&
      historyReplayAttemptDocumentRevisionRef.current === documentRevision);
  const cancelHistoryReplayPresentation = (attemptId: number) => {
    if (attemptId === historyReplayAttemptRef.current) {
      replayAnchor.current = null;
      historyReplayAttemptPendingRef.current = false;
      historyReplayAttemptDocumentIdRef.current = null;
      historyReplayAttemptDocumentRevisionRef.current = null;
    }
  };
  // Stable, and reads refs only, so a route may keep it across renders and ask it again after an await.
  const isWorkspaceShell = useCallback(
    () => latestStateRef.current.documentId === UNINITIALIZED_DOCUMENT_ID && parkedDocumentIdsRef.current.size > 0,
    []
  );
  // For the effect cleanups below, which run after the dispatcher has moved on: a document that left the render may be parked,
  // or already live again (parked and reactivated before React flushed the cleanup). At unmount the live one goes too.
  const isStillOpen = useCallback(
    (documentId: string) =>
      parkedDocumentIdsRef.current.has(documentId) ||
      (isStoreMountedRef.current && latestStateRef.current.documentId === documentId),
    []
  );
  // Presentation ownership is provider-scoped, not document-scoped. A document
  // replacement commits in the same turn as a promotion requested just before
  // it, and imports can reuse a raster identity across documents. Promotion
  // admission uses the canvas identity token; resource release tracks all
  // document owners and closes only after the final owner exits.
  const presentationScope = useMemo(() => new DocumentPresentationScope(), []);
  const [selectionClipboardCharge] = useState(() => new SelectionClipboardCharge());
  // Teardown closes every bitmap, so each open document's charge first starts waiting for its own.
  useEffect(() => {
    const parked = parkedDocumentIdsRef.current;
    const failed = failedReleasesRef.current;
    const departed = departedDocumentsRef.current;
    return () => {
      const registry = getAssetRegistry();
      for (const documentId of new Set([latestStateRef.current.documentId, ...parked, ...departed])) {
        // A release that already failed is settled by the parked teardown below.
        if (failed.has(documentId)) continue;
        registry.holdDocumentReleases(documentId);
        presentationScope.whenClosed(documentId, () => registry.settleDocumentReleases(documentId));
      }
      departed.clear();
      try {
        presentationScope.dispose();
      } catch (error) {
        console.error('Unable to close every presentation bitmap at teardown; their memory stays charged', error);
      }
    };
  }, [presentationScope]);
  const releaseDepartedDocument = useCallback(
    (documentId: string) => {
      // The replacement is already committed; a cleanup that threw would take the tree down with it.
      try {
        whileReleasing(() => presentationScope.releaseDocument(documentId));
      } catch (error) {
        console.error('Unable to release the replaced document presentation', error);
      }
      if (departedDocumentsRef.current.delete(documentId)) {
        whileReleasing(() =>
          presentationScope.whenClosed(documentId, () => getAssetRegistry().settleDocumentReleases(documentId))
        );
      }
    },
    [presentationScope, whileReleasing]
  );
  useEffect(() => {
    const renderedDocumentId = storeState.documentId;
    // A document that departed before it ever rendered has no cleanup of its own. It is drained here when the rendered
    // id changes; a batch that leaves that id unchanged is not drained until the next document change.
    for (const documentId of departedDocumentsRef.current) {
      if (documentId !== renderedDocumentId) releaseDepartedDocument(documentId);
    }
    return () => {
      if (!isStillOpen(renderedDocumentId)) releaseDepartedDocument(renderedDocumentId);
    };
  }, [releaseDepartedDocument, storeState.documentId, isStillOpen]);
  // Provider teardown ends every parked document too: nothing else holds them.
  useEffect(() => {
    const parked = parkedDocumentIdsRef.current;
    const failed = failedReleasesRef.current;
    return () => {
      // A failed release that a retry then removed is no longer parked, but its charge is still held.
      const ids = [...new Set([...parked, ...failed])];
      const failures = new Set(failed);
      parked.clear();
      failed.clear();
      finishDisposals(
        ids.flatMap((documentId) => [
          () => getAssetRegistry().disposeDocument(documentId),
          () => presentationScope.releaseDocument(documentId),
          // A release that failed earlier left its charge held; teardown drops the last references.
          () => {
            if (failures.has(documentId)) getAssetRegistry().settleDocumentReleases(documentId);
          },
        ])
      );
    };
  }, [presentationScope]);

  const releaseEnded = () =>
    new Promise<void>((resolve) => {
      const stop = pageView().watchReleaseEnd(() => {
        stop();
        resolve();
      });
    });
  const publishDurablePresentation = async (
    state: StoreData,
    document: DurableDocument,
    durableCursor: number,
    allowLegacySelector: boolean,
    historyReplayAttemptId?: number
  ): Promise<DurableNavigationPresentationOutcome> => {
    const replay = replayDurableAtCursor(document, durableCursor);
    let composite: Awaited<ReturnType<typeof composeDurableDocument>> | undefined;
    let detached: ReturnType<NonNullable<typeof composite>['takeLayers']> | undefined;
    const publishRecord = (
      record: DurablePresentationRecord,
      projection: DurableRenderProjection | null = null,
      runtimeLayers?: LayersRecord,
      holdings: readonly { bitmap: BitmapSource; release: () => void }[] = []
    ): boolean => {
      const action: Extract<InternalAction, { type: 'SET_DURABLE_PRESENTATION' }> = {
        type: 'SET_DURABLE_PRESENTATION',
        payload: {
          documentId: state.documentId,
          documentRevision: document.documentRevision,
          branchRevision: document.branchRevision,
          historyIndex: state.historyIndex,
          durableRevision: document.durableRevision,
          allowLegacySelector,
          record,
          projection,
          runtimeLayers,
        },
      };
      const latest = latestStateRef.current;
      if (historyReplayAttemptId !== undefined && !isHistoryReplayPresentationCurrent(historyReplayAttemptId)) {
        return false;
      }
      const next = reducer(latest, action);
      if (next === latest) return false;
      if (runtimeLayers) {
        if (
          pageView().hasUnsettledMemory() ||
          !holdings.every(({ bitmap }) => presentationScope.canTrackPublished(bitmap))
        )
          return false;
        // The reducer has accepted both the projection and runtime caches. Transfer the exact
        // leases and install the complete state before any presentation cleanup runs.
        for (const { bitmap, release } of holdings) {
          presentationScope.trackPublishedLease(state.documentId, bitmap, release);
        }
        detached = undefined;
      }
      latestStateRef.current = next;
      rawDispatch(action);
      return true;
    };

    const gateReason = durablePresentationGateReason(state.history, state.historyIndex);
    const allowedSourceCreateAppend =
      allowLegacySelector && isEligibleSourceBackedCreateAppend(state.history, state.historyIndex);
    if (gateReason && !allowedSourceCreateAppend) {
      const accepted = publishRecord({
        status: 'legacy-fallback',
        cursor: durableCursor,
        reason: gateReason,
      });
      return accepted
        ? { status: 'legacy-fallback', reason: gateReason, cursor: durableCursor }
        : { status: 'stale', reason: 'stale', cursor: durableCursor };
    }

    // Legacy-tool sources remain an explicitly unsupported durable source. Keep
    // navigation on the legacy presentation until that source adapter exists.
    if (Object.values(replay.layers).some(({ snapshot }) => snapshot.source.kind === 'legacy-tool')) {
      const accepted = publishRecord({
        status: 'legacy-fallback',
        cursor: durableCursor,
        reason: 'unsupported-source',
      });
      return accepted
        ? { status: 'legacy-fallback', reason: 'unsupported-source', cursor: durableCursor }
        : { status: 'stale', reason: 'stale', cursor: durableCursor };
    }

    const registry = getAssetRegistry();
    let failureReason: DurablePresentationReason = 'materialization-refused';
    const assertFresh = () => {
      const latest = latestStateRef.current;
      if (
        pageView().hasUnsettledMemory() ||
        !isStoreMountedRef.current ||
        (historyReplayAttemptId !== undefined && !isHistoryReplayPresentationCurrent(historyReplayAttemptId)) ||
        latest.documentId !== state.documentId ||
        latest.historyIndex !== state.historyIndex ||
        latest.documentRevision !== document.documentRevision ||
        latest.branchRevision !== document.branchRevision ||
        latest.durableStatus !== 'current' ||
        latest.durableDocument?.durableRevision !== document.durableRevision ||
        !documentFrameEquals(latest.documentFrame, replay.frame)
      ) {
        failureReason = 'stale';
        throw new Error('Durable presentation became stale before publication');
      }
    };

    // The pending bitmaps of this composition are heavy memory the page cannot see: no Open, drop, Add Photo or Recover starts until
    // it has settled, and none is told "memory unconfirmed" for longer than the composition runs (PEWORK-1750).
    // One acquisition: taken only while no file or topology command holds the page, as a file is taken only while no heavy work does.
    let releaseHeavy: HeavyRelease | null = null;
    try {
      releaseHeavy = holdForegroundMemory('store: durable composition in flight');
      // Refused: another command holds the page, and nothing of this presentation has been touched. A background append has already
      // painted through the legacy records and publishes nothing, since a fallback record would replace the accepted edit's own
      // presentation with an older one. A navigation armed a pending selector that only a record resolves, so it publishes the
      // legacy fallback it always did.
      if (!releaseHeavy) {
        if (!allowLegacySelector) publishRecord({ status: 'legacy-fallback', cursor: durableCursor, reason: 'stale' });
        return { status: 'stale', reason: 'stale', cursor: durableCursor };
      }
      // The page is held from here, as it always was, but no native work starts while a release callback runs: the accepting
      // dispatch asks for this from inside its own release phase. Once the outermost phase has closed the state is judged again,
      // so an intent that a newer edit has overtaken allocates nothing and lets the queued newest one start.
      if (pageView().releaseExecuting()) await releaseEnded();
      assertFresh();
      composite = await composeDurableDocument(replay, {
        documentId: state.documentId,
        baselineAssetGeneration: registry.getDocumentGeneration(state.documentId),
        operationSetRevision: document.durableRevision,
        assetRegistry: registry,
        memoryLedger: getWorkspaceLedger(),
        operationOwner: releaseHeavy,
      });
      assertFresh();
      detached = composite.takeLayers();
      const latest = latestStateRef.current;
      const nextLayers = presentComposedLayers(replay, latest.layers, detached.layers);
      assertFresh();
      assertPresentationOnly(latest.layers, nextLayers);
      const projection = projectDurableRender(replay, {
        status: 'durable',
        materializedLayers: detached.layers,
      });

      const holdings = Object.values(detached.layers).flatMap(({ bitmap, lease }) =>
        bitmap && lease ? [{ bitmap, release: lease.release }] : []
      );
      const published = publishRecord(
        { status: 'durable', cursor: durableCursor, reason: null },
        projection,
        nextLayers,
        holdings
      );
      if (!published) {
        failureReason = 'stale';
        throw new Error('Durable presentation was refused at publication');
      }
      // Navigation has only published a candidate projection here. Its caller
      // still has to draw that projection onto the visible canvas; a refusal
      // must be able to roll back to the current layer caches without finding
      // that their ImageBitmaps were already closed. The accepted append path
      // remains safe to retire here because its legacy frame is already visible.
      if (allowLegacySelector) {
        // A late append can be accepted while a navigation back to its cursor is held.
        whileReleasing(() =>
          retireDepartedPresentationBitmaps(
            presentationScope,
            state.documentId,
            latestStateRef.current,
            replayAnchor.current
          )
        );
      }
      detached = undefined;
      return { status: 'durable', layers: projection.layers, frame: projection.frame, cursor: durableCursor };
    } catch (error) {
      try {
        detached?.release();
      } catch (cleanupError) {
        try {
          console.error('Unable to release refused durable presentation layers', cleanupError);
        } catch {
          // The primary refusal remains authoritative.
        }
      }
      // The compositor gives its work up with an AbortError as soon as the page can no longer take it (physical debt, for one),
      // before the checks above run again. Run them here, so that giving up reads as stale and not as a failure to materialize.
      // A composition that failed for its own reason keeps that reason, whatever debt it left behind.
      if (error instanceof DOMException && error.name === 'AbortError') {
        try {
          assertFresh();
        } catch {
          // failureReason is now 'stale'.
        }
      }
      const reason: DurablePresentationReason = error instanceof DurableCompositionRefusal ? error.code : failureReason;
      const detail = error instanceof Error ? error.message : String(error);
      const accepted = publishRecord({ status: 'legacy-fallback', cursor: durableCursor, reason, detail });
      if (!accepted || String(reason) === 'stale') return { status: 'stale', reason: 'stale', cursor: durableCursor };
      return { status: 'legacy-fallback', reason, cursor: durableCursor };
    } finally {
      try {
        whileReleasing(() => composite?.release());
      } catch (cleanupError) {
        // The compositor retains a failed private-backing retirement. Its
        // cleanup diagnostic cannot undo an accepted presentation or edit.
        try {
          console.error('Unable to retire durable composition backing', cleanupError);
        } catch {
          // The accepted outcome or primary refusal stands.
        }
      } finally {
        releaseHeavy?.();
      }
    }
  };

  const publishDurableNavigationPresentation = (
    state: StoreData,
    document: DurableDocument,
    durableCursor: number,
    attemptId?: number
  ) => publishDurablePresentation(state, document, durableCursor, false, attemptId);

  /**
   * A committed append is already visible through the legacy layer records. Compose its
   * durable projection in the background and accept it only if the legacy selector still
   * names the same logical state. This keeps pointer previews paintable while the durable
   * cache is in flight; navigation remains the only path that requires a pending selector.
   */
  const publishDurableAppendPresentation = (state: StoreData, document: DurableDocument) => {
    if (pageView().heavyHeld()) {
      // The newest logical commit is already visible through legacy. Coalesce only its optional
      // background presentation, never run two producers concurrently.
      queuedAppendRef.current = { state, document };
      return;
    }
    void publishDurablePresentation(state, document, document.cursor, true);
  };
  const drainQueuedAppend = () => {
    const queued = queuedAppendRef.current;
    if (!queued || pageView().heavyHeld()) return;
    queuedAppendRef.current = null;
    const latest = latestStateRef.current;
    if (
      !isStoreMountedRef.current ||
      latest.documentId !== queued.state.documentId ||
      latest.documentRevision !== queued.state.documentRevision ||
      latest.historyIndex !== queued.state.historyIndex ||
      latest.durableDocument !== queued.document
    )
      return;
    void publishDurablePresentation(latest, queued.document, queued.document.cursor, true);
  };

  /**
   * Disposes the live document that is being replaced or closed. Its memory charge stays held until the effect that
   * follows the commit has closed its bitmaps. Throws if nothing was disposed; returns the fault of a disposal that
   * started and then threw, for the caller to raise once it has committed the transition.
   */
  const disposeDepartingDocument = (documentId: string): { error: unknown } | undefined => {
    const registry = getAssetRegistry();
    const generation = registry.getDocumentGeneration(documentId);
    registry.holdDocumentReleases(documentId);
    liveDisposalRef.current = true;
    try {
      registry.disposeDocument(documentId);
    } catch (error) {
      // A tombstoned document cannot remain live after a partial disposal.
      if (registry.getDocumentGeneration(documentId) === generation) throw error;
      failedReleasesRef.current.add(documentId);
      return { error };
    } finally {
      liveDisposalRef.current = false;
    }
    departedDocumentsRef.current.add(documentId);
    return undefined;
  };

  /** The release phase one dispatch has opened on the page, if any: the first `enterRelease` opens it, `dispatchAction` closes it. */
  type DispatchReleasePhase = { end?: () => void };
  /** From the publication of an accepted transition until its last release has returned: the ref for this provider, a phase for the page. */
  const enterRelease = (phase: DispatchReleasePhase) => {
    releasingBackingsRef.current = true;
    phase.end ??= pageView().beginRelease();
  };
  const dispatchAction = (action: StoreAction) => {
    const outer = releasingBackingsRef.current;
    const phase: DispatchReleasePhase = {};
    try {
      runAction(action, phase);
    } finally {
      // Whatever a branch below took is given back here, also when a release threw: a failed close never locks the editor.
      try {
        phase.end?.();
      } finally {
        releasingBackingsRef.current = outer;
      }
    }
  };
  const runAction = (action: StoreAction, phase: DispatchReleasePhase) => {
    // Legacy writers still submit HistoryItem; conversion and registry ownership
    // happen here so the reducer remains a pure atomic state transition.
    // A leased adoption is never refused: dropping it would strand what its release holds.
    const isLeasedAdoption = action.type === 'ADOPT_LAYER_BITMAPS' && action.payload.lease !== undefined;
    if (liveDisposalRef.current && action.type !== 'RELEASE_PARKED_DOCUMENT' && !isLeasedAdoption) return;
    // Before anything else, so no route can edit, or publish a document, while no photo is active.
    if (isWorkspaceShell() && SHELL_ACTION_POLICY[action.type] !== 'allowed') return;
    // An edit made from a release callback is refused, not queued, before any grant or receipt is spent, and said as what it is: the
    // page knows whether a release executes in ANY Store of it (this provider's ref covers only its own synchronous sites). It is asked
    // before the foreground gate, which would refuse it too but announce that a file is being opened. What only gives a raster, a
    // draft or a status back is admitted, as it is while a file decodes.
    if (FOREGROUND_ACTION_POLICY[action.type] === 'owner' && isReleasingBackings()) {
      console.warn(`Refused ${action.type}: the releases of the previous transition have not finished`);
      return;
    }
    // While a semantic command holds the page, in any Store of it, only the exact write that it permitted for itself changes the
    // document or its status (see OPERATION_ACTION_POLICY). Refused, not queued, before any grant or receipt is spent. Inert when no
    // command holds the page, which is every moment until one is issued.
    if (pageView().operationHeld()) {
      const kind = OPERATION_ACTION_POLICY[action.type];
      if ((kind === 'refused' || (kind === 'leased' && !isLeasedAdoption)) && !authority.takePermit(action as Action)) {
        console.warn(`Refused ${action.type}: a command holds the page`);
        return;
      }
    }
    // While a foreground decode holds the page only its own publication edits the document (PEWORK-1749). Inert when nothing decodes.
    if (FOREGROUND_ACTION_POLICY[action.type] === 'owner' && !foregroundAdmits()) {
      // Refused, and said: a write that vanishes without a word is how a stroke or a menu command looks lost.
      announceForegroundRefusal();
      return;
    }
    // A parked photo is retired only against the receipt of the workspace's accepted close of exactly that photo (PEWORK-1751), so
    // naming a photo, with or without the delegation of an Open, retires nothing. Checked before the authority is asked, so a forged
    // receipt cannot use up the delegation of the action it came with.
    if (
      action.type === 'RELEASE_PARKED_DOCUMENT' &&
      !isLiveParkedReleaseReceipt(action.payload.receipt, action.payload.documentId)
    )
      return;
    // An Open's publication runs under the receipt of the exact file it decoded, and replaces the document only with that receipt,
    // still admitting the result: an absent, other, spent or look-alike receipt publishes nothing (PEMSG-8492). Checked before the
    // authority is asked, so it cannot use up the delegation of the action it came with.
    if (action.type === 'REPLACE_DOCUMENT') {
      const given = action.payload.result;
      const running = foregroundRunningResult();
      if (given !== undefined || running !== null) {
        if (given !== running || !isIssuedReceipt(given) || !given.admits()) {
          announceForegroundRefusal();
          return;
        }
        // The receipt is the right one but the document is not that file's: refused without a notice about another file being
        // opened, which is not what happened. The import that built it throws its own error.
        if (!isOpenOf(given.data, action.payload)) return;
      }
    }
    if (!authority.admit(action as Action, latestStateRef.current, FOREGROUND_ACTION_POLICY[action.type] === 'owner'))
      return;
    // Spent only once the authority has admitted the action, so a refusal for any other reason does not burn the one receipt the
    // accepted close made: the photo is not stranded.
    if (
      action.type === 'RELEASE_PARKED_DOCUMENT' &&
      !spendParkedReleaseReceipt(action.payload.receipt, action.payload.documentId)
    )
      return;
    // The receipt is spent before the reducer sees it, and not by the reducer, which also runs once more inside React.
    if (action.type === 'APPLY_SAVE_RECEIPT' && !spendSaveReceipt(action.payload.receipt)) return;
    const currentState = latestStateRef.current;
    if (!INTERCEPTED_STORE_ACTIONS.has(action.type)) {
      // The default transition, stated rather than fallen into. Every kind in
      // INTERCEPTED_STORE_ACTION_TYPES returns from its own branch below, so this
      // is what the rest of the union gets: one reducer call outside React, so a
      // second dispatch in the same batch is decided against the state the first
      // one produced, then one `rawDispatch`.
      latestStateRef.current = reducer(currentState, action);
      rawDispatch(action);
      return;
    }
    if (action.type === 'PROMOTE_LAYER_PRESENTATIONS') {
      // A promotion is accepted only while the layer still holds the requesting
      // canvas. A superseded bitmap can never reach a layer, so the dispatcher
      // closes it here. The cache it REPLACES is not closed here — see the
      // retirement call after the publication below, which has to consult the
      // history because a replaced cache may be an adopted raster that live
      // history still names.
      const promotions: Array<(typeof action.payload.promotions)[number]> = [];
      const superseded: BitmapSource[] = [];
      for (const { layerId, canvas, bitmap } of action.payload.promotions) {
        if (isSamePresentationCanvas(currentState.layers[layerId], canvas)) {
          presentationScope.trackPublished(currentState.documentId, bitmap);
          promotions.push({ layerId, canvas, bitmap });
        } else {
          superseded.push(bitmap);
        }
      }

      // Capture the accepted identity set before cleanup: a bitmap can be aliased
      // by both a stale request and a current request in this batch. The stale
      // request must never close the object that the accepted request publishes.
      const acceptedBitmaps = new Set(promotions.map(({ bitmap }) => bitmap));
      const staleBitmaps = [...new Set(superseded)].filter((bitmap) => !acceptedBitmaps.has(bitmap));
      const closeStaleBitmaps = () => {
        // A failed close must not abort the remaining stale cleanup.
        for (const bitmap of staleBitmaps) {
          try {
            closePresentationBitmap(bitmap);
          } catch (error) {
            console.error('Unable to close a superseded presentation bitmap', error);
          }
        }
      };

      if (!promotions.length) {
        closeStaleBitmaps();
        return;
      }
      const accepted: Extract<Action, { type: 'PROMOTE_LAYER_PRESENTATIONS' }> =
        promotions.length === action.payload.promotions.length
          ? action
          : { type: 'PROMOTE_LAYER_PRESENTATIONS', payload: { promotions } };
      const nextState = reducer(currentState, accepted);
      enterRelease(phase);
      latestStateRef.current = nextState;
      try {
        rawDispatch(accepted);
      } finally {
        // Publication is the point of no return. Cleanup callbacks may re-enter
        // dispatch, where an edit is refused, so they run only after the
        // synchronous authority and React reducer have received the accepted
        // promotion. No captured pre-cleanup state is written after this point.
        closeStaleBitmaps();
      }
      // Retirement can also invoke external close callbacks. An action that is not
      // an edit may have been accepted from stale cleanup, so retire against the
      // latest synchronous state rather than the pre-cleanup promotion snapshot.
      retireDepartedPresentationBitmaps(
        presentationScope,
        currentState.documentId,
        latestStateRef.current,
        replayAnchor.current
      );
      return;
    }
    if (action.type === 'ADOPT_LAYER_BITMAPS') {
      // Registration is ownership bookkeeping, not a transition: the layer
      // records that reference these rasters are already published, so there is
      // nothing for the reducer to do and the action is deliberately not
      // forwarded to it. The writer dispatches this AFTER the edit that published
      // the layer, so a registration is never filed under the document that has
      // just been replaced.
      // A leased raster names its own document, which may be parked by now, or gone, and then nothing can reach it.
      const { bitmaps, lease } = action.payload;
      for (const bitmap of bitmaps) {
        if (!lease) presentationScope.trackPublished(currentState.documentId, bitmap);
        else if (isStillOpen(lease.documentId)) {
          presentationScope.trackPublishedLease(lease.documentId, bitmap, lease.release);
        } else lease.release();
      }
      return;
    }
    if (action.type === 'PUBLISH_RUNTIME_PRESENTATION') {
      const payloadLayers = action.payload.layers;
      // First check: pure presentation-only difference (caches only).
      const purePresentation = layersDifferOnlyByPresentation(currentState.layers, payloadLayers);
      // Second check: presentation-only plus identity affine operations.
      const presentationWithIdentityAffine = layersDifferOnlyByPresentationAndIdentityAffine(
        currentState.layers,
        payloadLayers
      );
      if (!purePresentation && !presentationWithIdentityAffine) {
        // A refused publication is a contained no-op: the layer keeps rendering
        // from its tmpCanvas and no logical state moves. Two refusals share that
        // outcome and mean different things, so only one of them is reported.
        //
        // A payload that differs in durable layer state breaks this action's
        // invariant, which exists precisely because a promotion must never move
        // logical state. Dropping it quietly loses a user edit, so it is
        // reported with the offending ids. Re-publishing the stored records
        // unchanged cannot reach here: `layersDifferOnlyByPresentation` accepts a
        // reference-identical record (`layer-presentation.ts` short-circuits
        // `previous === candidate` to `true`), so there is no quiet case to
        // separate and no second test to keep honest.
        console.error(
          'Refused a runtime presentation publication that also changes durable layer state ' +
            '(invariant: PUBLISH_RUNTIME_PRESENTATION carries presentation caches only, never logical layer state). ' +
            `Offending layer ids: ${divergentLayerIds(currentState.layers, payloadLayers).join(', ')}`
        );
        return;
      }
      // If the only durable difference is identity affine operations, publish the
      // stored record with the payload's presentation caches instead of the payload
      // itself. This prevents identity affine operations from polluting the durable
      // layer state while still allowing the presentation cache promotion to proceed.
      let layersToPublish = payloadLayers;
      if (presentationWithIdentityAffine && !purePresentation) {
        layersToPublish = { ...currentState.layers };
        for (const [id, payloadLayer] of Object.entries(payloadLayers)) {
          const storedLayer = currentState.layers[id];
          if (!storedLayer) continue;
          layersToPublish[id] = {
            ...storedLayer,
            bitmap: payloadLayer.bitmap,
            tmpCanvas: payloadLayer.tmpCanvas,
            presentationBounds: payloadLayer.presentationBounds,
          };
        }
      }
      latestStateRef.current = reducer(currentState, {
        ...action,
        payload: { layers: layersToPublish },
      });
      rawDispatch({ ...action, payload: { layers: layersToPublish } });
      return;
    }
    if (action.type === 'REORDER_LAYERS') {
      // Held from here: a conversion below releases assets, and the state published after it is projected from before it.
      enterRelease(phase);
      const intent = { ...action.payload };
      // Reordering is a domain mutation, so the store must enforce the live
      // lock state even when a caller retained an older layer-map callback or
      // dispatches the store action directly.
      if (currentState.layers[intent.layerToMoveId]?.locked === true) return;
      const historyItem = action.historyItem ?? createReorderHistoryItem(intent);
      const prior = {
        entries: currentState.history,
        cursor: currentState.historyIndex,
        branchRevision: currentState.branchRevision,
      };
      const timeline = updateHistoryTimeline(prior, { type: 'append', entry: historyItem });
      // A reorder's durable operation names the resulting order of every layer,
      // so it is planned here, where the pre-append record is authoritative, and
      // it is checked against a second, independent copy of the rule. The
      // shadow's own sequence and exact numeric values are supplied too: its
      // sparse values affect future source-backed layer naming, so matching only
      // the visible sequence cannot prove a publication matches reconversion.
      const base = currentState.durableStatus === 'current' ? currentState.durableDocument : null;
      const preLayerOrder = layerOrderBottomFirst(currentState.layers);
      const preLayerOrders = Object.fromEntries(
        Object.values(currentState.layers).map((layer) => [layer.id, layer.order])
      );
      const durableLayers = base ? Object.values(replayDurableDocument(base, base.cursor).layers) : null;
      const durableLayerOrder = durableLayers
        ? [...durableLayers]
            .sort((left, right) => left.snapshot.order - right.snapshot.order)
            .map((layer) => layer.snapshot.id)
        : null;
      const durableLayerOrders = durableLayers
        ? Object.fromEntries(durableLayers.map((layer) => [layer.snapshot.id, layer.snapshot.order]))
        : null;
      // The record is reordered by `intent` while the durable map is derived from
      // the history item's args, because that is what a replay reads. Production
      // never supplies its own item, so the two are the same move by
      // construction — but a supplied item that disagreed with the payload would
      // leave the shadow describing one move and the document another, and the
      // plan is refused rather than reconciled, because nothing here can tell
      // which of the two is the intent.
      const args = historyItem.args as { layerToMoveId?: LayerId; afterWhichLayerId?: LayerId | null } | undefined;
      const itemMatchesIntent =
        args?.layerToMoveId === intent.layerToMoveId &&
        (args?.afterWhichLayerId ?? null) === (intent.afterWhichLayerId ?? null);
      const decision = decideDurableAppend({
        documentId: currentState.documentId,
        base,
        prior,
        next: timeline,
        entry: historyItem,
        planned: itemMatchesIntent ? deriveReorderLayersEntry(historyItem, preLayerOrder, preLayerOrders) : null,
        documentRevision: currentState.documentRevision,
        preLayerOrder,
        preLayerOrders,
        durableLayerOrder,
        durableLayerOrders,
      });
      const converted =
        decision.outcome === 'published'
          ? { status: 'current' as const, document: decision.document, diagnostics: currentState.durableDiagnostics }
          : buildDurableDocument(currentState, [...timeline.entries], timeline.cursor, timeline.branchRevision);
      if (decision.outcome === 'mismatch') {
        converted.diagnostics = [...converted.diagnostics, durableAppendDiagnostic(historyItem, decision.reason)];
      }
      const nextLayers = reorderLayersFromState(currentState.layers, intent);
      const committedAction: ReorderLayersCommittedAction = {
        ...action,
        payload: intent,
        historyItem,
        durableProjection: {
          document: converted.document,
          status: converted.status,
          diagnostics: converted.diagnostics,
        },
      };
      const nextState = projectPublishedTimeline(currentState, {
        updates: { layers: nextLayers },
        timeline,
        durableDocument: converted.document,
        durableStatus: converted.status,
        durableDiagnostics: converted.diagnostics,
      });
      latestStateRef.current = nextState;
      rawDispatch(committedAction);
      retireDepartedPresentationBitmaps(presentationScope, currentState.documentId, latestStateRef.current);
      if (converted.status === 'current' && converted.document) {
        void publishDurableAppendPresentation(nextState, converted.document);
      }
      return;
    }
    if (action.type === 'COMMIT_DOCUMENT_EDIT') {
      const timeline = updateHistoryTimeline(
        {
          entries: currentState.history,
          cursor: currentState.historyIndex,
          branchRevision: currentState.branchRevision,
        },
        { type: 'append', entry: action.payload.historyItem }
      );
      const updates = action.payload.updates ?? {};
      const nextFrame = updates.documentFrame;
      const boundaryDiagnostics = action.payload.durableDiagnostics ?? [];
      // Read before any asset transaction is opened: a malformed payload throws here, with nothing to settle.
      const boundaryHasError = boundaryDiagnostics.some((diagnostic) => diagnostic.severity === 'error');
      // Navigation and later appends still use the gate over the complete active
      // prefix. A newly appended raster or blank create may compose in the
      // background only when the prefix before this commit already passes it;
      // the create cursor itself remains legacy-gated for navigation.
      const currentGateReason = durablePresentationGateReason(timeline.entries, timeline.cursor);
      // A resolution changes no pixel, so there is nothing to compose for it.
      const allowBackgroundPresentation =
        action.payload.historyItem.actionName !== SET_DOCUMENT_RESOLUTION_ACTION &&
        (currentGateReason === null || isEligibleSourceBackedCreateAppend(timeline.entries, timeline.cursor));
      // One append, one durable entry: the boundary's plan is published when the
      // store's durable document still describes the timeline it was planned
      // against, and the whole timeline is reconverted otherwise.
      const registry = getAssetRegistry();
      const sourceContext = sourceBackedEntryContext(currentState, action.payload.historyItem, registry);
      let plannedEntry = action.payload.durableEntry;
      let plannerTransaction: DocumentAssetTransaction | undefined;
      if (plannedEntry == null && action.payload.historyItem.actionName === REPLACE_LAYER_SOURCE_ACTION) {
        try {
          plannedEntry = deriveReplaceLayerSourceEntry(action.payload.historyItem);
        } catch (error) {
          // A typed source edit still belongs in the legacy timeline if its
          // optional durable shadow cannot be re-derived. The whole-timeline
          // fallback below either rebuilds that projection or contains its
          // conversion failure without dropping the authoritative append.
          plannedEntry = null;
          console.error('Unable to derive a durable source replacement append plan', error);
        }
      } else if (plannedEntry == null && sourceContext) {
        try {
          plannerTransaction = registry.beginDocumentAssetTransaction(currentState.documentId);
          plannedEntry =
            action.payload.historyItem.actionName === MERGE_ACTION
              ? deriveMergeDocumentEntry(action.payload.historyItem, sourceContext)
              : deriveCreateLayerEntry(action.payload.historyItem, sourceContext);
        } catch (error) {
          plannerTransaction?.rollback();
          plannerTransaction = undefined;
          plannedEntry = null;
          console.error('Unable to derive a source-backed durable append plan', error);
        }
      }
      const planned = decideDurableAppend({
        documentId: currentState.documentId,
        base: currentState.durableStatus === 'current' ? currentState.durableDocument : null,
        prior: {
          entries: currentState.history,
          cursor: currentState.historyIndex,
          branchRevision: currentState.branchRevision,
        },
        next: timeline,
        entry: action.payload.historyItem,
        planned: plannedEntry,
        documentRevision: currentState.documentRevision,
        preLayers: sourceContext?.preLayers,
        liveLayers: sourceContext?.liveLayers,
      });
      const publishPlanned = planned.outcome === 'published' && !boundaryHasError;

      if (!publishPlanned) {
        plannerTransaction?.rollback();
        plannerTransaction = undefined;
      }

      const commitPayload = (projection: DurableProjection): CommitDocumentEditCommittedPayload => ({
        updates: action.payload.updates,
        historyItem: action.payload.historyItem,
        durableEntry: plannedEntry,
        durableDocument: projection.document,
        durableStatus: projection.status,
        durableDiagnostics: projection.diagnostics,
      });

      // A planned durable append can carry a newly registered asset-bearing
      // operation. Open the document transaction only after the pure decision
      // succeeds, publish the state, then commit and reconcile the exact set the
      // published document names.
      //
      // The `try` covers the FALLIBLE work and nothing else, and its catch is
      // therefore the one place the rebuild below may be reached from: the whole
      // conversion rebuild and its dispatch run only when no state has moved
      // yet, so the append is still un-published and rolling the transaction
      // back is exactly right.
      //
      // Publication itself is deliberately OUTSIDE it. `latestStateRef.current`
      // and `rawDispatch` are the point of no return — an exception from
      // `transaction.commit`, `reconcileDocumentAssets` or the retirement walk
      // used to land in the same catch, fall out of this `if`, and dispatch a
      // SECOND `COMMIT_DOCUMENT_EDIT` for one append. The rebuild derives its
      // projection from `currentState`, the pre-publication record, so the second
      // dispatch both re-published a transition that had already happened and
      // computed it from a state the store no longer held.
      if (publishPlanned) {
        let transaction: DocumentAssetTransaction | undefined = plannerTransaction;
        let published:
          | {
              transaction: DocumentAssetTransaction;
              converted: DurableProjection;
              action: { type: 'COMMIT_DOCUMENT_EDIT'; payload: CommitDocumentEditCommittedPayload };
              state: StoreData;
            }
          | undefined;
        try {
          transaction ??= registry.beginDocumentAssetTransaction(currentState.documentId);
          const converted = appendBoundaryDiagnostics(
            { status: 'current', document: planned.document, diagnostics: currentState.durableDiagnostics },
            boundaryDiagnostics
          );
          const committed: { type: 'COMMIT_DOCUMENT_EDIT'; payload: CommitDocumentEditCommittedPayload } = {
            type: 'COMMIT_DOCUMENT_EDIT',
            payload: commitPayload(converted),
          };
          published = {
            transaction,
            converted,
            action: committed,
            state: projectPublishedTimeline(currentState, {
              updates: committed.payload.updates,
              timeline,
              durableDocument: converted.document,
              durableStatus: converted.status,
              durableDiagnostics: converted.diagnostics,
            }),
          };
        } catch (error) {
          // The transaction is the local one, and nothing below reads
          // `plannerTransaction`: a rollback here releases exactly what the plan
          // registered and nothing has named it yet.
          transaction?.rollback();
          console.error('Unable to plan a durable append publication; rebuilding the durable document', error);
        }
        if (published) {
          if (latestStateRef.current !== currentState) {
            published.transaction.rollback();
            return;
          }
          enterRelease(phase);
          latestStateRef.current = published.state;
          acceptedEditActions.add(action);
          try {
            rawDispatch(published.action);
          } catch (error) {
            // The state was taken for publication above, so what the plan registered stays; only its place on the stack is given up.
            try {
              published.transaction.commit();
            } catch (settleError) {
              console.error('Unable to settle the assets of a durable append whose dispatch failed', settleError);
            }
            throw error;
          }
          // Past `rawDispatch` the append is published, so a failure here is
          // contained: reported, and never re-entered through the rebuild. The
          // rollback is dropped with the fall-through — `rollback()` on a settled
          // transaction is a no-op anyway, and the publication has named the very
          // assets it would have released. Retirement that does not run is
          // deferred to the next transition that consults the scope, which is
          // safe because the same walk would have closed nothing the store still
          // reaches.
          let durableAppendReady = false;
          try {
            published.transaction.commit();
            if (published.converted.document) {
              registry.reconcileDocumentAssets(
                currentState.documentId,
                collectDurableAssetIds(published.converted.document)
              );
            }
            durableAppendReady = true;
            // Retirement runs after the transition is published, and only against
            // the latest record: a release above may have published a presentation.
            retireDepartedPresentationBitmaps(presentationScope, currentState.documentId, latestStateRef.current);
          } catch (error) {
            console.error('Unable to finalize a published durable append; the append itself is committed', error);
          }
          if (
            allowBackgroundPresentation &&
            durableAppendReady &&
            published.converted.status === 'current' &&
            published.converted.document
          ) {
            void publishDurableAppendPresentation(published.state, published.converted.document);
          }
          return;
        }
      }

      // Reached only when the fast path above did NOT publish: the plan was not
      // publishable, or its publication could not be prepared. Nothing has moved
      // in either case, so the whole-timeline conversion is both the correct and
      // the only remaining route to an append — which is what makes this the sole
      // fallback, rather than one of several.
      const built = buildDurableDocument(
        nextFrame
          ? {
              ...currentState,
              documentFrame: cloneDocumentFrame(nextFrame),
              totalSize: documentFrameSize(nextFrame),
            }
          : currentState,
        [...timeline.entries],
        timeline.cursor,
        timeline.branchRevision,
        true
      );
      // The conversion was built from the state read above and registered its assets without keeping them. Another edit may be
      // accepted before this one publishes (from a callback that runs while this one is being prepared), and then this timeline is
      // stale: its assets are released, and the document's assets are never reconciled against it. Every exit from here settles them.
      const settle = conversionSettler(built);
      let converted: DurableProjection;
      try {
        converted = appendBoundaryDiagnostics(built, boundaryDiagnostics);
        if (planned.outcome === 'mismatch') {
          converted = {
            ...converted,
            diagnostics: [
              ...converted.diagnostics,
              durableAppendDiagnostic(action.payload.historyItem, planned.reason),
            ],
          };
        }
      } catch (error) {
        settle(null);
        throw error;
      }
      let published = false;
      try {
        const committedAction: { type: 'COMMIT_DOCUMENT_EDIT'; payload: CommitDocumentEditCommittedPayload } = {
          type: 'COMMIT_DOCUMENT_EDIT',
          payload: commitPayload(converted),
        };
        const nextState = projectPublishedTimeline(currentState, {
          updates: committedAction.payload.updates,
          timeline,
          durableDocument: converted.document,
          durableStatus: converted.status,
          durableDiagnostics: converted.diagnostics,
        });
        if (latestStateRef.current !== currentState) return;
        // Held from the publication until the last release has returned: the settlement below closes registry copies.
        enterRelease(phase);
        latestStateRef.current = nextState;
        published = true;
        acceptedEditActions.add(action);
        rawDispatch(committedAction);
        // Past `rawDispatch` the append is published, so a failure to settle is reported and never re-entered.
        settle(converted.document);
        // Retirement runs after the transition is published, and only against the
        // record that transition actually produced: a delete, a merge, and a
        // commit that swaps a layer's cache all leave a published bitmap behind
        // with no remaining reference.
        // Against the newest state: the settlement above closed registry copies, and a callback of those closes may have accepted
        // an edit whose bitmaps the record this edit produced does not name.
        retireDepartedPresentationBitmaps(presentationScope, currentState.documentId, latestStateRef.current);
        if (allowBackgroundPresentation && converted.status === 'current' && converted.document) {
          void publishDurableAppendPresentation(nextState, converted.document);
        }
        return;
      } finally {
        // Whatever way out was taken, and whether or not it was published. A settlement that already ran is not run again.
        settle(published ? converted.document : null);
      }
    }
    if (action.type === 'COMMIT_HISTORY_PLAN') {
      // Only the command that made this exact action can commit it: the paint and the leases that go with it are its own.
      const context = historyPlans.contexts.get(action);
      if (!context) return;
      const next = reducer(currentState, action);
      if (next === currentState) {
        // The command judged the state just before this, so what the reduction refuses is the plan itself.
        context.refusal = 'incoherent';
        return;
      }
      const { holdings, paint } = context;
      // Nothing is drawn or installed while an earlier command still owes memory, whatever the presentation: the drawing itself
      // allocates (its staging, the snapshot of the backing it replaces, the resize of the target), so a legacy presentation that
      // keeps no bitmap of its own is no exception. And a presentation is installed only if the scope can take what it keeps.
      // Asked again after the drawing, which is the host's code: a backing it let retire, or a debt it left, is not one the
      // transfer may meet.
      const holdingsAdmitted = () =>
        !pageView().hasUnsettledMemory() && holdings.every(({ bitmap }) => presentationScope.canTrackPublished(bitmap));
      if (!holdingsAdmitted()) {
        context.refusal = 'memory';
        return;
      }
      // Drawn before anything is installed, so a canvas that cannot be drawn leaves the accepted state, leases and selector alone.
      let painted = false;
      try {
        // A view of its own: the metadata is detached and frozen and the frame a copy, so the drawing cannot move what the state
        // keeps. The rasters are the state's own, borrowed.
        painted = paint(detachLayersForPaint(next.layers), cloneDocumentFrame(next.documentFrame));
      } catch (error) {
        reportQuietly('Unable to draw the plan of a History command', error);
      }
      if (!painted) {
        context.refusal = 'paint';
        return;
      }
      // The drawing is the host's code: a write it made on the way (one the page lets through) has moved the state this was
      // reduced from, and installing `next` would drop it.
      if (latestStateRef.current !== currentState) {
        context.refusal = 'stale';
        return;
      }
      // Nor may the drawing have ended the command: taking the Store down ends it too, so this is also the unmount check.
      if (!authority.ownsReadyOperation(context.operation)) {
        context.refusal = 'operation';
        return;
      }
      // All of what the scope is to take is judged together, here, in the block that transfers it: no partial claim.
      if (!holdingsAdmitted()) {
        context.refusal = 'memory';
        return;
      }
      enterRelease(phase);
      // The leases go to the scope first and the state is installed second, in one synchronous block: a throw between them leaves
      // no state that shows a bitmap nobody keeps, and the command's `finally` gives back what it still holds (the scope's own
      // claim on a bitmap survives that release until the next retirement). A lease that cannot be taken is refused above, before and
      // after the drawing.
      for (const { bitmap, release } of holdings)
        presentationScope.trackPublishedLease(next.documentId, bitmap, release);
      latestStateRef.current = next;
      historyPlans.accepted.add(action);
      try {
        rawDispatch(action);
      } finally {
        // Whatever the dispatch did, the bitmaps the published state no longer shows are given back.
        whileReleasing(() => retireDepartedPresentationBitmaps(presentationScope, next.documentId, next));
      }
      return;
    }
    if (action.type === 'APPLY_HISTORY_REPLAY') {
      // A navigation and its rollback both come here. Held from here for the same reason as a reorder.
      enterRelease(phase);
      // The action type requires `updates`; defaulting it here keeps a malformed
      // navigation a no-op instead of a dispatch that throws mid-reducer.
      const replayUpdates = action.payload.updates ?? {};
      const replayFrame = replayUpdates.documentFrame;
      const converted = appendBoundaryDiagnostics(
        buildDurableDocument(
          replayFrame
            ? {
                ...currentState,
                documentFrame: cloneDocumentFrame(replayFrame),
                totalSize: documentFrameSize(replayFrame),
              }
            : currentState,
          [...action.payload.timeline.entries],
          action.payload.timeline.cursor,
          action.payload.timeline.branchRevision
        ),
        action.payload.durableDiagnostics ?? []
      );
      const nextState = projectPublishedTimeline(currentState, {
        updates: replayUpdates,
        timeline: action.payload.timeline,
        durableDocument: converted.document,
        durableStatus: converted.status,
        durableDiagnostics: converted.diagnostics,
        preserveHasUnsavedChanges: action.payload.preserveHasUnsavedChanges,
      });
      const renderSelector =
        converted.status === 'current' && converted.document
          ? pendingRenderSelector(nextState)
          : nextState.renderSelector;
      const navigationState = { ...nextState, renderSelector };
      latestStateRef.current = navigationState;
      rawDispatch({
        type: 'APPLY_HISTORY_REPLAY',
        payload: {
          updates: replayUpdates,
          timeline: action.payload.timeline,
          durableDocument: converted.document,
          durableStatus: converted.status,
          durableDiagnostics: converted.diagnostics,
          preserveHasUnsavedChanges: action.payload.preserveHasUnsavedChanges,
          renderSelector,
        },
      });
      // The target record is not painted yet. `useHistory` finalizes retirement
      // only after drawing succeeds; a refused draw must keep the previous
      // caches alive until its rollback has restored the visible state.
      return;
    }
    if (action.type === 'REPLACE_DOCUMENT') {
      // Reject collisions before conversion can register any assets for the target.
      if (
        parkedDocumentIdsRef.current.has(action.payload.documentId) ||
        releasingDocumentIdsRef.current.has(action.payload.documentId)
      )
        return;
      // Parking keeps the outgoing state as accepted, so a navigation that may still be rolled back must settle first. A
      // replacement that does not retain the outgoing document discards that state and is not held up.
      if (
        action.payload.retainOutgoing &&
        currentState.documentId !== action.payload.documentId &&
        hasPendingHistoryReplayPresentation(currentState.documentId, currentState.documentRevision)
      )
        return;
      enterRelease(phase);
      const nextFrame = replacementFrame(currentState, action.payload);
      const built = buildDurableDocument(
        {
          ...currentState,
          documentId: action.payload.documentId,
          documentRevision: currentState.documentRevision + 1,
          documentFrame: nextFrame,
          totalSize: documentFrameSize(nextFrame),
          documentResolution: toDocumentResolution(action.payload.updates.documentResolution),
        },
        action.payload.history,
        action.payload.historyIndex ?? action.payload.history.length - 1,
        0,
        true
      );
      const settle = conversionSettler(built);
      let converted: DurableProjection;
      try {
        converted = appendBoundaryDiagnostics(built, action.payload.durableDiagnostics ?? []);
      } catch (error) {
        settle(null);
        throw error;
      }
      const parked = parkedDocumentIdsRef.current;
      // Project first: a projection that throws must leave the parked set and the outgoing document's assets untouched, and the
      // baselines the conversion registered for a document that was never published are released.
      let nextState: StoreData;
      try {
        nextState = projectReplacedDocument(currentState, action.payload, converted);
      } catch (error) {
        settle(null);
        throw error;
      }
      // An Open's file is taken for publication after the projection ran and before anything is disposed: nothing is disposed for a
      // replacement that cannot be accepted, and the claim holds through every callback the disposal runs (a release asked there
      // waits), so what the new document holds is not freed as a refused result.
      const openedResult = action.payload.result;
      let acceptance: ReturnType<typeof beginAcceptance> = null;
      try {
        acceptance = openedResult === undefined ? null : beginAcceptance(openedResult);
      } catch (error) {
        settle(null);
        throw error;
      }
      if (openedResult !== undefined && !acceptance) {
        settle(null);
        return;
      }
      let published = false;
      try {
        let disposalFault: { error: unknown } | undefined;
        if (currentState.documentId !== action.payload.documentId) {
          if (action.payload.retainOutgoing && canPark(currentState)) {
            parked.add(currentState.documentId);
          } else {
            disposalFault = disposeDepartingDocument(currentState.documentId);
          }
        }
        latestStateRef.current = nextState;
        published = true;
        // The acceptance of an Open's file is the replacement itself: taken where the document is published, so a disposal that threw
        // earlier published nothing and accepted nothing. Until then the section holds the claim against anything the disposal's
        // callbacks ask of it.
        acceptance?.commit();
        const committedPayload: ReplaceDocumentCommittedPayload = {
          documentId: action.payload.documentId,
          updates: action.payload.updates,
          history: action.payload.history,
          historyIndex: action.payload.historyIndex,
          durableDocument: converted.document,
          durableStatus: converted.status,
          durableDiagnostics: converted.diagnostics,
        };
        viewStateRef.current = resetViewTransformPreservingPreferences(viewStateRef.current);
        rawDispatch({
          type: 'REPLACE_DOCUMENT',
          payload: committedPayload,
        });
        // The replacement is installed: the baselines its conversion registered are kept, and the document's other assets are
        // reconciled against the document that was published. A failure to settle is reported, never re-entered.
        settle(converted.document);
        // A replacement normally changes document id, whose effect cleanup releases
        // the departing document. A same-id reset does not trigger that cleanup, so
        // retire assets against the replacement record explicitly.
        if (currentState.documentId === nextState.documentId) {
          retireDepartedPresentationBitmaps(presentationScope, nextState.documentId, latestStateRef.current);
        }
        // Clear unbounded text raster cache on document replacement (ADR-0003: bounded cache)
        clearTextRasterCache();
        if (disposalFault) throw disposalFault.error;
        return;
      } finally {
        try {
          // Whatever way out was taken: a document that was never published (the outgoing document's disposal threw first) has its
          // conversion's registrations released, and one that was published but whose settlement was not reached (a throw between
          // the publication and it) is settled here. A settlement that already ran is not run again.
          settle(published ? converted.document : null);
        } finally {
          // A release that waited for the publication is made now, after the document is installed.
          acceptance?.close();
        }
      }
    }
    if (action.type === 'SWITCH_DOCUMENT') {
      const { incoming } = action.payload;
      const parked = parkedDocumentIdsRef.current;
      if (
        liveDisposalRef.current ||
        !isDocumentSlice(incoming) ||
        !parked.has(incoming.documentId) ||
        releasingDocumentIdsRef.current.has(incoming.documentId)
      )
        return;
      // The live document is never in the parked set, so a switch to it is refused by the check above.
      // From the shell nothing departs: the placeholder has no replay to strand and must never be parked.
      const departs = !isWorkspaceShell();
      if (departs && !canPark(currentState)) return;
      // A replay that has not published yet belongs to the departing document; leaving would strand it.
      if (departs && hasPendingHistoryReplayPresentation(currentState.documentId, currentState.documentRevision))
        return;
      // Compute first: a reducer that throws must leave the parked set and the live state exactly as they were.
      const next = reducer(currentState, action);
      if (departs) parked.add(currentState.documentId);
      parked.delete(incoming.documentId);
      latestStateRef.current = next;
      // Transient drafts and the replay anchor belong to the document that left; the caller settles gestures before switching.
      previewLayersRef.current = {};
      replayAnchor.current = null;
      rawDispatch(action);
      return;
    }
    if (action.type === 'CLOSE_LIVE_DOCUMENT') {
      if (!canPark(currentState)) return;
      // Only the last document closes this way. With others parked it leaves by a switch, or by PARK_LIVE_DOCUMENT, and is
      // then released as a parked one.
      if (parkedDocumentIdsRef.current.size > 0) return;
      if (hasPendingHistoryReplayPresentation(currentState.documentId, currentState.documentRevision)) return;
      // The same departure as a replacement that does not retain: the document's assets and presentation caches end with it.
      // Compute first: a reducer that throws must leave the live document's assets undisposed.
      const next = reducer(currentState, action);
      if (liveDisposalRef.current) return;
      enterRelease(phase);
      const disposalFault = disposeDepartingDocument(currentState.documentId);
      latestStateRef.current = next;
      previewLayersRef.current = {};
      replayAnchor.current = null;
      viewStateRef.current = resetViewTransformPreservingPreferences(viewStateRef.current);
      rawDispatch(action);
      clearTextRasterCache();
      if (disposalFault) throw disposalFault.error;
      return;
    }
    if (action.type === 'PARK_LIVE_DOCUMENT') {
      if (!canPark(currentState)) return;
      if (hasPendingHistoryReplayPresentation(currentState.documentId, currentState.documentRevision)) return;
      // Compute first: a reducer that throws must leave the document live and not parked.
      const next = reducer(currentState, action);
      // Parked before React can run the cleanups keyed on the live id, so its assets and presentation caches stay.
      parkedDocumentIdsRef.current.add(currentState.documentId);
      latestStateRef.current = next;
      previewLayersRef.current = {};
      replayAnchor.current = null;
      viewStateRef.current = resetViewTransformPreservingPreferences(viewStateRef.current);
      rawDispatch(action);
      return;
    }
    if (action.type === 'RELEASE_PARKED_DOCUMENT') {
      const { documentId } = action.payload;
      const parked = parkedDocumentIdsRef.current;
      // The live document is never in the parked set, so releasing it is refused here too.
      if (!parked.has(documentId)) return;
      // Mark before invoking callbacks so reentrant switches cannot revive a disposed document.
      const releasing = releasingDocumentIdsRef.current;
      const activeReleases = activeReleasesRef.current;
      if (activeReleases.has(documentId)) throw new Error('Document release is already in progress');
      enterRelease(phase);
      releasing.add(documentId);
      activeReleases.add(documentId);
      const registry = getAssetRegistry();
      const generation = registry.getDocumentGeneration(documentId);
      let releasePresentation = false;
      // The photo's memory charge is returned only after every step below has succeeded, first time.
      registry.holdDocumentReleases(documentId);
      try {
        finishDisposals([
          () => {
            try {
              registry.disposeDocument(documentId);
              releasePresentation = true;
            } catch (error) {
              // If disposal started, the presentation must also be retired.
              releasePresentation = registry.getDocumentGeneration(documentId) !== generation;
              throw error;
            }
          },
          () => {
            if (releasePresentation) presentationScope.releaseDocument(documentId);
          },
        ]);
        // The registry and the presentation scope forget a bitmap before closing it, so a retry after a failure
        // succeeds without closing anything again. It may remove the photo, but proves nothing was freed.
        // A bitmap another document still shows keeps the charge until that owner closes it.
        if (!failedReleasesRef.current.has(documentId)) {
          presentationScope.whenClosed(documentId, () => registry.settleDocumentReleases(documentId));
        }
        parked.delete(documentId);
        releasing.delete(documentId);
        authority.complete(action, latestStateRef.current, true);
      } catch (error) {
        failedReleasesRef.current.add(documentId);
        throw error;
      } finally {
        // A failed release keeps its marker and parked id for a retry.
        activeReleases.delete(documentId);
      }
      return;
    }
    // Unreachable at runtime: the chain above returns for every intercepted
    // kind, and the default at the top of `dispatchAction` returns for the rest.
    // It exists to be a compile-time assertion rather than a comment — if a
    // branch is removed from the chain without removing its name from
    // INTERCEPTED_STORE_ACTION_TYPES, the narrowed `action.type` no longer fits
    // `UninterceptedActionType` and `npm run tsc` fails.
    const _everyInterceptedKindReturns: UninterceptedActionType = action.type;
    void _everyInterceptedKindReturns;
  };
  const dispatchInternalAction = (action: InternalAction) => dispatchAction(action);
  const dispatch: StoreDispatch = (action) => {
    try {
      dispatchAction(action);
    } finally {
      authority.complete(action, latestStateRef.current);
      // PEWORK-1538: whatever replaced or cleared the clipboard, its hold on the old raster goes with it.
      selectionClipboardCharge.retain(latestStateRef.current.selectionClipboard?.bitmap);
    }
  };
  const publishDurableNavigation = (attemptId?: number): Promise<DurableNavigationPresentationOutcome> => {
    const latest = latestStateRef.current;
    // Navigation composes and publishes a presentation of the live document, which a foreground Open owns from its reservation.
    if (!foregroundAdmits() || !authority.idle()) {
      announceForegroundRefusal();
      return Promise.resolve({ status: 'stale', reason: 'stale', cursor: latest.historyIndex });
    }
    if (attemptId !== undefined && !isHistoryReplayPresentationCurrent(attemptId)) {
      return Promise.resolve({ status: 'stale', reason: 'stale', cursor: latest.historyIndex });
    }
    if (latest.durableStatus !== 'current' || !latest.durableDocument) {
      return Promise.resolve({ status: 'legacy-fallback', reason: 'stale', cursor: latest.historyIndex });
    }
    return publishDurableNavigationPresentation(
      latest,
      latest.durableDocument,
      latest.durableDocument.cursor,
      attemptId
    );
  };
  /**
   * Gives back the canvases a command's replay made that nothing holds, for a command that published nothing (a refusal, a throw): the
   * layers of the replay were never installed, and what the Store holds is asked when the command is over and not of the state the
   * replay started from. The accepted layers, the deleted layers and the layers a staged preview draws from keep theirs, as for the
   * hook's navigation with a replay it did not accept. A publication gives nothing back: the layers it installed are the replay's own
   * and hold what the replay made (a raster is in `bitmap` and `tmpCanvas` alike, so a composed layer still holds it in `bitmap`),
   * and what the replay made and a later step displaced the builder has already released. It cannot throw: whatever goes wrong
   * while holders are read is reported quietly and the outcome stays as it was.
   */
  const giveBackReplayScratch = (scratch: { current?: HistoryReplayBuild }) => {
    const built = scratch.current;
    if (!built) return;
    scratch.current = undefined;
    try {
      const { layers, deletedLayers } = latestStateRef.current;
      built.releaseUnheld([
        ...Object.values(layers),
        ...Object.values(deletedLayers ?? {}),
        ...Object.values(previewLayersRef.current).flatMap(({ layer, baseLayer }) =>
          baseLayer ? [layer, baseLayer] : [layer]
        ),
      ]);
    } catch (error) {
      reportQuietly('Unable to give back the canvases a History replay made', error);
    }
  };
  /**
   * The private History command's one publication (PEWORK-1672): the plan's timeline and the presentation of its target as ONE
   * transition, under the page the command holds. Nothing is published unless `operation` is this Store's, ready, and the accepted
   * document is the one the plan was made against, at the start, after the composition and at the commit; what it refuses, it
   * refuses whole, and it gives back everything it took (the conversion's assets, the composed bitmaps, the composition's backing).
   *
   *  - The durable conversion is deferred and settled against what was published, or against nothing.
   *  - A stale or revoked composition ends the command; any other failure of the presentation (a refusal of the compositor, a
   *    layer that would not be renderer-identical, a gated document) publishes the timeline through the legacy layers, with the
   *    reason recorded, as a navigation always did.
   *  - The replay is the Store's own, made from the accepted rows in the step that judged the plan, and the layers the presentation is
   *    laid over are its layers: a navigation replaces the accepted ones (a promotion that landed meanwhile is then retired).
   *  - After the Store has accepted the commit nothing is re-entered: a later fault is reported, and the outcome stays published.
   */
  const runHistoryPlan = async (
    offered: HistoryPlan,
    operation: EditorOperation,
    paint: (layers: LayersRecord, frame: DocumentFrame) => boolean,
    scratch: { current?: HistoryReplayBuild }
  ): Promise<HistoryPlanOutcome> => {
    const refused = (
      reason: Exclude<Extract<HistoryPlanOutcome, { status: 'refused' }>['reason'], 'replay'>
    ): HistoryPlanOutcome => ({ status: 'refused', reason });
    // Read once, before anything is awaited: from here on the caller's objects are not this command's input.
    const plan = sealHistoryPlan(offered);
    if (!plan) return refused('incoherent');
    const judge = (): 'operation' | 'stale' | null => {
      if (!authority.ownsReadyOperation(operation)) return 'operation';
      const latest = latestStateRef.current;
      // An attempt of the provisional navigation that is still pending holds a rollback anchor this command does not carry.
      return isStoreMountedRef.current &&
        !historyReplayAttemptPendingRef.current &&
        latest.documentId === plan.base.documentId &&
        latest.documentRevision === plan.base.documentRevision &&
        latest.branchRevision === plan.base.branchRevision &&
        latest.historyIndex === plan.base.historyIndex &&
        latest.history === plan.base.history
        ? null
        : 'stale';
    };
    // No native work starts, and nothing is asked of the Store, while a release callback runs: the accepting dispatch may have asked
    // from inside its own phase. Wait for the end of the phase, as the old publisher does, and judge after it.
    if (pageView().releaseExecuting()) await releaseEnded();
    const first = judge();
    if (first) return refused(first);
    // The timeline is the Store's own, derived from the accepted rows the plan was just judged against: a row that is not one of
    // them is the plan's defect, before any conversion, whatever the presentation would have fallen back to.
    const timeline = deriveHistoryTimeline(plan.base, plan.request);
    if (!timeline) return refused('incoherent');

    // Memory an earlier command still owes ends this one before it allocates anything: the replay makes private canvases, and so does
    // the drawing after it. Asked here, before the builder, and again before the drawing and where the commit is accepted.
    if (pageView().hasUnsettledMemory()) return refused('memory');
    // The replay is the Store's own, made in the same synchronous step that judged the plan, from the accepted state that step read:
    // the builder the hook's navigation calls, over the rows this Store holds. Nothing a caller could offer enters it.
    const accepted = latestStateRef.current;
    let replayRun: HistoryReplayBuild;
    try {
      replayRun = buildHistoryReplay({
        accepted,
        entries: timeline.entries,
        targetIndex: timeline.cursor,
        // A toggle is a switch of the accepted rows: the replay is compared with them, and refused when it would lose a later edit.
        switched: plan.request.kind === 'toggle',
        dpr: currentDevicePixelRatio(),
      });
    } catch (error) {
      reportQuietly('History replay is unavailable', error);
      return { status: 'refused', reason: 'replay', failure: historyReplayFailure(error) };
    }
    // From here the replay's canvases are the command's to give back, whichever way it ends (see `publishHistoryPlan`).
    scratch.current = replayRun;
    // Asked again where the replay is over and before the conversion, which registers assets of its own: the replay is native work, and
    // what it did (a command it ended, a debt it left) is not for the conversion to find out after it has registered them.
    const afterReplay = judge() ?? (pageView().hasUnsettledMemory() ? 'memory' : null);
    if (afterReplay) return refused(afterReplay);
    const frame = replayRun.updates.documentFrame;
    let settle: ReturnType<typeof conversionSettler> | undefined;
    let built: DurableProjection;
    try {
      const converted = buildDurableDocument(
        { ...accepted, documentFrame: cloneDocumentFrame(frame), totalSize: documentFrameSize(frame) },
        [...timeline.entries],
        timeline.cursor,
        timeline.branchRevision,
        true
      );
      settle = conversionSettler(converted);
      built = appendBoundaryDiagnostics(converted, []);
    } catch (error) {
      settle?.(null);
      reportQuietly('Unable to convert the plan of a History command', error);
      return refused('conversion');
    }

    let published = false;
    let composite: Awaited<ReturnType<typeof composeDurableDocument>> | undefined;
    let detached: ReturnType<NonNullable<typeof composite>['takeLayers']> | undefined;
    try {
      const replayPayload: HistoryPlanCommit['payload']['replay'] = {
        updates: replayRun.updates,
        timeline,
        durableDocument: built.document,
        durableStatus: built.status,
        durableDiagnostics: built.diagnostics,
      };
      let presentation: HistoryPlanCommit['payload']['presentation'] = null;
      let holdings: HistoryPlanContext['holdings'] = [];
      const projected = projectPublishedTimeline(accepted, replayPayload);
      const document = projected.durableDocument;
      if (projected.durableStatus === 'current' && document) {
        const cursor = document.cursor;
        const replay = replayDurableAtCursor(document, cursor);
        const gateReason = durablePresentationGateReason(projected.history, projected.historyIndex);
        if (gateReason) {
          presentation = { record: { status: 'legacy-fallback', cursor, reason: gateReason }, projection: null };
        } else if (Object.values(replay.layers).some(({ snapshot }) => snapshot.source.kind === 'legacy-tool')) {
          presentation = {
            record: { status: 'legacy-fallback', cursor, reason: 'unsupported-source' },
            projection: null,
          };
        } else {
          const registry = getAssetRegistry();
          let failure: { reason: DurablePresentationReason; detail: string } | null = null;
          try {
            composite = await composeDurableDocument(replay, {
              documentId: projected.documentId,
              // Read after the conversion, which registers its own baseline.
              baselineAssetGeneration: registry.getDocumentGeneration(projected.documentId),
              operationSetRevision: document.durableRevision,
              assetRegistry: registry,
              memoryLedger: getWorkspaceLedger(),
              operationOwner: operation.owner,
            });
            const afterComposition = judge();
            if (afterComposition) return refused(afterComposition);
            detached = composite.takeLayers();
            // Over the replay's own layers: a navigation replaces the accepted ones, and what landed meanwhile (a promotion) is then
            // retired with the departed bitmaps, as for every navigation.
            const layers = replayRun.updates.layers;
            const nextLayers = presentComposedLayers(replay, layers, detached.layers);
            assertPresentationOnly(layers, nextLayers);
            holdings = Object.values(detached.layers).flatMap(({ bitmap, lease }) =>
              bitmap && lease ? [{ bitmap, release: lease.release }] : []
            );
            presentation = {
              record: { status: 'durable', cursor, reason: null },
              projection: projectDurableRender(replay, { status: 'durable', materializedLayers: detached.layers }),
              runtimeLayers: nextLayers,
            };
          } catch (error) {
            // The compositor gives its work up with an AbortError as soon as the page can no longer take it: the command ended, a
            // promotion left physical debt, the document's asset generation moved. That ends the command; it is not a failure of the
            // presentation to fall back from. What it refuses for is said as the old publisher said it: the command, else the debt.
            if (error instanceof DOMException && error.name === 'AbortError') {
              return refused(judge() ?? (pageView().hasUnsettledMemory() ? 'memory' : 'stale'));
            }
            failure = {
              reason: error instanceof DurableCompositionRefusal ? error.code : 'materialization-refused',
              detail: error instanceof Error ? error.message : String(error),
            };
          }
          if (failure) {
            try {
              detached?.release();
            } catch (cleanupError) {
              reportQuietly('Unable to release refused durable presentation layers', cleanupError);
            }
            detached = undefined;
            holdings = [];
            presentation = {
              record: { status: 'legacy-fallback', cursor, reason: failure.reason, detail: failure.detail },
              projection: null,
            };
          }
        }
      }

      // Whichever way the presentation came about (a failed composition included), what is committed is judged against the state
      // as it is now: the reduction lays the plan over the latest state, and a plan for an older one must not overwrite it.
      const beforeCommit = judge();
      if (beforeCommit) return refused(beforeCommit);
      const action: HistoryPlanCommit = {
        type: 'COMMIT_HISTORY_PLAN',
        payload: { replay: replayPayload, presentation },
      };
      const context: HistoryPlanContext = { holdings, operation, paint, refusal: null };
      historyPlans.contexts.set(action, context);
      if (!submitOwnWrite(operation, action)) return refused('operation');
      let dispatchFault: { error: unknown } | undefined;
      try {
        dispatchInternalAction(action);
      } catch (error) {
        dispatchFault = { error };
      }
      // Decided on what the Store accepted, and before anything is reported: what was composed belongs to the accepted state from
      // the moment it took the action, so no report, however it ends, may leave it to the cleanup below. A fault after the Store
      // accepted is reported, never a reason to undo or to publish again.
      const taken = historyPlans.accepted.has(action);
      if (taken) {
        published = true;
        detached = undefined;
        if (dispatchFault) reportQuietly('A History plan was published and a later step failed', dispatchFault.error);
      } else {
        if (dispatchFault) {
          reportQuietly('Unable to publish the plan of a History command', dispatchFault.error);
          return refused('stale');
        }
        return refused(context.refusal ?? 'stale');
      }
      // Reported once the replay is accepted, as the hook does: skipping a malformed entry is right, and doing it silently is a user
      // edit that vanished unnoticed.
      for (const diagnostic of replayRun.diagnostics) {
        reportQuietly(`History replay skipped an entry (${diagnostic.code})`, diagnostic.error);
      }
      return { status: 'published', presentation: presentation?.record.status === 'durable' ? 'durable' : 'legacy' };
    } catch (error) {
      reportQuietly('Unable to publish the plan of a History command', error);
      return refused('conversion');
    } finally {
      // Each cleanup is its own: one that throws, and a report of it that throws, leaves the others to run.
      try {
        if (!published) detached?.release();
      } catch (cleanupError) {
        reportQuietly('Unable to release refused durable presentation layers', cleanupError);
      }
      try {
        whileReleasing(() => composite?.release());
      } catch (cleanupError) {
        reportQuietly('Unable to retire durable composition backing', cleanupError);
      }
      settle?.(published ? built.document : null);
    }
  };
  const publishHistoryPlan = async (
    plan: HistoryPlan,
    operation: EditorOperation,
    paint: (layers: LayersRecord, frame: DocumentFrame) => boolean
  ): Promise<HistoryPlanOutcome> => {
    // One command is one offer: the owner is asked first, so an operation that is not this Store's (or not ready) is refused without
    // being marked, and then the operation is marked before anything runs. A second offer on it, while the first is in flight or
    // after it came to anything (a publication, a refusal, a debt, a throw), is refused before any producer starts: the intent a
    // refusal ended is never resumed under the old owner, and the next command has its own operation.
    if (!authority.ownsReadyOperation(operation) || historyPlans.attempted.has(operation)) {
      return { status: 'refused', reason: 'operation' };
    }
    historyPlans.attempted.add(operation);
    const scratch: { current?: HistoryReplayBuild } = {};
    let published = false;
    try {
      const outcome = await runHistoryPlan(plan, operation, paint, scratch);
      published = outcome.status === 'published';
      return outcome;
    } finally {
      // After every exit that published nothing, a throw included, and after the command's own cleanups.
      if (!published) giveBackReplayScratch(scratch);
    }
  };
  const beginHistoryReplayPresentation = (documentId: string, documentRevision: number): number => {
    // A foreground Open owns the document from its reservation: a replay attempt is a mutation of the presentation, and a number
    // taken meanwhile would not delegate the owner's. Refused without any effect; 0 names no attempt.
    // Nor while this Store's own topology command (or another Store's on the page) holds the page: a number taken then would defeat
    // the command already admitted (PEMSG-8111).
    // Nor from a release of an accepted transition, whose replay the Store has just refused.
    // Nor while a semantic command holds the page: its own publication would end stale under an attempt that holds a rollback anchor.
    if (!foregroundAdmits() || !authority.idle() || isReleasingBackings() || pageView().operationHeld()) return 0;
    historyReplayAttemptRef.current += 1;
    historyReplayAttemptPendingRef.current = true;
    historyReplayAttemptDocumentIdRef.current = documentId;
    historyReplayAttemptDocumentRevisionRef.current = documentRevision;
    return historyReplayAttemptRef.current;
  };
  const finalizeHistoryReplayPresentation = (token: HistoryReplayPresentationToken): boolean => {
    const latest = latestStateRef.current;
    if (token.attemptId !== historyReplayAttemptRef.current || !historyReplayAttemptPendingRef.current) return false;
    if (
      latest.documentId !== token.documentId ||
      latest.documentRevision !== token.documentRevision ||
      historyReplayAttemptDocumentIdRef.current !== token.documentId ||
      historyReplayAttemptDocumentRevisionRef.current !== token.documentRevision ||
      latest.branchRevision !== token.branchRevision ||
      latest.historyIndex !== token.historyIndex
    ) {
      return false;
    }
    replayAnchor.current = null;
    historyReplayAttemptPendingRef.current = false;
    historyReplayAttemptDocumentIdRef.current = null;
    historyReplayAttemptDocumentRevisionRef.current = null;
    whileReleasing(() => retireDepartedPresentationBitmaps(presentationScope, latest.documentId, latest));
    return true;
  };
  const publishRuntimePresentation = (layers: LayersRecord) =>
    dispatchInternalAction({ type: 'PUBLISH_RUNTIME_PRESENTATION', payload: { layers } });
  const adoptLayerBitmaps = (bitmaps: readonly BitmapSource[], lease?: BitmapLease) =>
    dispatchInternalAction({ type: 'ADOPT_LAYER_BITMAPS', payload: { bitmaps, lease } });
  const promoteLayerPresentation = (request: LayerPresentationRequest | readonly LayerPresentationRequest[]) => {
    const requests = (Array.isArray(request) ? request : [request as LayerPresentationRequest]).filter(
      (candidate) => candidate.canvas
    );
    if (!requests.length) return;
    // One scope owns every in-flight materialization and the store receives one
    // publication for the whole batch, so a commit that dirties several layers
    // costs a single store transition.
    presentationScope.deliverBatch(
      // Each materialization settles on its own so one failure cannot drop the
      // bitmaps the other requests already produced.
      Promise.all(
        requests.map((candidate) =>
          materializePresentationBitmap(candidate.canvas).catch((error) => {
            console.error('Unable to materialize a layer presentation cache', error);
            return undefined;
          })
        )
      ),
      (bitmaps) => {
        const promotions = requests
          .map((candidate, index) => {
            const bitmap = bitmaps[index];
            return bitmap ? { ...candidate, bitmap } : undefined;
          })
          .filter((promotion): promotion is LayerPresentationPromotion => promotion !== undefined);
        if (!promotions.length) return;
        dispatch({ type: 'PROMOTE_LAYER_PRESENTATIONS', payload: { promotions } });
      }
    );
  };
  useEffect(
    () => () => {
      // The registry tombstones disposed document IDs, so this cleanup safely
      // backs up synchronous dispatch disposal and React development probes.
      if (isStillOpen(storeState.documentId)) return;
      whileReleasing(() => getAssetRegistry().disposeDocument(storeState.documentId));
    },
    [storeState.documentId, isStillOpen, whileReleasing]
  );
  useLayoutEffect(() => {
    drainQueuedAppendRef.current = drainQueuedAppend;
  });
  useLayoutEffect(() => {
    isStoreMountedRef.current = true;
    authority.mount(getCurrentState);
    const stopIdle = pageView().watchIdle(authority, () => drainQueuedAppendRef.current());
    selectionClipboardCharge.open();
    return () => {
      isStoreMountedRef.current = false;
      stopIdle();
      queuedAppendRef.current = null;
      authority.unmount();
      selectionClipboardCharge.close();
    };
  }, [selectionClipboardCharge, authority, getCurrentState]);
  const store = {
    ...storeState,
    // Consumers that cross an async boundary can check freshness against the
    // dispatcher's synchronous state, before React publishes the next render.
    replayAnchor,
    censusPresentationHoldings: () => presentationScope.censusHoldings(),
    selectionClipboardCharge,
    getCurrentState,
    isStoreMounted: () => isStoreMountedRef.current,
    isReleasingBackings,
    isWorkspaceShell,
    canvasRef,
    toolOverlayRef,
    rectOverlayRef,
    selectionAntsOverlayRef,
    containerRef,
    currentArgs: currentArgsRef,
    currentArgsForCommit: currentArgsForCommitRef,
    transientToolPreview: transientToolPreviewRef,
    clearPreviewLayers,
    promoteLayerPresentation,
    publishRuntimePresentation,
    adoptLayerBitmaps,
    ownsReadyOperation: authority.ownsReadyOperation,
    publishHistoryPlan,
    publishDurableNavigationPresentation: publishDurableNavigation,
    beginHistoryReplayPresentation,
    isHistoryReplayPresentationCurrent,
    hasPendingHistoryReplayPresentation,
    cancelHistoryReplayPresentation,
    finalizeHistoryReplayPresentation,
    previewLayers: previewLayersRef,
    viewStateRef,
    viewState: viewStateRef.current,
    setViewState,
  };

  return (
    <AuthorityContext.Provider value={authority}>
      <StoreContext.Provider value={[store, dispatch]}>{children}</StoreContext.Provider>
    </AuthorityContext.Provider>
  );
}

export const useStore = (): StoreContextValue => {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error('useStore must be used within StoreProvider');
  return ctx;
};

export const useOptionalStore = (): StoreContextValue | null => useContext(StoreContext) ?? null;

/** Only this mounted semantic provider receives the actual Store's capability issuer. It is not exposed by useStore. */
export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const authority = useContext(AuthorityContext);
  if (!authority) throw new Error('WorkspaceProvider must be used within StoreProvider');
  return <WorkspaceProviderWithAuthority authority={authority}>{children}</WorkspaceProviderWithAuthority>;
}
