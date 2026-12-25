import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { cloneDeep, isEqual } from 'lodash-es';
import {
  dropSamplingAnchors,
  keepSamplingAnchorChange,
  moveSamplingAnchors,
  pruneSamplingAnchors,
  resampleKey,
  type ParkedSamplingAnchors,
} from './sampling-anchors.ts';
import { useOptionalWorkspace } from './WorkspaceContext.tsx';
import { lastSavedSettings, savedDrawPerPen } from '../tools/settings.ts';
import { clearTextDraftArgs } from '../tools/text.ts';
import { isFigureType, normalizeFigure } from '../tools/shape.ts';
import type { ToolName, ToolArgs, ToolArgsFor, ToolPatch } from './tool-types.ts';
import type { DocumentFrame } from './document-frame.ts';
import { saveDocumentBackedToolSettings, saveLastSettings } from '../util/settings.ts';
import { useStore } from './StoreContext.tsx';
import { setRefValue } from '../util/ref.ts';
import { SetToolArgsContext } from './set-tool-args.ts';
import { replayDurableDocument } from './durable-replay.ts';
import type { DurableDocument } from './history-model.ts';
import { editableDurableSourceKind } from './history-adapter.ts';
import { hasPendingText } from '../util/typeGuards.ts';
import { isDocumentGestureOpen } from '../hooks/document-gesture.ts';

export interface CurrentToolContextState {
  toolArgs: ToolArgs;
  setToolArgs: (
    args: ToolArgs,
    options?: {
      persistSettings?: boolean;
      isDocumentBacked?: boolean;
      documentBackedLayerId?: string;
      transientPreview?: boolean;
    }
  ) => void;
  textEditFocusRequest: TextEditFocusRequest | null;
  requestTextEditFocus: (target: TextEditFocusTarget) => void;
  consumeTextEditFocusRequest: (id: number) => void;
  isDocumentBacked: boolean;
  /** Monotonic version of provider hydration, distinct from local toolbar publications. */
  toolArgsSourceRevision: number;
  getToolArgs: <TName extends ToolName>(toolName: TName) => ToolArgsFor<TName> | null;
  getToolArgsForCommit: <TName extends ToolName>(toolName: TName) => ToolArgsFor<TName> | null;
  patchToolArgs: <TName extends ToolName>(toolName: TName, patch: ToolPatch<TName>) => void;
}

export type TextEditFocusTarget =
  { kind: 'select-all'; layerId: string } | { kind: 'point'; layerId: string; clientX: number; clientY: number };

export interface TextEditFocusRequest {
  id: number;
  target: TextEditFocusTarget;
}

const CurrentToolContext = createContext<CurrentToolContextState | undefined>(undefined);

/**
 * `lastSavedSettings` is mutable and may still hold a legacy `circle`/`square`
 * figure from an older build. Coerce on the way out so no caller ever renders
 * or commits a figure that the narrowed union no longer accepts.
 */
const normalizeToolArgs = <TName extends ToolName>(args: ToolArgsFor<TName>): ToolArgsFor<TName> => {
  if (!('figure' in args)) return args;
  const figure = (args as { figure: unknown }).figure;
  if (isFigureType(figure)) return args;
  return { ...args, figure: normalizeFigure(figure) } as ToolArgsFor<TName>;
};

function cloneSavedToolArgs<TName extends ToolName>(toolName: TName): ToolArgsFor<TName> {
  const saved = cloneDeep(lastSavedSettings[toolName]) as ToolArgsFor<TName>;
  if (toolName === 'draw') {
    const drawArgs = saved as ToolArgsFor<'draw'>;
    Object.assign(drawArgs, cloneDeep(savedDrawPerPen[drawArgs.penType]));
  }
  return normalizeToolArgs(saved);
}

export function durableToolArgsForNavigation(
  document: DurableDocument | null | undefined,
  activeLayerId: string | null,
  toolName: ToolName
): ToolArgs | null {
  if (!document || !activeLayerId || !editableDurableSourceKind(toolName)) return null;
  const source = replayDurableDocument(document).layers[activeLayerId]?.snapshot.source;
  if (!source || (source.kind !== 'text' && source.kind !== 'vector')) return null;
  if (source.toolName !== toolName || source.args.toolName !== toolName) return null;

  const args = cloneDeep(source.args) as Record<string, unknown>;
  if (source.kind === 'text') {
    const { text, rect, kind, angle, placeholderUntouched, editingLayerId, ...persisted } = args;
    // Keep an empty draft shape so Text.tsx cannot reopen a committed edit. The
    // committed text and layer-local rect are deliberately never rehydrated.
    // The source keeps its own rotation; selecting it is not an edit session and must not rotate
    // the next new draft. Explicit edit-entry handlers publish args from textLayerEditTarget.
    void text;
    void rect;
    void kind;
    void angle;
    void placeholderUntouched;
    void editingLayerId;
    return normalizeToolArgs(clearTextDraftArgs(persisted) as ToolArgs);
  }

  const { start, end, ...persisted } = args;
  void start;
  void end;
  return normalizeToolArgs(persisted as ToolArgs);
}

type ToolState = {
  toolName: ToolName;
  args: ToolArgs;
  isDocumentBacked: boolean;
  documentBackedLayerId: string | null;
  documentBackedDocumentId: string | null;
  toolArgsSourceRevision: number;
};

type DocumentBackedSourceSnapshot = {
  documentId: string;
  layerId: string;
  toolName: ToolName;
  args: ToolArgs;
};

type NavigationHydrationSnapshot = {
  documentId: string;
  layerId: string | null;
  toolName: ToolName;
  args: ToolArgs | null;
  documentFrame: DocumentFrame | null;
};

function isPaintToolName(toolName: ToolName): boolean {
  return toolName === 'draw' || toolName === 'brush' || toolName === 'pencil';
}

/** Retained paint source args include one stroke's path and selection capture, not toolbar state. */
function withoutPaintGestureState(args: ToolArgs): ToolArgs {
  if (!isPaintToolName(args.toolName)) return args;
  const settings = { ...args } as unknown as Record<string, unknown>;
  delete settings.points;
  delete settings.pointTimes;
  delete settings.selection;
  return settings as unknown as ToolArgs;
}

function matchesDocumentBackedLayer(
  state: ToolState,
  toolName: ToolName,
  activeLayerId: string | null,
  documentId: string
): boolean {
  return (
    state.toolName === toolName &&
    state.isDocumentBacked &&
    state.documentBackedLayerId !== null &&
    state.documentBackedLayerId === activeLayerId &&
    state.documentBackedDocumentId === documentId
  );
}

/* this provider is meant for fast updates. keep it away from Main component */
export const CurrentToolProvider = ({ children }: { children: React.ReactNode }) => {
  const [
    {
      currentArgs: currentArgsRef,
      currentArgsForCommit: currentArgsForCommitRef,
      transientToolPreview: transientToolPreviewRef,
      toolName,
      activeLayerId,
      documentId,
      documentRevision,
      documentFrame,
      layers,
      durableDocument,
      durableStatus,
      previewLayers,
      history,
      historyIndex,
    },
  ] = useStore();
  const [toolState, setToolState] = useState<ToolState>(() => ({
    toolName,
    args: cloneSavedToolArgs(toolName),
    isDocumentBacked: false,
    documentBackedLayerId: null,
    documentBackedDocumentId: null,
    toolArgsSourceRevision: 0,
  }));
  const toolStateRef = useRef(toolState);
  const [textEditFocusRequest, setTextEditFocusRequest] = useState<TextEditFocusRequest | null>(null);
  const textEditFocusRequestId = useRef(0);
  const documentScopeRef = useRef({ documentId, documentRevision });
  const documentBackedSourceRef = useRef<DocumentBackedSourceSnapshot | null>(null);
  const parkedSamplingAnchorsRef = useRef<ParkedSamplingAnchors>(new Map());
  const resample = useMemo(() => resampleKey(history, historyIndex), [history, historyIndex]);
  const resampleRef = useRef({ documentId, documentRevision, key: resample });
  const navigationHydrationRef = useRef<NavigationHydrationSnapshot | null>(null);
  const navigationToolArgsCacheRef = useRef<{
    documentId: string;
    documentRevision: number;
    durableDocument: typeof durableDocument;
    durableStatus: typeof durableStatus;
    values: Map<string, ToolArgs | null>;
  } | null>(null);

  const savedArgsForTool = useMemo(() => cloneSavedToolArgs(toolName), [toolName]);
  const toolArgs = toolState.toolName === toolName ? toolState.args : savedArgsForTool;
  const getNavigationToolArgs = useCallback(
    (layerId: string | null, targetToolName: ToolName) => {
      let cache = navigationToolArgsCacheRef.current;
      if (
        !cache ||
        cache.documentId !== documentId ||
        cache.documentRevision !== documentRevision ||
        cache.durableDocument !== durableDocument ||
        cache.durableStatus !== durableStatus
      ) {
        cache = {
          documentId,
          documentRevision,
          durableDocument,
          durableStatus,
          values: new Map(),
        };
        navigationToolArgsCacheRef.current = cache;
      }

      const key = JSON.stringify([layerId, targetToolName]);
      if (!cache.values.has(key)) {
        cache.values.set(
          key,
          durableStatus === 'current' ? durableToolArgsForNavigation(durableDocument, layerId, targetToolName) : null
        );
      }
      return cache.values.get(key) ?? null;
    },
    [documentId, documentRevision, durableDocument, durableStatus]
  );

  useEffect(() => {
    setRefValue(currentArgsRef, toolArgs);
    if (!transientToolPreviewRef.current) setRefValue(currentArgsForCommitRef, toolArgs);
  }, [toolArgs, currentArgsRef, currentArgsForCommitRef, transientToolPreviewRef]);

  const _setToolArgs = useCallback(
    (
      args: ToolArgs,
      options?: {
        persistSettings?: boolean;
        isDocumentBacked?: boolean;
        documentBackedLayerId?: string;
        transientPreview?: boolean;
      }
    ) => {
      const normalizedArgs = normalizeToolArgs(args);
      const nextArgs =
        options?.isDocumentBacked === true && options.documentBackedLayerId && isPaintToolName(normalizedArgs.toolName)
          ? withoutPaintGestureState(normalizedArgs)
          : normalizedArgs;
      // Tool commits can happen before React publishes the next state. Keep
      // the imperative dirty-tool reader in the same state transition.
      setRefValue(currentArgsRef, nextArgs);
      transientToolPreviewRef.current = options?.transientPreview === true;
      if (!transientToolPreviewRef.current) setRefValue(currentArgsForCommitRef, nextArgs);
      const previousState = toolStateRef.current;
      if (options?.isDocumentBacked === true && options.documentBackedLayerId) {
        // Explicit layer selection establishes the source snapshot even when its
        // source kind is intentionally not navigable (Paint). The Paint fallback
        // snapshot lets the passive effect distinguish "no editable source" from
        // "no source has ever been recorded".
        const sourceArgs = getNavigationToolArgs(options.documentBackedLayerId, nextArgs.toolName);
        documentBackedSourceRef.current = {
          documentId,
          layerId: options.documentBackedLayerId,
          toolName: nextArgs.toolName,
          args: sourceArgs ?? nextArgs,
        };
      } else if (options?.isDocumentBacked === false) {
        documentBackedSourceRef.current = null;
      }
      const sameTool = previousState.toolName === nextArgs.toolName;
      const isDocumentBacked = options?.isDocumentBacked ?? (sameTool && previousState.isDocumentBacked);
      if (options?.persistSettings === true) {
        saveLastSettings(nextArgs);
      } else if (options?.persistSettings !== false && nextArgs.toolName !== 'text') {
        // Text snapshots include live draft content and transient font previews.
        // Its actual preferences are saved explicitly by the Text toolbar, so a
        // default publication must never promote the complete snapshot to defaults.
        if (!isDocumentBacked) saveLastSettings(nextArgs);
        else if (sameTool && previousState.isDocumentBacked) {
          // Existing layers can supply style fields for any tool. Persist only the
          // option fields the user changed, preserving other global defaults.
          saveDocumentBackedToolSettings(previousState.args, nextArgs);
          keepSamplingAnchorChange(previousState.args, nextArgs);
        }
      }
      const previousLayerId =
        sameTool && previousState.documentBackedDocumentId === documentId ? previousState.documentBackedLayerId : null;
      const nextState = {
        toolName: nextArgs.toolName,
        args: nextArgs,
        isDocumentBacked,
        documentBackedLayerId: isDocumentBacked ? (options?.documentBackedLayerId ?? previousLayerId) : null,
        documentBackedDocumentId: isDocumentBacked ? documentId : null,
        toolArgsSourceRevision: previousState.toolArgsSourceRevision,
      };
      toolStateRef.current = nextState;
      setToolState(nextState);
    },
    [currentArgsRef, currentArgsForCommitRef, transientToolPreviewRef, documentId, getNavigationToolArgs]
  );

  const hydrateToolArgs = useCallback(
    (args: ToolArgs, isDocumentBacked: boolean, sourceLayerId: string | null = null) => {
      const nextArgs = normalizeToolArgs(args);
      setRefValue(currentArgsRef, nextArgs);
      setRefValue(currentArgsForCommitRef, nextArgs);
      transientToolPreviewRef.current = false;
      documentBackedSourceRef.current =
        isDocumentBacked && sourceLayerId
          ? {
              documentId,
              layerId: sourceLayerId,
              toolName: nextArgs.toolName,
              args: cloneDeep(nextArgs),
            }
          : null;
      const nextState = {
        toolName: nextArgs.toolName,
        args: nextArgs,
        isDocumentBacked,
        documentBackedLayerId: isDocumentBacked ? sourceLayerId : null,
        documentBackedDocumentId: isDocumentBacked ? documentId : null,
        toolArgsSourceRevision: toolStateRef.current.toolArgsSourceRevision + 1,
      };
      toolStateRef.current = nextState;
      setToolState(nextState);
    },
    [currentArgsRef, currentArgsForCommitRef, transientToolPreviewRef, documentId]
  );

  // Anchors are kept for photos that can be switched back to. A closed or replaced one is dropped when the registry
  // says so. Without a workspace there is nothing to ask, and they stay as they are.
  const workspaceOwner = useOptionalWorkspace();
  const forgetClosedAnchors = useCallback(() => {
    if (!workspaceOwner) return;
    const { sessions } = workspaceOwner.workspace.getSnapshot();
    const open = new Set(sessions.map(({ data }) => data.documentId));
    pruneSamplingAnchors(parkedSamplingAnchorsRef.current, open);
  }, [workspaceOwner]);
  // A layout effect, so the listener is in place before the workspace provider records a replaced document.
  useLayoutEffect(
    () => workspaceOwner?.workspace.subscribe(forgetClosedAnchors),
    [workspaceOwner, forgetClosedAnchors]
  );

  useLayoutEffect(() => {
    const previous = documentScopeRef.current;
    documentScopeRef.current = { documentId, documentRevision };
    const documentWasReplaced = previous.documentId !== documentId || previous.documentRevision !== documentRevision;
    if (!documentWasReplaced) return;
    // Before the saved settings are read back below.
    moveSamplingAnchors(parkedSamplingAnchorsRef.current, previous.documentId, documentId);
    forgetClosedAnchors();
    const hydrated = getNavigationToolArgs(activeLayerId, toolName);

    // A replacement may reuse both its document and selected-layer IDs. Its revision
    // still marks a new editing scope, so outgoing drafts and focus requests must reset.
    setTextEditFocusRequest(null);
    navigationHydrationRef.current = {
      documentId,
      layerId: activeLayerId,
      toolName,
      args: hydrated ? cloneDeep(hydrated) : null,
      documentFrame,
    };
    hydrateToolArgs(
      hydrated ?? cloneSavedToolArgs(toolName),
      hydrated !== null,
      hydrated !== null ? activeLayerId : null
    );
  }, [
    forgetClosedAnchors,
    activeLayerId,
    documentId,
    documentFrame,
    documentRevision,
    durableStatus,
    hydrateToolArgs,
    getNavigationToolArgs,
    toolName,
  ]);

  useLayoutEffect(() => {
    const previous = resampleRef.current;
    resampleRef.current = { documentId, documentRevision, key: resample };
    // Another document brings its own anchors; only a resample of this one invalidates them.
    if (previous.documentId !== documentId || previous.documentRevision !== documentRevision) return;
    if (previous.key === resample) return;
    dropSamplingAnchors();
    const args = toolStateRef.current.args;
    if (args.toolName === 'clone-stamp' || args.toolName === 'healing-brush') {
      _setToolArgs({ ...args, source: null, alignedOffset: null });
    }
  }, [_setToolArgs, documentId, documentRevision, resample]);

  const requestTextEditFocus = useCallback((target: TextEditFocusTarget) => {
    const id = ++textEditFocusRequestId.current;
    setTextEditFocusRequest({ id, target });
  }, []);

  const consumeTextEditFocusRequest = useCallback((id: number) => {
    setTextEditFocusRequest((request) => (request?.id === id ? null : request));
  }, []);

  useEffect(() => {
    if (Object.keys(previewLayers.current).length > 0) return;
    if (hasPendingText(currentArgsRef.current) || isDocumentGestureOpen()) return;
    const hydrated = getNavigationToolArgs(activeLayerId, toolName);
    const sameDocumentBackedLayer = matchesDocumentBackedLayer(
      toolStateRef.current,
      toolName,
      activeLayerId,
      documentId
    );
    if (sameDocumentBackedLayer) {
      const previousSource = documentBackedSourceRef.current;
      const sourceUnchanged =
        previousSource?.documentId === documentId &&
        previousSource.layerId === activeLayerId &&
        previousSource.toolName === toolName &&
        isEqual(previousSource.args, hydrated);
      const selectedLayerSource = activeLayerId ? layers[activeLayerId]?.source : null;
      const paintSourceUnchanged =
        isPaintToolName(toolName) &&
        previousSource?.documentId === documentId &&
        previousSource.layerId === activeLayerId &&
        previousSource.toolName === toolName &&
        selectedLayerSource?.kind === 'tool' &&
        selectedLayerSource.args.toolName === toolName &&
        isEqual(previousSource.args, withoutPaintGestureState(selectedLayerSource.args));
      if (durableStatus !== 'current') return;
      if (sourceUnchanged || paintSourceUnchanged) {
        navigationHydrationRef.current = {
          documentId,
          layerId: activeLayerId,
          toolName,
          args: hydrated ? cloneDeep(hydrated) : null,
          documentFrame,
        };
        return;
      }
    }
    const previousHydration = navigationHydrationRef.current;
    const sourceUnchanged =
      previousHydration?.documentId === documentId &&
      previousHydration.layerId === activeLayerId &&
      previousHydration.toolName === toolName &&
      isEqual(previousHydration.args, hydrated) &&
      (toolName !== 'crop' || isEqual(previousHydration.documentFrame, documentFrame));
    if (sourceUnchanged && !sameDocumentBackedLayer) return;
    navigationHydrationRef.current = {
      documentId,
      layerId: activeLayerId,
      toolName,
      args: hydrated ? cloneDeep(hydrated) : null,
      documentFrame,
    };
    hydrateToolArgs(
      hydrated ?? cloneSavedToolArgs(toolName),
      hydrated !== null,
      hydrated !== null ? activeLayerId : null
    );
  }, [
    activeLayerId,
    currentArgsRef,
    documentId,
    documentFrame,
    durableDocument,
    durableStatus,
    hydrateToolArgs,
    getNavigationToolArgs,
    layers,
    previewLayers,
    toolArgs,
    toolName,
  ]);

  const getToolArgs = useCallback(
    <TName extends ToolName>(name: TName): ToolArgsFor<TName> | null => {
      return toolArgs.toolName === name ? (toolArgs as ToolArgsFor<TName>) : null;
    },
    [toolArgs]
  );

  const getToolArgsForCommit = useCallback(
    <TName extends ToolName>(name: TName): ToolArgsFor<TName> | null => {
      const committedArgs = currentArgsForCommitRef.current;
      if (committedArgs?.toolName === name) return committedArgs as ToolArgsFor<TName>;
      const state = toolStateRef.current;
      return state.toolName === name ? (state.args as ToolArgsFor<TName>) : null;
    },
    [currentArgsForCommitRef]
  );

  const patchToolArgs = useCallback(
    <TName extends ToolName>(name: TName, patch: ToolPatch<TName>) => {
      // The latest args, not this render's: a slider publishes a frame later through the closure it was made with,
      // which would put back whatever was written in between, such as an Alt-clicked sample source.
      const latest = toolStateRef.current;
      const base = latest.toolName === name ? (latest.args as ToolArgsFor<TName>) : cloneSavedToolArgs(name);
      _setToolArgs({ ...base, ...patch, toolName: name } as ToolArgsFor<TName>);
    },
    [_setToolArgs]
  );

  const value = useMemo(
    () => ({
      toolArgs,
      setToolArgs: _setToolArgs,
      textEditFocusRequest,
      requestTextEditFocus,
      consumeTextEditFocusRequest,
      isDocumentBacked: toolState.isDocumentBacked,
      toolArgsSourceRevision: toolState.toolArgsSourceRevision,
      getToolArgs,
      getToolArgsForCommit,
      patchToolArgs,
    }),
    [
      _setToolArgs,
      consumeTextEditFocusRequest,
      getToolArgs,
      getToolArgsForCommit,
      patchToolArgs,
      requestTextEditFocus,
      textEditFocusRequest,
      toolArgs,
      toolState.isDocumentBacked,
      toolState.toolArgsSourceRevision,
    ]
  );

  return (
    <SetToolArgsContext.Provider value={_setToolArgs}>
      <CurrentToolContext.Provider value={value}>{children}</CurrentToolContext.Provider>
    </SetToolArgsContext.Provider>
  );
};

export const useCurrentTool = (): CurrentToolContextState => {
  const ctx = useContext(CurrentToolContext);
  if (!ctx) {
    throw new Error('useCurrentTool must be used within a CurrentToolProvider');
  }
  return ctx;
};
