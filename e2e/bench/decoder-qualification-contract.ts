export const DECODER_PHASES = [
  { name: 'prepared', startMarker: 'fixture-ready', endMarker: 'load-start' },
  { name: 'preflight', startMarker: 'load-start', endMarker: 'source-start' },
  { name: 'file-source', startMarker: 'source-start', endMarker: 'image-src' },
  { name: 'image-load', startMarker: 'image-src', endMarker: 'image-loaded' },
  { name: 'retained-element', startMarker: 'image-loaded', endMarker: 'release' },
] as const;

export type Boundary = { marker: string; heapBytes: number | null; epochMs: number };
export type PageRun = {
  boundaries: Boundary[];
  elapsedMs: number;
  width: number;
  height: number;
  loaderPath: 'blob-url' | 'data-url';
};
