// PEWORK-1490: a layered import waiting to be asked again about replacing the document, driven through the real useApp and
// StoreProvider. While the question is held the editor is torn down or a newer document is opened, and then the question is
// answered yes, answered no, or fails: in every case the import gives back the rasters it made, once, and nothing of the
// file's own, leaves the document that is live untouched, and fails with the question's own error when it failed.
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { createHistoryItem } from '../../contexts/history-utils.ts';
import { documentFrameFromSize } from '../../contexts/document-frame.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import type { PsdDocument } from '../../contexts/psd-utils.ts';
import type { ReplacementApproval } from '../../contexts/UnsavedChangesContext.tsx';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { useApp } from '../useApp.ts';

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const size = { width: 20, height: 10 };

type Raster = { width: number; height: number; close: ReturnType<typeof vi.fn> };
const raster = (): Raster => ({ ...size, close: vi.fn() });

/** A mutable source: no `close`, so the import must make (and own) an immutable raster for it. */
const mutableSource = () => ({ ...size }) as unknown as HTMLCanvasElement;

function imageLayer(id: string, order: number, source: unknown): Layer {
  const pos = { x: 0, y: 0, ...size };
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: source as ImageBitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'image', bitmap: source as ImageBitmap, pos, isBedrock: false },
  } as Layer;
}

const blankLayer = (): Layer => {
  const pos = { x: 0, y: 0, ...size };
  return {
    id: 'old',
    name: 'old',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'blank', color: '#ffffff', opacity: 1, pos, isBedrock: false },
  };
};

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, app: useApp() };
}

function mount() {
  const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
  const layers = { old: blankLayer() };
  const frame = documentFrameFromSize(size);
  act(() => {
    result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'old-document',
        history: [
          createHistoryItem({
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'old',
            documentSource: { layers, size, frame },
          }),
        ],
        historyIndex: 0,
        updates: { layers, activeLayerId: 'old', totalSize: size, documentFrame: frame, hasImage: true },
      },
    });
  });
  return { result, unmount };
}

type Harness = ReturnType<typeof mount>['result'];

/** Everything an import that opened nothing must leave alone. */
function snapshot(result: Harness) {
  const { store } = result.current;
  return {
    documentId: store.documentId,
    layers: store.layers,
    history: store.history,
    historyIndex: store.historyIndex,
    hasUnsavedChanges: store.hasUnsavedChanges,
    activeLayerId: store.activeLayerId,
    fileName: store.fileName,
  };
}

function expectUnchanged(result: Harness, before: ReturnType<typeof snapshot>) {
  const after = snapshot(result);
  expect(after).toEqual(before);
  expect(after.layers).toBe(before.layers);
  expect(after.history).toBe(before.history);
}

/** A `createImageBitmap` that answers each mutable source with the raster the test names for it, at once. */
function stubRasters(made: Map<unknown, Raster>) {
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn((source: unknown) => Promise.resolve(made.get(source) ?? raster()))
  );
}

type Settle = { yes: () => void; no: () => void; fail: (error: unknown) => void };

/** An approval that is stale and whose question is held until the test answers it. */
function heldQuestion() {
  let settle!: Settle;
  const asked = vi.fn();
  const approval: ReplacementApproval = {
    isCurrent: () => false,
    renew: () => {
      asked();
      return new Promise<boolean>((resolve, reject) => {
        settle = { yes: () => resolve(true), no: () => resolve(false), fail: reject };
      });
    },
  };
  return { approval, asked, answer: (): Settle => settle };
}

function document2(layers: Layer[]): PsdDocument {
  return { size, warnings: [], layers: Object.fromEntries(layers.map((layer) => [layer.id, layer])) };
}

/** Two layers the import must copy (and so owns) around one it only borrows. */
function threeLayers() {
  const borrowed = raster();
  const sources = { first: mutableSource(), second: mutableSource() };
  const owned = { first: raster(), second: raster() };
  stubRasters(
    new Map([
      [sources.first, owned.first],
      [sources.second, owned.second],
    ])
  );
  const incoming = document2([
    imageLayer('borrowed', 0, borrowed),
    imageLayer('first', 1, sources.first),
    imageLayer('second', 2, sources.second),
  ]);
  return { borrowed, owned: [owned.first, owned.second], incoming };
}

type Outcome = { state: 'pending' } | { state: 'resolved'; value: boolean } | { state: 'rejected'; reason: unknown };

async function startImport(result: Harness, document: PsdDocument, approval: ReplacementApproval) {
  const outcome = { state: 'pending' } as Outcome;
  await act(async () => {
    result.current.app.setImageFromUpload({ fileName: 'held.psd', document }, { approval }).then(
      (value) => {
        Object.assign(outcome, { state: 'resolved', value });
      },
      (reason: unknown) => {
        Object.assign(outcome, { state: 'rejected', reason });
      }
    );
  });
  return outcome;
}

const failure = new Error('the question could not be asked');

describe('a layered import held at its question', () => {
  it('control: a yes while the editor is current opens the document and keeps every raster open', async () => {
    const { result } = mount();
    const { borrowed, owned, incoming } = threeLayers();
    let current = false;
    const question = heldQuestion();
    const approval = {
      isCurrent: () => current,
      renew: () => {
        current = true;
        return question.approval.renew();
      },
    };
    const outcome = await startImport(result, incoming, approval);
    expect(question.asked).toHaveBeenCalledTimes(1);
    expect(outcome.state).toBe('pending');

    await act(async () => question.answer().yes());

    expect(outcome).toEqual({ state: 'resolved', value: true });
    expect(result.current.store.documentId).not.toBe('old-document');
    for (const bitmap of [...owned, borrowed]) expect(bitmap.close).not.toHaveBeenCalled();
  });

  it('closes its rasters once and fails with its own error when the question fails, leaving the document alone', async () => {
    const { result } = mount();
    const before = snapshot(result);
    const { borrowed, owned, incoming } = threeLayers();
    const question = heldQuestion();
    const outcome = await startImport(result, incoming, question.approval);
    for (const bitmap of owned) expect(bitmap.close).not.toHaveBeenCalled();

    await act(async () => question.answer().fail(failure));

    expect(outcome).toEqual({ state: 'rejected', reason: failure });
    for (const bitmap of owned) expect(bitmap.close).toHaveBeenCalledTimes(1);
    expect(borrowed.close).not.toHaveBeenCalled();
    expectUnchanged(result, before);
  });

  describe.each([
    ['the editor is torn down', 'unmount'],
    ['a newer document is opened', 'newer open'],
  ] as const)('while %s during the question', (_name, event) => {
    async function held() {
      const mounted = mount();
      const { borrowed, owned, incoming } = threeLayers();
      const question = heldQuestion();
      const outcome = await startImport(mounted.result, incoming, question.approval);
      if (event === 'unmount') {
        mounted.unmount();
      } else {
        await act(async () => {
          mounted.result.current.app.setBlankImage({ size, color: '#ffffff', opacity: 1, isBedrock: true });
        });
      }
      return { mounted, borrowed, owned, question, outcome };
    }

    it.each([
      ['yes', (answer: Settle) => answer.yes(), { state: 'resolved', value: false }],
      ['no', (answer: Settle) => answer.no(), { state: 'resolved', value: false }],
      ['a failure', (answer: Settle) => answer.fail(failure), { state: 'rejected', reason: failure }],
    ] as const)('an answer of %s closes the rasters once and opens nothing', async (_answer, settle, expected) => {
      const { mounted, borrowed, owned, question, outcome } = await held();
      const live = mounted.result.current.store.getCurrentState().documentId;
      const before = snapshot(mounted.result);

      await act(async () => settle(question.answer()));

      expect(outcome).toEqual(expected);
      for (const bitmap of owned) expect(bitmap.close).toHaveBeenCalledTimes(1);
      expect(borrowed.close).not.toHaveBeenCalled();
      expect(mounted.result.current.store.getCurrentState().documentId).toBe(live);
      if (event === 'newer open') expectUnchanged(mounted.result, before);
    });
  });

  it('a newer layered import is refused while the question is held, and opened when asked again after the old question fails (PEWORK-1672)', async () => {
    const { result } = mount();
    const before = snapshot(result);
    const first = threeLayers();
    const question = heldQuestion();
    const firstOutcome = await startImport(result, first.incoming, question.approval);

    const second = threeLayers();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    let refused!: boolean;
    await act(async () => {
      refused = await result.current.app.setImageFromUpload({
        fileName: 'newer.psd',
        document: { ...second.incoming, warnings: ['flattened'] },
      });
    });
    // The first admitted import still holds its question: the second asks nothing, converts nothing and changes nothing.
    expect(refused).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    for (const bitmap of [...second.owned, second.borrowed]) expect(bitmap.close).not.toHaveBeenCalled();
    expectUnchanged(result, before);

    await act(async () => question.answer().fail(failure));

    expect(firstOutcome).toEqual({ state: 'rejected', reason: failure });
    for (const bitmap of first.owned) expect(bitmap.close).toHaveBeenCalledTimes(1);
    expectUnchanged(result, before);

    // Asked again once the holder is done, the newer import opens and keeps its own rasters.
    let reopened!: boolean;
    await act(async () => {
      reopened = await result.current.app.setImageFromUpload({ fileName: 'newer.psd', document: second.incoming });
    });
    expect(reopened).toBe(true);
    for (const bitmap of [...second.owned, second.borrowed, first.borrowed])
      expect(bitmap.close).not.toHaveBeenCalled();
    expect(result.current.store.layers.first!.bitmap).toBe(second.owned[0]);
    confirm.mockRestore();
  });
});
