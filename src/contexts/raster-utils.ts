import { MAX_CREATABLE_DOCUMENT_PIXELS } from '../util/raster-limits.ts';
import { retireScratch } from './retire-scratch.ts';
export { MAX_CREATABLE_DOCUMENT_PIXELS };

export type PixelDimensions = { width: number; height: number };

export function assertWithinDocumentPixelBudget(dimensions: PixelDimensions, label = 'Image'): void {
  const { width, height } = dimensions;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error(`${label} has invalid dimensions`);
  }
  if (width * height > MAX_CREATABLE_DOCUMENT_PIXELS) {
    throw new Error(`${label} is too large (${width}×${height}). Maximum is ${MAX_CREATABLE_DOCUMENT_PIXELS} pixels.`);
  }
}

export type RgbaImageData = {
  data: Uint8Array | Uint8ClampedArray;
  width: number;
  height: number;
};

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
// The intrinsic accessors read a view's internal slots, which the object's own properties cannot override.
const typedArrayGetter = (key: PropertyKey) => Object.getOwnPropertyDescriptor(typedArrayPrototype, key)!.get!;
const typedArrayTag = typedArrayGetter(Symbol.toStringTag);
const typedArrayBuffer = typedArrayGetter('buffer');
const typedArrayByteOffset = typedArrayGetter('byteOffset');
const typedArrayByteLength = typedArrayGetter('byteLength');
const arrayBufferResizable = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'resizable')?.get;

/**
 * The same bytes as `ImageData`, without a copy. Null unless `data` is an unsigned byte view of exactly
 * `width * height * 4` bytes over this realm's fixed-length `ArrayBuffer` and the platform wraps it.
 */
function viewRgbaAsImageData(data: unknown, width: number, height: number): ImageData | null {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return null;
  try {
    const tag: unknown = typedArrayTag.call(data);
    if (tag !== 'Uint8Array' && tag !== 'Uint8ClampedArray') return null;
    const buffer = typedArrayBuffer.call(data) as ArrayBuffer;
    const byteLength = typedArrayByteLength.call(data) as number;
    if (byteLength !== width * height * 4 || Object.getPrototypeOf(buffer) !== ArrayBuffer.prototype) return null;
    if (arrayBufferResizable?.call(buffer)) return null;
    const byteOffset = typedArrayByteOffset.call(data) as number;
    return new ImageData(new Uint8ClampedArray(buffer, byteOffset, byteLength), width, height);
  } catch {
    // No `ImageData` constructor, or one that refuses the view.
    return null;
  }
}

/**
 * Writes decoded RGBA at the canvas origin. `putImageData` only reads its source and is done with it on return,
 * so the decoder's bytes are handed over as they are where possible, and copied otherwise.
 */
export function putRgbaPixels(context: CanvasRenderingContext2D, { data, width, height }: RgbaImageData): void {
  let pixels = viewRgbaAsImageData(data, width, height);
  if (!pixels) {
    pixels = context.createImageData(width, height);
    pixels.data.set(data);
  }
  context.putImageData(pixels, 0, 0);
}

export function getCanvasImageData(canvas: HTMLCanvasElement): ImageData {
  const context = canvas.getContext('2d');
  if (!context) {
    throw new Error('Unable to read canvas pixels');
  }
  return context.getImageData(0, 0, canvas.width, canvas.height);
}

export function loadImageSource(source: string, errorMessage = 'Failed to load image'): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(errorMessage));
    image.src = source;
  });
}

export function imageDataToImage(imageData: RgbaImageData, errorMessage: string): Promise<HTMLImageElement> {
  if (!imageData.width || !imageData.height) {
    return Promise.reject(new Error('Image has invalid dimensions'));
  }

  // The canvas is a full-size private backing. The encode is synchronous, so give it back before the load starts.
  // One that keeps its backing is owed to the page, and no image is loaded on top of it (PEWORK-2186).
  const canvas = document.createElement('canvas');
  let source: string;
  let givenBack: boolean;
  try {
    canvas.width = imageData.width;
    canvas.height = imageData.height;
    const context = canvas.getContext('2d');
    if (!context) {
      return Promise.reject(new Error('Unable to create a canvas for image decoding'));
    }

    putRgbaPixels(context, imageData);
    source = canvas.toDataURL('image/png');
  } finally {
    givenBack = retireScratch(canvas);
  }
  if (!givenBack) return Promise.reject(new Error('Unable to release the canvas used for image decoding'));
  return loadImageSource(source, errorMessage);
}

export function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Failed to create PNG blob from canvas'));
      }, 'image/png');
    } catch (error) {
      reject(error);
    }
  });
}
