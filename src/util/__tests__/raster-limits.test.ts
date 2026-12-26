import { describe, expect, it } from 'vitest';

import {
  MAX_AFFINE_PIXELS,
  MAX_AVIF_PIXELS,
  MAX_CREATABLE_DOCUMENT_PIXELS,
  MAX_IMAGE_SIZE_PIXELS,
  MAX_PSD_PIXELS,
  MAX_PSD_SIDE,
  MAX_TIFF_BYTES,
  MAX_TIFF_PIXELS,
} from '../raster-limits.ts';

describe('shared raster limits', () => {
  it('keeps each distinct format and allocation ceiling unchanged', () => {
    expect(MAX_CREATABLE_DOCUMENT_PIXELS).toBe(100_000_000);
    expect(MAX_AFFINE_PIXELS).toBe(64 * 1024 * 1024);
    expect(MAX_PSD_PIXELS).toBe(64 * 1024 * 1024);
    expect(MAX_PSD_SIDE).toBe(30_000);
    expect(MAX_IMAGE_SIZE_PIXELS).toBe(128 * 1024 * 1024);
    expect(MAX_AVIF_PIXELS).toBe(80_000_000);
  });

  it('derives TIFF page and pixel limits from the same byte budget', () => {
    expect(MAX_TIFF_BYTES).toBe(MAX_CREATABLE_DOCUMENT_PIXELS * 16);
    expect(MAX_TIFF_PIXELS).toBe(MAX_TIFF_BYTES / 8);
    expect(MAX_TIFF_BYTES).toBe(1_600_000_000);
    expect(MAX_TIFF_PIXELS).toBe(200_000_000);
  });
});
