import type { LayerId, BitmapSource } from '../../contexts/layer-types';
import type { FilterGraph } from '../../filters/types';
import { FilterGraphImpl } from '../../filters/graph/FilterGraph';
import { filterTemplates } from '../../filters/graph/FilterTemplates';

export interface LayerFilterSnapshot {
  id: string;
  layerId: LayerId;
  timestamp: number;
  graph: FilterGraph;
  sourceBitmap: BitmapSource | null;
  previewBitmap: ImageBitmap | null;
  isPreview: boolean;
}

export interface FilterPreviewSession {
  layerId: LayerId;
  snapshotId: string;
  originalGraph: FilterGraph;
  previewGraph: FilterGraph;
  sourceBitmap: BitmapSource | null;
  isActive: boolean;
  onUpdate: ((bitmap: ImageBitmap) => void) | null;
  onComplete: ((committed: boolean) => void) | null;
}

const previewSessions = new Map<LayerId, FilterPreviewSession>();
const snapshots = new Map<string, LayerFilterSnapshot>();

export function createSnapshot(
  layerId: LayerId,
  graph: FilterGraph,
  sourceBitmap: BitmapSource | null,
  isPreview = false
): LayerFilterSnapshot {
  const snapshot: LayerFilterSnapshot = {
    id: `snap-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
    layerId,
    timestamp: Date.now(),
    graph: JSON.parse(JSON.stringify(graph)),
    sourceBitmap,
    previewBitmap: null,
    isPreview,
  };
  snapshots.set(snapshot.id, snapshot);
  return snapshot;
}

export function getSnapshot(snapshotId: string): LayerFilterSnapshot | undefined {
  return snapshots.get(snapshotId);
}

export function updateSnapshotPreview(snapshotId: string, previewBitmap: ImageBitmap): void {
  const snapshot = snapshots.get(snapshotId);
  if (snapshot) {
    snapshot.previewBitmap = previewBitmap;
  }
}

export function deleteSnapshot(snapshotId: string): boolean {
  return snapshots.delete(snapshotId);
}

export function clearLayerSnapshots(layerId: LayerId): void {
  for (const [id, snap] of snapshots.entries()) {
    if (snap.layerId === layerId) {
      snapshots.delete(id);
    }
  }
}

export function startPreviewSession(
  layerId: LayerId,
  graph: FilterGraph,
  sourceBitmap: BitmapSource | null,
  onUpdate: (bitmap: ImageBitmap) => void,
  onComplete: (committed: boolean) => void
): FilterPreviewSession {
  const snapshot = createSnapshot(layerId, graph, sourceBitmap, true);

  const session: FilterPreviewSession = {
    layerId,
    snapshotId: snapshot.id,
    originalGraph: JSON.parse(JSON.stringify(graph)),
    previewGraph: JSON.parse(JSON.stringify(graph)),
    sourceBitmap,
    isActive: true,
    onUpdate,
    onComplete,
  };

  previewSessions.set(layerId, session);
  return session;
}

export function getPreviewSession(layerId: LayerId): FilterPreviewSession | undefined {
  return previewSessions.get(layerId);
}

export function updatePreviewGraph(layerId: LayerId, graph: FilterGraph): boolean {
  const session = previewSessions.get(layerId);
  if (!session || !session.isActive) return false;

  session.previewGraph = JSON.parse(JSON.stringify(graph));
  return true;
}

export function cancelPreviewSession(layerId: LayerId): boolean {
  const session = previewSessions.get(layerId);
  if (!session) return false;

  session.isActive = false;
  if (session.onComplete) {
    session.onComplete(false);
  }
  previewSessions.delete(layerId);

  const snapshot = snapshots.get(session.snapshotId);
  if (snapshot) {
    snapshot.previewBitmap = null;
  }

  return true;
}

export async function commitPreviewSession(layerId: LayerId): Promise<FilterGraph | null> {
  const session = previewSessions.get(layerId);
  if (!session || !session.isActive) return null;

  session.isActive = false;

  const finalGraph = session.previewGraph;

  if (session.onComplete) {
    session.onComplete(true);
  }

  previewSessions.delete(layerId);

  return finalGraph;
}

export function getOriginalGraph(layerId: LayerId): FilterGraph | null {
  const session = previewSessions.get(layerId);
  return session?.originalGraph || null;
}

export function isPreviewActive(layerId: LayerId): boolean {
  const session = previewSessions.get(layerId);
  return session?.isActive ?? false;
}

export function createFilterGraphForPreview(graph: FilterGraph): FilterGraphImpl {
  return FilterGraphImpl.deserialize(JSON.stringify(graph), filterTemplates);
}

export function serializeFilterGraph(graph: FilterGraph): string {
  return JSON.stringify({
    id: graph.id,
    nodes: Array.from(graph.nodes.entries()).map(([id, node]) => ({
      id,
      type: node.type,
      label: node.label,
      enabled: node.enabled,
      opacity: node.opacity,
      blendMode: node.blendMode,
      params: Object.fromEntries(Object.entries(node.params).map(([k, v]) => [k, v.value])),
      inputs: node.inputs,
      outputs: node.outputs,
      position: node.position,
    })),
    edges: Array.from(graph.edges.entries()).map(([source, target]) => ({ source, target })),
    sinks: graph.sinks,
    inputNodeId: graph.inputNodeId,
    outputNodeId: graph.outputNodeId,
    revision: graph.revision,
  });
}

export function deserializeFilterGraph(data: string): FilterGraph | null {
  try {
    const parsed = JSON.parse(data);
    const graph: FilterGraph = {
      id: parsed.id,
      nodes: new Map(
        parsed.nodes.map((n: any) => [
          n.id,
          {
            id: n.id,
            type: n.type,
            label: n.label,
            enabled: n.enabled,
            opacity: n.opacity,
            blendMode: n.blendMode,
            params: Object.fromEntries(
              Object.entries(n.params || {}).map(([k, v]: [string, any]) => [
                k,
                { value: v, label: k, type: 'slider' as const },
              ])
            ),
            inputs: n.inputs,
            outputs: n.outputs,
            cache: null,
            dirty: true,
            position: n.position,
          },
        ])
      ),
      edges: new Map(parsed.edges.map((e: any) => [e.source, e.target])),
      sinks: parsed.sinks,
      inputNodeId: parsed.inputNodeId,
      outputNodeId: parsed.outputNodeId,
      revision: parsed.revision,
    };
    return graph;
  } catch {
    return null;
  }
}

export function applyParamsToGraph(graph: FilterGraph, filterId: string, params: Record<string, unknown>): FilterGraph {
  const newGraph = JSON.parse(JSON.stringify(graph));
  const node = newGraph.nodes.get(filterId);
  if (node) {
    for (const [key, value] of Object.entries(params)) {
      if (node.params[key]) {
        node.params[key].value = value;
      }
    }
    node.dirty = true;
  }
  return newGraph;
}

export function toggleFilterEnabled(graph: FilterGraph, filterId: string, enabled: boolean): FilterGraph {
  const newGraph = JSON.parse(JSON.stringify(graph));
  const node = newGraph.nodes.get(filterId);
  if (node) {
    node.enabled = enabled;
    node.dirty = true;
  }
  return newGraph;
}

export function reorderFilters(graph: FilterGraph, filterIds: string[]): FilterGraph {
  const newGraph = JSON.parse(JSON.stringify(graph));
  const outputNodeId = newGraph.outputNodeId;
  const inputNodeId = newGraph.inputNodeId;

  let prevNodeId = inputNodeId;

  for (const filterId of filterIds) {
    if (prevNodeId && filterId) {
      newGraph.edges.set(`${prevNodeId}->out`, `${filterId}->in`);
      prevNodeId = filterId;
    }
  }

  if (prevNodeId && outputNodeId) {
    newGraph.edges.set(`${prevNodeId}->out`, `${outputNodeId}->in`);
  }

  return newGraph;
}

export function removeFilterFromGraph(graph: FilterGraph, filterId: string): FilterGraph {
  const newGraph = JSON.parse(JSON.stringify(graph));
  const node = newGraph.nodes.get(filterId);
  if (!node) return newGraph;

  for (const input of node.inputs) {
    if (input.connectedNodeId) {
      newGraph.edges.delete(`${input.connectedNodeId}->${input.connectedOutputId}`);
    }
  }

  for (const _output of node.outputs) {
    for (const [source] of newGraph.edges.entries()) {
      if (source.startsWith(`${filterId}->`)) {
        newGraph.edges.delete(source);
      }
    }
  }

  newGraph.nodes.delete(filterId);
  return newGraph;
}
