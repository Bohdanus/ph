import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { toolbarButtonByName, useSidebarLeftHarness } from './harness.tsx';
import SidebarLeft from '../SidebarLeft.tsx';

vi.mock('../../../tools/tool-visibility.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../tools/tool-visibility.ts')>();
  return {
    ...actual,
    isToolVisible: (name: Parameters<typeof actual.isToolVisible>[0]) =>
      actual.isToolVisible(name, { experimentalTools: false, toolsMenu: false }),
  };
});

describe('default tool visibility', () => {
  useSidebarLeftHarness();
  it('omits the Pen tile and Custom Shape row while keeping working figures', () => {
    render(<SidebarLeft />);
    expect(screen.queryByTestId('tool-button-pen')).toBeNull();
    fireEvent.contextMenu(toolbarButtonByName('shape'));
    const menu = screen.getByRole('menu', { name: 'Shape tools' });
    expect(within(menu).queryByRole('menuitemradio', { name: 'Custom Shape Tool' })).toBeNull();
    expect(within(menu).getByRole('menuitemradio', { name: 'Line Tool' })).toBeInTheDocument();
  });
});
