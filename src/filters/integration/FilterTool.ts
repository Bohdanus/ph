import type { ToolProcessorDefinition, ProcessorToolParams, ToolResult } from '../../tools/toolProcessors';
import type { ToolArgs } from '../../contexts/tool-types';
import type { FilterType } from '../graph/FilterTemplates';
import { filterTemplates } from '../graph/FilterTemplates';
import {
  getLayerFilterState,
  addSmartFilter,
  updateSmartFilterParams,
  removeSmartFilter,
  reorderSmartFilters,
  renderLayerFiltersSync,
} from './LayerFilters';
import type { Layer, LayerId, BitmapSource } from '../../contexts/layer-types';

export interface FilterToolArgs {
  toolName: 'filter';
  layerId: LayerId;
  filterType?: FilterType;
  filterId?: string;
  action?: 'add' | 'update' | 'remove' | 'reorder' | 'commit' | 'reset';
  params?: Record<string, unknown>;
  filterOrder?: string[];
}

export const filterTool: ToolProcessorDefinition = {
  commit: 'raster',
  replay: {
    kind: 'raster-processor',
    deterministic: true,
    version: 1,
    requiresRaster: true,
  },
  maxStagingPixelCount: 4194304, // 4MP
  imageProcessor:
    (params: ProcessorToolParams | { size: any }) =>
    (args: ToolArgs): ToolResult => {
      if (!('bitmap' in params) || !('size' in params)) {
        return [null as any] as ToolResult;
      }
      const { size, bitmap } = params as ProcessorToolParams;
      const filterArgs = args as FilterToolArgs;
      const layerId = filterArgs.layerId;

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
          addSmartFilter(layerId, {
            id: filterArgs.filterId || `f-${Date.now()}`,
            type: filterArgs.filterType,
            label: filterTemplates.get(filterArgs.filterType)?.label || filterArgs.filterType,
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
          updateSmartFilterParams(layerId, filterArgs.filterId, filterArgs.params || {});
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

      const result = renderLayerFiltersSync(mockLayer, 0);
      if (!result) return [bitmap] as ToolResult;

      return [result.outputTexture as BitmapSource, undefined];
    },
};

export const FILTER_TOOL_NAME = 'filter' as const;

export function registerFilterTool(): void {
  import('../../tools/toolProcessors').then(({ toolProcessors }) => {
    (toolProcessors as Record<string, ToolProcessorDefinition>)[FILTER_TOOL_NAME] = filterTool;
  });
}

export function createFilterProcessor(layerId: LayerId): ToolProcessorDefinition {
  return {
    commit: 'raster',
    replay: {
      kind: 'raster-processor',
      deterministic: true,
      version: 1,
      requiresRaster: true,
    },
    maxStagingPixelCount: 4194304,
    imageProcessor:
      (params: ProcessorToolParams | { size: any }) =>
      (args: ToolArgs): ToolResult => {
        if (!('bitmap' in params) || !('size' in params)) {
          return [null as any] as ToolResult;
        }
        const { size, bitmap } = params as ProcessorToolParams;

        const state = getLayerFilterState(layerId);

        switch ((args as FilterToolArgs).action) {
          case 'add': {
            const filterArgs = args as FilterToolArgs;
            if (!filterArgs.filterType) return [bitmap] as ToolResult;
            addSmartFilter(layerId, {
              id: filterArgs.filterId || `f-${Date.now()}`,
              type: filterArgs.filterType,
              label: filterTemplates.get(filterArgs.filterType)?.label || filterArgs.filterType,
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
            const filterArgs = args as FilterToolArgs;
            if (!filterArgs.filterId) return [bitmap] as ToolResult;
            updateSmartFilterParams(layerId, filterArgs.filterId, filterArgs.params || {});
            break;
          }
          case 'remove': {
            const filterArgs = args as FilterToolArgs;
            if (!filterArgs.filterId) return [bitmap] as ToolResult;
            removeSmartFilter(layerId, filterArgs.filterId);
            break;
          }
          case 'reorder': {
            const filterArgs = args as FilterToolArgs;
            if (!filterArgs.filterOrder) return [bitmap] as ToolResult;
            reorderSmartFilters(layerId, filterArgs.filterOrder);
            break;
          }
          case 'reset': {
            for (const filter of state.smartFilters) {
              removeSmartFilter(layerId, filter.id);
            }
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

        const result = renderLayerFiltersSync(mockLayer, 0);
        if (!result) return [bitmap] as ToolResult;

        return [result.outputTexture as BitmapSource, undefined];
      },
  };
}
