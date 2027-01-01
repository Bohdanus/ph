import type { RectXYSorted, Size } from '../contexts/general-types.ts';
import { trimRect } from './rect.ts';

type CopyRectToClipboardParams = {
  sourceCanvas: HTMLCanvasElement | null;
  rect: RectXYSorted | null;
  imageSize: Size;
  clipboard?: Pick<Clipboard, 'write'> | null;
  ClipboardItemCtor?: typeof ClipboardItem | null;
};

type ReadImageFromClipboardParams = {
  clipboard?: Pick<Clipboard, 'read'> | null;
  /** Check before fetching a representation, including after a failed attempt on a previous one. */
  acceptsType?: (mimeType: string) => boolean;
  isWanted?: () => boolean;
  decodeImage: (blob: Blob, mimeType: string) => Promise<ImageBitmap>;
};

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), 'image/png');
  });
}

export async function copyRectToClipboard({
  sourceCanvas,
  rect,
  imageSize,
  clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null,
  ClipboardItemCtor = typeof window !== 'undefined' ? window.ClipboardItem : null,
}: CopyRectToClipboardParams): Promise<boolean> {
  if (!sourceCanvas || !rect || !clipboard?.write || !ClipboardItemCtor) return false;

  const { x, y, width, height } = trimRect(rect, imageSize);
  if (width === 0 || height === 0) return false;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;

  const ctx = canvas.getContext('2d');
  if (!ctx) return false;

  // `drawImage` (a source canvas in a bad state) and `toBlob` (a tainted canvas throws synchronously) can throw in a
  // real browser. The result of this function is "did it copy", so those are `false`, like a refused write below.
  // Only these two platform calls are guarded: the crop above and the argument handling are not.
  let blob: Blob | null;
  try {
    ctx.drawImage(sourceCanvas, x, y, width, height, 0, 0, width, height);
    blob = await canvasToBlob(canvas);
  } catch {
    return false;
  }
  if (!blob) return false;

  try {
    await clipboard.write([new ClipboardItemCtor({ [blob.type]: blob })]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Thrown by a decoder to say that the image is turned away for good: no other encoding of it, and no other item, is to be
 * read or decoded in its place. Any other error means only that this encoding could not be used.
 */
export class ClipboardImageTurnedAway extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClipboardImageTurnedAway';
  }
}

export async function readImageFromClipboard({
  clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : null,
  acceptsType = (type) => type.startsWith('image/'),
  isWanted,
  decodeImage,
}: ReadImageFromClipboardParams): Promise<{ bitmap: ImageBitmap; mimeType: string } | null> {
  if (!clipboard?.read) return null;

  try {
    const items = await clipboard.read();
    for (const item of items) {
      for (const mimeType of item.types) {
        if (isWanted && !isWanted()) return null;
        if (!acceptsType(mimeType)) continue;
        try {
          const blob = await item.getType(mimeType);
          if (isWanted && !isWanted()) return null;
          const bitmap = await decodeImage(blob, mimeType);
          return { bitmap, mimeType };
        } catch (error) {
          // The image was turned away for good: the other encodings are not even fetched.
          if (error instanceof ClipboardImageTurnedAway) return null;
          // An item may expose multiple image encodings; keep trying after an unsupported one.
        }
      }
    }
  } catch {
    // Permission denial and browsers without clipboard-read support are normal fallback cases.
  }

  return null;
}
