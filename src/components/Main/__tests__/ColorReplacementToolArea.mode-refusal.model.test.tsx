import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';

import { COLOR_REPLACEMENT_INVALID_MODE, ColorReplacementToolArea } from '../ColorReplacementToolArea.tsx';
import { findToolProcessor } from '../../../tools/toolProcessors.ts';
import { defaultSettings } from '../../../tools/settings.ts';
import {
  createColorReplacementPlan,
  validateColorReplacementArgs,
  type ColorReplacementToolArgs,
} from '../../../tools/colorReplacement.ts';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import { isDocumentGestureOpen, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import {
  fieldOf,
  readPixelSource,
  stubPixelOffscreenCanvas,
  type PixelCanvas,
} from '../../../__tests__/fixtures/pixelCanvas.ts';

/**
 * A live Color Replacement Mode that names none of the four modes is refused at the press, through the
 * mounted tool area and the real processor. The oracle is written out here and does not read the component:
 *   - the valid modes are exactly 'hue', 'saturation', 'color' and 'luminosity'; an absent or null mode is
 *     the default 'color'; anything else (any type, any spelling, a prototype key) names no mode;
 *   - a press that arms a stroke with such a mode logs the refusal once, claims no document gesture, lets the
 *     pointer go, commits nothing and leaves the tool args alone, at any opacity, and nothing later in that
 *     gesture (moves, release, cancel) logs again, commits or throws;
 *   - a press that only picks the colour to replace does not use the mode and is not refused;
 *   - a valid press at zero opacity claims nothing, lets the pointer go and commits nothing (PEWORK-2261);
 *   - a valid press above zero opacity commits at its release exactly the settings seen at the press: the mode and the opacity are
 *     the press's, whatever the settings become during the drag, and a mode that turns invalid mid-drag
 *     neither throws nor refuses the stroke that is already under way;
 *   - the stroke after a refusal starts normally.
 * Set COLOR_REPLACEMENT_MODE_SEEDS to run more seeds than the default.
 */

const SIZE = 8;
const SEEDS = Number(process.env.COLOR_REPLACEMENT_MODE_SEEDS ?? 120);

const storeState = vi.hoisted((): { color: string; layers: LayersRecord; activeLayerId: string | null } => ({
  color: '#ff0000',
  layers: {},
  activeLayerId: null,
}));
const toolState = vi.hoisted(
  (): { toolArgs: Record<string, unknown>; patches: Array<{ toolName: string; patch: Record<string, unknown> }> } => ({
    toolArgs: {},
    patches: [],
  })
);
const committed = vi.hoisted(
  (): Array<{ toolArgs: Record<string, unknown>; canvas: PixelCanvas | null; threw: boolean }> => []
);

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      containerRef: { current: document.createElement('div') },
      totalSize: { width: SIZE, height: SIZE },
      get layers() {
        return storeState.layers;
      },
      get color() {
        return storeState.color;
      },
      get activeLayerId() {
        return storeState.activeLayerId;
      },
      documentId: 'mode-refusal-document',
      documentRevision: 0,
      historyIndex: 0,
      branchRevision: 0,
      getCurrentState: () => ({
        color: storeState.color,
        layers: storeState.layers,
        activeLayerId: storeState.activeLayerId,
        documentId: 'mode-refusal-document',
        documentRevision: 0,
        historyIndex: 0,
        branchRevision: 0,
        totalSize: { width: SIZE, height: SIZE },
        documentFrame: null,
      }),
      documentFrame: null,
    },
    vi.fn(),
  ],
}));

/** The commit runs the REAL registered processor, so what a stroke writes is pixels and not a call record. */
vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({
    updateLayerByTool: ({ id, toolArgs }: { id?: string; toolArgs: Record<string, unknown> }) => {
      const layer = storeState.layers[id ?? storeState.activeLayerId ?? ''];
      const processor = findToolProcessor(toolArgs.toolName as never);
      if (!processor || !layer?.bitmap) return;
      const [canvas] = processor.imageProcessor({ bitmap: layer.bitmap, size: layer.pos })(toolArgs as never);
      committed.push({ toolArgs, canvas: canvas as unknown as PixelCanvas, threw: false });
    },
  }),
}));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    toolArgs: toolState.toolArgs,
    patchToolArgs: (toolName: string, patch: unknown) => {
      toolState.patches.push({ toolName, patch: patch as Record<string, unknown> });
      toolState.toolArgs = { ...toolState.toolArgs, ...(patch as Record<string, unknown>) };
    },
  }),
}));

/**
 * Stands in for the pointer hook: a press holds the pointer, a release (or `releasePointer`) lets it go. The functions
 * are created once, as the real hook's are stable between renders; a new one per render would end every drag at the
 * first re-render.
 */
const mouseDown = { current: false };
const pointerHook = {
  isPointerDownValid: () => {
    mouseDown.current = true;
    return true;
  },
  isPointerMoveValid: () => true,
  isPointerUpValid: () => {
    mouseDown.current = false;
    return true;
  },
  releasePointer: () => {
    mouseDown.current = false;
  },
  isMouseDown: mouseDown,
  getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
};
vi.mock('../../../hooks/usePointerPosition.ts', () => ({ usePointerPosition: () => pointerHook }));

// ---- a seeded generator -----------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const VALID_MODES = ['hue', 'saturation', 'color', 'luminosity'] as const;
/** The oracle's own definition of "names a mode", kept apart from the code under test. */
const namesAMode = (mode: unknown): boolean =>
  typeof mode === 'string' && (VALID_MODES as readonly string[]).includes(mode);
/** An absent or null mode is the default. */
const isDefault = (mode: unknown): boolean => mode === undefined || mode === null;

/** What a live Mode setting can hold, valid and not, with the spellings that tempt a lookup or a coercion. */
const MODE_CORPUS: ReadonlyArray<{ label: string; value: unknown }> = [
  { label: 'hue', value: 'hue' },
  { label: 'saturation', value: 'saturation' },
  { label: 'color', value: 'color' },
  { label: 'luminosity', value: 'luminosity' },
  { label: 'undefined', value: undefined },
  { label: 'null', value: null },
  { label: 'empty string', value: '' },
  { label: 'a space', value: ' ' },
  { label: 'Color capitalised', value: 'Color' },
  { label: 'HUE upper case', value: 'HUE' },
  { label: 'color with a trailing space', value: 'color ' },
  { label: 'colour', value: 'colour' },
  { label: 'overlay', value: 'overlay' },
  { label: 'a legacy blend name', value: 'source-over' },
  { label: 'constructor', value: 'constructor' },
  { label: '__proto__', value: '__proto__' },
  { label: 'toString', value: 'toString' },
  { label: 'hasOwnProperty', value: 'hasOwnProperty' },
  { label: 'length', value: 'length' },
  { label: 'zero', value: 0 },
  { label: 'one', value: 1 },
  { label: 'NaN', value: Number.NaN },
  { label: 'Infinity', value: Number.POSITIVE_INFINITY },
  { label: 'true', value: true },
  { label: 'false', value: false },
  { label: 'an empty array', value: [] },
  { label: 'an array holding a mode', value: ['color'] },
  { label: 'an empty object', value: {} },
  { label: 'an object whose text is a mode', value: { toString: () => 'color' } },
  { label: 'a String object', value: Object('color') },
  { label: 'a symbol', value: Symbol('color') },
  { label: 'a bigint', value: 10n },
  { label: 'a function', value: () => 'color' },
  { label: 'an object with no prototype', value: Object.create(null) },
];

type Gesture = {
  armed: boolean;
  mode: unknown;
  alpha: number;
  press: { x: number; y: number };
  moves: Array<{ x: number; y: number; modeChange?: { value: unknown } }>;
  end: { kind: 'up' | 'cancel'; x: number; y: number };
};

type Scenario = {
  palette: Array<[number, number, number]>;
  over: Array<[number, number, number, number, number]>;
  sample: [number, number, number];
  gestures: Gesture[];
  tolerance: number;
  limits: 'contiguous' | 'discontinuous';
  smoothness: number;
};

function scenarioFor(seed: number): Scenario {
  const rand = mulberry32(seed * 7919 + 13);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  const channel = () => Math.floor(rand() * 52) * 5;
  const palette: Array<[number, number, number]> = [
    [channel(), channel(), channel()],
    [channel(), channel(), channel()],
  ];
  const over: Array<[number, number, number, number, number]> = [];
  for (let i = 0; i < 3; i += 1) {
    const colour = pick(palette);
    over.push([Math.floor(rand() * SIZE), Math.floor(rand() * SIZE), colour[0], colour[1], colour[2]]);
  }
  const gestures: Gesture[] = [];
  const count = 2 + Math.floor(rand() * 3);
  const coord = () => ({ x: Math.floor(rand() * SIZE), y: Math.floor(rand() * SIZE) });
  for (let i = 0; i < count; i += 1) {
    const moves: Gesture['moves'] = [];
    const moveCount = Math.floor(rand() * 4);
    for (let m = 0; m < moveCount; m += 1) {
      moves.push({ ...coord(), ...(rand() < 0.35 ? { modeChange: { value: pick(MODE_CORPUS).value } } : {}) });
    }
    gestures.push({
      // The first press may only pick the colour to replace; every later press arms a stroke.
      armed: i > 0 || rand() < 0.85,
      mode: pick(MODE_CORPUS).value,
      alpha: pick([0, 0.5, 1, 1, 1]),
      press: coord(),
      moves,
      end: { kind: rand() < 0.8 ? 'up' : 'cancel', ...coord() },
    });
  }
  return {
    palette,
    over,
    sample: pick(palette),
    gestures,
    tolerance: pick([0, 20, 60, 100]),
    limits: pick(['contiguous', 'discontinuous'] as const),
    smoothness: pick([0, 10]),
  };
}

// ---- running a scenario through the mounted tool area ----------------------------------------

const buildLayer = (scenario: Scenario): { layer: Layer; imageData: ImageData } => {
  const imageData = fieldOf(SIZE, scenario.palette[0]!, scenario.over);
  return {
    imageData,
    layer: {
      id: 'layer-1',
      name: 'Layer',
      isBedrock: false,
      tmpCanvas: null,
      bitmap: { width: SIZE, height: SIZE, pixels: imageData.data },
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos: { x: 0, y: 0, width: SIZE, height: SIZE },
      source: {
        kind: 'blank',
        color: '#ffffff',
        opacity: 1,
        isBedrock: false,
        pos: { x: 0, y: 0, width: SIZE, height: SIZE },
      },
      operations: [],
    } as unknown as Layer,
  };
};

type Observation = {
  gesture: Gesture;
  armedAtPress: boolean;
  openAfterPress: boolean;
  heldAfterPress: boolean;
  logsAfterPress: unknown[][];
  logsAfterEnd: unknown[][];
  patchesDuringGesture: number;
  commits: Array<{ toolArgs: Record<string, unknown>; hash: string }>;
  openAfterEnd: boolean;
  heldAfterEnd: boolean;
  thrown: string[];
  expectedPlan: boolean | 'throws';
  sampledColour: { r: number; g: number; b: number; a: number } | null;
};

const hashOf = (canvas: PixelCanvas | null): string => {
  const read = canvas ? readPixelSource(canvas) : null;
  if (!read) return 'none';
  let h = 2166136261;
  for (const byte of read.data) h = Math.imul(h ^ byte, 16777619) >>> 0;
  return `${read.width}x${read.height}:${h.toString(16)}`;
};

function runScenario(scenario: Scenario, logs: unknown[][], thrown: string[]): Observation[] {
  const { layer, imageData } = buildLayer(scenario);
  storeState.layers = { [layer.id]: layer };
  storeState.activeLayerId = layer.id;
  storeState.color = '#ff0000';
  committed.length = 0;
  toolState.patches.length = 0;
  const base = defaultSettings['color-replacement'];
  toolState.toolArgs = {
    ...base,
    tolerance: scenario.tolerance,
    limits: scenario.limits,
    smoothness: scenario.smoothness,
    sampleColor: null,
  } as unknown as Record<string, unknown>;
  const { container, rerender } = render(<ColorReplacementToolArea className="area" />);
  const area = container.firstElementChild as HTMLElement;
  const observations: Observation[] = [];
  const setLive = (patch: Record<string, unknown>) => {
    toolState.toolArgs = { ...toolState.toolArgs, ...patch };
    rerender(<ColorReplacementToolArea className="area" />);
  };

  for (const gesture of scenario.gestures) {
    if (gesture.armed && toolState.toolArgs.sampleColor == null) {
      setLive({ sampleColor: { r: scenario.sample[0], g: scenario.sample[1], b: scenario.sample[2], a: 255 } });
    }
    setLive({ mode: gesture.mode, alpha: gesture.alpha });
    const armedAtPress = toolState.toolArgs.sampleColor != null;
    const patchesBefore = toolState.patches.length;
    const commitsBefore = committed.length;
    const logsBefore = logs.length;
    const thrownBefore = thrown.length;

    // What the stroke would be, from the settings at the press, for the oracle's expectation of a commit.
    const snapshot = { ...toolState.toolArgs } as unknown as ColorReplacementToolArgs;
    const pressed = { x: gesture.press.x, y: gesture.press.y };
    const path = [pressed, ...gesture.moves.map((m) => ({ x: m.x, y: m.y }))];
    if (gesture.end.x !== path[path.length - 1]!.x || gesture.end.y !== path[path.length - 1]!.y) {
      path.push({ x: gesture.end.x, y: gesture.end.y });
    }
    let expectedPlan: Observation['expectedPlan'] = false;
    if (armedAtPress && namesAMode(snapshot.mode ?? 'color') && gesture.end.kind === 'up') {
      try {
        const args = { ...snapshot, mode: snapshot.mode ?? 'color', color: storeState.color, points: path };
        expectedPlan = snapshot.alpha > 0 && createColorReplacementPlan(imageData, args) !== null;
      } catch {
        expectedPlan = 'throws';
      }
    }

    fireEvent.pointerDown(area, { button: 0, clientX: gesture.press.x, clientY: gesture.press.y });
    const openAfterPress = isDocumentGestureOpen();
    const heldAfterPress = mouseDown.current;
    const logsAfterPress = logs.slice(logsBefore);
    for (const move of gesture.moves) {
      fireEvent.pointerMove(area, { clientX: move.x, clientY: move.y });
      if (move.modeChange) setLive({ mode: move.modeChange.value });
    }
    if (gesture.end.kind === 'up') fireEvent.pointerUp(area, { clientX: gesture.end.x, clientY: gesture.end.y });
    else fireEvent.pointerCancel(area, { clientX: gesture.end.x, clientY: gesture.end.y });

    observations.push({
      gesture,
      armedAtPress,
      openAfterPress,
      heldAfterPress,
      logsAfterPress,
      logsAfterEnd: logs.slice(logsBefore),
      patchesDuringGesture: toolState.patches.length - patchesBefore,
      commits: committed.slice(commitsBefore).map((c) => ({ toolArgs: c.toolArgs, hash: hashOf(c.canvas) })),
      openAfterEnd: isDocumentGestureOpen(),
      heldAfterEnd: mouseDown.current,
      thrown: thrown.slice(thrownBefore),
      expectedPlan,
      sampledColour: (toolState.patches[patchesBefore]?.patch.sampleColor as Observation['sampledColour']) ?? null,
    });
    // The settings the next gesture starts from are the ones this one ended with.
    if (gesture.moves.some((m) => m.modeChange)) setLive({});
  }
  return observations;
}

/** The oracle: every statement of the header, checked against what one gesture did. Returns the first violation. */
function violation(o: Observation): string | null {
  const g = o.gesture;
  if (o.thrown.length > 0) return `threw ${o.thrown.join(' | ')}`;
  if (!o.armedAtPress) {
    // A press that only picks the colour: not refused, no stroke.
    if (o.logsAfterEnd.length !== 0)
      return `a colour pick logged ${JSON.stringify(o.logsAfterEnd.map((l) => String(l[0])))}`;
    if (o.patchesDuringGesture !== 1) return `a colour pick patched the args ${o.patchesDuringGesture} time(s)`;
    if (o.commits.length !== 0) return 'a colour pick committed';
    if (o.openAfterEnd || o.heldAfterEnd) return 'a colour pick left the pointer or the gesture held';
    return null;
  }
  const refused = !(isDefault(g.mode) || namesAMode(g.mode));
  if (refused) {
    if (o.logsAfterPress.length !== 1) return `refused press logged ${o.logsAfterPress.length} time(s), expected 1`;
    if (o.logsAfterPress[0]![0] !== 'color-replacement-invalid-mode')
      return `refusal code ${String(o.logsAfterPress[0]![0])}`;
    if (COLOR_REPLACEMENT_INVALID_MODE !== 'color-replacement-invalid-mode') return 'the exported refusal name changed';
    // The text names a string as JSON and any other value by its type, so that writing it can never throw.
    const named = typeof g.mode === 'string' ? JSON.stringify(g.mode) : typeof g.mode;
    if (o.logsAfterPress[0]![1] !== `Color Replacement has no mode ${named}`)
      return `refusal text ${String(o.logsAfterPress[0]![1])}`;
    if (o.logsAfterEnd.length !== 1)
      return `refused gesture logged ${o.logsAfterEnd.length} time(s) in all, expected 1`;
    if (o.openAfterPress) return 'refused press claimed the document gesture';
    if (o.heldAfterPress) return 'refused press kept the pointer';
    if (o.commits.length !== 0) return 'refused press committed';
    if (o.patchesDuringGesture !== 0) return 'refused press patched the tool args';
    if (o.openAfterEnd || o.heldAfterEnd) return 'refused gesture left the pointer or the gesture held';
    return null;
  }
  if (o.logsAfterEnd.length !== 0)
    return `a valid or default mode logged ${JSON.stringify(o.logsAfterEnd.map((l) => String(l[0])))}`;
  if (g.alpha === 0) {
    if (o.openAfterPress || o.heldAfterPress) return 'a zero-opacity press claimed the gesture or the pointer';
    if (o.openAfterEnd || o.heldAfterEnd) return 'a zero-opacity gesture left the pointer or the gesture held';
    return o.commits.length === 0 ? null : 'a zero-opacity gesture committed';
  }
  if (!o.openAfterPress) return 'valid press did not claim the document gesture';
  if (!o.heldAfterPress) return 'valid press did not hold the pointer';
  if (o.openAfterEnd || o.heldAfterEnd) return 'valid gesture left the pointer or the gesture held';
  if (g.end.kind === 'cancel') return o.commits.length === 0 ? null : 'a cancelled gesture committed';
  const expectCommit = o.expectedPlan === true;
  if (o.expectedPlan === 'throws') return 'the oracle could not plan a valid stroke';
  if (o.commits.length !== (expectCommit ? 1 : 0)) {
    return `committed ${o.commits.length} time(s), expected ${expectCommit ? 1 : 0}`;
  }
  const commit = o.commits[0];
  if (commit) {
    const expectedMode = isDefault(g.mode) ? 'color' : g.mode;
    if (commit.toolArgs.mode !== expectedMode)
      return `recorded mode ${String(commit.toolArgs.mode)}, expected ${String(expectedMode)}`;
    if (commit.toolArgs.alpha !== g.alpha)
      return `recorded alpha ${String(commit.toolArgs.alpha)}, expected ${g.alpha}`;
    if (commit.toolArgs.color !== '#ff0000') return `recorded colour ${String(commit.toolArgs.color)}`;
    const points = (commit.toolArgs.points as Array<{ x: number; y: number }>).map((p) => [p.x, p.y]);
    const expected = [[g.press.x, g.press.y], ...g.moves.map((m) => [m.x, m.y])];
    const last = expected[expected.length - 1]!;
    if (last[0] !== g.end.x || last[1] !== g.end.y) expected.push([g.end.x, g.end.y]);
    if (JSON.stringify(points) !== JSON.stringify(expected))
      return `recorded points ${JSON.stringify(points)}, expected ${JSON.stringify(expected)}`;
    if (commit.hash === 'none') return 'the commit produced no canvas';
  }
  return null;
}

const describeGesture = (g: Gesture): string =>
  `mode=${String(MODE_CORPUS.find((m) => Object.is(m.value, g.mode))?.label ?? typeof g.mode)} alpha=${g.alpha} armed=${g.armed} moves=${g.moves.length} end=${g.end.kind}`;

let logs: unknown[][] = [];
let thrown: string[] = [];
const onWindowError = (event: ErrorEvent) => {
  thrown.push(String(event.error?.message ?? event.message));
  event.preventDefault();
};

beforeEach(() => {
  resetDocumentGestures();
  stubPixelOffscreenCanvas();
  logs = [];
  thrown = [];
  mouseDown.current = false;
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    logs.push(args);
  });
  window.addEventListener('error', onWindowError);
});

afterEach(() => {
  window.removeEventListener('error', onWindowError);
  resetDocumentGestures();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Color Replacement Mode refusal against a written oracle', () => {
  it(`agrees with the oracle over ${SEEDS} seeded scenarios of several gestures`, () => {
    let gestures = 0;
    let refused = 0;
    let committedStrokes = 0;
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      logs = [];
      thrown = [];
      resetDocumentGestures();
      const observations = runScenario(scenarioFor(seed), logs, thrown);
      observations.forEach((o, index) => {
        gestures += 1;
        if (o.armedAtPress && !(isDefault(o.gesture.mode) || namesAMode(o.gesture.mode))) refused += 1;
        committedStrokes += o.commits.length;
        const why = violation(o);
        expect(why, `seed ${seed} gesture ${index} (${describeGesture(o.gesture)})`).toBeNull();
      });
      document.body.innerHTML = '';
    }
    // The scenarios are not trivially quiet.
    expect(gestures).toBeGreaterThanOrEqual(SEEDS * 2);
    expect(refused).toBeGreaterThan(SEEDS / 6);
    expect(committedStrokes).toBeGreaterThan(SEEDS / 6);
  });

  it.each(MODE_CORPUS)(
    'refuses or accepts $label at the press exactly as the oracle says, at opacity 1 and 0',
    ({ value }) => {
      for (const alpha of [1, 0]) {
        logs = [];
        thrown = [];
        resetDocumentGestures();
        const scenario: Scenario = {
          palette: [
            [200, 200, 10],
            [10, 10, 200],
          ],
          over: [],
          sample: [200, 200, 10],
          tolerance: 30,
          limits: 'contiguous',
          smoothness: 0,
          gestures: [
            {
              armed: true,
              mode: value,
              alpha,
              press: { x: 4, y: 4 },
              moves: [{ x: 5, y: 4 }],
              end: { kind: 'up', x: 5, y: 4 },
            },
            // The stroke after it, with a valid mode, starts normally.
            {
              armed: true,
              mode: 'luminosity',
              alpha: 1,
              press: { x: 4, y: 4 },
              moves: [],
              end: { kind: 'up', x: 4, y: 4 },
            },
          ],
        };
        const observations = runScenario(scenario, logs, thrown);
        expect(violation(observations[0]!), `alpha ${alpha}`).toBeNull();
        expect(violation(observations[1]!), `the next stroke, alpha ${alpha}`).toBeNull();
        expect(observations[1]!.commits.map((c) => c.toolArgs.mode)).toEqual(['luminosity']);
        document.body.innerHTML = '';
      }
    }
  );

  it('keeps the recorded-stroke check on the same definition of a mode as the live press', () => {
    for (const { value } of MODE_CORPUS) {
      const check = () =>
        validateColorReplacementArgs({ ...defaultSettings['color-replacement'], mode: value } as never);
      // A stored stroke with no mode at all replays; a null one does not, and a live null is the default.
      if (value === undefined || namesAMode(value)) expect(check).not.toThrow();
      else expect(check).toThrow();
    }
  });

  it('lets a mode that turns invalid mid-drag finish the stroke it started with', () => {
    const scenario: Scenario = {
      palette: [
        [200, 200, 10],
        [10, 10, 200],
      ],
      over: [],
      sample: [200, 200, 10],
      tolerance: 30,
      limits: 'contiguous',
      smoothness: 0,
      gestures: [
        {
          armed: true,
          mode: 'hue',
          alpha: 1,
          press: { x: 2, y: 2 },
          moves: [
            { x: 3, y: 3, modeChange: { value: 'overlay' } },
            { x: 4, y: 4, modeChange: { value: { toString: () => 'hue' } } },
          ],
          end: { kind: 'up', x: 5, y: 5 },
        },
        // The settings the drag left behind are corrupt: the next press is refused.
        {
          armed: true,
          mode: { toString: () => 'hue' },
          alpha: 1,
          press: { x: 2, y: 2 },
          moves: [],
          end: { kind: 'up', x: 2, y: 2 },
        },
      ],
    };
    const [first, second] = runScenario(scenario, logs, thrown);
    expect(violation(first!)).toBeNull();
    expect(first!.commits.map((c) => c.toolArgs.mode)).toEqual(['hue']);
    expect(first!.logsAfterEnd).toEqual([]);
    expect(violation(second!)).toBeNull();
    expect(second!.commits).toEqual([]);
    expect(second!.logsAfterEnd).toHaveLength(1);
  });
});
