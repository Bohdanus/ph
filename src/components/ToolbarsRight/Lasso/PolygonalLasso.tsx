import React from 'react';
import { TOOLBAR_NUMERIC_READOUT_CLASS } from '../numeric-readout.ts';
import { useCurrentTool } from '../../../contexts/useCurrentTool.tsx';

const PolygonalLasso: React.FC<{}> = () => {
  const { getToolArgs, patchToolArgs } = useCurrentTool();

  const args = getToolArgs('polygonal-lasso');
  if (!args) return null;

  const isFill = args.fill;
  const lineWidth = args.lineWidth ?? 3;
  const alpha = args.alpha ?? 1;
  const featherRadius = args.featherRadius ?? 0;
  const antiAlias = args.antiAlias ?? true;

  const handleFillToggle = () => {
    patchToolArgs('polygonal-lasso', { fill: !isFill });
  };

  const handleNumberChange = (key: 'lineWidth' | 'alpha' | 'featherRadius', value: number) => {
    patchToolArgs('polygonal-lasso', { [key]: value });
  };

  return (
    <div className="flex flex-row items-center gap-6 h-full">
      <div role="group" aria-label="Mode" className="flex items-center gap-2">
        <span className="text-sm font-medium text-gray-700 dark:text-gray-300">Mode</span>
        <button
          type="button"
          aria-label="Fill / Outline"
          data-bar-pin
          aria-pressed={isFill}
          onClick={handleFillToggle}
          className={`px-3 py-1 rounded border text-sm transition-colors ${
            isFill
              ? 'bg-blue-500 text-white border-blue-600 dark:bg-blue-600 dark:border-blue-700'
              : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50 dark:bg-gray-700 dark:text-gray-200 dark:border-gray-600'
          }`}
        >
          {isFill ? 'Fill' : 'Outline'}
        </button>
      </div>

      <label
        htmlFor="polygonal-lasso-size"
        className="flex flex-col text-[10px] font-medium text-gray-700 dark:text-gray-300"
      >
        Size <span className={TOOLBAR_NUMERIC_READOUT_CLASS}>{lineWidth}px</span>
        <input
          id="polygonal-lasso-size"
          type="range"
          min="1"
          max="100"
          value={lineWidth}
          onChange={(event) => handleNumberChange('lineWidth', Number(event.target.value))}
        />
      </label>

      <label
        htmlFor="polygonal-lasso-opacity"
        className="flex flex-col text-[10px] font-medium text-gray-700 dark:text-gray-300"
      >
        Opacity <span className={TOOLBAR_NUMERIC_READOUT_CLASS}>{Math.round(alpha * 100)}%</span>
        <input
          id="polygonal-lasso-opacity"
          type="range"
          min="0"
          max="1"
          step="0.01"
          value={alpha}
          onChange={(event) => handleNumberChange('alpha', Number(event.target.value))}
        />
      </label>

      <label
        htmlFor="polygonal-lasso-feather"
        className="flex flex-col text-[10px] font-medium text-gray-700 dark:text-gray-300"
      >
        Feather <span className={TOOLBAR_NUMERIC_READOUT_CLASS}>{featherRadius}px</span>
        <input
          id="polygonal-lasso-feather"
          data-bar-pin
          type="range"
          min="0"
          max="250"
          value={featherRadius}
          onChange={(event) => handleNumberChange('featherRadius', Number(event.target.value))}
        />
      </label>

      <label
        htmlFor="polygonal-lasso-antialias"
        className="flex items-center gap-1 text-[10px] font-medium text-gray-700 dark:text-gray-300"
      >
        <input
          id="polygonal-lasso-antialias"
          type="checkbox"
          checked={antiAlias}
          onChange={(event) => patchToolArgs('polygonal-lasso', { antiAlias: event.target.checked })}
        />
        Anti-alias
      </label>

      <div className="text-[10px] text-blue-800 dark:text-blue-300 bg-blue-50 dark:bg-blue-900/20 px-2 py-1 rounded border border-blue-200 dark:border-blue-800 max-w-xs">
        <div>Click to add corners • Double-click to close</div>
        <div className="text-[9px] mt-1 dark:opacity-75">Backspace removes anchor • Enter finishes • Esc cancels</div>
        <div className="text-[9px] mt-1 dark:opacity-75">Right-click also finishes the selection</div>
      </div>
    </div>
  );
};

export default PolygonalLasso;
