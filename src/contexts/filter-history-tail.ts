import { TOOL_ACTION } from '../util/constants.ts';
import type { HistoryItem } from './history-types.ts';
import type { HistoryTimeline } from './history-timeline.ts';

/** Ownership of the last entry of one live filter session. */
export type FilterHistoryTail = Readonly<{
  entryId: string;
  layerId: string;
  branchRevision: number;
  cursor: number;
}>;

/** Replace only an unchanged, active tail. Never truncate a redo branch. */
export function replaceFilterHistoryTail(
  timeline: HistoryTimeline,
  expected: FilterHistoryTail,
  entry: HistoryItem
): HistoryTimeline | null {
  const prior = timeline.entries[timeline.cursor];
  const isFilter = (item: HistoryItem | undefined) =>
    item?.actionName === TOOL_ACTION &&
    item.layerId === expected.layerId &&
    (item.args as { toolName?: string } | undefined)?.toolName === 'filter' &&
    !item.disabled;
  if (
    timeline.cursor !== expected.cursor ||
    timeline.cursor !== timeline.entries.length - 1 ||
    timeline.branchRevision !== expected.branchRevision ||
    prior?.id !== expected.entryId ||
    entry.id !== expected.entryId ||
    !isFilter(prior) ||
    !isFilter(entry)
  )
    return null;
  const entries = [...timeline.entries];
  entries[timeline.cursor] = entry;
  return { entries, cursor: timeline.cursor, branchRevision: timeline.branchRevision + 1 };
}
