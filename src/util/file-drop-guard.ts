/** Where a dragged file is taken: the canvas, which marks itself, and enabled file inputs. */
const ACCEPTS_FILES = '[data-file-drop-target], input[type="file"]:enabled';

const acceptsFiles = (target: EventTarget | null) => {
  if (!(target instanceof Node)) return false;
  const element = target instanceof Element ? target : target.parentElement;
  return !!element?.closest(ACCEPTS_FILES);
};

/**
 * Refuses a file dragged anywhere else, which the browser would otherwise open in place of the editor (PEWORK-1421).
 * Other drags are left alone. Returns the removal.
 */
export function guardStrayFileDrops(): () => void {
  const refuse = (event: DragEvent) => {
    const transfer = event.dataTransfer;
    if (!transfer?.types.includes('Files') || acceptsFiles(event.target)) return;
    event.preventDefault();
    transfer.dropEffect = 'none';
  };
  // Capture: some panel handlers stop propagation before a bubbling listener would hear the drag.
  window.addEventListener('dragover', refuse, true);
  window.addEventListener('drop', refuse, true);
  return () => {
    window.removeEventListener('dragover', refuse, true);
    window.removeEventListener('drop', refuse, true);
  };
}
