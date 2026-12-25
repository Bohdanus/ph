import { useEffect, useRef } from 'react';
import { useStore } from '../../contexts/StoreContext.tsx';
import {
  commandStatusScope,
  documentStatusScope,
  retireCommandStatusFor,
  setCommittedCommandScope,
  useCommandStatus,
} from '../../hooks/command-status-store.ts';
import DevStatusStrip from '../DevStatusStrip/DevStatusStrip.tsx';

/**
 * The last refusal of a panel-less command (`mod+I` / `Image ▸ Adjustments ▸ Invert`), shown while
 * the document, its history position and the active layer are the ones it was reported for. See
 * `command-status-store.ts` for why the footer is where it goes.
 */
const CommandStatus = () => {
  const [{ documentId, documentRevision, branchRevision, historyIndex, activeLayerId }] = useStore();
  const status = useCommandStatus();
  const scope = commandStatusScope({ documentId, documentRevision, branchRevision, historyIndex, activeLayerId });
  // Leaving the scope a reason was reported in retires it (PEWORK-606). Without this the reason only hides, and
  // comes back when the scope does: select layer B then A again, or undo then redo, with no command run.
  // Committed scope only (an effect), and only the scope just left, so a reason already reported for the new
  // scope is kept.
  const documentScope = documentStatusScope({ documentId, documentRevision });
  const previousScope = useRef(scope);
  const previousDocumentScope = useRef(documentScope);
  useEffect(() => {
    const left = previousScope.current;
    previousScope.current = scope;
    if (left !== scope) retireCommandStatusFor(left);
    const leftDocument = previousDocumentScope.current;
    previousDocumentScope.current = documentScope;
    if (leftDocument !== documentScope) retireCommandStatusFor(leftDocument);
    // Published after retiring, so a late report for a scope already left is refused instead of stored.
    setCommittedCommandScope(scope, documentScope);
  }, [scope, documentScope]);
  useEffect(() => () => setCommittedCommandScope(null), []);
  if (!status) return null;
  if (status.scope !== scope && status.scope !== documentScope) return null;
  // `leading-[18px]` plus the 1px border is the 20px line of the text beside it, so the footer, and
  // with it the workspace above, keeps its height when a reason appears.
  return (
    <span
      aria-live="polite"
      className="min-w-0 truncate rounded border border-amber-200 bg-amber-50 px-2 text-sm leading-[18px] text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200"
      data-code={status.refusal.code}
      data-testid="footer-command-status"
      role="status"
      title={status.refusal.message}
    >
      {status.refusal.message}
    </span>
  );
};

const Footer = () => {
  const [{ hasImage, totalSize }] = useStore();
  const { width, height } = totalSize;

  return (
    <footer
      data-chrome="footer"
      className="mt-auto border-t border-gray-200 bg-gray-100 py-2 dark:border-gray-700 dark:bg-gray-800 max-md:hidden [grid-area:footer]"
    >
      <div className="flex items-center justify-between px-2">
        <div className="flex min-w-0 items-center gap-4">
          {hasImage && width > 0 && height > 0 && (
            <span
              data-testid="footer-dimensions"
              className="shrink-0 whitespace-nowrap text-sm text-gray-600 dark:text-gray-300"
            >
              Dimensions: {width} × {height} px
            </span>
          )}
          {hasImage && <CommandStatus />}
          <DevStatusStrip />
        </div>
        {/* gray-500 measured 4.39:1 against the footer, under WCAG AA's 4.5:1. */}
        <span className="shrink-0 whitespace-nowrap text-sm text-gray-600 dark:text-gray-300">© 2025 Photo App</span>
      </div>
    </footer>
  );
};

export default Footer;
