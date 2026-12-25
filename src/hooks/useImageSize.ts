import { useStore } from '../contexts/StoreContext.tsx';
import { useLayers } from '../contexts/useLayer.ts';
import { useCurrentTool } from '../contexts/useCurrentTool.tsx';
import { documentFrameFromSize } from '../contexts/document-frame.ts';
import { imageSizeBlocker, imageSizeRefusal } from '../contexts/image-size.ts';
import type { Size } from '../contexts/general-types.ts';

/** `Image > Image Size` for the menu: the reason it is unavailable now, if any, and the command. */
export const useImageSize = () => {
  const [{ totalSize, documentFrame, documentId, layers }] = useStore();
  const { applyImageSize } = useLayers();
  const { toolArgs } = useCurrentTool();
  const refusal =
    toolArgs?.toolName === 'crop' && toolArgs.rect
      ? 'A crop is not finished. Apply or clear it, then use Image Size.'
      : imageSizeBlocker(layers);
  const refusalFor = (size: Size) => imageSizeRefusal(size, documentFrame ?? documentFrameFromSize(totalSize), layers);

  return { documentId, currentSize: totalSize, refusal, refusalFor, applyImageSize };
};
