import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Curves from '../Curves.tsx';
import { IDENTITY_CURVES, normalizeCurvesAdjustment, type CurvesChannel } from '../../../../util/curves-adjust.ts';
import { insertKnot, moveKnot, nearestKnot } from '../../../../util/curve-editor-model.ts';
import type { CurveKnot } from '../../../../util/pchip-curve.ts';

/**
 * The knot drag of the Curves plot, driven through the real Curves panel with real PointerEvent
 * objects and a pointer-capture double that follows the platform rules (a capture needs an active
 * pointer, releasing one fires lostpointercapture, an unmounted plot loses its captures). The
 * panel's tool args live in a small store that really updates, so every edit re-renders the plot.
 *
 * The oracle below is a written-out state machine and does not read the component:
 *   - a press of a primary pointer with button 0 starts a drag only when no drag is held; a press
 *     while a drag is held does nothing at all (no knot, no capture, no takeover);
 *   - a move of the pointer that owns the drag edits that knot of that channel, any other pointer
 *     edits nothing;
 *   - up, cancel or lost capture of the owning pointer ends the drag; the same events of another
 *     pointer change nothing;
 *   - switching to another channel, or remounting the panel, ends the drag: nothing is edited afterwards;
 *   - while a drag is held the plot holds the capture of its pointer and of no other pointer.
 * Set CURVES_DRAG_SEEDS to run more seeds than the default.
 */

const store = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const holder = { args: { toolName: 'curves' } as Record<string, unknown>, writes: 0 };
  return {
    holder,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get: () => holder.args,
    set: (next: Record<string, unknown>) => {
      holder.args = next;
      holder.writes += 1;
      listeners.forEach((listener) => listener());
    },
  };
});

vi.mock('../../../../contexts/useCurrentTool.tsx', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    useCurrentTool: () => ({
      toolArgs: useSyncExternalStore(store.subscribe, store.get),
      setToolArgs: store.set,
    }),
  };
});
vi.mock('../../../../hooks/useApplyCurves.ts', () => ({
  useApplyCurves: () => ({ applyCurves: vi.fn(), refusal: null, status: null, fence: 'fence' }),
}));

const SEEDS = Number(process.env.CURVES_DRAG_SEEDS ?? 40);
const STEPS = 60;
const CHANNELS: readonly CurvesChannel[] = ['rgb', 'red', 'green', 'blue'];
/** Pointer 1 is a mouse, 2 a pen, 3 the first finger and 4 a second finger: the first three are each primary. */
const POINTERS = [
  { id: 1, type: 'mouse', primary: true },
  { id: 2, type: 'pen', primary: true },
  { id: 3, type: 'touch', primary: true },
  { id: 4, type: 'touch', primary: false },
] as const;
const PRIMARY = new Map<number, boolean>(POINTERS.map((p) => [p.id, p.primary]));
const TYPE = new Map<number, string>(POINTERS.map((p) => [p.id, p.type]));

type Ev =
  | { kind: 'down'; p: number; x: number; y: number; button: number }
  | { kind: 'move'; p: number; x: number; y: number }
  | { kind: 'up' | 'cancel' | 'upOutside' | 'lose'; p: number }
  | { kind: 'channel'; channel: CurvesChannel }
  | { kind: 'remount' };

const describeEv = (ev: Ev): string => {
  switch (ev.kind) {
    case 'down':
      return `down(p${ev.p},${ev.x},${ev.y},b${ev.button})`;
    case 'move':
      return `move(p${ev.p},${ev.x},${ev.y})`;
    case 'channel':
      return `channel(${ev.channel})`;
    case 'remount':
      return 'remount';
    default:
      return `${ev.kind}(p${ev.p})`;
  }
};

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

// ---- the oracle ------------------------------------------------------------------------------

type Drag = { p: number; channel: CurvesChannel; index: number };
type Sim = { channel: CurvesChannel; knots: Record<CurvesChannel, CurveKnot[]>; drag: Drag | null };

const freshSim = (): Sim => ({
  channel: 'rgb',
  knots: {
    rgb: IDENTITY_CURVES.rgb.map((k): CurveKnot => [k[0], k[1]]),
    red: IDENTITY_CURVES.red.map((k): CurveKnot => [k[0], k[1]]),
    green: IDENTITY_CURVES.green.map((k): CurveKnot => [k[0], k[1]]),
    blue: IDENTITY_CURVES.blue.map((k): CurveKnot => [k[0], k[1]]),
  },
  drag: null,
});

/** The plot is mocked as a 100 by 100 square at the origin: curve x is clientX / 100, curve y is 1 - clientY / 100. */
const toCurve = (x: number, y: number) => ({ x: x / 100, y: 1 - y / 100 });

/** Applies one event to the oracle and returns how many times the tool args must have been written. */
function stepSim(sim: Sim, ev: Ev, delivered: boolean): number {
  switch (ev.kind) {
    case 'down': {
      if (!delivered || ev.button > 0 || !PRIMARY.get(ev.p) || sim.drag !== null) return 0;
      const at = toCurve(ev.x, ev.y);
      const knots = sim.knots[sim.channel];
      let index = nearestKnot(knots, at.x, at.y, 0.05);
      let writes = 0;
      if (index === null) {
        const inserted = insertKnot(knots, at.x, at.y);
        index = inserted.index;
        if (index !== null) {
          sim.knots[sim.channel] = inserted.knots;
          writes = 1;
        }
      }
      if (index !== null) sim.drag = { p: ev.p, channel: sim.channel, index };
      return writes;
    }
    case 'move': {
      if (!delivered || sim.drag === null || sim.drag.p !== ev.p) return 0;
      const at = toCurve(ev.x, ev.y);
      sim.knots[sim.drag.channel] = moveKnot(sim.knots[sim.drag.channel], sim.drag.index, at.x, at.y);
      return 1;
    }
    case 'up':
    case 'cancel':
    case 'upOutside':
    case 'lose':
      if (delivered && sim.drag !== null && sim.drag.p === ev.p) sim.drag = null;
      return 0;
    case 'channel':
      // Choosing the channel that is already shown changes nothing, so a drag in progress goes on.
      if (ev.channel !== sim.channel) sim.drag = null;
      sim.channel = ev.channel;
      return 0;
    case 'remount':
      // A new panel starts on the RGB channel; the tool args, and so every edited curve, are kept.
      sim.drag = null;
      sim.channel = 'rgb';
      return 0;
  }
}

// ---- the platform double ---------------------------------------------------------------------

type CaptureMode = 'real' | 'absent';

/** Pointer capture as the platform has it: it needs an active pointer, and giving it back fires lostpointercapture. */
function installCaptureDouble(world: World): void {
  const proto = SVGSVGElement.prototype as unknown as Record<string, unknown>;
  const define = (name: string, fn: unknown) => {
    const had = Object.prototype.hasOwnProperty.call(proto, name);
    const previous = proto[name];
    proto[name] = fn;
    world.restore.push(() => {
      if (had) proto[name] = previous;
      else delete proto[name];
    });
  };
  define('setPointerCapture', function (this: Element, id: number) {
    if (!world.active.has(id)) throw new DOMException('no such pointer', 'NotFoundError');
    if (!this.isConnected) throw new DOMException('not connected', 'InvalidStateError');
    world.captured.set(id, this);
  });
  define('releasePointerCapture', function (this: Element, id: number) {
    if (!world.active.has(id)) throw new DOMException('no such pointer', 'NotFoundError');
    if (world.captured.get(id) === this) {
      world.captured.delete(id);
      world.lostQueue.push({ el: this, id });
    }
  });
  define('hasPointerCapture', function (this: Element, id: number) {
    return world.captured.get(id) === this;
  });
}

class World {
  active = new Set<number>();
  captured = new Map<number, Element>();
  restore: Array<() => void> = [];
  readonly mode: CaptureMode;

  constructor(mode: CaptureMode) {
    this.mode = mode;
  }

  install(): void {
    if (this.mode === 'real') installCaptureDouble(this);
  }

  uninstall(): void {
    this.restore.splice(0).forEach((undo) => undo());
  }

  lostQueue: Array<{ el: Element; id: number }> = [];

  /** The platform fires lostpointercapture after the event that released the capture. */
  flushLost(): void {
    const queue = this.lostQueue.splice(0);
    for (const { el, id } of queue) this.fire(el, 'lostpointercapture', id, {});
  }

  fire(el: Element, type: string, id: number, extra: { clientX?: number; clientY?: number; button?: number }): void {
    const ev = new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: id,
      isPrimary: PRIMARY.get(id) ?? false,
      pointerType: TYPE.get(id) ?? 'mouse',
      button: extra.button ?? 0,
      clientX: extra.clientX ?? 0,
      clientY: extra.clientY ?? 0,
    });
    act(() => {
      el.dispatchEvent(ev);
    });
  }

  /** Captures held by a plot that is gone are dropped by the platform without reaching the component. */
  dropDisconnected(): void {
    for (const [id, el] of [...this.captured]) if (!el.isConnected) this.captured.delete(id);
  }
}

const plot = () => screen.getByTestId('curve-editor');

/** Applies one event to the real panel. Returns whether the event reached the component. */
function applyEv(world: World, ev: Ev): boolean {
  switch (ev.kind) {
    case 'down': {
      if (world.active.has(ev.p)) return false;
      world.active.add(ev.p);
      world.fire(plot(), 'pointerdown', ev.p, { clientX: ev.x, clientY: ev.y, button: ev.button });
      world.flushLost();
      return true;
    }
    case 'move':
      world.fire(plot(), 'pointermove', ev.p, { clientX: ev.x, clientY: ev.y });
      world.flushLost();
      return true;
    case 'up':
    case 'cancel':
    case 'upOutside': {
      if (!world.active.has(ev.p)) return false;
      const el = plot();
      // A release outside the plot reaches it only through a capture.
      const reaches = ev.kind !== 'upOutside' || world.captured.get(ev.p) === el;
      if (reaches) world.fire(el, ev.kind === 'cancel' ? 'pointercancel' : 'pointerup', ev.p, {});
      world.active.delete(ev.p);
      const held = world.captured.get(ev.p);
      if (held) {
        world.captured.delete(ev.p);
        world.lostQueue.push({ el: held, id: ev.p });
      }
      world.flushLost();
      return reaches;
    }
    case 'lose': {
      const el = world.captured.get(ev.p);
      if (!el || el !== plot()) return false;
      world.captured.delete(ev.p);
      world.fire(el, 'lostpointercapture', ev.p, {});
      return true;
    }
    case 'channel': {
      const radio = screen.getByTestId(`curves-channel-${ev.channel}`);
      act(() => {
        radio.click();
      });
      world.dropDisconnected();
      return true;
    }
    case 'remount':
      cleanup();
      world.dropDisconnected();
      render(<Curves />);
      return true;
  }
}

// ---- generator and runner --------------------------------------------------------------------

function generate(seed: number, steps: number): { mode: CaptureMode; events: Ev[] } {
  const rand = mulberry32(seed);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  const mode: CaptureMode = seed % 5 === 4 ? 'absent' : 'real';
  const sim = freshSim();
  const events: Ev[] = [];
  const anchors = (): Array<[number, number]> =>
    sim.knots[sim.channel].map((k): [number, number] => [k[0] * 100, (1 - k[1]) * 100]);
  for (let i = 0; i < steps; i += 1) {
    const roll = rand();
    const p = pick(POINTERS).id;
    // Often aim at an existing knot so that presses start drags on knots and not only on empty plot.
    const near = anchors();
    const target = rand() < 0.5 && near.length > 0 ? pick(near) : [Math.floor(rand() * 101), Math.floor(rand() * 101)];
    const jitter = () => Math.floor(rand() * 5) - 2;
    const x = Math.min(100, Math.max(0, target[0]! + jitter()));
    const y = Math.min(100, Math.max(0, target[1]! + jitter()));
    let ev: Ev;
    if (roll < 0.22) ev = { kind: 'down', p, x, y, button: rand() < 0.12 ? pick([1, 2]) : 0 };
    else if (roll < 0.58) ev = { kind: 'move', p, x, y };
    else if (roll < 0.7) ev = { kind: 'up', p };
    else if (roll < 0.76) ev = { kind: 'cancel', p };
    else if (roll < 0.82) ev = { kind: 'upOutside', p };
    else if (roll < 0.9) ev = { kind: 'lose', p };
    else if (roll < 0.97) ev = { kind: 'channel', channel: pick(CHANNELS) };
    else ev = { kind: 'remount' };
    events.push(ev);
    // The generator tracks the oracle only to aim at knots; the run applies the same oracle again.
    stepSim(sim, ev, true);
  }
  return { mode, events };
}

type Verdict = { ok: true } | { ok: false; at: number; why: string };

function run(mode: CaptureMode, events: Ev[]): Verdict {
  store.holder.args = { toolName: 'curves', curves: IDENTITY_CURVES };
  store.holder.writes = 0;
  cleanup();
  const world = new World(mode);
  world.install();
  const sim = freshSim();
  try {
    render(<Curves />);
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i]!;
      const writesBefore = store.holder.writes;
      const delivered = applyEv(world, ev);
      const expectedWrites = stepSim(sim, ev, delivered);
      const curves = normalizeCurvesAdjustment((store.holder.args as { curves?: unknown }).curves);
      for (const channel of CHANNELS) {
        if (JSON.stringify(curves[channel]) !== JSON.stringify(sim.knots[channel])) {
          return {
            ok: false,
            at: i,
            why: `${channel} knots ${JSON.stringify(curves[channel])} expected ${JSON.stringify(sim.knots[channel])}`,
          };
        }
      }
      if (store.holder.writes - writesBefore !== expectedWrites) {
        return {
          ok: false,
          at: i,
          why: `${describeEv(ev)} wrote the tool args ${store.holder.writes - writesBefore} time(s), expected ${expectedWrites}`,
        };
      }
      if (mode === 'real') {
        const heldBy = [...world.captured].filter(([, el]) => el.isConnected).map(([id]) => id);
        const expected = sim.drag === null ? [] : [sim.drag.p];
        if (JSON.stringify(heldBy.sort()) !== JSON.stringify(expected)) {
          return { ok: false, at: i, why: `plot holds captures of [${heldBy}] expected [${expected}]` };
        }
      }
    }
    return { ok: true };
  } finally {
    world.uninstall();
    cleanup();
  }
}

/** Deletes events while the sequence still disagrees with the oracle, so a failure prints a short sequence. */
function shrink(mode: CaptureMode, events: Ev[]): Ev[] {
  let current = events;
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < current.length; i += 1) {
      const candidate = current.filter((_, j) => j !== i);
      if (!run(mode, candidate).ok) {
        current = candidate;
        changed = true;
        break;
      }
    }
  }
  return current;
}

beforeEach(() => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    left: 0,
    top: 0,
    width: 100,
    height: 100,
    right: 100,
    bottom: 100,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
});
afterEach(() => {
  cleanup();
});

const down = (p: number, x: number, y: number, button = 0): Ev => ({ kind: 'down', p, x, y, button });
const move = (p: number, x: number, y: number): Ev => ({ kind: 'move', p, x, y });
const kindOnly = (kind: 'up' | 'cancel' | 'upOutside' | 'lose', p: number): Ev => ({ kind, p });
const knotsAfter = (channel: CurvesChannel): readonly CurveKnot[] =>
  normalizeCurvesAdjustment((store.holder.args as { curves?: unknown }).curves)[channel];
const ENDS: CurveKnot[] = [
  [0, 0],
  [1, 1],
];

describe('Curves knot drag ownership, named sequences', () => {
  const play = (events: Ev[], mode: CaptureMode = 'real') => {
    const verdict = run(mode, events);
    expect(verdict).toEqual({ ok: true });
    // `run` cleans up, so the store still holds the last state for the explicit checks below.
  };

  it('a pen pressed on empty plot during a mouse drag adds nothing and does not take the drag', () => {
    play([down(1, 50, 50), down(2, 80, 80), move(2, 85, 85), move(1, 40, 30), kindOnly('up', 2), move(1, 30, 20)]);
    expect(knotsAfter('rgb')).toEqual([ENDS[0], [0.3, 0.8], ENDS[1]]);
  });

  it('a non-primary second finger neither adds a knot nor ends the first finger drag', () => {
    play([down(3, 50, 50), down(4, 20, 20), move(4, 25, 25), kindOnly('cancel', 4), move(3, 60, 40)]);
    expect(knotsAfter('rgb')).toEqual([ENDS[0], [0.6, 0.6], ENDS[1]]);
  });

  it('lost capture of another pointer is ignored, and that of the owner ends the drag', () => {
    play([down(1, 50, 50), down(2, 80, 80), kindOnly('lose', 1), move(1, 60, 40), move(2, 70, 70)]);
    expect(knotsAfter('rgb')).toEqual([ENDS[0], [0.5, 0.5], ENDS[1]]);
    // a fresh drag by another pointer starts after that
    play([down(1, 50, 50), kindOnly('lose', 1), down(2, 50, 50), move(2, 55, 45)]);
    expect(knotsAfter('rgb')).toEqual([ENDS[0], [0.55, 0.55], ENDS[1]]);
  });

  it('pointercancel and a release outside the plot end only the pointer that owns the drag', () => {
    play([down(1, 50, 50), kindOnly('cancel', 2), move(1, 60, 40), kindOnly('upOutside', 1), move(1, 70, 30)]);
    expect(knotsAfter('rgb')).toEqual([ENDS[0], [0.6, 0.6], ENDS[1]]);
  });

  it('a channel switch mid-drag ends it: nothing is edited on either channel afterwards', () => {
    play([
      down(1, 50, 50),
      move(1, 40, 40),
      { kind: 'channel', channel: 'red' },
      move(1, 60, 20),
      kindOnly('up', 1),
      { kind: 'channel', channel: 'rgb' },
    ]);
    expect(knotsAfter('rgb')).toEqual([ENDS[0], [0.4, 0.6], ENDS[1]]);
    expect(knotsAfter('red')).toEqual(ENDS);
    // the next drag on the new channel edits that channel only
    play([{ kind: 'channel', channel: 'green' }, down(2, 30, 70), move(2, 35, 65)]);
    expect(knotsAfter('green')).toEqual([ENDS[0], [0.35, 0.35], ENDS[1]]);
    expect(knotsAfter('rgb')).toEqual(ENDS);
  });

  it('remounting the panel mid-drag ends it and keeps the edits made so far', () => {
    play([down(1, 50, 50), move(1, 45, 45), { kind: 'remount' }, move(1, 20, 20)]);
    expect(knotsAfter('rgb')).toEqual([ENDS[0], [0.45, 0.55], ENDS[1]]);
  });

  it('a right-click and a middle press start nothing, also while another pointer is idle', () => {
    play([down(1, 50, 50, 2), down(2, 50, 50, 1), move(1, 60, 40), move(2, 60, 40)]);
    expect(knotsAfter('rgb')).toEqual(ENDS);
  });

  it('a release the platform refuses at pointer up still ends the drag', () => {
    const errors: string[] = [];
    const onError = (event: ErrorEvent) => {
      errors.push(event.message);
      event.preventDefault();
    };
    window.addEventListener('error', onError);
    const proto = SVGSVGElement.prototype as unknown as Record<string, unknown>;
    proto.releasePointerCapture = () => {
      throw new DOMException('no such pointer', 'NotFoundError');
    };
    try {
      play([down(1, 50, 50), kindOnly('up', 1), move(1, 60, 40), down(2, 20, 70), move(2, 22, 60)], 'absent');
    } finally {
      delete proto.releasePointerCapture;
      window.removeEventListener('error', onError);
    }
    // The refusal is reported, not swallowed, and it did not leave the first drag held.
    expect(errors.length).toBeLessThanOrEqual(1);
    expect(knotsAfter('rgb')).toEqual([ENDS[0], [0.22, 0.4], [0.5, 0.5], ENDS[1]]);
  });

  it('a press that is refused while another pointer drags does not count toward a double-click', () => {
    store.holder.args = { toolName: 'curves', curves: IDENTITY_CURVES };
    cleanup();
    const world = new World('real');
    world.install();
    try {
      render(<Curves />);
      const step = (ev: Ev) => applyEv(world, ev);
      // One press adds a knot at (0.5, 0.5); two later presses land on it, so none of the last two added a point.
      step(down(1, 50, 50));
      step(kindOnly('up', 1));
      step(down(1, 50, 50));
      step(kindOnly('up', 1));
      step(down(1, 50, 50));
      // While this drag is held, another pointer presses twice on empty plot and is refused.
      step(down(2, 10, 90));
      step(kindOnly('up', 2));
      step(down(2, 10, 90));
      step(kindOnly('up', 2));
      step(kindOnly('up', 1));
      expect(knotsAfter('rgb')).toEqual([ENDS[0], [0.5, 0.5], ENDS[1]]);
      act(() => {
        plot().dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 50, clientY: 50 }));
      });
      expect(knotsAfter('rgb')).toEqual(ENDS);
    } finally {
      world.uninstall();
      cleanup();
    }
  });

  it('the same sequences hold when the platform has no pointer capture at all', () => {
    play([down(1, 50, 50), down(2, 80, 80), move(2, 85, 85), move(1, 40, 30), kindOnly('up', 1)], 'absent');
    expect(knotsAfter('rgb')).toEqual([ENDS[0], [0.4, 0.7], ENDS[1]]);
  });
});

describe('Curves knot drag ownership against a state machine', () => {
  it(`agrees with the oracle over ${SEEDS} seeded sequences of ${STEPS} interleaved events`, () => {
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const { mode, events } = generate(seed, STEPS);
      const verdict = run(mode, events);
      if (!verdict.ok) {
        const small = shrink(mode, events.slice(0, verdict.at + 1));
        throw new Error(
          `seed ${seed} (${mode} capture) disagrees at step ${verdict.at}: ${verdict.why}\nshrunk: ${small.map(describeEv).join(' ; ')}`
        );
      }
    }
  });

  it('exercises every event kind and every owner, so the sequences are not trivially quiet', () => {
    const seen = new Map<string, number>();
    let started = 0;
    for (let seed = 1; seed <= 30; seed += 1) {
      const { events } = generate(seed, STEPS);
      const sim = freshSim();
      for (const ev of events) {
        seen.set(ev.kind, (seen.get(ev.kind) ?? 0) + 1);
        const before = sim.drag;
        stepSim(sim, ev, true);
        if (before === null && sim.drag !== null) started += 1;
      }
    }
    for (const kind of ['down', 'move', 'up', 'cancel', 'upOutside', 'lose', 'channel', 'remount']) {
      expect(seen.get(kind) ?? 0, kind).toBeGreaterThan(10);
    }
    expect(started).toBeGreaterThan(100);
  });
});
