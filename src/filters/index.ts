export * from './types';
export * from './graph/FilterGraph';
export * from './graph/FilterTemplates';
export * from './shaders/FilterShaders';
export * from './webgl/FilterRenderer';
export * from './webgl/FilterPipeline';
export * from './integration/LayerFilters';
export * from './integration/FilterTool';

import { FilterPipeline } from './webgl/FilterPipeline';
import { WebGLFilterRenderer } from './webgl/FilterRenderer';

let globalRenderer: WebGLFilterRenderer | null = null;
let globalPipeline: FilterPipeline | null = null;

export function initializeFilterSystem(renderer: WebGLFilterRenderer): boolean {
  globalRenderer = renderer;
  (window as any).__filterRenderer = renderer;
  return true;
}

export function getFilterRenderer(): WebGLFilterRenderer | null {
  return globalRenderer;
}

export function setFilterRenderer(renderer: WebGLFilterRenderer): void {
  globalRenderer = renderer;
  (window as any).__filterRenderer = renderer;
}

export function createPipelineForLayer(
  layer: { width: number; height: number; bitmap: any },
  options: any = {}
): FilterPipeline | null {
  if (!globalRenderer) return null;
  const pipeline = new FilterPipeline(globalRenderer, {
    width: layer.width,
    height: layer.height,
    ...options,
  });
  pipeline.setSource(layer.bitmap);
  globalPipeline = pipeline;
  return pipeline;
}

export function getGlobalPipeline(): FilterPipeline | null {
  return globalPipeline;
}

export function renderLayerWithFilters(_layer: any, _proxyLevel = 0): Promise<any> {
  if (!globalRenderer) return Promise.reject(new Error('Filter system not initialized'));
  return Promise.resolve(null);
}
