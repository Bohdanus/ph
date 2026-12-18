// Browser-only instrumentation for the real PNG loader. Run in an isolated benchmark page.
import {
  makeMalformedPng,
  makeSyntheticPng,
  type FixtureSpec,
  type SyntheticPng,
} from '../../src/engine/memory/decoder-qualification-fixture';

import { type Boundary, type PageRun } from './decoder-qualification-contract';

export type HeapPerformance = Performance & { memory?: { usedJSHeapSize: number } };

function heapBytes(): number | null {
  const value = (performance as HeapPerformance).memory?.usedJSHeapSize;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// Prepare separately so transport buffers are outside the measured loader interval.
let prepared: File | null = null;
let retainedImage: HTMLImageElement | null = null;
let readyBoundary: Boundary | null = null;
const boundary = (marker: string): Boundary => ({
  marker,
  heapBytes: heapBytes(),
  epochMs: performance.timeOrigin + performance.now(),
});
export function prepareFile(base64: string): void {
  if (base64.length > 6_000_000) throw new Error('Fixture exceeds transport cap');
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  prepared = new File([bytes], 'qualification.png', { type: 'image/png' });
  readyBoundary = boundary('fixture-ready');
}
export function clearFile(): void {
  prepared = null;
  retainedImage = null;
  readyBoundary = null;
}

// Scope all prototype hooks to this isolated page and the exact synthetic file.
export function finishFile(): Boundary {
  if (!retainedImage) throw new Error('No retained image');
  return boundary('release');
}

type ImageLoader = (file: File) => Promise<HTMLImageElement>;
export async function realLoader(): Promise<ImageLoader> {
  // A string literal, because the e2e headless policy refuses an import() whose specifier it cannot read. The page is served
  // by Vite from the project root, so this is the same /src module the app loads. tsc cannot resolve an absolute URL path,
  // which is the point: resolving it would pull the app's own dependencies into the e2e type-check.
  // @ts-expect-error TS2307: deliberately unresolved by the e2e project, resolved by Vite in the browser
  const module = (await import('/src/contexts/image-load-save-utils.ts')) as { loadImageFile: ImageLoader };
  return module.loadImageFile;
}

export async function measureFile(
  expected?: { width: number; height: number },
  injectedLoader?: ImageLoader
): Promise<PageRun> {
  const loadImageFile = injectedLoader ?? (await realLoader());
  const file = prepared;
  if (!file) throw new Error('No prepared fixture');
  const readerProto = FileReader.prototype;
  const readDescriptor = Object.getOwnPropertyDescriptor(readerProto, 'readAsDataURL');
  const srcDescriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  if (!readDescriptor?.value || !srcDescriptor?.set || !readDescriptor.configurable || !srcDescriptor.configurable)
    throw new Error('Browser does not support scoped decoder instrumentation');
  const boundaries: Boundary[] = readyBoundary ? [readyBoundary] : [];
  const mark = (marker: string) => boundaries.push(boundary(marker));
  const originalRead = readDescriptor.value as FileReader['readAsDataURL'];
  const originalSet = srcDescriptor.set;
  let readerSeen = false;
  const state: { reader: FileReader | null } = { reader: null };
  let srcSeen = false;
  Object.defineProperty(readerProto, 'readAsDataURL', {
    ...readDescriptor,
    value(this: FileReader, blob: Blob) {
      if (blob === file) {
        if (readerSeen) throw new Error('Unexpected repeated PNG read');
        readerSeen = true;
        state.reader = this;
        mark('read-start');
      }
      return originalRead.call(this, blob);
    },
  });
  try {
    Object.defineProperty(HTMLImageElement.prototype, 'src', {
      ...srcDescriptor,
      set(this: HTMLImageElement, value: string) {
        if (readerSeen && !srcSeen && state.reader?.result === value && value.startsWith('data:image/png')) {
          srcSeen = true;
          state.reader = null;
          mark('image-src');
        }
        originalSet.call(this, value);
      },
    });
    const start = performance.now();
    mark('load-start');
    const image = await loadImageFile(file);
    mark('image-loaded');
    if (!readerSeen || !srcSeen || boundaries.length !== (readyBoundary ? 5 : 4))
      throw new Error('PNG loader did not follow the expected FileReader/DataURL path');
    if (expected && (image.naturalWidth !== expected.width || image.naturalHeight !== expected.height))
      throw new Error('Decoded dimensions differ from the fixture');
    retainedImage = image;
    return { boundaries, elapsedMs: performance.now() - start, width: image.naturalWidth, height: image.naturalHeight };
  } finally {
    state.reader = null;
    Object.defineProperty(readerProto, 'readAsDataURL', readDescriptor);
    Object.defineProperty(HTMLImageElement.prototype, 'src', srcDescriptor);
  }
}

export function makeBrowserFixture(spec: FixtureSpec): SyntheticPng {
  // The benchmark deliberately uses the self-contained stored encoder.
  if (spec.packing && spec.packing !== 'stored') throw new Error('Browser fixture requires stored packing');
  return makeSyntheticPng(spec, { maxPixels: 1_048_576, maxBytes: 4_300_000 });
}

export async function runMalformedControl(fixture: SyntheticPng, injectedLoader?: ImageLoader): Promise<boolean> {
  try {
    const bytes = makeMalformedPng('bad-ihdr-crc', fixture);
    prepared = new File([new Uint8Array(bytes)], 'qualification.png', { type: 'image/png' });
    readyBoundary = boundary('fixture-ready');
    await measureFile(undefined, injectedLoader);
    return false;
  } catch (error) {
    // A harness error does not establish that the real loader rejected the input.
    return error instanceof Error && /PNG image has an invalid IHDR/.test(error.message);
  } finally {
    clearFile();
  }
}
