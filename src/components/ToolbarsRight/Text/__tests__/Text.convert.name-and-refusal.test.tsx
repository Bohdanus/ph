// What a conversion keeps and says, over the real store, history and layer writer: the layer's name, and a reason
// when a draft cannot be converted. Only the raster processor is a spy: a layer's `tmpCanvas` records the args and
// scale it was drawn from, which stands for its pixels.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore } from '../../../../contexts/StoreContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../../../../contexts/useCurrentTool.tsx';
import { useHistory } from '../../../../contexts/useHistory.ts';
import { useLayers } from '../../../../contexts/useLayer.ts';
import { KeyboardEventsProvider } from '../../../../hooks/useKeyboardEvents.tsx';
import { clearCommandStatus, useCommandStatus } from '../../../../hooks/command-status-store.ts';
import { claimDocumentGesture, resetDocumentGestures } from '../../../../hooks/document-gesture.ts';
import { documentFrameFromSize } from '../../../../contexts/document-frame.ts';
import type { Layer } from '../../../../contexts/layer-types.ts';
import type { ToolArgs } from '../../../../contexts/tool-types.ts';
import type { TextToolArgs } from '../../../../tools/text.ts';
import { toolProcessors, type ToolResult } from '../../../../tools/toolProcessors.ts';
import { RENAME_LAYER_ACTION } from '../../../../util/constants.ts';
import { makeMockCanvas } from '../../../../__tests__/canvas-mock.ts';
import Text from '../Text.tsx';

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  tool: ReturnType<typeof useCurrentTool>;
  history: ReturnType<typeof useHistory>;
  layers: ReturnType<typeof useLayers>;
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
  const layers = useLayers();
  const status = useCommandStatus();
  useLayoutEffect(() => {
    probe.current = { store, dispatch, tool, history, layers, status };
  });
  return null;
}

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);
const SOFT = 'The quick brown fox';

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
const onlyLayer = (): Layer => {
  const layers = Object.values(live().store.layers);
  expect(layers).toHaveLength(1);
  return layers[0]!;
};
const toolArgs = () => live().tool.toolArgs as TextToolArgs;
const patchLayer = (patch: Partial<Layer>) => {
  const layer = { ...onlyLayer(), ...patch } as Layer;
  act(() => live().dispatch({ type: 'BATCH_UPDATES', payload: { layers: { [layer.id]: layer } } }));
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
  resetDocumentGestures();
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: devicePixelRatio });
  vi.restoreAllMocks();
});

describe('Convert keeps the layer name and says why it refuses', () => {
  it('keeps the name a layer was given, as it keeps the layer itself', () => {
    mount();
    press('Commit');
    patchLayer({ name: 'My headline' });

    press('Convert to Point Text');

    expect(onlyLayer().name).toBe('My headline');
  });

  it('does not number a layer afresh each time it is converted', () => {
    mount();
    press('Commit');
    const name = onlyLayer().name;

    press('Convert to Point Text');
    press('Convert to Paragraph Text');

    expect(onlyLayer().name).toBe(name);
  });

  it('keeps a renamed layer its name through undo and redo of the conversion', async () => {
    mount();
    press('Commit');
    act(() => live().layers.updateLayer(onlyLayer().id, { name: 'My headline' }, RENAME_LAYER_ACTION));
    press('Convert to Point Text');

    await act(async () => void (await live().history.undo()));
    await act(async () => void (await live().history.redo()));

    expect((onlyLayer().source as { args: TextToolArgs }).args.kind).toBe('point');
    expect(onlyLayer().name).toBe('My headline');
  });

  it('keeps the name when the text of a layer is edited and committed again', () => {
    mount();
    press('Commit');
    patchLayer({ name: 'My headline' });
    const id = onlyLayer().id;
    const { args } = onlyLayer().source as { args: TextToolArgs };
    act(() => live().tool.setToolArgs({ ...args, text: 'Other words', editingLayerId: id } as ToolArgs));

    press('Commit');

    expect((onlyLayer().source as { args: TextToolArgs }).args.text).toBe('Other words');
    expect(onlyLayer().name).toBe('My headline');
  });

  it('says why a draft was not converted while a document gesture holds the writer', () => {
    mount();
    expect(claimDocumentGesture('paint-stroke', 1)).toBe(true);

    press('Convert to Point Text');

    expect(toolArgs().kind).toBe('paragraph');
    expect(live().status?.refusal.code).toBe('commit-refused');
  });
});
