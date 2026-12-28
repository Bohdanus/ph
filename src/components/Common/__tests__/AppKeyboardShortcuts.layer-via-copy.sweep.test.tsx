import { fireEvent, render } from '@testing-library/react';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { AppKeyboardShortcuts } from '../AppKeyboardShortcuts.tsx';
import { KeyboardEventsProvider } from '../../../hooks/useKeyboardEvents.tsx';
import type { ToolArgs } from '../../../contexts/tool-types.ts';
import { claimDocumentGesture, releaseDocumentGesture } from '../../../hooks/document-gesture.ts';

/**
 * Meta+J / Ctrl+J (Layer via Copy) driven through the REAL KeyboardEventsProvider and the REAL
 * AppKeyboardShortcuts, with a controllable `layerViaCopy` double. The keyboard dispatcher
 * discards the handler's return value, so the handler is the only place a rejected copy can be
 * reported. Every sequence is checked against a small independent model of the contract:
 *
 * - a rejection or a synchronous throw is reported exactly once, with the very value that was
 *   thrown (same identity, whatever its type), and never as an unhandled rejection;
 * - a `false` result is reported once, without a second argument; a `true` result is silent;
 * - the key is claimed (default prevented) exactly when the registration is enabled, the target
 *   is not editable and no document gesture is open; a held key never calls the command twice;
 * - an empty selection is a silent no-op; nothing else in the file logs.
 *
 * The seeded sweep is cheap by default; set REV_BE_SEEDS (a positive integer) for a heavier run.
 */

const MESSAGE = 'Failed to create a layer from the active selection';

const driver = vi.hoisted(() => ({ onCall: null as null | (() => unknown) }));
const layerViaCopy = vi.hoisted(() => vi.fn((): unknown => driver.onCall?.()));
const clipboardState = vi.hoisted(() => ({ hasActiveSelection: true }));
const storeState = vi.hoisted(() => ({
  fileName: 'untitled.png',
  documentId: 'document-1',
  documentRevision: 0,
  selectionClipboard: null as unknown,
  totalSize: { width: 800, height: 600 },
  documentFrame: { x: 0, y: 0, width: 800, height: 600 },
  hasImage: true,
  toolName: 'brush' as string,
  activeLayerId: 'layer-1' as string | null,
  viewState: { panX: 0, panY: 0, zoom: 1, fitScaleCompensation: 1, rotation: 0, fitToScreen: true },
  setViewState: () => undefined,
  layers: { 'layer-1': { id: 'layer-1', pos: { x: 20, y: 30 }, isBedrock: false, locked: false } },
}));

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [{ ...storeState, getCurrentState: () => storeState }, () => undefined],
}));
vi.mock('../../../contexts/useHistory.ts', () => ({
  useHistory: () => ({ canUndo: () => false, undo: () => undefined, canRedo: () => false, redo: () => undefined }),
}));
vi.mock('../../../hooks/useApp.ts', () => ({
  useApp: () => ({ goToTool: () => undefined, handleImageSave: () => undefined }),
}));
vi.mock('../../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 1 }));
vi.mock('../../../hooks/useDevicePixelRatio.ts', () => ({ useDevicePixelRatio: () => 1 }));
vi.mock('../../../contexts/useFile.tsx', () => ({
  useFile: () => ({ openSaveImageDialog: () => Promise.resolve(null) }),
}));
vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({
    arrangeLayer: () => undefined,
    commitDirtyTool: () => ({ committed: 'layer' }),
    nudgeLayerByKeyboard: () => true,
  }),
}));
vi.mock('../../../hooks/useMoveSelectionGesture.ts', () => ({ useMoveSelectionNudge: () => () => undefined }));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: { toolName: 'brush' } as ToolArgs, patchToolArgs: () => undefined }),
}));
vi.mock('../../../contexts/useSelectionClipboard.ts', () => ({
  useSelectionClipboard: () => ({
    copyActiveSelection: () => true,
    hasActiveSelection: clipboardState.hasActiveSelection,
    pasteSelectionClipboard: () => Promise.resolve(true),
    pasteSystemClipboardImage: () => Promise.resolve(false),
    layerViaCopy,
  }),
}));
vi.mock('../../../contexts/PanelLayout.tsx', () => ({
  usePanelLayout: () => ({ layersVisible: true, toggleLayersVisibility: () => undefined }),
}));

type Rand = () => number;

function seededRandom(seed: number): Rand {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(random: Rand, items: readonly T[]): T {
  return items[Math.floor(random() * items.length)] as T;
}

function weighted<T>(random: Rand, items: readonly (readonly [number, T])[]): T {
  const total = items.reduce((sum, [weight]) => sum + weight, 0);
  let x = random() * total;
  for (const [weight, value] of items) {
    x -= weight;
    if (x < 0) return value;
  }
  return (items[items.length - 1] as readonly [number, T])[1];
}

type ThrownKind = 'error' | 'typeerror' | 'string' | 'undefined' | 'null' | 'object' | 'thenable' | 'zero';
const THROWN_KINDS: readonly ThrownKind[] = [
  'error',
  'typeerror',
  'string',
  'undefined',
  'null',
  'object',
  'thenable',
  'zero',
];

/** How one call of the double behaves. Async modes stay pending until a `settle` step. */
type CallMode =
  | { m: 'asyncResolve'; b: boolean }
  | { m: 'asyncReject'; k: ThrownKind }
  | { m: 'immResolve'; b: boolean }
  | { m: 'immReject'; k: ThrownKind }
  | { m: 'plain'; b: boolean }
  | { m: 'syncThrow'; k: ThrownKind }
  | { m: 'thenableReject'; k: ThrownKind }
  | { m: 'thenableResolve'; b: boolean }
  | { m: 'thenableThrows'; k: ThrownKind };

function randomCallMode(random: Rand): CallMode {
  return weighted<() => CallMode>(random, [
    [4, () => ({ m: 'asyncResolve', b: true })],
    [3, () => ({ m: 'asyncResolve', b: false })],
    [6, () => ({ m: 'asyncReject', k: pick(random, THROWN_KINDS) })],
    [3, () => ({ m: 'immResolve', b: random() < 0.5 })],
    [4, () => ({ m: 'immReject', k: pick(random, THROWN_KINDS) })],
    [1, () => ({ m: 'plain', b: random() < 0.5 })],
    [4, () => ({ m: 'syncThrow', k: pick(random, THROWN_KINDS) })],
    [2, () => ({ m: 'thenableReject', k: pick(random, THROWN_KINDS) })],
    [1, () => ({ m: 'thenableResolve', b: random() < 0.5 })],
    [1, () => ({ m: 'thenableThrows', k: pick(random, THROWN_KINDS) })],
  ])();
}

const TARGETS = [
  'document',
  'textInput',
  'textarea',
  'contenteditable',
  'rangeInput',
  'checkbox',
  'button',
  'select',
] as const;
type TargetName = (typeof TARGETS)[number];
const EDITABLE: Record<TargetName, boolean> = {
  document: false,
  textInput: true,
  textarea: true,
  contenteditable: true,
  rangeInput: false,
  checkbox: false,
  button: false,
  select: true,
};

type Variant = { name: string; init: KeyboardEventInit; isJ: boolean; mod: boolean; repeat: boolean; other: boolean };

function variant(name: string, init: KeyboardEventInit, other = false): Variant {
  return {
    name,
    init,
    isJ: (init.key ?? '').toLowerCase() === 'j',
    mod: Boolean(init.metaKey || init.ctrlKey),
    repeat: Boolean(init.repeat),
    other,
  };
}

const META_J = variant('meta+j', { key: 'j', metaKey: true });
const VARIANTS: readonly (readonly [number, Variant])[] = [
  [10, META_J],
  [6, variant('ctrl+j', { key: 'j', ctrlKey: true })],
  [2, variant('meta+shift+J', { key: 'J', metaKey: true, shiftKey: true })],
  [2, variant('meta+alt+j', { key: 'j', metaKey: true, altKey: true })],
  [3, variant('meta+j repeat', { key: 'j', metaKey: true, repeat: true })],
  [2, variant('plain j', { key: 'j' })],
  [1, variant('shift+j', { key: 'j', shiftKey: true })],
  [1, variant('meta+k', { key: 'k', metaKey: true })],
  // Other shortcuts interleaved: none of them may call or log through the Layer via Copy path.
  [1, variant('meta+v', { key: 'v', metaKey: true }, true)],
  [1, variant('meta+c', { key: 'c', metaKey: true }, true)],
  [1, variant('meta+z', { key: 'z', metaKey: true }, true)],
  [1, variant('meta+s', { key: 's', metaKey: true }, true)],
  [1, variant('F7', { key: 'F7' }, true)],
  [1, variant('b', { key: 'b' }, true)],
];

type Step =
  | { s: 'press'; v: Variant; target: TargetName; mode: CallMode; tag: number }
  | { s: 'settle'; pick: number }
  | { s: 'flush' }
  | { s: 'unmount' }
  | { s: 'mount' }
  | { s: 'selection'; on: boolean }
  | { s: 'image'; on: boolean }
  | { s: 'claim' }
  | { s: 'release' };

function generateSequence(seed: number): Step[] {
  const random = seededRandom(seed);
  const length = 3 + Math.floor(random() * 12);
  const steps: Step[] = [];
  let tag = 0;
  for (let i = 0; i < length; i += 1) {
    const x = random();
    if (x < 0.5) {
      steps.push({
        s: 'press',
        v: weighted(random, VARIANTS),
        target: random() < 0.7 ? 'document' : pick(random, TARGETS),
        mode: randomCallMode(random),
        tag: tag++,
      });
    } else if (x < 0.7) steps.push({ s: 'settle', pick: Math.floor(random() * 1000) });
    else if (x < 0.76) steps.push({ s: 'flush' });
    else if (x < 0.8) steps.push({ s: 'unmount' });
    else if (x < 0.84) steps.push({ s: 'mount' });
    else if (x < 0.9) steps.push({ s: 'selection', on: random() < 0.5 });
    else if (x < 0.93) steps.push({ s: 'image', on: random() < 0.6 });
    else if (x < 0.97) steps.push({ s: 'claim' });
    else steps.push({ s: 'release' });
  }
  return steps;
}

function press(v: Variant, target: TargetName, mode: CallMode, tag = 0): Step {
  return { s: 'press', v, target, mode, tag };
}

type Observed = { prevented: boolean | null; calls: number; logs: unknown[][] };

/** Thrown values by identity (objects) or by value (strings), so a logged argument can be traced to its call. */
const thrownTags = new Map<unknown, string>();

function makeThrown(kind: ThrownKind, tag: string): unknown {
  let value: unknown;
  switch (kind) {
    case 'error':
      value = new Error(`boom ${tag}`);
      break;
    case 'typeerror':
      value = new TypeError(`type ${tag}`);
      break;
    case 'string':
      value = `str ${tag}`;
      break;
    case 'undefined':
      return undefined;
    case 'null':
      return null;
    case 'zero':
      return 0;
    case 'object':
      value = { tag };
      break;
    case 'thenable':
      value = { tag, then: () => undefined };
      break;
  }
  thrownTags.set(value, tag);
  return value;
}

const hostElements = (() => {
  const make = (tagName: string, attributes: Record<string, string> = {}) => {
    const element = document.createElement(tagName);
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
    document.body.appendChild(element);
    return element;
  };
  const elements: Record<TargetName, Element | Document> = {
    document,
    textInput: make('input', { type: 'text' }),
    textarea: make('textarea'),
    contenteditable: make('div', { contenteditable: 'true' }),
    rangeInput: make('input', { type: 'range' }),
    checkbox: make('input', { type: 'checkbox' }),
    button: make('button'),
    select: make('select'),
  };
  return elements;
})();

afterAll(() => {
  for (const target of TARGETS) {
    if (target !== 'document') (hostElements[target] as Element).remove();
  }
});

async function microtasks() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

type Pending = { settle: (() => void) | null };

function makeDriver(pendings: Pending[], current: { tag: number; mode: CallMode | null }) {
  return (): unknown => {
    const mode = current.mode as CallMode;
    const tag = `t${current.tag}`;
    switch (mode.m) {
      case 'asyncResolve': {
        let resolve!: (value: boolean) => void;
        const promise = new Promise<boolean>((r) => {
          resolve = r;
        });
        pendings.push({ settle: () => resolve(mode.b) });
        return promise;
      }
      case 'asyncReject': {
        let reject!: (reason: unknown) => void;
        const promise = new Promise<boolean>((_, r) => {
          reject = r;
        });
        const reason = makeThrown(mode.k, tag);
        pendings.push({ settle: () => reject(reason) });
        return promise;
      }
      case 'immResolve':
        return Promise.resolve(mode.b);
      case 'immReject':
        return Promise.reject(makeThrown(mode.k, tag));
      case 'plain':
        return mode.b;
      case 'syncThrow':
        throw makeThrown(mode.k, tag);
      case 'thenableReject': {
        const reason = makeThrown(mode.k, tag);
        return { then: (_resolve: unknown, reject: (reason: unknown) => void) => reject(reason) };
      }
      case 'thenableResolve':
        return { then: (resolve: (value: boolean) => void) => resolve(mode.b) };
      case 'thenableThrows': {
        const reason = makeThrown(mode.k, tag);
        return {
          then: () => {
            throw reason;
          },
        };
      }
    }
  };
}

async function runSequence(steps: Step[]): Promise<{ observed: Observed[]; unhandled: unknown[] }> {
  const observed: Observed[] = [];
  const pendings: Pending[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  // jsdom never dispatches `unhandledrejection` on the window, so the process-level event is the
  // one that actually reports a leaked rejection here.
  process.on('unhandledRejection', onUnhandled);
  const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const current = { tag: 0, mode: null as CallMode | null };
  driver.onCall = makeDriver(pendings, current);
  layerViaCopy.mockClear();
  storeState.hasImage = true;
  clipboardState.hasActiveSelection = true;
  let mounted = true;
  let gesture = false;
  const makeTree = () => (
    <KeyboardEventsProvider>
      <AppKeyboardShortcuts />
    </KeyboardEventsProvider>
  );
  let view = render(makeTree());
  try {
    for (const step of steps) {
      const callsBefore = layerViaCopy.mock.calls.length;
      const logsBefore = consoleSpy.mock.calls.length;
      let prevented: boolean | null = null;
      switch (step.s) {
        case 'press': {
          current.tag = step.tag;
          current.mode = step.mode;
          const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...step.v.init });
          prevented = !fireEvent(hostElements[step.target] as Element, event);
          break;
        }
        case 'settle': {
          const live = pendings.filter((p) => p.settle);
          const target = live.length ? live[step.pick % live.length] : undefined;
          if (target?.settle) {
            target.settle();
            target.settle = null;
          }
          break;
        }
        case 'flush':
          break;
        case 'unmount':
          if (mounted) {
            view.unmount();
            mounted = false;
            gesture = false;
          }
          break;
        case 'mount':
          if (!mounted) {
            view = render(makeTree());
            mounted = true;
          }
          break;
        case 'selection':
          clipboardState.hasActiveSelection = step.on;
          if (mounted) view.rerender(makeTree());
          break;
        case 'image':
          storeState.hasImage = step.on;
          if (mounted) view.rerender(makeTree());
          break;
        case 'claim':
          if (mounted && !gesture) gesture = claimDocumentGesture('brush-stroke', 1);
          break;
        case 'release':
          if (mounted && gesture) {
            releaseDocumentGesture('brush-stroke', 1);
            gesture = false;
          }
          break;
      }
      await microtasks();
      observed.push({
        prevented,
        calls: layerViaCopy.mock.calls.length - callsBefore,
        logs: consoleSpy.mock.calls.slice(logsBefore).map((call) => [...call]),
      });
    }
  } finally {
    const tailStart = consoleSpy.mock.calls.length;
    if (mounted) view.unmount();
    // Settle whatever is still pending, in creation order, so nothing leaks into the next sequence.
    for (const pending of pendings) pending.settle?.();
    await microtasks();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    observed.push({ prevented: null, calls: 0, logs: consoleSpy.mock.calls.slice(tailStart).map((call) => [...call]) });
    process.off('unhandledRejection', onUnhandled);
    consoleSpy.mockRestore();
    driver.onCall = null;
    storeState.hasImage = true;
    clipboardState.hasActiveSelection = true;
  }
  return { observed, unhandled };
}

/**
 * Independent model of the contract. It never looks at the component: thrown values are referred
 * to by a marker and resolved to the real value through its tag when the log is compared.
 */
type Marker = { tag: string; kind: ThrownKind };

function expectedFor(steps: Step[]): Observed[] {
  const expected: Observed[] = [];
  let mounted = true;
  let hasImage = true;
  let hasSelection = true;
  let gesture = false;
  const pending: { mode: CallMode; marker: Marker | null }[] = [];
  const logsFor = (mode: CallMode, marker: Marker | null): unknown[][] => {
    switch (mode.m) {
      case 'asyncResolve':
      case 'immResolve':
      case 'plain':
      case 'thenableResolve':
        return mode.b ? [] : [[MESSAGE]];
      default:
        return [[MESSAGE, marker]];
    }
  };
  for (const step of steps) {
    const entry: Observed = { prevented: null, calls: 0, logs: [] };
    switch (step.s) {
      case 'press': {
        const claimed = mounted && step.v.isJ && step.v.mod && hasImage && !EDITABLE[step.target] && !gesture;
        entry.prevented = step.v.other ? null : claimed;
        if (claimed && !step.v.repeat && hasSelection) {
          entry.calls = 1;
          const mode = step.mode;
          const marker: Marker | null = 'k' in mode ? { tag: `t${step.tag}`, kind: mode.k } : null;
          if (mode.m === 'asyncResolve' || mode.m === 'asyncReject') pending.push({ mode, marker });
          else entry.logs.push(...logsFor(mode, marker));
        }
        break;
      }
      case 'settle': {
        if (pending.length) {
          const index = step.pick % pending.length;
          const [settled] = pending.splice(index, 1);
          if (settled) entry.logs.push(...logsFor(settled.mode, settled.marker));
        }
        break;
      }
      case 'unmount':
        if (mounted) {
          mounted = false;
          gesture = false;
        }
        break;
      case 'mount':
        mounted = true;
        break;
      case 'selection':
        hasSelection = step.on;
        break;
      case 'image':
        hasImage = step.on;
        break;
      case 'claim':
        if (mounted) gesture = true;
        break;
      case 'release':
        if (mounted) gesture = false;
        break;
      case 'flush':
        break;
    }
    expected.push(entry);
  }
  const tail: unknown[][] = [];
  for (const settled of pending) tail.push(...logsFor(settled.mode, settled.marker));
  expected.push({ prevented: null, calls: 0, logs: tail });
  return expected;
}

function sameThrown(loggedArgument: unknown, marker: Marker): boolean {
  switch (marker.kind) {
    case 'undefined':
      return loggedArgument === undefined;
    case 'null':
      return loggedArgument === null;
    case 'zero':
      return loggedArgument === 0;
    default:
      return thrownTags.get(loggedArgument) === marker.tag;
  }
}

function describeStep(step: Step): string {
  return step.s === 'press' ? `press(${step.v.name}@${step.target},${JSON.stringify(step.mode)})` : step.s;
}

function differences(steps: Step[], observed: Observed[]): string[] {
  const expected = expectedFor(steps);
  const out: string[] = [];
  expected.forEach((want, i) => {
    const got = observed[i];
    const label = i < steps.length ? `step ${i} ${describeStep(steps[i] as Step)}` : 'final drain';
    if (!got) {
      out.push(`${label}: missing observation`);
      return;
    }
    if (want.prevented !== null && got.prevented !== want.prevented) {
      out.push(`${label}: defaultPrevented ${String(got.prevented)}, want ${String(want.prevented)}`);
    }
    if (got.calls !== want.calls) out.push(`${label}: layerViaCopy calls ${got.calls}, want ${want.calls}`);
    if (got.logs.length !== want.logs.length) {
      out.push(`${label}: console.error calls ${got.logs.length}, want ${want.logs.length}`);
      return;
    }
    want.logs.forEach((wantLog, j) => {
      const gotLog = got.logs[j] as unknown[];
      if (gotLog[0] !== wantLog[0] || gotLog.length !== wantLog.length) {
        out.push(`${label}: log ${j} has ${gotLog.length} arguments, want ${wantLog.length}`);
      } else if (wantLog.length === 2 && !sameThrown(gotLog[1], wantLog[1] as Marker)) {
        out.push(`${label}: log ${j} does not carry the thrown value itself`);
      }
    });
  });
  return out;
}

async function check(steps: Step[]): Promise<{ diffs: string[]; unhandled: unknown[] }> {
  thrownTags.clear();
  const { observed, unhandled } = await runSequence(steps);
  return { diffs: differences(steps, observed), unhandled };
}

const SEEDS = (() => {
  const configured = Number(process.env.REV_BE_SEEDS);
  return Number.isInteger(configured) && configured > 0 ? configured : 300;
})();

describe('Meta+J Layer via Copy: reporting contract', () => {
  it.each(THROWN_KINDS)('reports a rejection with %s once, as the thrown value', async (kind) => {
    const { diffs, unhandled } = await check([
      press(META_J, 'document', { m: 'asyncReject', k: kind }),
      { s: 'settle', pick: 0 },
    ]);
    expect(diffs).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it.each(THROWN_KINDS)('reports a synchronous throw of %s once, as the thrown value', async (kind) => {
    const { diffs, unhandled } = await check([press(META_J, 'document', { m: 'syncThrow', k: kind })]);
    expect(diffs).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it.each(THROWN_KINDS)('reports a rejected thenable result with %s once', async (kind) => {
    const { diffs, unhandled } = await check([
      press(META_J, 'document', { m: 'thenableReject', k: kind }),
      press(META_J, 'document', { m: 'thenableThrows', k: kind }),
      press(META_J, 'document', { m: 'immReject', k: kind }),
    ]);
    expect(diffs).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it('keeps the false result reported exactly once and the true result silent', async () => {
    const { diffs, unhandled } = await check([
      press(META_J, 'document', { m: 'immResolve', b: false }),
      press(META_J, 'document', { m: 'immResolve', b: true }),
      press(META_J, 'document', { m: 'asyncResolve', b: false }),
      { s: 'settle', pick: 0 },
      press(META_J, 'document', { m: 'plain', b: false }),
    ]);
    expect(diffs).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it('reports overlapping slow calls independently, in settle order', async () => {
    const { diffs, unhandled } = await check([
      press(META_J, 'document', { m: 'asyncReject', k: 'error' }, 0),
      press(META_J, 'document', { m: 'asyncResolve', b: false }, 1),
      press(META_J, 'document', { m: 'asyncReject', k: 'string' }, 2),
      press(META_J, 'document', { m: 'asyncResolve', b: true }, 3),
      { s: 'settle', pick: 2 },
      { s: 'settle', pick: 0 },
      { s: 'settle', pick: 5 },
    ]);
    expect(diffs).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it('still reports a rejection that settles after the shortcuts unmounted', async () => {
    const { diffs, unhandled } = await check([
      press(META_J, 'document', { m: 'asyncReject', k: 'error' }),
      { s: 'unmount' },
      { s: 'settle', pick: 0 },
    ]);
    expect(diffs).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it('does not call or log for a held key, an editable target, an open gesture, no image or no selection', async () => {
    const reject: CallMode = { m: 'syncThrow', k: 'error' };
    const { diffs, unhandled } = await check([
      press(variant('meta+j repeat', { key: 'j', metaKey: true, repeat: true }), 'document', reject),
      press(META_J, 'textInput', reject),
      press(META_J, 'textarea', reject),
      press(META_J, 'contenteditable', reject),
      press(META_J, 'select', reject),
      { s: 'claim' },
      press(META_J, 'document', reject),
      { s: 'release' },
      { s: 'image', on: false },
      press(META_J, 'document', reject),
      { s: 'image', on: true },
      { s: 'selection', on: false },
      press(META_J, 'document', reject),
    ]);
    expect(diffs).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it('claims the key on non-text controls and with extra modifiers', async () => {
    const reject: CallMode = { m: 'syncThrow', k: 'object' };
    const { diffs, unhandled } = await check([
      press(META_J, 'rangeInput', reject, 0),
      press(META_J, 'checkbox', reject, 1),
      press(META_J, 'button', reject, 2),
      press(variant('ctrl+j', { key: 'j', ctrlKey: true }), 'document', reject, 3),
      press(variant('meta+shift+J', { key: 'J', metaKey: true, shiftKey: true }), 'document', reject, 4),
    ]);
    expect(diffs).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it(`matches the model over ${SEEDS} seeded interleavings with no unhandled rejection`, async () => {
    const failures: string[] = [];
    let leaked = 0;
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const steps = generateSequence(seed);
      const { diffs, unhandled } = await check(steps);
      leaked += unhandled.length;
      if (diffs.length && failures.length < 5) {
        failures.push(`seed ${seed}: ${diffs.slice(0, 3).join(' | ')} :: ${steps.map(describeStep).join(' ; ')}`);
      }
    }
    expect(failures).toEqual([]);
    expect(leaked).toBe(0);
  }, 300_000);
});
