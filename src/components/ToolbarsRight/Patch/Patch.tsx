import React from 'react';
import { TOOLBAR_NUMERIC_READOUT_BOLD_CLASS } from '../numeric-readout.ts';

import { useCurrentTool } from '../../../contexts/useCurrentTool.tsx';
import type { PatchToolArgs } from '../../../tools/patch.ts';

const Patch: React.FC = () => {
  const { getToolArgs, patchToolArgs } = useCurrentTool();
  const args = getToolArgs('patch') as PatchToolArgs | null;

  if (!args) return null;

  return (
    <div className="flex h-full items-center gap-3 text-xs">
      <label htmlFor="patch-mode" className="text-[11px] font-medium text-gray-700 dark:text-gray-300">
        Patch
      </label>
      <select
        id="patch-mode"
        className="h-7 rounded border border-gray-300 bg-white px-2 text-xs disabled:opacity-60 dark:border-gray-600 dark:bg-gray-800"
        value="source"
        disabled
      >
        <option value="source">Source</option>
      </select>
      <label htmlFor="patch-diffusion" className="text-[11px] font-medium text-gray-700 dark:text-gray-300">
        Diffusion
      </label>
      <input
        id="patch-diffusion"
        className="h-1.5 cursor-pointer appearance-none rounded-lg bg-gray-200 dark:bg-gray-700"
        type="range"
        min="1"
        max="7"
        step="1"
        value={args.diffusion}
        onChange={(event) => patchToolArgs('patch', { diffusion: Number(event.target.value) })}
      />
      <span className={`${TOOLBAR_NUMERIC_READOUT_BOLD_CLASS} text-[11px]`}>{args.diffusion}</span>
    </div>
  );
};

export default Patch;
