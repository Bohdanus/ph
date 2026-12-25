// Convert to Point / Paragraph Text from the real Text bar, over the real store, history and `useLayers`. Only the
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
import { documentFrameFromSize } from '../../../../contexts/document-frame.ts';
import { textLayerEditTarget } from '../../../../contexts/text-layer-edit.ts';
import type { Layer } from '../../../../contexts/layer-types.ts';
import type { ToolArgs } from '../../../../contexts/tool-types.ts';
import type { TextToolArgs } from '../../../../tools/text.ts';
import { toolProcessors, type ToolResult } from '../../../../tools/toolProcessors.ts';
import { NEW_LAYER_ACTION, REPLACE_LAYER_SOURCE_ACTION } from '../../../../util/constants.ts';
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
    align: 'center',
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
      // Read by the redraws that follow Cancel, undo and redo.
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
const editLayer = () => {
  const target = textLayerEditTarget(onlyLayer(), frame)!;
  act(() =>
    live().tool.setToolArgs(target.args, {
      persistSettings: false,
      isDocumentBacked: true,
      documentBackedLayerId: target.layerId,
    })
  );
};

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
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: devicePixelRatio });
  vi.restoreAllMocks();
});

describe('Convert on a committed text layer', () => {
  it('writes one history entry that undo and redo restore: kind, box, text and pixels', async () => {
    mount();
    press('Commit');
    const before = onlyLayer();
    const beforeArgs = sourceArgs(before);
    expect(beforeArgs).toMatchObject({ kind: 'paragraph', text: SOFT });
    expect(pixels(before).scale).toBe(2);

    press('Convert to Point Text');

    expect(live().store.history).toHaveLength(2);
    expect(live().store.history[1]).toMatchObject({ actionName: REPLACE_LAYER_SOURCE_ACTION, layerId: before.id });
    const after = onlyLayer();
    const afterArgs = sourceArgs(after);
    expect(afterArgs).toMatchObject({ kind: 'point', text: BROKEN, align: 'center' });
    // The widest line is 90 px: a 100 px box about the same centre, its top where it was.
    expect(afterArgs.rect).toEqual({ x1: 8.5, y1: 0, x2: 108.5, y2: 70 });
    // The raster keeps its place, size and scale, so the unmoved lines are the same pixels.
    expect(after.pos).toEqual(before.pos);
    expect(pixels(after).scale).toBe(2);
    expect(pixels(after).drawnFrom).toBe(after.source && (after.source as { args: unknown }).args);
    expect(screen.getByRole('button', { name: 'Convert to Paragraph Text' })).toBeEnabled();

    await act(async () => void (await live().history.undo()));
    expect(sourceArgs()).toEqual(beforeArgs);
    expect(onlyLayer().pos).toEqual(before.pos);
    expect(pixels().drawnFrom).toEqual(beforeArgs);

    await act(async () => void (await live().history.redo()));
    expect(sourceArgs()).toEqual(afterArgs);
    expect(pixels().drawnFrom).toEqual(afterArgs);
    expect(pixels().scale).toBe(2);
  });

  it('converts point text to a paragraph box of the same bounds', () => {
    mount(paragraph({ kind: 'point', text: BROKEN, rect: { x1: 100, y1: 100, x2: 200, y2: 170 } }));
    press('Commit');
    const before = onlyLayer();

    press('Convert to Paragraph Text');

    expect(live().store.history).toHaveLength(2);
    expect(sourceArgs()).toMatchObject({ kind: 'paragraph', text: BROKEN });
    for (const edge of ['x1', 'y1', 'x2', 'y2'] as const)
      expect(sourceArgs().rect![edge]).toBeCloseTo(sourceArgs(before).rect![edge], 4);
  });

  it.each([
    ['locked', { locked: true }, 'locked'],
    [
      'filtered',
      { operations: [{ id: 'f', kind: 'filter', enabled: true, args: { toolName: 'blur', blur: 4 } }] },
      'filtered-text',
    ],
  ])('refuses a %s layer with a reason and writes nothing', (_name, state, code) => {
    mount();
    press('Commit');
    const layer = { ...onlyLayer(), ...state } as Layer;
    act(() => live().dispatch({ type: 'BATCH_UPDATES', payload: { layers: { [layer.id]: layer } } }));
    const history = live().store.history;

    press('Convert to Point Text');

    expect(live().status?.refusal.code).toBe(code);
    expect(live().store.history).toBe(history);
    expect(sourceArgs()).toMatchObject({ kind: 'paragraph', text: SOFT });
  });

  it('refuses a box that hides text, with a reason, and writes nothing', () => {
    mount(paragraph({ text: 'a incomprehensibility b' }));
    press('Commit');
    const history = live().store.history;

    press('Convert to Point Text');

    expect(live().status?.refusal.code).toBe('text-overflow');
    expect(live().status?.refusal.message).toMatch(/overflows/);
    expect(live().store.history).toBe(history);
    expect(sourceArgs().kind).toBe('paragraph');
  });
});

describe('Convert on an open draft', () => {
  it('writes no history until the normal commit, which makes one entry of the converted text', () => {
    mount();

    press('Convert to Point Text');

    expect(live().store.history).toHaveLength(0);
    expect(toolArgs()).toMatchObject({ kind: 'point', text: BROKEN });
    expect(screen.getByRole('button', { name: 'Convert to Paragraph Text' })).toBeEnabled();

    press('Commit');
    expect(live().store.history).toHaveLength(1);
    expect(live().store.history[0]).toMatchObject({ actionName: NEW_LAYER_ACTION });
    expect(sourceArgs()).toMatchObject({ kind: 'point', text: BROKEN });
  });

  it('leaves the edited layer as it was when cancelled', () => {
    mount();
    press('Commit');
    const layer = onlyLayer();
    editLayer();

    press('Convert to Point Text');
    expect(toolArgs()).toMatchObject({ kind: 'point', text: BROKEN, editingLayerId: layer.id });
    press('Cancel');

    expect(live().store.history).toHaveLength(1);
    expect(onlyLayer()).toBe(layer);
    expect(sourceArgs()).toMatchObject({ kind: 'paragraph', text: SOFT });
  });

  it('refuses to convert an edit of a layer that has been locked since it was opened', () => {
    mount();
    press('Commit');
    editLayer();
    const layer = { ...onlyLayer(), locked: true };
    act(() => live().dispatch({ type: 'BATCH_UPDATES', payload: { layers: { [layer.id]: layer } } }));

    press('Convert to Point Text');

    expect(live().status?.refusal.code).toBe('locked');
    expect(toolArgs()).toMatchObject({ kind: 'paragraph', text: SOFT });
  });

  it('offers nothing to convert without a draft or a text layer, and is off for an emptied draft', () => {
    mount(paragraph({ text: '', rect: null }));
    expect(convertButton()).toBeNull();

    act(() => live().tool.setToolArgs(paragraph({ text: '' })));
    expect(convertButton()).toBeDisabled();
  });
});
