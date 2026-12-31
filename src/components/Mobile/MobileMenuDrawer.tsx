import { noteDocumentRequest } from '../../hooks/document-requests.ts';
import { applyApprovedReplacement } from '../../hooks/replacement-approval.ts';
import { publishUpload, runAsReservedOwner } from '../../contexts/open-decode-lane.ts';
import React, { useRef } from 'react';
import { flushSync } from 'react-dom';

import { useTheme } from '../../contexts/ThemeContext.tsx';
import { useStore } from '../../contexts/StoreContext.tsx';
import { documentImportRevision, useApp } from '../../hooks/useApp.ts';
import { useFile } from '../../contexts/useFile.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useUnsavedChanges } from '../../contexts/UnsavedChangesContext.tsx';
import { useModalA11y } from './useModalA11y.ts';
import { useSecondPhotoOpen } from '../../contexts/second-photo-open-context.ts';
import { isStartupPlaceholder } from '../../contexts/new-document.ts';
import { useParkedShell } from '../../contexts/WorkspaceContext.tsx';
import { PARKED_SHELL_NEW_OPEN_REASON } from '../Common/parked-shell-reason.ts';

export interface MobileMenuDrawerProps {
  isOpen: boolean;
  onClose: () => void;
}

const ITEM_CLASS =
  'flex min-h-11 w-full items-center gap-3 rounded-lg px-3 text-left text-sm font-medium text-gray-800 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-gray-800 disabled:opacity-40 disabled:pointer-events-none';

export const MobileMenuDrawer: React.FC<MobileMenuDrawerProps> = ({ isOpen, onClose }) => {
  const [{ fileName, totalSize, hasImage, documentFrame, history }] = useStore();
  const { setBlankImage, setImageFromUpload, handleImageSave } = useApp();
  const { openNewImageDialog, openLoadImageDialog, openSaveImageDialog, reserveOpen } = useFile();
  const { commitDirtyTool } = useLayers();
  const { requestReplacement, isDocumentDirty } = useUnsavedChanges();
  /** Whether New and Open have an image to keep beside what they open, in the multi-photo editor (PEWORK-1774). */
  const keepsCurrent = () =>
    hasImage && !isStartupPlaceholder({ fileName, hasUnsavedChanges: isDocumentDirty(), history });
  const { theme, toggleTheme } = useTheme();
  const secondPhoto = useSecondPhotoOpen();
  const parkedShell = useParkedShell();
  const panelRef = useRef<HTMLDivElement>(null);

  // The navigation menu has no text field and no key handling of its own, so it owns the
  // whole keyboard while open: nothing pressed in it may reach the editor behind (PEWORK-1073).
  useModalA11y(isOpen, onClose, panelRef, { ownsKeyboard: true });

  if (!isOpen) return null;

  /**
   * New and Open used to spell the guard out here — the same two-term predicate, written out
   * again. Both now call `requestReplacement`, which resolves an approval outright when there
   * is nothing to discard (and `null` when the user declines), so neither surface carries a
   * dirty predicate of its own to fall out of step. That matters here specifically: mobile Open
   * used to be able to discard a document with unsaved work while the desktop menu refused,
   * and the half that catches a typed-but-unplaced text box is the half a hand-written
   * predicate keeps losing.
   *
   * `onClose()` comes BEFORE the guard, which is the ordering `DesktopHeader` uses for the
   * File menu and this file already used for Export. It is not cosmetic: the drawer
   * declares `aria-modal="true"` (`MobileMenuDrawer.tsx:86`) and so does the prompt, and
   * two modal promises at once tell assistive technology nothing about which is topmost.
   * Closing first leaves exactly one.
   */
  const handleNew = async () => {
    let reservation: ReturnType<typeof reserveOpen> = null;
    try {
      onClose();
      // The multi-photo editor (PEWORK-1774) adds a tab. Nothing is replaced, so nothing is asked about, and there is
      // no falling back to replacing: a route that cannot admit another photo says so and changes nothing.
      if (secondPhoto.enabled && keepsCurrent()) {
        secondPhoto.newPhoto();
        return;
      }
      // The one open custody, taken before anything else changes (see `DesktopHeader`).
      reservation = reserveOpen();
      if (!reservation) return;
      // The revision this New began under, taken before the prompt and the dialog (see `handleOpen`).
      const startedAtRevision = documentImportRevision();
      noteDocumentRequest();
      // The yes covers the document as it was asked about: the dialog can stay open while it changes.
      const approval = await requestReplacement('new-document');
      // A hold whose lane was retired while the question was open opens no dialog: another command may hold the custody now.
      if (!approval || !reservation.isLive()) return;
      const data = await openNewImageDialog();
      if (data)
        await applyApprovedReplacement(
          approval,
          startedAtRevision,
          () => runAsReservedOwner(reservation!, () => setBlankImage(data)),
          reservation.isLive
        );
    } catch (error) {
      console.error('Failed to create document:', error);
    } finally {
      reservation?.release();
    }
  };

  const handleOpen = async () => {
    let reservation: ReturnType<typeof reserveOpen> = null;
    try {
      onClose();
      // The multi-photo editor (PEWORK-1774) adds a tab. Nothing is replaced, so nothing is asked about, and there is
      // no falling back to replacing: a route that cannot admit another photo says so and changes nothing.
      if (secondPhoto.enabled && keepsCurrent()) {
        secondPhoto.openPicker();
        return;
      }
      // The one open custody, taken before anything else changes (see `DesktopHeader`).
      reservation = reserveOpen();
      if (!reservation) return;
      // The revision this Open began under, taken before the prompt, the picker and the decode (see `DesktopHeader`).
      const startedAtRevision = documentImportRevision();
      noteDocumentRequest();
      const approval = await requestReplacement('open-document');
      if (!approval) return;
      const data = await openLoadImageDialog({
        isWanted: () => documentImportRevision() === startedAtRevision,
        reservation,
      });
      if (data)
        await publishUpload(data, (guard, isLive, runAsOwner, receipt) =>
          setImageFromUpload(data, {
            startedAtRevision,
            approval: guard(approval),
            callerIsLive: isLive,
            runAsOwner,
            receipt,
          })
        );
    } catch (error) {
      console.error('Failed to open file:', error);
    } finally {
      reservation?.release();
    }
  };

  const handleSave = async () => {
    onClose();
    try {
      if (!hasImage) return;
      let exportLayers!: ReturnType<typeof commitDirtyTool>;
      // `flushSync` so the commit lands before the dialog reads `layers`.
      flushSync(() => {
        exportLayers = commitDirtyTool();
      });
      if (exportLayers === null) return;
      const data = await openSaveImageDialog({
        fileName,
        layers: exportLayers,
        size: totalSize,
        documentFrame,
      });
      if (data) handleImageSave(data);
    } catch (error) {
      console.error('Failed to export image:', error);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex" role="dialog" aria-modal="true" aria-label="Mobile Navigation Menu">
      <div className="fixed inset-0 bg-black/60 transition-opacity" onClick={onClose} aria-hidden="true" />

      <div
        ref={panelRef}
        tabIndex={-1}
        id="mobile-menu-panel"
        className="safe-area-top safe-area-bottom relative flex flex-col w-4/5 max-w-xs h-full bg-white dark:bg-gray-900 shadow-2xl z-10 outline-none"
      >
        <div className="flex items-center justify-between gap-2 px-4 py-2 border-b border-gray-200 dark:border-gray-800">
          <span className="text-base font-bold text-gray-900 dark:text-white">Photo Editor</span>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close menu"
            className="flex min-h-11 min-w-11 items-center justify-center rounded-lg text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            ✕
          </button>
        </div>

        {hasImage && (
          <div className="px-4 py-3 bg-gray-50 dark:bg-gray-800/50 border-b border-gray-200 dark:border-gray-800 text-xs text-gray-600 dark:text-gray-400">
            <p className="truncate font-semibold text-gray-800 dark:text-gray-200">{fileName || 'Untitled'}</p>
            <p className="mt-0.5">
              Canvas: {totalSize.width} × {totalSize.height} px
            </p>
          </div>
        )}

        <div className="flex-1 overflow-y-auto px-3 py-4 space-y-1">
          {parkedShell && (
            <p className="px-3 pb-2 text-xs text-gray-600 dark:text-gray-400" id="mobile-menu-parked-reason">
              {PARKED_SHELL_NEW_OPEN_REASON}
            </p>
          )}
          <button
            type="button"
            disabled={parkedShell}
            aria-describedby={parkedShell ? 'mobile-menu-parked-reason' : undefined}
            onClick={handleNew}
            data-testid="mobile-menu-new-button"
            className={ITEM_CLASS}
          >
            <span aria-hidden="true" className="text-lg">
              📄
            </span>
            <span>New Document...</span>
          </button>

          <button
            type="button"
            disabled={parkedShell}
            aria-describedby={parkedShell ? 'mobile-menu-parked-reason' : undefined}
            onClick={handleOpen}
            data-testid="mobile-menu-open-button"
            className={ITEM_CLASS}
          >
            <span aria-hidden="true" className="text-lg">
              📂
            </span>
            <span>Open Image...</span>
          </button>

          {secondPhoto.enabled && (
            <button
              type="button"
              disabled={!hasImage || !secondPhoto.available || secondPhoto.busy}
              title={!secondPhoto.available ? secondPhoto.unavailableReason : undefined}
              aria-describedby={parkedShell ? 'mobile-menu-parked-reason' : undefined}
              onClick={() => {
                onClose();
                secondPhoto.openPicker();
              }}
              data-testid="mobile-menu-add-photo-button"
              className={ITEM_CLASS}
            >
              <span aria-hidden="true" className="text-lg">
                🖼️
              </span>
              <span>Add Photo...</span>
            </button>
          )}

          <button
            type="button"
            disabled={!hasImage}
            aria-describedby={parkedShell ? 'mobile-menu-parked-reason' : undefined}
            onClick={handleSave}
            data-testid="mobile-menu-save-button"
            className={ITEM_CLASS}
          >
            <span aria-hidden="true" className="text-lg">
              💾
            </span>
            <span>Export / Save Image...</span>
          </button>

          <div className="pt-4 mt-4 border-t border-gray-200 dark:border-gray-800">
            <button type="button" onClick={toggleTheme} className={ITEM_CLASS} data-testid="mobile-menu-theme-button">
              <span aria-hidden="true" className="text-lg">
                {theme === 'dark' ? '☀️' : '🌙'}
              </span>
              <span className="flex-1">{theme === 'dark' ? 'Light Theme' : 'Dark Theme'}</span>
              <span className="text-xs px-2 py-0.5 rounded bg-gray-200 dark:bg-gray-700 font-mono capitalize">
                {theme}
              </span>
            </button>
          </div>
        </div>

        <div className="p-4 border-t border-gray-200 dark:border-gray-800 text-[11px] text-gray-400 text-center">
          Photo Editor • Mobile Edition
        </div>
      </div>
    </div>
  );
};
