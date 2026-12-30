/**
 * PEWORK-1500 follow-up: once a switch has painted, the workspace remembers nothing of it, so a later switch the memory ledger
 * refuses is simply refused. While a paint is still waited for, a refused switch waits for it and tries once more.
 *
 * REAL: StoreProvider, the store binding and the memory ledger with the real admission arithmetic. REPLACED: only the host's
 * paint, which a test holds or lets through.
 *
 * Fails if: a switch refused after an earlier paint is retried without end instead of answering `memory-denied` (the ledger is
 * told to fail the test after a few asks, so that this fails rather than hangs), or a switch refused while a paint is held
 * does not wait for it.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { createStoreWorkspace, type StoreWorkspaceHost } from '../store-workspace.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const size = { width: 80, height: 60 };
const frame = documentFrameFromSize(size);

function payload(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const base: Layer = createMockLayer({
    id: 'base',
    name: `${documentId}-base`,
    order: 0,
    isBedrock: true,
    pos: { x: 0, y: 0, ...size },
  });
  const layers: LayersRecord = { base };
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

const tick = () =>
  new Promise<void>((done) => {
    setTimeout(done, 0);
  });

afterEach(() => {
  setExportMemoryPolicy(null);
  vi.restoreAllMocks();
});

/** Photo A is parked and photo B is live. `paint` holds the paint of a published switch until `finishPaint` is called. */
function twoPhotos(holdPaint: boolean) {
  const ledger = new WorkspaceMemoryLedger(1_000_000_000);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  const { result } = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return [store, withFixtureTopology(store.getCurrentState, dispatch)] as ReturnType<typeof useStore>;
    },
    { wrapper: StoreProvider }
  );
  const paint: { finish: () => void } = { finish: () => undefined };
  const host: StoreWorkspaceHost = {
    getCurrentState: () => result.current[0].getCurrentState(),
    dispatch: (action) => result.current[1](action),
    canTransition: () => true,
    afterPaint: () =>
      holdPaint
        ? new Promise<void>((resolve) => {
            paint.finish = resolve;
          })
        : Promise.resolve(),
  };
  const binding = createStoreWorkspace(host);
  act(() => result.current[1]({ type: 'REPLACE_DOCUMENT', payload: payload('photo-a') }));
  const a = binding.adoptLive('a.png')!;
  let b = '';
  act(() => {
    const outcome = binding.addPhoto({ label: 'b.png', payload: payload('photo-b') });
    if (outcome.ok) b = outcome.sessionId;
  });
  return { ledger, binding, a, b, finishPaint: () => paint.finish(), live: () => host.getCurrentState().documentId };
}

/** Leaves the ledger a few bytes short of what any switch needs. Returns what to give back. */
function leaveTooLittle(ledger: WorkspaceMemoryLedger): () => void {
  const granted = ledger.tryReserve(0, ledger.snapshot().availableBytes - 8);
  if (!granted.ok) throw new Error('could not set up a refusing ledger');
  return () => granted.reservation.fail();
}

describe('a switch the memory ledger refuses', () => {
  it('is refused as `memory-denied` once the earlier switch has painted', async () => {
    const env = twoPhotos(false);
    await act(async () => {
      await expect(env.binding.workspace.switchTo(env.a)).resolves.toEqual({ ok: true });
    });
    // The paint has been waited for and its memory is back: nothing is left to wait for.
    await act(async () => {
      await tick();
    });
    expect(env.ledger.snapshot().openReservations).toBe(0);
    const giveBack = leaveTooLittle(env.ledger);
    const original = env.ledger.tryReserve.bind(env.ledger);
    let asks = 0;
    vi.spyOn(env.ledger, 'tryReserve').mockImplementation((...args: Parameters<typeof original>) => {
      if (++asks > 12) throw new Error('the refused switch was asked again and again');
      return original(...args);
    });

    await act(async () => {
      await expect(env.binding.workspace.switchTo(env.b)).resolves.toEqual({ ok: false, reason: 'memory-denied' });
    });

    expect(asks).toBe(1);
    expect(env.live()).toBe('photo-a');
    giveBack();
  });

  it('waits for the paint that is still held, then asks once more', async () => {
    const env = twoPhotos(true);
    await act(async () => {
      await expect(env.binding.workspace.switchTo(env.a)).resolves.toEqual({ ok: true });
    });
    expect(env.ledger.snapshot().openReservations).toBe(1);
    // Beside the held paint, one more switch does not fit.
    const giveBack = leaveTooLittle(env.ledger);

    let answer: unknown = 'not yet';
    const asked = env.binding.workspace.switchTo(env.b).then((outcome) => {
      answer = outcome;
      return outcome;
    });
    await act(async () => {
      await tick();
    });
    expect(answer).toBe('not yet');
    expect(env.live()).toBe('photo-a');

    // The paint comes and its memory returns; the ballast goes too, so the retry fits.
    giveBack();
    await act(async () => {
      env.finishPaint();
      await asked;
    });

    expect(answer).toEqual({ ok: true });
    expect(env.live()).toBe('photo-b');
    // The retried switch has a paint of its own to wait for.
    await act(async () => {
      env.finishPaint();
      await tick();
    });
    expect(env.ledger.snapshot().openReservations).toBe(0);
  });
});
