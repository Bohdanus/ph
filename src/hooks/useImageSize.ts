import { useStore } from '../contexts/StoreContext.tsx';
import { useLayers } from '../contexts/useLayer.ts';
import { useCurrentTool } from '../contexts/useCurrentTool.tsx';
import { documentFrameFromSize } from '../contexts/document-frame.ts';
import { imageSizeRefusal } from '../contexts/image-size.ts';
import type { Size } from '../contexts/general-types.ts';

/**
 * `Image > Image Size` for the menu: the reason it is unavailable now, if any, and the command. A layer
 * that cannot be resampled does not make it unavailable, because the resolution can still be changed; the
 * dialog refuses a new number of pixels and names the layer.
 */
export const useImageSize = () => {
  const [{ totalSize, documentFrame, documentResolution, documentId, layers }] = useStore();
  const { applyImageSize } = useLayers();
  const { toolArgs } = useCurrentTool();
  const refusal =
    toolArgs?.toolName === 'crop' && toolArgs.rect
      ? 'A crop is not finished. Apply or clear it, then use Image Size.'
      : null;
  const refusalFor = (size: Size) =>
    size.width === totalSize.width && size.height === totalSize.height
      ? null
      : imageSizeRefusal(size, documentFrame ?? documentFrameFromSize(totalSize), layers);

  return {
    documentId,
    currentSize: totalSize,
    currentResolution: documentResolution ?? null,
    refusal,
    refusalFor,
    applyImageSize,
  };
};
