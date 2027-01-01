/**
 * PEWORK-2179: Image Size and Delete Cropped Pixels make one private canvas per layer they change, and are all or
 * nothing. When a later layer fails they give back what they made with `retireCanvas`, which does not look at the
 * result. A canvas whose reset throws or is ignored keeps its backing, the factory unwinds with the only reference to
 * it, and the page is never told: nothing can retry it and heavy work is admitted beside it. The read-only tile of the
 * "is there anything to delete" scan is dropped the same way.
 *
 * `it.fails` states the custody `retireScratch` already gives a read raster: the page owes the canvas, refuses heavy
 * work, and frees it on a retry. Make each ordinary once it holds. Neither assertion names the receipt the page files
 * the canvas under, so any owner that registers it satisfies them. `retire-canvas.ts` still names garbage collection
 * as the final owner of a refused reset.
 *
 * The ordinary cases run the same schedules and stay green after a fix. They, not hooks, prove the setup: `it.fails`
 * also inverts a hook that throws.
 *
 * Only the factory functions are driven. The Image Size and crop commands, History replay and the mounted same-frame
 * Delete Cropped Pixels (PEWORK-1652) are not covered.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  armCanvasFaults,
  type CanvasFault,
  disarmCanvasFaults,
  FaultCanvas,
  firedCanvasFaults,
  installFaultCanvas,
  releaseAttempts,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { clipLayersToFrame, hasCroppedPixels } from '../delete-cropped.ts';
import { resizeLayers } from '../image-size.ts';
import type { LayersRecord } from '../layer-types.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';

type ResetMode = 'throws' | 'is ignored';
type ResetFault = { mode: ResetMode; ordinals: readonly number[] };

/** The canvases made since `arm`, which are the ones the code under test owns. */
const made: FaultCanvas[] = [];
/** Ordinals, counted from `arm`, of the canvases that silently keep their size when emptied. */
const ignored = new Set<number>();
let armed = false;

class ScheduledCanvas extends FaultCanvas {
  constructor(width: number, height: number) {
    super(width, height);
    if (!armed) return;
    made.push(this);
    for (const side of ['width', 'height'] as const) {
      const own = Object.getOwnPropertyDescriptor(this, side)!;
      Object.defineProperty(this, side, {
        configurable: true,
        get: own.get,
        set: (value: number) => {
          if (value === 0 && ignored.has(this.ordinal)) this.record(`set-${side}:0`);
          else own.set!(value);
        },
      });
    }
  }
}

function arm(initializer: readonly CanvasFault[], reset?: ResetFault) {
  const refused: CanvasFault[] =
    reset?.mode === 'throws' ? reset.ordinals.map((ordinal) => ({ kind: 'badBoth', ordinal })) : [];
  if (reset?.mode === 'is ignored') reset.ordinals.forEach((ordinal) => ignored.add(ordinal));
  armCanvasFaults([...initializer, ...refused]);
  made.length = 0;
  armed = true;
}

function lift() {
  disarmCanvasFaults();
  ignored.clear();
}

beforeEach(() => {
  armed = false;
  made.length = 0;
  installFaultCanvas();
  vi.stubGlobal('OffscreenCanvas', ScheduledCanvas);
  // A page that owes a canvas logs each reset it could not confirm.
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  lift();
  openPhysicalScope().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const live = (canvases: readonly FaultCanvas[]) =>
  canvases.filter(({ width, height }) => width > 0 || height > 0).map(({ ordinal }) => ordinal);

const LETTERS: Record<string, string> = { '255,0,0,255': 'R', '0,255,0,255': 'G', '0,0,255,255': 'B', '0,0,0,0': '.' };

/** The pixels of a canvas, a row per string. */
function picture(canvas: unknown): string[] {
  const { width, height } = canvas as OffscreenCanvas;
  const { data } = (canvas as OffscreenCanvas).getContext('2d')!.getImageData(0, 0, width, height);
  return Array.from({ length: height }, (_row, row) =>
    Array.from({ length: width }, (_column, column) => {
      const at = (row * width + column) * 4;
      return LETTERS[data.slice(at, at + 4).join()] ?? '?';
    }).join('')
  );
}

const solid = (width: number, height: number, letter: string) =>
  Array.from({ length: height }, () => letter.repeat(width));

function raster(width: number, height: number, colour: string) {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d')!;
  context.fillStyle = colour;
  context.fillRect(0, 0, width, height);
  return canvas;
}

/** A visible and a hidden layer that both operations rebuild, then one a crop leaves alone. */
function threeLayers() {
  const sources = {
    bottom: raster(4, 3, '#ff0000'),
    hidden: raster(5, 3, '#00ff00'),
    inside: raster(2, 1, '#0000ff'),
  };
  const layer = (id: keyof typeof sources, x: number, y: number, visible = true) =>
    createMockLayer({
      id,
      name: id,
      visible,
      bitmap: sources[id],
      pos: { x, y, width: sources[id].width, height: sources[id].height },
    });
  const layers: LayersRecord = {
    bottom: layer('bottom', 0, 0),
    hidden: layer('hidden', -1, 0, false),
    inside: layer('inside', 1, 1),
  };
  return { layers, sources };
}

function expectBorrowedUntouched({ layers, sources }: ReturnType<typeof threeLayers>) {
  for (const [id, source] of Object.entries(sources)) {
    expect(layers[id]!.bitmap).toBe(source);
    expect(releaseAttempts(source as never)).toEqual({ width: 0, height: 0 });
  }
  expect(picture(sources.bottom)).toEqual(solid(4, 3, 'R'));
  expect(picture(sources.hidden)).toEqual(solid(5, 3, 'G'));
  expect(picture(sources.inside)).toEqual(solid(2, 1, 'B'));
}

type Operation = {
  name: string;
  run: (layers: LayersRecord) => LayersRecord;
  missingContext: string;
  /** Every layer the operation rebuilds, with its pixels. The others must come back as the same object. */
  pictures: Record<string, string[]>;
};

const OPERATIONS: Operation[] = [
  {
    name: 'Image Size',
    run: (layers) =>
      resizeLayers(layers, { x: 0, y: 0, width: 4, height: 3 }, { x: 0, y: 0, width: 8, height: 6 }, 'nearest'),
    missingContext: 'A 2D canvas context is required to resample a layer',
    pictures: { bottom: solid(8, 6, 'R'), hidden: solid(10, 6, 'G'), inside: solid(4, 2, 'B') },
  },
  {
    name: 'Delete Cropped Pixels',
    run: (layers) => clipLayersToFrame(layers, { x: 1, y: 0, width: 2, height: 2 }),
    missingContext: 'A 2D canvas context is required to delete cropped pixels',
    pictures: { bottom: ['.RR.', '.RR.', '....'], hidden: ['..GG.', '..GG.', '.....'] },
  },
];

/** Runs the operation unfaulted and checks what it publishes. */
function expectHealthyRun(operation: Operation, input: ReturnType<typeof threeLayers>) {
  arm([]);
  const result = operation.run(input.layers);
  expect(Object.keys(result)).toEqual(Object.keys(input.layers));
  expect(made).toHaveLength(Object.keys(operation.pictures).length);
  for (const [id, layer] of Object.entries(result)) {
    const expected = operation.pictures[id];
    if (!expected) {
      expect(layer).toBe(input.layers[id]);
      continue;
    }
    expect(layer.tmpCanvas).toBe(layer.bitmap);
    expect(picture(layer.tmpCanvas)).toEqual(expected);
    expect(layer.visible).toBe(input.layers[id]!.visible);
  }
  for (const canvas of made) expect(releaseAttempts(canvas)).toEqual({ width: 0, height: 0 });
  expectBorrowedUntouched(input);
}

const INITIALIZER_FAULTS = [
  { label: 'gets no context', kind: 'nullContext', message: null },
  { label: 'context throws', kind: 'contextThrows', message: 'context refused' },
  { label: 'draw throws', kind: 'draw', message: 'draw refused' },
] as const;

const TARGETS = [
  { label: 'the earlier output', ordinals: [0] },
  { label: 'the half-made output', ordinals: [1] },
  { label: 'both outputs', ordinals: [0, 1] },
];

const FAILED_BATCHES = INITIALIZER_FAULTS.flatMap((fault) =>
  (['throws', 'is ignored'] as const).flatMap((mode) =>
    TARGETS.map(({ label, ordinals }) => ({
      name: `the second ${fault.label} and the reset of ${label} ${mode}`,
      fault,
      reset: { mode, ordinals },
    }))
  )
);

/** Fails the second canvas of the batch. It does not throw, so a case can judge what is left. */
function failBatch(operation: Operation, fault: (typeof INITIALIZER_FAULTS)[number], reset?: ResetFault) {
  const input = threeLayers();
  arm([{ kind: fault.kind, ordinal: 1 }], reset);
  let result: LayersRecord | undefined;
  let thrown: unknown;
  try {
    result = operation.run(input.layers);
  } catch (error) {
    thrown = error;
  }
  return { input, result, thrown, outputs: [...made], fired: firedCanvasFaults() };
}

function expectFailedBatch(
  operation: Operation,
  fault: (typeof INITIALIZER_FAULTS)[number],
  { input, result, thrown, outputs, fired }: ReturnType<typeof failBatch>
) {
  expect(thrown).toMatchObject({ message: fault.message ?? operation.missingContext });
  expect(result).toBeUndefined();
  expect(fired).toContain(`${fault.kind}#1`);
  expect(outputs.map(({ ordinal }) => ordinal)).toEqual([0, 1]);
  for (const canvas of outputs) {
    expect(releaseAttempts(canvas).width).toBeGreaterThan(0);
    expect(releaseAttempts(canvas).height).toBeGreaterThan(0);
  }
  expectBorrowedUntouched(input);
}

/** Whether independent heavy work would be admitted now; anything taken to find out is given back. */
function admitsHeavy() {
  const release = openPhysicalScope().holdHeavy('next heavy work');
  release?.();
  return release !== null;
}

const custody = () => {
  const heavyAdmitted = admitsHeavy();
  return { owed: openPhysicalScope().hasUnsettledMemory(), heavyAdmitted };
};

describe.each(OPERATIONS)('$name', (operation) => {
  it('publishes each rebuilt layer, borrows its sources and resets nothing', () => {
    expectHealthyRun(operation, threeLayers());
    expect(custody()).toEqual({ owed: false, heavyAdmitted: true });
  });

  it.each(INITIALIZER_FAULTS)('gives everything back when the second $label and resets work', (fault) => {
    const batch = failBatch(operation, fault);
    expectFailedBatch(operation, fault, batch);
    expect(live(batch.outputs)).toEqual([]);
    expect(custody()).toEqual({ owed: false, heavyAdmitted: true });
  });

  it.each(FAILED_BATCHES)(
    'keeps the first failure, tries every reset and succeeds afresh: $name',
    ({ fault, reset }) => {
      const batch = failBatch(operation, fault, reset);
      expectFailedBatch(operation, fault, batch);
      expect(live(batch.outputs)).toEqual(reset.ordinals);

      lift();
      expect(openPhysicalScope().retryUnsettledMemory()).toBe(false);
      const attempts = batch.outputs.map(releaseAttempts);
      openPhysicalScope().retryUnsettledMemory();
      expectHealthyRun(operation, batch.input);
      expect(batch.outputs.map(releaseAttempts)).toEqual(attempts);
    }
  );

  it.fails.each(FAILED_BATCHES)(
    'PEWORK-2179: the page owes the live canvas and refuses heavy work: $name',
    ({ fault, reset }) => {
      failBatch(operation, fault, reset);
      expect(custody()).toEqual({ owed: true, heavyAdmitted: false });
    }
  );

  it.fails.each(FAILED_BATCHES)(
    'PEWORK-2179: a retry after the fault lifts frees every canvas: $name',
    ({ fault, reset }) => {
      const { outputs } = failBatch(operation, fault, reset);
      lift();
      openPhysicalScope().retryUnsettledMemory();
      expect(live(outputs)).toEqual([]);
    }
  );
});

/** A 4x2 layer in a 2x2 frame: one strip lies outside it, so the scan reads one tile. */
function scannedLayer(pixelOutside: boolean) {
  const source = raster(4, 2, '#ff0000');
  const context = source.getContext('2d')!;
  context.clearRect(2, 0, 2, 2);
  if (pixelOutside) {
    context.fillStyle = '#00ff00';
    context.fillRect(3, 0, 1, 1);
  }
  const layers: LayersRecord = {
    only: createMockLayer({ id: 'only', bitmap: source, pos: { x: 0, y: 0, width: 4, height: 2 } }),
  };
  return { layers, source, before: picture(source) };
}

const scanHasPixels = (layers: LayersRecord) => hasCroppedPixels(layers, { x: 0, y: 0, width: 2, height: 2 });

type Scan = { label: string; pixelOutside: boolean; kind?: 'nullContext' | 'contextThrows' | 'draw' | 'read' };

/** An unreadable strip counts as holding pixels, also when it is in fact transparent. */
const SCANS: Scan[] = [
  { label: 'a visible pixel outside', pixelOutside: true },
  { label: 'a transparent outside strip', pixelOutside: false },
  { label: 'no context', pixelOutside: false, kind: 'nullContext' },
  { label: 'a context that throws', pixelOutside: false, kind: 'contextThrows' },
  { label: 'a draw that throws', pixelOutside: false, kind: 'draw' },
  { label: 'a read that throws', pixelOutside: false, kind: 'read' },
];

const STUCK_SCANS = SCANS.flatMap((scan) =>
  (['throws', 'is ignored'] as const).map((mode) => ({
    ...scan,
    name: `${scan.label} and a tile reset that ${mode}`,
    mode,
  }))
);

function runScan({ pixelOutside, kind }: Scan, mode?: ResetMode) {
  const input = scannedLayer(pixelOutside);
  arm(kind ? [{ kind, ordinal: 0 }] : [], mode && { mode, ordinals: [0] });
  const answer = scanHasPixels(input.layers);
  return { input, answer, tiles: [...made], fired: firedCanvasFaults() };
}

function expectScan({ pixelOutside, kind }: Scan, { input, answer, tiles, fired }: ReturnType<typeof runScan>) {
  expect(answer).toBe(pixelOutside || kind !== undefined);
  if (kind) expect(fired).toContain(`${kind}#0`);
  expect(tiles).toHaveLength(1);
  expect(releaseAttempts(tiles[0]!).width).toBeGreaterThan(0);
  expect(releaseAttempts(tiles[0]!).height).toBeGreaterThan(0);
  expect(releaseAttempts(input.source as never)).toEqual({ width: 0, height: 0 });
  expect(picture(input.source)).toEqual(input.before);
}

describe('the scan for pixels a crop would delete', () => {
  it.each(SCANS)('gives its tile back after $label when resets work', (schedule) => {
    const result = runScan(schedule);
    expectScan(schedule, result);
    expect(live(result.tiles)).toEqual([]);
    expect(custody()).toEqual({ owed: false, heavyAdmitted: true });
  });

  it.each(STUCK_SCANS)('tries the tile reset and reads truthfully afresh: $name', (schedule) => {
    const result = runScan(schedule, schedule.mode);
    expectScan(schedule, result);
    expect(live(result.tiles)).toEqual([0]);

    lift();
    expect(openPhysicalScope().retryUnsettledMemory()).toBe(false);
    expect(scanHasPixels(result.input.layers)).toBe(schedule.pixelOutside);
  });

  it.fails.each(STUCK_SCANS)('PEWORK-2179: the page owes the live tile and refuses heavy work: $name', (schedule) => {
    runScan(schedule, schedule.mode);
    expect(custody()).toEqual({ owed: true, heavyAdmitted: false });
  });

  it.fails.each(STUCK_SCANS)('PEWORK-2179: a retry after the fault lifts frees the tile: $name', (schedule) => {
    const { tiles } = runScan(schedule, schedule.mode);
    lift();
    openPhysicalScope().retryUnsettledMemory();
    expect(live(tiles)).toEqual([]);
  });
});
