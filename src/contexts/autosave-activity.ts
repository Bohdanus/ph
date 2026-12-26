/** Whether an autosave is encoding or writing. It then holds document-sized buffers that nothing charges. */
let running = 0;

/** The returned function ends this one activity; calling it again does nothing. */
export function beginAutosaveActivity(): () => void {
  running += 1;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    running -= 1;
  };
}

export const isAutosaveRunning = () => running > 0;
