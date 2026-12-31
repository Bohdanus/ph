import React, { useRef } from 'react';
import { useStore } from '../../../contexts/StoreContext.tsx';
import { useCurrentTool } from '../../../contexts/useCurrentTool.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { isAutoSelectOn } from '../../../tools/move-auto-select.ts';
import { SECONDARY_BUTTON } from '../buttonStyles.ts';

const Reposition: React.FC<{}> = () => {
  const [{ layers, activeLayerId }] = useStore();
  const { mergeAllLayers } = useLayers();
  const { toolArgs, patchToolArgs } = useCurrentTool();
  const mergePendingRef = useRef(false);

  const activeName = activeLayerId ? layers[activeLayerId]?.name : null;

  /**
   * `mergeAllLayers` is async and every call runs `commitDirtyTool()` and dispatches its own
   * `COMMIT_DOCUMENT_EDIT`, so handing it to `onClick` raw let a double click commit the dirty
   * tool twice and append two merge entries, and returned the promise straight to React's event
   * plumbing, which left a rejection unhandled. The Colors bar already carries this guard
   * (`Colors/Color.tsx`); the two buttons call the same function and must carry the same one.
   */
  const handleMergeAll = () => {
    if (mergePendingRef.current) return;
    mergePendingRef.current = true;

    void Promise.resolve(mergeAllLayers())
      .catch((error: unknown) => {
        console.error('Failed to merge all layers', error);
      })
      .finally(() => {
        mergePendingRef.current = false;
      });
  };

  return (
    <div className="flex flex-row items-center gap-6 h-full">
      <div className="flex flex-col">
        <div className="text-[10px] text-gray-600 dark:text-gray-300">Active layer</div>
        <div className="text-sm font-semibold text-gray-900 dark:text-gray-100 truncate max-w-[150px]">
          {activeName ?? 'None'}
        </div>
      </div>

      <label
        className="flex items-center gap-1 whitespace-nowrap text-[10px] font-medium text-gray-700 dark:text-gray-300"
        title="Drag the layer under the pointer. When off, drag the active layer. Hold Cmd (Mac) or Ctrl to switch for one press."
      >
        <input
          checked={isAutoSelectOn(toolArgs)}
          data-bar-pin
          type="checkbox"
          onChange={(event) => patchToolArgs('reposition', { autoSelect: event.target.checked })}
        />
        Auto-Select
      </label>

      <button onClick={handleMergeAll} className={SECONDARY_BUTTON}>
        Merge all
      </button>

      <div
        className="text-[10px] text-blue-800 dark:text-blue-300 bg-blue-50 dark:bg-blue-900/20 px-2 py-1 rounded border border-blue-200 dark:border-blue-800"
        data-testid="reposition-hint-text"
      >
        <div>Drag or resize on canvas</div>
      </div>
    </div>
  );
};

export default Reposition;
