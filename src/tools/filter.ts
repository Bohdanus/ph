import type { ProcessorToolParams, CreatorToolParams, ToolResult } from './toolProcessors.ts';
import type { ToolArgs } from '../contexts/tool-types.ts';
import type { FilterToolArgs } from '../filters/integration/FilterTool.ts';
import {
  renderLayerFilters,
  getLayerFilterState,
  addSmartFilter,
  updateSmartFilterParams,
  removeSmartFilter,
  reorderSmartFilters,
} from '../filters/integration/LayerFilters.ts';
import type { Layer, LayerId, BitmapSource } from '../contexts/layer-types.ts';

export type { FilterToolArgs } from '../filters/integration/FilterTool.ts';

export const filter =
  (params: ProcessorToolParams | CreatorToolParams) =>
  async (args: ToolArgs): Promise<ToolResult> => {
    if (!('bitmap' in params) || !('size' in params)) {
      return [null as any] as ToolResult;
    }
    const { size, bitmap } = params as ProcessorToolParams;
    const filterArgs = args as FilterToolArgs;
    const layerId = filterArgs.layerId as LayerId | undefined;

    if (!layerId) {
      console.error('Filter tool requires layerId');
      return [bitmap] as ToolResult;
    }

    const state = getLayerFilterState(layerId);

    switch (filterArgs.action) {
      case 'add': {
        if (!filterArgs.filterType) {
          console.error('Add action requires filterType');
          return [bitmap] as ToolResult;
        }
        await addSmartFilter(layerId, {
          id: filterArgs.filterId || `f-${Date.now()}`,
          type: filterArgs.filterType,
          label: filterArgs.filterType,
          enabled: true,
          opacity: 1,
          blendMode: 'normal',
          maskSource: 'none' as const,
          maskBitmap: null,
          params: filterArgs.params || {},
          graphNodeId: '',
        });
        break;
      }

      case 'update': {
        if (!filterArgs.filterId) {
          console.error('Update action requires filterId');
          return [bitmap] as ToolResult;
        }
        await updateSmartFilterParams(layerId, filterArgs.filterId, filterArgs.params || {});
        break;
      }

      case 'remove': {
        if (!filterArgs.filterId) {
          console.error('Remove action requires filterId');
          return [bitmap] as ToolResult;
        }
        removeSmartFilter(layerId, filterArgs.filterId);
        break;
      }

      case 'reorder': {
        if (!filterArgs.filterOrder) {
          console.error('Reorder action requires filterOrder');
          return [bitmap] as ToolResult;
        }
        reorderSmartFilters(layerId, filterArgs.filterOrder);
        break;
      }

      case 'reset': {
        for (const filter of state.smartFilters) {
          removeSmartFilter(layerId, filter.id);
        }
        break;
      }

      case 'commit': {
        break;
      }
    }

    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(bitmap, 0, 0);

    const mockLayer: Layer = {
      id: layerId,
      name: 'Filtered Layer',
      bitmap: canvas,
      pos: { x: 0, y: 0, width: size.width, height: size.height },
      opacity: 1,
      blendMode: 'source-over',
      visible: true,
      locked: false,
      order: 0,
      source: {
        kind: 'image',
        bitmap: canvas,
        name: '',
        width: size.width,
        height: size.height,
        pos: { x: 0, y: 0, width: size.width, height: size.height },
        isBedrock: false,
      },
      operations: [],
      presentationBounds: null,
      tmpCanvas: null,
      isBedrock: false,
    } as Layer;

    const result = await renderLayerFilters(mockLayer, 0);
    if (!result) return [bitmap] as ToolResult;

    return [result.outputTexture as BitmapSource];
  };
