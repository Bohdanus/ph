import { useState } from 'react';
import type { FormEvent } from 'react';
import type { Size } from '../../contexts/general-types.ts';
import {
  ASSUMED_PPI,
  CM_PER_INCH,
  MAX_PPI,
  MIN_PPI,
  toDocumentResolution,
  type DocumentResolution,
} from '../../contexts/document-resolution.ts';
import { RESAMPLE_METHODS, type ResampleMethod } from '../../contexts/image-size.ts';
import { useDialogFocusContainment } from '../../hooks/useDialogFocusContainment.ts';
import { DIALOG_SECONDARY_BUTTON, PRIMARY_BUTTON } from '../ToolbarsRight/buttonStyles.ts';

interface ImageSizeDialogProps {
  currentSize: Size;
  /** The document's pixels per inch, or null when it has none. */
  currentResolution: DocumentResolution;
  /** Why the document cannot take a size, or null when it can. */
  refusalFor: (size: Size) => string | null;
  /**
   * `method` is null for Resample off. `resolution` is given only when the user chose one. Returns null
   * when it is done, or the reason it is not; the dialog then stays open.
   */
  onApply: (size: Size, method: ResampleMethod | null, resolution?: number) => string | null;
  onClose: () => void;
}

type PhysicalUnits = 'inches' | 'cm';
type Units = 'pixels' | 'percent' | PhysicalUnits;
type Side = keyof Size;

const PER_INCH: Record<PhysicalUnits, number> = { inches: 1, cm: CM_PER_INCH };
const isPhysical = (units: Units): units is PhysicalUnits => units === 'inches' || units === 'cm';

const METHOD_LABELS: Record<ResampleMethod, string> = {
  smooth: 'Smooth (browser filter)',
  nearest: 'Nearest neighbour (hard edges)',
};

const LABEL_CLASS = 'mb-1 block text-sm font-bold text-gray-700 dark:text-gray-300';
const FIELD_CLASS =
  'w-full rounded border px-3 py-2 leading-tight text-gray-700 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200';

/** A field is kept as text, so it can be emptied while it is edited. */
const parseField = (value: string) => (value.trim() === '' ? Number.NaN : Number(value));

/** What a field shows, and the exact number behind it: a value the user did not type is not rounded by its text. */
type Field = Readonly<{ text: string; value: number }>;

const shortNumber = (value: number) => (Number.isFinite(value) ? String(Number(value.toFixed(4))) : '');
const field = (value: number): Field => ({ text: shortNumber(value), value });

const ImageSizeDialog = ({ currentSize, currentResolution, refusalFor, onApply, onClose }: ImageSizeDialogProps) => {
  const [units, setUnits] = useState<Units>('pixels');
  const [sides, setSides] = useState({ width: field(currentSize.width), height: field(currentSize.height) });
  const [ppi, setPpi] = useState(field(currentResolution ?? ASSUMED_PPI));
  // Whether the user chose a resolution: typed it, or entered a physical size that needs one. Only then is one
  // stored.
  const [ppiSource, setPpiSource] = useState<'none' | 'size' | 'typed'>('none');
  const [linked, setLinked] = useState(true);
  const [method, setMethod] = useState<ResampleMethod | 'off'>('smooth');
  const [applyRefusal, setApplyRefusal] = useState<string | null>(null);
  const { panelRef, handleKeyDown } = useDialogFocusContainment({ onEscape: onClose });

  const resample = method !== 'off';
  const sidePixels = (side: Side, atPpi = ppi.value) => {
    if (!resample) return currentSize[side];
    const { value } = sides[side];
    if (units === 'pixels') return value;
    if (units === 'percent') return Math.round((value * currentSize[side]) / 100);
    return Math.round((value * atPpi) / PER_INCH[units]);
  };
  const size: Size = { width: sidePixels('width'), height: sidePixels('height') };
  const ppiProblem =
    toDocumentResolution(ppi.value) === null
      ? `The resolution must be from ${MIN_PPI} to ${MAX_PPI.toLocaleString('en-US')} pixels per inch.`
      : null;
  const sizeRefusal = ppiProblem ?? (resample ? refusalFor(size) : null);
  const problem = sizeRefusal ?? applyRefusal;

  /** What the fields say for a number of pixels, in `next` units at `resolution`. */
  const sidesFor = (pixels: Size, next: Units, resolution: number) => {
    const amount = (side: Side) => {
      if (next === 'pixels') return pixels[side];
      if (next === 'percent') return (pixels[side] / currentSize[side]) * 100;
      return (pixels[side] / resolution) * PER_INCH[next];
    };
    return { width: field(amount('width')), height: field(amount('height')) };
  };

  /** The other side that keeps the aspect ratio. An unusable entry leaves it as it is. */
  const follow = (side: Side, value: number, other: Field) => {
    if (!(value > 0) || !Number.isFinite(value)) return other;
    if (units === 'percent') return field(value);
    const otherSide = side === 'width' ? 'height' : 'width';
    const scaled = (value * currentSize[otherSide]) / currentSize[side];
    return field(units === 'pixels' ? Math.max(1, Math.round(scaled)) : scaled);
  };
  const changeSide = (side: Side, text: string) => {
    const otherSide = side === 'width' ? 'height' : 'width';
    const entered = { text, value: parseField(text) };
    // With Resample off the pixels are fixed, so both sides follow and a new size is a new resolution.
    const other = linked || !resample ? follow(side, entered.value, sides[otherSide]) : sides[otherSide];
    setSides({ ...sides, [side]: entered, [otherSide]: other });
    if (isPhysical(units)) {
      if (!resample) setPpi(field((currentSize[side] / entered.value) * PER_INCH[units]));
      setPpiSource((source) => (!resample || source === 'typed' ? 'typed' : 'size'));
    }
    setApplyRefusal(null);
  };
  const changeLinked = (next: boolean) => {
    setLinked(next);
    if (next) setSides({ ...sides, height: follow('width', sides.width.value, sides.height) });
    setApplyRefusal(null);
  };
  /** The unit on show is what a new resolution keeps: pixels and percent keep the pixels, inches and cm the size. */
  const changePpi = (text: string) => {
    const value = parseField(text);
    setPpi({ text, value });
    setPpiSource('typed');
    if (!resample && toDocumentResolution(value) !== null) setSides(sidesFor(currentSize, units, value));
    setApplyRefusal(null);
  };
  /** A resolution that can be divided by: an unusable entry is put back before a physical size is shown. */
  const usablePpi = () => {
    if (ppiProblem === null) return ppi.value;
    const restored = field(currentResolution ?? ASSUMED_PPI);
    setPpi(restored);
    setPpiSource('none');
    return restored.value;
  };
  const changeUnits = (next: Units) => {
    if (next === units) return;
    // Physical sides are worth nothing at an unusable resolution. The unit stays, with the typed resolution and
    // its message, and an empty side stays empty: nothing the user has not entered completes the size.
    if ((isPhysical(units) || isPhysical(next)) && ppiProblem !== null) return;
    // A pixel entry that is not a positive whole number stays as typed: another unit would round it into a valid
    // size the user never entered. An empty field has no number to round.
    const unusable = ({ value }: Field) => Number.isFinite(value) && (!Number.isInteger(value) || value < 1);
    if (units === 'pixels' && (unusable(sides.width) || unusable(sides.height))) return;
    setSides(sidesFor({ width: sidePixels('width'), height: sidePixels('height') }, next, ppi.value));
    setUnits(next);
  };
  const changeMethod = (next: ResampleMethod | 'off') => {
    if (next === 'off') {
      const physical = isPhysical(units) ? units : 'inches';
      setSides(sidesFor(currentSize, physical, usablePpi()));
      setUnits(physical);
      setLinked(true);
      // The entered size is dropped with the resample, and the resolution it alone needed goes with it.
      setPpiSource((source) => (source === 'size' ? 'none' : source));
    }
    setMethod(next);
    setApplyRefusal(null);
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (sizeRefusal !== null) return;
    const refused = onApply(size, resample ? method : null, ...(ppiSource !== 'none' ? [ppi.value] : []));
    if (refused === null) onClose();
    else setApplyRefusal(refused);
  };

  const physicalUnits = isPhysical(units) ? units : 'inches';
  const physicalSize = sidesFor(size, physicalUnits, ppi.value);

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
        value={sides[side].text}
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
                <dt className="font-bold">Physical Size</dt>
                <dd className="m-0" data-testid="image-size-physical">
                  {sizeRefusal === null
                    ? `${physicalSize.width.text} × ${physicalSize.height.text} ${physicalUnits === 'cm' ? 'cm' : 'in'}`
                    : '–'}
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
                    <option value="pixels" disabled={!resample}>
                      Pixels
                    </option>
                    <option value="percent" disabled={!resample}>
                      Percent
                    </option>
                    <option value="inches">Inches</option>
                    <option value="cm">Centimetres</option>
                  </select>
                </div>
              </div>
              <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                <input
                  type="checkbox"
                  checked={linked}
                  disabled={!resample}
                  onChange={(event) => changeLinked(event.target.checked)}
                  data-testid="image-size-linked"
                />
                Constrain aspect ratio
              </label>
              <div>
                <label htmlFor="image-size-resolution" className={LABEL_CLASS}>
                  Resolution (pixels/inch)
                </label>
                <input
                  id="image-size-resolution"
                  type="number"
                  step="any"
                  className={FIELD_CLASS}
                  value={ppi.text}
                  onChange={(event) => changePpi(event.target.value)}
                  aria-describedby={problem !== null ? 'image-size-problem' : undefined}
                  data-testid="image-size-resolution-input"
                />
                {currentResolution === null && ppiSource === 'none' && (
                  <p className="m-0 mt-1 text-xs text-gray-600 dark:text-gray-300" data-testid="image-size-assumed">
                    This image has no resolution. {ASSUMED_PPI} is assumed until you enter one.
                  </p>
                )}
              </div>
              <div>
                <label htmlFor="image-size-method" className={LABEL_CLASS}>
                  Resample
                </label>
                <select
                  id="image-size-method"
                  className={FIELD_CLASS}
                  value={method}
                  onChange={(event) => changeMethod(event.target.value as ResampleMethod | 'off')}
                  data-testid="image-size-method"
                >
                  {RESAMPLE_METHODS.map((option) => (
                    <option key={option} value={option}>
                      {METHOD_LABELS[option]}
                    </option>
                  ))}
                  <option value="off">Off (keep the pixels)</option>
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
