import type { LayerId } from '../../contexts/layer-types';
import type { FilterGraph } from '../../filters/types';
import { layerFilterStates } from './LayerFilters';
import { FilterGraphImpl } from '../../filters/graph/FilterGraph';
import { filterTemplates } from '../../filters/graph/FilterTemplates';
import {
  ADD_FILTER_ACTION,
  REMOVE_FILTER_ACTION,
  UPDATE_FILTER_ACTION,
  REORDER_FILTERS_ACTION,
  TOGGLE_FILTER_ACTION,
} from '../../util/constants';
import type { ActionType } from '../../util/constants';

export interface FilterHistoryEntry {
  actionType: ActionType;
  layerId: LayerId;
  filterId?: string;
  filterType?: string;
  filterParams?: Record<string, unknown>;
  previousGraph?: FilterGraph;
  newGraph?: FilterGraph;
  filterIds?: string[];
  timestamp: number;
}

const filterHistoryStack: FilterHistoryEntry[] = [];
const MAX_HISTORY_SIZE = 50;

export function recordFilterAdd(
  layerId: LayerId,
  filterId: string,
  filterType: string,
  filterParams: Record<string, unknown>,
  previousGraph: FilterGraph,
  newGraph: FilterGraph
): void {
  filterHistoryStack.push({
    actionType: ADD_FILTER_ACTION,
    layerId,
    filterId,
    filterType,
    filterParams,
    previousGraph,
    newGraph,
    timestamp: Date.now(),
  });
  trimHistory();
}

export function recordFilterRemove(
  layerId: LayerId,
  filterId: string,
  previousGraph: FilterGraph,
  newGraph: FilterGraph
): void {
  filterHistoryStack.push({
    actionType: REMOVE_FILTER_ACTION,
    layerId,
    filterId,
    previousGraph,
    newGraph,
    timestamp: Date.now(),
  });
  trimHistory();
}

export function recordFilterUpdate(
  layerId: LayerId,
  filterId: string,
  filterParams: Record<string, unknown>,
  previousGraph: FilterGraph,
  newGraph: FilterGraph
): void {
  filterHistoryStack.push({
    actionType: UPDATE_FILTER_ACTION,
    layerId,
    filterId,
    filterParams,
    previousGraph,
    newGraph,
    timestamp: Date.now(),
  });
  trimHistory();
}

export function recordFilterReorder(
  layerId: LayerId,
  filterIds: string[],
  previousGraph: FilterGraph,
  newGraph: FilterGraph
): void {
  filterHistoryStack.push({
    actionType: REORDER_FILTERS_ACTION,
    layerId,
    filterIds,
    previousGraph,
    newGraph,
    timestamp: Date.now(),
  });
  trimHistory();
}

export function recordFilterToggle(
  layerId: LayerId,
  filterId: string,
  enabled: boolean,
  previousGraph: FilterGraph,
  newGraph: FilterGraph
): void {
  filterHistoryStack.push({
    actionType: TOGGLE_FILTER_ACTION,
    layerId,
    filterId,
    filterParams: { enabled },
    previousGraph,
    newGraph,
    timestamp: Date.now(),
  });
  trimHistory();
}

export function undoFilterAction(): FilterHistoryEntry | null {
  return filterHistoryStack.pop() || null;
}

export function getFilterHistory(): FilterHistoryEntry[] {
  return [...filterHistoryStack];
}

export function clearFilterHistory(): void {
  filterHistoryStack.length = 0;
}

function trimHistory(): void {
  while (filterHistoryStack.length > MAX_HISTORY_SIZE) {
    filterHistoryStack.shift();
  }
}

export function createFilterUndoRedoManager() {
  return {
    recordAdd: recordFilterAdd,
    recordRemove: recordFilterRemove,
    recordUpdate: recordFilterUpdate,
    recordReorder: recordFilterReorder,
    recordToggle: recordFilterToggle,
    undo: undoFilterAction,
    getHistory: getFilterHistory,
    clear: clearFilterHistory,
  };
}

export function applyFilterHistoryEntry(entry: FilterHistoryEntry): FilterGraph | null {
  if (!entry.previousGraph || !entry.newGraph) return null;

  const state = layerFilterStates.get(entry.layerId);
  if (!state) return null;

  const graphImpl = FilterGraphImpl.deserialize(JSON.stringify(entry.previousGraph), filterTemplates);
  state.graphImpl = graphImpl;
  state.graph = graphImpl.getGraph();
  state.isDirty = true;

  return entry.previousGraph;
}

export function canUndoFilter(): boolean {
  return filterHistoryStack.length > 0;
}

export function getLastFilterAction(): FilterHistoryEntry | null {
  return filterHistoryStack[filterHistoryStack.length - 1] || null;
}
