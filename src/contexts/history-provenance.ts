import {
  SELECTION_ACTION,
  SET_DOCUMENT_FRAME_ACTION,
  SET_LAYER_FILL_OPACITY_ACTION,
  SET_LAYER_OPACITY_ACTION,
  TOOL_ACTION,
} from '../util/constants.ts';
import type { DocumentFrameCommand, DurableEntryProvenance, DurableOperation } from './history-model.ts';
import type { HistoryItem } from './history-types.ts';
import { readSelectionMove } from '../tools/moveSelection.ts';
import { getFilterDefinition, isRegisteredFilterType } from '../filters/filter-registry.ts';

const SELECTION_HISTORY_TITLE = 'selection';

function readDataProperty(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object') return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor?.enumerable && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

export function selectionHistoryTitle(snapshot: unknown): string {
  if (!snapshot || typeof snapshot !== 'object') return SELECTION_HISTORY_TITLE;
  const selections = readDataProperty(snapshot, 'selections');
  if (!Array.isArray(selections)) return SELECTION_HISTORY_TITLE;
  return selections.length === 0 ? 'deselect' : 'change selection';
}

/** The command that wrote a document frame entry, or undefined for a crop, which carries no name. */
function documentFrameCommand(args: unknown): DocumentFrameCommand | undefined {
  const command = readDataProperty(args, 'command');
  return command === 'canvas-size' || command === 'image-size' ? command : undefined;
}

/** The History panel's name for a document frame entry, from its args or its durable provenance. */
export function documentFrameHistoryTitle(source: unknown): string {
  return documentFrameCommand(source)?.replace('-', ' ') ?? 'crop';
}

/**
 * Carries only the legacy identity needed to reproduce a history-panel label.
 * It is metadata for the durable entry, not another replay operation.
 */
export function durableEntryProvenance(item: HistoryItem): DurableEntryProvenance {
  const actionName = readDataProperty(item, 'actionName');
  const layerSource = readDataProperty(item, 'layerSource');
  const sourceKind = readDataProperty(layerSource, 'kind');
  const sourceToolName =
    sourceKind === 'tool'
      ? readDataProperty(readDataProperty(layerSource, 'args'), 'toolName')
      : actionName === TOOL_ACTION
        ? readDataProperty(readDataProperty(item, 'args'), 'toolName')
        : undefined;
  const toolName = typeof sourceToolName === 'string' ? sourceToolName : undefined;
  const command =
    actionName === SET_DOCUMENT_FRAME_ACTION ? documentFrameCommand(readDataProperty(item, 'args')) : undefined;
  return Object.freeze({
    actionName: actionName as HistoryItem['actionName'],
    ...(toolName !== undefined ? { toolName } : {}),
    ...(command !== undefined ? { command } : {}),
  });
}

/**
 * The History panel's name for a tool's args (PEWORK-245): the filter's label for a version 2
 * filter stack of exactly one filter, which is what a filter command's dialog applies ("Gaussian
 * Blur"); otherwise the tool's name, as before, so a Filter Gallery state is still "filter".
 * Derived from the stored args alone, so the legacy row and the durable entry name it the same.
 */
export function toolArgsHistoryTitle(args: unknown): string | undefined {
  const toolName = readDataProperty(args, 'toolName');
  if (typeof toolName !== 'string') return undefined;
  if (readSelectionMove(args)) return 'move selection';
  if (toolName !== 'filter') return toolName;
  const stack = readDataProperty(args, 'stack');
  const filters = readDataProperty(stack, 'filters');
  if (readDataProperty(stack, 'version') !== 2 || !Array.isArray(filters) || filters.length !== 1) return toolName;
  const type = readDataProperty(filters[0], 'type');
  return isRegisteredFilterType(type) ? getFilterDefinition(type).label : toolName;
}

/**
 * The durable equivalent of `getHistoryItemTitle`. A bare TOOL_ACTION remains
 * untitled, matching the legacy panel rather than inventing the word "tool".
 * A raster processor's entry is named from its stored args (`toolArgsHistoryTitle`), as the
 * legacy row is.
 */
export function durableEntryTitle(
  provenance: DurableEntryProvenance,
  operation?: DurableOperation
): string | undefined {
  if (provenance.toolName !== undefined) {
    return operation?.kind === 'apply-raster-processor' && provenance.actionName === TOOL_ACTION
      ? toolArgsHistoryTitle(operation.args)
      : provenance.toolName;
  }
  if (provenance.actionName === TOOL_ACTION) return undefined;
  if (provenance.actionName === SET_DOCUMENT_FRAME_ACTION) return documentFrameHistoryTitle(provenance);
  if (provenance.actionName === SELECTION_ACTION) {
    if (operation?.kind === 'set-selection') return selectionHistoryTitle(operation.after);
    return SELECTION_HISTORY_TITLE;
  }
  if (provenance.actionName === SET_LAYER_OPACITY_ACTION) return 'set layer opacity';
  if (provenance.actionName === SET_LAYER_FILL_OPACITY_ACTION) return 'set layer fill opacity';
  return provenance.actionName;
}
