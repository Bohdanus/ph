import { useRef, useState } from 'react';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useFile } from '../../contexts/useFile.tsx';
import { publishUpload, runAsReservedOwner, type ResultReceipt } from '../../contexts/open-decode-lane.ts';
import type { ReplacementApproval } from '../../contexts/UnsavedChangesContext.tsx';
import { documentImportRevision, useApp } from '../../hooks/useApp.ts';
import type { StartImagePreset } from './imageChooserPresets.ts';

export interface ImageChooserController {
  /** Opens a blank document of the preset's size. */
  createPreset: (preset: Pick<StartImagePreset, 'width' | 'height'>) => void;
  /** Hands over to the New dialog; creates the document it returns. */
  openCustom: () => Promise<void>;
  /** Hands over to the native picker; opens the file it returns. */
  openFile: () => Promise<void>;
  /** True while the New dialog, which owns the screen, is up on behalf of this chooser. */
  customDialogOpen: boolean;
  /** True from the moment a picked file is decoded into the document until it has opened or failed. */
  importing: boolean;
  /** The last failure to turn an action into a document, cleared by the next action. */
  error: string | null;
}

/**
 * The actions behind the new-image chooser: the three canvas-size presets, "Custom size…" and "Open image".
 *
 * One implementation serves the empty editor and the first-run modal, so a choice made in either goes through
 * the same validation, loading and error handling. The hook holds no document state of its own; it calls the
 * same `useApp` / `useFile` entry points the empty editor always has, so it never adds a provider, a file input
 * or a history entry of its own.
 *
 * `onComplete` runs only once an action has left an image open. A cancelled New dialog, a cancelled picker, an
 * upload another replacement overtook, and any failure leave it uncalled, so a host that closes on completion
 * can never close onto an empty editor by accident.
 */
export function useImageChooser({ onComplete }: { onComplete?: () => void } = {}): ImageChooserController {
  const [store] = useStore();
  const { setBlankImage, setImageFromUpload } = useApp();
  const { openLoadImageDialog, openNewImageDialog, reserveOpen } = useFile();
  const [customDialogOpen, setCustomDialogOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One action at a time: a second activation while a dialog, a picker or a decode is in flight is ignored.
  const busy = useRef(false);

  /**
   * Runs a New and says whether it created a document. `setBlankImage` answers nothing, and refuses without a word (a torn-down
   * editor, the workspace shell, a History replay not yet painted); an admitted New moves the import revision, a refused one does not.
   */
  const created = (create: () => void) => {
    const before = documentImportRevision();
    create();
    return documentImportRevision() !== before;
  };

  const createPreset: ImageChooserController['createPreset'] = ({ width, height }) => {
    // PEWORK-581: the workspace shell shows no image either, but creates none, so it must not complete.
    if (busy.current || store.hasImage || store.isWorkspaceShell()) return;
    // The one open custody, taken before anything else changes (PEWORK-1748): a preset replaces the document like a custom New
    // does, so it waits for a drop or an Open that holds it instead of starting beside it.
    const reservation = reserveOpen();
    if (!reservation) return;
    try {
      setError(null);
      if (
        created(() =>
          runAsReservedOwner(reservation, () =>
            setBlankImage({ color: '#ffffff', opacity: 1, size: { width, height }, isBedrock: true })
          )
        )
      ) {
        onComplete?.();
      }
    } catch (cause) {
      console.error('Failed to create document:', cause);
      setError('Could not create the document. Please try again.');
    } finally {
      reservation.release();
    }
  };

  const openCustom = async () => {
    if (busy.current || store.hasImage) return;
    // The one open custody, taken before anything else changes (PEWORK-1672): a custom New replaces the document like an Open does.
    const reservation = reserveOpen();
    if (!reservation) return;
    busy.current = true;
    setError(null);
    setCustomDialogOpen(true);
    // A replacement that begins while the New dialog is up (a recovery, a drop) wins over this Create.
    const startedAtRevision = documentImportRevision();
    try {
      const data = await openNewImageDialog();
      // The hold must still be this command's (its lane may have been retired while the dialog was up).
      if (data && documentImportRevision() === startedAtRevision && reservation.isLive()) {
        if (created(() => runAsReservedOwner(reservation, () => setBlankImage(data)))) onComplete?.();
      }
    } catch (cause) {
      console.error('Failed to create document:', cause);
      setError('Could not create the document. Please try again.');
    } finally {
      reservation.release();
      busy.current = false;
      setCustomDialogOpen(false);
    }
  };

  const openFile = async () => {
    if (busy.current || store.hasImage) return;
    // The one open custody, taken before anything else changes (PEWORK-1642).
    const reservation = reserveOpen();
    if (!reservation) return;
    busy.current = true;
    setError(null);
    try {
      // The revision this Open began under, taken before the picker and the decode. A replacement that
      // begins while the file decodes (another Open, a drop, a New, a recovery) overtakes this Open, and
      // `setImageFromUpload` then opens nothing instead of replacing the newer document.
      const startedAtRevision = documentImportRevision();
      const data = await openLoadImageDialog({
        isWanted: () => documentImportRevision() === startedAtRevision,
        reservation,
      });
      if (data) {
        setImporting(true);
        try {
          const publish = (
            guard: () => ReplacementApproval | undefined,
            isLive: () => boolean,
            runAsOwner: <T>(fn: () => T) => T,
            receipt?: ResultReceipt
          ) =>
            setImageFromUpload(data, {
              startedAtRevision,
              approval: guard(),
              callerIsLive: isLive,
              runAsOwner,
              receipt,
            });
          if (await publishUpload(data, publish)) onComplete?.();
        } finally {
          setImporting(false);
        }
      }
    } catch (cause) {
      console.error('Failed to open file:', cause);
      setError('Could not open the image. Please try again.');
    } finally {
      busy.current = false;
      reservation.release();
    }
  };

  return { createPreset, openCustom, openFile, customDialogOpen, importing, error };
}
