import React, { useId, useRef, useState } from 'react';
import { useCurrentTool } from '../../../contexts/useCurrentTool.tsx';
import { useFilterGallery } from '../../../hooks/useFilterGallery.ts';
import { FILTER_CATALOG } from '../../../filters/filter-gallery-catalog.ts';
import {
  EMPTY_FILTER_STACK,
  MAX_FILTER_STACK_LENGTH,
  activeFilters,
  addFilter,
  moveFilter,
  normalizeFilterStack,
  removeFilter,
  setFilterEnabled,
  type FilterStack,
  type FilterType,
} from '../../../filters/filter-stack.ts';
import type { FilterToolArgs } from '../../../tools/filter.ts';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from '../buttonStyles.ts';
import { RasterCommandNotice } from '../RasterCommandNotice.tsx';

const labelOf = (type: string): string => FILTER_CATALOG.find((entry) => entry.type === type)?.label ?? type;

/**
 * `Filter ▸ Filter Gallery`. The stack lives in the tool args; every edit previews on the canvas
 * through `useFilterGallery`, Apply commits it as one history state, and Cancel discards it.
 *
 * Each control has one mutation path: it computes the next stack with the pure helpers in
 * `filter-stack.ts`, previews it, and stores it. Nothing else writes the stack, which is what keeps
 * Add from adding twice (review finding F04).
 *
 * Nothing is refused silently. The hook's `status` is shown beside Apply: the reason known in
 * advance (a locked layer, the pixel limit), which also disables Apply, or the
 * reason the last preview or Apply was refused for, with Apply enabled again.
 *
 * The stack is a draft on the layer it was first previewed on. When the hook discards that draft
 * (another layer selected, the layer deleted, the document replaced), the stack is emptied here too,
 * so Apply is disabled until a filter is added for the layer now active.
 */
const FilterGallery: React.FC<{}> = () => {
  const { toolArgs, setToolArgs } = useCurrentTool();
  const reset = () => setToolArgs({ toolName: 'filter', stack: EMPTY_FILTER_STACK } satisfies FilterToolArgs);
  const { previewStack, applyStack, cancelPreview, refusal, status } = useFilterGallery({ onDraftDiscarded: reset });
  const statusId = useId();

  const stack = normalizeFilterStack((toolArgs as FilterToolArgs).stack);
  const hasActive = activeFilters(stack).length > 0;
  const full = stack.filters.length >= MAX_FILTER_STACK_LENGTH;

  const update = (next: FilterStack) => {
    setToolArgs({ toolName: 'filter', stack: next } satisfies FilterToolArgs);
    previewStack(next);
  };

  const handleAdd = (type: FilterType) => {
    const taken = new Set(stack.filters.map((entry) => entry.id));
    let n = 1;
    while (taken.has(`f${n}`)) n += 1;
    update(addFilter(stack, type, `f${n}`));
  };

  // Apply is async; a second click before it settles would commit the same stack twice.
  const applyingRef = useRef(false);
  const [applying, setApplying] = useState(false);
  const handleApply = async () => {
    if (applyingRef.current) return;
    applyingRef.current = true;
    setApplying(true);
    try {
      if ((await applyStack(stack)).ok) reset();
    } finally {
      applyingRef.current = false;
      setApplying(false);
    }
  };

  const handleCancel = () => {
    cancelPreview();
    reset();
  };

  return (
    <div className="flex h-full flex-row items-center gap-4" data-testid="filter-gallery-panel">
      <div role="group" aria-label="Filters" className="flex flex-row flex-wrap gap-1">
        {FILTER_CATALOG.map((entry) => (
          <button
            key={entry.type}
            type="button"
            className={`${SECONDARY_BUTTON} h-7 px-2 text-[11px] disabled:opacity-50`}
            disabled={!entry.available || full}
            title={entry.available ? `Add ${entry.label}` : entry.unavailableReason}
            aria-label={entry.available ? `Add ${entry.label}` : `${entry.label} (unavailable)`}
            onClick={entry.available ? () => handleAdd(entry.type as FilterType) : undefined}
            data-testid={`filter-gallery-add-${entry.type}`}
          >
            {entry.label}
          </button>
        ))}
      </div>

      {stack.filters.length === 0 && (
        <p className="m-0 text-[11px] text-gray-600 dark:text-gray-300" data-testid="filter-gallery-empty">
          No filters yet
        </p>
      )}
      <ol
        aria-label="Applied filters"
        className="m-0 flex list-none flex-col gap-1 p-0"
        data-testid="filter-gallery-stack"
      >
        {stack.filters.map((entry, index) => (
          <li key={entry.id} className="flex items-center gap-1 text-[11px]" data-testid="filter-gallery-entry">
            <label className="flex items-center gap-1">
              <input
                type="checkbox"
                checked={entry.enabled}
                onChange={(event) => update(setFilterEnabled(stack, entry.id, event.target.checked))}
                aria-label={`Show ${labelOf(entry.type)}`}
              />
              {labelOf(entry.type)}
            </label>
            <button
              type="button"
              className={`${SECONDARY_BUTTON} h-6 px-1 disabled:opacity-50`}
              disabled={index === 0}
              onClick={() => update(moveFilter(stack, index, index - 1))}
              aria-label={`Move ${labelOf(entry.type)} up`}
            >
              ↑
            </button>
            <button
              type="button"
              className={`${SECONDARY_BUTTON} h-6 px-1 disabled:opacity-50`}
              disabled={index === stack.filters.length - 1}
              onClick={() => update(moveFilter(stack, index, index + 1))}
              aria-label={`Move ${labelOf(entry.type)} down`}
            >
              ↓
            </button>
            <button
              type="button"
              className={`${SECONDARY_BUTTON} h-6 px-1`}
              onClick={() => update(removeFilter(stack, entry.id))}
              aria-label={`Delete ${labelOf(entry.type)}`}
            >
              ×
            </button>
          </li>
        ))}
      </ol>

      <div className="flex flex-row items-center gap-2">
        <button
          type="button"
          className={PRIMARY_BUTTON}
          onClick={() => void handleApply()}
          disabled={!hasActive || applying || refusal !== null}
          title={refusal?.message}
          aria-describedby={status ? statusId : undefined}
          data-testid="filter-gallery-apply"
        >
          Apply
        </button>
        <button
          type="button"
          className={SECONDARY_BUTTON}
          onClick={handleCancel}
          disabled={stack.filters.length === 0}
          data-testid="filter-gallery-cancel"
        >
          Cancel
        </button>
      </div>
      <RasterCommandNotice id={statusId} refusal={status} />
    </div>
  );
};

export default FilterGallery;
