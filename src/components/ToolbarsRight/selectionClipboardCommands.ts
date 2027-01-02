/**
 * Copy and Paste as a toolbar button runs them (PEWORK-2294). React ignores what a click handler returns, so a failure
 * has to stop here: it is logged once and the command is not tried again, and nothing else is pasted in its place.
 */

/** A `false` answer is a refusal the command may already have explained; the log line is what the button always wrote. */
export function copyFromToolbar(copy: () => boolean, failure: string): void {
  try {
    if (!copy()) console.error(failure);
  } catch (error) {
    console.error(failure, error);
  }
}

export async function pasteFromToolbar(paste: () => Promise<boolean>): Promise<void> {
  try {
    await paste();
  } catch (error) {
    console.error('Failed to paste the selection', error);
  }
}
