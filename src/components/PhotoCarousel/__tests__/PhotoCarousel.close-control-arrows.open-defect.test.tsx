/**
 * PEWORK-584, independent review: OPEN DEFECT (low severity, a judgement call for the owner).
 *
 * The row consumes ArrowLeft and ArrowRight only on a tile (the tab). The close control of the tile that holds the tab stop
 * is a sibling of that tab inside the same tablist and is tabbable, so an arrow pressed while it has focus is neither used
 * by the row nor stopped: it travels on to every document-level key listener, which in the editor is the layer nudge. The
 * old handler behaved the same way, so this is not a regression of the commit, but the commit's stated aim is that an
 * arrow the row is used for does not move the layer behind it, and a person who has tabbed onto the close control sees a
 * row of tiles where the arrow does nothing visible and the layer moves instead.
 *
 * `it.fails` pins that as a tripwire: it passes while the defect exists and turns red when the arrow stops reaching the
 * document (fix by moving focus from the close control too, or by stopping the arrows on the whole strip), at which point
 * the `.fails` should be removed and this file renamed to drop `open-defect`.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PhotoCarousel from '../PhotoCarousel.tsx';

afterEach(() => cleanup());

describe('PhotoCarousel: an arrow on the close control', () => {
  it.fails('does not reach a document-level key listener', () => {
    const photos = [
      { id: 'a', label: 'a.jpg', dirty: false },
      { id: 'b', label: 'b.jpg', dirty: false },
    ];
    render(<PhotoCarousel photos={photos} activeId="a" onActivate={vi.fn()} onRequestClose={vi.fn()} />);
    const seen: string[] = [];
    const listener = (event: KeyboardEvent) => seen.push(event.key);
    document.addEventListener('keydown', listener);
    try {
      const close = screen.getAllByTestId('photo-carousel-close')[0]!;
      close.focus();
      fireEvent.keyDown(close, { key: 'ArrowRight' });
      expect(seen).toEqual([]);
    } finally {
      document.removeEventListener('keydown', listener);
    }
  });
});
