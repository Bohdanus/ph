import { useLayoutEffect, useRef } from 'react';
import { useStore } from '../../contexts/StoreContext.tsx';
import {
  clearCommandStatus,
  commandStatusScope,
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
  const previousScope = useRef(scope);
  useLayoutEffect(() => {
    const left = previousScope.current;
    previousScope.current = scope;
    if (left !== scope) retireCommandStatusFor(left);
    // Published after retiring, so a late report for a scope already left is refused instead of stored.
    setCommittedCommandScope(scope);
  }, [scope]);
  // No footer, no document on screen: a reason must not be waiting when one comes back (PEWORK-1443).
  useLayoutEffect(
    () => () => {
      setCommittedCommandScope(null);
      clearCommandStatus();
    },
    []
  );
  if (!status) return null;
  if (status.scope !== scope) return null;
  // `leading-[18px]` plus the 1px border is the 20px line of the text beside it, so the footer, and
  // with it the workspace above, keeps its height when a reason appears. Below `md` it wraps instead of
  // truncating: there is no hover to read the rest of the sentence.
  return (
    <span
      aria-live="polite"
      className="min-w-0 truncate rounded border border-amber-200 bg-amber-50 px-2 text-sm leading-[18px] text-amber-900 max-md:overflow-visible max-md:whitespace-normal max-md:py-1 max-md:shadow dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200 max-md:dark:bg-amber-950"
      data-code={status.refusal.code}
      data-testid="footer-command-status"
      role="status"
      title={status.refusal.message}
    >
      {status.refusal.message}
    </span>
  );
};

/**
 * Below `md` the footer shows only a refusal, and only while there is one (PEWORK-1347). It floats under the header,
 * where neither the tool sheet, the bar nor the carousel can cover it, so nothing changes size, and touches pass
 * through it. It is above the sheet, which reaches that high in landscape, and below the drawers and dialogs.
 */
const MOBILE_NOTICE_ONLY =
  'max-md:not-has-[[data-testid=footer-command-status]]:hidden max-md:pointer-events-none max-md:fixed max-md:inset-x-0 max-md:top-14 max-md:z-[45] max-md:border-0 max-md:bg-transparent max-md:py-0 max-md:dark:bg-transparent';

const Footer = () => {
  const [{ hasImage, totalSize }] = useStore();
  const { width, height } = totalSize;

  return (
    <footer
      data-chrome="footer"
      className={`mt-auto border-t border-gray-200 bg-gray-100 py-2 dark:border-gray-700 dark:bg-gray-800 [grid-area:footer] ${MOBILE_NOTICE_ONLY}`}
    >
      <div className="flex items-center justify-between px-2">
        <div className="flex min-w-0 items-center gap-4 max-md:[&>:not([data-testid=footer-command-status])]:hidden">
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
        <span className="shrink-0 whitespace-nowrap text-sm text-gray-600 max-md:hidden dark:text-gray-300">
          © 2025 Photo App
        </span>
      </div>
    </footer>
  );
};

export default Footer;
