/**
 * Small WebGPU helpers shared by the harness's GPU runners (PEWORK-213, pass 2): usage flags spelled as
 * numbers (the `GPU*Usage` constant objects are not declared in the type environment), the row padding
 * a texture-to-buffer copy needs, and a buffer readback.
 */
export const TEXTURE_COPY_SRC = 0x01;
export const TEXTURE_STORAGE = 0x08;
export const BUFFER_MAP_READ = 0x0001;
export const BUFFER_COPY_SRC = 0x0004;
export const BUFFER_COPY_DST = 0x0008;
export const BUFFER_UNIFORM = 0x0040;
export const BUFFER_STORAGE = 0x0080;
export const MAP_MODE_READ = 0x0001;

/** `copyTextureToBuffer` needs a `bytesPerRow` that is a multiple of 256. */
export const ROW_ALIGNMENT = 256;

/** The `bytesPerRow` of a texture row of `width` texels of `bytesPerTexel` bytes, rounded up to the alignment. */
export function paddedBytesPerRow(width: number, bytesPerTexel: number): number {
  return Math.ceil((width * bytesPerTexel) / ROW_ALIGNMENT) * ROW_ALIGNMENT;
}

/** Copies `bytes` bytes of `source` (which needs COPY_SRC) into a fresh array through a mappable staging buffer. */
export async function readBuffer(device: GPUDevice, source: GPUBuffer, bytes: number): Promise<ArrayBuffer> {
  const staging = device.createBuffer({ size: bytes, usage: BUFFER_MAP_READ | BUFFER_COPY_DST });
  try {
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(source, 0, staging, 0, bytes);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(MAP_MODE_READ);
    // The mapped range is detached by unmap(), so the copy has to be taken before it.
    const copy = staging.getMappedRange().slice(0);
    staging.unmap();
    return copy;
  } finally {
    // A rejected mapAsync (a lost device, say) must not leave the staging buffer behind.
    staging.destroy();
  }
}
