import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { useLayoutEffect } from 'react';

import { FillToolArea } from '../FillToolArea.tsx';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useHistory } from '../../../contexts/useHistory.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { pageView, openPhysicalScope, resetOpenPhysicalScopeForTests } from '../../../contexts/open-physical-scope.ts';
import type { FillToolArgs } from '../../../tools/fill.ts';
import type { Pos } from '../../../contexts/general-types.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../../__tests__/fixtures/pixelCanvas.ts';
import {
  armCanvasFaults,
  canvasSite,
  disarmCanvasFaults,
  firedCanvasFaults,
  installFaultCanvas,
  reachableCanvases,
  releasedOncePerSide,
  type CanvasFault,
} from '../../../__tests__/fixtures/canvasFaults.ts';
import {
  releasedAfterLastUse,
  setCanvasFaults,
  TrackedCanvas,
  usesAfterRelease,
} from '../../../__tests__/fixtures/trackedCanvas.ts';

/**
 * A Paint Bucket or Magic Eraser click asks its question through scratch surfaces: a composite of the visible layers, a
 * readback of the active layer, a readback inside the fill. Whatever happens when those surfaces are given back, the answer
 * of the question and the error that ended it are what the user and the log see. Over the real store and the real tool
 * area, with a fault planted on either side of the release; the seeded twins at the end run the same click with and
 * without the release faults and compare everything observable (set FILL_RELEASE_SEEDS for a long run).
 *
 * The surfaces are told apart by the function that made them, which the fixture records, so that a missing release shows up
 * as one named surface and not as a count that moves when an unrelated surface is later fixed.
 */

const SEEDS = Number(process.env.FILL_RELEASE_SEEDS ?? '60');
const toolState = vi.hoisted((): { toolArgs: unknown } => ({ toolArgs: null }));
vi.mock('../../../contexts/useCurrentTool.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/useCurrentTool.tsx')>();
  return { ...actual, useCurrentTool: () => ({ toolArgs: toolState.toolArgs }) };
});
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
  }),
}));

const SIZE = { width: 8, height: 6 };
const WHITE = [255, 255, 255, 255];
const GREEN = [0, 255, 0, 255];
const BLACK = [0, 0, 0, 255];
const CLEAR = [0, 0, 0, 0];
const full: Pos = { x: 0, y: 0, ...SIZE };
const SCRATCH = new Set(['readLayerPixels', 'readSourcePixels', 'composeDocumentSample']);

const raster = (width: number, height: number, colour: (x: number, y: number) => number[]) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(colour(x, y), (y * width + x) * 4);
  return bitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
};

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
  history: ReturnType<typeof useHistory>;
};
const probeRef: { current: Probe | null } = { current: null };
const ProbeHost = () => {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  const history = useHistory();
  useLayoutEffect(() => {
    probeRef.current = { store, dispatch, layers, history };
  });
  return null;
};
const now = () => probeRef.current!;
const run = (action: () => unknown) =>
  act(async () => {
    await action();
  });

/**
 * A surface the renderer could not empty is owed to the page until a retry settles it (PEWORK-1952). Lift the fault the
 * test planted, settle what is owed, and start the next click from a page that owes nothing.
 */
function settleWhatIsOwed() {
  disarmCanvasFaults();
  setCanvasFaults({});
  openPhysicalScope().retryUnsettledMemory();
  expect(openPhysicalScope().hasUnsettledMemory()).toBe(false);
  resetOpenPhysicalScopeForTests();
}

/** A white background whose last row is green, a layer with a black column at x = 3, and an empty active layer. */
async function openDocument(paintPos: Pos = full) {
  settleWhatIsOwed();
  const tree = () => (
    <StoreProvider>
      <ProbeHost />
      <FillToolArea className="fill-area" />
    </StoreProvider>
  );
  const view = render(tree());
  act(() => {
    now().store.canvasRef.current = document.createElement('canvas');
    now().store.toolOverlayRef.current = document.createElement('canvas');
    now().store.previewLayers.current = {};
  });
  const add = async (name: string, pos: Pos, colour: (x: number, y: number) => number[], isBedrock = false) => {
    await run(() =>
      now().layers.createLayerFromBitmap(
        {
          bitmap: raster(pos.width, pos.height, colour),
          name,
          pos,
          isBedrock,
          ...(isBedrock ? { size: SIZE } : {}),
        } as never,
        isBedrock
      )
    );
    return now().store.activeLayerId!;
  };
  await add('Background', full, (_x, y) => (y === 5 ? GREEN : WHITE), true);
  await add('lines', full, (x) => (x === 3 ? BLACK : CLEAR));
  const paint = await add('paint', paintPos, () => CLEAR);
  act(() => now().dispatch({ type: 'SET_COLOR', payload: '#ff0000' }));
  const area = view.container.querySelector('.fill-area') as HTMLDivElement;
  return {
    paint,
    click: (x: number, y: number) => run(() => fireEvent.pointerDown(area, { button: 0, clientX: x, clientY: y })),
    arm: (args: FillToolArgs) => {
      toolState.toolArgs = args;
      view.rerender(tree());
    },
    unmount: () => view.unmount(),
  };
}
type Env = Awaited<ReturnType<typeof openDocument>>;

const bucket = (overrides: Partial<FillToolArgs> = {}): FillToolArgs => ({
  toolName: 'paint-bucket',
  tolerance: 0,
  contiguous: true,
  alpha: 1,
  color: '#000000',
  pos: { x: 0, y: 0 },
  sampleAllLayers: true,
  ...overrides,
});
const eraser = (overrides: Partial<FillToolArgs> = {}): FillToolArgs => ({
  toolName: 'magic-eraser',
  tolerance: 0,
  contiguous: true,
  alpha: 1,
  color: '#000000',
  pos: { x: 0, y: 0 },
  ...overrides,
});

const pixelsOf = (id: string) => {
  const layer = now().store.layers[id]!;
  return Array.from(readPixelSource(layer.tmpCanvas ?? layer.bitmap)!.data).join(',');
};

let made: readonly TrackedCanvas[] = [];
let consoleError: MockInstance<Console['error']>;
let uncaught: string[] = [];
const onWindowError = (event: ErrorEvent) => {
  uncaught.push(String(event.error?.message ?? event.message));
  event.preventDefault();
};
beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  made = installFaultCanvas({ cpuSelectionMask: true });
  uncaught = [];
  window.addEventListener('error', onWindowError);
});
afterEach(() => {
  settleWhatIsOwed();
  window.removeEventListener('error', onWindowError);
  resetDocumentGestures();
  disarmCanvasFaults();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const errorTexts = () =>
  consoleError.mock.calls.map((call) =>
    call
      .map((part: unknown) => (part instanceof Error ? `${part.name}: ${part.message}` : String(part)))
      .join(' | ')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>')
  );

type Seen = {
  entries: number;
  initialPixels: string;
  pixels: string;
  debt: boolean;
  errors: string[];
  uncaught: string[];
  fired: readonly string[];
  /** Scratch surfaces the click made that nothing holds and that were not given back, each side once. */
  notGivenBack: string[];
  /** Scratch surfaces given back before their last use. */
  givenBackEarly: string[];
  /** Scratch surfaces, as `site#ordinal` in the order made. */
  scratch: string[];
  usesAfterRelease: string[];
};

async function click(env: Env, at: [number, number], faults: readonly CanvasFault[]): Promise<Seen> {
  const before = now().store.history.length;
  const initialPixels = pixelsOf(env.paint);
  consoleError.mockClear();
  uncaught = [];
  made = installFaultCanvas({ cpuSelectionMask: true });
  armCanvasFaults(faults);
  try {
    await env.click(at[0], at[1]);
  } finally {
    disarmCanvasFaults();
  }
  const held = reachableCanvases(now().store);
  const scratch = made.filter((canvas) => SCRATCH.has(canvasSite(canvas) ?? ''));
  const label = (canvas: TrackedCanvas) => `${canvasSite(canvas)}#${canvas.index}`;
  const free = scratch.filter((canvas) => !held.has(canvas));
  return {
    entries: now().store.history.length - before,
    initialPixels,
    pixels: pixelsOf(env.paint),
    debt: openPhysicalScope().hasUnsettledMemory(),
    errors: errorTexts(),
    uncaught: [...uncaught],
    fired: firedCanvasFaults(),
    notGivenBack: free.filter((canvas) => !releasedOncePerSide(canvas)).map(label),
    givenBackEarly: free.filter((canvas) => !releasedAfterLastUse(canvas)).map(label),
    scratch: scratch.map(label),
    usesAfterRelease: usesAfterRelease(made),
  };
}

const CLICKS: [string, FillToolArgs][] = [
  ['Paint Bucket, All Layers, contiguous', bucket()],
  ['Paint Bucket, All Layers, every colour', bucket({ contiguous: false, tolerance: 255 })],
  ['Paint Bucket, the active layer', bucket({ sampleAllLayers: false })],
  ['Magic Eraser', eraser()],
];
const RESIZE = [
  ['the width', 'badWidthAll'],
  ['the height', 'badHeightAll'],
  ['both sides', 'badAll'],
] as const;
const RESIZE_TEXT = 'cannot be resized';

describe('a fill click that finishes', () => {
  it.each(CLICKS)('%s: gives every scratch surface back once per side, after its last use', async (_name, args) => {
    const env = await openDocument();
    env.arm(args);

    const seen = await click(env, [0, 0], []);

    expect(seen.entries).toBe(1);
    expect(seen.errors).toEqual([]);
    expect(seen.scratch.length).toBeGreaterThanOrEqual(2);
    expect(seen.notGivenBack).toEqual([]);
    expect(seen.givenBackEarly).toEqual([]);
    expect(seen.usesAfterRelease).toEqual([]);
  });
});

describe('a fill click whose scratch surfaces cannot be resized', () => {
  it.each(CLICKS.flatMap(([name, args]) => RESIZE.map(([side, kind]) => [name, side, args, kind] as const)))(
    '%s: refuses before commit when %s remains owed, then a fresh click succeeds',
    async (_name, _side, args, kind) => {
      const clean = await openDocument();
      clean.arm(args);
      const expected = await click(clean, [0, 0], []);
      clean.unmount();

      const env = await openDocument();
      env.arm(args);
      const seen = await click(env, [0, 0], [{ kind }]);
      expect(seen.debt).toBe(true);
      expect(seen.entries).toBe(0);
      expect(seen.pixels).toBe(seen.initialPixels);
      expect(seen.uncaught).toEqual([]);
      expect(seen.notGivenBack).toEqual([]);
      expect(seen.usesAfterRelease).toEqual([]);
      const next = openPhysicalScope().holdHeavy('independent producer after fault is lifted');
      expect(next).not.toBeNull();
      next?.();
      expect(openPhysicalScope().hasUnsettledMemory()).toBe(false);
      const fresh = await click(env, [0, 0], []);
      expect(fresh.entries).toBe(expected.entries);
      expect(fresh.pixels).toBe(expected.pixels);
      expect(fresh.errors).toEqual(expected.errors);
    }
  );
});

describe('a fill click that meets a fault in one of its scratch surfaces', () => {
  const KINDS = ['construct', 'nullContext', 'read', 'draw'] as const;

  it.each(CLICKS)(
    '%s: each fault leaves no scratch surface behind and the resize failures stay invisible',
    async (_name, args) => {
      const clean = await openDocument();
      clean.arm(args);
      expect((await click(clean, [0, 0], [])).scratch.length).toBeGreaterThanOrEqual(2);
      clean.unmount();
      const problems: string[] = [];
      let landed = 0;
      // The clean click made at most this many canvases; every ordinal below it is a candidate.
      for (let ordinal = 0; ordinal < 12; ordinal++) {
        for (const kind of KINDS) {
          const results: Seen[] = [];
          for (const release of [[], [{ kind: 'badAll' }]] as CanvasFault[][]) {
            const env = await openDocument();
            env.arm(args);
            results.push(await click(env, [0, 0], [{ kind, ordinal }, ...release]));
            env.unmount();
          }
          const [plain, twin] = results as [Seen, Seen];
          if (plain.fired.length === 0) continue;
          landed += 1;
          const at = `${kind}#${ordinal}`;
          for (const [name, seen] of [
            ['plain', plain],
            ['with resize faults', twin],
          ] as const) {
            if (seen.uncaught.length) problems.push(`${at} ${name}: the click threw ${seen.uncaught}`);
            if (seen.notGivenBack.length)
              problems.push(`${at} ${name}: not given back once per side: ${seen.notGivenBack}`);
            if (seen.givenBackEarly.length)
              problems.push(`${at} ${name}: given back before its last use: ${seen.givenBackEarly}`);
            if (seen.entries > 1) problems.push(`${at} ${name}: ${seen.entries} history entries`);
          }
          // PEWORK-1952: a presentation snapshot with no 2D context that will not empty is not replaced by a second surface
          // beside it. The redraw keeps what the display shows and says so once; nothing else about the click moves.
          const refusedPresentation = 'Unable to publish runtime layer presentation';
          const visible = (seen: Seen, allowRefusedPresentation = false) =>
            JSON.stringify({
              entries: seen.entries,
              pixels: seen.pixels,
              errors: allowRefusedPresentation
                ? seen.errors.filter((text) => text !== refusedPresentation)
                : seen.errors,
              uncaught: seen.uncaught,
            });
          if (twin.errors.filter((text) => text === refusedPresentation).length > 1)
            problems.push(`${at}: the refused presentation was reported more than once`);
          if (twin.debt && twin.entries === 0) {
            if (twin.pixels !== twin.initialPixels) problems.push(`${at}: refused click changed pixels`);
            if (
              twin.fired.includes(`${kind}#${ordinal}`) &&
              !twin.errors.some((text) => plain.errors.some((original) => original === text)) &&
              plain.errors.length > 0
            )
              problems.push(`${at}: reached primary error was not preserved`);
          } else if (visible(plain) !== visible(twin, kind === 'nullContext')) {
            problems.push(
              `${at}: resize failures changed an accepted result: ${visible(plain)} became ${visible(twin)}`
            );
          }
          if (twin.errors.some((text) => text.includes(RESIZE_TEXT)))
            problems.push(`${at}: a resize error reached the log`);
        }
      }
      expect(problems).toEqual([]);
      expect(landed).toBeGreaterThanOrEqual(8);
    }
  );

  it('answers aloud, with no history, and names the composite when the All Layers composite has no 2D context', async () => {
    const env = await openDocument();
    env.arm(bucket());
    const seen = await click(env, [0, 0], [{ kind: 'nullContext', ordinal: 0 }]);

    expect(seen.fired).toEqual(['nullContext#0']);
    expect(seen.entries).toBe(0);
    expect(seen.errors.join('\n')).toContain('No 2D context for the document composite');
    expect(seen.notGivenBack).toEqual([]);
  });

  it('names the draw that failed when the All Layers composite cannot be drawn, even if it cannot be resized', async () => {
    const env = await openDocument();
    env.arm(bucket());
    const seen = await click(env, [0, 0], [{ kind: 'draw', ordinal: 0 }, { kind: 'badAll' }]);

    expect(seen.entries).toBe(0);
    expect(seen.errors.join('\n')).toContain('draw refused');
    expect(seen.errors.join('\n')).not.toContain(RESIZE_TEXT);
    expect(seen.notGivenBack).toEqual([]);
  });
});

describe('redoing a recorded All Layers fill when the scratch surfaces cannot be resized', () => {
  it('is refused, keeps the layer and the cursor, and lands once the surface is given back (PEWORK-2388)', async () => {
    const env = await openDocument();
    env.arm(bucket());
    const start = pixelsOf(env.paint);
    await click(env, [0, 0], []);
    const filled = pixelsOf(env.paint);
    expect(filled).not.toBe(start);
    await run(() => now().history.undo());
    expect(pixelsOf(env.paint)).toBe(start);
    const cursor = now().store.historyIndex;

    made = installFaultCanvas({ cpuSelectionMask: true });
    armCanvasFaults([{ kind: 'badAll' }]);
    await run(() => now().history.redo());
    disarmCanvasFaults();

    expect(pixelsOf(env.paint)).toBe(start);
    expect(now().store.historyIndex).toBe(cursor);

    expect(pageView().retryUnsettledMemory()).toBe(false);
    await run(() => now().history.redo());

    expect(pixelsOf(env.paint)).toBe(filled);
    expect(now().store.historyIndex).toBe(cursor + 1);
  });
});

const mulberry = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

describe('seeded clicks', () => {
  it(`keeps accepted results and refuses unsettled preflight without changing pixels: ${SEEDS} seeds`, async () => {
    const problems: string[] = [];
    let faultedTwins = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const rand = mulberry(seed);
      const pick = <T,>(items: readonly T[]) => items[Math.floor(rand() * items.length)]!;
      const paintPos: Pos =
        rand() < 0.5
          ? full
          : {
              x: Math.floor(rand() * 6) - 1,
              y: Math.floor(rand() * 4) - 1,
              width: 2 + Math.floor(rand() * 6),
              height: 2 + Math.floor(rand() * 4),
            };
      const base = rand() < 0.3 ? eraser() : bucket({ sampleAllLayers: rand() < 0.6 });
      const args: FillToolArgs = {
        ...base,
        tolerance: pick([0, 0, 10, 60, 255]),
        contiguous: rand() < 0.6,
        alpha: pick([1, 1, 0.5]),
      };
      const at: [number, number] = [Math.floor(rand() * 10) - 1, Math.floor(rand() * 8) - 1];
      const primary: CanvasFault[] = pick([
        [],
        [],
        [{ kind: 'draw', ordinal: Math.floor(rand() * 4) }],
        [{ kind: 'read', ordinal: Math.floor(rand() * 4) }],
        [{ kind: 'nullContext', ordinal: Math.floor(rand() * 4) }],
        [{ kind: 'construct', ordinal: Math.floor(rand() * 4) }],
      ] as CanvasFault[][]);
      const release: CanvasFault[] = pick([
        [],
        [{ kind: 'badAll' }],
        [{ kind: 'badWidthAll' }],
        [{ kind: 'badHeightAll' }],
        [
          { kind: 'badBoth', ordinal: Math.floor(rand() * 7) },
          { kind: 'badWidth', ordinal: Math.floor(rand() * 7) },
        ],
      ] as CanvasFault[][]);

      const plainEnv = await openDocument(paintPos);
      plainEnv.arm(args);
      const plain = await click(plainEnv, at, primary);
      plainEnv.unmount();
      const twinEnv = await openDocument(paintPos);
      twinEnv.arm(args);
      const twin = await click(twinEnv, at, [...primary, ...release]);
      twinEnv.unmount();
      if (release.length > 0) faultedTwins += 1;

      const seen = (value: Seen) =>
        JSON.stringify({
          entries: value.entries,
          pixels: value.pixels,
          uncaught: value.uncaught,
          errors: value.errors.filter((text) => !text.includes(RESIZE_TEXT)),
        });
      if (twin.debt && twin.entries === 0) {
        if (twin.pixels !== twin.initialPixels) problems.push(`seed ${seed}: refused click changed pixels`);
        if (twin.uncaught.length) problems.push(`seed ${seed}: refused click threw ${twin.uncaught}`);
        const reachedPrimary = primary.some(
          (fault) => 'ordinal' in fault && twin.fired.includes(`${fault.kind}#${fault.ordinal}`)
        );
        if (reachedPrimary && plain.errors.some((error) => !twin.errors.includes(error)))
          problems.push(`seed ${seed}: reached primary diagnostic changed: ${plain.errors} / ${twin.errors}`);
      } else if (seen(plain) !== seen(twin)) {
        problems.push(`seed ${seed}: ${seen(plain)} became ${seen(twin)}`);
      }
      if (twin.errors.some((text) => text.includes(RESIZE_TEXT)))
        problems.push(`seed ${seed}: the resize error reached the log`);
      if (twin.notGivenBack.length || plain.notGivenBack.length)
        problems.push(`seed ${seed}: not given back once per side: ${plain.notGivenBack} / ${twin.notGivenBack}`);
    }
    expect(problems).toEqual([]);
    expect(faultedTwins).toBeGreaterThan(0);
  }, 120_000);
});
