import { render, screen, fireEvent } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KeyboardEventsProvider } from '../../../../hooks/useKeyboardEvents.tsx';
import { lastSavedSettings } from '../../../../tools/settings.ts';
import Text from '../Text.tsx';
import type { DocumentFrame } from '../../../../contexts/document-frame.ts';

const toolArgsSourceRevision = vi.hoisted(() => ({ value: 0 }));

const storeState = vi.hoisted(() => ({
  canvasRef: { current: null },
  color: '#000000',
  currentArgs: { current: null },
  layers: {} as Record<string, unknown>,
  activeLayerId: null as string | null,
  documentId: 'text-document',
  documentRevision: 0,
  documentFrame: undefined as DocumentFrame | undefined,
  totalSize: { width: 800, height: 600 },
}));

const toolArgs = vi.hoisted(() => ({
  toolName: 'text',
  text: 'Hello',
  angle: 0,
  fontSize: 64,
  lineHeight: 1.1,
  kind: 'point' as 'point' | 'paragraph',
  // A real `RectXYSorted`. This used to be a `Pos` (`{x, y, width, height}`), which made
  // `rect.x1` undefined, every rect `calculateNewRect` recomputed came back all-`NaN`,
  // and `expect.any(Number)` happily matched the `NaN` — so the recompute assertions in
  // this file could not fail.
  rect: { x1: 0, y1: 0, x2: 100, y2: 50 } as { x1: number; y1: number; x2: number; y2: number } | null,
  bold: false,
  italic: false,
  fontFamily: 'Arial',
  align: 'left',
  // `defaultSettings.text` carries a colour (the text seed in the tool settings), so the fixture must too:
  // the swatch renders `toolArgs.color` directly, and a missing one leaves the input valueless.
  color: '#000000',
  // The five optional character attributes, present at their defaults so a toggle test can start
  // from a known-off state. `dropOptionalStyleFields()` below removes them for the test that
  // needs them genuinely absent, which is a different document (see its comment).
  allCaps: false,
  smallCaps: false,
  underline: false,
  strikethrough: false,
  tracking: 0,
  editingLayerId: undefined as string | undefined,
  // Stored only while fixed: `resetToolArgs` removes the key otherwise.
  leading: undefined as number | undefined,
}));

const mockCreateLayerFromTool = vi.hoisted(() => vi.fn());
const mockSetToolArgs = vi.hoisted(() => vi.fn());
const mockCancelLayerPreview = vi.hoisted(() => vi.fn());
const mockReplaceLayerSource = vi.hoisted(() => vi.fn());

/**
 * `hasPendingText` is the one predicate the bar and the canvas both derive edit mode from, so the
 * case that needs them to disagree overrides the PREDICATE rather than the args. `null` is "no
 * override", which is every case but that one.
 */
const pendingTextOverride = vi.hoisted(() => ({ value: null as boolean | null }));

vi.mock('../../../../util/typeGuards.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../util/typeGuards.ts')>();
  return {
    ...actual,
    hasPendingText: (args: Parameters<typeof actual.hasPendingText>[0]) =>
      pendingTextOverride.value ?? actual.hasPendingText(args),
  };
});

const storeDispatch = vi.hoisted(() => vi.fn());

vi.mock('../../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [storeState, storeDispatch],
}));

vi.mock('../../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({
    createLayerFromTool: mockCreateLayerFromTool,
    replaceLayerSource: mockReplaceLayerSource,
    cancelLayerPreview: mockCancelLayerPreview,
  }),
}));

vi.mock('../../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    toolArgs,
    setToolArgs: mockSetToolArgs,
    getToolArgsForCommit: () => toolArgs,
    toolArgsSourceRevision: toolArgsSourceRevision.value,
  }),
}));

function resetStoreState(overrides: Partial<typeof storeState> = {}) {
  Object.assign(storeState, {
    canvasRef: { current: null },
    color: '#000000',
    currentArgs: { current: null },
    layers: {},
    activeLayerId: null,
    documentId: 'text-document',
    documentRevision: 0,
    documentFrame: undefined,
    totalSize: { width: 800, height: 600 },
    ...overrides,
  });
  storeDispatch.mockClear();
}

function resetToolArgs(overrides: Partial<typeof toolArgs> = {}) {
  Object.assign(toolArgs, {
    toolName: 'text',
    text: 'Hello',
    angle: 0,
    fontSize: 64,
    lineHeight: 1.1,
    kind: 'point',
    rect: { x1: 0, y1: 0, x2: 100, y2: 50 },
    bold: false,
    italic: false,
    fontFamily: 'Arial',
    align: 'left',
    color: '#000000',
    allCaps: false,
    smallCaps: false,
    underline: false,
    strikethrough: false,
    tracking: 0,
    editingLayerId: undefined,
    leading: undefined,
    ...overrides,
  });
  if (toolArgs.leading === undefined) delete toolArgs.leading;
}

const lastToolArgs = () => mockSetToolArgs.mock.lastCall?.[0] as { leading?: number; [key: string]: unknown };

const renderWithProvider = (ui: React.ReactElement) => render(<KeyboardEventsProvider>{ui}</KeyboardEventsProvider>);

const field = () => screen.getByRole('spinbutton', { name: 'Leading' }) as HTMLInputElement;
const type = (value: string) => fireEvent.change(field(), { target: { value } });

/**
 * The Leading field as a person uses it: tabbing through it, typing and deleting, pressing Enter and
 * leaving. Each case below is a way the field could write a fixed leading nobody asked for, or fail to
 * hand the field back to the person typing in it.
 */
describe('Text toolbar: the Leading field behaves as a field', () => {
  beforeEach(() => {
    resetStoreState();
    resetToolArgs();
    mockCreateLayerFromTool.mockReset();
    mockSetToolArgs.mockReset();
    mockCancelLayerPreview.mockReset();
    mockReplaceLayerSource.mockReset();
    pendingTextOverride.value = null;
    toolArgsSourceRevision.value = 0;
  });

  afterEach(() => {
    delete lastSavedSettings.text.leading;
  });

  it('publishes nothing when the field is tabbed through without typing', () => {
    renderWithProvider(<Text />);

    fireEvent.focus(field());
    fireEvent.blur(field());

    expect(mockSetToolArgs).not.toHaveBeenCalled();
    expect(lastSavedSettings.text).not.toHaveProperty('leading');
  });

  it('publishes nothing when a fixed field is tabbed through without typing', () => {
    resetToolArgs({ leading: 90 });
    renderWithProvider(<Text />);

    fireEvent.focus(field());
    fireEvent.blur(field());
    fireEvent.keyDown(field(), { key: 'Enter' });

    expect(mockSetToolArgs).not.toHaveBeenCalled();
  });

  it('publishes nothing when an empty field is emptied again', () => {
    renderWithProvider(<Text />);

    type('5');
    type('');
    fireEvent.blur(field());

    expect(mockSetToolArgs).not.toHaveBeenCalled();
  });

  it('publishes nothing when the typed value is the one already fixed', () => {
    resetToolArgs({ leading: 90 });
    renderWithProvider(<Text />);

    type('9');
    type('90');
    fireEvent.blur(field());

    expect(mockSetToolArgs).not.toHaveBeenCalled();
  });

  it('publishes once for Enter followed by leaving the field', () => {
    renderWithProvider(<Text />);

    type('64');
    fireEvent.keyDown(field(), { key: 'Enter' });
    fireEvent.blur(field());

    expect(mockSetToolArgs).toHaveBeenCalledTimes(1);
    expect(lastToolArgs().leading).toBe(64);
  });

  it('lets a person empty a fixed field while typing, and puts the stored value back only if they give up', () => {
    resetToolArgs({ leading: 90 });
    renderWithProvider(<Text />);

    type('');
    expect(field().value).toBe('');

    fireEvent.keyDown(field(), { key: 'Escape' });
    expect(field().value).toBe('90');
  });

  it('drops a pending entry when the 120% preset is pressed', () => {
    renderWithProvider(<Text />);

    type('40');
    fireEvent.click(screen.getByRole('button', { name: /Set line height/ }));

    expect(field().value).toBe('');
  });

  it('drops a pending entry when the document or the edited layer changes', () => {
    const { rerender } = renderWithProvider(<Text />);

    type('40');
    expect(field().value).toBe('40');
    resetStoreState({ documentId: 'another-document' });
    rerender(
      <KeyboardEventsProvider>
        <Text />
      </KeyboardEventsProvider>
    );

    expect(field().value).toBe('');
  });

  it('is a number field whose bounds are the leading range, and whose step does not reject fractions', () => {
    renderWithProvider(<Text />);

    expect(field().type).toBe('number');
    expect(field().min).toBe('0.01');
    expect(field().max).toBe('4999.99');
    expect(field().step).toBe('any');
  });

  it.each([
    ['0.01', 0.01],
    ['0.005', 0.01],
    ['4999.99', 4999.99],
    ['4999.995', 4999.99],
    ['13.37', 13.37],
  ])('publishes %s as %s at the edges of the range', (typed, published) => {
    renderWithProvider(<Text />);

    type(typed);
    fireEvent.keyDown(field(), { key: 'Enter' });

    expect(lastToolArgs().leading).toBe(published);
  });

  it('leaves the ratio, the size and the box alone when only the leading is set', () => {
    resetToolArgs({ fontSize: 40, lineHeight: 1.5 });
    renderWithProvider(<Text />);

    type('90');
    fireEvent.blur(field());

    expect(lastToolArgs()).toMatchObject({ fontSize: 40, lineHeight: 1.5, leading: 90 });
  });
});
