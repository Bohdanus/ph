// Independent oracle for what a Type press does: refuse, edit the layer under it, or hand the press to the box
// gesture (place new text, or move/resize/rotate the open draft). The decision table below is written from the
// stated behaviour of the targeting change, not from TextToolArea: hit boxes go through their enabled affine
// transforms by an explicit parallelogram test, edges count, the topmost VISIBLE text layer wins, locked or
// filtered or unusable text refuses, Shift places, an open draft's own zones win.
//
// The hooks around the component are the same doubles the TextToolArea suite uses; only the decision is under
// test. Press count: TEXT_TARGET_ORACLE_SCENES (default 120 scenes of 12 presses).
import { fireEvent, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TextToolArea } from '../TextToolArea.tsx';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';

type Rect = { x1: number; y1: number; x2: number; y2: number };
type Mat = { a: number; b: number; c: number; d: number; e: number; f: number };
type Op =
  | { id: string; kind: 'affine-transform'; enabled?: boolean; transform: Mat }
  | { id: string; kind: 'filter'; enabled?: boolean; args: { toolName: 'blur'; radius: number } };
type MLayer = {
  id: string;
  order: number;
  visible: boolean;
  locked: boolean;
  isText: boolean;
  pos: { x: number; y: number; width: number; height: number };
  rect: Rect | null;
  ops: Op[];
};
type Scene = {
  layers: MLayer[];
  frame: { x: number; y: number };
  draft: null | { rect: Rect; editingLayerId?: string };
};

const h = vi.hoisted(() => ({
  setToolArgs: vi.fn(),
  setActiveLayer: vi.fn(),
  beginTextLayerEdit: vi.fn(),
  requestTextEditFocus: vi.fn(),
  commitDirtyTool: vi.fn(),
  dispatch: vi.fn(),
  pointerDown: vi.fn(),
  pointerMove: vi.fn(),
  pointerUp: vi.fn(),
  edgeAtPoint: vi.fn((_point: { x: number; y: number }): string | null => null),
  isMouseDown: { current: false },
  currentEdgeRef: { current: null as string | null },
  reportCommandRefusal: vi.fn(),
  clearCommandStatus: vi.fn(),
  containerRef: { current: document.createElement('div') },
  toolOverlayRef: { current: document.createElement('canvas') },
  layers: {} as Record<string, unknown>,
  frame: { x: 0, y: 0, width: 200, height: 200 },
  toolArgs: {} as Record<string, unknown>,
}));

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      containerRef: h.containerRef,
      toolOverlayRef: h.toolOverlayRef,
      color: '#000000',
      get layers() {
        return h.layers;
      },
      activeLayerId: null,
      get documentFrame() {
        return h.frame;
      },
      totalSize: { width: 200, height: 200 },
    },
    h.dispatch,
  ],
}));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    get toolArgs() {
      return h.toolArgs;
    },
    setToolArgs: h.setToolArgs,
    requestTextEditFocus: h.requestTextEditFocus,
    isDocumentBacked: false,
  }),
}));
vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({
    commitDirtyTool: h.commitDirtyTool,
    setActiveLayer: h.setActiveLayer,
    beginTextLayerEdit: h.beginTextLayerEdit,
    publishSmallCapsTextDraftPreview: vi.fn(() => 'rendered'),
    clearSmallCapsTextDraftPreview: vi.fn(),
  }),
}));
vi.mock('../../../hooks/command-status-store.ts', async () => {
  const actual = await vi.importActual<typeof import('../../../hooks/command-status-store.ts')>(
    '../../../hooks/command-status-store.ts'
  );
  return { ...actual, reportCommandRefusal: h.reportCommandRefusal, clearCommandStatus: h.clearCommandStatus };
});
vi.mock('../../../hooks/useRect.ts', () => ({
  useRect: () => ({
    pointerHandlers: { onPointerDown: h.pointerDown, onPointerMove: h.pointerMove, onPointerUp: h.pointerUp },
    rectHandles: { redraw: vi.fn(), clearSelection: vi.fn(), edgeAtPoint: h.edgeAtPoint },
    pointerState: {
      currentEdgeRef: h.currentEdgeRef,
      isMouseDown: h.isMouseDown,
      getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
    },
  }),
}));

// ---- the model -------------------------------------------------------------------------------------------

function seeded(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
type Rng = () => number;
const int = (r: Rng, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
const pick = <T,>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

const IDENTITY: Mat = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
/** `m` applied after `n`. */
const after = (m: Mat, n: Mat): Mat => ({
  a: m.a * n.a + m.c * n.b,
  b: m.b * n.a + m.d * n.b,
  c: m.a * n.c + m.c * n.d,
  d: m.b * n.c + m.d * n.d,
  e: m.a * n.e + m.c * n.f + m.e,
  f: m.b * n.e + m.d * n.f + m.f,
});
const at = (m: Mat, x: number, y: number) => ({ x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f });

function composed(layer: MLayer): Mat {
  return layer.ops.reduce(
    (all, op) => (op.kind === 'affine-transform' && op.enabled ? after(op.transform, all) : all),
    IDENTITY
  );
}

/** Where the document point falls in the layer's box, as fractions along its two drawn sides (null if flattened). */
function fractions(layer: MLayer, px: number, py: number): { s: number; t: number } | null {
  const m = composed(layer);
  const o = at(m, 0, 0);
  const u = at(m, layer.pos.width, 0);
  const v = at(m, 0, layer.pos.height);
  const ax = u.x - o.x;
  const ay = u.y - o.y;
  const bx = v.x - o.x;
  const by = v.y - o.y;
  const det = ax * by - ay * bx;
  if (Math.abs(det) < 1e-12) return null;
  const qx = px - layer.pos.x - o.x;
  const qy = py - layer.pos.y - o.y;
  return { s: (qx * by - qy * bx) / det, t: (ax * qy - ay * qx) / det };
}

/** Is the document point inside the layer's box as drawn through its transforms? Edges count. */
function covers(layer: MLayer, px: number, py: number): boolean {
  const f = fractions(layer, px, py);
  const eps = 1e-9;
  return !!f && f.s >= -eps && f.s <= 1 + eps && f.t >= -eps && f.t <= 1 + eps;
}

/**
 * A press on the very edge of a layer drawn through a rotation lands on float noise (a half turn has a sine of
 * 1e-16), where no rule can be asked for one answer. Such presses are counted and skipped.
 */
function onNoisyEdge(scene: Scene, x: number, y: number): boolean {
  return scene.layers.some((layer) => {
    if (!layer.visible || !layer.isText || !layer.ops.some((op) => op.kind === 'affine-transform' && op.enabled))
      return false;
    const f = fractions(layer, x + scene.frame.x, y + scene.frame.y);
    if (!f) return false;
    const near = (v: number) => Math.abs(v) < 1e-7 || Math.abs(v - 1) < 1e-7;
    const within = (v: number) => v >= -1e-7 && v <= 1 + 1e-7;
    return (near(f.s) && within(f.t)) || (near(f.t) && within(f.s));
  });
}

const goodRect = (r: Rect | null) => !!r && r.x2 > r.x1 && r.y2 > r.y1;
const goodPos = (p: MLayer['pos']) => p.width > 0 && p.height > 0;

function whyRefused(layer: MLayer): null | 'locked' | 'filtered-text' | 'text-not-editable' {
  if (layer.locked) return 'locked';
  if (layer.ops.some((op) => op.kind !== 'affine-transform' && op.enabled !== false)) return 'filtered-text';
  if (!goodRect(layer.rect) || !goodPos(layer.pos)) return 'text-not-editable';
  return null;
}

/** The open draft's own zones, as a stand-in for useRect: inside, the corner handles and a rotate ring. */
function draftZone(rect: Rect, x: number, y: number): string | null {
  const near = (px: number, py: number) => Math.abs(x - px) <= 4 && Math.abs(y - py) <= 4;
  if (near(rect.x1, rect.y1)) return 'top-left';
  if (near(rect.x2, rect.y1)) return 'top-right';
  if (near(rect.x1, rect.y2)) return 'bottom-left';
  if (near(rect.x2, rect.y2)) return 'bottom-right';
  if (x > rect.x1 && x < rect.x2 && y > rect.y1 && y < rect.y2) return 'inside';
  const dx = Math.max(rect.x1 - x, 0, x - rect.x2);
  const dy = Math.max(rect.y1 - y, 0, y - rect.y2);
  const outside = Math.hypot(dx, dy);
  return outside > 4 && outside <= 20 ? 'rotate' : null;
}

type Decision = { d: 'pass' } | { d: 'edit'; id: string } | { d: 'refuse'; code: string };

function decide(scene: Scene, press: { x: number; y: number; shift: boolean; button: number }): Decision {
  if (press.button !== 0) return { d: 'pass' };
  if (scene.draft && draftZone(scene.draft.rect, press.x, press.y) !== null) return { d: 'pass' };
  if (press.shift) return { d: 'pass' };
  const px = press.x + scene.frame.x;
  const py = press.y + scene.frame.y;
  const excluded = scene.draft?.editingLayerId;
  const target = [...scene.layers]
    .sort((p, q) => q.order - p.order)
    .find((l) => l.visible && l.isText && l.id !== excluded && covers(l, px, py));
  if (!target) return { d: 'pass' };
  const why = whyRefused(target);
  if (why) return { d: 'refuse', code: why };
  return scene.draft ? { d: 'pass' } : { d: 'edit', id: target.id };
}

function randomScene(r: Rng, tag: number): Scene {
  const n = int(r, 1, 6);
  const orders = Array.from({ length: n }, (_, i) => i + 1);
  for (let i = orders.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [orders[i], orders[j]] = [orders[j]!, orders[i]!];
  }
  const layers: MLayer[] = [];
  for (let i = 0; i < n; i++) {
    const w = int(r, 10, 60);
    const hh = int(r, 8, 40);
    const isText = r() < 0.75;
    const ops: Op[] = [];
    if (r() < 0.3) {
      const kind = pick(r, ['rotate', 'rotate', 'scale', 'skew', 'mirror'] as const);
      const cx = w / 2;
      const cy = hh / 2;
      let m: Mat;
      if (kind === 'rotate') {
        const theta = (pick(r, [15, 30, 45, 90, 180, -30]) * Math.PI) / 180;
        const c = Math.cos(theta);
        const s = Math.sin(theta);
        m = { a: c, b: s, c: -s, d: c, e: cx - (c * cx - s * cy), f: cy - (s * cx + c * cy) };
      } else if (kind === 'scale') {
        const k = pick(r, [0.5, 1.5, 2]);
        m = { a: k, b: 0, c: 0, d: k, e: cx - k * cx, f: cy - k * cy };
      } else if (kind === 'skew') {
        const k = pick(r, [0.3, -0.5]);
        m = { a: 1, b: 0, c: k, d: 1, e: -k * cy, f: 0 };
      } else {
        m = { a: -1, b: 0, c: 0, d: 1, e: w, f: 0 };
      }
      ops.push({ id: `a${i}`, kind: 'affine-transform', enabled: r() < 0.9, transform: m });
    }
    if (isText && r() < 0.12) {
      // A filter that does not say whether it is enabled counts as enabled, so it is drawn from the pool too.
      const enabled = pick(r, [true, true, undefined, false]);
      ops.push({
        id: `f${i}`,
        kind: 'filter',
        ...(enabled === undefined ? {} : { enabled }),
        args: { toolName: 'blur', radius: 3 },
      });
    }
    layers.push({
      id: `L${tag}_${i}`,
      order: orders[i]!,
      visible: r() < 0.85,
      locked: r() < 0.15,
      isText,
      pos: { x: int(r, 0, 60), y: int(r, 0, 60), width: w, height: hh },
      rect: isText && r() >= 0.05 ? { x1: 0, y1: 0, x2: w, y2: hh } : null,
      ops,
    });
  }
  const frame = r() < 0.7 ? { x: 0, y: 0 } : { x: int(r, -20, 20), y: int(r, -20, 20) };
  let draft: Scene['draft'] = null;
  if (r() < 0.35) {
    const x1 = int(r, 0, 70);
    const y1 = int(r, 0, 70);
    draft = { rect: { x1, y1, x2: x1 + int(r, 5, 40), y2: y1 + int(r, 5, 30) } };
    const texts = layers.filter((l) => l.isText);
    if (texts.length && r() < 0.35) draft.editingLayerId = pick(r, texts).id;
  }
  return { layers, frame, draft };
}

function randomPress(r: Rng, scene: Scene) {
  const l = pick(r, scene.layers);
  const mode = r();
  let docX: number;
  let docY: number;
  if (mode < 0.35) {
    docX = l.pos.x + int(r, 0, l.pos.width);
    docY = l.pos.y + int(r, 0, l.pos.height);
  } else if (mode < 0.55) {
    docX = pick(r, [l.pos.x, l.pos.x + l.pos.width, l.pos.x + int(r, 0, l.pos.width)]);
    docY = pick(r, [l.pos.y, l.pos.y + l.pos.height, l.pos.y + int(r, 0, l.pos.height)]);
  } else if (mode < 0.65) {
    docX = int(r, -10, 130);
    docY = int(r, -10, 130);
  } else {
    docX = l.pos.x + int(r, -3, l.pos.width + 3);
    docY = l.pos.y + int(r, -3, l.pos.height + 3);
  }
  return { x: docX - scene.frame.x, y: docY - scene.frame.y, shift: r() < 0.15, button: r() < 0.05 ? 2 : 0 };
}

// ---- the component's side of it -------------------------------------------------------------------------

const baseArgs = {
  align: 'left',
  bold: false,
  color: '#000000',
  fontFamily: 'Arial',
  fontSize: 16,
  italic: false,
  lineHeight: 1.2,
  toolName: 'text',
};

function toLayer(l: MLayer) {
  return {
    id: l.id,
    name: l.id,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: null,
    visible: l.visible,
    opacity: 1,
    locked: l.locked,
    blendMode: 'source-over',
    order: l.order,
    pos: l.pos,
    presentationBounds: null,
    source: l.isText
      ? { kind: 'tool', args: { ...baseArgs, text: `${l.id} words`, rect: l.rect } }
      : { kind: 'blank', color: '#fff', opacity: 1, pos: l.pos },
    operations: l.ops,
  };
}

function reset() {
  for (const fn of [
    h.setToolArgs,
    h.setActiveLayer,
    h.beginTextLayerEdit,
    h.requestTextEditFocus,
    h.commitDirtyTool,
    h.dispatch,
    h.pointerDown,
    h.pointerMove,
    h.pointerUp,
    h.reportCommandRefusal,
    h.clearCommandStatus,
  ])
    fn.mockReset();
  h.isMouseDown.current = false;
  h.currentEdgeRef.current = null;
  h.edgeAtPoint.mockReset();
}

describe('Type press targeting against an independent model', () => {
  beforeEach(() => reset());

  it('agrees with the model on every press', () => {
    const scenes = Number(process.env.TEXT_TARGET_ORACLE_SCENES ?? 120);
    const disagreements: string[] = [];
    const seen = { refuse: 0, edit: 0, pass: 0, hoverRefuse: 0 };
    let skipped = 0;
    for (let tag = 0; tag < scenes; tag++) {
      const r = seeded(9000 + tag);
      const scene = randomScene(r, tag);
      h.layers = Object.fromEntries(scene.layers.map((l) => [l.id, toLayer(l)]));
      h.frame = { x: scene.frame.x, y: scene.frame.y, width: 200, height: 200 };
      h.toolArgs = scene.draft
        ? { ...baseArgs, text: 'typed', rect: scene.draft.rect, editingLayerId: scene.draft.editingLayerId }
        : { ...baseArgs, rect: null };
      const rendered = render(<TextToolArea overlayCtxRef={{ current: null }} />);
      const area = rendered.container.firstElementChild as HTMLElement;
      for (let k = 0; k < 12; k++) {
        const press = randomPress(r, scene);
        if (onNoisyEdge(scene, press.x, press.y)) {
          skipped++;
          continue;
        }
        reset();
        h.edgeAtPoint.mockImplementation((point) => {
          return scene.draft ? draftZone(scene.draft.rect, point.x, point.y) : null;
        });
        const expected = decide(scene, press);
        const notPrevented = fireEvent.pointerDown(area, {
          button: press.button,
          clientX: press.x,
          clientY: press.y,
          shiftKey: press.shift,
        });
        fireEvent.pointerUp(area, { button: press.button, clientX: press.x, clientY: press.y });

        let observed: Decision | { d: 'none' } = { d: 'none' };
        if (h.reportCommandRefusal.mock.calls.length > 0) {
          observed = {
            d: 'refuse',
            code: (h.reportCommandRefusal.mock.calls[0]![0] as { code: string }).code,
          };
        } else if (h.beginTextLayerEdit.mock.calls.length > 0) {
          observed = { d: 'edit', id: h.beginTextLayerEdit.mock.calls[0]![0] as string };
        } else if (h.pointerDown.mock.calls.length > 0) {
          observed = { d: 'pass' };
        }
        const label = JSON.stringify({
          tag,
          k,
          press,
          draft: scene.draft,
          frame: scene.frame,
          expected,
          observed,
          layers: process.env.TEXT_TARGET_ORACLE_DETAIL ? scene.layers : undefined,
        });
        if (JSON.stringify(expected) !== JSON.stringify(observed)) disagreements.push(label);
        seen[expected.d]++;

        // Everything a refusal must leave alone, and what an edit must do exactly once.
        if (expected.d === 'refuse') {
          const untouched = [
            h.pointerDown,
            h.setToolArgs,
            h.setActiveLayer,
            h.beginTextLayerEdit,
            h.commitDirtyTool,
            h.dispatch,
          ];
          if (untouched.some((fn) => fn.mock.calls.length > 0) || notPrevented || area.style.cursor !== 'not-allowed') {
            disagreements.push(`refusal side effects ${label}`);
          }
        } else if (expected.d === 'edit') {
          if (
            h.setActiveLayer.mock.calls.length !== 1 ||
            h.setActiveLayer.mock.calls[0]![0] !== expected.id ||
            h.pointerDown.mock.calls.length > 0
          ) {
            disagreements.push(`edit side effects ${label}`);
          }
        } else if (press.button === 0 && h.clearCommandStatus.mock.calls.length !== 1) {
          disagreements.push(`accepted press did not retire the earlier refusal ${label}`);
        }

        // Hover: not-allowed exactly where a plain press would refuse.
        reset();
        h.edgeAtPoint.mockImplementation((point) => {
          return scene.draft ? draftZone(scene.draft.rect, point.x, point.y) : null;
        });
        area.style.cursor = '';
        fireEvent.pointerMove(area, { clientX: press.x, clientY: press.y, shiftKey: press.shift });
        const hoverExpected = decide(scene, { ...press, button: 0 }).d === 'refuse';
        if (hoverExpected) seen.hoverRefuse++;
        if ((area.style.cursor === 'not-allowed') !== hoverExpected) disagreements.push(`hover ${label}`);
      }
      rendered.unmount();
    }
    if (process.env.TEXT_TARGET_ORACLE_DETAIL) console.info('oracle', JSON.stringify({ scenes, seen, skipped }));
    expect(disagreements.slice(0, 8)).toEqual([]);
    // The sweep reached every branch, so agreement is not the agreement of an empty table.
    expect(seen.refuse).toBeGreaterThan(scenes / 4);
    expect(seen.edit).toBeGreaterThan(scenes / 4);
    expect(seen.pass).toBeGreaterThan(scenes / 4);
    expect(skipped).toBeLessThan(scenes);
  });

  it('counts a box edge as inside (inclusive), which is the assumption behind the sweep', () => {
    const scene: Scene = {
      layers: [
        {
          id: 't',
          order: 1,
          visible: true,
          locked: false,
          isText: true,
          pos: { x: 10, y: 10, width: 20, height: 10 },
          rect: { x1: 0, y1: 0, x2: 20, y2: 10 },
          ops: [],
        },
      ],
      frame: { x: 0, y: 0 },
      draft: null,
    };
    h.layers = { t: toLayer(scene.layers[0]!) };
    h.frame = { x: 0, y: 0, width: 200, height: 200 };
    h.toolArgs = { ...baseArgs, rect: null };
    h.edgeAtPoint.mockReturnValue(null);
    const rendered = render(<TextToolArea overlayCtxRef={{ current: null }} />);
    const area = rendered.container.firstElementChild as HTMLElement;
    const edit = (x: number, y: number) => {
      h.beginTextLayerEdit.mockReset();
      fireEvent.pointerDown(area, { button: 0, clientX: x, clientY: y });
      return h.beginTextLayerEdit.mock.calls.length === 1;
    };
    expect([edit(10, 10), edit(30, 20), edit(30, 10), edit(10, 20)]).toEqual([true, true, true, true]);
    expect([edit(9, 15), edit(31, 15), edit(20, 9), edit(20, 21)]).toEqual([false, false, false, false]);
    expect(documentFrameFromSize({ width: 1, height: 1 }).width).toBe(1);
  });
});
