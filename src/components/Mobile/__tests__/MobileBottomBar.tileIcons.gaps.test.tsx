import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MobileBottomBar } from '../MobileBottomBar.tsx';
import { mobileToolGroups } from '../mobile-tools.ts';
import { toolIcons } from '../../SidebarLeft/toolIcons.tsx';
import type { ToolIconName } from '../../SidebarLeft/types.ts';

const useStoreMock = vi.hoisted(() => vi.fn());
const dispatchMock = vi.hoisted(() => vi.fn());

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => useStoreMock(),
}));

vi.mock('../../../hooks/useApp.ts', () => ({
  useApp: () => ({ goToTool: vi.fn() }),
}));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: { toolName: 'draw' }, patchToolArgs: vi.fn() }),
}));

describe('MobileBottomBar tool tile icons: every visible tile, not only Move and Hand', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useStoreMock.mockReturnValue([
      { toolName: 'draw', hasImage: true, color: '#123456', backgroundColor: '#abcdef' },
      dispatchMock,
    ]);
  });

  // One render for all four checks: rendering the whole registry is the expensive part of this suite.
  it('gives each tile the canonical glyph, the exact caption after it, and no extra focus target', () => {
    render(<MobileBottomBar isToolSheetOpen={false} onToggleToolSheet={vi.fn()} onOpenLayers={vi.fn()} />);

    // The desktop rail's own lookup: a figure tile wears its `shape-<figure>` glyph, every other tile its tool's glyph.
    const glyphFor = (primary: (typeof mobileToolGroups)[number]['primary']) =>
      (primary.figure ? toolIcons[`shape-${primary.figure}` as ToolIconName] : undefined) ?? toolIcons[primary.name];

    expect(mobileToolGroups.length).toBeGreaterThan(10);
    for (const group of mobileToolGroups) {
      const tile = screen.getByRole('button', { name: group.tools[0].label });

      // The icon is the registry glyph for that tile's primary, byte for byte.
      const Glyph = glyphFor(group.primary);
      const { container } = render(<Glyph title="" />);
      const icon = tile.querySelector('svg');
      expect(icon, group.id).not.toBeNull();
      expect(icon!.outerHTML, group.id).toBe(container.innerHTML);

      // Icon first, caption second, nothing else: the caption is exactly the group label (no icon <title> text, no
      // "Tool" suffix), and it follows the icon so the icon sits above it in the column.
      // (The asset glyph bodies carry whitespace-only text nodes, so compare the visible text, not the raw string.)
      expect((tile.textContent ?? '').replace(/\s+/g, ' ').trim(), group.id).toBe(group.label);
      expect(tile.children).toHaveLength(2);
      expect(tile.children[0].querySelector('svg'), group.id).not.toBeNull();
      expect(tile.children[1].textContent, group.id).toBe(group.label);

      // The tile is the only tab stop: nothing inside it can take focus.
      expect(tile.querySelectorAll('a,button,input,select,textarea,[tabindex]'), group.id).toHaveLength(0);
      expect(icon, group.id).toHaveAttribute('aria-hidden', 'true');
      expect(icon, group.id).toHaveAttribute('focusable', 'false');
      expect(icon!.querySelector('title'), group.id).toBeNull();
    }
  }, 30_000);

  it('sizes the bar for the safe area and lays each tile out as an icon column over a small caption', () => {
    render(<MobileBottomBar isToolSheetOpen={false} onToggleToolSheet={vi.fn()} onOpenLayers={vi.fn()} />);

    // The bar keeps its 4rem of tiles and adds the bottom inset on top of it, so `safe-area-bottom`'s padding does
    // not eat into the tiles. `MobileToolSheet` must sit above the same height (pinned in its own test file).
    const root = screen.getByTestId('mobile-bottom-bar').parentElement as HTMLElement;
    expect(root.className).toContain('h-[calc(4rem+env(safe-area-inset-bottom,0px))]');
    expect(root.className).toContain('safe-area-bottom');

    const tile = screen.getByRole('button', { name: 'Move Tool' });
    expect(tile.className).toContain('flex-col');
    expect(tile.children[0].className).toContain('[&_svg]:h-6');
    expect(tile.children[0].className).toContain('[&_svg]:w-6');
    expect(tile.children[1].className).toContain('text-[11px]');
  });
});
