/**
 * A Text draft is frozen while a semantic command holds the page (PEWORK-1672, PEMSG-11342): the command reads the draft once,
 * through its own flush, so what the user types, pastes, composes or styles after it was asked for must not become that draft.
 * Mounted: real Store, real current-tool refs, the real Text options bar and the real overlay. The command is in each of its three
 * states: waiting behind an optional holder, holding the page, or released and still draining a child.
 *
 * A frozen control or key changes nothing, measures nothing, and says so once through the page's notice. After the command the same
 * input works as it did.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { documentFrameFromSize } from '../../../../contexts/document-frame.ts';
import {
  beginHeavyResource,
  openPhysicalScope,
  resetOpenPhysicalScopeForTests,
  type RefusalReason,
} from '../../../../contexts/open-physical-scope.ts';
import { StoreProvider, useStore } from '../../../../contexts/StoreContext.tsx';
import type { ToolArgs } from '../../../../contexts/tool-types.ts';
import { CurrentToolProvider, useCurrentTool } from '../../../../contexts/useCurrentTool.tsx';
import { clearCommandStatus } from '../../../../hooks/command-status-store.ts';
import { claimDocumentGesture, resetDocumentGestures } from '../../../../hooks/document-gesture.ts';
import { KeyboardEventsProvider } from '../../../../hooks/useKeyboardEvents.tsx';
import { toolProcessors, type ToolResult } from '../../../../tools/toolProcessors.ts';
import { calculateNewRect } from '../../../../util/rect.ts';
import { TextEditOverlay } from '../../../Main/TextEditOverlay.tsx';
import Text from '../Text.tsx';

vi.mock('../../../../util/rect.ts', async () => {
  const actual = await vi.importActual<typeof import('../../../../util/rect.ts')>('../../../../util/rect.ts');
  return { ...actual, calculateNewRect: vi.fn(actual.calculateNewRect) };
});

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  tool: ReturnType<typeof useCurrentTool>;
};
const probe: { current: Probe | null } = { current: null };
const live = (): Probe => {
  if (!probe.current) throw new Error('probe not mounted');
  return probe.current;
};

function Probe() {
  const [store, dispatch] = useStore();
  const tool = useCurrentTool();
  useLayoutEffect(() => {
    probe.current = { store, dispatch, tool };
  });
  return null;
}

const size = { width: 800, height: 600 };
const draft = (): ToolArgs =>
  ({
    toolName: 'text',
    text: 'Hello',
    angle: 0,
    fontSize: 64,
    lineHeight: 1.1,
    rect: { x1: 0, y1: 0, x2: 100, y2: 50 },
    bold: false,
    italic: false,
    fontFamily: 'Arial',
    color: '#000000',
    align: 'left',
  }) as ToolArgs;

function mount() {
  render(
    <StoreProvider>
      <CurrentToolProvider>
        <KeyboardEventsProvider>
          <Probe />
          <Text />
          <TextEditOverlay />
        </KeyboardEventsProvider>
      </CurrentToolProvider>
    </StoreProvider>
  );
  act(() => {
    // No measuring canvas: the mock 2D context has no getTransform, and calculateNewRect then keeps the draft's own rect.
    live().store.canvasRef.current = null;
    live().store.toolOverlayRef.current = document.createElement('canvas');
    live().dispatch({
      type: 'BATCH_UPDATES',
      payload: {
        layers: {},
        activeLayerId: null,
        totalSize: { ...size },
        documentFrame: documentFrameFromSize(size),
        hasImage: true,
      },
    });
  });
  act(() => live().dispatch({ type: 'SET_TOOL_NAME', payload: 'text' }));
  act(() => live().tool.setToolArgs(draft()));
  // Layout is not the subject, and the first measure of the open draft is not the one that is counted.
  vi.mocked(calculateNewRect).mockClear();
}

const host = () => screen.getByTestId('text-edit-overlay') as HTMLDivElement;
const accepted = () => live().tool.getToolArgsForCommit('text');
const shown = () => live().tool.toolArgs;

function listen() {
  const told: Array<RefusalReason | undefined> = [];
  const stop = openPhysicalScope().watchRefusals({}, (reason) => told.push(reason));
  return { told, stop };
}

type Phase = 'waiting behind an optional holder' | 'holding the page' | 'draining a child after it was released';

/** Puts the page into the phase, and answers what ends it. */
function enter(phase: Phase) {
  const scope = openPhysicalScope();
  const earlier =
    phase === 'waiting behind an optional holder'
      ? scope.holdHeavy('background presentation', { optional: true })
      : null;
  const taken = scope.holdOperation('undo');
  if (!('held' in taken)) throw new Error(`the operation was refused: ${taken.refused}`);
  const operation = taken.held;
  if (phase === 'draining a child after it was released') {
    const child = beginHeavyResource(operation.owner);
    if (!child) throw new Error('the child was not attached');
    child.start();
    operation.release();
    return () => child.finish();
  }
  return () => {
    operation.release();
    earlier?.();
  };
}

/** What the browser puts in the element before it asks the page, as a key press does. */
const beforeInput = (init: InputEventInit & { cancelable?: boolean } = {}) => {
  const event = new InputEvent('beforeinput', {
    bubbles: true,
    cancelable: true,
    inputType: 'insertText',
    data: 'X',
    ...init,
  });
  act(() => void host().dispatchEvent(event));
  return event;
};

const richPaste = () => {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', {
    value: { types: ['text/plain'], getData: () => 'pasted' },
  });
  act(() => void host().dispatchEvent(event));
  return event;
};

const key = (init: KeyboardEventInit) => {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => void host().dispatchEvent(event));
  return event;
};

beforeEach(() => {
  // jsdom has no measuring context: the draft keeps the box it has, which is all these tests need of the measurement.
  vi.mocked(calculateNewRect).mockReset();
  vi.mocked(calculateNewRect).mockImplementation((args) => (args as { rect: null }).rect ?? null);
  vi.spyOn(toolProcessors.text, 'imageProcessor').mockReturnValue(
    () => [new OffscreenCanvas(100, 50)] as unknown as ToolResult
  );
});

afterEach(() => {
  resetDocumentGestures();
  clearCommandStatus();
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
});

describe.each([
  'waiting behind an optional holder',
  'holding the page',
  'draining a child after it was released',
] as const)('a Text draft while a command is %s', (phase) => {
  it('takes no typing: the browser is told no before it changes the element, nothing is measured or published, and the user is told once', () => {
    mount();
    const before = { accepted: accepted(), shown: shown() };
    const end = enter(phase);
    const { told, stop } = listen();

    const event = beforeInput();

    expect(event.defaultPrevented, 'the input was cancelled').toBe(true);
    expect(calculateNewRect).not.toHaveBeenCalled();
    expect(accepted(), 'the draft the command will flush is the one it had').toBe(before.accepted);
    expect(shown()).toBe(before.shown);
    expect(host().textContent).toBe('Hello');
    expect(told).toHaveLength(1);
    stop();
    end();
  });

  it('puts the draft back when the browser applied the input anyway, and queues nothing', () => {
    mount();
    const before = { accepted: accepted(), shown: shown() };
    const end = enter(phase);

    // A composition's updates cannot be cancelled: the candidate is in the element when the page is asked.
    beforeInput({ cancelable: false, inputType: 'insertCompositionText', data: '字' });
    host().textContent = 'Hello字';
    fireEvent.input(host(), { inputType: 'insertCompositionText', isComposing: true });
    expect(host().textContent, 'a candidate is the browser\u2019s until the composition ends').toBe('Hello字');
    fireEvent.compositionEnd(host());

    expect(host().textContent).toBe('Hello');
    expect(calculateNewRect).not.toHaveBeenCalled();
    expect(accepted()).toBe(before.accepted);
    expect(shown()).toBe(before.shown);

    host().textContent = 'HelloX';
    fireEvent.input(host(), { inputType: 'insertText', data: 'X' });

    expect(host().textContent).toBe('Hello');
    expect(calculateNewRect).not.toHaveBeenCalled();
    expect(accepted()).toBe(before.accepted);
    end();
    expect(accepted(), 'what was typed meanwhile is not replayed when the command is over').toBe(before.accepted);
    expect(host().textContent).toBe('Hello');
  });

  it.each([
    ['its beforeinput', true, false],
    ['its input', false, true],
    ['both', true, true],
  ] as const)(
    'discards, whole, a composition whose update was refused at %s and that finishes after the command, and takes the next one',
    (_where, asked, told) => {
      mount();
      const before = { accepted: accepted(), shown: shown() };
      fireEvent.compositionStart(host());
      const end = enter(phase);

      // The candidate the command refused, in the element as the browser left it. Browsers differ in which of the two events they send.
      if (asked) beforeInput({ cancelable: false, inputType: 'insertCompositionText', data: 'ka' });
      host().textContent = 'Helloka';
      if (told) fireEvent.input(host(), { inputType: 'insertCompositionText', isComposing: true });
      end();
      // Chrome finishes it with the page free: the last input still composing, then the end.
      host().textContent = 'Helloか';
      fireEvent.input(host(), { inputType: 'insertCompositionText', isComposing: true });
      fireEvent.compositionEnd(host());

      expect(host().textContent, 'the refused candidate came back').toBe('Hello');
      expect(accepted()).toBe(before.accepted);
      expect(shown()).toBe(before.shown);
      expect(calculateNewRect).not.toHaveBeenCalled();

      // Nothing of the refusal is carried into the next composition, whether or not the browser announces its start.
      host().textContent = 'Helloき';
      fireEvent.input(host(), { inputType: 'insertCompositionText', isComposing: true });
      fireEvent.compositionEnd(host());
      expect((accepted() as { text?: string } | undefined)?.text).toBe('Helloき');
    }
  );

  it('starts a composition clean when the refused one never ended', () => {
    mount();
    fireEvent.compositionStart(host());
    const end = enter(phase);
    beforeInput({ cancelable: false, inputType: 'insertCompositionText', data: 'ka' });
    end();

    fireEvent.compositionStart(host());
    host().textContent = 'Helloき';
    fireEvent.input(host(), { inputType: 'insertCompositionText', isComposing: true });
    fireEvent.compositionEnd(host());

    expect((accepted() as { text?: string } | undefined)?.text).toBe('Helloき');
  });

  it.each(['historyUndo', 'historyRedo'] as const)(
    'takes no browser %s either: it is cancelled before the element changes, and put back when the browser applied it anyway',
    (inputType) => {
      mount();
      const before = { accepted: accepted(), shown: shown() };
      const end = enter(phase);
      const { told, stop } = listen();

      const event = beforeInput({ inputType, data: null });
      expect(event.defaultPrevented, 'the native history input was cancelled').toBe(true);
      expect(host().textContent).toBe('Hello');
      expect(told).toHaveLength(1);

      beforeInput({ inputType, data: null, cancelable: false });
      host().textContent = 'Hell';
      fireEvent.input(host(), { inputType });
      expect(host().textContent).toBe('Hello');
      expect(accepted()).toBe(before.accepted);
      expect(shown()).toBe(before.shown);
      expect(calculateNewRect).not.toHaveBeenCalled();
      stop();
      end();
    }
  );

  it('takes no paste', () => {
    mount();
    const before = accepted();
    const end = enter(phase);
    const { told, stop } = listen();

    const event = richPaste();

    expect(event.defaultPrevented).toBe(true);
    expect(host().textContent).toBe('Hello');
    expect(calculateNewRect).not.toHaveBeenCalled();
    expect(accepted()).toBe(before);
    expect(told).toHaveLength(1);
    stop();
    end();
  });

  it.each([
    ['Enter, which breaks the line', { key: 'Enter', code: 'Enter' }],
    ['Enter on the keypad, which commits', { key: 'Enter', code: 'NumpadEnter' }],
    ['Ctrl+Enter, which commits', { key: 'Enter', code: 'Enter', ctrlKey: true }],
    ['Escape, which commits', { key: 'Escape', code: 'Escape' }],
  ])('takes no %s: no break is made, nothing is committed, and the user is told once', (_name, init) => {
    mount();
    const before = { accepted: accepted(), shown: shown() };
    const flushed = vi.spyOn(toolProcessors.text, 'imageProcessor');
    flushed.mockClear();
    const end = enter(phase);
    const { told, stop } = listen();

    const event = key(init);

    expect(event.defaultPrevented).toBe(true);
    expect(host().textContent).toBe('Hello');
    expect(calculateNewRect).not.toHaveBeenCalled();
    expect(flushed, 'no layer was built').not.toHaveBeenCalled();
    expect(Object.keys(live().store.layers)).toHaveLength(0);
    expect(accepted()).toBe(before.accepted);
    expect(shown()).toBe(before.shown);
    expect(told).toHaveLength(1);
    stop();
    end();
  });

  it('takes no change of style, no discard and no commit from the options bar, writes no preference for it, and says so once each', () => {
    mount();
    const before = { accepted: accepted(), shown: shown() };
    const preferences = vi.spyOn(Storage.prototype, 'setItem');
    preferences.mockClear();
    const end = enter(phase);
    const { told, stop } = listen();

    const controls: Array<() => void> = [
      () => fireEvent.click(screen.getByRole('button', { name: 'Underline' })),
      () => fireEvent.click(screen.getByRole('button', { name: 'Strikethrough' })),
      () => fireEvent.click(screen.getByRole('button', { name: 'Bold' })),
      () => fireEvent.change(screen.getByTestId('tracking-slider'), { target: { value: '40' } }),
      () => fireEvent.change(screen.getByTestId('line-height-slider'), { target: { value: '1.8' } }),
      () => fireEvent.change(document.querySelector('input[type="color"]')!, { target: { value: '#ff0000' } }),
      () => fireEvent.click(screen.getByRole('button', { name: /^Convert to/ })),
      () => fireEvent.click(screen.getByRole('button', { name: 'Commit' })),
      () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' })),
    ];
    for (const press of controls) {
      const toldBefore = told.length;
      act(press);
      expect(told.length, 'each refusal is said once').toBe(toldBefore + 1);
    }

    // Picking a font is two writes, the draft and then the preference for the next one: both are refused, and said.
    const toldBeforeFont = told.length;
    act(() => void fireEvent.click(screen.getByLabelText('Font')));
    act(() => void fireEvent.click(screen.getByRole('option', { name: 'Impact' })));
    expect(told.length - toldBeforeFont).toBe(2);

    expect(accepted(), 'the draft the command will flush is the one it had').toBe(before.accepted);
    expect(shown()).toBe(before.shown);
    expect(Object.keys(live().store.layers)).toHaveLength(0);
    expect(calculateNewRect).not.toHaveBeenCalled();
    expect(preferences, 'no preference was written for a change that was refused').not.toHaveBeenCalled();
    stop();
    end();
  });
});

describe('a Text draft once the command is over', () => {
  it('takes typing, paste, the keys and the options bar again', () => {
    mount();
    const end = enter('holding the page');
    expect(beforeInput().defaultPrevented).toBe(true);
    end();
    const { told, stop } = listen();

    expect(beforeInput().defaultPrevented, 'typing is not cancelled').toBe(false);
    host().textContent = 'HelloX';
    fireEvent.input(host(), { inputType: 'insertText', data: 'X' });
    expect((accepted() as { text?: string }).text).toBe('HelloX');

    act(() => void richPaste());
    expect((accepted() as { text?: string }).text, 'pasted at the caret').toMatch(/^(pasted)?HelloX(pasted)?$/);
    expect((accepted() as { text?: string }).text).toContain('pasted');

    const before = accepted();
    fireEvent.click(screen.getByRole('button', { name: 'Underline' }));
    expect(accepted()).not.toBe(before);
    expect((accepted() as { underline?: boolean }).underline).toBe(true);
    expect(told).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Commit' }));
    expect(Object.keys(live().store.layers)).toHaveLength(1);
    stop();
  });

  it('is not frozen when only the options bar is touched and no draft is open: a control then sets what the next draft starts from', () => {
    mount();
    act(() => live().tool.setToolArgs({ ...draft(), text: '', rect: null } as ToolArgs));
    const end = enter('holding the page');
    const { told, stop } = listen();

    fireEvent.click(screen.getByRole('button', { name: 'Underline' }));

    expect((live().tool.toolArgs as { underline?: boolean }).underline, 'a preference for the next draft').toBe(true);
    expect(told).toHaveLength(0);
    stop();
    end();
  });
});

describe('a Text draft while a real drag holds the document', () => {
  // The page's Undo and Redo are refused during a gesture and the key falls through to the browser, whose own undo would rewrite the
  // element behind the draft's back, with no History row: the typing would be lost.
  const nativeHistory = (inputType: 'historyUndo' | 'historyRedo', cancelable = true) =>
    beforeInput({ inputType, data: null, cancelable });

  it.each(['historyUndo', 'historyRedo'] as const)(
    'refuses the browser\u2019s own %s, before it changes the element',
    (inputType) => {
      mount();
      const before = { accepted: accepted(), shown: shown() };
      expect(claimDocumentGesture('text-box', 1)).toBe(true);

      const event = nativeHistory(inputType);

      expect(event.defaultPrevented, 'the native undo was cancelled').toBe(true);
      expect(host().textContent).toBe('Hello');
      expect(accepted()).toBe(before.accepted);
      expect(shown()).toBe(before.shown);
      expect(calculateNewRect).not.toHaveBeenCalled();
    }
  );

  it.each(['historyUndo', 'historyRedo'] as const)(
    'puts the draft back when the browser applied its %s anyway',
    (inputType) => {
      mount();
      const before = accepted();
      expect(claimDocumentGesture('text-box', 1)).toBe(true);

      nativeHistory(inputType, false);
      host().textContent = 'Hell';
      fireEvent.input(host(), { inputType });

      expect(host().textContent).toBe('Hello');
      expect(accepted()).toBe(before);
      expect(calculateNewRect).not.toHaveBeenCalled();
    }
  );

  it('refuses it as well while a command holds the page, and says so once', () => {
    mount();
    const before = accepted();
    const end = enter('holding the page');
    const { told, stop } = listen();

    expect(nativeHistory('historyUndo').defaultPrevented).toBe(true);
    expect(host().textContent).toBe('Hello');
    expect(accepted()).toBe(before);
    expect(told).toHaveLength(1);
    stop();
    end();
  });

  it('does not take a refused browser undo for a refused composition: what is composed during the drag is kept', () => {
    mount();
    expect(claimDocumentGesture('text-box', 1)).toBe(true);
    fireEvent.compositionStart(host());
    expect(beforeInput({ inputType: 'historyUndo', data: null, isComposing: true }).defaultPrevented).toBe(true);
    host().textContent = 'Helloか';
    fireEvent.input(host(), { inputType: 'insertCompositionText', isComposing: true });
    fireEvent.compositionEnd(host());
    expect((accepted() as { text?: string }).text).toBe('Helloか');
  });

  it('leaves the rest alone: typing is not refused by the drag, and the browser\u2019s undo is its own once the drag is over', () => {
    mount();
    expect(claimDocumentGesture('text-box', 1)).toBe(true);
    expect(beforeInput().defaultPrevented, 'typing during a drag is not this change').toBe(false);
    resetDocumentGestures();

    expect(nativeHistory('historyUndo').defaultPrevented, 'no drag, nothing to refuse').toBe(false);
    host().textContent = 'Hell';
    fireEvent.input(host(), { inputType: 'historyUndo' });
    expect((accepted() as { text?: string }).text, 'an ordinary native undo is adopted as before').toBe('Hell');
  });
});
