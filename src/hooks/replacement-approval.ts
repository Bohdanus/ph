import type { ReplacementApproval } from '../contexts/UnsavedChangesContext.tsx';
import { documentImportRevision } from './useApp.ts';

/**
 * The point of no return of a replacement the user agreed to before a dialog or a picker (PEWORK-1650). The yes covers only the
 * content it was asked about, so it is read again here, after the wait, and a document that changed meanwhile is asked about
 * again (nothing is asked when the answer still holds); a replacement that began meanwhile, which moved the import revision,
 * wins and this one is dropped. `apply` runs in the same task that last saw the approval current, so nothing can intervene.
 *
 * `callerIsLive` is the command's own authority to go on (the custody it holds), asked before every check of the approval, so a
 * command whose custody ended meanwhile (its lane was torn down and another command may hold the custody) applies nothing and
 * asks nothing, including after a renewed consent (PEWORK-1672).
 *
 * Resolves `true` when `apply` ran.
 */
export async function applyApprovedReplacement(
  approval: ReplacementApproval,
  startedAtRevision: number,
  apply: () => void,
  callerIsLive: () => boolean = () => true
): Promise<boolean> {
  for (;;) {
    if (!callerIsLive() || documentImportRevision() !== startedAtRevision) return false;
    if (approval.isCurrent()) {
      apply();
      return true;
    }
    if (!(await approval.renew())) return false;
  }
}
