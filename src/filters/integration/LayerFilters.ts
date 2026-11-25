import type { Layer, LayerId, BitmapSource } from '../../contexts/layer-types';
import type { FilterGraph, FilterPipelineResult, FilterParam } from '../../filters/types';
import { FilterPipeline } from '../../filters/webgl/FilterPipeline';
import { FilterGraphImpl } from '../../filters/graph/FilterGraph';
import { filterTemplates } from '../../filters/graph/FilterTemplates';
import {
  startPreviewSession,
  getPreviewSession,
  updatePreviewGraph,
  cancelPreviewSession,
  commitPreviewSession,
  isPreviewActive,
  applyParamsToGraph,
  toggleFilterEnabled,
  reorderFilters,
  removeFilterFromGraph,
  createFilterGraphForPreview,
} from './FilterSnapshots';
import {
  recordFilterAdd,
  recordFilterRemove,
  recordFilterUpdate,
  recordFilterReorder,
  recordFilterToggle,
} from './FilterHistory';

export interface SmartFilter {
  id: string;
  type: string;
  label: string;
  enabled: boolean;
  opacity: number;
  blendMode: string;
  maskSource: 'none' | 'layer' | 'selection' | 'custom';
  maskBitmap: BitmapSource | null;
  params: Record<string, FilterParam>;
  graphNodeId: string;
}

export interface LayerFilterState {
  graphImpl: FilterGraphImpl;
  graph: FilterGraph;
  smartFilters: SmartFilter[];
  bakedBitmap: BitmapSource | null;
  bakedRevision: number;
  isDirty: boolean;
  proxyBitmap: ImageBitmap | null;
  proxyRevision: number;
}

export const layerFilterStates = new Map<LayerId, LayerFilterState>();

export function getLayerFilterState(layerId: LayerId): LayerFilterState {
  let state = layerFilterStates.get(layerId);
  if (!state) {
    const graphImpl = new FilterGraphImpl(filterTemplates);
    state = {
      graphImpl,
      graph: graphImpl.getGraph(),
      smartFilters: [],
      bakedBitmap: null,
      bakedRevision: -1,
      isDirty: true,
      proxyBitmap: null,
      proxyRevision: -1,
    };
    layerFilterStates.set(layerId, state);
  }
  return state;
}

export function setLayerFilterState(layerId: LayerId, state: LayerFilterState): void {
  layerFilterStates.set(layerId, state);
}

export function removeLayerFilterState(layerId: LayerId): void {
  layerFilterStates.delete(layerId);
}

export function createSmartFilter(type: string, params: Record<string, unknown> = {}): SmartFilter {
  const template = filterTemplates.get(type as any);
  const filterParams: Record<string, FilterParam> = {};

  if (template) {
    for (const spec of template.params) {
      const paramValue = params[spec.name];
      filterParams[spec.name] = {
        value: (paramValue ?? spec.defaultValue) as string | number | boolean | number[],
        min: spec.min,
        max: spec.max,
        step: spec.step,
        label: spec.label,
        type: spec.type,
        options: spec.options,
      };
    }
  } else {
    // Fallback for unknown types
    for (const [key, value] of Object.entries(params)) {
      filterParams[key] = {
        value: value as string | number | boolean | number[],
        label: key,
        type: 'slider',
      };
    }
  }

  return {
    id: `sf-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
    type,
    label: template?.label || type,
    enabled: true,
    opacity: 1,
    blendMode: 'normal',
    maskSource: 'none' as const,
    maskBitmap: null,
    params: filterParams,
    graphNodeId: '',
  };
}

export function addSmartFilter(
  layerId: LayerId,
  filter: Omit<SmartFilter, 'params'> & { params?: Record<string, unknown> }
): LayerFilterState {
  const state = getLayerFilterState(layerId);
  const previousGraph = JSON.parse(JSON.stringify(state.graph));

  const smartFilter = createSmartFilter(filter.type, filter.params);
  Object.assign(smartFilter, {
    id: filter.id,
    enabled: filter.enabled,
    opacity: filter.opacity,
    blendMode: filter.blendMode,
  });

  const graphImpl = state.graphImpl;

  const node = graphImpl.addNode(smartFilter.type as any);
  if (node) {
    smartFilter.graphNodeId = node.id;
    for (const [key, value] of Object.entries(smartFilter.params)) {
      if (node.params[key]) {
        node.params[key].value = value.value;
      }
    }
    node.dirty = true;

    const outputNodeId = graphImpl.getGraph().outputNodeId;
    if (outputNodeId) {
      graphImpl.connect(node.id, `${node.id}-out`, outputNodeId, `${outputNodeId}-in`);
    }
  }

  state.graph = graphImpl.getGraph();
  state.smartFilters.push(smartFilter);
  state.isDirty = true;
  state.bakedRevision++;

  const newGraph = JSON.parse(JSON.stringify(state.graph));
  recordFilterAdd(layerId, smartFilter.id, smartFilter.type, smartFilter.params, previousGraph, newGraph);

  return state;
}

export function removeSmartFilter(layerId: LayerId, filterId: string): LayerFilterState | null {
  const state = getLayerFilterState(layerId);
  const previousGraph = JSON.parse(JSON.stringify(state.graph));
  const filterIndex = state.smartFilters.findIndex((f) => f.id === filterId);
  if (filterIndex === -1) return null;

  const filter = state.smartFilters[filterIndex];
  const graphImpl = state.graphImpl;

  if (filter.graphNodeId) {
    graphImpl.removeNode(filter.graphNodeId);
  }

  state.smartFilters.splice(filterIndex, 1);
  state.graph = graphImpl.getGraph();
  state.isDirty = true;
  state.bakedRevision++;

  const newGraph = JSON.parse(JSON.stringify(state.graph));
  recordFilterRemove(layerId, filterId, previousGraph, newGraph);

  return state;
}

export function updateSmartFilterParams(
  layerId: LayerId,
  filterId: string,
  params: Record<string, unknown>
): LayerFilterState | null {
  const state = getLayerFilterState(layerId);
  const previousGraph = JSON.parse(JSON.stringify(state.graph));
  const filter = state.smartFilters.find((f) => f.id === filterId);
  if (!filter) return null;

  const graphImpl = state.graphImpl;

  if (filter.graphNodeId) {
    graphImpl.updateNodeParams(filter.graphNodeId, params as any);
  }

  // Update filter params with proper FilterParam structure
  for (const [key, value] of Object.entries(params)) {
    if (filter.params[key]) {
      filter.params[key].value = value as string | number | boolean | number[];
    }
  }

  state.graph = graphImpl.getGraph();
  state.isDirty = true;
  state.bakedRevision++;

  const newGraph = JSON.parse(JSON.stringify(state.graph));
  recordFilterUpdate(layerId, filterId, params, previousGraph, newGraph);

  return state;
}

export function reorderSmartFilters(layerId: LayerId, filterIds: string[]): LayerFilterState | null {
  const state = getLayerFilterState(layerId);
  const previousGraph = JSON.parse(JSON.stringify(state.graph));
  const newFilters = filterIds.map((id) => state.smartFilters.find((f) => f.id === id)!).filter(Boolean);

  const graphImpl = state.graphImpl;

  const outputNodeId = graphImpl.getGraph().outputNodeId;
  let prevNodeId = graphImpl.getGraph().inputNodeId;

  for (const filter of newFilters) {
    if (filter.graphNodeId && prevNodeId) {
      graphImpl.connect(prevNodeId, `${prevNodeId}-out`, filter.graphNodeId, `${filter.graphNodeId}-in`);
      prevNodeId = filter.graphNodeId;
    }
  }

  if (prevNodeId && outputNodeId) {
    graphImpl.connect(prevNodeId, `${prevNodeId}-out`, outputNodeId, `${outputNodeId}-in`);
  }

  state.smartFilters = newFilters;
  state.graph = graphImpl.getGraph();
  state.isDirty = true;
  state.bakedRevision++;

  const newGraph = JSON.parse(JSON.stringify(state.graph));
  recordFilterReorder(layerId, filterIds, previousGraph, newGraph);

  return state;
}

export function setFilterEnabled(layerId: LayerId, filterId: string, enabled: boolean): LayerFilterState | null {
  const state = getLayerFilterState(layerId);
  const previousGraph = JSON.parse(JSON.stringify(state.graph));
  const filter = state.smartFilters.find((f) => f.id === filterId);
  if (!filter) return null;

  const graphImpl = state.graphImpl;

  if (filter.graphNodeId) {
    graphImpl.setNodeEnabled(filter.graphNodeId, enabled);
  }

  filter.enabled = enabled;
  state.graph = graphImpl.getGraph();
  state.isDirty = true;
  state.bakedRevision++;

  const newGraph = JSON.parse(JSON.stringify(state.graph));
  recordFilterToggle(layerId, filterId, enabled, previousGraph, newGraph);

  return state;
}

export async function renderLayerFilters(layer: Layer, proxyLevel = 0): Promise<FilterPipelineResult | null> {
  const state = getLayerFilterState(layer.id);
  if (state.smartFilters.length === 0) return null;

  const pipeline = new FilterPipeline((window as any).__filterRenderer!, {
    width: layer.pos.width,
    height: layer.pos.height,
    proxyLevel,
    useFloatTextures: true,
  });

  pipeline.setGraph(state.graphImpl);

  if (layer.bitmap) {
    pipeline.setSource(layer.bitmap);
  } else {
    console.warn('Layer has no bitmap to filter');
    return null;
  }

  const result = await pipeline.render(proxyLevel > 0);

  if (proxyLevel > 0) {
    state.proxyBitmap = result.outputTexture as ImageBitmap;
    state.proxyRevision = state.bakedRevision;
  } else {
    state.bakedBitmap = result.outputTexture as BitmapSource;
    state.bakedRevision++;
    state.isDirty = false;
  }

  return result;
}

export function renderLayerFiltersSync(layer: Layer, proxyLevel = 0): FilterPipelineResult | null {
  const state = getLayerFilterState(layer.id);
  if (state.smartFilters.length === 0) return null;

  const pipeline = new FilterPipeline((window as any).__filterRenderer!, {
    width: layer.pos.width,
    height: layer.pos.height,
    proxyLevel,
    useFloatTextures: true,
  });

  pipeline.setGraph(state.graphImpl);

  if (layer.bitmap) {
    pipeline.setSource(layer.bitmap);
  } else {
    console.warn('Layer has no bitmap to filter');
    return null;
  }

  const result = pipeline.renderSync(proxyLevel > 0);

  if (proxyLevel > 0) {
    state.proxyBitmap = result.outputTexture as ImageBitmap;
    state.proxyRevision = state.bakedRevision;
  } else {
    state.bakedBitmap = result.outputTexture as BitmapSource;
    state.bakedRevision++;
    state.isDirty = false;
  }

  return result;
}

export async function commitLayerFilters(layer: Layer): Promise<boolean> {
  const state = getLayerFilterState(layer.id);
  if (!state.isDirty) return true;

  const result = await renderLayerFilters(layer, 0);
  if (!result) return false;

  state.bakedBitmap = result.outputTexture as BitmapSource;
  state.isDirty = false;

  return true;
}

export function getLayerFilterGraph(layerId: LayerId): FilterGraph | null {
  const state = layerFilterStates.get(layerId);
  return state?.graphImpl.getGraph() || null;
}

export function setLayerFilterGraph(layerId: LayerId, graph: FilterGraph): void {
  const state = getLayerFilterState(layerId);
  const graphImpl = FilterGraphImpl.deserialize(JSON.stringify(graph), filterTemplates);
  state.graphImpl = graphImpl;
  state.graph = graphImpl.getGraph();
  state.isDirty = true;
}

export function serializeLayerFilters(layerId: LayerId): string | null {
  const state = layerFilterStates.get(layerId);
  if (!state) return null;

  const graphJson = state.graphImpl.serialize();

  return JSON.stringify({
    smartFilters: state.smartFilters.map((f) => ({
      id: f.id,
      type: f.type,
      label: f.label,
      enabled: f.enabled,
      opacity: f.opacity,
      blendMode: f.blendMode,
      params: f.params,
      graphNodeId: f.graphNodeId,
    })),
    graph: JSON.parse(graphJson),
    bakedRevision: state.bakedRevision,
  });
}

export function deserializeLayerFilters(layerId: LayerId, data: string): boolean {
  try {
    const parsed = JSON.parse(data);
    const state = getLayerFilterState(layerId);

    state.smartFilters = parsed.smartFilters || [];
    state.bakedRevision = parsed.bakedRevision || 0;
    state.isDirty = true;

    if (parsed.graph) {
      const graphImpl = FilterGraphImpl.deserialize(JSON.stringify(parsed.graph), filterTemplates);
      state.graphImpl = graphImpl;
      state.graph = graphImpl.getGraph();
    } else {
      const graphImpl = new FilterGraphImpl(filterTemplates);
      state.graphImpl = graphImpl;
      state.graph = graphImpl.getGraph();
    }

    return true;
  } catch (e) {
    console.error('Failed to deserialize layer filters:', e);
    return false;
  }
}

export function createFilterGraphForLayer(layerId: LayerId): FilterGraphImpl {
  const state = getLayerFilterState(layerId);
  return state.graphImpl;
}

export function applyFilterGraphToLayer(
  layer: Layer,
  graph: FilterGraph,
  proxyLevel = 0
): Promise<FilterPipelineResult | null> {
  const state = getLayerFilterState(layer.id);
  const graphImpl = FilterGraphImpl.deserialize(JSON.stringify(graph), filterTemplates);
  state.graphImpl = graphImpl;
  state.graph = graphImpl.getGraph();
  state.isDirty = true;

  return renderLayerFilters(layer, proxyLevel);
}

export function getAllLayerFilterStates(): Map<LayerId, LayerFilterState> {
  return layerFilterStates;
}

export function clearAllLayerFilterStates(): void {
  layerFilterStates.clear();
}

export interface FilterPreviewCallbacks {
  onUpdate: (bitmap: ImageBitmap) => void;
  onComplete: (committed: boolean) => void;
}

export function startFilterPreview(layer: Layer, callbacks: FilterPreviewCallbacks): FilterGraph | null {
  const state = getLayerFilterState(layer.id);
  if (state.smartFilters.length === 0) return null;

  const session = startPreviewSession(layer.id, state.graph, layer.bitmap, callbacks.onUpdate, callbacks.onComplete);

  return session.previewGraph;
}

export function updateFilterPreview(
  layerId: LayerId,
  filterId: string,
  params: Record<string, unknown>
): FilterGraph | null {
  const session = getPreviewSession(layerId);
  if (!session || !session.isActive) return null;

  const newGraph = applyParamsToGraph(session.previewGraph, filterId, params);
  session.previewGraph = newGraph;
  updatePreviewGraph(layerId, newGraph);

  return newGraph;
}

export function toggleFilterPreview(layerId: LayerId, filterId: string, enabled: boolean): FilterGraph | null {
  const session = getPreviewSession(layerId);
  if (!session || !session.isActive) return null;

  const newGraph = toggleFilterEnabled(session.previewGraph, filterId, enabled);
  session.previewGraph = newGraph;
  updatePreviewGraph(layerId, newGraph);

  return newGraph;
}

export function reorderFilterPreview(layerId: LayerId, filterIds: string[]): FilterGraph | null {
  const session = getPreviewSession(layerId);
  if (!session || !session.isActive) return null;

  const newGraph = reorderFilters(session.previewGraph, filterIds);
  session.previewGraph = newGraph;
  updatePreviewGraph(layerId, newGraph);

  return newGraph;
}

export function removeFilterPreview(layerId: LayerId, filterId: string): FilterGraph | null {
  const session = getPreviewSession(layerId);
  if (!session || !session.isActive) return null;

  const newGraph = removeFilterFromGraph(session.previewGraph, filterId);
  session.previewGraph = newGraph;
  updatePreviewGraph(layerId, newGraph);

  return newGraph;
}

export async function cancelFilterPreview(layerId: LayerId): Promise<boolean> {
  return cancelPreviewSession(layerId);
}

export async function commitFilterPreview(layerId: LayerId): Promise<FilterGraph | null> {
  const session = getPreviewSession(layerId);
  if (!session || !session.isActive) return null;

  const finalGraph = await commitPreviewSession(layerId);
  if (finalGraph) {
    const state = getLayerFilterState(layerId);
    const graphImpl = FilterGraphImpl.deserialize(JSON.stringify(finalGraph), filterTemplates);
    state.graphImpl = graphImpl;
    state.graph = graphImpl.getGraph();
    state.isDirty = true;
    state.bakedRevision++;
  }

  return finalGraph;
}

export function isFilterPreviewActive(layerId: LayerId): boolean {
  return isPreviewActive(layerId);
}

export function getOriginalFilterGraph(layerId: LayerId): FilterGraph | null {
  const session = getPreviewSession(layerId);
  return session?.originalGraph || null;
}

export function createPreviewGraph(layerId: LayerId): FilterGraphImpl | null {
  const session = getPreviewSession(layerId);
  if (!session || !session.isActive) return null;

  return createFilterGraphForPreview(session.previewGraph);
}
