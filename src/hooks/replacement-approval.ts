import type { ReplacementApproval } from '../contexts/UnsavedChangesContext.tsx';
import { documentImportRevision } from './useApp.ts';

/**
 * The point of no return of a replacement the user agreed to before a dialog or a picker (PEWORK-1650). The yes covers only the
 * content it was asked about, so it is read again here, after the wait, and a document that changed meanwhile is asked about
 * again (nothing is asked when the answer still holds); a replacement that began meanwhile, which moved the import revision,
 * wins and this one is dropped. `apply` runs in the same task that last saw the approval current, so nothing can intervene.
 *
 * Resolves `true` when `apply` ran.
 */
export async function applyApprovedReplacement(
  approval: ReplacementApproval,
  startedAtRevision: number,
  apply: () => void
): Promise<boolean> {
  for (;;) {
    if (documentImportRevision() !== startedAtRevision) return false;
    if (approval.isCurrent()) {
      apply();
      return true;
    }
    if (!(await approval.renew())) return false;
  }
}
