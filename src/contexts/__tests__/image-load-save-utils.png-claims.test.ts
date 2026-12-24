/**
 * Pins gaps found by the independent review of 24 Dec 2026 for PEWORK-1117 (f6d6dd33d).
 *
 * f6d6dd33d sends every file that `isPng` admits through the scoped Blob URL. What marks a file as a PNG (media type,
 * extension, signature) is therefore what decides between the preflighted Blob URL path and the data-URL path, and the
 * landed loader tests only exercise the signature (PN07) and a real PNG. Mutants this kills (ids are the review's): PN05 (the media type no longer marks a PNG), PN06 (the extension no
 * longer marks a PNG).
 *
 * Not proposed, and why (pre-existing lines the commit did not touch, listed in the review as gaps for the owner of the
 * PEWORK-289/313/319 coverage): PN12 (signature `every` -> `some`), PN13/PN14 (WebP/JPEG not exclusive of PNG),
 * PN27/PN28 (fdAT / fcTL as APNG markers), PN31/PN32 (chunk loop bounds). PN10 and PN38 only change a repeated read.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadImageFile } from '../image-load-save-utils.ts';

function mockBrowser() {
  class MockImage {
    width = 4;
    height = 4;
    onload: ((event: Event) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    set src(_value: string) {
      queueMicrotask(() => this.onload?.(new Event('load')));
    }
  }
  const image = vi.spyOn(globalThis, 'Image').mockImplementation(MockImage as unknown as typeof Image);
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:claims');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const dataUrl = vi.spyOn(FileReader.prototype, 'readAsDataURL');
  return { image, create, dataUrl };
}

afterEach(() => vi.restoreAllMocks());

/** 40 bytes that are not a PNG, not a JPEG, not a WebP and not a GIF. */
const notAPng = () => Uint8Array.from({ length: 40 }, (_, index) => 0x41 + (index % 7));

describe('a file that claims to be a PNG is admitted as one before any decoder exists', () => {
  it('refuses a file whose media type says image/png but whose bytes have no PNG header', async () => {
    const { image, create, dataUrl } = mockBrowser();
    await expect(loadImageFile(new File([notAPng()], 'upload', { type: 'image/png' }))).rejects.toThrow(
      'PNG image has an invalid IHDR'
    );
    expect(image).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(dataUrl).not.toHaveBeenCalled();
  });

  it('refuses a file whose extension says .png but whose bytes have no PNG header', async () => {
    const { image, create, dataUrl } = mockBrowser();
    await expect(loadImageFile(new File([notAPng()], 'photo.png', { type: 'image/x-unknown' }))).rejects.toThrow(
      'PNG image has an invalid IHDR'
    );
    expect(image).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(dataUrl).not.toHaveBeenCalled();
  });
});
