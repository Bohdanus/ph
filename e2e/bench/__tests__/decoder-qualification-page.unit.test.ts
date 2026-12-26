import { afterEach, describe, expect, it, vi } from 'vitest';

const { loadImageFile } = vi.hoisted(() => ({ loadImageFile: vi.fn() }));

import {
  clearFile,
  makeBrowserFixture,
  measureFile,
  prepareFile,
  runMalformedControl,
} from '../decoder-qualification-page';

class Reader {
  result: string | null = null;
  readAsDataURL(_file: Blob): void {
    this.result = 'data:image/png;base64,example';
  }
}
class ImageElement {
  private value = '';
  set src(value: string) {
    this.value = value;
  }
  get src() {
    return this.value;
  }
}

function installBrowser() {
  vi.stubGlobal('FileReader', Reader);
  vi.stubGlobal('HTMLImageElement', ImageElement);
  vi.stubGlobal('createImageBitmap', async (image: ImageElement) => ({
    width: 2,
    height: 2,
    close: vi.fn(),
    source: image,
  }));
  class BrowserURL {
    private static next = 0;
    static createObjectURL() {
      BrowserURL.next += 1;
      return `blob:fixture/${BrowserURL.next}`;
    }
    static revokeObjectURL() {}
  }
  vi.stubGlobal('URL', BrowserURL);
  loadImageFile.mockImplementation(async (file: File) => {
    const reader = new Reader();
    reader.readAsDataURL(file);
    const image = new ImageElement();
    image.src = reader.result!;
    return { naturalWidth: 2, naturalHeight: 2 };
  });
}
afterEach(() => {
  clearFile();
  vi.unstubAllGlobals();
  loadImageFile.mockReset();
});

describe('isolated decoder page', () => {
  it('records actual loader boundaries and restores both hooks', async () => {
    installBrowser();
    const read = Object.getOwnPropertyDescriptor(Reader.prototype, 'readAsDataURL');
    const createObjectUrl = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    const src = Object.getOwnPropertyDescriptor(ImageElement.prototype, 'src');
    prepareFile('AQID');
    const result = await measureFile({ width: 2, height: 2 }, loadImageFile);
    expect(result.boundaries.map((b) => b.marker)).toEqual([
      'fixture-ready',
      'load-start',
      'source-start',
      'image-src',
      'image-loaded',
      'bitmap-adopted',
    ]);
    expect(result.loaderPath).toBe('data-url');
    expect(Object.getOwnPropertyDescriptor(Reader.prototype, 'readAsDataURL')).toEqual(read);
    expect(Object.getOwnPropertyDescriptor(URL, 'createObjectURL')).toEqual(createObjectUrl);
    expect(Object.getOwnPropertyDescriptor(ImageElement.prototype, 'src')).toEqual(src);
    expect(loadImageFile).toHaveBeenCalledOnce();
  });

  it('records the current PNG Blob URL path without requiring a data URL copy', async () => {
    installBrowser();
    const createObjectUrl = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
    loadImageFile.mockImplementation(async (file: File) => {
      const image = new ImageElement();
      image.src = URL.createObjectURL(file);
      return { naturalWidth: 2, naturalHeight: 2 };
    });
    prepareFile('AQID');

    const result = await measureFile({ width: 2, height: 2 }, loadImageFile);

    expect(result.loaderPath).toBe('blob-url');
    expect(Object.getOwnPropertyDescriptor(URL, 'createObjectURL')).toEqual(createObjectUrl);
    expect(result.boundaries.map((entry) => entry.marker)).toEqual([
      'fixture-ready',
      'load-start',
      'source-start',
      'image-src',
      'image-loaded',
      'bitmap-adopted',
    ]);
  });
  it('restores hooks after rejection and refuses mismatched dimensions', async () => {
    installBrowser();
    const read = Reader.prototype.readAsDataURL;
    prepareFile('AQID');
    await expect(measureFile({ width: 3, height: 2 }, loadImageFile)).rejects.toThrow('dimensions');
    expect(Reader.prototype.readAsDataURL).toBe(read);
    loadImageFile.mockRejectedValueOnce(new Error('decode failed'));
    await expect(measureFile(undefined, loadImageFile)).rejects.toThrow('decode failed');
    expect(Reader.prototype.readAsDataURL).toBe(read);
  });
  it('does not count harness failures as malformed input rejection', async () => {
    installBrowser();
    const fixture = makeBrowserFixture({ width: 2, height: 2, pattern: 'flat' });
    loadImageFile.mockRejectedValueOnce(new Error('PNG image has an invalid IHDR'));
    expect(await runMalformedControl(fixture, loadImageFile)).toBe(true);
    loadImageFile.mockRejectedValueOnce(new Error('unrelated failure'));
    expect(await runMalformedControl(fixture, loadImageFile)).toBe(false);
    await expect(measureFile(undefined, loadImageFile)).rejects.toThrow('No prepared fixture');
    expect(() => prepareFile('a'.repeat(6_000_001))).toThrow('cap');
  });
});
