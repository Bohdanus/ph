import { useId, useState, type FormEvent, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { DIALOG_SECONDARY_BUTTON, PRIMARY_BUTTON } from '../ToolbarsRight/buttonStyles.ts';
import { useDialogFocusContainment } from '../../hooks/useDialogFocusContainment.ts';
import { useFilterDialog, type PreviewScheduler } from '../../hooks/useFilterDialog.ts';
import type { FilterParamSchema, FilterParamUnit, RegisteredFilterType } from '../../filters/filter-registry.ts';

/**
 * A filter command's dialog (PEWORK-245), generated from the filter's parameter schema: per
 * parameter a slider and a number field, then Preview (on by default), OK and Cancel. Enter is OK
 * from any control but a button (a button's own Enter presses it), Escape is Cancel, and the
 * keyboard and focus stay inside through `useDialogFocusContainment`.
 *
 * The preview is the canvas itself, so the panel sits at the top right over a transparent,
 * inert backdrop rather than dimming and covering the image. The session, the preview and the
 * commit are `useFilterDialog`'s.
 */

/** Positions on a logarithmic slider: fine enough that every position is under one radius step. */
const LOG_SLIDER_POSITIONS = 1000;

const UNIT_LABELS: Record<FilterParamUnit, string> = { px: 'Pixels', percent: '%', none: '' };

const formatParam = (value: number, schema: FilterParamSchema) =>
  schema.type === 'decimal' ? value.toFixed(schema.decimals) : String(value);

/** Whether the slider maps logarithmically: asked for, and possible (a positive range). */
const isLogSlider = (schema: FilterParamSchema) => schema.slider === 'log' && schema.min > 0;

/**
 * Slider position for a value and back. UI only: the value the slider proposes is clamped and
 * snapped to the schema's grid (`clampFilterParam`) before anything runs, so `Math.log` here never
 * reaches the filter's arithmetic.
 */
const sliderPosition = (value: number, schema: FilterParamSchema) =>
  isLogSlider(schema)
    ? Math.round((LOG_SLIDER_POSITIONS * Math.log(value / schema.min)) / Math.log(schema.max / schema.min))
    : value;
const sliderValue = (position: number, schema: FilterParamSchema) =>
  isLogSlider(schema)
    ? schema.min * Math.exp((position / LOG_SLIDER_POSITIONS) * Math.log(schema.max / schema.min))
    : position;

type ParamControlProps = {
  schema: FilterParamSchema;
  value: number;
  disabled: boolean;
  onChange: (value: number) => void;
};

function ParamControl({ schema, value, disabled, onChange }: ParamControlProps) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const unit = UNIT_LABELS[schema.unit];
  const log = isLogSlider(schema);

  // The keys step by the schema's own step on both mappings: on the logarithmic one a single
  // position near the minimum is less than a step, which would snap back to the same value and
  // leave the keyboard stuck there.
  const stepWithKeys = (event: KeyboardEvent<HTMLInputElement>) => {
    const steps: Record<string, number> = {
      ArrowRight: 1,
      ArrowUp: 1,
      ArrowLeft: -1,
      ArrowDown: -1,
      PageUp: 10,
      PageDown: -10,
    };
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      onChange(event.key === 'Home' ? schema.min : schema.max);
    } else if (event.key in steps) {
      event.preventDefault();
      onChange(value + steps[event.key]! * schema.step);
    }
  };

  return (
    <div className="mb-4" data-testid={`filter-dialog-param-${schema.key}`}>
      <div className="mb-2 flex items-center gap-2">
        <label htmlFor={`${id}-input`} className="text-sm font-bold text-gray-700 dark:text-gray-300">
          {schema.label}:
        </label>
        <input
          id={`${id}-input`}
          type="text"
          inputMode={schema.type === 'decimal' ? 'decimal' : 'numeric'}
          autoComplete="off"
          disabled={disabled}
          value={draft ?? formatParam(value, schema)}
          onChange={(event) => {
            const text = event.target.value;
            setDraft(text);
            const parsed = Number(text.trim());
            if (text.trim() !== '' && Number.isFinite(parsed)) onChange(parsed);
          }}
          onBlur={() => setDraft(null)}
          className="h-10 w-24 rounded border px-2 text-right text-gray-700 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200"
          data-testid={`filter-dialog-param-${schema.key}-input`}
        />
        {unit && <span className="text-sm text-gray-600 dark:text-gray-300">{unit}</span>}
      </div>
      <input
        type="range"
        aria-label={schema.label}
        aria-valuetext={`${formatParam(value, schema)}${unit ? ` ${unit.toLowerCase()}` : ''}`}
        min={log ? 0 : schema.min}
        max={log ? LOG_SLIDER_POSITIONS : schema.max}
        step={log ? 1 : schema.step}
        disabled={disabled}
        value={sliderPosition(value, schema)}
        onChange={(event) => {
          setDraft(null);
          onChange(sliderValue(Number(event.target.value), schema));
        }}
        onKeyDown={stepWithKeys}
        className="h-8 w-full cursor-pointer accent-blue-600"
        data-testid={`filter-dialog-param-${schema.key}-slider`}
      />
    </div>
  );
}

export type FilterDialogProps = Readonly<{
  type: RegisteredFilterType;
  onClose: () => void;
  /** For tests: when previews run. */
  schedulePreview?: PreviewScheduler;
}>;

export default function FilterDialog({ type, onClose, schedulePreview }: FilterDialogProps) {
  const { definition, params, setParam, preview, setPreview, ok, cancel, status } = useFilterDialog({
    type,
    onClose,
    schedulePreview,
  });
  const [busy, setBusy] = useState(false);
  const titleId = useId();
  const statusId = useId();
  const { panelRef, handleKeyDown } = useDialogFocusContainment({ onEscape: cancel });

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    const result = await ok();
    // On success the session has closed the dialog; otherwise its reason is in `status`.
    if (!result.ok) setBusy(false);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Enter' && !(event.target instanceof HTMLButtonElement)) {
      event.preventDefault();
      event.stopPropagation();
      void submit();
      return;
    }
    handleKeyDown(event);
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submit();
  };

  return createPortal(
    <div
      ref={panelRef}
      onKeyDown={onKeyDown}
      className="fixed inset-0 z-[1050] outline-none"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={status ? statusId : undefined}
      data-testid="filter-dialog"
    >
      {/* Inert and transparent: the canvas under it is the preview, so it is not dimmed. */}
      <div className="fixed inset-0" aria-hidden="true" data-testid="filter-dialog-backdrop" />
      <form
        onSubmit={onSubmit}
        className="absolute right-4 top-16 w-[min(22rem,calc(100vw-2rem))] rounded-lg border border-gray-300 bg-white p-4 shadow-xl dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
        data-testid="filter-dialog-form"
      >
        <h2 id={titleId} className="m-0 mb-4 text-lg font-semibold" data-testid="filter-dialog-title">
          {definition.label}
        </h2>
        {definition.params.map((schema) => (
          <ParamControl
            key={schema.key}
            schema={schema}
            value={params[schema.key] ?? schema.default}
            disabled={busy}
            onChange={(value) => setParam(schema.key, value)}
          />
        ))}
        <label className="mb-4 flex min-h-9 items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
          <input
            type="checkbox"
            checked={preview}
            disabled={busy}
            onChange={(event) => setPreview(event.target.checked)}
            className="h-5 w-5 accent-blue-600"
            data-testid="filter-dialog-preview"
          />
          Preview
        </label>
        {status && (
          <p
            id={statusId}
            role="status"
            className="m-0 mb-4 text-xs leading-snug text-red-700 dark:text-red-300"
            data-testid="filter-dialog-status"
          >
            {status.message}
          </p>
        )}
        <div className="flex justify-end">
          <button
            type="button"
            className={DIALOG_SECONDARY_BUTTON}
            disabled={busy}
            onClick={cancel}
            data-testid="filter-dialog-cancel"
          >
            Cancel
          </button>
          <button
            type="submit"
            className={`${PRIMARY_BUTTON} min-w-[5rem]`}
            disabled={busy}
            data-testid="filter-dialog-ok"
          >
            OK
          </button>
        </div>
      </form>
    </div>,
    document.body
  );
}
