/**
 * A throw while Invert is applied (PEWORK-1563): the menu item and the `mod+I` shortcut call `invertActiveLayer`
 * without awaiting it, so what the user sees, and whether anything is left unhandled, is decided inside the hook.
 * The commit that throws, the commit that throws without a promise, and the selection that cannot be read into a
 * snapshot all read as the commit-refused sentence in the footer, whatever was thrown, and nothing reaches the void.
 */
import { fireEvent, render, renderHook, screen } from '@testing-library/react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdjustmentShortcuts } from '../../components/Common/AdjustmentShortcuts.tsx';
import Footer from '../../components/Footer/Footer.tsx';
import { clearCommandStatus, useCommandStatus } from '../command-status-store.ts';
import { rasterCommandFailure } from '../raster-command-refusal.ts';
import { KeyboardEventsProvider } from '../useKeyboardEvents.tsx';
import { useInvertLayer } from '../useInvertLayer.ts';

const updateLayerByTool = vi.hoisted(() => vi.fn(async (): Promise<boolean> => true));
const describeProcessorStaging = vi.hoisted(() => vi.fn());
const getSelectionProcessorSnapshot = vi.hoisted(() => vi.fn());
const storeState = vi.hoisted(() => ({
  hasImage: true,
  totalSize: { width: 10, height: 10 },
  documentId: 'doc-1',
  documentRevision: 1,
  branchRevision: 0,
  historyIndex: 2,
  layers: {} as Record<string, unknown>,
  activeLayerId: null as string | null,
  selections: [] as unknown[],
  activeSelectionId: null as string | null,
  previewLayers: { current: {} as Record<string, unknown> },
}));

vi.mock('../../contexts/StoreContext.tsx', () => ({ useStore: () => [storeState, vi.fn()] }));
vi.mock('../../contexts/useLayer.ts', () => ({ useLayers: () => ({ updateLayerByTool }) }));
vi.mock('../../contexts/presentation-evaluator.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../contexts/presentation-evaluator.ts')>()),
  describeProcessorStaging,
}));
vi.mock('../../util/selection.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../util/selection.ts')>()),
  getSelectionProcessorSnapshot,
}));

const bitmap = { width: 10, height: 10 };
const selection = { id: 'sel-1', isActive: true, points: [], metadata: { featherRadius: 3 } };
const sentence = rasterCommandFailure('invert', 'commit-refused').message;
const unreadable = rasterCommandFailure('invert', 'stage-failed').message;
const logged = vi.fn();

const useHarness = () => ({ invert: useInvertLayer(), status: useCommandStatus() });

beforeEach(() => {
  vi.clearAllMocks();
  logged.mockReset();
  vi.spyOn(console, 'error').mockImplementation(logged);
  clearCommandStatus();
  storeState.layers = {
    'layer-1': { id: 'layer-1', bitmap, pos: { x: 0, y: 0, width: 10, height: 10 }, operations: [] },
  };
  storeState.activeLayerId = 'layer-1';
  storeState.selections = [selection];
  storeState.activeSelectionId = 'sel-1';
  storeState.previewLayers.current = {};
  describeProcessorStaging.mockReturnValue({ bounds: { x: 0, y: 0, width: 10, height: 10 } });
  getSelectionProcessorSnapshot.mockReturnValue({ points: [[{ x: 0, y: 0 }]], featherRadius: 3, antiAlias: false });
});
afterEach(() => {
  vi.restoreAllMocks();
  clearCommandStatus();
});

/** What can be thrown is not always an `Error`. */
const thrown: readonly (readonly [string, unknown])[] = [
  ['an Error', new Error('the store threw')],
  ['a string', 'out of memory'],
  ['undefined', undefined],
  ['null', null],
  ['a plain object', { message: 'not an Error' }],
  ['a falsy number', 0],
];

const steps: readonly (readonly [string, (value: unknown) => void])[] = [
  ['the commit rejects', (value) => updateLayerByTool.mockRejectedValueOnce(value)],
  [
    'the commit throws before it returns a promise',
    (value) =>
      updateLayerByTool.mockImplementationOnce((() => {
        throw value;
      }) as never),
  ],
  [
    'the selection cannot be read into a snapshot',
    (value) =>
      getSelectionProcessorSnapshot.mockImplementationOnce(() => {
        throw value;
      }),
  ],
];

describe('Invert when something throws', () => {
  describe.each(steps)('%s', (_step, arm) => {
    it.each(thrown)(
      'answers with the commit-refused sentence, shows it, and logs it, when it throws %s',
      async (_kind, value) => {
        const { result } = renderHook(useHarness);
        arm(value);

        let answer!: Awaited<ReturnType<typeof result.current.invert.invertActiveLayer>>;
        await act(async () => {
          answer = await result.current.invert.invertActiveLayer();
        });

        expect(answer.ok).toBe(false);
        if (answer.ok) return;
        expect(answer.refusal).toEqual({ code: 'commit-refused', message: sentence });
        expect(result.current.status?.refusal).toBe(answer.refusal);
        expect(logged).toHaveBeenCalledTimes(1);
        expect(logged).toHaveBeenCalledWith(expect.stringContaining('Invert'), value);
      }
    );
  });

  it('does not touch the layer after the selection could not be read', async () => {
    const { result } = renderHook(useHarness);
    getSelectionProcessorSnapshot.mockImplementationOnce(() => {
      throw new Error('selection store changed under the snapshot');
    });

    await act(async () => void (await result.current.invert.invertActiveLayer()));

    expect(updateLayerByTool).not.toHaveBeenCalled();
  });

  it('keeps its own sentence for a layer whose frame cannot be measured, and does not ask the store', async () => {
    const { result } = renderHook(useHarness);
    describeProcessorStaging.mockImplementationOnce(() => {
      throw new RangeError('no frame');
    });

    await act(async () => void (await result.current.invert.invertActiveLayer()));

    expect(result.current.status?.refusal).toEqual({ code: 'stage-failed', message: unreadable });
    expect(updateLayerByTool).not.toHaveBeenCalled();
  });

  it('answers each of three throws in a row with the same single reason, and a later success clears it', async () => {
    const { result } = renderHook(useHarness);
    const codes: string[] = [];

    for (let attempt = 0; attempt < 3; attempt += 1) {
      updateLayerByTool.mockRejectedValueOnce(new Error(`throw ${attempt}`));
      await act(async () => {
        const answer = await result.current.invert.invertActiveLayer();
        codes.push(answer.ok ? 'ok' : answer.refusal.code);
      });
      expect(result.current.status?.refusal.message).toBe(sentence);
    }
    expect(codes).toEqual(['commit-refused', 'commit-refused', 'commit-refused']);
    expect(updateLayerByTool).toHaveBeenCalledTimes(3);

    await act(async () => void (await result.current.invert.invertActiveLayer()));
    expect(result.current.status).toBeNull();
  });

  it('refuses without a selection the same way when the commit throws', async () => {
    storeState.selections = [];
    storeState.activeSelectionId = null;
    const { result } = renderHook(useHarness);
    updateLayerByTool.mockRejectedValueOnce(new Error('the store threw'));

    await act(async () => void (await result.current.invert.invertActiveLayer()));

    expect(result.current.status?.refusal.code).toBe('commit-refused');
    expect(describeProcessorStaging).not.toHaveBeenCalled();
  });
});

type RejectionHook = {
  listeners(event: 'unhandledRejection'): Array<(...args: never[]) => void>;
  removeAllListeners(event: 'unhandledRejection'): unknown;
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
  removeListener(event: 'unhandledRejection', listener: (reason: unknown) => void): unknown;
};
const rejectionHook = (globalThis as unknown as { process: RejectionHook }).process;

/** Node reports an unhandled rejection at the end of the turn it happened in; two turns are the whole requirement. */
const settle = async () => {
  for (let turn = 0; turn < 2; turn += 1) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  }
};

describe('Invert called without awaiting, as the menu item and the shortcut call it', () => {
  let rejections: unknown[];
  let runnerListeners: Array<(...args: never[]) => void>;
  const collect = (reason: unknown) => {
    rejections.push(reason);
  };

  beforeEach(() => {
    rejections = [];
    runnerListeners = rejectionHook.listeners('unhandledRejection');
    rejectionHook.removeAllListeners('unhandledRejection');
    rejectionHook.on('unhandledRejection', collect);
  });
  afterEach(() => {
    rejectionHook.removeListener('unhandledRejection', collect);
    for (const listener of runnerListeners)
      rejectionHook.on('unhandledRejection', listener as (reason: unknown) => void);
  });

  it('leaves nothing unhandled when the menu item calls it and the commit throws', async () => {
    const { result } = renderHook(useHarness);
    updateLayerByTool.mockRejectedValueOnce(new Error('the store threw'));

    act(() => void result.current.invert.invertActiveLayer());
    await act(settle);

    expect(rejections).toEqual([]);
    expect(result.current.status?.refusal.message).toBe(sentence);
  });

  it('says why in the footer when mod+I is pressed and the commit throws, with nothing unhandled', async () => {
    render(
      <KeyboardEventsProvider>
        <AdjustmentShortcuts />
        <Footer />
      </KeyboardEventsProvider>
    );
    updateLayerByTool.mockRejectedValueOnce(new Error('the store threw'));

    fireEvent.keyDown(document, { key: 'i', ctrlKey: true });
    await act(settle);

    expect(screen.getByTestId('footer-command-status')).toHaveTextContent(sentence);
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(rejections).toEqual([]);
  });
});
