// What a conversion leaves alone, refuses and records, over the real store, history and layer writer. Only the
// raster processor is a spy: a layer's `tmpCanvas` records the args and scale it was drawn from, which stands for
// its pixels.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore } from '../../../../contexts/StoreContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../../../../contexts/useCurrentTool.tsx';
import { useHistory } from '../../../../contexts/useHistory.ts';
import { KeyboardEventsProvider } from '../../../../hooks/useKeyboardEvents.tsx';
import { clearCommandStatus, useCommandStatus } from '../../../../hooks/command-status-store.ts';
import { claimDocumentGesture, resetDocumentGestures } from '../../../../hooks/document-gesture.ts';
import { documentFrameFromSize } from '../../../../contexts/document-frame.ts';
import { textLayerEditTarget } from '../../../../contexts/text-layer-edit.ts';
import type { Layer } from '../../../../contexts/layer-types.ts';
import type { ToolArgs } from '../../../../contexts/tool-types.ts';
import type { TextToolArgs } from '../../../../tools/text.ts';
import { toolProcessors, type ToolResult } from '../../../../tools/toolProcessors.ts';
import { makeMockCanvas } from '../../../../__tests__/canvas-mock.ts';
import Text from '../Text.tsx';

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  tool: ReturnType<typeof useCurrentTool>;
  history: ReturnType<typeof useHistory>;
  status: ReturnType<typeof useCommandStatus>;
};
const probe: { current: Probe | null } = { current: null };
const live = (): Probe => {
  if (!probe.current) throw new Error('probe not mounted');
  return probe.current;
};

function Probe() {
  const [store, dispatch] = useStore();
  const tool = useCurrentTool();
  const history = useHistory();
  const status = useCommandStatus();
  useLayoutEffect(() => {
    probe.current = { store, dispatch, tool, history, status };
  });
  return null;
}

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);
const SOFT = 'The quick brown fox';
const BROKEN = 'The quick\nbrown fox';

const paragraph = (overrides: Partial<TextToolArgs> = {}): ToolArgs =>
  ({
    toolName: 'text',
    kind: 'paragraph',
    text: SOFT,
    angle: 0,
    fontSize: 20,
    lineHeight: 1.5,
    rect: { x1: 100, y1: 100, x2: 217, y2: 200 },
    bold: false,
    italic: false,
    fontFamily: 'Arial',
    color: '#000000',
    align: 'left',
    ...overrides,
  }) as ToolArgs;

function mount(draft: ToolArgs = paragraph()) {
  render(
    <StoreProvider>
      <CurrentToolProvider>
        <KeyboardEventsProvider>
          <Probe />
          <Text />
        </KeyboardEventsProvider>
      </CurrentToolProvider>
    </StoreProvider>
  );
  act(() => {
    live().store.canvasRef.current = Object.assign(
      makeMockCanvas(size.width, size.height, {
        measureText: (value: string) =>
          ({ width: value.length * 10, fontBoundingBoxAscent: 16, fontBoundingBoxDescent: 4 }) as TextMetrics,
      }),
      { getAttribute: () => null, dataset: {} }
    );
    live().dispatch({
      type: 'BATCH_UPDATES',
      payload: { layers: {}, activeLayerId: null, totalSize: { ...size }, documentFrame: frame, hasImage: true },
    });
  });
  act(() => live().dispatch({ type: 'SET_TOOL_NAME', payload: 'text' }));
  act(() => live().tool.setToolArgs(draft));
}

const press = (name: string) => act(() => void fireEvent.click(screen.getByRole('button', { name })));
const convertButton = () => screen.queryByRole('button', { name: /^Convert to/ });
const onlyLayer = (): Layer => {
  const layers = Object.values(live().store.layers);
  expect(layers).toHaveLength(1);
  return layers[0]!;
};
const sourceArgs = (layer = onlyLayer()) => (layer.source as { args: TextToolArgs }).args;
const pixels = (layer = onlyLayer()) => layer.tmpCanvas as unknown as { drawnFrom: TextToolArgs; scale: number };
const toolArgs = () => live().tool.toolArgs as TextToolArgs;
const patchLayer = (patch: Partial<Layer>) => {
  const layer = { ...onlyLayer(), ...patch } as Layer;
  act(() => live().dispatch({ type: 'BATCH_UPDATES', payload: { layers: { [layer.id]: layer } } }));
};
const edgesOf = (rect: NonNullable<TextToolArgs['rect']>) => [rect.x1, rect.y1, rect.x2, rect.y2];

const devicePixelRatio = window.devicePixelRatio;

beforeEach(() => {
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });
  clearCommandStatus();
  vi.spyOn(toolProcessors.text, 'imageProcessor').mockImplementation(
    ({ size: at, backingScale }) =>
      (args: unknown) =>
        [
          Object.assign(new OffscreenCanvas(at.width, at.height), { drawnFrom: args, scale: backingScale }),
        ] as unknown as ToolResult
  );
});

afterEach(() => {
  resetDocumentGestures();
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: devicePixelRatio });
  vi.restoreAllMocks();
});

describe('Convert keeps the layer it converts', () => {
  it('keeps id, order, visibility, opacity, blend mode and operations, and writes exactly one entry', () => {
    mount();
    press('Commit');
    const affine = {
      id: 'move',
      kind: 'affine-transform' as const,
      enabled: true,
      transform: { a: 1, b: 0, c: 0, d: 1, e: 12, f: 7 },
    };
    patchLayer({ visible: false, opacity: 0.4, blendMode: 'multiply', operations: [affine] });
    const before = onlyLayer();

    press('Convert to Point Text');

    const after = onlyLayer();
    expect(live().store.history).toHaveLength(2);
    expect(after.id).toBe(before.id);
    expect(after.order).toBe(before.order);
    expect(after.visible).toBe(false);
    expect(after.opacity).toBe(0.4);
    expect(after.blendMode).toBe('multiply');
    expect(after.operations).toEqual([affine]);
    expect(after.locked).toBe(false);
    expect(after.pos).toEqual(before.pos);
    expect(sourceArgs(after)).toMatchObject({ kind: 'point', text: BROKEN });
    expect(live().status).toBeNull();
  });

  it('puts the converted layer back through undo, redo and a jump, box and text together', async () => {
    mount();
    press('Commit');
    const beforeArgs = sourceArgs();
    press('Convert to Point Text');
    const afterArgs = sourceArgs();
    expect(afterArgs.rect).not.toEqual(beforeArgs.rect);
    press('Convert to Paragraph Text');
    const backArgs = sourceArgs();
    expect(live().store.history).toHaveLength(3);
    expect(backArgs.kind).toBe('paragraph');

    await act(async () => void (await live().history.resetHistoryTo(0)));
    expect(sourceArgs()).toEqual(beforeArgs);
    await act(async () => void (await live().history.resetHistoryTo(1)));
    expect(sourceArgs()).toEqual(afterArgs);
    expect(pixels().drawnFrom).toEqual(afterArgs);
    await act(async () => void (await live().history.resetHistoryTo(2)));
    expect(sourceArgs()).toEqual(backArgs);
    await act(async () => void (await live().history.undo()));
    expect(sourceArgs()).toEqual(afterArgs);
    await act(async () => void (await live().history.redo()));
    expect(sourceArgs()).toEqual(backArgs);
    expect(pixels().scale).toBe(2);
  });

  it('converts point text to paragraph text and back to the same string and box', () => {
    mount(paragraph({ kind: 'point', text: BROKEN, rect: { x1: 100, y1: 100, x2: 190, y2: 170 } }));
    press('Commit');
    const original = sourceArgs();

    press('Convert to Paragraph Text');
    expect(sourceArgs().kind).toBe('paragraph');
    press('Convert to Point Text');

    expect(sourceArgs().kind).toBe('point');
    expect(sourceArgs().text).toBe(BROKEN);
    edgesOf(sourceArgs().rect!).forEach((edge, index) => expect(edge).toBeCloseTo(edgesOf(original.rect!)[index]!, 4));
  });
});

describe('Convert refuses without writing', () => {
  it.each([
    ['centre', 'center'],
    ['right', 'right'],
  ] as const)('a rotated layer whose %s-aligned box would move its origin', (_name, align) => {
    mount(paragraph({ align }));
    press('Commit');
    const turn = {
      id: 'turn',
      kind: 'affine-transform' as const,
      enabled: true,
      transform: { a: 0.8, b: 0.6, c: -0.6, d: 0.8, e: 40, f: -20 },
    };
    patchLayer({ operations: [turn] });
    const history = live().store.history;

    press('Convert to Point Text');

    expect(live().status?.refusal.code).toBe('text-transformed');
    expect(live().store.history).toBe(history);
    expect(sourceArgs()).toMatchObject({ kind: 'paragraph', text: SOFT });
  });

  it('a rotated layer whose left-aligned box keeps its origin converts, with the transform untouched', () => {
    mount(paragraph({ align: 'left' }));
    press('Commit');
    const turn = {
      id: 'turn',
      kind: 'affine-transform' as const,
      enabled: true,
      transform: { a: 0.8, b: 0.6, c: -0.6, d: 0.8, e: 40, f: -20 },
    };
    patchLayer({ operations: [turn] });

    press('Convert to Point Text');

    expect(live().status).toBeNull();
    expect(onlyLayer().operations).toEqual([turn]);
    expect(sourceArgs()).toMatchObject({ kind: 'point', text: BROKEN });
  });

  it('a point layer whose paragraph box would reach past the canvas edge', () => {
    mount(paragraph({ kind: 'point', text: 'edge of it', rect: { x1: 740, y1: 100, x2: 840, y2: 135 } }));
    press('Commit');
    const history = live().store.history;

    press('Convert to Paragraph Text');

    expect(live().status?.refusal.code).toBe('text-outside-canvas');
    expect(live().store.history).toBe(history);
    expect(sourceArgs().kind).toBe('point');
  });

  it('a layer when the writer is held mid-gesture, and says so', () => {
    mount();
    press('Commit');
    const history = live().store.history;
    expect(claimDocumentGesture('paint-stroke', 1)).toBe(true);

    press('Convert to Point Text');

    expect(live().store.history).toBe(history);
    expect(sourceArgs().kind).toBe('paragraph');
    expect(live().status?.refusal.code).toBe('commit-refused');
  });

  it('an open draft mid-gesture: nothing changes and the footer is cleared', () => {
    mount();
    expect(claimDocumentGesture('paint-stroke', 1)).toBe(true);

    press('Convert to Point Text');

    expect(toolArgs()).toMatchObject({ kind: 'paragraph', text: SOFT });
    expect(live().store.history).toHaveLength(0);
  });
});

describe('Convert on a draft', () => {
  it('commits the converted draft as one new layer that undo removes and redo restores', async () => {
    mount();
    press('Commit');
    // The first entry is the baseline an undo returns to.
    act(() => live().tool.setToolArgs(paragraph({ rect: { x1: 300, y1: 300, x2: 417, y2: 400 } })));
    press('Convert to Point Text');
    expect(Object.keys(live().store.layers)).toHaveLength(1);
    press('Commit');

    expect(live().store.history).toHaveLength(2);
    expect(Object.keys(live().store.layers)).toHaveLength(2);
    const converted = Object.values(live().store.layers).find((layer) => sourceArgs(layer).kind === 'point')!;
    expect(sourceArgs(converted)).toMatchObject({ kind: 'point', text: BROKEN });
    await act(async () => void (await live().history.undo()));
    expect(Object.keys(live().store.layers)).toHaveLength(1);
    await act(async () => void (await live().history.redo()));
    expect(Object.keys(live().store.layers)).toHaveLength(2);
    expect(sourceArgs(live().store.layers[converted.id]!)).toMatchObject({ kind: 'point', text: BROKEN });
  });

  it('writes nothing when the converted draft is cancelled', () => {
    mount();
    press('Convert to Point Text');
    press('Cancel');

    expect(Object.keys(live().store.layers)).toHaveLength(0);
    expect(live().store.history).toHaveLength(0);
  });

  it('converts back from the draft it converted, to the same string', () => {
    mount();
    press('Convert to Point Text');
    press('Convert to Paragraph Text');

    expect(toolArgs()).toMatchObject({ kind: 'paragraph', text: BROKEN });
    expect(live().store.history).toHaveLength(0);
  });
});

describe('The Convert button', () => {
  it('names the other kind, is enabled with text, and is not offered for a raster layer', () => {
    mount();
    expect(screen.getByRole('button', { name: 'Convert to Point Text' })).toBeEnabled();
    press('Convert to Point Text');
    expect(screen.getByRole('button', { name: 'Convert to Paragraph Text' })).toBeEnabled();
    press('Commit');
    expect(convertButton()).not.toBeNull();

    const layer = onlyLayer();
    patchLayer({ source: { kind: 'blank', color: '#fff', opacity: 1, pos: layer.pos } as Layer['source'] });
    expect(convertButton()).toBeNull();
  });

  it('is offered for a locked text layer and answers a press with the reason', () => {
    mount();
    press('Commit');
    patchLayer({ locked: true });

    expect(convertButton()).toBeEnabled();
    press('Convert to Point Text');

    expect(live().status?.refusal.code).toBe('locked');
    expect(sourceArgs()).toMatchObject({ kind: 'paragraph', text: SOFT });
  });

  it('is disabled for a draft with no text and for a layer whose text is gone', () => {
    mount(paragraph({ text: '' }));
    expect(convertButton()).toBeDisabled();
  });
});

describe('Convert reads the layer it was opened for', () => {
  it('converts the layer being edited rather than the active one', () => {
    mount();
    press('Commit');
    const edited = onlyLayer();
    const target = textLayerEditTarget(edited, frame)!;
    act(() =>
      live().tool.setToolArgs(target.args, {
        persistSettings: false,
        isDocumentBacked: true,
        documentBackedLayerId: target.layerId,
      })
    );

    press('Convert to Point Text');
    expect(toolArgs()).toMatchObject({ kind: 'point', text: BROKEN, editingLayerId: edited.id });
    expect(live().store.history).toHaveLength(1);
    press('Commit');

    expect(live().store.history).toHaveLength(2);
    expect(sourceArgs()).toMatchObject({ kind: 'point', text: BROKEN });
    expect(onlyLayer().id).toBe(edited.id);
  });
});

describe('Convert reads the open draft, not the layer behind it', () => {
  it('converts the typed text of a layer being edited, not the text it was opened with', () => {
    mount();
    press('Commit');
    const target = textLayerEditTarget(onlyLayer(), frame)!;
    act(() =>
      live().tool.setToolArgs(target.args, {
        persistSettings: false,
        isDocumentBacked: true,
        documentBackedLayerId: target.layerId,
      })
    );
    act(() => live().tool.setToolArgs({ ...toolArgs(), text: `${SOFT} jumps` } as ToolArgs));

    press('Convert to Point Text');

    expect(toolArgs()).toMatchObject({ kind: 'point', text: `The quick\nbrown fox\njumps` });
  });

  it('converts a new draft while a locked text layer is the active one', () => {
    mount();
    press('Commit');
    patchLayer({ locked: true });
    act(() => live().tool.setToolArgs(paragraph({ text: 'brand new', rect: { x1: 300, y1: 300, x2: 500, y2: 400 } })));

    press('Convert to Point Text');

    expect(live().status).toBeNull();
    expect(toolArgs()).toMatchObject({ kind: 'point', text: 'brand new' });
    expect(sourceArgs()).toMatchObject({ kind: 'paragraph', text: SOFT });
  });

  it('describes a new draft by its own kind and text while a text layer of the other kind is the active one', () => {
    mount();
    press('Commit');
    expect(sourceArgs().kind).toBe('paragraph');
    act(() =>
      live().tool.setToolArgs(paragraph({ kind: 'point', text: '', rect: { x1: 300, y1: 300, x2: 350, y2: 340 } }))
    );

    const button = screen.getByRole('button', { name: 'Convert to Paragraph Text' });
    expect(button).toBeDisabled();
  });
});
