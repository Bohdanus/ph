import { useState } from 'react';
import type { FormEvent } from 'react';
import { CANVAS_ANCHORS, type CanvasAnchor, canvasSizeRefusal } from '../../contexts/canvas-size.ts';
import type { LayersRecord } from '../../contexts/layer-types.ts';
import type { Size } from '../../contexts/general-types.ts';
import { useDialogFocusContainment } from '../../hooks/useDialogFocusContainment.ts';
import { DIALOG_SECONDARY_BUTTON, PRIMARY_BUTTON } from '../ToolbarsRight/buttonStyles.ts';

interface CanvasSizeDialogProps {
  currentSize: Size;
  /** Counted against the PSD pixel limit with the canvas. */
  layers?: LayersRecord;
  /** Returns false when the document could not take the change; the dialog then stays open. */
  onApply: (size: Size, anchor: CanvasAnchor) => boolean;
  onClose: () => void;
}

const ANCHOR_LABELS: Record<CanvasAnchor, string> = {
  'top-left': 'Top left',
  top: 'Top',
  'top-right': 'Top right',
  left: 'Left',
  center: 'Center',
  right: 'Right',
  'bottom-left': 'Bottom left',
  bottom: 'Bottom',
  'bottom-right': 'Bottom right',
};

const LABEL_CLASS = 'mb-1 block text-sm font-bold text-gray-700 dark:text-gray-300';
const FIELD_CLASS =
  'w-full rounded border px-3 py-2 leading-tight text-gray-700 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200';

/** A field is kept as text, so it can be emptied or hold a lone minus sign while it is edited. */
const parseField = (value: string) => (value.trim() === '' ? Number.NaN : Number(value));

const CanvasSizeDialog = ({ currentSize, layers, onApply, onClose }: CanvasSizeDialogProps) => {
  const [width, setWidth] = useState(String(currentSize.width));
  const [height, setHeight] = useState(String(currentSize.height));
  const [relative, setRelative] = useState(false);
  const [anchor, setAnchor] = useState<CanvasAnchor>('center');
  const [applyFailed, setApplyFailed] = useState(false);
  const { panelRef, handleKeyDown } = useDialogFocusContainment({ onEscape: onClose });

  const size: Size = {
    width: parseField(width) + (relative ? currentSize.width : 0),
    height: parseField(height) + (relative ? currentSize.height : 0),
  };
  const sizeRefusal = canvasSizeRefusal(size, currentSize, layers);
  const problem =
    sizeRefusal ??
    (applyFailed ? 'The canvas size could not be changed now. Finish the current edit, then try again.' : null);

  // The entered result survives the switch: 850 on an 800 pixel canvas becomes +50, and back. A field that holds no
  // number stays empty, so switching cannot complete a size the user has not typed.
  const toggleRelative = (next: boolean) => {
    const convert = (side: number, current: number) => {
      if (!Number.isFinite(side)) return '';
      return String(next ? side - current : side);
    };
    setWidth(convert(size.width, currentSize.width));
    setHeight(convert(size.height, currentSize.height));
    setRelative(next);
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (sizeRefusal !== null) return;
    if (onApply(size, anchor)) onClose();
    else setApplyFailed(true);
  };

  return (
    <div
      ref={panelRef}
      onKeyDown={handleKeyDown}
      className="fixed inset-0 z-[1050] flex items-center justify-center overflow-y-auto overflow-x-hidden outline-none focus:outline-none"
      role="dialog"
      aria-modal="true"
      aria-labelledby="canvas-size-dialog-title"
      data-testid="canvas-size-dialog"
    >
      <div
        className="fixed inset-0 bg-black/25 transition-opacity"
        onClick={onClose}
        aria-hidden="true"
        data-testid="canvas-size-dialog-backdrop"
      />
      <div className="relative mx-auto my-6 w-full max-w-md px-4">
        <div className="relative flex w-full flex-col rounded-lg border-0 bg-white shadow-lg outline-none focus:outline-none dark:bg-gray-800 dark:text-gray-100">
          <div className="flex items-center justify-between rounded-t border-b border-solid border-gray-200 p-4 dark:border-gray-700">
            <h2 id="canvas-size-dialog-title" className="m-0 text-xl font-semibold">
              Canvas Size
            </h2>
            <button
              className="ml-auto border-0 bg-transparent p-1 text-3xl font-semibold leading-none text-black opacity-50 outline-none hover:opacity-100 focus:outline-none dark:text-white"
              type="button"
              aria-label="Close Canvas Size"
              onClick={onClose}
              data-testid="canvas-size-dialog-close-button"
            >
              <span className="relative top-[-7px] block h-6 w-6 text-2xl">×</span>
            </button>
          </div>
          {/* `noValidate`: the reason below covers every refusal, so the browser's own bubble is not needed. */}
          <form onSubmit={handleSubmit} noValidate data-testid="canvas-size-dialog-form">
            <div className="space-y-4 p-6">
              <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm text-gray-700 dark:text-gray-300">
                <dt className="font-bold">Current Size</dt>
                <dd className="m-0" data-testid="canvas-size-current">
                  {currentSize.width} × {currentSize.height} px
                </dd>
                <dt className="font-bold">New Size</dt>
                <dd className="m-0" data-testid="canvas-size-new">
                  {sizeRefusal === null ? `${size.width} × ${size.height} px` : '–'}
                </dd>
              </dl>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="canvas-size-width" className={LABEL_CLASS}>
                    Width (px)
                  </label>
                  <input
                    id="canvas-size-width"
                    type="number"
                    step="1"
                    className={FIELD_CLASS}
                    value={width}
                    onChange={(event) => setWidth(event.target.value)}
                    aria-describedby={problem !== null ? 'canvas-size-problem' : undefined}
                    data-testid="canvas-size-width-input"
                  />
                </div>
                <div>
                  <label htmlFor="canvas-size-height" className={LABEL_CLASS}>
                    Height (px)
                  </label>
                  <input
                    id="canvas-size-height"
                    type="number"
                    step="1"
                    className={FIELD_CLASS}
                    value={height}
                    onChange={(event) => setHeight(event.target.value)}
                    aria-describedby={problem !== null ? 'canvas-size-problem' : undefined}
                    data-testid="canvas-size-height-input"
                  />
                </div>
              </div>
              <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-300">
                <input
                  type="checkbox"
                  checked={relative}
                  onChange={(event) => toggleRelative(event.target.checked)}
                  data-testid="canvas-size-relative"
                />
                Relative
              </label>
              <fieldset className="m-0 border-0 p-0">
                <legend className={LABEL_CLASS}>Anchor</legend>
                <div className="grid w-max grid-cols-3 gap-1">
                  {CANVAS_ANCHORS.map((option) => (
                    <label
                      key={option}
                      title={ANCHOR_LABELS[option]}
                      className="grid h-10 w-10 cursor-pointer place-items-center rounded border border-gray-300 dark:border-gray-600"
                    >
                      <input
                        type="radio"
                        name="canvas-size-anchor"
                        aria-label={ANCHOR_LABELS[option]}
                        checked={anchor === option}
                        onChange={() => setAnchor(option)}
                        data-testid={`canvas-size-anchor-${option}`}
                      />
                    </label>
                  ))}
                </div>
              </fieldset>
              {problem !== null && (
                <p id="canvas-size-problem" role="alert" className="m-0 text-sm text-red-700 dark:text-red-300">
                  {problem}
                </p>
              )}
            </div>
            <div className="flex items-center justify-end rounded-b border-t border-solid border-gray-200 p-4 dark:border-gray-700">
              <button
                className={DIALOG_SECONDARY_BUTTON}
                type="button"
                onClick={onClose}
                data-testid="canvas-size-dialog-cancel-button"
              >
                Cancel
              </button>
              <button
                className={`${PRIMARY_BUTTON} px-10 ml-3`}
                type="submit"
                disabled={sizeRefusal !== null}
                data-testid="canvas-size-dialog-submit-button"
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

export default CanvasSizeDialog;
