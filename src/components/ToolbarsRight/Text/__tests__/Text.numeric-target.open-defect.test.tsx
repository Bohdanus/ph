import { act, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore } from '../../../../contexts/StoreContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../../../../contexts/useCurrentTool.tsx';
import { KeyboardEventsProvider } from '../../../../hooks/useKeyboardEvents.tsx';
import { documentFrameFromSize } from '../../../../contexts/document-frame.ts';
import type { ToolArgs } from '../../../../contexts/tool-types.ts';
import type { TextToolArgs } from '../../../../tools/text.ts';
import * as settings from '../../../../util/settings.ts';
import { makeMockCanvas } from '../../../../__tests__/canvas-mock.ts';
import Text from '../Text.tsx';

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  tool: ReturnType<typeof useCurrentTool>;
};
const probe: { current: Probe | null } = { current: null };
function live(): Probe {
  if (!probe.current) throw new Error('probe not mounted');
  return probe.current;
}
function Probe() {
  const [store, dispatch] = useStore();
  const tool = useCurrentTool();
  useLayoutEffect(() => {
    probe.current = { store, dispatch, tool };
  });
  return null;
}

function draft(layerId: string, fontSize = 20, leading = 18): ToolArgs {
  return {
    toolName: 'text',
    kind: 'point',
    text: layerId,
    editingLayerId: layerId,
    angle: 0,
    fontSize,
    leading,
    lineHeight: 1.5,
    rect: { x1: 100, y1: 100, x2: 160, y2: 180 },
    bold: false,
    italic: false,
    fontFamily: 'Arial',
    color: '#000000',
    align: 'left',
  } as ToolArgs;
}

function mount() {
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
      makeMockCanvas(800, 600, {
        measureText: (value: string) =>
          ({ width: value.length * 10, fontBoundingBoxAscent: 16, fontBoundingBoxDescent: 4 }) as TextMetrics,
      }),
      { getAttribute: () => null, dataset: {} }
    );
    live().dispatch({
      type: 'BATCH_UPDATES',
      payload: {
        layers: {},
        activeLayerId: null,
        totalSize: { width: 800, height: 600 },
        documentFrame: documentFrameFromSize({ width: 800, height: 600 }),
        hasImage: true,
      },
    });
  });
  act(() => live().dispatch({ type: 'SET_TOOL_NAME', payload: 'text' }));
  act(() => live().tool.setToolArgs(draft('A')));
}

afterEach(() => {
  probe.current = null;
  vi.restoreAllMocks();
});

describe('numeric Text drafts across unpublished target changes', () => {
  it('publishes a same-target size once', () => {
    mount();
    const save = vi.spyOn(settings, 'saveTextToolPreferences');
    const size = screen.getByRole('spinbutton', { name: /Font Size/ });
    fireEvent.change(size, { target: { value: '64' } });
    fireEvent.blur(size);
    expect((live().tool.getToolArgsForCommit('text') as TextToolArgs).fontSize).toBe(64);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it.fails.each([
    ['Font Size', '64', 'fontSize', 29, 'blur'],
    ['Font Size', '64', 'fontSize', 29, 'Enter'],
    ['Leading', '48', 'leading', 17, 'blur'],
    ['Leading', '48', 'leading', 17, 'Enter'],
  ] as const)(
    'does not publish stale %s on a new live target (%s, %s, %s, %s)',
    (label, value, field, expected, trigger) => {
      mount();
      const save = vi.spyOn(settings, 'saveTextToolPreferences');
      const input = screen.getByRole('spinbutton', { name: new RegExp(label) });
      fireEvent.change(input, { target: { value } });
      act(() => {
        // The provider updates its imperative commit reader before React renders the new toolbar.
        live().tool.setToolArgs(draft('B', 29, 17), { persistSettings: false });
        if (trigger === 'blur') fireEvent.blur(input);
        else fireEvent.keyDown(input, { key: 'Enter' });
      });
      const current = live().tool.getToolArgsForCommit('text') as TextToolArgs;
      expect(current.editingLayerId).toBe('B');
      expect(current[field]).toBe(expected);
      expect(save).not.toHaveBeenCalled();
    }
  );
});
