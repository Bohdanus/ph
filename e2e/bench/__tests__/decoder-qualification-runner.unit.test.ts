import { describe, expect, it } from 'vitest';
import { makeSyntheticPng } from '../../../src/engine/memory/decoder-qualification-fixture';
import { parseReceipt, serializeReceipt } from '../../../src/engine/memory/decoder-measurement-receipt';
import {
  buildDecoderReceipt,
  observedLoaderPath,
  phaseObservations,
  type MeasuredRun,
} from '../decoder-qualification-runner';

const run = (): MeasuredRun => ({
  page: {
    width: 2,
    height: 2,
    elapsedMs: 30,
    boundaries: [
      'fixture-ready',
      'load-start',
      'source-start',
      'image-src',
      'image-loaded',
      'bitmap-adopted',
      'release',
    ].map((marker, i) => ({
      marker,
      epochMs: 100 + i * 10,
      heapBytes: 1000 + i,
    })),
    loaderPath: 'blob-url',
  },
  samples: [
    { startMs: 101, endMs: 109, bytes: 8000 },
    { startMs: 109, endMs: 111, bytes: 99999 },
    { startMs: 111, endMs: 119, bytes: null, reason: 'ps failed' },
    { startMs: 121, endMs: 129, bytes: 9000 },
  ],
});

describe('decoder measurement receipts', () => {
  it('records a loader path only when every repetition observed the same path', () => {
    const blob = run();
    expect(observedLoaderPath([blob, blob])).toBe('blob-url');
    expect(() => observedLoaderPath([blob, { ...blob, page: { ...blob.page, loaderPath: 'data-url' } }])).toThrow(
      'changed across repetitions'
    );
    expect(() => observedLoaderPath([])).toThrow('missing or changed');
  });

  it('attributes only complete in-phase samples and never substitutes heap for process RSS', () => {
    const observations = phaseObservations(run());
    expect(observations.map((o) => o.value)).toEqual([
      8000,
      1000,
      1001,
      null,
      1001,
      1002,
      9000,
      1002,
      1003,
      null,
      1003,
      1004,
      null,
      1004,
      1005,
      null,
      1005,
      1006,
    ]);
    expect(observations[3]).toMatchObject({ metric: 'process-rss-sampled', unobservable: expect.any(String) });
  });
  it('rejects reordered or missing boundaries and marks absent heap unknown', () => {
    const bad = run();
    bad.page.boundaries[1]!.marker = 'image-src';
    expect(() => phaseObservations(bad)).toThrow('boundaries');
    const missing = run();
    missing.page.boundaries[0]!.heapBytes = null;
    expect(phaseObservations(missing)[1]).toMatchObject({ value: null, unobservable: expect.any(String) });
  });
  it('validates and round trips receipts without claiming an exact browser peak', () => {
    const f = makeSyntheticPng({ width: 2, height: 2, pattern: 'flat' });
    const receipt = buildDecoderReceipt(
      {
        fixtureId: f.fixtureId,
        format: 'png',
        width: f.width,
        height: f.height,
        encodedBytes: f.encodedBytes,
        rgba8FloorBytes: f.rgba8FloorBytes,
        fingerprint: f.fingerprint,
      },
      { browser: { name: 'test', version: '1' }, build: 'test', backend: 'unknown', decoderPath: 'PNG' },
      [run()],
      { tool: 'test', runId: 'test', collectedAt: '2026-12-15T00:00:00.000Z' }
    );
    expect(receipt.claims.browserPeak).toBe(false);
    expect(parseReceipt(serializeReceipt(receipt)).ok).toBe(true);
  });
});
