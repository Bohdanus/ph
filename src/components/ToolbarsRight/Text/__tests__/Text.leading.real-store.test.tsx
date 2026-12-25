// The Leading field through the real Text bar, store, history and `useLayers`. Only the raster processor is a spy:
// a layer's `tmpCanvas` records the args it was drawn from, which stands for its pixels.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore } from '../../../../contexts/StoreContext.tsx';
import { lastSavedSettings } from '../../../../tools/settings.ts';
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

const draft = (overrides: Partial<TextToolArgs> = {}): ToolArgs =>
  ({
    toolName: 'text',
    kind: 'point',
    text: 'one\ntwo\nthree',
    angle: 0,
    fontSize: 20,
    lineHeight: 1.5,
    rect: { x1: 100, y1: 100, x2: 160, y2: 180 },
    bold: false,
    italic: false,
    fontFamily: 'Arial',
    color: '#000000',
    align: 'left',
    ...overrides,
  }) as ToolArgs;

function mount(initial: ToolArgs = draft()) {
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
  act(() => live().tool.setToolArgs(initial));
}

const press = (name: string) => act(() => void fireEvent.click(screen.getByRole('button', { name })));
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

const field = () => screen.getByRole('spinbutton', { name: 'Leading' }) as HTMLInputElement;
const enter = (value: string) => {
  fireEvent.change(field(), { target: { value } });
  fireEvent.keyDown(field(), { key: 'Enter' });
};

beforeEach(() => {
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
  delete lastSavedSettings.text.leading;
  vi.restoreAllMocks();
});

describe('a fixed leading through the real bar, store and history', () => {
  it('commits as one history entry and is stored on the layer and in the pixels it was drawn from', () => {
    mount();
    enter('90');
    expect(toolArgs().leading).toBe(90);
    expect(live().store.history).toHaveLength(0);

    press('Commit');

    expect(live().store.history).toHaveLength(1);
    expect(live().store.history[0]).toMatchObject({ actionName: NEW_LAYER_ACTION });
    expect(sourceArgs().leading).toBe(90);
    expect(pixels().drawnFrom.leading).toBe(90);
  });

  it('leaves no key behind on a layer that never had one', () => {
    mount();
    press('Commit');

    expect(sourceArgs()).not.toHaveProperty('leading');
    expect(pixels().drawnFrom).not.toHaveProperty('leading');
  });

  it('clears on an edited layer as one history entry with no key left, and undo and redo restore each state', async () => {
    mount();
    enter('90');
    press('Commit');
    const before = sourceArgs();
    editLayer();
    expect(field().value).toBe('90');

    fireEvent.change(field(), { target: { value: '' } });
    fireEvent.blur(field());
    expect(toolArgs()).not.toHaveProperty('leading');
    press('Commit');

    expect(live().store.history).toHaveLength(2);
    expect(live().store.history[1]).toMatchObject({ actionName: REPLACE_LAYER_SOURCE_ACTION });
    expect(sourceArgs()).not.toHaveProperty('leading');
    expect(pixels().drawnFrom).not.toHaveProperty('leading');

    await act(async () => void (await live().history.undo()));
    expect(sourceArgs()).toEqual(before);
    expect(sourceArgs().leading).toBe(90);

    await act(async () => void (await live().history.redo()));
    expect(sourceArgs()).not.toHaveProperty('leading');
  });

  it('sets on an edited layer without touching its size, ratio or text, and the next draft starts from the saved value', () => {
    mount(draft({ fontSize: 20, lineHeight: 1.5 }));
    press('Commit');
    editLayer();

    enter('55');
    press('Commit');

    expect(live().store.history).toHaveLength(2);
    expect(sourceArgs()).toMatchObject({ fontSize: 20, lineHeight: 1.5, leading: 55, text: 'one\ntwo\nthree' });
    expect(lastSavedSettings.text.leading).toBe(55);
  });

  it('changes only the next layer when the field is used with no layer open for editing', () => {
    mount();
    enter('90');
    press('Commit');
    const committed = sourceArgs();
    const history = live().store.history;

    enter('77');

    expect(sourceArgs()).toEqual(committed);
    expect(sourceArgs().leading).toBe(90);
    expect(live().store.history).toBe(history);
    expect(toolArgs().leading).toBe(77);
    expect(lastSavedSettings.text.leading).toBe(77);
  });

  it('keeps the leading when the size is changed on the edited layer', () => {
    mount();
    enter('90');
    press('Commit');
    editLayer();

    const sizeField = screen.getByRole('spinbutton', { name: /Font Size/ });
    fireEvent.change(sizeField, { target: { value: '30' } });
    fireEvent.keyDown(sizeField, { key: 'Enter' });
    press('Commit');

    expect(sourceArgs()).toMatchObject({ fontSize: 30, leading: 90 });
  });
});
