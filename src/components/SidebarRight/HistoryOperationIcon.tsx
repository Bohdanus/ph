import type { HistoryItem } from '../../contexts/history-types.ts';
import { toolIcons } from '../SidebarLeft/toolIcons.tsx';
import { historyOperationIconName } from './history-operation-icon-name.ts';

/** The glyph for a state that no toolbox icon stands for: an outlined page with a folded corner. */
function GenericOperationGlyph() {
  return (
    <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" aria-hidden="true" focusable="false">
      <path d="M7 3h7l4 4v14H7z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />
      <path d="M14 3v4h4" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

/**
 * The small operation glyph at the left of a History row. It reuses the toolbox's own SVG assets, so it
 * allocates no raster and carries no per-entry thumbnail, and it is decoration only: the row's label names the
 * operation, so the glyph is hidden from assistive technology. `data-history-operation` names the glyph drawn.
 */
export function HistoryOperationIcon({ item }: { item: HistoryItem }) {
  const name = historyOperationIconName(item);
  const Icon = name === null ? null : toolIcons[name as keyof typeof toolIcons];
  return (
    <span
      aria-hidden="true"
      data-history-operation={name ?? 'generic'}
      className="grid h-5 w-5 shrink-0 place-items-center text-gray-600 dark:text-gray-300 [&>svg]:h-5 [&>svg]:w-5"
    >
      {Icon ? <Icon title="" /> : <GenericOperationGlyph />}
    </span>
  );
}
