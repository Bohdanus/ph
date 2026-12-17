import { render, screen } from '@testing-library/react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Footer from '../Footer.tsx';
import { clearCommandStatus, commandStatusScope, reportCommandRefusal } from '../../../hooks/command-status-store.ts';
import { rasterCommandFailure } from '../../../hooks/raster-command-refusal.ts';

const store = vi.hoisted(() => ({
  state: {
    hasImage: true,
    totalSize: { width: 800, height: 600 },
  } as Record<string, unknown>,
}));

const dispatch = vi.hoisted(() => vi.fn());

const defaultState = {
  hasImage: true,
  totalSize: { width: 800, height: 600 },
  documentId: 'doc-1',
  documentRevision: 1,
  branchRevision: 0,
  historyIndex: 2,
  activeLayerId: 'layer-1',
};

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [store.state, dispatch],
}));

describe('Footer', () => {
  beforeEach(() => {
    store.state = { ...defaultState, totalSize: { ...defaultState.totalSize } };
  });

  afterEach(() => {
    act(() => clearCommandStatus());
  });

  describe('command status', () => {
    const refusal = rasterCommandFailure('invert', 'commit-refused');
    const scopeOf = (state: typeof defaultState) => commandStatusScope(state);

    it('shows the reason a panel-less command was refused, as a polite status', () => {
      render(<Footer />);
      expect(screen.queryByTestId('footer-command-status')).toBeNull();

      act(() => reportCommandRefusal(refusal, scopeOf(defaultState)));

      const status = screen.getByRole('status');
      expect(status).toHaveTextContent(refusal.message);
      expect(status).toHaveAttribute('data-code', 'commit-refused');
      expect(status).toHaveAttribute('aria-live', 'polite');
    });

    it.each([
      ['the history position', { historyIndex: 3 }],
      ['the active layer', { activeLayerId: 'layer-2' }],
      ['the document', { documentId: 'doc-2' }],
      ['the document revision', { documentRevision: 2 }],
      ['the branch', { branchRevision: 1 }],
    ])('drops the reason once %s moves on', (_label, change) => {
      act(() => reportCommandRefusal(refusal, scopeOf(defaultState)));
      store.state = { ...store.state, ...change };
      render(<Footer />);

      expect(screen.queryByTestId('footer-command-status')).toBeNull();
    });

    it('does not bring a reason back when the scope returns to the one it was reported in (PEWORK-606)', () => {
      const first = { ...defaultState };
      const elsewhere = { ...defaultState, activeLayerId: 'layer-2' };
      act(() => reportCommandRefusal(refusal, scopeOf(first)));
      const { rerender } = render(<Footer />);
      expect(screen.getByTestId('footer-command-status')).toBeInTheDocument();

      // Select another layer, then the first again: no command ran in between, so the old reason must not return.
      store.state = { ...store.state, ...elsewhere };
      rerender(<Footer />);
      expect(screen.queryByTestId('footer-command-status')).toBeNull();
      store.state = { ...store.state, ...first };
      rerender(<Footer />);
      expect(screen.queryByTestId('footer-command-status')).toBeNull();
    });

    it('retires a reason on undo then redo returning to its history position', () => {
      act(() => reportCommandRefusal(refusal, scopeOf(defaultState)));
      const { rerender } = render(<Footer />);

      store.state = { ...store.state, historyIndex: 1 };
      rerender(<Footer />);
      store.state = { ...store.state, historyIndex: 2 };
      rerender(<Footer />);

      expect(screen.queryByTestId('footer-command-status')).toBeNull();
    });

    it('keeps a reason reported for the new scope after leaving the old one', () => {
      const elsewhere = { ...defaultState, activeLayerId: 'layer-2' };
      act(() => reportCommandRefusal(refusal, scopeOf(defaultState)));
      const { rerender } = render(<Footer />);

      store.state = { ...store.state, ...elsewhere };
      rerender(<Footer />);
      act(() => reportCommandRefusal(rasterCommandFailure('invert', 'commit-refused'), scopeOf(elsewhere)));

      expect(screen.getByTestId('footer-command-status')).toBeInTheDocument();
    });

    it('refuses a reason that arrives for a scope already left, so it cannot show when the scope returns', () => {
      const first = { ...defaultState };
      const elsewhere = { ...defaultState, activeLayerId: 'layer-2' };
      const { rerender } = render(<Footer />);

      // The command ran on layer 1, the user moved to layer 2 while its commit was awaited, then it was refused.
      store.state = { ...store.state, ...elsewhere };
      rerender(<Footer />);
      act(() => reportCommandRefusal(refusal, scopeOf(first)));
      store.state = { ...store.state, ...first };
      rerender(<Footer />);

      expect(screen.queryByTestId('footer-command-status')).toBeNull();
    });

    it('clears the reason when told to', () => {
      act(() => reportCommandRefusal(refusal, scopeOf(defaultState)));
      render(<Footer />);
      expect(screen.getByTestId('footer-command-status')).toBeInTheDocument();

      act(() => clearCommandStatus());
      expect(screen.queryByTestId('footer-command-status')).toBeNull();
    });
  });

  it('renders dimensions when an image is loaded', () => {
    render(<Footer />);

    expect(screen.queryByText(/Dimensions:/)).not.toBeNull();
    expect(screen.getByText(/800 × 600 px/)).toBeInTheDocument();
  });

  it('hides dimensions when no image is loaded', () => {
    store.state = { hasImage: false, totalSize: { width: 800, height: 600 } };
    render(<Footer />);

    expect(screen.queryByText(/Dimensions:/)).toBeNull();
  });

  it('hides dimensions when width is 0', () => {
    store.state = { hasImage: true, totalSize: { width: 0, height: 600 } };
    render(<Footer />);

    expect(screen.queryByText(/Dimensions:/)).toBeNull();
  });

  it('hides dimensions when height is 0', () => {
    store.state = { hasImage: true, totalSize: { width: 800, height: 0 } };
    render(<Footer />);

    expect(screen.queryByText(/Dimensions:/)).toBeNull();
  });

  it('always renders the copyright line', () => {
    store.state = { hasImage: false, totalSize: { width: 0, height: 0 } };
    render(<Footer />);

    expect(screen.getByText('© 2025 Photo App')).toBeInTheDocument();
  });

  it('renders the exact dimension sentence for a loaded image', () => {
    store.state = { hasImage: true, totalSize: { width: 1920, height: 1080 } };
    render(<Footer />);

    expect(screen.getByText('Dimensions: 1920 × 1080 px')).toBeInTheDocument();
  });

  it('renders a single 1x1 canvas', () => {
    store.state = { hasImage: true, totalSize: { width: 1, height: 1 } };
    render(<Footer />);

    expect(screen.getByText('Dimensions: 1 × 1 px')).toBeInTheDocument();
  });

  it.each([
    [-1, 600],
    [800, -1],
    [-1, -1],
  ])('hides negative dimensions %i x %i', (width, height) => {
    store.state = { hasImage: true, totalSize: { width, height } };
    render(<Footer />);

    expect(screen.queryByText(/Dimensions:/)).toBeNull();
  });

  it('exposes a contentinfo landmark for the footer', () => {
    render(<Footer />);

    expect(screen.getByRole('contentinfo')).toBeInTheDocument();
  });

  it('contains no interactive controls', () => {
    render(<Footer />);

    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryAllByRole('link')).toHaveLength(0);
  });
});
