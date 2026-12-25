// Goes next to Main.parked-shell.test.tsx (src/components/Main/__tests__/). PEWORK-1421 review additions.
//
// A table of what the shell must show for every combination of "how many photos are open" and "is one of them active",
// walked through by seeded random sequences of the operations a user can make (open, add, park, close one, open one again).
// The table is written down here from the card's contract and shares nothing with the code that decides it. FIXTURE, NOT THE
// MOUNTED RUNTIME TRANSITION: nothing in production parks the live photo yet, so `park` does it by hand, as the card's own
// test does.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Main from '../Main.tsx';
import DesktopHeader from '../../DesktopHeader/DesktopHeader.tsx';
import WorkspaceCarousel from '../../PhotoCarousel/WorkspaceCarousel.tsx';
import { setExportMemoryPolicy } from '../../../contexts/export-memory-gate.ts';
import { WorkspaceMemoryLedger } from '../../../engine/memory/architecture-workspace-memory-ledger.ts';
import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import {
  WorkspaceProvider,
  useEditorWorkspace,
  useParkedShell,
  type EditorWorkspace,
} from '../../../contexts/WorkspaceContext.tsx';
import { UnsavedChangesProvider } from '../../../contexts/UnsavedChangesContext.tsx';
import { FileProvider } from '../../../contexts/useFile.tsx';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { captureDocumentSlice } from '../../../contexts/document-slice.ts';
import { createMockLayer } from '../../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';

const loadDocumentFile = vi.hoisted(() => vi.fn());
vi.mock('../../../contexts/image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/image-load-save-utils.ts')>()),
  loadDocumentFile,
}));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../contexts/ThemeContext.tsx', () => ({
  useTheme: () => ({ theme: 'light', toggleTheme: vi.fn() }),
}));
vi.mock('../../../contexts/AutoSaveContext.tsx', () => ({ useAutoSave: () => ({ isCheckingAutosave: false }) }));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ patchToolArgs: vi.fn(), toolArgs: { toolName: 'draw' } }),
}));
vi.mock('../../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 1 }));
vi.mock('../DrawToolArea.tsx', () => ({ DrawToolArea: () => null }));

const REASON = 'To start or open another image, first choose an open photo or close them all.';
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

type Handle = {
  owner: EditorWorkspace;
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
};
const handle = {} as Handle;
function Probe() {
  const [store, dispatch] = useStore();
  const owner = useEditorWorkspace();
  const parked = useParkedShell();
  useLayoutEffect(() => {
    Object.assign(handle, { owner, store, dispatch });
  });
  return <output data-testid="parked-probe">{String(parked)}</output>;
}

function mount() {
  return render(
    <FileProvider>
      <StoreProvider>
        <WorkspaceProvider>
          <UnsavedChangesProvider>
            <Probe />
            <DesktopHeader />
            <Main />
            <WorkspaceCarousel />
          </UnsavedChangesProvider>
        </WorkspaceProvider>
      </StoreProvider>
    </FileProvider>
  );
}

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** The card's contract, written down: all that matters about the workspace is how many photos are open and whether one is live. */
type Model = { photos: number; live: boolean };
const table = ({ photos, live }: Model) => ({
  parked: !live && photos > 0,
  tabs: photos >= (live ? 2 : 1) ? photos : 0,
  startPage: !live && photos === 0,
  shell: !live && photos > 0,
  newAndOpenDisabled: !live && photos > 0,
  reasonShown: !live && photos > 0,
});

let names = 0;
const freshName = () => `p${(names += 1)}`;

const snapshot = () => handle.owner.workspace.getSnapshot();

async function operate(kind: 'open' | 'add' | 'park' | 'close' | 'activate', pickIndex: number) {
  if (kind === 'open') {
    act(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(freshName()) }));
  } else if (kind === 'add') {
    act(() => {
      handle.owner.addPhoto({ label: freshName(), payload: payload(freshName()) });
    });
  } else if (kind === 'park') {
    act(() => {
      const { activeId } = snapshot();
      expect(handle.owner.workspace.parkActive(activeId, captureDocumentSlice(handle.store.getCurrentState()))).toBe(
        true
      );
      handle.dispatch({ type: 'PARK_LIVE_DOCUMENT' });
    });
  } else if (kind === 'close') {
    const { sessions } = snapshot();
    await act(async () => {
      await handle.owner.closePhoto(sessions[pickIndex % sessions.length]!.id, async () => 'discard');
    });
  } else {
    const { sessions } = snapshot();
    await act(async () => {
      const outcome = await handle.owner.activateFromShell(sessions[pickIndex % sessions.length]!.id);
      expect(outcome.ok).toBe(true);
    });
  }
}

beforeEach(() => {
  names = 0;
  setExportMemoryPolicy({
    ledger: new WorkspaceMemoryLedger(1_000_000),
    canvasCopies: 1,
    encoderCopies: 0,
    qualified: true,
  });
});

afterEach(async () => {
  loadDocumentFile.mockReset();
  vi.restoreAllMocks();
  await act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 40);
    });
  });
  setExportMemoryPolicy(null);
});

function expectShellToMatch(model: Model, where: string) {
  const want = table(model);
  const sessions = snapshot().sessions;
  expect(sessions.length, `${where}: sessions`).toBe(model.photos);
  expect(Boolean(snapshot().activeId), `${where}: live`).toBe(model.live);
  expect(screen.getByTestId('parked-probe').textContent, `${where}: useParkedShell`).toBe(String(want.parked));
  expect(screen.queryAllByRole('tab').length, `${where}: carousel tabs`).toBe(want.tabs);
  expect(Boolean(screen.queryByTestId('start-page')), `${where}: start page`).toBe(want.startPage);
  expect(Boolean(screen.queryByTestId('parked-shell')), `${where}: parked shell`).toBe(want.shell);
  for (const id of ['header-file-new-button', 'header-file-open-button']) {
    const item = screen.getByTestId(id);
    if (want.newAndOpenDisabled) {
      expect(item, `${where}: ${id} disabled`).toBeDisabled();
      expect(item, `${where}: ${id} described`).toHaveAccessibleDescription(REASON);
    } else {
      expect(item, `${where}: ${id} enabled`).toBeEnabled();
      expect(item, `${where}: ${id} undescribed`).not.toHaveAttribute('aria-describedby');
    }
  }
  expect(Boolean(screen.queryByText(REASON)), `${where}: reason`).toBe(want.reasonShown);
  if (want.parked) {
    // A file dropped on the canvas area is refused before it is read, and the user is told why.
    const file = new File(['x'], 'c.png', { type: 'image/png' });
    const left = fireEvent.drop(screen.getByRole('main'), { dataTransfer: { types: ['Files'], files: [file] } });
    expect(left, `${where}: drop refused`).toBe(false);
    expect(screen.getByRole('alert'), `${where}: drop explained`).toHaveTextContent(
      'Choose an open photo or close them all'
    );
    expect(loadDocumentFile, `${where}: nothing decoded`).not.toHaveBeenCalled();
  } else {
    // A refusal from an earlier parked state does not outlive it.
    expect(screen.queryByRole('alert'), `${where}: no stale refusal`).toBeNull();
  }
  if (want.tabs > 0) {
    // Every photo can be chosen from the row: none is hidden, and none is marked as unavailable.
    expect(screen.getAllByRole('tab').map((tab) => tab.getAttribute('aria-disabled'))).toEqual(
      sessions.map(() => null)
    );
    expect(screen.getAllByRole('tab').filter((tab) => tab.getAttribute('aria-selected') === 'true')).toHaveLength(
      model.live ? 1 : 0
    );
  }
}

describe('the shell for every number of open photos, with and without a live one', () => {
  it('follows the table through 120 seeded steps over 12 sequences', async () => {
    const reached = new Set<string>();
    let steps = 0;

    for (let seed = 1; seed <= 12; seed += 1) {
      const next = random(seed);
      const { unmount } = mount();
      fireEvent.click(screen.getByTestId('header-file-menu-button'));
      const model: Model = { photos: 0, live: false };
      expectShellToMatch(model, `seed ${seed} start`);

      for (let step = 0; step < 10; step += 1) {
        const choices: Array<'open' | 'add' | 'park' | 'close' | 'activate'> = [];
        if (model.photos === 0) choices.push('open');
        if (model.live) choices.push('add', 'add');
        if (model.live && model.photos >= 2) choices.push('park', 'park');
        if (!model.live && model.photos > 0) choices.push('close', 'close', 'activate', 'activate');
        const kind = choices[Math.floor(next() * choices.length)]!;
        const index = Math.floor(next() * 7);

        await operate(kind, index);
        if (kind === 'open') Object.assign(model, { photos: 1, live: true });
        else if (kind === 'add') Object.assign(model, { photos: model.photos + 1, live: true });
        else if (kind === 'park') model.live = false;
        else if (kind === 'close') model.photos -= 1;
        else model.live = true;

        expectShellToMatch(model, `seed ${seed} step ${step} after ${kind}`);
        reached.add(`${model.photos > 2 ? '3+' : model.photos} ${model.live ? 'live' : 'none live'}`);
        steps += 1;
      }
      await act(async () => {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 20);
        });
      });
      unmount();
    }

    expect(steps).toBe(120);
    // The walk reached the states the card is about, not only the easy ones.
    for (const state of ['0 none live', '1 live', '2 live', '1 none live', '2 none live']) {
      expect([...reached], `reached ${state}`).toContain(state);
    }
  });
});
