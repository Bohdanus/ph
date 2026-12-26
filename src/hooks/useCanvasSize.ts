import { useStore } from '../contexts/StoreContext.tsx';
import { useLayers } from '../contexts/useLayer.ts';
import { useCurrentTool } from '../contexts/useCurrentTool.tsx';

/** `Image > Canvas Size` for the menu: the reason it is unavailable now, if any, and the command. */
export const useCanvasSize = () => {
  const [{ totalSize, documentId, layers }] = useStore();
  const { applyCanvasSize } = useLayers();
  const { toolArgs } = useCurrentTool();
  const refusal =
    toolArgs?.toolName === 'crop' && toolArgs.rect
      ? 'A crop is not finished. Apply or clear it, then use Canvas Size.'
      : null;

  return { documentId, currentSize: totalSize, layers, refusal, applyCanvasSize };
};
