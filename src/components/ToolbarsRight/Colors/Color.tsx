import React, { useEffect, useLayoutEffect, useRef } from 'react';
import { type ColorsToolArgs } from '../../../tools/colors.ts';
import { defaultSettings } from '../../../tools/settings.ts';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useCurrentTool } from '../../../contexts/useCurrentTool.tsx';
import { useStore } from '../../../contexts/StoreContext.tsx';
import { SECONDARY_BUTTON } from '../buttonStyles.ts';

const Color: React.FC<{}> = () => {
  const { tempUpdateLayer, cancelLayerPreview, mergeAllLayers } = useLayers();
  const { toolArgs, setToolArgs } = useCurrentTool();
  const [{ activeLayerId, documentId, previewLayers }] = useStore();

  const args = toolArgs as ColorsToolArgs;
  // A queued value belongs to the document and layer the slider was moved on. The preview write addresses whatever is
  // active when it runs, so a value queued for another target is dropped rather than published there.
  const target = JSON.stringify([documentId, activeLayerId]);
  const targetRef = useRef(target);
  useLayoutEffect(() => {
    targetRef.current = target;
  }, [target]);
  const pendingUpdateRef = useRef<{ args: ColorsToolArgs; target: string } | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const mergePendingRef = useRef(false);

  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, []);

  /**
   * `pendingUpdateRef.current` is the base for the next change, not the render-time
   * `args`. Two sliders that move inside one animation frame are both built from
   * the same render closure, so the second would carry the new second value over
   * the stale first one and silently drop the first edit; merging onto the pending
   * value makes each change inherit the one before it. `args` is the right base
   * only for the first change of a frame, which is exactly when the pending value
   * has already been cleared — by this callback on publish, and by
   * `discardAdjustment()` on reset, so the ref holds the unpublished edits and
   * nothing else.
   */
  const queuedArgs = (): ColorsToolArgs | null => {
    const pending = pendingUpdateRef.current;
    return pending !== null && pending.target === targetRef.current ? pending.args : null;
  };

  const throttledOnChange = (newArgs: ColorsToolArgs) => {
    // A merge in flight captures the canvas asynchronously: a frame publishing a new preview during that capture
    // would make the merge refuse as dirty state, or land on the merged layer. Input waits for the merge to end.
    if (mergePendingRef.current) return;
    pendingUpdateRef.current = { args: newArgs, target: targetRef.current };

    if (rafIdRef.current === null) {
      rafIdRef.current = requestAnimationFrame(() => {
        const queued = queuedArgs();
        pendingUpdateRef.current = null;
        rafIdRef.current = null;
        if (queued !== null) {
          tempUpdateLayer({ toolArgs: queued });
          setToolArgs(queued);
        }
      });
    }
  };

  /**
   * Publishes the adjustment still waiting for its animation frame, now, and drops the frame. Merge all captures
   * the canvas as it is, so an input that is only queued would be merged stale, or published by the frame while
   * the merge's async capture is running and refused as dirty state (PEWORK-595). Idempotent: with nothing
   * queued it only clears an already-empty frame handle.
   */
  const flushPendingUpdate = (): boolean => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    const queued = queuedArgs();
    pendingUpdateRef.current = null;
    if (queued !== null) {
      // A refused preview (locked layer, stale document, filter refusal) stages nothing, so publishing the args
      // would show values that were never applied and the merge would bake an older preview or none.
      if (tempUpdateLayer({ toolArgs: queued }) === false) return false;
      setToolArgs(queued);
    }
    return true;
  };

  const handleGrayscaleChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const grayscale = Number(event.target.value);
    const base = queuedArgs() ?? args;
    throttledOnChange({ ...base, grayscale });
  };

  const handleSepiaChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const sepia = Number(event.target.value);
    const base = queuedArgs() ?? args;
    throttledOnChange({ ...base, sepia });
  };

  const handleSaturationChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const saturation = Number(event.target.value);
    const base = queuedArgs() ?? args;
    throttledOnChange({ ...base, saturation });
  };

  /**
   * `mergeAllLayers` is async and every call runs `commitDirtyTool()` and dispatches
   * its own `COMMIT_DOCUMENT_EDIT`, so an unguarded handler lets a double click
   * commit the dirty tool twice and append two merge entries. The rejection was
   * also unhandled: the promise was returned straight to React's event plumbing.
   */
  const handleMergeAll = () => {
    if (mergePendingRef.current) return;
    if (!flushPendingUpdate()) return;
    mergePendingRef.current = true;

    void Promise.resolve(mergeAllLayers())
      .catch((error: unknown) => {
        console.error('Failed to merge all layers', error);
      })
      .finally(() => {
        mergePendingRef.current = false;
      });
  };

  /**
   * A live preview for the active layer is the only thing this panel's discard can
   * remove, so that preview is exactly what the button is gated on. `previewLayers`
   * is a mutable ref rather than state, which makes this a render-time read: it is
   * correct because every production path that fills or empties the map is followed
   * by a dispatch that re-renders the panel — the sliders' own write calls
   * `tempUpdateLayer` and then `setToolArgs` on the same frame, and both
   * `commitDirtyTool` and `mergeAllLayers` dispatch what they baked — and
   * `cancelLayerPreview` empties it only from the click handler below.
   */
  const hasLivePreview = Boolean(activeLayerId && previewLayers.current[activeLayerId]);

  /**
   * Discards the uncommitted colour adjustment, and only that.
   *
   * This used to be the shared `<UndoButton />`, which routed to document-level
   * `undo()` on its `else` branch. `isToolDirty` is never true in production —
   * nothing dispatches `SET_TOOL_DIRTY` with `true` — so every click replayed the
   * timeline one entry back and silently reverted the user's last committed edit.
   *
   * The baseline is `defaultSettings.color`, never the last-saved copy of the
   * colour settings: the slider write goes through `setToolArgs`, which calls
   * `saveLastSettings` on the same tick, so `lastSavedSettings.color` already holds
   * the value the user just dragged to. Cloning it back would restore the
   * unapplied value and the control would go on lying about it.
   *
   * `commitDirtyTool` bakes the preview into a real layer plus a `TOOL_ACTION`
   * entry — on tool switch, on export and in this panel's own "Merge all" — and by
   * then there is no preview left to cancel. Un-gated, a click there cleared
   * nothing while the three sliders dropped to 0 and the canvas kept the committed
   * adjustment, so the button is disabled unless `hasLivePreview`. Removing a
   * committed adjustment is a document operation, and that is `Cmd+Z`'s.
   */
  const discardAdjustment = () => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    pendingUpdateRef.current = null;

    cancelLayerPreview?.();
    setToolArgs({ ...defaultSettings.color });
  };

  const { grayscale, sepia, saturation } = args;

  return (
    <div className="flex flex-row items-center gap-6 h-full">
      <div className="flex flex-col">
        <label
          htmlFor="grayscale-slider"
          className="flex justify-between mb-1 text-[10px] font-medium text-gray-700 dark:text-gray-300"
        >
          Grayscale
          <span className="font-bold text-gray-900 dark:text-gray-200">{grayscale}%</span>
        </label>
        <input
          id="grayscale-slider"
          type="range"
          min="0"
          max="100"
          value={grayscale}
          onChange={handleGrayscaleChange}
          className="h-1.5 w-32 cursor-pointer appearance-none rounded-lg bg-gray-200 dark:bg-gray-700"
        />
      </div>

      <div className="flex flex-col">
        <label
          htmlFor="sepia-slider"
          className="flex justify-between mb-1 text-[10px] font-medium text-gray-700 dark:text-gray-300"
        >
          Sepia
          <span className="font-bold text-gray-900 dark:text-gray-200">{sepia}%</span>
        </label>
        <input
          id="sepia-slider"
          type="range"
          min="0"
          max="100"
          value={sepia}
          onChange={handleSepiaChange}
          className="h-1.5 w-32 cursor-pointer appearance-none rounded-lg bg-gray-200 dark:bg-gray-700"
        />
      </div>

      <div className="flex flex-col">
        <label
          htmlFor="saturation-slider"
          className="flex justify-between mb-1 text-[10px] font-medium text-gray-700 dark:text-gray-300"
        >
          Saturation
          <span className="font-bold text-gray-900 dark:text-gray-200">{saturation}%</span>
        </label>
        <input
          id="saturation-slider"
          type="range"
          min="-100"
          max="100"
          value={saturation}
          onChange={handleSaturationChange}
          className="h-1.5 w-32 cursor-pointer appearance-none rounded-lg bg-gray-200 dark:bg-gray-700"
        />
      </div>

      <div className="flex gap-2 items-center h-8 self-end mb-1">
        <button
          className={`${SECONDARY_BUTTON} focus:ring-2 focus:ring-blue-500 disabled:opacity-50`}
          onClick={discardAdjustment}
          disabled={!hasLivePreview}
          data-testid="undo-button-reset"
        >
          Reset
        </button>
        <button onClick={handleMergeAll} className={SECONDARY_BUTTON}>
          Merge all
        </button>
      </div>
    </div>
  );
};

export default Color;
