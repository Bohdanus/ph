import type { FilterGraph, FilterNode, FilterType, BlendMode, FilterParam, FilterTemplate } from '../../filters/types';

const generateId = () => `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;

const defaultOpacity = 1;
const defaultEnabled = true;

const createDefaultParams = (template: FilterTemplate): Record<string, FilterParam> => {
  const params: Record<string, FilterParam> = {};
  for (const spec of template.params) {
    params[spec.name] = {
      value: spec.defaultValue,
      min: spec.min,
      max: spec.max,
      step: spec.step,
      label: spec.label,
      type: spec.type,
      options: spec.options,
    };
  }
  return params;
};

export class FilterGraphImpl {
  private graph: FilterGraph;
  private templates: Map<FilterType, FilterTemplate>;

  constructor(templates: Map<FilterType, FilterTemplate>) {
    this.templates = templates;
    this.graph = this.createEmptyGraph();
  }

  private createEmptyGraph(): FilterGraph {
    const inputId = generateId();
    const outputId = generateId();

    const inputNode: FilterNode = {
      id: inputId,
      type: 'blend-mode',
      label: 'Source',
      enabled: true,
      opacity: 1,
      blendMode: 'normal',
      params: {},
      inputs: [],
      outputs: [{ id: `${inputId}-out`, name: 'Output', type: 'bitmap' }],
      cache: null,
      dirty: false,
      position: { x: 100, y: 300 },
    };

    const outputNode: FilterNode = {
      id: outputId,
      type: 'blend-mode',
      label: 'Output',
      enabled: true,
      opacity: 1,
      blendMode: 'normal',
      params: {},
      inputs: [{ id: `${outputId}-in`, name: 'Input', type: 'source', connectedNodeId: null, connectedOutputId: null }],
      outputs: [],
      cache: null,
      dirty: false,
      position: { x: 700, y: 300 },
    };

    const nodes = new Map<string, FilterNode>([
      [inputId, inputNode],
      [outputId, outputNode],
    ]);

    const edges = new Map<string, string>([[`${inputId}-out`, `${outputId}-in`]]);

    return {
      id: generateId(),
      nodes,
      edges,
      sinks: [outputId],
      inputNodeId: inputId,
      outputNodeId: outputId,
      revision: 0,
    };
  }

  getGraph(): FilterGraph {
    return this.graph;
  }

  getNodes(): FilterNode[] {
    return Array.from(this.graph.nodes.values());
  }

  getNode(id: string): FilterNode | undefined {
    return this.graph.nodes.get(id);
  }

  addNode(type: FilterType, position?: { x: number; y: number }): FilterNode | null {
    const template = this.templates.get(type);
    if (!template) {
      console.error(`Filter template not found for type: ${type}`);
      return null;
    }

    const id = generateId();
    const node: FilterNode = {
      id,
      type,
      label: template.label,
      enabled: defaultEnabled,
      opacity: defaultOpacity,
      blendMode: 'normal',
      params: createDefaultParams(template),
      inputs: template.inputs.map((input) => ({
        ...input,
        connectedNodeId: null,
        connectedOutputId: null,
      })),
      outputs: template.outputs.map((output) => ({ ...output })),
      cache: null,
      dirty: true,
      position: position || { x: 400, y: 300 },
    };

    this.graph.nodes.set(id, node);
    this.graph.revision++;
    this.markDownstreamDirty(id);
    return node;
  }

  removeNode(id: string): boolean {
    if (id === this.graph.inputNodeId || id === this.graph.outputNodeId) {
      return false;
    }

    const node = this.graph.nodes.get(id);
    if (!node) return false;

    for (const input of node.inputs) {
      if (input.connectedNodeId) {
        this.disconnect(input.connectedNodeId, input.connectedOutputId!, id, input.id);
      }
    }
    for (const output of node.outputs) {
      for (const [edgeKey, targetInputId] of this.graph.edges) {
        const [, sourceOutputId] = edgeKey.split('->');
        if (sourceOutputId === output.id) {
          const targetNodeId = targetInputId.split('-')[0];
          const targetInput = targetInputId.split('-').slice(1).join('-');
          this.disconnect(id, output.id, targetNodeId, targetInput);
        }
      }
    }

    this.graph.nodes.delete(id);
    this.graph.revision++;
    return true;
  }

  connect(sourceNodeId: string, sourceOutputId: string, targetNodeId: string, targetInputId: string): boolean {
    const sourceNode = this.graph.nodes.get(sourceNodeId);
    const targetNode = this.graph.nodes.get(targetNodeId);
    if (!sourceNode || !targetNode) return false;

    const sourceOutput = sourceNode.outputs.find((o) => o.id === sourceOutputId);
    const targetInput = targetNode.inputs.find((i) => i.id === targetInputId);
    if (!sourceOutput || !targetInput) return false;

    if (targetInput.connectedNodeId) {
      this.disconnect(targetInput.connectedNodeId, targetInput.connectedOutputId!, targetNodeId, targetInputId);
    }

    targetInput.connectedNodeId = sourceNodeId;
    targetInput.connectedOutputId = sourceOutputId;
    this.graph.edges.set(`${sourceNodeId}->${sourceOutputId}`, `${targetNodeId}->${targetInputId}`);
    this.graph.revision++;
    this.markDownstreamDirty(targetNodeId);
    return true;
  }

  disconnect(sourceNodeId: string, sourceOutputId: string, targetNodeId: string, targetInputId: string): boolean {
    const targetNode = this.graph.nodes.get(targetNodeId);
    if (!targetNode) return false;

    const targetInput = targetNode.inputs.find((i) => i.id === targetInputId);
    if (!targetInput) return false;

    targetInput.connectedNodeId = null;
    targetInput.connectedOutputId = null;
    this.graph.edges.delete(`${sourceNodeId}->${sourceOutputId}`);
    this.graph.revision++;
    this.markDownstreamDirty(targetNodeId);
    return true;
  }

  updateNodeParams(nodeId: string, params: Partial<Record<string, FilterParam>>): boolean {
    const node = this.graph.nodes.get(nodeId);
    if (!node) return false;

    for (const [key, param] of Object.entries(params)) {
      if (node.params[key]) {
        node.params[key] = { ...node.params[key], ...param };
      }
    }
    node.dirty = true;
    this.graph.revision++;
    this.markDownstreamDirty(nodeId);
    return true;
  }

  setNodeEnabled(nodeId: string, enabled: boolean): boolean {
    const node = this.graph.nodes.get(nodeId);
    if (!node) return false;
    node.enabled = enabled;
    node.dirty = true;
    this.graph.revision++;
    this.markDownstreamDirty(nodeId);
    return true;
  }

  setNodeOpacity(nodeId: string, opacity: number): boolean {
    const node = this.graph.nodes.get(nodeId);
    if (!node) return false;
    node.opacity = Math.max(0, Math.min(1, opacity));
    node.dirty = true;
    this.graph.revision++;
    this.markDownstreamDirty(nodeId);
    return true;
  }

  setNodeBlendMode(nodeId: string, blendMode: BlendMode): boolean {
    const node = this.graph.nodes.get(nodeId);
    if (!node) return false;
    node.blendMode = blendMode;
    node.dirty = true;
    this.graph.revision++;
    this.markDownstreamDirty(nodeId);
    return true;
  }

  setNodePosition(nodeId: string, position: { x: number; y: number }): boolean {
    const node = this.graph.nodes.get(nodeId);
    if (!node) return false;
    node.position = position;
    return true;
  }

  getTopologicalOrder(): string[] {
    const visited = new Set<string>();
    const temp = new Set<string>();
    const order: string[] = [];

    const visit = (nodeId: string): void => {
      if (temp.has(nodeId)) {
        throw new Error('Cycle detected in filter graph');
      }
      if (visited.has(nodeId)) return;

      temp.add(nodeId);
      const node = this.graph.nodes.get(nodeId);
      if (node) {
        for (const input of node.inputs) {
          if (input.connectedNodeId) {
            visit(input.connectedNodeId);
          }
        }
      }
      temp.delete(nodeId);
      visited.add(nodeId);
      order.push(nodeId);
    };

    // Visit ALL nodes to catch disconnected cycles
    for (const nodeId of this.graph.nodes.keys()) {
      if (!visited.has(nodeId)) {
        visit(nodeId);
      }
    }

    return order.reverse();
  }

  getExecutionOrder(): FilterNode[] {
    const order = this.getTopologicalOrder();
    return order.map((id) => this.graph.nodes.get(id)!).filter(Boolean);
  }

  private markDownstreamDirty(nodeId: string): void {
    const queue = [nodeId];
    const visited = new Set<string>();

    while (queue.length > 0) {
      const currentId = queue.shift()!;
      if (visited.has(currentId)) continue;
      visited.add(currentId);

      const node = this.graph.nodes.get(currentId);
      if (!node) continue;
      node.dirty = true;
      node.cache = null;

      for (const [edgeKey, targetInputId] of this.graph.edges) {
        const [, sourceOutputId] = edgeKey.split('->');
        if (sourceOutputId) {
          const sourceNodeId = edgeKey.split('->')[0];
          if (sourceNodeId === currentId) {
            const targetNodeId = targetInputId.split('->')[0];
            if (!visited.has(targetNodeId)) {
              queue.push(targetNodeId);
            }
          }
        }
      }
    }
  }

  serialize(): string {
    const nodes = Array.from(this.graph.nodes.entries()).map(([id, node]: [string, FilterNode]) => ({
      id,
      type: node.type,
      label: node.label,
      enabled: node.enabled,
      opacity: node.opacity,
      blendMode: node.blendMode,
      params: Object.fromEntries(Object.entries(node.params).map(([k, v]) => [k, v.value])),
      inputs: node.inputs.map((input) => ({
        id: input.id,
        name: input.name,
        type: input.type,
        connectedNodeId: input.connectedNodeId,
        connectedOutputId: input.connectedOutputId,
      })),
      outputs: node.outputs,
      position: node.position,
    }));

    return JSON.stringify({
      id: this.graph.id,
      nodes,
      revision: this.graph.revision,
      inputNodeId: this.graph.inputNodeId,
      outputNodeId: this.graph.outputNodeId,
    });
  }

  static deserialize(data: string, templates: Map<FilterType, FilterTemplate>): FilterGraphImpl {
    const parsed = JSON.parse(data);
    const impl = new FilterGraphImpl(templates);
    impl.graph = {
      id: parsed.id,
      nodes: new Map(),
      edges: new Map(),
      sinks: [],
      inputNodeId: parsed.inputNodeId,
      outputNodeId: parsed.outputNodeId,
      revision: parsed.revision,
    };

    for (const nodeData of parsed.nodes) {
      const template = templates.get(nodeData.type);
      const node: FilterNode = {
        id: nodeData.id,
        type: nodeData.type,
        label: nodeData.label,
        enabled: nodeData.enabled,
        opacity: nodeData.opacity,
        blendMode: nodeData.blendMode,
        params: createDefaultParams(template!),
        inputs: nodeData.inputs,
        outputs: nodeData.outputs,
        cache: null,
        dirty: true,
        position: nodeData.position,
      };

      for (const [key, value] of Object.entries(nodeData.params)) {
        if (node.params[key]) {
          node.params[key].value = value as string | number | boolean | number[];
        }
      }

      impl.graph.nodes.set(node.id, node);
    }

    for (const node of impl.graph.nodes.values()) {
      for (const input of node.inputs) {
        if (input.connectedNodeId && input.connectedOutputId) {
          impl.graph.edges.set(`${input.connectedNodeId}->${input.connectedOutputId}`, `${node.id}->${input.id}`);
        }
      }
      if (node.outputs.length === 0) {
        impl.graph.sinks.push(node.id);
      }
    }

    return impl;
  }
}

export function createFilterGraph(templates: Map<FilterType, FilterTemplate>): FilterGraphImpl {
  return new FilterGraphImpl(templates);
}
