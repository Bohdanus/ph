import { initializeCanvas, readPsd } from 'ag-psd';

// In a Node worker ag-psd needs a pixel allocator even for a read with useImageData.
// Keep this shared by the export and autosave checks, independent of editor rendering.
let psdCanvasInitialised = false;

export function initializePsdCanvas(): void {
  if (psdCanvasInitialised) return;
  initializeCanvas(
    // Never called on the read path — `createImageData` below is what gets used — but
    // `initializeCanvas` insists on an `HTMLCanvasElement`, so the shim is cast to the
    // declared factory type rather than widening ag-psd's own.
    ((width: number, height: number) => ({ width, height }) as unknown as HTMLCanvasElement) as (
      width: number,
      height: number
    ) => HTMLCanvasElement,
    (width: number, height: number) => ({
      width,
      height,
      data: new Uint8ClampedArray(width * height * 4),
      colorSpace: 'srgb' as const,
    })
  );
  psdCanvasInitialised = true;
}

// Locate dark, opaque strokes in the composite, independent of what a layer claims to contain.
export function psdInkBands(psd: Uint8Array): boolean[] {
  initializePsdCanvas();
  const { width, height, imageData } = readPsd(psd, { useImageData: true, skipCompositeImageData: false });
  if (!imageData || imageData.data.length !== width * height * 4) {
    throw new Error('Recovery PSD has no full-size composite raster');
  }
  const ink = [false, false, false];
  const pixels = imageData.data;
  for (let y = 0; y < height; y++) {
    const band = Math.floor((3 * y) / height);
    if (ink[band]) continue;
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      if (pixels[offset + 3] > 200 && pixels[offset] < 60 && pixels[offset + 1] < 60 && pixels[offset + 2] < 60) {
        ink[band] = true;
        break;
      }
    }
  }
  return ink;
}
