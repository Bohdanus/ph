// Pure receipt construction. Samples are attributed only when wholly within a phase.
import {
  RECEIPT_SCHEMA,
  validateReceipt,
  type MeasurementReceipt,
  type ReceiptEnvironment,
  type ReceiptFixture,
  type ReceiptObservation,
} from '../../src/engine/memory/decoder-measurement-receipt';
import { DECODER_PHASES, type PageRun } from './decoder-qualification-contract';

export type ProcessSample = { startMs: number; endMs: number; bytes: number | null; reason?: string };
export type MeasuredRun = { page: PageRun; samples: ProcessSample[] };

/** A receipt may name only the loader path observed in every repetition. */
export function observedLoaderPath(runs: readonly MeasuredRun[]): PageRun['loaderPath'] {
  const first = runs[0]?.page.loaderPath;
  if (!first || runs.some((run) => run.page.loaderPath !== first)) {
    throw new Error('Decoder loader path was missing or changed across repetitions');
  }
  return first;
}

export function phaseObservations(run: MeasuredRun): ReceiptObservation[] {
  const { boundaries } = run.page;
  const markers = [DECODER_PHASES[0].startMarker, ...DECODER_PHASES.map((phase) => phase.endMarker)];
  if (
    boundaries.length !== markers.length ||
    boundaries.some(
      (b, i) =>
        b.marker !== markers[i] || !Number.isFinite(b.epochMs) || (i > 0 && b.epochMs < boundaries[i - 1]!.epochMs)
    )
  )
    throw new Error('Invalid or unordered decoder boundaries');
  return DECODER_PHASES.flatMap((phase, i) => {
    const start = boundaries[i]!;
    const end = boundaries[i + 1]!;
    const samples = run.samples.filter(
      (s) => s.startMs >= start.epochMs && s.endMs <= end.epochMs && s.endMs >= s.startMs
    );
    const valid = samples.filter((s) => s.bytes !== null && Number.isSafeInteger(s.bytes) && s.bytes > 0);
    const heap = (value: number | null, metric: string): ReceiptObservation =>
      value !== null && Number.isSafeInteger(value) && value >= 0
        ? { phase: phase.name, metric, value }
        : { phase: phase.name, metric, value: null, unobservable: 'Browser did not expose this heap boundary' };
    return [
      valid.length
        ? { phase: phase.name, metric: 'process-rss-sampled', value: Math.max(...valid.map((s) => s.bytes!)) }
        : {
            phase: phase.name,
            metric: 'process-rss-sampled',
            value: null,
            unobservable: 'No successful process-tree sample wholly within this phase',
          },
      heap(start.heapBytes, 'js-heap-start'),
      heap(end.heapBytes, 'js-heap-end'),
    ];
  });
}

export function buildDecoderReceipt(
  fixture: ReceiptFixture,
  environment: ReceiptEnvironment,
  runs: MeasuredRun[],
  provenance: MeasurementReceipt['provenance']
): MeasurementReceipt {
  const receipt: MeasurementReceipt = {
    schema: RECEIPT_SCHEMA,
    kind: 'browser-measurement',
    fixture,
    environment,
    phases: DECODER_PHASES,
    metrics: [
      {
        name: 'process-rss-sampled',
        scope: 'process',
        unit: 'bytes',
        source: 'ps process-tree RSS, samples wholly within phase; shared pages may be counted twice',
      },
      {
        name: 'js-heap-start',
        scope: 'js-heap',
        unit: 'bytes',
        source: 'performance.memory.usedJSHeapSize at phase start',
      },
      {
        name: 'js-heap-end',
        scope: 'js-heap',
        unit: 'bytes',
        source: 'performance.memory.usedJSHeapSize at phase end',
      },
    ],
    repetitions: runs.length,
    runs: runs.map((run, i) => ({ run: i + 1, observations: phaseObservations(run) })),
    unobserved: [
      {
        allocation: 'exact decoder peak',
        reason:
          'The HTMLImageElement-to-ImageBitmap conversion proves a retained decoded raster, but process samples can miss a shorter decoder peak',
      },
      { allocation: 'decoder internal allocations', reason: 'Browser exposes no complete decoder allocation trace' },
      {
        allocation: 'retained layer adoption',
        reason:
          'The runner materializes and retains an ImageBitmap but does not publish it through the StoreContext layer/asset registry',
      },
      {
        allocation: 'GPU memory and exact browser peak',
        reason: 'RSS samples can miss short allocations and do not fully account for GPU memory',
      },
    ],
    claims: { browserPeak: false },
    provenance,
  };
  const checked = validateReceipt(receipt);
  if (!checked.ok) throw new Error('Invalid measurement receipt: ' + JSON.stringify(checked.errors));
  return checked.receipt;
}
