import { fireEvent, render } from '@testing-library/react';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { AppKeyboardShortcuts } from '../AppKeyboardShortcuts.tsx';
import { KeyboardEventsProvider } from '../../../hooks/useKeyboardEvents.tsx';
import type { ToolArgs } from '../../../contexts/tool-types.ts';
import { claimDocumentGesture, releaseDocumentGesture } from '../../../hooks/document-gesture.ts';

/**
 * Meta+C / Ctrl+C (Copy) and Meta+V / Ctrl+V (Paste) driven through the REAL KeyboardEventsProvider
 * and the REAL AppKeyboardShortcuts, with controllable doubles for the three clipboard commands.
 * The keyboard dispatcher discards the handler's return value, so the handlers are the only place a
 * failed command can be reported. Every sequence is checked against a small independent model:
 *
 * - a rejection or a synchronous throw from Copy, from the in-app Paste or from the system-clipboard
 *   fallback is reported exactly once, with the very value that was thrown (same identity, whatever
 *   its type), is never an unhandled rejection and never escapes the keydown listener;
 * - a failed in-app Paste terminates that key intent: the system clipboard is never read after it;
 * - the system fallback runs only when the in-app Paste resolved false AND no selection clipboard
 *   existed when the key went down AND the (documentId, documentRevision) scope is unchanged when
 *   the answer arrives, and it is handed the scope the key went down with;
 * - the key is claimed (default prevented) exactly when the registration is enabled, the target is
 *   not editable and no document gesture is open; a held key never calls a command twice;
 * - a false Copy result is reported once without a second argument, a true one is silent, and a
 *   resolved Paste (true or false) is silent.
 *
 * The seeded sweep is cheap by default; set CLIPBOARD_SHORTCUT_SEEDS (a positive integer) for a
 * heavier run.
 */

const COPY_MESSAGE = 'Failed to copy selection';
const PASTE_MESSAGE = 'Failed to paste clipboard';

// Plain functions, not `vi.fn`: a mock wraps a returned promise with its own handler to record how it
// settled, which would mark a leaked rejection as handled and hide it from the process-level event.
const doubles = vi.hoisted(() => {
  const driver = {
    copy: null as null | (() => unknown),
    internal: null as null | (() => unknown),
    system: null as null | (() => unknown),
    stateHook: null as null | (() => void),
    calls: { copy: 0, internal: 0, system: [] as unknown[] },
  };
  return {
    driver,
    copyActiveSelection: (): unknown => {
      driver.calls.copy += 1;
      return driver.copy?.();
    },
    pasteSelectionClipboard: (): unknown => {
      driver.calls.internal += 1;
      return driver.internal?.();
    },
    pasteSystemClipboardImage: (scope?: unknown): unknown => {
      driver.calls.system.push(scope);
      return driver.system?.();
    },
  };
});
const { driver, copyActiveSelection, pasteSelectionClipboard, pasteSystemClipboardImage } = doubles;
const storeState = vi.hoisted(() => ({
  fileName: 'untitled.png',
  documentId: 'd1',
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
  useStore: () => [
    {
      ...storeState,
      getCurrentState: () => {
        driver.stateHook?.();
        return storeState;
      },
    },
    () => undefined,
  ],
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
    copyActiveSelection,
    hasActiveSelection: true,
    pasteSelectionClipboard,
    pasteSystemClipboardImage,
    layerViaCopy: () => Promise.resolve(true),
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

/** How one call of a clipboard double behaves. The `async` modes stay pending until a `settle` step. */
type Mode =
  | { m: 'asyncResolve'; b: boolean }
  | { m: 'asyncReject'; k: ThrownKind }
  | { m: 'immResolve'; b: boolean }
  | { m: 'immReject'; k: ThrownKind }
  | { m: 'syncThrow'; k: ThrownKind }
  | { m: 'thenableResolve'; b: boolean }
  | { m: 'thenableReject'; k: ThrownKind }
  | { m: 'thenableThrows'; k: ThrownKind };

function randomMode(random: Rand, falseBias: boolean): Mode {
  return weighted<() => Mode>(random, [
    [4, () => ({ m: 'asyncResolve', b: falseBias ? random() < 0.2 : true })],
    [4, () => ({ m: 'asyncResolve', b: false })],
    [5, () => ({ m: 'asyncReject', k: pick(random, THROWN_KINDS) })],
    [3, () => ({ m: 'immResolve', b: random() < 0.5 })],
    [4, () => ({ m: 'immReject', k: pick(random, THROWN_KINDS) })],
    [4, () => ({ m: 'syncThrow', k: pick(random, THROWN_KINDS) })],
    [2, () => ({ m: 'thenableReject', k: pick(random, THROWN_KINDS) })],
    [1, () => ({ m: 'thenableResolve', b: random() < 0.5 })],
    [1, () => ({ m: 'thenableThrows', k: pick(random, THROWN_KINDS) })],
  ])();
}

type CopyMode = { m: 'result'; b: boolean } | { m: 'syncThrow'; k: ThrownKind };

function randomCopyMode(random: Rand): CopyMode {
  return weighted<() => CopyMode>(random, [
    [5, () => ({ m: 'result', b: true })],
    [3, () => ({ m: 'result', b: false })],
    [5, () => ({ m: 'syncThrow', k: pick(random, THROWN_KINDS) })],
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

type Role = 'copy' | 'paste' | 'other';
type Variant = { name: string; init: KeyboardEventInit; role: Role; mod: boolean; repeat: boolean };

function variant(name: string, init: KeyboardEventInit): Variant {
  const key = (init.key ?? '').toLowerCase();
  return {
    name,
    init,
    role: key === 'c' ? 'copy' : key === 'v' ? 'paste' : 'other',
    mod: Boolean(init.metaKey || init.ctrlKey),
    repeat: Boolean(init.repeat),
  };
}

const META_C = variant('meta+c', { key: 'c', metaKey: true });
const META_V = variant('meta+v', { key: 'v', metaKey: true });
const CTRL_V = variant('ctrl+v', { key: 'v', ctrlKey: true });
const VARIANTS: readonly (readonly [number, Variant])[] = [
  [8, META_V],
  [5, CTRL_V],
  [1, variant('meta+ctrl+v', { key: 'v', metaKey: true, ctrlKey: true })],
  [2, variant('meta+shift+V', { key: 'V', metaKey: true, shiftKey: true })],
  [1, variant('meta+alt+v', { key: 'v', metaKey: true, altKey: true })],
  [3, variant('meta+v repeat', { key: 'v', metaKey: true, repeat: true })],
  [1, variant('plain v', { key: 'v' })],
  [8, META_C],
  [5, variant('ctrl+c', { key: 'c', ctrlKey: true })],
  [1, variant('meta+ctrl+c', { key: 'c', metaKey: true, ctrlKey: true })],
  [2, variant('meta+shift+C', { key: 'C', metaKey: true, shiftKey: true })],
  [1, variant('meta+alt+c', { key: 'c', metaKey: true, altKey: true })],
  [3, variant('meta+c repeat', { key: 'c', metaKey: true, repeat: true })],
  [1, variant('plain c', { key: 'c' })],
  // Other shortcuts interleaved: none of them may reach a clipboard command or log.
  [1, variant('meta+j', { key: 'j', metaKey: true })],
  [1, variant('meta+z', { key: 'z', metaKey: true })],
  [1, variant('meta+s', { key: 's', metaKey: true })],
  [1, variant('b', { key: 'b' })],
];

type Scope = { id: string; rev: number };
/** The store read that fails: the one at key down, or the re-read that guards the system fallback. */
type StateFault = { at: 'start' | 'reread'; k: ThrownKind };
type Mutation = { id?: string; rev?: number; clip?: boolean };

type Step =
  | {
      s: 'press';
      v: Variant;
      target: TargetName;
      copy: CopyMode;
      internal: Mode;
      system: Mode;
      tag: number;
      mutate?: Mutation;
      stateFault?: StateFault;
    }
  | { s: 'settle'; pick: number }
  | { s: 'flush' }
  | { s: 'unmount' }
  | { s: 'mount' }
  | { s: 'state'; mutate: Mutation }
  | { s: 'image'; on: boolean }
  | { s: 'claim' }
  | { s: 'release' };

const IDS = ['d1', 'd2'] as const;

function randomMutation(random: Rand): Mutation {
  const mutation: Mutation = {};
  const kind = random();
  if (kind < 0.3) mutation.rev = Math.floor(random() * 3);
  else if (kind < 0.5) mutation.id = pick(random, IDS);
  else if (kind < 0.65) {
    mutation.id = pick(random, IDS);
    mutation.rev = Math.floor(random() * 3);
  } else mutation.clip = random() < 0.5;
  return mutation;
}

function generateSequence(seed: number): Step[] {
  const random = seededRandom(seed);
  const length = 3 + Math.floor(random() * 13);
  const steps: Step[] = [];
  let tag = 0;
  for (let i = 0; i < length; i += 1) {
    const x = random();
    if (x < 0.5) {
      steps.push({
        s: 'press',
        v: weighted(random, VARIANTS),
        target: random() < 0.75 ? 'document' : pick(random, TARGETS),
        copy: randomCopyMode(random),
        internal: randomMode(random, true),
        system: randomMode(random, false),
        tag: tag++,
        mutate: random() < 0.25 ? randomMutation(random) : undefined,
        stateFault:
          random() < 0.12 ? { at: random() < 0.5 ? 'start' : 'reread', k: pick(random, THROWN_KINDS) } : undefined,
      });
    } else if (x < 0.7) steps.push({ s: 'settle', pick: Math.floor(random() * 1000) });
    else if (x < 0.74) steps.push({ s: 'flush' });
    else if (x < 0.78) steps.push({ s: 'unmount' });
    else if (x < 0.82) steps.push({ s: 'mount' });
    else if (x < 0.92) steps.push({ s: 'state', mutate: randomMutation(random) });
    else if (x < 0.95) steps.push({ s: 'image', on: random() < 0.6 });
    else if (x < 0.98) steps.push({ s: 'claim' });
    else steps.push({ s: 'release' });
  }
  return steps;
}

function press(
  v: Variant,
  target: TargetName,
  internal: Mode,
  system: Mode = { m: 'asyncResolve', b: true },
  tag = 0,
  mutate?: Mutation,
  copy: CopyMode = { m: 'result', b: true },
  stateFault?: StateFault
): Step {
  return { s: 'press', v, target, copy, internal, system, tag, mutate, stateFault };
}

type Observed = {
  prevented: boolean | null;
  copyCalls: number;
  internalCalls: number;
  systemCalls: unknown[];
  logs: unknown[][];
  escaped: number;
};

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
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

type Reread = { k: ThrownKind; tag: string };
type Pending = { settle: (() => void) | null; systemMode: Mode; systemTag: string; reread: Reread | null };

/** The result one call of a double returns (or throws) for `mode`. Async modes park a settle function. */
function resultFor(
  mode: Mode,
  tag: string,
  pendings: Pending[],
  systemMode: Mode,
  systemTag: string,
  reread: Reread | null
): unknown {
  switch (mode.m) {
    case 'asyncResolve': {
      let resolve!: (value: boolean) => void;
      const promise = new Promise<boolean>((r) => {
        resolve = r;
      });
      pendings.push({ settle: () => resolve(mode.b), systemMode, systemTag, reread });
      return promise;
    }
    case 'asyncReject': {
      let reject!: (reason: unknown) => void;
      const promise = new Promise<boolean>((_, r) => {
        reject = r;
      });
      const reason = makeThrown(mode.k, tag);
      pendings.push({ settle: () => reject(reason), systemMode, systemTag, reread });
      return promise;
    }
    case 'immResolve':
      return Promise.resolve(mode.b);
    case 'immReject':
      return Promise.reject(makeThrown(mode.k, tag));
    case 'syncThrow':
      throw makeThrown(mode.k, tag);
    case 'thenableResolve':
      return { then: (resolve: (value: boolean) => void) => resolve(mode.b) };
    case 'thenableReject': {
      const reason = makeThrown(mode.k, tag);
      return { then: (_resolve: unknown, reject: (reason: unknown) => void) => reject(reason) };
    }
    case 'thenableThrows': {
      const reason = makeThrown(mode.k, tag);
      return {
        then: () => {
          throw reason;
        },
      };
    }
  }
}

type Current = {
  tag: number;
  press: Extract<Step, { s: 'press' }> | null;
  system: { mode: Mode; tag: string } | null;
  keydown: boolean;
  reread: Reread | null;
};

function applyMutation(mutation: Mutation | undefined) {
  if (!mutation) return;
  if (mutation.id !== undefined) storeState.documentId = mutation.id;
  if (mutation.rev !== undefined) storeState.documentRevision = mutation.rev;
  if (mutation.clip !== undefined) storeState.selectionClipboard = mutation.clip ? { bitmap: {} } : null;
}

function rereadOf(step: Extract<Step, { s: 'press' }>): Reread | null {
  return step.stateFault?.at === 'reread' ? { k: step.stateFault.k, tag: `r${step.tag}` } : null;
}

async function runSequence(steps: Step[]): Promise<{ observed: Observed[]; unhandled: unknown[] }> {
  const observed: Observed[] = [];
  const pendings: Pending[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  let escaped = 0;
  const onError = (event: ErrorEvent) => {
    escaped += 1;
    event.preventDefault();
  };
  // jsdom never dispatches `unhandledrejection` on the window, so the process-level event is the
  // one that actually reports a leaked rejection here. Holding a listener also keeps the test
  // runner from counting a leak as a run-level error.
  process.on('unhandledRejection', onUnhandled);
  window.addEventListener('error', onError);
  const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const current: Current = { tag: 0, press: null, system: null, keydown: false, reread: null };
  driver.stateHook = () => {
    if (current.keydown) {
      const fault = current.press?.stateFault;
      if (fault?.at === 'start') throw makeThrown(fault.k, `g${current.tag}`);
    } else if (current.reread) {
      const { k, tag } = current.reread;
      current.reread = null;
      throw makeThrown(k, tag);
    }
  };
  driver.copy = () => {
    const mode = (current.press as Extract<Step, { s: 'press' }>).copy;
    if (mode.m === 'syncThrow') throw makeThrown(mode.k, `c${current.tag}`);
    return mode.b;
  };
  driver.internal = () => {
    const step = current.press as Extract<Step, { s: 'press' }>;
    return resultFor(step.internal, `i${step.tag}`, pendings, step.system, `s${step.tag}`, rereadOf(step));
  };
  driver.system = () => {
    const system = current.system as { mode: Mode; tag: string };
    return resultFor(system.mode, system.tag, pendings, system.mode, system.tag, null);
  };
  driver.calls.copy = 0;
  driver.calls.internal = 0;
  driver.calls.system = [];
  storeState.hasImage = true;
  storeState.documentId = 'd1';
  storeState.documentRevision = 0;
  storeState.selectionClipboard = null;
  let mounted = true;
  let gesture = false;
  const makeTree = () => (
    <KeyboardEventsProvider>
      <AppKeyboardShortcuts />
    </KeyboardEventsProvider>
  );
  let view = render(makeTree());
  const record = (
    before: { copy: number; internal: number; system: number; logs: number; escaped: number },
    prevented: boolean | null
  ) => {
    observed.push({
      prevented,
      copyCalls: driver.calls.copy - before.copy,
      internalCalls: driver.calls.internal - before.internal,
      systemCalls: driver.calls.system.slice(before.system),
      logs: consoleSpy.mock.calls.slice(before.logs).map((call) => [...call]),
      escaped: escaped - before.escaped,
    });
  };
  const snapshot = () => ({
    copy: driver.calls.copy,
    internal: driver.calls.internal,
    system: driver.calls.system.length,
    logs: consoleSpy.mock.calls.length,
    escaped,
  });
  try {
    for (const step of steps) {
      const before = snapshot();
      let prevented: boolean | null = null;
      switch (step.s) {
        case 'press': {
          current.tag = step.tag;
          current.press = step;
          current.system = { mode: step.system, tag: `s${step.tag}` };
          current.reread = rereadOf(step);
          const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...step.v.init });
          current.keydown = true;
          try {
            prevented = !fireEvent(hostElements[step.target] as Element, event);
          } finally {
            current.keydown = false;
          }
          // Applied before any microtask runs: the answer then arrives into a changed document.
          applyMutation(step.mutate);
          break;
        }
        case 'settle': {
          const live = pendings.filter((p) => p.settle);
          const target = live.length ? live[step.pick % live.length] : undefined;
          if (target?.settle) {
            current.system = { mode: target.systemMode, tag: target.systemTag };
            current.reread = target.reread;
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
        case 'state':
          applyMutation(step.mutate);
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
      current.reread = null;
      record(before, prevented);
    }
  } finally {
    const before = snapshot();
    if (mounted) view.unmount();
    // Settle whatever is still pending one call at a time, in creation order, so nothing leaks into
    // the next sequence and a fallback that a late answer starts is itself observed and settled.
    for (let guard = 0; guard < 64; guard += 1) {
      const next = pendings.find((p) => p.settle);
      if (!next?.settle) break;
      current.system = { mode: next.systemMode, tag: next.systemTag };
      current.reread = next.reread;
      next.settle();
      next.settle = null;
      await microtasks();
      current.reread = null;
    }
    await microtasks();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    record(before, null);
    process.off('unhandledRejection', onUnhandled);
    window.removeEventListener('error', onError);
    consoleSpy.mockRestore();
    driver.copy = null;
    driver.internal = null;
    driver.system = null;
    driver.stateHook = null;
    storeState.hasImage = true;
    storeState.documentId = 'd1';
    storeState.documentRevision = 0;
    storeState.selectionClipboard = null;
  }
  return { observed, unhandled };
}

/**
 * Independent model of the contract. It never looks at the component: thrown values are referred to
 * by a marker and resolved to the real value through its tag when the log is compared.
 */
type Marker = { tag: string; kind: ThrownKind };
type ExpectedLog = [string] | [string, Marker];
type Expected = {
  prevented: boolean | null;
  copyCalls: number;
  internalCalls: number;
  systemCalls: Scope[];
  logs: ExpectedLog[];
};
type ModelPending = {
  kind: 'internal' | 'system';
  outcome: { resolved: boolean } | { rejected: Marker };
  scope: Scope;
  hasClip: boolean;
  systemMode: Mode;
  systemTag: string;
  reread: Marker | null;
};

function outcomeOf(mode: Mode, tag: string): ModelPending['outcome'] {
  switch (mode.m) {
    case 'asyncResolve':
    case 'immResolve':
    case 'thenableResolve':
      return { resolved: mode.b };
    default:
      return { rejected: { tag, kind: mode.k } };
  }
}

const isAsync = (mode: Mode) => mode.m === 'asyncResolve' || mode.m === 'asyncReject';

function expectedFor(steps: Step[]): Expected[] {
  const expected: Expected[] = [];
  let mounted = true;
  let hasImage = true;
  let gesture = false;
  const state = { id: 'd1', rev: 0, clip: false };
  const pending: ModelPending[] = [];
  const mutate = (mutation: Mutation | undefined) => {
    if (!mutation) return;
    if (mutation.id !== undefined) state.id = mutation.id;
    if (mutation.rev !== undefined) state.rev = mutation.rev;
    if (mutation.clip !== undefined) state.clip = mutation.clip;
  };
  const startSystem = (entry: ModelPending, out: Expected) => {
    out.systemCalls.push({ id: entry.scope.id, rev: entry.scope.rev });
    const outcome = outcomeOf(entry.systemMode, entry.systemTag);
    if (isAsync(entry.systemMode)) {
      pending.push({ ...entry, kind: 'system', outcome, reread: null });
    } else if ('rejected' in outcome) out.logs.push([PASTE_MESSAGE, outcome.rejected]);
  };
  const answer = (entry: ModelPending, out: Expected) => {
    const { outcome } = entry;
    if ('rejected' in outcome) {
      out.logs.push([PASTE_MESSAGE, outcome.rejected]);
      return;
    }
    if (entry.kind === 'system' || outcome.resolved || entry.hasClip) return;
    if (entry.reread) {
      out.logs.push([PASTE_MESSAGE, entry.reread]);
      return;
    }
    if (state.id === entry.scope.id && state.rev === entry.scope.rev) startSystem(entry, out);
  };
  for (const step of steps) {
    const out: Expected = { prevented: null, copyCalls: 0, internalCalls: 0, systemCalls: [], logs: [] };
    switch (step.s) {
      case 'press': {
        const claimed =
          mounted && step.v.role !== 'other' && step.v.mod && hasImage && !EDITABLE[step.target] && !gesture;
        out.prevented = step.v.role === 'other' ? null : claimed;
        if (claimed && !step.v.repeat) {
          if (step.v.role === 'copy') {
            out.copyCalls = 1;
            const mode = step.copy;
            if (mode.m === 'syncThrow') out.logs.push([COPY_MESSAGE, { tag: `c${step.tag}`, kind: mode.k }]);
            else if (!mode.b) out.logs.push([COPY_MESSAGE]);
          } else if (step.stateFault?.at === 'start') {
            // The store read that opens the request fails before any command is called.
            out.logs.push([PASTE_MESSAGE, { tag: `g${step.tag}`, kind: step.stateFault.k }]);
          } else {
            out.internalCalls = 1;
            const entry: ModelPending = {
              kind: 'internal',
              outcome: outcomeOf(step.internal, `i${step.tag}`),
              scope: { id: state.id, rev: state.rev },
              hasClip: state.clip,
              systemMode: step.system,
              systemTag: `s${step.tag}`,
              reread: step.stateFault?.at === 'reread' ? { tag: `r${step.tag}`, kind: step.stateFault.k } : null,
            };
            if (isAsync(step.internal)) pending.push(entry);
            else {
              // The state change a press may carry lands before any microtask, as in the component's own tests.
              mutate(step.mutate);
              answer(entry, out);
              expected.push(out);
              continue;
            }
          }
        }
        mutate(step.mutate);
        break;
      }
      case 'settle': {
        if (pending.length) {
          const [settled] = pending.splice(step.pick % pending.length, 1);
          if (settled) answer(settled, out);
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
      case 'state':
        mutate(step.mutate);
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
    expected.push(out);
  }
  const tail: Expected = { prevented: null, copyCalls: 0, internalCalls: 0, systemCalls: [], logs: [] };
  for (let guard = 0; guard < 64 && pending.length; guard += 1) {
    const [settled] = pending.splice(0, 1);
    if (settled) answer(settled, tail);
  }
  expected.push(tail);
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
  if (step.s === 'press') {
    const calls =
      step.v.role === 'copy'
        ? JSON.stringify(step.copy)
        : `${JSON.stringify(step.internal)}/${JSON.stringify(step.system)}`;
    return `press(${step.v.name}@${step.target},${calls}${step.mutate ? `,mutate ${JSON.stringify(step.mutate)}` : ''}${step.stateFault ? `,state fault ${JSON.stringify(step.stateFault)}` : ''})`;
  }
  return step.s === 'state' ? `state ${JSON.stringify(step.mutate)}` : step.s;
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
    if (got.copyCalls !== want.copyCalls) out.push(`${label}: copy calls ${got.copyCalls}, want ${want.copyCalls}`);
    if (got.internalCalls !== want.internalCalls) {
      out.push(`${label}: in-app paste calls ${got.internalCalls}, want ${want.internalCalls}`);
    }
    const gotScopes = got.systemCalls.map((scope) => {
      const { documentId, documentRevision } = scope as { documentId: string; documentRevision: number };
      return `${documentId}@${documentRevision}`;
    });
    const wantScopes = want.systemCalls.map((scope) => `${scope.id}@${scope.rev}`);
    if (JSON.stringify(gotScopes) !== JSON.stringify(wantScopes)) {
      out.push(`${label}: system paste calls ${JSON.stringify(gotScopes)}, want ${JSON.stringify(wantScopes)}`);
    }
    if (got.escaped !== 0) out.push(`${label}: ${got.escaped} error(s) escaped the keydown listener`);
    if (got.logs.length !== want.logs.length) {
      out.push(`${label}: console.error calls ${got.logs.length}, want ${want.logs.length}`);
      return;
    }
    want.logs.forEach((wantLog, j) => {
      const gotLog = got.logs[j] as unknown[];
      if (gotLog[0] !== wantLog[0] || gotLog.length !== wantLog.length) {
        out.push(`${label}: log ${j} has ${gotLog.length} arguments, want ${wantLog.length}`);
      } else if (wantLog.length === 2 && !sameThrown(gotLog[1], wantLog[1])) {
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
  const configured = Number(process.env.CLIPBOARD_SHORTCUT_SEEDS);
  return Number.isInteger(configured) && configured > 0 ? configured : 250;
})();

const RESOLVE_FALSE: Mode = { m: 'immResolve', b: false };

describe('Meta/Ctrl+C and Meta/Ctrl+V: fault containment contract', () => {
  it.each(THROWN_KINDS)('reports a Copy that throws %s once, as the thrown value', async (kind) => {
    const { diffs, unhandled } = await check([
      press(META_C, 'document', RESOLVE_FALSE, RESOLVE_FALSE, 0, undefined, { m: 'syncThrow', k: kind }),
      press(META_C, 'document', RESOLVE_FALSE, RESOLVE_FALSE, 1),
    ]);
    expect(diffs).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it.each(THROWN_KINDS)(
    'reports an in-app Paste rejection of %s once and never reads the system clipboard',
    async (kind) => {
      const { diffs, unhandled } = await check([
        press(META_V, 'document', { m: 'asyncReject', k: kind }),
        { s: 'settle', pick: 0 },
        press(CTRL_V, 'document', { m: 'immReject', k: kind }, RESOLVE_FALSE, 1),
        press(META_V, 'document', { m: 'syncThrow', k: kind }, RESOLVE_FALSE, 2),
        press(META_V, 'document', { m: 'thenableReject', k: kind }, RESOLVE_FALSE, 3),
        press(META_V, 'document', { m: 'thenableThrows', k: kind }, RESOLVE_FALSE, 4),
      ]);
      expect(diffs).toEqual([]);
      expect(unhandled).toEqual([]);
    }
  );

  it.each(THROWN_KINDS)('reports a system-clipboard Paste fault of %s once, as the thrown value', async (kind) => {
    const { diffs, unhandled } = await check([
      press(META_V, 'document', { m: 'immResolve', b: false }, { m: 'syncThrow', k: kind }, 0),
      press(META_V, 'document', { m: 'immResolve', b: false }, { m: 'immReject', k: kind }, 1),
      press(META_V, 'document', { m: 'immResolve', b: false }, { m: 'asyncReject', k: kind }, 2),
      { s: 'settle', pick: 0 },
      press(META_V, 'document', { m: 'asyncResolve', b: false }, { m: 'thenableReject', k: kind }, 3),
      { s: 'settle', pick: 0 },
      press(META_V, 'document', { m: 'immResolve', b: false }, { m: 'thenableThrows', k: kind }, 4),
    ]);
    expect(diffs).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it('keeps the system fallback to a resolved-false answer on an unchanged scope with no local clipboard', async () => {
    const { diffs, unhandled } = await check([
      press(META_V, 'document', { m: 'asyncResolve', b: true }, RESOLVE_FALSE, 0),
      { s: 'settle', pick: 0 },
      press(META_V, 'document', { m: 'asyncResolve', b: false }, { m: 'immResolve', b: true }, 1),
      { s: 'settle', pick: 0 },
      press(META_V, 'document', { m: 'asyncResolve', b: false }, { m: 'immResolve', b: false }, 2),
      { s: 'state', mutate: { clip: true } },
      { s: 'settle', pick: 0 },
      { s: 'state', mutate: { clip: false } },
      { s: 'state', mutate: { clip: true } },
      press(META_V, 'document', { m: 'asyncResolve', b: false }, { m: 'immResolve', b: true }, 3),
      { s: 'state', mutate: { clip: false } },
      { s: 'settle', pick: 0 },
    ]);
    expect(diffs).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it('refuses the fallback when only the revision, only the document or both changed while the answer was pending', async () => {
    const { diffs, unhandled } = await check([
      press(META_V, 'document', { m: 'asyncResolve', b: false }, { m: 'immResolve', b: true }, 0),
      { s: 'state', mutate: { rev: 1 } },
      { s: 'settle', pick: 0 },
      press(META_V, 'document', { m: 'asyncResolve', b: false }, { m: 'immResolve', b: true }, 1),
      { s: 'state', mutate: { id: 'd2' } },
      { s: 'settle', pick: 0 },
      press(META_V, 'document', { m: 'asyncResolve', b: false }, { m: 'immResolve', b: true }, 2),
      { s: 'state', mutate: { id: 'd1', rev: 2 } },
      { s: 'settle', pick: 0 },
      // A scope that left and came back is the same scope again.
      press(META_V, 'document', { m: 'asyncResolve', b: false }, { m: 'immResolve', b: true }, 3),
      { s: 'state', mutate: { rev: 3 } },
      { s: 'state', mutate: { id: 'd2' } },
      { s: 'state', mutate: { id: 'd1', rev: 2 } },
      { s: 'settle', pick: 0 },
    ]);
    expect(diffs).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it('decides the fallback from the scope an already-settled answer finds, and from the clipboard at key down', async () => {
    const { diffs, unhandled } = await check([
      press(META_V, 'document', RESOLVE_FALSE, RESOLVE_FALSE, 0, { rev: 1 }),
      press(META_V, 'document', RESOLVE_FALSE, RESOLVE_FALSE, 1, { id: 'd2' }),
      press(META_V, 'document', RESOLVE_FALSE, RESOLVE_FALSE, 2, { clip: true }),
      press(META_V, 'document', RESOLVE_FALSE, RESOLVE_FALSE, 3),
    ]);
    expect(diffs).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it('does not call or log for a held key, an editable target, an open gesture, no image or an unmounted tree', async () => {
    const fault: Mode = { m: 'syncThrow', k: 'error' };
    const copyFault: CopyMode = { m: 'syncThrow', k: 'error' };
    const repeatV = variant('meta+v repeat', { key: 'v', metaKey: true, repeat: true });
    const repeatC = variant('meta+c repeat', { key: 'c', metaKey: true, repeat: true });
    const { diffs, unhandled } = await check([
      press(repeatV, 'document', fault),
      press(repeatC, 'document', fault, fault, 0, undefined, copyFault),
      press(META_V, 'textInput', fault),
      press(META_C, 'textarea', fault, fault, 0, undefined, copyFault),
      press(META_V, 'contenteditable', fault),
      press(META_C, 'select', fault, fault, 0, undefined, copyFault),
      { s: 'claim' },
      press(META_V, 'document', fault),
      press(META_C, 'document', fault, fault, 0, undefined, copyFault),
      { s: 'release' },
      { s: 'image', on: false },
      press(META_V, 'document', fault),
      press(META_C, 'document', fault, fault, 0, undefined, copyFault),
      { s: 'image', on: true },
      { s: 'unmount' },
      press(META_V, 'document', fault),
      press(META_C, 'document', fault, fault, 0, undefined, copyFault),
    ]);
    expect(diffs).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it('claims the key on non-text controls and with extra modifiers', async () => {
    const fault: Mode = { m: 'syncThrow', k: 'object' };
    const copyFault: CopyMode = { m: 'syncThrow', k: 'object' };
    const { diffs, unhandled } = await check([
      press(META_V, 'rangeInput', fault, fault, 0),
      press(META_C, 'checkbox', fault, fault, 1, undefined, copyFault),
      press(META_V, 'button', fault, fault, 2),
      press(variant('meta+ctrl+v', { key: 'v', metaKey: true, ctrlKey: true }), 'document', fault, fault, 3),
      press(
        variant('meta+shift+C', { key: 'C', metaKey: true, shiftKey: true }),
        'document',
        fault,
        fault,
        4,
        undefined,
        copyFault
      ),
      press(variant('plain v', { key: 'v' }), 'document', fault, fault, 5),
      press(variant('plain c', { key: 'c' }), 'document', fault, fault, 6, undefined, copyFault),
    ]);
    expect(diffs).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it('still reports and still falls back for answers that arrive after the shortcuts unmounted', async () => {
    const { diffs, unhandled } = await check([
      press(META_V, 'document', { m: 'asyncReject', k: 'error' }, RESOLVE_FALSE, 0),
      press(META_V, 'document', { m: 'asyncResolve', b: false }, { m: 'immReject', k: 'string' }, 1),
      { s: 'unmount' },
      { s: 'settle', pick: 0 },
      { s: 'settle', pick: 0 },
    ]);
    expect(diffs).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it(`matches the model over ${SEEDS} seeded key sequences with no unhandled rejection and no escaped error`, async () => {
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
