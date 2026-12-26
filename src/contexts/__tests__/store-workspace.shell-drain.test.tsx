/**
 * PEWORK-1547: bringing a photo back from the workspace shell stages its display canvases, and the memory granted for
 * them is returned only when those canvases are known to be freed or are the ones on screen. Through the real store,
 * registry, ledger and the display's own staging.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { shellActivationBytes } from '../activation-admission.ts';
import { createStoreWorkspace, type StoreWorkspaceHost } from '../store-workspace.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import type { LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import {
  prepareDocumentSurfaces,
  publishDocumentSurfaces,
  registerDocumentSurface,
  resetUnfreedDocumentSurfacesForTests,
} from '../../util/document-surfaces.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

/** Canvases created from now on refuse to give their memory back. */
let refuseRelease = false;
let staged: HTMLCanvasElement[] = [];
const unregister: (() => void)[] = [];
/** Every reservation a test's ledger granted: some tests leave one held on purpose, and the next test needs its own ledger. */
const granted: { fail: () => void }[] = [];

/** Three mounted display canvases, owned as the editor's surfaces own theirs. */
function mountDisplays() {
  const refs = [0, 1, 2].map(() => {
    const ref = { current: document.createElement('canvas') as HTMLCanvasElement | null };
    unregister.push(
      registerDocumentSurface(ref, {
        current: () => ref.current,
        replace: (canvas) => {
          ref.current = canvas;
        },
      })
    );
    return ref;
  });
  const createElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation((tag: string, options?: ElementCreationOptions) => {
    const element = createElement(tag, options);
    if (tag !== 'canvas') return element;
    const canvas = element as HTMLCanvasElement;
    staged.push(canvas);
    if (refuseRelease) {
      let width = 300;
      Object.defineProperty(canvas, 'width', {
        get: () => width,
        set: (value: number) => {
          if (value === 0) throw new Error('the canvas cannot be freed');
          width = value;
        },
      });
    }
    return canvas;
  });
  return { refs };
}

const size = { width: 80, height: 60 };
const frame = documentFrameFromSize(size);
const display = { totalSize: size, documentFrame: frame, layers: {} };
const BOOM = new Error('boom');

function replacePayload(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const make = (id: string, order: number, isBedrock: boolean) =>
    createMockLayer({ id, name: `${documentId}-${id}`, order, isBedrock, pos: { x: 0, y: 0, ...size } });
  const layers: LayersRecord = { base: make('base', 0, true), target: make('target', 1, false) };
  return {
    documentId,
    history: [
      {
        id: `baseline-${documentId}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'base',
        documentSource: { layers, size, frame },
      },
    ],
    historyIndex: 0,
    updates: { layers, totalSize: size, documentFrame: frame, hasImage: true, fileName: `${documentId}.png` },
  };
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}

let photoCount = 0;
/** Paints nobody has finished yet, over every workspace of the running test. */
let unpainted: { documentId: string; resolve: () => void }[] = [];

/** A is parked with an edit and a redo, B is live and dirty. Every host call is recorded in order. */
function twoPhotos() {
  const displays = mountDisplays();
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  const calls: string[] = [];
  const state = {
    busy: false,
    historyPending: false,
    refuse: null as Action['type'] | null,
    /** While set, a switch stays in preparation until it resolves. */
    preparing: null as Promise<void> | null,
    paint: 'waits' as 'waits' | 'rejects' | 'throws',
  };
  const painted: typeof unpainted = [];
  unpainted = painted;
  const host: StoreWorkspaceHost = {
    getCurrentState: () => result.current.store.getCurrentState(),
    dispatch: (action) => {
      calls.push(action.type);
      if (action.type !== state.refuse) result.current.dispatch(action);
    },
    canTransition: () => !state.busy,
    prepare: async (target) => {
      await state.preparing;
      return target.data;
    },
    hasPendingHistory: () => state.historyPending,
    // The display's own staging, over three mounted canvases, exactly as the provider calls it.
    stageSurfaces: ({ documentId, totalSize: { width, height } }) =>
      prepareDocumentSurfaces(displays.refs, documentId, width, height, 1),
    afterPaint: (documentId) => {
      if (state.paint === 'throws') throw BOOM;
      if (state.paint === 'rejects') return Promise.reject(BOOM);
      return new Promise<void>((resolve) => {
        painted.push({ documentId, resolve });
      });
    },
  };
  const binding = createStoreWorkspace(host);
  const n = ++photoCount;
  const docA = `pressure-a-${n}`;
  const docB = `pressure-b-${n}`;
  act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload(docA) }));
  const a = binding.adoptLive('photo.png')!;
  act(() => {
    result.current.layers.removeLayer('target');
  });
  act(() => {
    result.current.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true });
  });
  let b = '';
  act(() => {
    const outcome = binding.addPhoto({ label: 'photo.png', payload: replacePayload(docB) });
    if (outcome.ok) b = outcome.sessionId;
  });
  act(() => {
    result.current.layers.removeLayer('target');
  });
  calls.length = 0;
  // Room for anything; a test about the budget installs its own.
  installLedger(1_000_000_000);
  const live = () => result.current.store.getCurrentState();
  const snapshot = () => binding.workspace.getSnapshot();
  const record = (id: string) => snapshot().sessions.find((session) => session.id === id);
  return { displays, result, host, binding, a, b, docA, docB, calls, state, painted, live, snapshot, record };
}

type Env = ReturnType<typeof twoPhotos>;

function closeActive(env: Env, id: string) {
  let outcome!: ReturnType<Env['binding']['closeActiveWithoutNeighbor']>;
  act(() => {
    outcome = env.binding.closeActiveWithoutNeighbor(id);
  });
  return outcome;
}

async function activate(env: Env, id: string) {
  let outcome!: Awaited<ReturnType<Env['binding']['activateFromShell']>>;
  await act(async () => {
    outcome = await env.binding.activateFromShell(id);
  });
  return outcome;
}

function installLedger(budget: number): WorkspaceMemoryLedger {
  const ledger = new WorkspaceMemoryLedger(budget);
  const tryReserve = ledger.tryReserve.bind(ledger);
  vi.spyOn(ledger, 'tryReserve').mockImplementation((...request) => {
    const result = tryReserve(...request);
    if (result.ok) granted.push(result.reservation);
    return result;
  });
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  return ledger;
}

/** The display publishes what was staged for the live photo, as its first layout effect does. */
function publish(env: Env) {
  act(() => publishDocumentSurfaces(env.displays.refs[0]!, env.live().documentId));
}

/** Paints finished: everything the workspace was waiting for resolves. */
async function paint(env: Env) {
  await act(async () => {
    for (const waiter of env.painted.splice(0)) waiter.resolve();
  });
}

const needed = shellActivationBytes(display, 1);
const held = { availableBytes: 0, openReservations: 1 };
const returned = { availableBytes: needed, openReservations: 0 };
const dimensions = () => staged.map((canvas) => [canvas.width, canvas.height]);

/** A photo parked, none active: the workspace shell, with exactly the memory one activation needs. */
function shell() {
  const env = twoPhotos();
  closeActive(env, env.b);
  const ledger = installLedger(needed);
  staged = [];
  return { env, ledger };
}

afterEach(async () => {
  refuseRelease = false;
  for (const waiter of unpainted.splice(0)) waiter.resolve();
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  cleanup();
  for (const remove of unregister.splice(0)) remove();
  vi.restoreAllMocks();
  resetUnfreedDocumentSurfacesForTests();
  for (const reservation of granted.splice(0)) {
    try {
      reservation.fail();
    } catch {
      /* already returned by the code under test */
    }
  }
  setExportMemoryPolicy(null);
});

describe('a refused switch out of the shell', () => {
  it('returns the memory once every staged canvas is freed', async () => {
    const { env, ledger } = shell();
    env.state.refuse = 'SWITCH_DOCUMENT';

    await expect(activate(env, env.a)).resolves.toMatchObject({ ok: false, reason: 'publish-failed' });

    expect(dimensions()).toEqual([
      [0, 0],
      [0, 0],
      [0, 0],
    ]);
    expect(ledger.snapshot()).toMatchObject(returned);
  });

  it('keeps the memory while a staged canvas cannot be freed, and grants it to nobody else', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { env, ledger } = shell();
    env.state.refuse = 'SWITCH_DOCUMENT';
    refuseRelease = true;

    await expect(activate(env, env.a)).resolves.toMatchObject({ ok: false, reason: 'publish-failed' });

    expect(ledger.snapshot()).toMatchObject(held);
    env.state.refuse = null;
    refuseRelease = false;
    await expect(activate(env, env.a)).resolves.toEqual({ ok: false, reason: 'memory-denied' });
    expect(ledger.snapshot()).toMatchObject(held);
  });
});

describe('a display that cannot be staged', () => {
  /** The second canvas has no owner any more: staging fails with one canvas already made. */
  const disown = () => unregister.splice(1, 1)[0]!();

  it('returns the memory when what it had made is freed', async () => {
    const { env, ledger } = shell();
    disown();

    await expect(activate(env, env.a)).resolves.toMatchObject({ ok: false, reason: 'prepare-failed' });

    expect(dimensions()).toEqual([[0, 0]]);
    expect(ledger.snapshot()).toMatchObject(returned);
  });

  it('keeps the memory when what it had made cannot be freed', async () => {
    const { env, ledger } = shell();
    disown();
    refuseRelease = true;

    await expect(activate(env, env.a)).resolves.toMatchObject({ ok: false, reason: 'prepare-failed' });

    expect(ledger.snapshot()).toMatchObject(held);
  });
});

describe('a request that cancels an activation under way', () => {
  /** Starts an activation whose preparation is held, cancels it, and reports what stood right after the cancel. */
  async function cancelWhilePreparing(env: Env, ledger: WorkspaceMemoryLedger) {
    let prepared!: () => void;
    env.state.preparing = new Promise<void>((resolve) => {
      prepared = resolve;
    });
    let running!: Promise<unknown>;
    let after!: { memory: unknown; canvases: number[][] };
    await act(async () => {
      running = env.binding.activateFromShell(env.a);
      env.binding.cancelPendingOperations();
      after = { memory: ledger.snapshot(), canvases: dimensions() };
      prepared();
      await running;
    });
    await expect(running).resolves.toEqual({ ok: false, reason: 'superseded' });
    return after;
  }

  it('frees the staged canvases, and only then returns the memory, without waiting for the preparation', async () => {
    const { env, ledger } = shell();

    const after = await cancelWhilePreparing(env, ledger);

    expect(after.canvases).toEqual([
      [0, 0],
      [0, 0],
      [0, 0],
    ]);
    expect(after.memory).toMatchObject(returned);
    expect(ledger.snapshot()).toMatchObject(returned);
  });

  it('completes, and keeps the memory, when the stage cannot be cancelled at all', async () => {
    const { env, ledger } = shell();
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stage = env.host.stageSurfaces!;
    Object.assign(env.host, {
      stageSurfaces: (...slice: Parameters<typeof stage>) => ({
        ...stage(...slice),
        cancel: () => {
          throw BOOM;
        },
      }),
    });

    const after = await cancelWhilePreparing(env, ledger);

    expect(after.memory).toMatchObject(held);
    expect(ledger.snapshot()).toMatchObject(held);
    expect(reported).toHaveBeenCalledWith(expect.any(String), BOOM);
  });

  it('keeps the memory when a cancelled canvas cannot be freed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { env, ledger } = shell();
    refuseRelease = true;

    const after = await cancelWhilePreparing(env, ledger);

    expect(after.memory).toMatchObject(held);
    expect(ledger.snapshot()).toMatchObject(held);
  });
});

describe('a photo that came back', () => {
  it('keeps the memory until its canvases are both on screen and painted', async () => {
    const { env, ledger } = shell();

    await expect(activate(env, env.a)).resolves.toEqual({ ok: true });
    await paint(env);
    // Painted, but the display has not taken the staged canvases yet.
    expect(ledger.snapshot()).toMatchObject(held);

    publish(env);

    expect(ledger.snapshot()).toMatchObject(returned);
  });

  it('returns the memory after the paint when its canvases are already on screen', async () => {
    const { env, ledger } = shell();

    await expect(activate(env, env.a)).resolves.toEqual({ ok: true });
    publish(env);
    expect(ledger.snapshot()).toMatchObject(held);
    await paint(env);

    expect(ledger.snapshot()).toMatchObject(returned);
  });

  it('keeps the memory when the display could neither take the staged canvases nor free them', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { env, ledger } = shell();
    refuseRelease = true;
    await expect(activate(env, env.a)).resolves.toEqual({ ok: true });
    // Another document's display publishes over this one: the staged canvases are discarded, and refuse to go.
    act(() => publishDocumentSurfaces(env.displays.refs[0]!, 'another-document'));

    await paint(env);

    expect(ledger.snapshot()).toMatchObject(held);
  });
});

describe('a photo that came back and left again before the display showed it', () => {
  /** Another parked photo, so that the one on screen can be parked. */
  function addSecond(env: Env) {
    act(() => {
      env.binding.addPhoto({ label: 'c', payload: replacePayload(`${env.docA}-c`) });
    });
  }

  it.each(['closed as the last photo', 'closed back to the shell'])(
    'drops the staged canvases and returns the memory when it is %s',
    async (how) => {
      const env = twoPhotos();
      if (how === 'closed back to the shell') addSecond(env);
      const survivors = env.snapshot().sessions.length;
      closeActive(env, env.snapshot().activeId!);
      const ledger = installLedger(shellActivationBytes(display, 1));
      staged = [];
      await expect(activate(env, env.a)).resolves.toEqual({ ok: true });

      await act(async () => {
        if (how === 'closed back to the shell') closeActive(env, env.a);
        else await env.binding.closePhoto(env.a, async () => 'discard');
      });
      await paint(env);

      expect(env.snapshot().activeId).toBeNull();
      expect(env.snapshot().sessions).toHaveLength(survivors - 2);
      expect(dimensions()).toEqual([
        [0, 0],
        [0, 0],
        [0, 0],
      ]);
      expect(ledger.snapshot()).toMatchObject(returned);
    }
  );
});
