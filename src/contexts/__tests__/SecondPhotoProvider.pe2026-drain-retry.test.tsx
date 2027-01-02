/**
 * PEWORK-2026: the second photo is published, but the screen's canvases cannot be charged, so its decoder scratch is not
 * returned. The real admission, ledger, custody, page scope and Brush run. Only the charge the scratch's release asks for (the one
 * call that brings a lender) is made to answer a refusal, or to throw, while a test asks for it.
 *
 * A refusal credits nothing, so the charge and the custody stay and nothing starts beside them, until a retry of that exact
 * release returns the scratch. A release that throws has an unknown effect: it is never tried again and the custody stays.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const charge = vi.hoisted(() => ({ mode: 'charge' as 'charge' | 'refuse' | 'throw', asked: 0 }));
vi.mock('../workspace-memory-charge.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspace-memory-charge.ts')>();
  return {
    ...actual,
    chargeLiveDisplay: (...args: Parameters<typeof actual.chargeLiveDisplay>) => {
      if (!args[2]) return actual.chargeLiveDisplay(...args);
      charge.asked += 1;
      if (charge.mode === 'throw') throw new Error('charge failed');
      if (charge.mode === 'refuse') return { ok: false, reason: 'over-budget', detail: 'refused by the test' } as const;
      return actual.chargeLiveDisplay(...args);
    },
  };
});

/** Counts the provider's request to redo a display resize, which is a write of its own. */
const resize = vi.hoisted(() => ({ asked: 0 }));
vi.mock('../display-backing.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../display-backing.ts')>();
  return {
    ...actual,
    retryDisplayBacking: () => {
      resize.asked += 1;
      actual.retryDisplayBacking();
    },
  };
});

/** Makes the provider's `failAt`-th status update from now throw, once. Zero: every update runs. */
const notifications = vi.hoisted(() => ({ failAt: 0, threw: 0 }));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const useState = (initial: unknown) => {
    const [value, set] = actual.useState(initial);
    const guarded = actual.useCallback((next: unknown) => {
      if (notifications.failAt > 0 && new Error().stack?.includes('/SecondPhotoProvider.tsx')) {
        notifications.failAt -= 1;
        if (notifications.failAt === 0) {
          notifications.threw += 1;
          throw new Error('a notification threw');
        }
      }
      set(next);
    }, []);
    return [value, guarded];
  };
  return { ...actual, useState: useState as typeof actual.useState };
});

/**
 * A staged canvas that could not be freed: the page keeps its exact retirement, as the real surfaces do, and the add's waiter runs
 * once that succeeds. The real surfaces run otherwise.
 */
const canvas = vi.hoisted(() => ({ stuck: false }));
vi.mock('../../util/document-surfaces.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/document-surfaces.ts')>();
  return {
    ...actual,
    prepareDocumentSurfaces: (...args: Parameters<typeof actual.prepareDocumentSurfaces>) => {
      const staged = actual.prepareDocumentSurfaces(...args);
      if (!canvas.stuck) return staged;
      return {
        ...staged,
        whenSettled: (run: () => void, onUnfreed?: () => void) => {
          pageView().retire({}, () => {
            if (canvas.stuck) return false;
            run();
            return true;
          });
          onUnfreed?.();
        },
      };
    },
  };
});

/** The Brush's processor and its preview drawing: neither may run for a press the page refuses. */
const brush = vi.hoisted(() => ({ previews: 0, layers: 0 }));
vi.mock('../useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    toolArgs: { toolName: 'draw', alpha: 1, color: '#000000', penType: 'pen', lineWidth: 2, points: [] },
  }),
}));
vi.mock('../../util/draw.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../util/draw.ts')>()),
  drawLine: () => {
    brush.previews += 1;
  },
}));

import { DrawToolArea } from '../../components/Main/DrawToolArea.tsx';
import WorkspaceCarousel from '../../components/PhotoCarousel/WorkspaceCarousel.tsx';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { disposeDisplayBacking } from '../display-backing.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { foregroundAdmits } from '../foreground-authority.ts';
import { blankDocument, drawBlankLayer } from '../new-document.ts';
import { pageView } from '../open-physical-scope.ts';
import { installTestOnlySecondPhotoProfile } from '../second-photo-open-admission.ts';
import { isDocumentGestureOpen, resetDocumentGestures } from '../../hooks/document-gesture.ts';
import { toolProcessors, type ToolResult } from '../../tools/toolProcessors.ts';
import { useSecondPhotoOpen } from '../second-photo-open-context.ts';
import { SecondPhotoProvider } from '../SecondPhotoProvider.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { FileProvider, useFile } from '../useFile.tsx';
import { useLayers } from '../useLayer.ts';
import { releaseWorkspaceCharge } from '../workspace-memory-charge.ts';
import { useEditorWorkspace, WorkspaceProvider } from '../WorkspaceContext.tsx';

const FIRST = { width: 4, height: 3 };
const BUDGET = 1024 * 1024;
/** The decoder scratch a 7x5 New is granted at this display ratio: its four display canvases. */
const SCRATCH_BYTES = 7 * 5 * 4 * 4;
const OWED = /memory used to show it is not settled yet/;
const STILL_OWED = /It is still not settled\. If it keeps failing, reloading the page is the way out/;
const UNCONFIRMED =
  /could not be confirmed freed\. Saving and opening may be refused until you reload the page, and reloading can lose unsaved changes/;
const documents = new Set<string>();
let mounted: ReturnType<typeof useStore>[0] | undefined;
let ledger: WorkspaceMemoryLedger;
/**
 * Every decoder scratch this test's ledger granted: a case that ends with one still held has it failed before the ledger is let
 * go. Any other reservation belongs to its owner, and one still open then is a real fault.
 */
let scratches: Array<{ state: string; fail: () => void }> = [];

/** jsdom has no ImageBitmap, and the memory count reads one by its prototype: a plain object would be refused. */
class Bitmap {
  width: number;
  height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
  close() {}
}

function Harness() {
  const [store, dispatch] = useStore();
  const { workspace } = useEditorWorkspace();
  const secondPhoto = useSecondPhotoOpen();
  const { reserveOpen } = useFile();
  const state = store.getCurrentState();
  const { sessions } = useSyncExternalStore(workspace.subscribe, workspace.getSnapshot);
  const { createLayerFromTool } = useLayers();
  const overlayCtx = useRef(makeOverlay());
  useEffect(() => {
    documents.add(state.documentId);
    mounted = store;
  });
  return (
    <>
      <button
        onClick={() => {
          const params = { color: '#ff0000', opacity: 1, size: FIRST, isBedrock: true as const };
          const drawn = drawBlankLayer(params, new OffscreenCanvas(FIRST.width, FIRST.height));
          const first = blankDocument(drawn, new Bitmap(FIRST.width, FIRST.height) as unknown as ImageBitmap, params);
          dispatch({
            type: 'REPLACE_DOCUMENT',
            payload: {
              documentId: 'photo-a',
              history: first.history,
              updates: { ...first.updates, fileName: 'a.png', toolName: 'reposition' },
            },
          });
        }}
      >
        Seed A
      </button>
      <button onClick={secondPhoto.newPhoto}>New</button>
      <button
        onClick={() => {
          const hold = reserveOpen();
          screen.getByTestId('custody').textContent = hold ? 'free' : 'taken';
          hold?.release();
        }}
      >
        Probe custody
      </button>
      <output data-testid="custody" />
      <button
        onClick={() => {
          const args = { toolName: 'draw' as const, alpha: 1, color: '#000000', penType: 'pen' as const, lineWidth: 2 };
          const made = createLayerFromTool({
            args: { ...args, points: [{ x: 1, y: 1 }] },
            pos: { x: 0, y: 0, width: 3, height: 3 },
          });
          screen.getByTestId('creator').textContent = made === null ? 'refused' : 'made';
        }}
      >
        Create layer
      </button>
      <output data-testid="creator" />
      <DrawToolArea key={`${state.documentId}:${state.documentRevision}`} className="area" overlayCtxRef={overlayCtx} />
      <div data-testid="live">
        {JSON.stringify({
          documentId: state.documentId,
          history: state.history.map((entry) => entry.id),
          sessions: sessions.length,
        })}
      </div>
      <WorkspaceCarousel />
    </>
  );
}

function makeOverlay() {
  const calls = [
    'clearRect',
    'beginPath',
    'moveTo',
    'lineTo',
    'stroke',
    'fill',
    'save',
    'restore',
    'translate',
    'clip',
  ];
  const more = ['rect', 'setLineDash', 'setTransform', 'drawImage', 'fillRect'];
  return {
    ...Object.fromEntries([...calls, ...more].map((name) => [name, () => undefined])),
    canvas: Object.assign(document.createElement('canvas'), { width: 7, height: 5 }),
    getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
  } as unknown as CanvasRenderingContext2D;
}

function makeContainer(): HTMLDivElement {
  const element = document.createElement('div');
  element.getBoundingClientRect = () => ({ left: 0, top: 0, width: 7, height: 5, right: 7, bottom: 5 }) as DOMRect;
  for (const name of ['clientWidth', 'offsetWidth']) Object.defineProperty(element, name, { value: 7 });
  for (const name of ['clientHeight', 'offsetHeight']) Object.defineProperty(element, name, { value: 5 });
  return element;
}

/** An ordinary Brush press, drag and release, with the release a task later than the press. */
async function stroke() {
  // Only for the stroke: this tree mounts no document canvas, and an add with a container in place would ask for one.
  const { containerRef, toolOverlayRef } = mounted!;
  const before = { container: containerRef.current, overlay: toolOverlayRef.current };
  containerRef.current = makeContainer();
  toolOverlayRef.current = document.createElement('canvas');
  const area = document.querySelector('.area') as HTMLDivElement;
  const at = (x: number, y: number, buttons: number) => ({ button: 0, buttons, pointerId: 1, clientX: x, clientY: y });
  await act(async () => void fireEvent.pointerDown(area, at(1, 1, 1)));
  await act(async () => void fireEvent.pointerMove(area, at(3, 2, 1)));
  await act(async () => void fireEvent.pointerUp(area, at(4, 3, 0)));
  containerRef.current = before.container;
  toolOverlayRef.current = before.overlay;
}

const live = () => JSON.parse(screen.getByTestId('live').textContent!);
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const notice = () =>
  screen
    .queryAllByRole('status')
    .map((element) => element.textContent)
    .join(' ');
const custody = () => {
  click('Probe custody');
  return screen.getByTestId('custody').textContent;
};
const charged = () => {
  const { availableBytes, liveBytes, openReservations } = ledger.snapshot();
  return { availableBytes, liveBytes, openReservations };
};

/** What Save, an export or a pixel command does before it allocates. */
async function askForHeavyWork() {
  let admitted = false;
  await act(async () => {
    const release = pageView().holdHeavy('Save/export');
    admitted = release !== null;
    release?.();
  });
  return admitted;
}

async function renderEditor() {
  render(
    <FileProvider>
      <StoreProvider>
        <WorkspaceProvider>
          <SecondPhotoProvider>
            <Harness />
          </SecondPhotoProvider>
        </WorkspaceProvider>
      </StoreProvider>
    </FileProvider>
  );
  click('Seed A');
  await waitFor(() => expect(live()).toMatchObject({ documentId: 'photo-a', sessions: 1 }));
}

/** File > New beside the open photo: an accepted second photo, whose scratch goes back through the same drain as Add Photo's. */
async function addSecondPhoto() {
  click('New');
  await screen.findByTestId('new-image-dialog');
  fireEvent.change(screen.getByTestId('new-image-width-input'), { target: { value: '7' } });
  fireEvent.change(screen.getByTestId('new-image-height-input'), { target: { value: '5' } });
  await act(async () => {
    fireEvent.submit(screen.getByTestId('new-image-dialog-form'));
  });
  await waitFor(() => expect(live().sessions).toBe(2));
}

function setUp() {
  charge.mode = 'charge';
  charge.asked = 0;
  canvas.stuck = false;
  notifications.failAt = 0;
  notifications.threw = 0;
  brush.previews = 0;
  brush.layers = 0;
  ledger = new WorkspaceMemoryLedger(BUDGET);
  scratches = [];
  const tryReserve = ledger.tryReserve.bind(ledger);
  vi.spyOn(ledger, 'tryReserve').mockImplementation((...args) => {
    const result = tryReserve(...args);
    if (result.ok && args[0] === 0 && args[1] === SCRATCH_BYTES) scratches.push(result.reservation);
    return result;
  });
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  expect(
    installTestOnlySecondPhotoProfile({ kind: 'test-only', maxWidth: 64, maxHeight: 64, maxEncodedBytes: 1024 })
  ).toBe(true);
}

function tearDown() {
  cleanup();
  // A case that failed part-way must not leave its receipt on the page for the next one.
  charge.mode = 'charge';
  canvas.stuck = false;
  pageView().retryUnsettledMemory();
  for (const id of documents) getAssetRegistry().disposeDocument(id);
  documents.clear();
  if (mounted) releaseWorkspaceCharge({ store: mounted });
  mounted = undefined;
  disposeDisplayBacking();
  for (const scratch of scratches) if (scratch.state === 'pending') scratch.fail();
  installTestOnlySecondPhotoProfile(null);
  setExportMemoryPolicy(null);
}

beforeEach(() => {
  vi.stubGlobal('devicePixelRatio', 1);
  vi.stubGlobal('ImageBitmap', Bitmap);
  vi.spyOn(OffscreenCanvas.prototype, 'transferToImageBitmap').mockImplementation(function (this: OffscreenCanvas) {
    return new Bitmap(this.width, this.height) as unknown as ImageBitmap;
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(toolProcessors.draw, 'imageProcessor').mockImplementation(() => () => {
    brush.layers += 1;
    return [new OffscreenCanvas(3, 3)] as unknown as ToolResult;
  });
  for (const name of ['setPointerCapture', 'releasePointerCapture', 'hasPointerCapture'] as const) {
    Object.defineProperty(HTMLElement.prototype, name, { configurable: true, value: () => false });
  }
  setUp();
});

afterEach(() => {
  tearDown();
  resetDocumentGestures();
  for (const name of ['setPointerCapture', 'releasePointerCapture', 'hasPointerCapture'] as const) {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const tryAgain = () => screen.queryByRole('button', { name: 'Try again' });
const pressTryAgain = () => act(async () => click('Try again'));
const createLayer = () => {
  click('Create layer');
  return screen.getByTestId('creator').textContent;
};

/** Past the life of a passing message: the reload warning is still up, with nothing to press and off the menus. */
async function expectReloadWarningToStay() {
  await act(async () => void (await vi.advanceTimersByTimeAsync(8_100)));
  const warning = screen.getByText(UNCONFIRMED).parentElement!;
  expect(within(warning).queryByRole('button')).toBeNull();
  // It cannot be dismissed, so it leaves the top of the screen to the menus and to what a refused command says.
  expect(warning).toHaveClass('bottom-36', 'pointer-events-none');
  expect(warning).not.toHaveClass('top-14');
  expect(custody()).toBe('taken');
  expect(screen.getByTestId('file-open-notice').parentElement).toHaveClass('top-14');
}

/** The added photo whose screen is not counted: its notice is up and the refused charge has been asked for once. */
async function addOwedPhoto() {
  await renderEditor();
  charge.mode = 'refuse';
  await addSecondPhoto();
  await waitFor(() => expect(notice()).toMatch(OWED));
}

describe('an accepted second photo whose screen cannot be charged yet', () => {
  it('keeps the custody, so no Brush, creator or Save starts, until a retry returns the scratch once', async () => {
    await addOwedPhoto();

    expect(notice()).not.toMatch(/reload/i);
    expect(screen.queryByRole('button', { name: 'Dismiss message' })).toBeNull();
    // Not at the top, where the file notice of a refused command would cover the retry.
    // Under the phone drawers, which are at z-50: a press on a drawer item must not land on the retry.
    expect(tryAgain()!.parentElement).toHaveClass('top-1/2', 'z-[45]', 'pointer-events-none');
    expect(tryAgain()!.parentElement).not.toHaveClass('top-14');
    expect(tryAgain()).toHaveClass('pointer-events-auto');
    expect(custody()).toBe('taken');
    expect(foregroundAdmits()).toBe(false);
    const owed = charged();
    expect(owed.openReservations).toBe(1);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    const accepted = live();

    // Save does not get as far as the retry while the custody is held: that is what the button is for.
    expect(await askForHeavyWork()).toBe(false);
    expect(charge.asked).toBe(1);

    await stroke();
    expect(createLayer()).toBe('refused');
    expect(brush).toEqual({ previews: 0, layers: 0 });
    expect(isDocumentGestureOpen()).toBe(false);
    expect(live()).toEqual(accepted);

    // Refused again: nothing is credited, and the notice and its button outlast the passing message.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await pressTryAgain();
    expect(charge.asked).toBe(2);
    expect(notice()).toMatch(STILL_OWED);
    await act(async () => void (await vi.advanceTimersByTimeAsync(8_100)));
    vi.useRealTimers();
    expect(notice()).not.toMatch(STILL_OWED);
    expect(notice()).toMatch(OWED);
    expect(charged()).toEqual(owed);
    expect(custody()).toBe('taken');

    const resizes = resize.asked;
    charge.mode = 'charge';
    await pressTryAgain();
    expect(charge.asked).toBe(3);
    expect(resize.asked).toBe(resizes + 1);
    // The scratch and nothing else was returned: both photos are still charged.
    expect(charged()).toEqual({
      availableBytes: owed.availableBytes + SCRATCH_BYTES,
      liveBytes: owed.liveBytes,
      openReservations: 0,
    });
    expect(pageView().hasUnsettledMemory()).toBe(false);
    expect(notice()).not.toMatch(OWED);
    expect(tryAgain()).toBeNull();
    expect(custody()).toBe('free');
    expect(foregroundAdmits()).toBe(true);
    // The accepted photo was never replayed or changed by any of it.
    expect(live()).toEqual(accepted);

    await stroke();
    expect(brush.layers).toBeGreaterThan(0);
    await waitFor(() => expect(live().history).toHaveLength(accepted.history.length + 1));
    // The same creator that was refused above is served now.
    expect(createLayer()).toBe('made');
    await waitFor(() => expect(live().history).toHaveLength(accepted.history.length + 2));
    expect(await askForHeavyWork()).toBe(true);
    expect(charge.asked).toBe(3);
    await act(async () => fireEvent.click(screen.getByRole('tab', { name: /a\.png/ })));
    await waitFor(() => expect(live().documentId).toBe('photo-a'));
    // The switch's own admission returns its room after a paint: waited for, since it is not this file's to fail.
    await waitFor(() => expect(charged().openReservations).toBe(0));
  });

  it('never tries a release again when it failed some other way, and offers no retry', async () => {
    await renderEditor();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    charge.mode = 'throw';
    await addSecondPhoto();
    await waitFor(() => expect(notice()).toMatch(UNCONFIRMED));

    expect(notice()).not.toMatch(/Save your work/);
    expect(tryAgain()).toBeNull();
    expect(custody()).toBe('taken');
    const held = charged();
    charge.mode = 'charge';
    await act(async () => {
      expect(pageView().retryUnsettledMemory()).toBe(false);
    });
    expect(await askForHeavyWork()).toBe(false);
    expect(charge.asked).toBe(1);
    expect(charged()).toEqual(held);
    expect(live().sessions).toBe(2);
    await expectReloadWarningToStay();
  });

  it('changes nothing for a photo whose scratch goes back at once', async () => {
    await renderEditor();
    await addSecondPhoto();

    await waitFor(() => expect(charged().openReservations).toBe(0));
    expect(charge.asked).toBe(1);
    expect(pageView().hasUnsettledMemory()).toBe(false);
    expect(notice()).not.toMatch(/memory/i);
    expect(tryAgain()).toBeNull();
    expect(custody()).toBe('free');
  });

  it('keeps the retry registered with the page after the editor is gone', async () => {
    await addOwedPhoto();
    cleanup();

    charge.mode = 'charge';
    await act(async () => {
      expect(pageView().retryUnsettledMemory()).toBe(false);
    });
    expect(charge.asked).toBe(2);
    expect(charged().openReservations).toBe(0);
  });

  it.each(['refused', 'charged'] as const)(
    'keeps the custody while a staged canvas is stuck, and then when the screen is %s',
    async (screenCharge) => {
      await renderEditor();
      canvas.stuck = true;
      charge.mode = screenCharge === 'refused' ? 'refuse' : 'charge';
      await addSecondPhoto();
      await waitFor(() => expect(notice()).toMatch(OWED));

      // The scratch is not yet asked for back, so no screen charge has been asked for either.
      expect(charge.asked).toBe(0);
      expect(custody()).toBe('taken');
      const accepted = live();
      await stroke();
      expect(createLayer()).toBe('refused');
      expect(brush).toEqual({ previews: 0, layers: 0 });
      expect(live()).toEqual(accepted);

      await pressTryAgain();
      expect(charge.asked).toBe(0);
      expect(notice()).toMatch(STILL_OWED);
      expect(custody()).toBe('taken');

      canvas.stuck = false;
      await pressTryAgain();
      expect(charge.asked).toBe(1);

      if (screenCharge === 'refused') {
        expect(notice()).toMatch(OWED);
        expect(custody()).toBe('taken');
        await stroke();
        expect(brush).toEqual({ previews: 0, layers: 0 });
        charge.mode = 'charge';
        await pressTryAgain();
        expect(charge.asked).toBe(2);
      }

      expect(tryAgain()).toBeNull();
      expect(notice()).not.toMatch(OWED);
      expect(notice()).not.toMatch(STILL_OWED);
      expect(custody()).toBe('free');
      expect(pageView().hasUnsettledMemory()).toBe(false);
      expect(charged().openReservations).toBe(0);
      await stroke();
      expect(brush.layers).toBeGreaterThan(0);
    }
  );

  it.each([1, 2])(
    'ends the custody once and settles the receipt when status update %i of a successful retry throws',
    async (failAt) => {
      await addOwedPhoto();
      const owed = charged();
      const resizes = resize.asked;

      charge.mode = 'charge';
      notifications.failAt = failAt;
      await pressTryAgain();

      expect(notifications.threw).toBe(1);
      expect(charge.asked).toBe(2);
      expect(custody()).toBe('free');
      expect(resize.asked).toBe(resizes + 1);
      expect(charged()).toEqual({
        availableBytes: owed.availableBytes + SCRATCH_BYTES,
        liveBytes: owed.liveBytes,
        openReservations: 0,
      });
      expect(pageView().hasUnsettledMemory()).toBe(false);
    }
  );

  // Last: the receipt it leaves unsettled stays on the page for the rest of this file.
  it('stops for good when a later retry fails some other way', async () => {
    await addOwedPhoto();
    const owed = charged();

    vi.useFakeTimers({ shouldAdvanceTime: true });
    charge.mode = 'throw';
    await pressTryAgain();
    expect(charge.asked).toBe(2);
    expect(notice()).toMatch(UNCONFIRMED);
    expect(notice()).not.toMatch(OWED);
    expect(tryAgain()).toBeNull();

    // Nothing replays a release whose effect is unknown, and the custody stays with the memory.
    charge.mode = 'charge';
    await act(async () => {
      expect(pageView().retryUnsettledMemory()).toBe(true);
    });
    await stroke();
    expect(charge.asked).toBe(2);
    expect(brush).toEqual({ previews: 0, layers: 0 });
    expect(custody()).toBe('taken');
    expect(charged()).toEqual(owed);
    await expectReloadWarningToStay();
  });
});
