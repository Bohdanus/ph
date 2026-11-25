import React, { useState } from 'react';
import { useStore } from '../../contexts/StoreContext';
import { useLayers } from '../../contexts/useLayer';
import { useCurrentTool } from '../../contexts/useCurrentTool';
import {
  filterTemplates,
  getFilterTemplatesByCategory,
  filterCategories,
  type FilterType,
} from '../../filters/graph/FilterTemplates';
import {
  getLayerFilterState,
  addSmartFilter,
  updateSmartFilterParams,
  removeSmartFilter,
  reorderSmartFilters,
} from '../../filters/integration/LayerFilters';
import { SECONDARY_BUTTON, PRIMARY_BUTTON } from './buttonStyles';
import type { FilterParam } from '../../filters/types';

interface FilterOptionsBarProps {
  onClose?: () => void;
}

const FilterCategoryTabs: React.FC<{ activeCategory: string; onChange: (cat: string) => void }> = ({
  activeCategory,
  onChange,
}) => {
  return (
    <div className="flex gap-1 mb-3 border-b border-gray-700 pb-2 overflow-x-auto">
      {filterCategories.map((cat) => (
        <button
          key={cat.id}
          onClick={() => onChange(cat.id)}
          className={`px-3 py-1 text-xs rounded transition-colors ${
            activeCategory === cat.id ? 'bg-blue-600 text-white' : 'text-gray-400 hover:text-white hover:bg-gray-700'
          }`}
        >
          {cat.label}
        </button>
      ))}
    </div>
  );
};

const FilterList: React.FC<{
  category: string;
  activeLayerId: string | null;
  onAddFilter: (type: FilterType) => void;
}> = ({ category, activeLayerId, onAddFilter }) => {
  const templates = getFilterTemplatesByCategory(category);

  if (!activeLayerId) {
    return <div className="text-center py-8 text-gray-500 text-sm">Select a layer to add filters</div>;
  }

  return (
    <div className="space-y-2 max-h-64 overflow-y-auto">
      {templates.map((template) => (
        <button
          key={template.type}
          onClick={() => onAddFilter(template.type)}
          className="w-full flex items-center gap-3 px-3 py-2 text-left rounded hover:bg-gray-700 transition-colors"
        >
          <span className="w-5 h-5 flex items-center justify-center text-gray-400">{template.icon}</span>
          <span className="text-sm font-medium text-gray-200">{template.label}</span>
        </button>
      ))}
    </div>
  );
};

const FilterParamControl: React.FC<{
  name: string;
  param: FilterParam;
  onChange: (name: string, value: unknown) => void;
}> = ({ name, param, onChange }) => {
  const { value, label, type, min, max, step, options } = param;

  switch (type) {
    case 'slider':
      return (
        <div className="flex flex-col gap-1">
          <label className="flex justify-between text-xs text-gray-400">
            <span>{label}</span>
            <span className="font-mono text-gray-200">
              {typeof value === 'number' ? value.toFixed(step && step < 1 ? 2 : 0) : value}
            </span>
          </label>
          <input
            type="range"
            min={min ?? 0}
            max={max ?? 100}
            step={step ?? 1}
            value={value as number}
            onChange={(e) => onChange(name, Number(e.target.value))}
            className="h-1.5 w-full cursor-pointer appearance-none rounded-lg bg-gray-700 accent-blue-500"
          />
        </div>
      );

    case 'checkbox':
      return (
        <label className="flex items-center gap-2 text-sm text-gray-300">
          <input
            type="checkbox"
            checked={value as boolean}
            onChange={(e) => onChange(name, e.target.checked)}
            className="w-4 h-4 accent-blue-500 rounded"
          />
          {label}
        </label>
      );

    case 'select':
      return (
        <div className="flex flex-col gap-1">
          <label className="text-xs text-gray-400">{label}</label>
          <select
            value={value as string}
            onChange={(e) => onChange(name, e.target.value)}
            className="px-2 py-1 bg-gray-700 border border-gray-600 rounded text-sm text-white focus:outline-none focus:ring-1 focus:ring-blue-500"
          >
            {options?.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      );

    case 'curve':
      return (
        <div className="flex flex-col gap-1">
          <label className="text-xs text-gray-400">{label}</label>
          <div className="h-24 bg-gray-800 rounded border border-gray-600 relative">
            <canvas className="w-full h-full" />
          </div>
          <p className="text-xs text-gray-500">Curve editor (click to add points)</p>
        </div>
      );

    case 'gradient':
      return (
        <div className="flex flex-col gap-1">
          <label className="text-xs text-gray-400">{label}</label>
          <div className="h-8 bg-gradient-to-r from-black via-red to-white rounded border border-gray-600" />
          <p className="text-xs text-gray-500">Gradient editor</p>
        </div>
      );

    default:
      return null;
  }
};

const ActiveFiltersList: React.FC<{
  layerId: string;
  onUpdateParams: (filterId: string, params: Record<string, unknown>) => void;
  onRemove: (filterId: string) => void;
  onReorder: (filterIds: string[]) => void;
}> = ({ layerId, onUpdateParams, onRemove, onReorder }) => {
  const state = getLayerFilterState(layerId);

  if (state.smartFilters.length === 0) {
    return (
      <div className="text-center py-4 text-gray-500 text-sm">
        No filters added. Select a category and click a filter to add.
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <h4 className="text-xs font-medium text-gray-400 uppercase tracking-wider">
        Active Filters ({state.smartFilters.length})
      </h4>
      {state.smartFilters.map((filter, index) => (
        <div key={filter.id} className="bg-gray-800 rounded p-3 border border-gray-700">
          <div className="flex items-center gap-2 mb-2">
            <span className="text-xs font-medium text-gray-300">{filter.label}</span>
            <span className="text-xs text-gray-500 px-1.5 py-0.5 rounded bg-gray-700">{filter.type}</span>
            <input
              type="checkbox"
              checked={filter.enabled}
              onChange={(e) => onUpdateParams(filter.id, { enabled: e.target.checked })}
              className="w-4 h-4 accent-blue-500 ml-auto"
            />
            <label className="text-xs text-gray-500 ml-1">Enabled</label>
          </div>

          <div className="flex items-center gap-2 mb-2">
            <label className="text-xs text-gray-400">Opacity</label>
            <input
              type="range"
              min={0}
              max={100}
              value={Math.round(filter.opacity * 100)}
              onChange={(e) => onUpdateParams(filter.id, { opacity: Number(e.target.value) / 100 })}
              className="flex-1 h-1.5 appearance-none rounded-lg bg-gray-700 accent-blue-500"
            />
            <span className="text-xs font-mono text-gray-300 w-10 text-right">{Math.round(filter.opacity * 100)}%</span>
          </div>

          <div className="flex items-center gap-2 mb-2">
            <label className="text-xs text-gray-400">Blend</label>
            <select
              value={filter.blendMode}
              onChange={(e) => onUpdateParams(filter.id, { blendMode: e.target.value })}
              className="flex-1 px-2 py-1 bg-gray-700 border border-gray-600 rounded text-sm text-white"
            >
              <option value="normal">Normal</option>
              <option value="multiply">Multiply</option>
              <option value="screen">Screen</option>
              <option value="overlay">Overlay</option>
              <option value="soft-light">Soft Light</option>
              <option value="hard-light">Hard Light</option>
              <option value="color-dodge">Color Dodge</option>
              <option value="color-burn">Color Burn</option>
              <option value="difference">Difference</option>
              <option value="exclusion">Exclusion</option>
            </select>
          </div>

          {Object.entries(filter.params).map(([paramName, param]) => (
            <FilterParamControl
              key={paramName}
              name={paramName}
              param={param}
              onChange={(name, value) => onUpdateParams(filter.id, { [name]: value })}
            />
          ))}

          <div className="flex items-center gap-2 mb-2 pt-2 border-t border-gray-700">
            <label className="text-xs text-gray-400">Mask</label>
            <select
              value={filter.maskSource || 'none'}
              onChange={(e) => onUpdateParams(filter.id, { maskSource: e.target.value })}
              className="flex-1 px-2 py-1 bg-gray-700 border border-gray-600 rounded text-sm text-white"
            >
              <option value="none">None</option>
              <option value="layer">Layer Mask</option>
              <option value="selection">Selection</option>
              <option value="custom">Custom</option>
            </select>
            <button
              onClick={() => onUpdateParams(filter.id, { editMask: true })}
              className="text-xs text-blue-400 hover:text-blue-300"
              disabled={filter.maskSource === 'none'}
            >
              Edit Mask
            </button>
          </div>

          <div className="flex items-center gap-2 pt-2 border-t border-gray-700">
            <button
              onClick={() => onRemove(filter.id)}
              className="text-xs text-red-400 hover:text-red-300 flex items-center gap-1"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
              Remove
            </button>
            {index > 0 && (
              <button
                onClick={() => {
                  const state = getLayerFilterState(layerId);
                  const newOrder = state.smartFilters.map((f) => f.id);
                  const item = newOrder.splice(index, 1)[0];
                  newOrder.splice(index - 1, 0, item);
                  onReorder(newOrder);
                }}
                className="text-xs text-gray-400 hover:text-white"
              >
                ↑ Move Up
              </button>
            )}
            {index < state.smartFilters.length - 1 && (
              <button
                onClick={() => {
                  const state = getLayerFilterState(layerId);
                  const newOrder = state.smartFilters.map((f) => f.id);
                  const item = newOrder.splice(index, 1)[0];
                  newOrder.splice(index + 1, 0, item);
                  onReorder(newOrder);
                }}
                className="text-xs text-gray-400 hover:text-white"
              >
                ↓ Move Down
              </button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
};

export const FilterOptionsBar: React.FC<FilterOptionsBarProps> = ({ onClose }) => {
  const [{ activeLayerId }] = useStore();
  const { tempUpdateLayer, cancelLayerPreview } = useLayers();
  const { toolArgs, setToolArgs } = useCurrentTool();

  const [activeCategory, setActiveCategory] = useState('adjustment');
  const [showFiltersList, setShowFiltersList] = useState(true);

  const handleAddFilter = (type: FilterType) => {
    if (!activeLayerId) return;

    const filter = {
      id: `f-${Date.now()}`,
      type,
      label: filterTemplates.get(type)?.label || type,
      enabled: true,
      opacity: 1,
      blendMode: 'normal',
      maskSource: 'none' as const,
      maskBitmap: null,
      params: {},
      graphNodeId: '',
    };

    addSmartFilter(activeLayerId, filter);
    tempUpdateLayer({
      id: activeLayerId,
      toolArgs: { ...toolArgs, action: 'add', filterType: type, filterId: filter.id } as any,
    });
  };

  const handleUpdateParams = (filterId: string, params: Record<string, unknown>) => {
    if (!activeLayerId) return;
    updateSmartFilterParams(activeLayerId, filterId, params);
    tempUpdateLayer({
      id: activeLayerId,
      toolArgs: { ...toolArgs, action: 'update', filterId, params } as any,
    });
  };

  const handleRemove = (filterId: string) => {
    if (!activeLayerId) return;
    removeSmartFilter(activeLayerId, filterId);
    tempUpdateLayer({
      id: activeLayerId,
      toolArgs: { ...toolArgs, action: 'remove', filterId } as any,
    });
  };

  const handleReorder = (filterIds: string[]) => {
    if (!activeLayerId) return;
    reorderSmartFilters(activeLayerId, filterIds);
    tempUpdateLayer({
      id: activeLayerId,
      toolArgs: { ...toolArgs, action: 'reorder', filterOrder: filterIds } as any,
    });
  };

  const handleCommit = () => {
    cancelLayerPreview?.();
    setToolArgs({ ...toolArgs, action: 'commit' } as any);
    onClose?.();
  };

  const handleReset = () => {
    if (!activeLayerId) return;
    const state = getLayerFilterState(activeLayerId);
    for (const filter of state.smartFilters) {
      removeSmartFilter(activeLayerId, filter.id);
    }
    cancelLayerPreview?.();
    setToolArgs({ ...toolArgs, action: 'reset' } as any);
  };

  const hasLivePreview = activeLayerId !== null;

  return (
    <div className="flex flex-col h-full">
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-sm font-medium text-gray-200">Filters</h3>
        <div className="flex items-center gap-2">
          <button
            onClick={handleReset}
            disabled={!hasLivePreview}
            className={`${SECONDARY_BUTTON} text-xs px-2 py-1 disabled:opacity-50`}
          >
            Reset All
          </button>
          <button
            onClick={handleCommit}
            disabled={!hasLivePreview}
            className={`${PRIMARY_BUTTON} text-xs px-3 py-1 disabled:opacity-50`}
          >
            Apply
          </button>
        </div>
      </div>

      {showFiltersList ? (
        <>
          <FilterCategoryTabs activeCategory={activeCategory} onChange={setActiveCategory} />
          <FilterList category={activeCategory} activeLayerId={activeLayerId} onAddFilter={handleAddFilter} />
        </>
      ) : (
        <ActiveFiltersList
          layerId={activeLayerId!}
          onUpdateParams={handleUpdateParams}
          onRemove={handleRemove}
          onReorder={handleReorder}
        />
      )}

      <div className="mt-3 flex items-center gap-2">
        <button
          onClick={() => setShowFiltersList(!showFiltersList)}
          className={`${SECONDARY_BUTTON} text-xs px-3 py-1 flex-1`}
        >
          {showFiltersList ? 'Show Active Filters' : 'Add Filter'}
        </button>
      </div>
    </div>
  );
};

export default FilterOptionsBar;
