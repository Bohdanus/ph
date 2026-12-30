// Goes next to WorkspaceCarousel.shell-wiring.test.tsx (src/components/PhotoCarousel/__tests__/). PEWORK-1421 review addition.
//
// A notice the carousel shows can lie across the right dock when the dock is widened, so the text and its control have to
// be drawn above the dock's resize edge, which in turn has to stay above the panel rows beneath it. The existing test pins
// the notice's own class names; this one reads the stacking levels off the two real components and compares them, so moving
// either one without the other fails. jsdom has no layout, so which pixels end up on top is still a matter for the browser
// check in e2e/pressure-close-shell.spec.ts.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { describe, expect, it, vi } from 'vitest';
import SidebarRight from '../../SidebarRight/SidebarRight.tsx';
import WorkspaceCarousel from '../WorkspaceCarousel.tsx';

// A test-only, per-consumer forwarding port for error injection and call accounting.
// The actual provider and its frozen authority remain untouched.
vi.mock('../../../contexts/WorkspaceContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/WorkspaceContext.tsx')>();
  const ports = new WeakMap<EditorWorkspace, EditorWorkspace>();
  return {
    ...actual,
    useEditorWorkspace: () => {
      const current = actual.useEditorWorkspace();
      const existing = ports.get(current);
      if (existing) return existing;
      const port = { ...current, workspace: { ...current.workspace } };
      ports.set(current, port);
      return port;
    },
  };
});

import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace, type EditorWorkspace } from '../../../contexts/WorkspaceContext.tsx';
import { PanelLayoutProvider } from '../../../contexts/PanelLayout.tsx';
import { RightPanelVisibilityProvider } from '../../../contexts/RightPanelVisibility.tsx';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { createMockLayer } from '../../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';

// The dock's layer panel reads the current tool; no tool is used here.
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ patchToolArgs: vi.fn(), setToolArgs: vi.fn(), toolArgs: { toolName: 'move' } }),
}));

const size = { width: 4, height: 4 };
const frame = documentFrameFromSize(size);
function payload(id: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layers = {
    base: createMockLayer({ id: 'base', name: id, order: 0, isBedrock: true, pos: { x: 0, y: 0, ...size } }),
  };
  return {
    documentId: id,
    history: [
      { id: `open-${id}`, actionName: OPEN_DOCUMENT_ACTION, layerId: 'base', documentSource: { layers, size, frame } },
    ],
    updates: { layers, totalSize: size, documentFrame: frame, fileName: id, hasImage: true },
  };
}

type Handle = { owner: EditorWorkspace; dispatch: ReturnType<typeof useStore>[1] };
const handle = {} as Handle;
function Probe() {
  const [, dispatch] = useStore();
  const owner = useEditorWorkspace();
  useLayoutEffect(() => {
    Object.assign(handle, { owner, dispatch });
  });
  return null;
}

/** The number in a `z-[n]` or `z-n` class, or null when the element has no stacking level of its own. */
function level(element: Element): number | null {
  for (const token of Array.from(element.classList)) {
    const match = /^z-(?:\[(-?\d+)\]|(\d+))$/.exec(token);
    if (match) return Number(match[1] ?? match[2]);
  }
  return null;
}

describe('a carousel notice over a widened dock', () => {
  it('is drawn above the dock edge, which is drawn above the panel rows, and both are positioned', async () => {
    render(
      <StoreProvider>
        <WorkspaceProvider>
          <PanelLayoutProvider>
            <RightPanelVisibilityProvider>
              <Probe />
              <SidebarRight />
              <WorkspaceCarousel />
            </RightPanelVisibilityProvider>
          </PanelLayoutProvider>
        </WorkspaceProvider>
      </StoreProvider>
    );
    act(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
    act(() => {
      handle.owner.addPhoto({ label: 'b', payload: payload('b') });
    });
    vi.spyOn(handle.owner.workspace, 'switchTo').mockResolvedValue({ ok: false, reason: 'busy' } as never);
    await act(async () => {
      fireEvent.click(screen.getByRole('tab', { name: 'a' }));
    });

    const notice = screen.getByRole('alert').firstElementChild!;
    const edge = screen.getByTestId('dock-resize-handle');
    expect(notice).toHaveTextContent('Could not switch photos');
    expect(level(notice)).not.toBeNull();
    expect(level(edge)).not.toBeNull();
    expect(level(notice)!).toBeGreaterThan(level(edge)!);
    // A stacking level only applies to a positioned element.
    expect(notice).toHaveClass('relative');
    expect(edge).toHaveClass('absolute');
    // The edge stays above whatever the dock draws inside itself, and under the header menus, which sit at 10 and up.
    const inner = Array.from(document.querySelectorAll('#right-panel *'))
      .filter((element) => element !== edge)
      .map(level)
      .filter((value): value is number => value !== null && value < 60);
    expect(level(edge)!).toBeGreaterThanOrEqual(Math.max(0, ...inner.filter((value) => value <= 5)));
    expect(level(notice)!).toBeLessThan(10);
    // The notice paints its own background, so the panel does not show through the text.
    expect(notice).toHaveClass('bg-red-50');
  });
});
