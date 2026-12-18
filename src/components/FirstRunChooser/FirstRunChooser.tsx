import { useEffect, useRef, type MouseEvent } from 'react';
import { useDialogFocusContainment } from '../../hooks/useDialogFocusContainment.ts';
import { ImageChooserOptions } from '../ImageChooser/ImageChooser.tsx';
import { IMAGE_CHOOSER_DESCRIPTION } from '../ImageChooser/imageChooserPresets.ts';
import { useImageChooser, type ImageChooserController } from '../ImageChooser/useImageChooser.ts';

/**
 * A second click of the visitor's double-click on "Start" lands on this modal, because the landing page is
 * replaced by the editor between the two clicks. A click that is the continuation of a multi-click and arrives
 * this soon after the modal opened is not a choice.
 */
const OPENING_MULTI_CLICK_WINDOW_MS = 600;

function FirstRunDialog({ chooser, onDismiss }: { chooser: ImageChooserController; onDismiss: () => void }) {
  const openedAt = useRef(0);
  const customButtonRef = useRef<HTMLButtonElement>(null);
  // Dismissing while a picked file is being turned into the document would let the image appear under an editor
  // the visitor believes is empty, so the dismissal waits for the decode.
  const dismiss = () => {
    if (!chooser.importing) onDismiss();
  };
  const { panelRef, handleKeyDown } = useDialogFocusContainment({ onEscape: dismiss });

  // The shared hook focuses the first control in document order, which is the close button. The primary action is
  // the better landing point, and it is also where focus returns after the New dialog is cancelled.
  useEffect(() => {
    openedAt.current = performance.now();
    customButtonRef.current?.focus();
  }, []);

  const swallowOpeningMultiClick = (event: MouseEvent) => {
    if (event.detail > 1 && performance.now() - openedAt.current < OPENING_MULTI_CLICK_WINDOW_MS) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  return (
    <div
      ref={panelRef}
      onClickCapture={swallowOpeningMultiClick}
      onKeyDown={handleKeyDown}
      role="dialog"
      aria-modal="true"
      aria-labelledby="first-run-chooser-title"
      data-testid="first-run-chooser"
      className="fixed inset-0 z-[1040] flex items-center justify-center overflow-y-auto p-4 outline-none"
    >
      <div className="fixed inset-0 bg-black/40" onClick={dismiss} aria-hidden="true" />
      <section className="relative my-auto flex max-h-[90vh] w-full max-w-3xl flex-col gap-6 overflow-y-auto rounded-lg bg-white p-6 text-gray-900 shadow-lg dark:bg-gray-800 dark:text-gray-100">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-2xl font-semibold tracking-tight" id="first-run-chooser-title">
              Create a new image
            </h2>
            <p className="mt-2 max-w-xl text-sm text-gray-600 dark:text-gray-300">{IMAGE_CHOOSER_DESCRIPTION}</p>
          </div>
          <button
            aria-label="Close"
            className="rounded px-2 py-1 text-2xl leading-none text-gray-600 hover:text-gray-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50 dark:text-gray-300 dark:hover:text-white"
            data-testid="first-run-chooser-close-button"
            disabled={chooser.importing}
            onClick={dismiss}
            type="button"
          >
            ×
          </button>
        </div>
        <ImageChooserOptions chooser={chooser} customButtonRef={customButtonRef} />
      </section>
    </div>
  );
}

/**
 * The one-time modal that follows the landing page's Start: the empty editor's new-image chooser in a dialog.
 *
 * It is mounted by the persistent editor shell, so the landing page unmounting cannot destroy it, and it uses
 * the editor's own providers: no second file input, history or store. The actions are held here, above the
 * dialog, so they survive the dialog stepping aside for the New dialog it hands over to; the New dialog is then
 * the only modal on screen, and a cancel brings this one back.
 *
 * `onClose` is called for a dismissal and for a completion alike. The host decides nothing else from it: the
 * landing flag was stored when Start was clicked, so neither outcome changes what a later visit shows. Where
 * focus goes afterwards is the host's too, because only the host knows whether the empty editor is still there.
 */
export function FirstRunChooser({ onClose }: { onClose: () => void }) {
  const chooser = useImageChooser({ onComplete: onClose });
  if (chooser.customDialogOpen) return null;
  return <FirstRunDialog chooser={chooser} onDismiss={onClose} />;
}
