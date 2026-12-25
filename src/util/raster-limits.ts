/**
 * Shared declarations for raster allocation and format limits.
 * These ceilings protect different allocations and preserve distinct product behavior; sharing
 * their declarations does not make them interchangeable.
 */

/** Largest document the New Image dialog can create: 10,000 × 10,000 pixels. */
export const MAX_CREATABLE_DOCUMENT_PIXELS = 100_000_000;

/** Maximum output area materialized by affine transforms. */
export const MAX_AFFINE_PIXELS = 64 * 1024 * 1024;

/** Maximum combined retained and per-allocation PSD raster area. */
export const MAX_PSD_PIXELS = 64 * 1024 * 1024;

/** Longest side of a PSD document or layer. */
export const MAX_PSD_SIDE = 30_000;

/** Old and new layer rasters that Image Size may hold at once: one full PSD budget each. */
export const MAX_IMAGE_SIZE_PIXELS = 2 * MAX_PSD_PIXELS;

/** AVIF remains capped at 80 MP for both open and save. */
export const MAX_AVIF_PIXELS = 80_000_000;

/**
 * TIFF's decode byte budget is based on the largest creatable document at 16 bytes per pixel,
 * preserving the UTIF page-allocation bound. Its pixel limit expresses the same budget at eight
 * bytes per pixel, the largest per-pixel allocation used for a displayable 16-bit RGBA page.
 */
export const MAX_TIFF_BYTES = MAX_CREATABLE_DOCUMENT_PIXELS * 16;
export const MAX_TIFF_PIXELS = MAX_TIFF_BYTES / 8;
