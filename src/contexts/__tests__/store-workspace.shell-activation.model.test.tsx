/**
 * PEWORK-1547: seeded sequences of shell activations, judged by a model written from the stated behaviour.
 *
 * The real StoreProvider, workspace store, registry, memory ledger and the display's own surface staging run. The model:
 *  - an activation holds one grant on the ledger from its admission;
 *  - a refused, cancelled or failed attempt frees the canvases it staged and gives the grant back only when every one is
 *    freed; an unresolved canvas keeps the grant until actual retirement retry, and refuses independent allocation;
 *  - a published attempt gives the grant back only when its photo has been painted and its staged canvases are settled
 *    (taken by the display, or freed); a photo that leaves before the display took them drops them;
 *  - one attempt's grant is never returned for another's, and nothing is freed twice.
 * After every operation the ledger (reservations and bytes), the staged canvases (alive, freed, on screen, how many times a
 * free was attempted) and the store's live document are compared with the model.
 *
 * The seeded harness supplies the real Store lifetime authority to its semantic Workspace host.
 * Faults are INJECTED: a canvas that refuses to be freed, a staging that fails after some canvases were made, a switch the
 * store refuses, a preparation that stays pending, a cancel, a leave before the display committed.
 *
 * SHELL_MODEL_SEEDS (default 24) sets how many seeded sequences run, SHELL_MODEL_SEED_BASE (default 1) the first seed and
 * SHELL_MODEL_LENGTH (default 14) the operations in each. A failing sequence is shrunk and printed with its seed.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { EditorAuthority } from '../editor-authority.ts';
import { pageView } from '../open-physical-scope.ts';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
const probe = vi.hoisted(() => ({ authority: null as EditorAuthority | null }));
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  const observed = observeEditorAuthorityFactory(actual);
  return {
    ...observed,
    createEditorAuthority(read?: Parameters<typeof actual.createEditorAuthority>[0]) {
      const authority = observed.createEditorAuthority(read);
      probe.authority = authority;
      return authority;
    },
  };
});

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { createStoreWorkspace, type StoreWorkspaceHost } from '../store-workspace.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import type { LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import {
  prepareDocumentSurfaces,
  publishDocumentSurfaces,
  registerDocumentSurface,
} from '../../util/document-surfaces.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

type Size = { width: number; height: number };
const SIZES: readonly Size[] = [
  { width: 80, height: 60 },
  { width: 50, height: 40 },
  { width: 120, height: 90 },
  { width: 64, height: 48 },
  { width: 30, height: 30 },
];
/** Four display canvases and the compositor's two, at ratio 1, with no layer drawn again from its source. */
const grantOf = ({ width, height }: Size) => 24 * width * height;
const UNINIT = 'uninitialized';

const SEEDS = Number(process.env.SHELL_MODEL_SEEDS ?? 24);
const SEED_BASE = Number(process.env.SHELL_MODEL_SEED_BASE ?? 1);
const LENGTH = Number(process.env.SHELL_MODEL_LENGTH ?? 14);

function rng(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Op =
  | { k: 'activate'; pick: number; failAt: number; stuck: readonly boolean[]; hold: boolean; refuse: boolean }
  | { k: 'release-prepare' }
  | { k: 'cancel' }
  | { k: 'commit' }
  | { k: 'paint' }
  | { k: 'leave' }
  | { k: 'retry-retirement' }
  | { k: 'add'; size: number };

function generate(seed: number, length: number): Op[] {
  const next = rng(seed);
  const pickOf = (n: number) => Math.floor(next() * n);
  const ops: Op[] = [];
  for (let index = 0; index < length; index += 1) {
    const roll = next();
    if (roll < 0.3) {
      ops.push({
        k: 'activate',
        pick: pickOf(4),
        failAt: next() < 0.18 ? 1 + pickOf(3) : 0,
        stuck: [next() < 0.12, next() < 0.12, next() < 0.12],
        hold: next() < 0.3,
        refuse: next() < 0.15,
      });
    } else if (roll < 0.42) ops.push({ k: 'release-prepare' });
    else if (roll < 0.5) ops.push({ k: 'cancel' });
    else if (roll < 0.65) ops.push({ k: 'commit' });
    else if (roll < 0.8) ops.push({ k: 'paint' });
    else if (roll < 0.9) ops.push({ k: 'leave' });
    else ops.push({ k: 'add', size: pickOf(SIZES.length) });
  }
  return ops;
}

type StageState = 'none' | 'pending' | 'displayed' | 'freed' | 'unfreed';
type Attempt = {
  n: number;
  docId: string;
  grant: number;
  phase: 'inflight' | 'published' | 'ended';
  stage: StageState;
  paint: 'none' | 'awaiting-commit' | 'awaiting-paint' | 'painted';
};

type Photo = { sessionId: string; docId: string; size: Size };
type Canvas = {
  element: HTMLCanvasElement;
  zeroWrites: number;
  successfulZeroWrites: number;
  stuck: boolean;
  stage: number;
  index: number;
};
type Answer = Awaited<ReturnType<ReturnType<typeof createStoreWorkspace>['activateFromShell']>>;

function replacePayload(documentId: string, size: Size): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const frame = documentFrameFromSize(size);
  const layers: LayersRecord = {
    base: createMockLayer({
      id: 'base',
      name: `${documentId}-base`,
      order: 0,
      isBedrock: true,
      pos: { x: 0, y: 0, ...size },
    }),
  };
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

const coverage: Record<string, number> = {};
const hit = (name: string) => {
  coverage[name] = (coverage[name] ?? 0) + 1;
};

const nativeWidth = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;
const unregister: (() => void)[] = [];
let sequenceCount = 0;

/** One sequence against the real code. Returns the first disagreement, or null. */
async function run(ops: readonly Op[], seed: number): Promise<string | null> {
  expect(pageView().hasUnsettledMemory()).toBe(false);
  expect(pageView().heavyHeld()).toBe(false);
  const displays = [0, 1, 2].map(() => {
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
  const { result } = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return { store, dispatch };
    },
    { wrapper: StoreProvider }
  );

  // Canvases made while a stage is being prepared are recorded and made to misbehave as the plan says.
  const made: Canvas[] = [];
  let recording: { stage: number; plan: { failAt: number; stuck: readonly boolean[] }; count: number } | null = null;
  const createElement = document.createElement.bind(document);
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const creating = vi
    .spyOn(document, 'createElement')
    .mockImplementation((tag: string, options?: ElementCreationOptions) => {
      const element = createElement(tag, options);
      if (tag !== 'canvas' || !recording) return element;
      const canvas = element as HTMLCanvasElement;
      const record: Canvas = {
        element: canvas,
        zeroWrites: 0,
        successfulZeroWrites: 0,
        stuck: recording.plan.stuck[recording.count] ?? false,
        stage: recording.stage,
        index: recording.count,
      };
      recording.count += 1;
      Object.defineProperty(canvas, 'width', {
        configurable: true,
        get: () => nativeWidth.get!.call(canvas) as number,
        set: (value: number) => {
          if (value === 0) {
            record.zeroWrites += 1;
            if (record.stuck) throw new Error('the canvas cannot be freed');
          }
          nativeWidth.set!.call(canvas, value);
          if (value === 0) record.successfulZeroWrites += 1;
        },
      });
      if (recording.plan.failAt === recording.count) (canvas as { getContext: unknown }).getContext = () => null;
      made.push(record);
      return canvas;
    });

  const state = { refuseSwitch: false, held: null as Promise<void> | null };
  let committedId: string | null = UNINIT;
  let awaitingCommit: (() => void)[] = [];
  let awaitingPaint: (() => void)[] = [];
  let stagePlan: { failAt: number; stuck: readonly boolean[] } = { failAt: 0, stuck: [false, false, false] };
  let stages = 0;
  let cap = 0;
  let ledger!: WorkspaceMemoryLedger;
  const installLedger = (budget: number) => {
    ledger = new WorkspaceMemoryLedger(budget);
    setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
    cap = budget;
  };
  expect(probe.authority).not.toBeNull();
  const host: StoreWorkspaceHost = {
    // Capture the real Store lifetime root once, then let its semantic commands own
    // preparation, staging, publication and release. No per-dispatch minting.
    authority: probe.authority!,
    getCurrentState: () => result.current.store.getCurrentState(),
    dispatch: (action) => {
      if (action.type === 'SWITCH_DOCUMENT' && state.refuseSwitch) return;
      result.current.dispatch(action);
    },
    prepare: async (target) => {
      await state.held;
      return target.data;
    },
    stageSurfaces: ({ documentId, totalSize: { width, height } }) => {
      stages += 1;
      recording = { stage: stages, plan: stagePlan, count: 0 };
      try {
        return prepareDocumentSurfaces(displays, documentId, width, height, 1);
      } finally {
        recording = null;
      }
    },
    afterPaint: (documentId) =>
      new Promise<void>((resolve) => {
        if (committedId === null || committedId === documentId) awaitingPaint.push(resolve);
        else awaitingCommit.push(() => awaitingPaint.push(resolve));
      }),
  };
  const binding = createStoreWorkspace(host);

  // The model's own state.
  const attempts: Attempt[] = [];
  let parked: Photo[] = [];
  let live: Photo | null = null;
  let callPending = false;
  let heldCall: {
    resolve: () => void;
    promise: Promise<Answer>;
    attempt: Attempt;
    refuse: boolean;
    photo: Photo;
  } | null = null;
  let lastCommitted: string = UNINIT;
  let photoCounter = 0;
  const docFor = () => `shell-model-${seed}-${sequenceCount}-${(photoCounter += 1)}`;
  const liveState = () => result.current.store.getCurrentState();
  const snapshot = () => binding.workspace.getSnapshot();

  // Setup: four photos, the last closed, so three are parked in the shell. Room for anything while this is done.
  installLedger(1_000_000_000);
  const openedSizes = [SIZES[0]!, SIZES[1]!, SIZES[2]!, SIZES[4]!];
  act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload(docFor(), openedSizes[0]!) }));
  binding.adoptLive('p0');
  for (let i = 1; i < openedSizes.length; i += 1) {
    act(() => {
      expect(binding.addPhoto({ label: `p${i}`, payload: replacePayload(docFor(), openedSizes[i]!) }).ok).toBe(true);
    });
  }
  let closedToShell!: ReturnType<typeof binding.closeActiveWithoutNeighbor>;
  act(() => {
    closedToShell = binding.closeActiveWithoutNeighbor(snapshot().activeId!);
  });
  if (!closedToShell.ok) return `setup could not reach the shell: ${JSON.stringify(closedToShell)}`;
  parked = snapshot().sessions.map((session, index) => ({
    sessionId: session.id,
    docId: (session.data as { documentId: string }).documentId,
    size: openedSizes[index]!,
  }));
  installLedger(Math.round(grantOf(SIZES[2]!) * [1, 1.2, 2, 2.5, 4][Math.floor(rng(seed ^ 0x9e3779b9)() * 5)]!));
  made.length = 0;
  stages = 0;

  function shouldHold(attempt: Attempt): boolean {
    if (attempt.phase === 'inflight') return true;
    if (attempt.phase === 'ended') return attempt.stage === 'unfreed';
    return !(attempt.paint === 'painted' && attempt.stage !== 'pending' && attempt.stage !== 'unfreed');
  }
  const held = () => attempts.filter(shouldHold);
  const pendingStage = () => attempts.find((attempt) => attempt.stage === 'pending');
  /** A stage that is freed is freed, unless a canvas it made will not go: then the memory stays held for good. */
  const freeOutcome = (attempt: Attempt, to: StageState = 'freed') => {
    const stuck = made.some((c) => c.stage === attempt.n && c.stuck);
    attempt.stage = stuck ? 'unfreed' : to;
  };

  async function doCommit() {
    const liveId = liveState().documentId;
    await act(async () => {
      if (liveId !== lastCommitted) {
        lastCommitted = liveId;
        publishDocumentSurfaces(displays[0]!, liveId);
        const stage = pendingStage();
        if (stage) {
          if (stage.docId === liveId) {
            stage.stage = 'displayed';
            hit('display took the stage');
          } else {
            freeOutcome(stage);
            hit('display discarded a stage of another photo');
          }
        }
      }
      committedId = liveId;
      const waiting = awaitingCommit;
      awaitingCommit = [];
      for (const resolve of waiting) resolve();
      for (const attempt of attempts) if (attempt.paint === 'awaiting-commit') attempt.paint = 'awaiting-paint';
      await Promise.resolve();
    });
  }

  async function doPaint() {
    await act(async () => {
      const waiting = awaitingPaint;
      awaitingPaint = [];
      for (const resolve of waiting) resolve();
      for (const attempt of attempts) if (attempt.paint === 'awaiting-paint') attempt.paint = 'painted';
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    });
  }

  /** What the call did once its preparation was over: the store took the photo, or refused it. */
  function conclude(attempt: Attempt, refused: boolean, photo: Photo) {
    if (refused) {
      attempt.phase = 'ended';
      freeOutcome(attempt);
      hit('refused switch');
      return;
    }
    attempt.phase = 'published';
    parked = parked.filter((entry) => entry !== photo);
    live = photo;
    attempt.paint = committedId === attempt.docId ? 'awaiting-paint' : 'awaiting-commit';
    hit('published');
  }

  async function doLeave(): Promise<string | null> {
    if (!live) return null;
    const sessions = snapshot().sessions.length;
    let closed: { ok: boolean } | undefined;
    await act(async () => {
      closed =
        sessions >= 2
          ? binding.closeActiveWithoutNeighbor(snapshot().activeId!)
          : await binding.closePhoto(snapshot().activeId!, async () => 'discard');
    });
    if (!closed?.ok) return `leaving was refused: ${JSON.stringify(closed)}`;
    live = null;
    const stage = pendingStage();
    if (stage) {
      freeOutcome(stage);
      hit('leave dropped a stage the display never took');
    }
    return null;
  }

  async function step(op: Op): Promise<string | null> {
    switch (op.k) {
      case 'activate': {
        if (live || parked.length === 0) return null;
        const photo = parked[op.pick % parked.length]!;
        if (callPending) {
          let busy: Answer | undefined;
          await act(async () => {
            busy = await binding.activateFromShell(photo.sessionId);
          });
          if (!busy || busy.ok || busy.reason !== 'busy') return `busy expected, got ${JSON.stringify(busy)}`;
          hit('busy');
          return null;
        }
        // A failed retirement is still a physical obligation, even when the ledger
        // has ample room. An independent allocation must not start a new stage.
        if (attempts.some((attempt) => attempt.stage === 'unfreed')) {
          const earlierStages = stages;
          const before = liveState();
          const roster = snapshot();
          let refused: Answer | undefined;
          await act(async () => {
            refused = await binding.activateFromShell(photo.sessionId);
          });
          if (
            refused?.ok ||
            refused?.reason !== 'busy' ||
            stages !== earlierStages ||
            liveState() !== before ||
            snapshot() !== roster
          )
            return 'a new activation overtook unsettled surface custody';
          hit('busy with unfreed stage');
          return null;
        }
        // The shell has been rendered by the time a user starts an activation, so the display is not still showing this photo.
        if (lastCommitted === photo.docId) await doCommit();
        const grant = grantOf(photo.size);
        stagePlan = { failAt: op.failAt, stuck: op.stuck };
        state.refuseSwitch = op.refuse;
        let release: () => void = () => undefined;
        state.held = op.hold
          ? new Promise<void>((resolve) => {
              release = resolve;
            })
          : null;
        const free = cap - held().reduce((sum, a) => sum + a.grant, 0);
        let answer: Answer | undefined;
        let promise!: Promise<Answer>;
        await act(async () => {
          promise = binding.activateFromShell(photo.sessionId).then((value) => {
            answer = value;
            return value;
          });
          await Promise.resolve();
          await Promise.resolve();
        });
        if (free < grant) {
          await act(async () => {
            await promise;
          });
          if (!answer || answer.ok || answer.reason !== 'memory-denied') {
            return `memory-denied expected (free ${free}, needs ${grant}), got ${JSON.stringify(answer)}`;
          }
          hit('memory-denied');
          return null;
        }
        if (held().length > 0) hit('an attempt began while an earlier grant was held');
        const attempt: Attempt = {
          n: stages,
          docId: photo.docId,
          grant,
          phase: 'inflight',
          stage: 'none',
          paint: 'none',
        };
        attempts.push(attempt);
        if (op.failAt > 0) {
          attempt.phase = 'ended';
          freeOutcome(attempt, 'none');
          hit(attempt.stage === 'unfreed' ? 'staging failed and left a canvas' : 'staging failed clean');
          await act(async () => {
            await promise;
          });
          if (!answer || answer.ok || answer.reason !== 'prepare-failed') {
            return `prepare-failed expected, got ${JSON.stringify(answer)}`;
          }
          return null;
        }
        attempt.stage = 'pending';
        callPending = true;
        if (op.hold) {
          heldCall = { resolve: release, promise, attempt, refuse: op.refuse, photo };
          return null;
        }
        await act(async () => {
          await promise;
        });
        callPending = false;
        conclude(attempt, op.refuse, photo);
        if (op.refuse ? !answer || answer.ok : !answer || !answer.ok) {
          return `activation answered ${JSON.stringify(answer)} with refuse=${op.refuse}`;
        }
        return null;
      }
      case 'release-prepare': {
        if (!heldCall) return null;
        const { resolve, promise, attempt, refuse, photo } = heldCall;
        heldCall = null;
        // A shell commit can discard a prepared stage while the host is still
        // awaiting preparation. If that retirement failed, even the admitted
        // topology owner cannot publish an allocating switch across that debt.
        const refused = refuse || attempt.stage === 'unfreed';
        let answer!: Answer;
        await act(async () => {
          resolve();
          answer = await promise;
        });
        callPending = false;
        if (attempt.phase === 'inflight') {
          if (refused ? answer.ok : !answer.ok)
            return `released preparation answered ${JSON.stringify(answer)} with refused=${refused}`;
          if (!refuse && attempt.stage === 'unfreed') {
            if (answer.ok || answer.reason !== 'publish-failed')
              return `unsettled preparation should fail at Store publication: ${JSON.stringify(answer)}`;
            hit('prepared stage retired unsuccessfully before publication');
          }
          conclude(attempt, refused, photo);
        } else {
          if (answer.ok) return 'cancelled preparation unexpectedly published';
          hit('preparation ended after its attempt was cancelled');
        }
        return null;
      }
      case 'cancel': {
        const inflight = attempts.find((attempt) => attempt.phase === 'inflight');
        await act(async () => {
          binding.cancelPendingOperations();
          await Promise.resolve();
        });
        if (inflight) {
          inflight.phase = 'ended';
          freeOutcome(inflight);
          hit('cancelled an attempt under way');
        }
        return null;
      }
      case 'commit':
        await doCommit();
        return null;
      case 'paint':
        await doPaint();
        return null;
      case 'leave':
        return doLeave();
      case 'retry-retirement': {
        const failed = attempts.filter((attempt) => attempt.stage === 'unfreed');
        if (failed.length === 0) return null;
        if (!pageView().hasUnsettledMemory()) return 'model has retained debt but page lost its physical receipt';
        for (const record of made) {
          if (failed.some((attempt) => attempt.n === record.stage)) record.stuck = false;
        }
        await act(async () => {
          pageView().retryUnsettledMemory();
          await Promise.resolve();
        });
        if (pageView().hasUnsettledMemory()) return 'exact recovered stage failed to settle';
        for (const attempt of failed) attempt.stage = 'freed';
        hit('actual retirement retry');
        return null;
      }
      case 'add': {
        if (!live) return null;
        const debt = attempts.some((attempt) => attempt.stage === 'unfreed');
        const before = liveState();
        const roster = snapshot();
        const documentId = docFor();
        const size = SIZES[op.size]!;
        let added!: ReturnType<typeof binding.addPhoto>;
        act(() => {
          added = binding.addPhoto({ label: 'added', payload: replacePayload(documentId, size) });
        });
        if (debt) {
          if (added.ok || added.reason !== 'busy' || snapshot() !== roster || liveState() !== before)
            return 'Add changed the workspace despite unfreed surface custody';
          hit('add busy with unfreed stage');
          return null;
        }
        if (!added.ok) return `addPhoto refused: ${JSON.stringify(added)}`;
        parked.push(live);
        live = { sessionId: added.sessionId, docId: documentId, size };
        return null;
      }
    }
  }

  function check(): string | null {
    const expectedDebt = attempts.some((attempt) => attempt.stage === 'unfreed');
    if (pageView().hasUnsettledMemory() !== expectedDebt)
      return `page physical debt differs from model: expected ${expectedDebt}`;
    const expected = held();
    const snap = ledger.snapshot();
    const bytes = expected.reduce((sum, attempt) => sum + attempt.grant, 0);
    const trace = attempts.map((a) => `#${a.n}:${a.phase}/${a.stage}/${a.paint}`).join(' ');
    if (snap.openReservations !== expected.length || snap.availableBytes !== cap - bytes) {
      return `ledger holds ${snap.openReservations} reservation(s) with ${cap - snap.availableBytes} bytes, model expects ${expected.length} with ${bytes} (${trace})`;
    }
    const alive = (c: Canvas) => c.element.width !== 0 || c.element.height !== 0;
    const onScreen = (c: Canvas) => displays.some((ref) => ref.current === c.element);
    const lastDisplayed = [...attempts].reverse().find((a) => a.stage === 'displayed');
    for (const attempt of attempts) {
      const own = made.filter((c) => c.stage === attempt.n);
      for (const canvas of own) {
        if (canvas.successfulZeroWrites > 1)
          return `canvas ${canvas.index} of stage ${attempt.n} was successfully freed ${canvas.successfulZeroWrites} times`;
        const where = `stage ${attempt.n} (${attempt.stage}) canvas ${canvas.index}`;
        if (attempt.stage === 'pending' && (!alive(canvas) || onScreen(canvas)))
          return `${where} should be staged and alive`;
        if (attempt.stage === 'displayed' && !alive(canvas)) return `${where} is on screen or kept, but freed`;
        if (attempt.stage === 'displayed' && attempt === lastDisplayed && !onScreen(canvas)) {
          return `${where} should be on screen`;
        }
        if (attempt.stage !== 'pending' && attempt.stage !== 'displayed' && !canvas.stuck && alive(canvas)) {
          return `${where} should be freed`;
        }
        if (canvas.stuck && attempt.stage === 'unfreed' && canvas.zeroWrites === 0)
          return `${where} was never asked to retire`;
        if (canvas.stuck && attempt.stage !== 'pending' && !alive(canvas))
          return `${where} refuses to free yet is gone`;
      }
      if (attempt.stage === 'unfreed' && !own.some((c) => c.stuck && alive(c))) {
        return `stage ${attempt.n} is unfreed without a stuck canvas`;
      }
    }
    const liveId = liveState().documentId;
    if ((live ? live.docId : UNINIT) !== liveId)
      return `the store names ${liveId}, the model ${live ? live.docId : UNINIT}`;
    return null;
  }

  let failure: string | null = null;
  try {
    for (let index = 0; index < ops.length && !failure; index += 1) {
      const op = ops[index]!;
      failure = (await step(op)) ?? check();
      if (failure) failure = `step ${index} ${JSON.stringify(op)}: ${failure}`;
    }
    if (!failure) {
      // Everything that can finish does: the preparation, the display and the paint. What is still held then is held for good.
      if (heldCall) failure = await step({ k: 'release-prepare' });
      failure ??= check();
      if (!failure) {
        await doCommit();
        await doPaint();
        failure = check();
      }
      if (!failure && live) {
        failure = await doLeave();
        await doCommit();
        await doPaint();
        failure ??= check();
      }
      if (failure) failure = `at the end: ${failure}`;
      if (!failure) {
        const stillFaulted = attempts.filter((a) => a.stage === 'unfreed').reduce((sum, a) => sum + a.grant, 0);
        const heldBytes = cap - ledger.snapshot().availableBytes;
        if (heldBytes !== stillFaulted) {
          failure = `at the end the ledger holds ${heldBytes} bytes, only ${stillFaulted} are held for canvases that still refuse retirement`;
        }
      }
    }
  } finally {
    for (const resolve of awaitingPaint.splice(0)) resolve();
    for (const waiter of awaitingCommit.splice(0)) waiter();
    state.held = null;
    (heldCall as { resolve: () => void } | null)?.resolve();
    // Restore only the injected failure. Never force-credit a reservation or
    // erase the real stage/retirement records between seeds.
    for (const record of made) record.stuck = false;
    await act(async () => {
      binding.cancelPendingOperations();
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      for (const resolve of awaitingPaint.splice(0)) resolve();
      pageView().retryUnsettledMemory();
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    });
    cleanup();
    for (const remove of unregister.splice(0)) remove();
    expect(pageView().hasUnsettledMemory()).toBe(false);
    expect(ledger.snapshot()).toMatchObject({ openReservations: 0, availableBytes: cap });
    ledger.assertConsistent();
    setExportMemoryPolicy(null);
    creating.mockRestore();
    quiet.mockRestore();
    sequenceCount += 1;
  }
  return failure;
}

async function shrink(ops: readonly Op[], seed: number): Promise<Op[]> {
  let current = [...ops];
  for (let pass = 0; pass < 3; pass += 1) {
    let changed = false;
    for (let index = current.length - 1; index >= 0; index -= 1) {
      const candidate = current.filter((_, i) => i !== index);
      if (await run(candidate, seed)) {
        current = candidate;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return current;
}

describe('shell activation against a model of its memory grant', () => {
  it('agrees with the model on seeded sequences', async () => {
    const failures: string[] = [];
    for (let seed = SEED_BASE; seed < SEED_BASE + SEEDS; seed += 1) {
      const ops = generate(seed, LENGTH);
      const failure = await run(ops, seed);
      if (failure) {
        const minimal = await shrink(ops, seed);
        failures.push(`seed ${seed}: ${(await run(minimal, seed)) ?? failure}\n  ${JSON.stringify(minimal)}`);
        if (failures.length >= 3) break;
      }
    }
    expect(failures).toEqual([]);
    for (const name of [
      'published',
      'refused switch',
      'cancelled an attempt under way',
      'staging failed clean',
      'staging failed and left a canvas',
      'display took the stage',
      'leave dropped a stage the display never took',
      'memory-denied',
      'an attempt began while an earlier grant was held',
    ]) {
      expect(coverage[name] ?? 0, `the sequences never reached: ${name}`).toBeGreaterThan(0);
    }
  }, 600_000);

  it('refuses another activation until the exact failed stage retires, then admits a fresh activation', async () => {
    const ops: Op[] = [
      { k: 'activate', pick: 0, failAt: 1, stuck: [true, false, false], hold: false, refuse: false },
      { k: 'activate', pick: 1, failAt: 0, stuck: [false, false, false], hold: false, refuse: false },
      { k: 'retry-retirement' },
      { k: 'activate', pick: 1, failAt: 0, stuck: [false, false, false], hold: false, refuse: false },
      { k: 'commit' },
      { k: 'paint' },
    ];
    const before = {
      busy: coverage['busy with unfreed stage'] ?? 0,
      retried: coverage['actual retirement retry'] ?? 0,
      published: coverage.published ?? 0,
    };
    expect(await run(ops, 13)).toBeNull();
    expect(coverage['busy with unfreed stage']).toBe(before.busy + 1);
    expect(coverage['actual retirement retry']).toBe(before.retried + 1);
    expect(coverage.published).toBe(before.published + 1);
  });

  it('refuses an admitted switch when its stage retirement fails during held preparation, then permits a fresh switch', async () => {
    const ops: Op[] = [
      { k: 'activate', pick: 0, failAt: 0, stuck: [false, false, false], hold: false, refuse: false },
      { k: 'commit' },
      { k: 'leave' },
      { k: 'activate', pick: 0, failAt: 0, stuck: [true, false, false], hold: true, refuse: false },
      { k: 'commit' },
      { k: 'release-prepare' },
      { k: 'retry-retirement' },
      { k: 'activate', pick: 0, failAt: 0, stuck: [false, false, false], hold: false, refuse: false },
      { k: 'commit' },
      { k: 'paint' },
    ];
    const before = {
      refused: coverage['prepared stage retired unsuccessfully before publication'] ?? 0,
      retried: coverage['actual retirement retry'] ?? 0,
      published: coverage.published ?? 0,
    };
    expect(await run(ops, 285)).toBeNull();
    expect(coverage['prepared stage retired unsuccessfully before publication']).toBe(before.refused + 1);
    expect(coverage['actual retirement retry']).toBe(before.retried + 1);
    expect(coverage.published).toBe(before.published + 2);
  });
});

/**
 * Deterministic cases with a stage the test settles by hand, which the display's own staging never needs to be: its free is
 * synchronous. They pin what the sequences cannot reach, a free that settles late.
 */
type FakeStage = {
  settled: boolean;
  cancels: number;
  cancel: () => void;
  settle: () => void;
  whenSettled: (run: () => void) => void;
};

function world(cancelMode: 'frees' | 'late' | 'throws', budget: number) {
  const { result } = renderHook(
    () => {
      const [store, rawDispatch] = useStore();
      const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
      return { store, dispatch };
    },
    { wrapper: StoreProvider }
  );
  const stages: FakeStage[] = [];
  const painters: { documentId: string; resolve: () => void }[] = [];
  const control = { held: null as Promise<void> | null, failClose: false };
  const host: StoreWorkspaceHost = {
    getCurrentState: () => result.current.store.getCurrentState(),
    dispatch: (action) => {
      result.current.dispatch(action);
      // The close is accepted by the store, and then reported as a fault.
      if (control.failClose && action.type === 'CLOSE_LIVE_DOCUMENT') throw new Error('the close faulted');
    },
    prepare: async (target) => {
      await control.held;
      return target.data;
    },
    stageSurfaces: () => {
      const waiters: (() => void)[] = [];
      const stage: FakeStage = {
        settled: false,
        cancels: 0,
        cancel: () => {
          stage.cancels += 1;
          if (cancelMode === 'throws') throw new Error('the cancel failed');
          if (cancelMode === 'frees') stage.settle();
        },
        settle: () => {
          if (stage.settled) return;
          stage.settled = true;
          for (const waiter of waiters.splice(0)) waiter();
        },
        whenSettled: (waiter) => {
          if (stage.settled) waiter();
          else waiters.push(waiter);
        },
      };
      stages.push(stage);
      return stage;
    },
    afterPaint: (documentId) =>
      new Promise<void>((resolve) => {
        painters.push({ documentId, resolve });
      }),
  };
  const binding = createStoreWorkspace(host);
  const ledgers = { value: new WorkspaceMemoryLedger(1_000_000_000) };
  setExportMemoryPolicy({ ledger: ledgers.value, canvasCopies: 1, encoderCopies: 0, qualified: true });
  act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('late-0', SIZES[0]!) }));
  binding.adoptLive('p0');
  for (const [i, size] of [SIZES[1]!, SIZES[4]!].entries()) {
    act(() => {
      expect(binding.addPhoto({ label: `p${i + 1}`, payload: replacePayload(`late-${i + 1}`, size) }).ok).toBe(true);
    });
  }
  act(() => {
    expect(binding.closeActiveWithoutNeighbor(binding.workspace.getSnapshot().activeId!).ok).toBe(true);
  });
  const reservations: { fail: () => void }[] = [];
  const ledger = new WorkspaceMemoryLedger(budget);
  const tryReserve = ledger.tryReserve.bind(ledger);
  vi.spyOn(ledger, 'tryReserve').mockImplementation((...request) => {
    const outcome = tryReserve(...request);
    if (outcome.ok) reservations.push(outcome.reservation);
    return outcome;
  });
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  const idOf = (documentId: string) =>
    binding.workspace.getSnapshot().sessions.find((s) => (s.data as { documentId: string }).documentId === documentId)!
      .id;
  return {
    binding,
    ledger,
    stages,
    control,
    idOf,
    live: () => result.current.store.getCurrentState().documentId,
    activeId: () => binding.workspace.getSnapshot().activeId!,
    held: () => ledger.snapshot().availableBytes,
    paint: async () => {
      await act(async () => {
        for (const waiter of painters.splice(0)) waiter.resolve();
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        });
      });
    },
    close: () => {
      for (const reservation of reservations.splice(0)) {
        try {
          reservation.fail();
        } catch {
          /* already returned */
        }
      }
      setExportMemoryPolicy(null);
    },
  };
}

describe('shell activation with a stage that settles when the test says so', () => {
  const g0 = grantOf(SIZES[0]!);
  const g1 = grantOf(SIZES[1]!);

  it("a late settle of a superseded attempt returns that grant and not the newer attempt's", async () => {
    const w = world('late', g0 + g1);
    try {
      let release!: () => void;
      w.control.held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let first!: Promise<unknown>;
      await act(async () => {
        first = w.binding.activateFromShell(w.idOf('late-0'));
        w.binding.cancelPendingOperations();
        await Promise.resolve();
      });
      // The cancel asked for the free; it has not settled, so the memory stays held.
      expect(w.stages[0]!.cancels).toBe(1);
      expect(w.held()).toBe(g0 + g1 - g0);
      w.control.held = null;
      await act(async () => {
        release();
        await first;
      });
      expect(await first).toEqual({ ok: false, reason: 'superseded' });
      let second!: Awaited<ReturnType<typeof w.binding.activateFromShell>>;
      await act(async () => {
        second = await w.binding.activateFromShell(w.idOf('late-1'));
      });
      expect(second).toEqual({ ok: true });
      expect(w.held()).toBe(0);
      // The older free finally settles: its grant goes, the newer one stays until its paint and its own settle.
      act(() => w.stages[0]!.settle());
      expect(w.held()).toBe(g0);
      await w.paint();
      expect(w.held()).toBe(g0);
      act(() => w.stages[1]!.settle());
      expect(w.held()).toBe(g0 + g1);
    } finally {
      w.close();
    }
  });

  it('a photo that came back keeps its grant until the paint and the settle, whichever comes last', async () => {
    for (const order of ['settle first', 'paint first'] as const) {
      const w = world('frees', g0 + g1);
      try {
        await act(async () => {
          expect(await w.binding.activateFromShell(w.idOf('late-0'))).toEqual({ ok: true });
        });
        expect(w.held()).toBe(g1);
        if (order === 'settle first') {
          act(() => w.stages[0]!.settle());
          expect(w.held()).toBe(g1);
          await w.paint();
        } else {
          await w.paint();
          expect(w.held()).toBe(g1);
          act(() => w.stages[0]!.settle());
        }
        expect(w.held()).toBe(g0 + g1);
        expect(w.ledger.snapshot().openReservations).toBe(0);
      } finally {
        w.close();
        cleanup();
      }
    }
  });

  it('a stage that never settles keeps its grant, and nobody else can be granted those bytes', async () => {
    const w = world('late', g0);
    try {
      let release!: () => void;
      w.control.held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let first!: Promise<unknown>;
      await act(async () => {
        first = w.binding.activateFromShell(w.idOf('late-0'));
        w.binding.cancelPendingOperations();
        release();
        await first;
      });
      w.control.held = null;
      expect(w.held()).toBe(0);
      await act(async () => {
        expect(await w.binding.activateFromShell(w.idOf('late-0'))).toEqual({ ok: false, reason: 'memory-denied' });
      });
      expect(w.ledger.snapshot().openReservations).toBe(1);
    } finally {
      w.close();
    }
  });

  it('a cancel that throws keeps the memory held and is not swallowed', async () => {
    const w = world('throws', g0 + g1);
    try {
      let release!: () => void;
      w.control.held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let first!: Promise<unknown>;
      await act(async () => {
        first = w.binding.activateFromShell(w.idOf('late-0'));
        first.catch(() => undefined);
        expect(() => w.binding.cancelPendingOperations()).toThrow('the cancel failed');
        w.control.held = null;
        release();
        await first.catch(() => undefined);
      });
      expect(w.held()).toBe(g1);
      expect(w.ledger.snapshot().openReservations).toBe(1);
    } finally {
      w.close();
    }
  });
});

describe('shell round trips', () => {
  it('hold no memory and no staged canvas after a hundred trips', async () => {
    const displays = [0, 1, 2].map(() => {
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
    const { result } = renderHook(
      () => {
        const [store, rawDispatch] = useStore();
        const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
        return { store, dispatch };
      },
      { wrapper: StoreProvider }
    );
    const made: HTMLCanvasElement[] = [];
    const createElement = document.createElement.bind(document);
    const creating = vi
      .spyOn(document, 'createElement')
      .mockImplementation((tag: string, options?: ElementCreationOptions) => {
        const element = createElement(tag, options);
        if (tag === 'canvas') made.push(element as HTMLCanvasElement);
        return element;
      });
    const committed = { id: UNINIT, commit: [] as (() => void)[], paint: [] as (() => void)[] };
    const binding = createStoreWorkspace({
      getCurrentState: () => result.current.store.getCurrentState(),
      dispatch: (action) => result.current.dispatch(action),
      stageSurfaces: ({ documentId, totalSize: { width, height } }) =>
        prepareDocumentSurfaces(displays, documentId, width, height, 1),
      afterPaint: (documentId) =>
        new Promise<void>((resolve) => {
          if (committed.id === documentId) committed.paint.push(resolve);
          else committed.commit.push(() => committed.paint.push(resolve));
        }),
    });
    const reservations: { fail: () => void }[] = [];
    const ledger = new WorkspaceMemoryLedger(grantOf(SIZES[0]!));
    const tryReserve = ledger.tryReserve.bind(ledger);
    vi.spyOn(ledger, 'tryReserve').mockImplementation((...request) => {
      const outcome = tryReserve(...request);
      if (outcome.ok) reservations.push(outcome.reservation);
      return outcome;
    });
    setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
    try {
      act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('trip-0', SIZES[0]!) }));
      binding.adoptLive('p0');
      act(() => {
        expect(binding.addPhoto({ label: 'tmp', payload: replacePayload('trip-tmp', SIZES[4]!) }).ok).toBe(true);
      });
      act(() => {
        expect(binding.closeActiveWithoutNeighbor(binding.workspace.getSnapshot().activeId!).ok).toBe(true);
      });
      for (let trip = 0; trip < 100; trip += 1) {
        const parked = binding.workspace.getSnapshot().sessions[0]!;
        const before = made.length;
        // Even trips are shown (committed and painted) before the photo is parked again; odd ones leave before the display
        // committed, which is what drops the stage.
        await act(async () => {
          expect(await binding.activateFromShell(parked.id)).toEqual({ ok: true });
        });
        const staged = made.slice(before);
        expect(staged).toHaveLength(3);
        if (trip % 2 === 0) {
          act(() => {
            publishDocumentSurfaces(displays[0]!, result.current.store.getCurrentState().documentId);
          });
          expect(displays.map((ref) => ref.current)).toEqual(staged);
        }
        act(() => {
          expect(binding.addPhoto({ label: 'tmp', payload: replacePayload(`trip-tmp-${trip}`, SIZES[4]!) }).ok).toBe(
            true
          );
        });
        act(() => {
          expect(binding.closeActiveWithoutNeighbor(binding.workspace.getSnapshot().activeId!).ok).toBe(true);
        });
        await act(async () => {
          committed.id = UNINIT;
          for (const resolve of committed.commit.splice(0)) resolve();
          for (const resolve of committed.paint.splice(0)) resolve();
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          });
        });
        expect(ledger.snapshot().availableBytes, `after trip ${trip}`).toBe(grantOf(SIZES[0]!));
        expect(ledger.snapshot().openReservations).toBe(0);
        const alive = staged.filter((canvas) => canvas.width !== 0 || canvas.height !== 0);
        // A shown stage's canvases are the display's; a stage that left before it was shown is freed.
        expect(alive.length, `trip ${trip}`).toBe(trip % 2 === 0 ? 3 : 0);
      }
    } finally {
      creating.mockRestore();
      for (const reservation of reservations.splice(0)) {
        try {
          reservation.fail();
        } catch {
          /* already returned */
        }
      }
      setExportMemoryPolicy(null);
      cleanup();
      for (const remove of unregister.splice(0)) remove();
      expect(pageView().hasUnsettledMemory()).toBe(false);
    }
  });
});

describe('closing the last photo before the display took its stage', () => {
  const needed = grantOf(SIZES[0]!);

  /** The first photo shown but not painted, the other closed: it is the last, and its stage is still pending. */
  async function lastPhotoWithAnUntakenStage() {
    const w = world('frees', 2 * needed);
    await act(async () => {
      expect(await w.binding.activateFromShell(w.idOf('late-0'))).toEqual({ ok: true });
    });
    await act(async () => {
      expect((await w.binding.closePhoto(w.idOf('late-1'), async () => 'discard')).ok).toBe(true);
    });
    expect(w.binding.workspace.getSnapshot().sessions).toHaveLength(1);
    expect(w.stages[0]!.cancels).toBe(0);
    return w;
  }

  it('cancels the stage, and the memory is back once the paint has settled', async () => {
    const w = await lastPhotoWithAnUntakenStage();
    try {
      await act(async () => {
        expect((await w.binding.closePhoto(w.activeId(), async () => 'discard')).ok).toBe(true);
      });
      expect(w.stages[0]!.cancels).toBe(1);
      await w.paint();
      expect(w.held()).toBe(2 * needed);
    } finally {
      w.close();
    }
  });

  it('cancels the stage when the store accepted the close and then reported a fault', async () => {
    const w = await lastPhotoWithAnUntakenStage();
    try {
      w.control.failClose = true;
      const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
      await act(async () => {
        expect((await w.binding.closePhoto(w.activeId(), async () => 'discard')).ok).toBe(true);
      });
      expect(reported).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ message: 'the close faulted' })
      );
      reported.mockRestore();
      expect(w.stages[0]!.cancels).toBe(1);
      expect(w.binding.workspace.getSnapshot().sessions).toHaveLength(0);
      await w.paint();
      expect(w.held()).toBe(2 * needed);
    } finally {
      w.close();
    }
  });

  it('cancels each stage once, by the leave that follows its own activation', async () => {
    const w = world('frees', 2 * needed);
    try {
      await act(async () => {
        expect(await w.binding.activateFromShell(w.idOf('late-0'))).toEqual({ ok: true });
      });
      await act(async () => {
        expect(w.binding.closeActiveWithoutNeighbor(w.activeId()).ok).toBe(true);
      });
      expect(w.stages.map((stage) => stage.cancels)).toEqual([1]);
      await act(async () => {
        expect(await w.binding.activateFromShell(w.idOf('late-1'))).toEqual({ ok: true });
      });
      expect(w.stages.map((stage) => stage.cancels)).toEqual([1, 0]);
      await act(async () => {
        expect((await w.binding.closePhoto(w.activeId(), async () => 'discard')).ok).toBe(true);
      });
      expect(w.stages.map((stage) => stage.cancels)).toEqual([1, 1]);
    } finally {
      w.close();
    }
  });
});
