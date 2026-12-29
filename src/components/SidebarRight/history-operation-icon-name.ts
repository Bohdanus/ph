import type { HistoryItem } from '../../contexts/history-types.ts';
import { NEW_LAYER_ACTION, SELECTION_ACTION, TOOL_ACTION } from '../../util/constants.ts';
import { toolIcons } from '../SidebarLeft/toolIcons.tsx';

/** The toolbox glyph for a selection change, which no single tool owns. */
const SELECTION_ICON_NAME = 'rectangular-selection';

/** The tool a state was made with, named the way `getHistoryItemTitle` names it, or null when no tool made it. */
function operationToolName(item: HistoryItem): string | null {
  const { actionName, args, layerSource } = item;
  if (layerSource?.kind === 'tool') return layerSource.args.toolName;
  if (actionName === TOOL_ACTION || actionName === NEW_LAYER_ACTION) {
    const toolName = (args as { toolName?: unknown } | null | undefined)?.toolName;
    return typeof toolName === 'string' ? toolName : null;
  }
  return null;
}

/**
 * The name of the toolbox glyph that stands for one history state, or null when the state has none and the
 * panel draws its generic glyph. Only names the toolbox really has are returned, so a tool added later shows
 * the generic glyph until it gets an icon, and a name such as `constructor` can never reach the lookup.
 */
export function historyOperationIconName(item: HistoryItem): string | null {
  const name = item.actionName === SELECTION_ACTION ? SELECTION_ICON_NAME : operationToolName(item);
  return name !== null && Object.hasOwn(toolIcons, name) ? name : null;
}
