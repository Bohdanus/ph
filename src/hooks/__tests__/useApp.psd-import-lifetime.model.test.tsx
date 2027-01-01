// Goes in src/hooks/__tests__/useApp.psd-import-lifetime.model.test.tsx (a new test file under src/: no registration needed).
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { createHistoryItem } from '../../contexts/history-utils.ts';
import { documentFrameFromSize } from '../../contexts/document-frame.ts';
import { pageView } from '../../contexts/open-physical-scope.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import type { PsdDocument } from '../../contexts/psd-utils.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import type { ImageUploadResponse } from '../../contexts/useFile.tsx';
import { useApp } from '../useApp.ts';

/**
 * A seeded model of the layered import lifetime, driven through the real `useApp` and `StoreProvider`.
 *
 * One or two providers are mounted. Imports start on either, their layer rasters settle one at a time in layer
 * order (some refused; the next layer only starts after the previous one settled and the import is still wanted),
 * providers unmount, File > New runs, and a torn-down editor is called late. An independent
 * oracle (a plain function of the event list: one module-wide revision, one mounted flag per provider, one import in
 * progress at a time across every provider, so an import that starts while another holds is refused with nothing
 * changed, and one layer in flight per import) says what each import must resolve to, how many conversions must have
 * started and which rasters must have been closed, and the real code must agree.
 * Rasters whose close throws are only handed to imports the oracle expects to abandon, so the cleanup
 * failure path is exercised without disturbing a published document's own release.
 */

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});

afterEach(() => vi.unstubAllGlobals());

const size = { width: 20, height: 10 };
const SCENARIOS = 160;

type Raster = { width: number; height: number; close: ReturnType<typeof vi.fn> };

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function imageLayer(id: string, order: number, source: unknown): Layer {
  const pos = { x: 0, y: 0, ...size };
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: source as ImageBitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'image', bitmap: source as ImageBitmap, pos, isBedrock: false },
  } as Layer;
}

function blankLayer(id: string): Layer {
  const pos = { x: 0, y: 0, ...size };
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'blank', color: '#ffffff', opacity: 1, pos, isBedrock: false },
  };
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, app: useApp() };
}

function mountProvider() {
  const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
  const layers = { old: blankLayer('old') };
  const frame = documentFrameFromSize(size);
  act(() => {
    result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'old-document',
        history: [
          createHistoryItem({
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'old',
            documentSource: { layers, size, frame },
          }),
        ],
        historyIndex: 0,
        updates: { layers, activeLayerId: 'old', totalSize: size, documentFrame: frame, hasImage: true },
      },
    });
  });
  return { result, unmount };
}

// ---------------------------------------------------------------------------------------------------------------
// The scenario, and the oracle that decides what it must do.

type Op =
  | { op: 'start'; imp: number }
  | { op: 'settle'; imp: number; layer: number }
  | { op: 'unmount'; prov: number }
  | { op: 'new'; prov: number }
  | { op: 'late'; prov: number; kind: 'document' | 'image' };

interface ImportPlan {
  prov: number;
  /** Per layer: does its decode refuse? */
  refuses: boolean[];
  /** Per layer: does the raster its decode produces refuse to close? */
  closeThrows: boolean[];
}

interface Scenario {
  providers: number;
  imports: ImportPlan[];
  ops: Op[];
}

function generate(seed: number): Scenario {
  const random = mulberry32(seed);
  const int = (n: number) => Math.floor(random() * n);
  const providers = 1 + int(2);
  const imports: ImportPlan[] = Array.from({ length: 1 + int(3) }, () => {
    const layers = 1 + int(4);
    return {
      prov: int(providers),
      refuses: Array.from({ length: layers }, () => random() < 0.18),
      closeThrows: Array.from({ length: layers }, () => random() < 0.5),
    };
  });
  // Starts keep their order; each import's settles come after its start, in layer order (one conversion is in flight at a time).
  // A settle for a layer that never started (the import ended first) is generated too: the oracle says it does nothing.
  const queue: Op[] = [];
  const settles = imports.map((plan, imp) => plan.refuses.map((_, layer): Op => ({ op: 'settle', imp, layer })));
  const pendingStart = imports.map((_, imp): Op => ({ op: 'start', imp }));
  const extras: Op[] = [];
  for (let i = int(3); i > 0; i--) extras.push({ op: 'unmount', prov: int(providers) });
  for (let i = int(3); i > 0; i--) extras.push({ op: 'new', prov: int(providers) });
  for (let i = int(3); i > 0; i--)
    extras.push({ op: 'late', prov: int(providers), kind: random() < 0.5 ? 'document' : 'image' });
  const started = new Set<number>();
  const cursors = settles.map(() => 0);
  let remaining = pendingStart.length + settles.reduce((n, list) => n + list.length, 0) + extras.length;
  while (remaining > 0) {
    const choices: (() => void)[] = [];
    if (pendingStart.length) choices.push(() => queue.push(...pendingStart.splice(0, 1)));
    for (const [imp, list] of settles.entries()) {
      // Settles are twice as likely as the interruptions, so an import is often interrupted after some of its layers converted.
      if (started.has(imp) && cursors[imp]! < list.length) {
        const settle = () => queue.push(list[cursors[imp]!++]!);
        choices.push(settle, settle);
      }
    }
    if (extras.length) choices.push(() => queue.push(...extras.splice(int(extras.length), 1)));
    choices[int(choices.length)]!();
    const last = queue[queue.length - 1]!;
    if (last.op === 'start') started.add(last.imp);
    remaining--;
  }
  return { providers, imports, ops: queue };
}

type Expected =
  | {
      kind: 'false';
      reason: 'torn-down-at-call' | 'refused-at-call' | 'torn-down-at-settle' | 'overtaken';
      closed: number[];
    }
  | { kind: 'rejected'; failedLayer: number; closed: number[] }
  | { kind: 'true' };

interface Oracle {
  /** Per import, in start order; absent when the import was never started because the scenario skipped it. */
  expected: Expected[];
  /** Per import: how many layer conversions were started (a call on a torn-down editor starts none; a refusal or an abandoned import starts no more). */
  started: number[];
  /** Per op: a settle applies only to the conversion in flight; any other settle finds nothing to settle. */
  applies: boolean[];
  /** The order in which started imports finished (their settling is what each report follows). */
  completed: number[];
  /** Ops that did something (a New on a torn-down editor is skipped, a late call on a live one too). */
  effective: Op[];
  /** The imports refused at the call because another import held (first admitted wins), in order. */
  refused: number[];
  /**
   * Per import and layer: how many times the retry that precedes an admission closed the raster again, because its first close
   * (in its abandoned import's own cleanup) was refused and it stayed on record until the next import was admitted.
   */
  retried: number[][];
  /** Outstanding failed closes after each event, predicted without reading the page ledger. */
  pending: Array<Array<{ imp: number; layer: number }>>;
}

/** Pure: no React, no store. One revision counter and one import in progress shared by every provider, one mounted flag each. */
function predict(scenario: Scenario): Oracle {
  const mounted = Array.from({ length: scenario.providers }, () => true);
  let revision = 0;
  const startRevision: (number | null)[] = scenario.imports.map(() => null);
  /** The layer whose conversion is in flight; null while the import is not converting (not started yet, or ended). */
  const inFlight: (number | null)[] = scenario.imports.map(() => null);
  const started = scenario.imports.map(() => 0);
  const expected: Expected[] = scenario.imports.map(() => ({ kind: 'true' }));
  const applies = scenario.ops.map(() => false);
  const effective: Op[] = [];
  const completed: number[] = [];
  const refused: number[] = [];
  /** The import in progress: admitted at its call, and held until it resolves (PEWORK-1672: the first admitted import wins). */
  let holder: number | null = null;
  /** Rasters an abandoned import could not close at its end: retried (and closed) when the next import is admitted. */
  let unconfirmed: Array<{ imp: number; layer: number }> = [];
  const pending: Oracle['pending'] = [];
  const retried = scenario.imports.map((plan) => plan.refuses.map(() => 0));
  const abandon = (imp: number, closed: number[]) => {
    for (const layer of closed) if (scenario.imports[imp]!.closeThrows[layer]) unconfirmed.push({ imp, layer });
  };
  for (const [index, step] of scenario.ops.entries()) {
    try {
      if (step.op === 'start') {
        const plan = scenario.imports[step.imp]!;
        if (!mounted[plan.prov]) {
          expected[step.imp] = { kind: 'false', reason: 'torn-down-at-call', closed: [] };
        } else if (holder !== null) {
          // Refused before it warns, moves the revision or converts: nothing of it exists afterwards.
          expected[step.imp] = { kind: 'false', reason: 'refused-at-call', closed: [] };
          refused.push(step.imp);
        } else {
          // Admitted: first every raster an earlier abandoned import left open is closed again (the retry that precedes an admission).
          for (const { imp, layer } of unconfirmed) retried[imp]![layer]!++;
          unconfirmed = [];
          startRevision[step.imp] = ++revision;
          inFlight[step.imp] = 0;
          started[step.imp] = 1;
          holder = step.imp;
        }
      } else if (step.op === 'settle') {
        if (inFlight[step.imp] !== step.layer) continue;
        applies[index] = true;
        const plan = scenario.imports[step.imp]!;
        const made = plan.refuses.flatMap((_, layer) => (layer <= step.layer ? [layer] : []));
        if (plan.refuses[step.layer]) {
          // The first refusing layer ends the import; nothing after it starts, and every raster made before it closes.
          inFlight[step.imp] = null;
          completed.push(step.imp);
          holder = null;
          expected[step.imp] = { kind: 'rejected', failedLayer: step.layer, closed: made.slice(0, -1) };
          abandon(step.imp, made.slice(0, -1));
        } else if (!mounted[plan.prov]) {
          inFlight[step.imp] = null;
          completed.push(step.imp);
          holder = null;
          expected[step.imp] = { kind: 'false', reason: 'torn-down-at-settle', closed: made };
          abandon(step.imp, made);
        } else if (startRevision[step.imp] !== revision) {
          inFlight[step.imp] = null;
          completed.push(step.imp);
          holder = null;
          expected[step.imp] = { kind: 'false', reason: 'overtaken', closed: made };
          abandon(step.imp, made);
        } else if (step.layer === plan.refuses.length - 1) {
          inFlight[step.imp] = null;
          completed.push(step.imp);
          holder = null;
          expected[step.imp] = { kind: 'true' };
        } else {
          // Still wanted: the next layer starts now, and only now.
          inFlight[step.imp] = step.layer + 1;
          started[step.imp]!++;
        }
      } else if (step.op === 'unmount') {
        if (!mounted[step.prov]) continue;
        mounted[step.prov] = false;
      } else if (step.op === 'new') {
        if (!mounted[step.prov]) continue;
        revision++;
      } else if (mounted[step.prov]) {
        continue;
      }
      effective.push(step);
    } finally {
      pending.push(unconfirmed.map((entry) => ({ ...entry })));
    }
  }
  return { expected, started, applies, completed, effective, refused, retried, pending };
}

// ---------------------------------------------------------------------------------------------------------------
// Running it for real.

interface Outcome {
  state: 'pending' | 'true' | 'false' | 'rejected';
  reason?: unknown;
}

async function drain() {
  await act(async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
  });
}

async function run(scenario: Scenario, oracle: Oracle) {
  const providers = Array.from({ length: scenario.providers }, () => mountProvider());
  const live = providers.map(() => true);
  const documentAtTeardown: (string | null)[] = providers.map(() => null);

  // One controlled decode per layer; the unregistered calls are the store's own presentation copies.
  const decodes = new Map<unknown, { resolve: (raster: Raster) => void; reject: (reason: unknown) => void }>();
  const registered = new Set<unknown>();
  // A late call's own sources settle at once, so a late import that wrongly starts finishes (and fails the test) instead of hanging it.
  const lateSources = new Set<unknown>();
  let lateDecodes = 0;
  let registeredCalls = 0;
  const stub = vi.fn((source: unknown) => {
    if (lateSources.has(source)) lateDecodes++;
    if (!registered.has(source)) return Promise.resolve({ ...size, close: vi.fn() });
    registeredCalls++;
    return new Promise<Raster>((resolve, reject) => {
      decodes.set(source, { resolve, reject });
    });
  });
  vi.stubGlobal('createImageBitmap', stub);

  const closeFailures = scenario.imports.map((plan, imp) =>
    plan.closeThrows.map((throws, layer) => (throws ? new Error(`close ${imp}.${layer}`) : null))
  );
  const decodeFailures = scenario.imports.map((plan, imp) =>
    plan.refuses.map((refuses, layer) => (refuses ? new Error(`decode ${imp}.${layer}`) : null))
  );
  const sources = scenario.imports.map((plan, imp) =>
    plan.refuses.map((_, layer) => {
      const source = { ...size, tag: `${imp}.${layer}` } as unknown as HTMLCanvasElement;
      registered.add(source);
      return source;
    })
  );
  const borrowed: Raster[] = scenario.imports.map(() => ({ ...size, close: vi.fn() }));
  // A raster refuses to close only when the oracle expects its import to be abandoned.
  const rasters = scenario.imports.map((plan, imp) =>
    plan.closeThrows.map((throws, layer): Raster => {
      const abandoned = oracle.expected[imp]!.kind !== 'true';
      const failure = closeFailures[imp]![layer]!;
      let refused = false;
      return {
        ...size,
        // It refuses its first close only: the retry before the next admission closes it (PEWORK-1672).
        close: vi.fn(() => {
          if (throws && abandoned && !refused) {
            refused = true;
            throw failure;
          }
        }),
      };
    })
  );
  const outcomes: Outcome[] = scenario.imports.map(() => ({ state: 'pending' }));
  const publications = scenario.imports.map(
    () =>
      [] as Array<{
        receipt: string;
        currentDocument: string;
        bitmaps: unknown[];
        sourceBitmaps: unknown[];
      }>
  );
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const firstLateOutcomes: boolean[] = [];
  const observedDebt: boolean[] = [];
  let finished = false;
  let failed = false;
  let originalError: unknown;

  const upload = (imp: number): ImageUploadResponse => {
    const plan = scenario.imports[imp]!;
    const layers: Layer[] = [
      imageLayer(`borrowed${imp}`, 0, borrowed[imp]),
      ...plan.refuses.map((_, layer) => imageLayer(`l${imp}.${layer}`, layer + 1, sources[imp]![layer])),
    ];
    const document: PsdDocument = {
      size,
      warnings: [],
      layers: Object.fromEntries(layers.map((layer) => [layer.id, layer])),
    };
    return { fileName: `import-${imp}.psd`, document };
  };

  const execute = async () => {
    for (const [index, step] of scenario.ops.entries()) {
      const executeStep = async () => {
        if (step.op === 'start') {
          const { result } = providers[scenario.imports[step.imp]!.prov]!;
          const outcome = outcomes[step.imp]!;
          await act(async () => {
            result.current.app
              .setImageFromUpload(upload(step.imp), {
                onPublished: ({ documentId }) => {
                  const current = result.current.store.getCurrentState();
                  const ids = [
                    `borrowed${step.imp}`,
                    ...scenario.imports[step.imp]!.refuses.map((_, layer) => `l${step.imp}.${layer}`),
                  ];
                  publications[step.imp]!.push({
                    receipt: documentId,
                    currentDocument: current.documentId,
                    bitmaps: ids.map((id) => current.layers[id]?.bitmap),
                    sourceBitmaps: ids.map((id) => {
                      const source = current.layers[id]?.source;
                      return source?.kind === 'image' ? source.bitmap : undefined;
                    }),
                  });
                },
              })
              .then(
                (value) => {
                  outcome.state = value ? 'true' : 'false';
                },
                (reason: unknown) => {
                  outcome.state = 'rejected';
                  outcome.reason = reason;
                }
              );
            await Promise.resolve();
          });
          await drain();
        } else if (step.op === 'settle') {
          if (!oracle.applies[index]) return;
          const source = sources[step.imp]![step.layer]!;
          const failure = decodeFailures[step.imp]![step.layer];
          await act(async () => {
            if (failure) decodes.get(source)!.reject(failure);
            else decodes.get(source)!.resolve(rasters[step.imp]![step.layer]!);
          });
          await drain();
        } else if (step.op === 'unmount') {
          if (!live[step.prov]) return;
          live[step.prov] = false;
          documentAtTeardown[step.prov] = providers[step.prov]!.result.current.store.getCurrentState().documentId;
          providers[step.prov]!.unmount();
        } else if (step.op === 'new') {
          if (!live[step.prov]) return;
          await act(async () => {
            providers[step.prov]!.result.current.app.setBlankImage({
              size,
              color: '#ffffff',
              opacity: 1,
              isBedrock: true,
            });
          });
          await drain();
        } else {
          if (live[step.prov]) return;
          const lateSource = { ...size } as unknown as HTMLCanvasElement;
          lateSources.add(lateSource);
          const late: ImageUploadResponse =
            step.kind === 'document'
              ? {
                  fileName: 'late.psd',
                  document: {
                    size,
                    warnings: [],
                    layers: { late: imageLayer('late', 0, lateSource) },
                  },
                }
              : { fileName: 'late.png', image: { ...size, close: vi.fn() } as unknown as HTMLImageElement };
          const decodesBefore = lateDecodes;
          firstLateOutcomes.push(await providers[step.prov]!.result.current.app.setImageFromUpload(late));
          expect(lateDecodes).toBe(decodesBefore);
        }
      };
      await executeStep();
      await drain();
      observedDebt.push(pageView().hasUnsettledMemory());
      expect(pageView().observe().questions, `event ${index}: outstanding obligations`).toBe(
        oracle.pending[index]!.length
      );
      for (const { imp, layer } of oracle.pending[index]!) {
        const raster = rasters[imp]![layer]!;
        expect(raster.close, `event ${index}: failed close ${imp}.${layer}`).toHaveBeenCalledTimes(1);
      }
    }

    // Exactly the conversions the oracle says started: one layer at a time, none after a refusal or once the import was abandoned.
    expect(registeredCalls).toBe(oracle.started.reduce((n, count) => n + count, 0));

    // Everything still mounted is torn down, so every published document releases what it adopted.
    for (const [prov, provider] of providers.entries()) {
      if (live[prov]) {
        live[prov] = false;
        provider.unmount();
      }
    }
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 5);
      });
    });
    finished = true;
    return {
      outcomes,
      publications,
      rasters,
      rasterCloseCounts: rasters.map(closeCounts),
      borrowed,
      closeFailures,
      decodeFailures,
      observedDebt,
      firstLateOutcomes,
      documentAtTeardown,
      providers,
      live,
    };
  };
  let output: Awaited<ReturnType<typeof execute>> | undefined;
  try {
    output = await execute();
  } catch (error) {
    failed = true;
    originalError = error;
  }
  const cleanupErrors: unknown[] = [];
  for (const [prov, provider] of providers.entries()) {
    try {
      if (live[prov]) provider.unmount();
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  try {
    // Retry only the obligations created by this scenario. Every injected close refuses at most once.
    const before = rasters.map(closeCounts);
    expect(pageView().retryUnsettledMemory(), 'fixture cleanup must settle the page ledger').toBe(false);
    if (finished) {
      const pending = oracle.pending.at(-1) ?? [];
      for (const [imp, row] of rasters.entries()) {
        for (const [layer, raster] of row.entries()) {
          const increment = pending.some((entry) => entry.imp === imp && entry.layer === layer) ? 1 : 0;
          expect(raster.close.mock.calls.length, `cleanup ${imp}.${layer}`).toBe(before[imp]![layer]! + increment);
        }
      }
    }
  } catch (error) {
    cleanupErrors.push(error);
  } finally {
    errors.mockRestore();
  }
  if (failed && cleanupErrors.length)
    throw new AggregateError([originalError, ...cleanupErrors], 'scenario and cleanup both failed', {
      cause: originalError,
    });
  if (failed) throw originalError;
  if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'scenario cleanup failed');
  return output!;
}

function closeCounts(list: Raster[]) {
  return list.map((raster) => raster.close.mock.calls.length);
}

async function verify(name: string, scenario: Scenario, oracle: Oracle) {
  const outcome = await run(scenario, oracle);

  scenario.imports.forEach((plan, imp) => {
    const expected = oracle.expected[imp]!;
    const got = outcome.outcomes[imp]!;
    const label = `${name} import ${imp}`;
    expect(got.state, label).toBe(expected.kind);
    const publications = outcome.publications[imp]!;
    expect(publications, `${label} publication callbacks`).toHaveLength(expected.kind === 'true' ? 1 : 0);
    if (expected.kind === 'true') {
      const published = publications[0]!;
      expect(published.receipt, `${label} accepted document receipt`).toBe(published.currentDocument);
      const expectedBitmaps = [outcome.borrowed[imp]!, ...outcome.rasters[imp]!];
      expect(published.bitmaps).toHaveLength(expectedBitmaps.length);
      expect(published.sourceBitmaps).toHaveLength(expectedBitmaps.length);
      expectedBitmaps.forEach((bitmap, layer) => {
        expect(published.bitmaps[layer], `${label} bitmap ${layer}`).toBe(bitmap);
        expect(published.sourceBitmaps[layer], `${label} source bitmap ${layer}`).toBe(bitmap);
      });
    }
    if (expected.kind === 'rejected') {
      // Several layers may refuse; the import reports the first refusing layer, never a close failure.
      expect(got.reason, label).toBe(outcome.decodeFailures[imp]![expected.failedLayer]);
    }

    const closes = outcome.rasterCloseCounts[imp]!;
    if (expected.kind === 'true') {
      // Published: the document owns each raster and releases it once when it goes (provider unmount at the latest).
      expect(closes, `${label} published rasters`).toEqual(plan.refuses.map(() => 1));
      expect(outcome.borrowed[imp]!.close, `${label} borrowed`).toHaveBeenCalledTimes(1);
    } else {
      // Abandoned: each raster that was created is closed exactly once, a refused layer made none, the borrowed one is never touched.
      expect(closes, `${label} abandoned rasters`).toEqual(
        plan.refuses.map((_, layer) => (expected.closed.includes(layer) ? 1 : 0) + oracle.retried[imp]![layer]!)
      );
      expect(outcome.borrowed[imp]!.close, `${label} borrowed`).not.toHaveBeenCalled();
    }
  });

  // The independent model predicts debt after each event, including before any later admission retries it.
  expect(outcome.observedDebt, name).toEqual(oracle.pending.map((pending) => pending.length > 0));

  // A call on a torn-down editor resolved false and decoded nothing (the run asserts the latter per call).
  for (const resolved of outcome.firstLateOutcomes) expect(resolved, name).toBe(false);
  // A torn-down editor's document is exactly what it was when it went.
  outcome.providers.forEach((provider, prov) => {
    const frozen = outcome.documentAtTeardown[prov];
    if (frozen !== null) expect(provider.result.current.store.getCurrentState().documentId, name).toBe(frozen);
  });
}

describe('the layered import lifetime agrees with an independent model', () => {
  const stats = {
    true: 0,
    tornAtCall: 0,
    tornAtSettle: 0,
    overtaken: 0,
    rejected: 0,
    aggregated: 0,
    single: 0,
    late: 0,
    refused: 0,
    retried: 0,
  };
  for (let seed = 1; seed <= SCENARIOS; seed++) {
    const scenario = generate(seed);
    const oracle = predict(scenario);
    for (const expected of oracle.expected) {
      if (expected.kind === 'true') stats.true++;
      else if (expected.kind === 'rejected') stats.rejected++;
      else if (expected.reason === 'torn-down-at-call') stats.tornAtCall++;
      else if (expected.reason === 'refused-at-call') stats.refused++;
      else if (expected.reason === 'torn-down-at-settle') stats.tornAtSettle++;
      else stats.overtaken++;
    }
    scenario.imports.forEach((plan, imp) => {
      const expected = oracle.expected[imp]!;
      if (
        expected.kind === 'true' ||
        (expected.kind === 'false' && ['torn-down-at-call', 'refused-at-call'].includes(expected.reason))
      )
        return;
      const throwing = expected.closed.filter((layer) => plan.closeThrows[layer]).length;
      if (throwing > 1) stats.aggregated++;
      else if (throwing === 1) stats.single++;
    });
    stats.late += oracle.effective.filter((step) => step.op === 'late').length;
    stats.retried += oracle.retried.flat().reduce((sum, count) => sum + count, 0);

    it(`seed ${seed}: ${scenario.providers} provider(s), ${scenario.imports.length} import(s), ${scenario.ops.length} events`, async () => {
      await verify(`seed ${seed}`, scenario, oracle);
    });
  }

  it("several refused layers: the first refusing layer is the import's error, no later layer starts and the raster already made closes", async () => {
    const scenario: Scenario = {
      providers: 1,
      imports: [
        {
          prov: 0,
          refuses: [false, true, false, true],
          closeThrows: [true, false, true, false],
        },
      ],
      ops: [
        { op: 'start', imp: 0 },
        { op: 'settle', imp: 0, layer: 0 },
        { op: 'settle', imp: 0, layer: 1 },
        { op: 'settle', imp: 0, layer: 2 },
        { op: 'settle', imp: 0, layer: 3 },
      ],
    };
    const oracle = predict(scenario);
    expect(oracle.expected).toEqual([{ kind: 'rejected', failedLayer: 1, closed: [0] }]);
    expect(oracle.started).toEqual([2]);
    await verify('several refusals', scenario, oracle);
  });

  it('the generated scenarios reach every branch of the oracle, so a quiet generator cannot hide a regression', () => {
    expect(stats.true, 'true').toBeGreaterThanOrEqual(8);
    expect(stats.tornAtCall, 'tornAtCall').toBeGreaterThanOrEqual(2);
    expect(stats.tornAtSettle, 'tornAtSettle').toBeGreaterThanOrEqual(4);
    expect(stats.overtaken, 'overtaken').toBeGreaterThanOrEqual(4);
    expect(stats.rejected, 'rejected').toBeGreaterThanOrEqual(6);
    expect(stats.single, 'single').toBeGreaterThanOrEqual(4);
    expect(stats.aggregated, 'aggregated').toBeGreaterThanOrEqual(2);
    expect(stats.late, 'late').toBeGreaterThanOrEqual(6);
    expect(stats.refused, 'refused').toBeGreaterThanOrEqual(8);
    expect(stats.retried, 'retried').toBeGreaterThanOrEqual(3);
  });
});

describe('a provider torn down while the user is asked again about discarding the document', () => {
  /** An import whose approval has gone stale, so it must renew (and wait for the answer) before it may replace the document. */
  async function importAwaitingRenewal(contentStaysCurrent = true) {
    const provider = mountProvider();
    const source = { ...size } as unknown as HTMLCanvasElement;
    const owned: Raster = { ...size, close: vi.fn() };
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn((input: unknown) => Promise.resolve(input === source ? owned : { ...size, close: vi.fn() }))
    );
    let answer!: (yes: boolean) => void;
    let current = false;
    const renew = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          answer = (yes) => {
            current = yes && contentStaysCurrent;
            resolve(yes);
          };
        })
    );
    const outcome: Outcome = { state: 'pending' };
    await act(async () => {
      provider.result.current.app
        .setImageFromUpload(
          {
            fileName: 'renewal.psd',
            document: { size, warnings: [], layers: { top: imageLayer('top', 0, source) } },
          },
          { approval: { isCurrent: () => current, renew } }
        )
        .then(
          (value) => {
            outcome.state = value ? 'true' : 'false';
          },
          (reason: unknown) => {
            outcome.state = 'rejected';
            outcome.reason = reason;
          }
        );
    });
    await drain();
    return { provider, owned, outcome, renew, answer: (yes: boolean) => answer(yes) };
  }

  it('control: a yes while the editor is still mounted opens the document', async () => {
    const { provider, owned, outcome, renew, answer } = await importAwaitingRenewal();
    expect(renew).toHaveBeenCalledTimes(1);
    expect(outcome.state).toBe('pending');

    await act(async () => answer(true));
    await drain();

    expect(outcome.state).toBe('true');
    expect(provider.result.current.store.documentId).not.toBe('old-document');
    expect(owned.close).not.toHaveBeenCalled();
    provider.unmount();
  });

  it.each([
    ['the content is still current', true],
    ['the content changed again, so the old answer no longer counts', false],
  ])(
    'an editor torn down during the question opens nothing, even when the answer is yes, and closes its rasters once (%s)',
    async (_name, contentStaysCurrent) => {
      const { provider, owned, outcome, renew, answer } = await importAwaitingRenewal(contentStaysCurrent);
      const documentBefore = provider.result.current.store.getCurrentState().documentId;

      provider.unmount();
      await act(async () => answer(true));
      await drain();

      // The dead editor is never asked a second time.
      expect(renew).toHaveBeenCalledTimes(1);
      expect(outcome.state).toBe('false');
      expect(owned.close).toHaveBeenCalledTimes(1);
      expect(provider.result.current.store.getCurrentState().documentId).toBe(documentBefore);
    }
  );
});
