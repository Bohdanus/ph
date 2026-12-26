import { useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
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
 *
 * A filter that runs in slices (Median, Surface Blur, Dust & Scratches; PEWORK-248) has no Preview
 * box: the dialog says so, states each value's range (this app's own limits), estimates the time on
 * this layer, and while OK runs it shows a progress bar and keeps Cancel, and Escape, working: they
 * stop the run and leave the dialog open with its values.
 */

/** Positions on a logarithmic slider: fine enough that every position is under one radius step. */
const LOG_SLIDER_POSITIONS = 1000;

const UNIT_LABELS: Record<FilterParamUnit, string> = { px: 'Pixels', percent: '%', levels: 'Levels', none: '' };

/** "Radius 1 to 100 px", the range the control accepts, for a filter with no live preview to show it. */
const rangeHint = (schema: FilterParamSchema) => {
  const unit =
    schema.unit === 'px' ? ' px' : schema.unit === 'levels' ? ' levels' : schema.unit === 'percent' ? ' %' : '';
  return `${schema.label} ${schema.min} to ${schema.max}${unit}${schema.unit === 'px' ? " (this app's limit)" : ''}`;
};

/** A duration as a person reads it: "under a second", "12 s", "3 min", "1.4 h". */
const formatDuration = (ms: number) => {
  if (ms < 1000) return 'under a second';
  const seconds = Math.round(ms / 1000);
  if (seconds < 90) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 90 ? `${minutes} min` : `${(minutes / 60).toFixed(1)} h`;
};

/** A layer's size: megapixels from a tenth of one up, otherwise the count. */
const formatPixels = (pixels: number) =>
  pixels >= 100_000 ? `${(pixels / 1_000_000).toFixed(1)} megapixels` : `${pixels.toLocaleString('en-US')} pixels`;

/** An estimate this long is worth a warning before the user presses OK. */
const LONG_ESTIMATE_MS = 60_000;

const formatParam = (value: number, schema: FilterParamSchema) =>
  schema.type === 'decimal' ? value.toFixed(schema.decimals) : String(value);

/** Parse only ordinary finite decimal notation that the field visibly accepts. */
const parseParamDraft = (text: string): number | null => {
  const trimmed = text.trim();
  const pattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
  if (!pattern.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
};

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
  /** The range, stated under the control, for a filter that has no preview to show it. */
  hint?: string;
  onChange: (value: number) => void;
};

function ParamControl({ schema, value, disabled, hint, onChange }: ParamControlProps) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const invalid = draft !== null && parseParamDraft(draft) === null;
  const unit = UNIT_LABELS[schema.unit];
  const log = isLogSlider(schema);

  // The keys step by the schema's own step on both mappings: on the logarithmic one a single
  // position near the minimum is less than a step, which would snap back to the same value and
  // leave the keyboard stuck there.
  const stepWithKeys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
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
      setDraft(null);
      onChange(event.key === 'Home' ? schema.min : schema.max);
    } else if (event.key in steps) {
      event.preventDefault();
      setDraft(null);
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
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? `${id}-error` : undefined}
          onChange={(event) => {
            const text = event.target.value;
            setDraft(text);
            const parsed = parseParamDraft(text);
            if (parsed !== null) onChange(parsed);
          }}
          onBlur={() => {
            if (!invalid) setDraft(null);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229 || event.key !== 'Enter' || draft === null) {
              return;
            }
            if (invalid) {
              event.preventDefault();
              event.stopPropagation();
              event.currentTarget.focus();
              return;
            }
            // Enter submits without the browser blurring a text field. Drop the raw draft first
            // and normalize the live DOM value before the dialog's bubbling submit handler runs.
            event.currentTarget.value = formatParam(value, schema);
            setDraft(null);
          }}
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
      {/* Under the slider: moving the slider removes it, and nothing above the pointer may shift then. */}
      {invalid && (
        <p id={`${id}-error`} className="m-0 text-sm text-red-700 dark:text-red-300">
          Enter a finite decimal number.
        </p>
      )}
      {hint && (
        <p
          className="m-0 text-xs text-gray-600 dark:text-gray-300"
          data-testid={`filter-dialog-param-${schema.key}-range`}
        >
          {hint}
        </p>
      )}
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
  const {
    definition,
    params,
    setParam,
    preview,
    setPreview,
    ok,
    cancel,
    status,
    sliced,
    progress,
    pixelCount,
    estimateMs,
  } = useFilterDialog({
    type,
    onClose,
    schedulePreview,
  });
  const [busy, setBusy] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const statusId = useId();
  const { panelRef, handleKeyDown } = useDialogFocusContainment({ onEscape: cancel });

  const submit = async () => {
    if (busy) return;
    const invalidField = panelRef.current?.querySelector<HTMLInputElement>('input[aria-invalid="true"]');
    if (invalidField) {
      invalidField.focus();
      return;
    }
    setBusy(true);
    // The fields are disabled while a sliced run goes on; keep the keyboard on the one control that works.
    if (sliced) cancelRef.current?.focus();
    const result = await ok();
    // On success the session has closed the dialog; otherwise its reason is in `status`.
    if (!result.ok) setBusy(false);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) {
      handleKeyDown(event);
      return;
    }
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
            hint={sliced ? rangeHint(schema) : undefined}
            onChange={(value) => setParam(schema.key, value)}
          />
        ))}
        {sliced ? (
          <div className="mb-4 text-xs leading-snug text-gray-700 dark:text-gray-300">
            <p className="m-0 mb-2" data-testid="filter-dialog-sliced-note">
              No live preview. {definition.label} runs when you press OK, in small steps so the page stays usable, with
              progress and Cancel. Nothing changes until it has finished.
            </p>
            {estimateMs !== null && (
              <p className="m-0" data-testid="filter-dialog-estimate">
                This layer has {formatPixels(pixelCount)}. At these values it takes about {formatDuration(estimateMs)},
                a guide measured on one computer; a slower or busier one takes longer.
                {estimateMs > LONG_ESTIMATE_MS
                  ? ' That is a long time: choose smaller values, or cancel at any time.'
                  : ''}
              </p>
            )}
          </div>
        ) : (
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
        )}
        {progress && (
          <div className="mb-4" data-testid="filter-dialog-progress-block">
            <div
              role="progressbar"
              aria-label={`${definition.label} progress`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progress.percent}
              className="h-2 w-full overflow-hidden rounded bg-gray-200 dark:bg-gray-600"
              data-testid="filter-dialog-progress"
            >
              <div className="h-full bg-blue-600" style={{ width: `${progress.percent}%` }} />
            </div>
            <p
              className="m-0 mt-1 text-xs text-gray-700 dark:text-gray-300"
              aria-live="off"
              data-testid="filter-dialog-progress-text"
            >
              Applying… {progress.percent} %
              {progress.etaMs !== null ? `, about ${formatDuration(progress.etaMs)} left` : ''}. Cancel or Escape stops
              it.
            </p>
          </div>
        )}
        {status && (
          <p
            id={statusId}
            role="status"
            className={`m-0 mb-4 text-xs leading-snug ${
              status.code === 'cancelled' ? 'text-gray-700 dark:text-gray-300' : 'text-red-700 dark:text-red-300'
            }`}
            data-testid="filter-dialog-status"
          >
            {status.message}
          </p>
        )}
        <div className="flex justify-end">
          <button
            ref={cancelRef}
            type="button"
            className={DIALOG_SECONDARY_BUTTON}
            disabled={busy && !sliced}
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
