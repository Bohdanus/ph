/**
 * PEWORK-2294: a toolbar's Copy or Paste that fails stops at the button, with one diagnostic and one attempt.
 *
 * React ignores what a click handler returns, so before this a thrown Copy or a rejected Paste reached the page as an
 * unhandled error. The seven selection toolbars are mounted over stubbed clipboard commands; the commands themselves
 * are not exercised here.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import type { ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Selection } from '../../../contexts/general-types.ts';
import EllipticalSelection from '../EllipticalSelection/EllipticalSelection.tsx';
import FeatherMagneticLasso from '../Lasso/FeatherMagneticLasso.tsx';
import FreehandLasso from '../Lasso/FreehandLasso.tsx';
import MagicWand from '../MagicWand/MagicWand.tsx';
import QuickSelection from '../QuickSelection/QuickSelection.tsx';
import RectangularSelection from '../RectangularSelection/RectangularSelection.tsx';
import SingleRowColumnMarquee from '../SingleRowColumnMarquee/SingleRowColumnMarquee.tsx';

const clipboard = vi.hoisted(() => ({ copy: vi.fn(), paste: vi.fn() }));

const SELECTION = vi.hoisted((): Selection => ({
  id: 'selection-1',
  geometry: 'rectangle',
  sourceTool: 'rectangular-selection',
  lifecycle: 'committed',
  isActive: true,
  pos: { x: 2, y: 2, width: 6, height: 6 },
  points: [
    [
      { x: 2, y: 2 },
      { x: 8, y: 2 },
      { x: 8, y: 8 },
      { x: 2, y: 8 },
    ],
  ],
}));

vi.mock('../../../contexts/useSelectionClipboard.ts', () => ({
  useSelectionClipboard: () => ({
    activeSelection: SELECTION,
    hasActiveSelection: true,
    hasSelectionClipboard: true,
    copyActiveSelection: clipboard.copy,
    pasteSelectionClipboard: clipboard.paste,
  }),
}));
vi.mock('../../../contexts/useSelectionHistory.ts', () => ({
  useSelectionHistory: () => ({ clearSelections: vi.fn() }),
}));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    getToolArgs: () => ({ mode: 'new', tolerance: 28, smoothing: 1.5, featherRadius: 0, antiAlias: true }),
    patchToolArgs: vi.fn(),
  }),
}));
vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    { toolName: 'single-row-marquee', selections: [SELECTION], activeSelectionId: SELECTION.id },
    vi.fn(),
  ],
}));

const TOOLBARS: [string, ComponentType][] = [
  ['rectangular', RectangularSelection],
  ['single row', SingleRowColumnMarquee],
  ['quick', QuickSelection],
  ['elliptical', EllipticalSelection],
  ['magic wand', MagicWand],
  ['freehand lasso', FreehandLasso],
  ['magnetic lasso', FeatherMagneticLasso],
];
/** The other three already caught their own Copy failures. */
const GUARDED_COPY = TOOLBARS.slice(0, 4);

const button = (name: RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });
const settle = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

let diagnostics: ReturnType<typeof vi.spyOn>;
const uncaught: unknown[] = [];
const onError = (event: ErrorEvent) => {
  uncaught.push(event.error);
  event.preventDefault();
};

/** A rejection nobody handled. Vitest would fail the run for one as well; this names the test it came from. */
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => {
  unhandled.push(reason);
};

beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
  clipboard.copy.mockReset().mockReturnValue(true);
  clipboard.paste.mockReset().mockResolvedValue(true);
  diagnostics = vi.spyOn(console, 'error').mockImplementation(() => {});
  uncaught.length = 0;
  window.addEventListener('error', onError);
});
afterEach(() => {
  process.off('unhandledRejection', onUnhandled);
  window.removeEventListener('error', onError);
  diagnostics.mockRestore();
});

describe.each(GUARDED_COPY)('Copy in the %s selection toolbar', (_name, Toolbar) => {
  it('reports a thrown Copy once and stays usable', () => {
    const failure = new Error('copy failed');
    clipboard.copy.mockImplementationOnce(() => {
      throw failure;
    });
    render(<Toolbar />);

    fireEvent.click(button(/^copy/i));

    expect(uncaught).toEqual([]);
    expect(diagnostics).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^Failed to copy/), failure);
    expect(clipboard.copy).toHaveBeenCalledTimes(1);
    fireEvent.click(button(/^copy/i));
    expect(clipboard.copy).toHaveBeenCalledTimes(2);
    expect(diagnostics).toHaveBeenCalledTimes(1);
  });

  it('still reports a refused Copy, and says nothing of one that worked', () => {
    clipboard.copy.mockReturnValueOnce(false);
    render(<Toolbar />);

    fireEvent.click(button(/^copy/i));
    expect(diagnostics).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^Failed to copy/));
    fireEvent.click(button(/^copy/i));
    expect(diagnostics).toHaveBeenCalledTimes(1);
  });
});

describe.each(TOOLBARS)('Paste in the %s selection toolbar', (_name, Toolbar) => {
  it.each([
    ['rejects', () => Promise.reject(new Error('paste failed'))],
    [
      'throws',
      () => {
        throw new Error('paste failed');
      },
    ],
  ])('reports a Paste that %s once, without a retry', async (_how, fail) => {
    clipboard.paste.mockImplementationOnce(fail);
    render(<Toolbar />);

    fireEvent.click(button(/^paste/i));
    await settle();

    expect(uncaught).toEqual([]);
    expect(unhandled).toEqual([]);
    expect(diagnostics).toHaveBeenCalledExactlyOnceWith('Failed to paste the selection', expect.any(Error));
    expect(clipboard.paste).toHaveBeenCalledTimes(1);
    expect(button(/^paste/i).disabled).toBe(false);
  });

  it.each([true, false])('says nothing when Paste answers %s', async (answer) => {
    clipboard.paste.mockResolvedValueOnce(answer);
    render(<Toolbar />);

    fireEvent.click(button(/^paste/i));
    await settle();

    expect(diagnostics).not.toHaveBeenCalled();
    expect(clipboard.paste).toHaveBeenCalledExactlyOnceWith();
  });
});
