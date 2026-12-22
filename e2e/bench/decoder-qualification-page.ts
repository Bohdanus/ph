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
let retainedBitmap: ImageBitmap | null = null;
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
  retainedBitmap?.close();
  retainedBitmap = null;
  readyBoundary = null;
}

// Scope all prototype hooks to this isolated page and the exact synthetic file.
export function finishFile(): Boundary {
  if (!retainedBitmap) throw new Error('No retained bitmap');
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
  const createObjectUrlDescriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
  const srcDescriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  if (
    !readDescriptor?.value ||
    !createObjectUrlDescriptor?.value ||
    !srcDescriptor?.set ||
    !readDescriptor.configurable ||
    !createObjectUrlDescriptor.configurable ||
    !srcDescriptor.configurable
  )
    throw new Error('Browser does not support scoped decoder instrumentation');
  const boundaries: Boundary[] = readyBoundary ? [readyBoundary] : [];
  const mark = (marker: string) => boundaries.push(boundary(marker));
  const originalRead = readDescriptor.value as FileReader['readAsDataURL'];
  const originalCreateObjectURL = createObjectUrlDescriptor.value as typeof URL.createObjectURL;
  const originalSet = srcDescriptor.set;
  let sourceSeen = false;
  const state: { reader: FileReader | null; sourceUrl: string | null; loaderPath: 'blob-url' | 'data-url' | null } = {
    reader: null,
    sourceUrl: null,
    loaderPath: null,
  };
  let srcSeen = false;
  Object.defineProperty(readerProto, 'readAsDataURL', {
    ...readDescriptor,
    value(this: FileReader, blob: Blob) {
      if (blob === file) {
        if (sourceSeen) throw new Error('Unexpected repeated PNG source read');
        sourceSeen = true;
        state.loaderPath = 'data-url';
        state.reader = this;
        mark('source-start');
      }
      return originalRead.call(this, blob);
    },
  });
  try {
    Object.defineProperty(URL, 'createObjectURL', {
      ...createObjectUrlDescriptor,
      value(this: typeof URL, blob: Blob) {
        if (blob === file) {
          if (sourceSeen) throw new Error('Unexpected repeated PNG source read');
          sourceSeen = true;
          state.loaderPath = 'blob-url';
          mark('source-start');
          state.sourceUrl = originalCreateObjectURL.call(this, blob);
          return state.sourceUrl;
        }
        return originalCreateObjectURL.call(this, blob);
      },
    });
    Object.defineProperty(HTMLImageElement.prototype, 'src', {
      ...srcDescriptor,
      set(this: HTMLImageElement, value: string) {
        const isDataUrl =
          typeof value === 'string' && state.reader?.result === value && value.startsWith('data:image/png');
        const isBlobUrl = state.sourceUrl !== null && state.sourceUrl === value;
        if (sourceSeen && !srcSeen && (isDataUrl || isBlobUrl)) {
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
    if (!sourceSeen || !srcSeen || state.loaderPath === null || boundaries.length !== (readyBoundary ? 5 : 4))
      throw new Error('PNG loader did not follow an observed data URL or Blob URL path');
    if (expected && (image.naturalWidth !== expected.width || image.naturalHeight !== expected.height))
      throw new Error('Decoded dimensions differ from the fixture');
    // The application converts the loader's mutable HTMLImageElement to an immutable ImageBitmap before adopting
    // it into a document layer. Exercise that real allocation boundary too: onload alone does not prove pixel residency.
    retainedBitmap = await createImageBitmap(image);
    mark('bitmap-adopted');
    if (retainedBitmap.width !== image.naturalWidth || retainedBitmap.height !== image.naturalHeight)
      throw new Error('Materialized bitmap dimensions differ from the decoded image');
    return {
      boundaries,
      elapsedMs: performance.now() - start,
      width: image.naturalWidth,
      height: image.naturalHeight,
      loaderPath: state.loaderPath,
    };
  } finally {
    state.reader = null;
    Object.defineProperty(readerProto, 'readAsDataURL', readDescriptor);
    Object.defineProperty(URL, 'createObjectURL', createObjectUrlDescriptor);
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
