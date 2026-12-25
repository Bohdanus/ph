import { useState } from 'react';
import type { FormEvent } from 'react';
import type { Size } from '../../contexts/general-types.ts';
import { RESAMPLE_METHODS, type ResampleMethod } from '../../contexts/image-size.ts';
import { useDialogFocusContainment } from '../../hooks/useDialogFocusContainment.ts';
import { DIALOG_SECONDARY_BUTTON, PRIMARY_BUTTON } from '../ToolbarsRight/buttonStyles.ts';

interface ImageSizeDialogProps {
  currentSize: Size;
  /** Why the document cannot take a size, or null when it can. */
  refusalFor: (size: Size) => string | null;
  /** Returns null when the image was resized, or the reason it was not; the dialog then stays open. */
  onApply: (size: Size, method: ResampleMethod) => string | null;
  onClose: () => void;
}

type Units = 'pixels' | 'percent';
type Side = keyof Size;

const METHOD_LABELS: Record<ResampleMethod, string> = {
  smooth: 'Smooth (browser filter)',
  nearest: 'Nearest neighbour (hard edges)',
};

const LABEL_CLASS = 'mb-1 block text-sm font-bold text-gray-700 dark:text-gray-300';
const FIELD_CLASS =
  'w-full rounded border px-3 py-2 leading-tight text-gray-700 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200';

/** A field is kept as text, so it can be emptied while it is edited. */
const parseField = (value: string) => (value.trim() === '' ? Number.NaN : Number(value));

/** Four decimals hold every whole pixel of the longest side the app allows. */
const percentText = (pixels: number, current: number) => String(Number(((pixels / current) * 100).toFixed(4)));

const ImageSizeDialog = ({ currentSize, refusalFor, onApply, onClose }: ImageSizeDialogProps) => {
  const [fields, setFields] = useState({ width: String(currentSize.width), height: String(currentSize.height) });
  const [units, setUnits] = useState<Units>('pixels');
  const [linked, setLinked] = useState(true);
  const [method, setMethod] = useState<ResampleMethod>('smooth');
  const [applyRefusal, setApplyRefusal] = useState<string | null>(null);
  const { panelRef, handleKeyDown } = useDialogFocusContainment({ onEscape: onClose });

  const sidePixels = (side: Side) => {
    const value = parseField(fields[side]);
    return units === 'pixels' ? value : Math.round((value * currentSize[side]) / 100);
  };
  const size: Size = { width: sidePixels('width'), height: sidePixels('height') };
  const sizeRefusal = refusalFor(size);
  const problem = sizeRefusal ?? applyRefusal;

  /** The text of the other side that keeps the aspect ratio. An unusable entry leaves it as it is. */
  const follow = (side: Side, text: string, other: string) => {
    const value = parseField(text);
    if (!(value > 0) || !Number.isFinite(value)) return other;
    if (units === 'percent') return text;
    const otherSide = side === 'width' ? 'height' : 'width';
    return String(Math.max(1, Math.round((value * currentSize[otherSide]) / currentSize[side])));
  };
  const changeSide = (side: Side, text: string) => {
    const otherSide = side === 'width' ? 'height' : 'width';
    setFields({ ...fields, [side]: text, ...(linked ? { [otherSide]: follow(side, text, fields[otherSide]) } : {}) });
    setApplyRefusal(null);
  };
  const changeLinked = (next: boolean) => {
    setLinked(next);
    if (next) setFields({ ...fields, height: follow('width', fields.width, fields.height) });
    setApplyRefusal(null);
  };
  const changeUnits = (next: Units) => {
    const convert = (side: Side) => {
      const pixels = Number.isFinite(size[side]) ? size[side] : currentSize[side];
      return next === 'pixels' ? String(pixels) : percentText(pixels, currentSize[side]);
    };
    if (next !== units) setFields({ width: convert('width'), height: convert('height') });
    setUnits(next);
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (sizeRefusal !== null) return;
    const refused = onApply(size, method);
    if (refused === null) onClose();
    else setApplyRefusal(refused);
  };

  const sideField = (side: Side, label: string) => (
    <div>
      <label htmlFor={`image-size-${side}`} className={LABEL_CLASS}>
        {label}
      </label>
      <input
        id={`image-size-${side}`}
        type="number"
        step={units === 'pixels' ? '1' : 'any'}
        className={FIELD_CLASS}
        value={fields[side]}
        onChange={(event) => changeSide(side, event.target.value)}
        aria-describedby={problem !== null ? 'image-size-problem' : undefined}
        data-testid={`image-size-${side}-input`}
      />
    </div>
  );

  return (
    <div
      ref={panelRef}
      onKeyDown={handleKeyDown}
      className="fixed inset-0 z-[1050] flex items-center justify-center overflow-y-auto overflow-x-hidden outline-none focus:outline-none"
      role="dialog"
      aria-modal="true"
      aria-labelledby="image-size-dialog-title"
      data-testid="image-size-dialog"
    >
      <div
        className="fixed inset-0 bg-black/25 transition-opacity"
        onClick={onClose}
        aria-hidden="true"
        data-testid="image-size-dialog-backdrop"
      />
      <div className="relative mx-auto my-6 w-full max-w-md px-4">
        <div className="relative flex w-full flex-col rounded-lg border-0 bg-white shadow-lg outline-none focus:outline-none dark:bg-gray-800 dark:text-gray-100">
          <div className="flex items-center justify-between rounded-t border-b border-solid border-gray-200 p-4 dark:border-gray-700">
            <h2 id="image-size-dialog-title" className="m-0 text-xl font-semibold">
              Image Size
            </h2>
            <button
              className="ml-auto border-0 bg-transparent p-1 text-3xl font-semibold leading-none text-black opacity-50 outline-none hover:opacity-100 focus:outline-none dark:text-white"
              type="button"
              aria-label="Close Image Size"
              onClick={onClose}
              data-testid="image-size-dialog-close-button"
            >
              <span className="relative top-[-7px] block h-6 w-6 text-2xl">×</span>
            </button>
          </div>
          {/* `noValidate`: the reason below covers every refusal, so the browser's own bubble is not needed. */}
          <form onSubmit={handleSubmit} noValidate data-testid="image-size-dialog-form">
            <div className="space-y-4 p-6">
              <dl className="mx-0 mb-4 mt-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm text-gray-700 dark:text-gray-300">
                <dt className="font-bold">Current Size</dt>
                <dd className="m-0" data-testid="image-size-current">
                  {currentSize.width} × {currentSize.height} px
                </dd>
                <dt className="font-bold">New Size</dt>
                <dd className="m-0" data-testid="image-size-new">
                  {sizeRefusal === null ? `${size.width} × ${size.height} px` : '–'}
                </dd>
              </dl>
              <div className="grid grid-cols-3 gap-3">
                {sideField('width', 'Width')}
                {sideField('height', 'Height')}
                <div>
                  <label htmlFor="image-size-units" className={LABEL_CLASS}>
                    Units
                  </label>
                  <select
                    id="image-size-units"
                    className={FIELD_CLASS}
                    value={units}
                    onChange={(event) => changeUnits(event.target.value as Units)}
                    data-testid="image-size-units"
                  >
                    <option value="pixels">Pixels</option>
                    <option value="percent">Percent</option>
                  </select>
                </div>
              </div>
              <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                <input
                  type="checkbox"
                  checked={linked}
                  onChange={(event) => changeLinked(event.target.checked)}
                  data-testid="image-size-linked"
                />
                Constrain aspect ratio
              </label>
              <div>
                <label htmlFor="image-size-method" className={LABEL_CLASS}>
                  Resample
                </label>
                <select
                  id="image-size-method"
                  className={FIELD_CLASS}
                  value={method}
                  onChange={(event) => setMethod(event.target.value as ResampleMethod)}
                  data-testid="image-size-method"
                >
                  {RESAMPLE_METHODS.map((option) => (
                    <option key={option} value={option}>
                      {METHOD_LABELS[option]}
                    </option>
                  ))}
                </select>
              </div>
              {problem !== null && (
                <p id="image-size-problem" role="alert" className="m-0 text-sm text-red-700 dark:text-red-300">
                  {problem}
                </p>
              )}
            </div>
            <div className="flex items-center justify-end rounded-b border-t border-solid border-gray-200 p-4 dark:border-gray-700">
              <button
                className={DIALOG_SECONDARY_BUTTON}
                type="button"
                onClick={onClose}
                data-testid="image-size-dialog-cancel-button"
              >
                Cancel
              </button>
              <button
                className={`${PRIMARY_BUTTON} px-10 ml-3`}
                type="submit"
                disabled={sizeRefusal !== null}
                data-testid="image-size-dialog-submit-button"
              >
                OK
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};

export default ImageSizeDialog;
