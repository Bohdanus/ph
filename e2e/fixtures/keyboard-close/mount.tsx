/// <reference types="vite/client" />
/// <reference path="../../../src/types/css-tree-subpaths.d.ts" />
/// <reference path="../../../src/types/gifenc.d.ts" />
/// <reference path="../../../src/types/lodash-es.d.ts" />
/// <reference path="../../../src/types/pako.d.ts" />
/// <reference path="../../../src/types/utif.d.ts" />

import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AppKeyboardShortcuts } from '../../../src/components/Common/AppKeyboardShortcuts';
import WorkspaceCarousel from '../../../src/components/PhotoCarousel/WorkspaceCarousel';
import { createLayerSource } from '../../../src/contexts/layer-utils';
import { useLayers } from '../../../src/contexts/useLayer';
import { OPEN_DOCUMENT_ACTION } from '../../../src/util/constants';
import ConfirmDialog from '../../../src/components/ConfirmDialog/ConfirmDialog';
import { PanelLayoutProvider } from '../../../src/contexts/PanelLayout';
import { StoreProvider, useStore } from '../../../src/contexts/StoreContext';
import { ThemeProvider } from '../../../src/contexts/ThemeContext';
import { WorkspaceProvider, useEditorWorkspace } from '../../../src/contexts/WorkspaceContext';
import { foregroundTopologyHeld } from '../../../src/contexts/foreground-authority';
import { SaveDialogLiveStoreBridge } from '../../../src/contexts/save-dialog-live-store';
import { CurrentToolProvider } from '../../../src/contexts/useCurrentTool';
import { FileProvider } from '../../../src/contexts/useFile';
import { useApp } from '../../../src/hooks/useApp';
import { KeyboardEventsProvider } from '../../../src/hooks/useKeyboardEvents';
import type { CloseDecision } from '../../../src/contexts/store-workspace';

const size = { width: 16, height: 16 };

function Probe() {
  const [store] = useStore();
  const { createBlankLayer } = useLayers();
  const owner = useEditorWorkspace();
  const { setBlankImage } = useApp();
  const [answer, setAnswer] = useState<((decision: CloseDecision) => void) | null>(null);

  Object.assign(window, {
    keyboardClose: {
      makeDirtyPhoto: () => setBlankImage({ color: '#ffffff', opacity: 1, size, isBedrock: true }),
      addSecond: () => {
        const documentFrame = { x: 0, y: 0, ...size };
        const layer = createLayerSource({
          layers: {},
          source: { kind: 'blank', color: '#0044ff', opacity: 1, size, isBedrock: true },
        });
        const layers = { [layer.id]: layer };
        return owner.addPhoto({
          label: 'B',
          payload: {
            documentId: 'fixture-photo-b',
            history: [
              {
                id: 'open-fixture-b',
                layerId: layer.id,
                actionName: OPEN_DOCUMENT_ACTION,
                documentSource: { layers, size, frame: documentFrame },
              },
            ],
            historyIndex: 0,
            updates: { layers, activeLayerId: layer.id, documentFrame, hasImage: true, fileName: 'B', totalSize: size },
          },
        });
      },
      switchTo: owner.workspace.switchTo,
      snapshot: () => {
        const { activeId, sessions } = owner.workspace.getSnapshot();
        const { documentId, hasUnsavedChanges, historyIndex, toolName } = store.getCurrentState();
        return {
          activeId,
          sessionIds: sessions.map(({ id }) => id),
          documentId,
          hasUnsavedChanges,
          historyIndex,
          toolName,
          held: foregroundTopologyHeld(),
        };
      },
      begin: (modal: boolean) => {
        const { activeId } = owner.workspace.getSnapshot();
        const probe = window as Window & { finishClose?: (decision: CloseDecision) => void; closeResult?: unknown };
        probe.closeResult = undefined;
        void owner
          .closePhoto(
            activeId,
            () =>
              new Promise<CloseDecision>((resolve) => {
                probe.finishClose = resolve;
                if (modal) setAnswer(() => resolve);
              })
          )
          .then((result) => {
            probe.closeResult = result;
          });
      },
    },
  });
  const settle = (decision: CloseDecision) => {
    answer?.(decision);
    setAnswer(null);
  };
  return (
    <>
      <AppKeyboardShortcuts />
      <button type="button" id="editor-control">
        Editor control
      </button>
      <button
        type="button"
        id="edit"
        onClick={() =>
          createBlankLayer({
            color: '#00ff44',
            opacity: 1,
            pos: { x: 2, y: 2, width: 4, height: 4 },
          })
        }
      >
        Add test layer
      </button>
      <WorkspaceCarousel />
      {answer && (
        <ConfirmDialog
          title="Fixture close decision"
          message="Discard the active photo?"
          confirmLabel="Discard"
          onCancel={() => settle('cancel')}
          onConfirm={() => settle('discard')}
        />
      )}
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <FileProvider>
    <ThemeProvider>
      <StoreProvider>
        <SaveDialogLiveStoreBridge />
        <WorkspaceProvider>
          <KeyboardEventsProvider>
            <CurrentToolProvider>
              <PanelLayoutProvider>
                <Probe />
              </PanelLayoutProvider>
            </CurrentToolProvider>
          </KeyboardEventsProvider>
        </WorkspaceProvider>
      </StoreProvider>
    </ThemeProvider>
  </FileProvider>
);
