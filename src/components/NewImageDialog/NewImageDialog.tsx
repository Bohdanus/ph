import { useEffect, useRef, useState } from 'react';
import AspectPreview from './AspectPreview';
import type { ReactNode } from 'react';
import { PRESETS, computePixelsFromPreset } from '../../constants/imagePresets';
import type { NewDocumentBlankParams } from '../../contexts/tool-types.ts';
import { PRIMARY_BUTTON, DIALOG_SECONDARY_BUTTON } from '../ToolbarsRight/buttonStyles.ts';
import { useDialogFocusContainment } from '../../hooks/useDialogFocusContainment.ts';

interface NewImageDialogProps {
  onClose: () => void;
  // The payload is `NewDocumentBlankParams` and nothing else: a pixel `size`, a `color` that is
  // always sent and required by the type, and `opacity` -- the last parameter, which says
  // whether the background is opaque, false leaving it transparent.
  //
  // `resolution` (ppi) is sent for the physical presets only: there the resolution field is on show
  // and made the pixel size. It is the document's (`document-resolution.ts`), not the layer's. A size
  // in pixels names no resolution, so none is sent and the document has none; Image Size can set one.
  // Editing either dimension makes the preset `custom` again, which hides the field.
  onCreate: (params: NewDocumentBlankParams) => void;
  /** Asked at each submit. A message keeps the dialog open, with its inputs, and `onCreate` is not called. */
  refuseSubmit?: () => string | null;
}

const MAX_SIDE = 10000;
const MAX_DPI = 2400;
const clampSide = (value: number) => Math.min(MAX_SIDE, Math.max(1, value)) || 1;
/** The whole number from 1 to `max` that the field's text stands for (`1e3` is 1000), or null while it is none. */
const parseWhole = (draft: string, max: number): number | null => {
  const value = draft === '' ? NaN : Number(draft);
  return Number.isInteger(value) && value >= 1 && value <= max ? value : null;
};

const LABEL_CLASS = 'mb-1 block text-sm font-bold text-gray-700 dark:text-gray-300';
const ERROR_CLASS = 'mb-0 mt-1 text-sm text-red-700 dark:text-red-300';
const FIELD_CLASS =
  'w-full rounded border px-3 py-2 leading-tight text-gray-700 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200';

/** "A4 (210 × 297 mm)" is a title and a physical size; "Photo 4 × 6 in" and "Custom" are only a title. */
const splitPresetLabel = (label: string) => {
  const match = /^(.*?)\s*\((.+)\)$/.exec(label);
  return match ? { title: match[1], physical: match[2] } : { title: label, physical: null };
};

const ICON_PROPS = {
  'aria-hidden': true,
  className: 'h-8 w-8 shrink-0',
  fill: 'none',
  stroke: 'currentColor',
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  strokeWidth: 1.5,
  viewBox: '0 0 24 24',
} as const;

/** Simple outline icons, one per kind of preset, drawn in the tile's text colour. */
function PresetIcon({ id }: { id: string }): ReactNode {
  if (id === 'custom') {
    return (
      <svg {...ICON_PROPS}>
        <path d="M4 4h16v16H4z" strokeDasharray="3 3" />
        <path d="M12 9v6M9 12h6" />
      </svg>
    );
  }
  if (id.startsWith('photo')) {
    return (
      <svg {...ICON_PROPS}>
        <path d="M3 6h18v12H3z" />
        <path d="m3 16 5-5 4 4 3-3 6 6" />
        <circle cx="16" cy="10" r="1" />
      </svg>
    );
  }
  return (
    <svg {...ICON_PROPS}>
      <path d="M6 3h8l4 4v14H6z" />
      <path d="M14 3v4h4" />
    </svg>
  );
}

const NewImageDialog = ({ onClose, onCreate, refuseSubmit }: NewImageDialogProps) => {
  // The fields hold what was typed. Rounding or replacing it on each keystroke would turn `1e3` into 1.
  const [widthDraft, setWidthDraft] = useState('800');
  const [heightDraft, setHeightDraft] = useState('600');
  const [presetId, setPresetId] = useState<string>('custom');
  const [dpiDraft, setDpiDraft] = useState('300');
  /** The last resolution that was a whole number in range: the presets are drawn with it while the field is not. */
  const [dpi, setDpi] = useState<number>(300);
  const [background, setBackground] = useState<string>('#ffffff');
  const [opacity, setOpacity] = useState<number>(1);
  const [refusal, setRefusal] = useState<string | null>(null);

  // The tiles and the Preset select are two views of the same choice and share this one handler.
  const choosePreset = (id: string) => {
    setPresetId(id);
    if (id !== 'custom') {
      const preset = PRESETS[id];
      if (preset) {
        const { width: w, height: h } = computePixelsFromPreset({ ...preset, id }, dpi);
        setWidthDraft(String(clampSide(w)));
        setHeightDraft(String(clampSide(h)));
      }
    }
  };

  const width = parseWhole(widthDraft, MAX_SIDE);
  const height = parseWhole(heightDraft, MAX_SIDE);
  const physicalPreset = PRESETS[presetId]?.unit !== 'px';
  // A limited side no longer spans the preset's inches, so no resolution is recorded for it.
  const sizeLimited =
    physicalPreset &&
    Object.values(computePixelsFromPreset({ ...PRESETS[presetId], id: presetId }, dpi)).some((side) => side > MAX_SIDE);

  const sizeInvalid = width === null || height === null;
  const dpiInvalid = physicalPreset && parseWhole(dpiDraft, MAX_DPI) === null;

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    if (width === null || height === null || dpiInvalid) return;
    const refused = refuseSubmit?.() ?? null;
    setRefusal(refused);
    if (refused) return;
    onCreate({
      color: background,
      opacity,
      size: { width, height },
      isBedrock: true,
      ...(physicalPreset && !sizeLimited ? { resolution: dpi } : {}),
    });
    onClose();
  };

  // Closing on unmount is this dialog's own lifecycle decision, not part of focus
  // ownership, so it stays here rather than moving into the shared hook: the hook
  // dispatches Escape and nothing else, because `SaveDialog` must not close itself when
  // it unmounts — its `onSave` resolves and the CALLER closes it. The ref exists only so
  // this mount-once effect does not close over the first `onClose` the parent passed.
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    return () => {
      onCloseRef.current();
    };
  }, []);

  // Focus ownership — mount focus, the three containment arms, the Tab wrap and the
  // restore on unmount — is the shared hook's; see its module comment for why a dialog
  // has to own its keyboard at all. Called after the unmount-close effect above so the
  // focus restore still runs second, as it did while both lived in this file.
  const { panelRef, handleKeyDown } = useDialogFocusContainment({ onEscape: onClose });

  return (
    <div
      ref={panelRef}
      onKeyDown={handleKeyDown}
      className="fixed inset-0 z-[1050] flex items-start justify-center overflow-y-auto overflow-x-hidden outline-none focus:outline-none md:items-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby="new-image-dialog-title"
      data-testid="new-image-dialog"
    >
      <div
        className="fixed inset-0 bg-black/25 transition-opacity"
        onClick={onClose}
        aria-hidden="true"
        data-testid="new-image-dialog-backdrop"
      />
      <div className="relative mx-auto my-6 w-full max-w-5xl px-4">
        <div className="relative flex w-full flex-col rounded-lg border-0 bg-white shadow-lg outline-none focus:outline-none dark:bg-gray-800 dark:text-gray-100">
          <div className="flex items-center justify-between rounded-t border-b border-solid border-gray-200 p-4 dark:border-gray-700">
            {/* `h2`, not `h3`: the app shell's only heading is the `<h1>` in the header, so an
            `h3` here skipped a level and axe's `heading-order` rule failed the dialog. */}
            <h2 id="new-image-dialog-title" className="m-0 text-xl font-semibold">
              New Document
            </h2>
            <button
              className="ml-auto border-0 bg-transparent p-1 text-3xl font-semibold leading-none text-black opacity-50 outline-none hover:opacity-100 focus:outline-none dark:text-white"
              type="button"
              aria-label="Close New Document"
              onClick={onClose}
              data-testid="new-image-dialog-close-button"
            >
              <span className="relative top-[-7px] block h-6 w-6 text-2xl">×</span>
            </button>
          </div>
          <form onSubmit={handleCreate} data-testid="new-image-dialog-form">
            <div className="grid gap-6 p-6 md:grid-cols-[minmax(0,1fr)_minmax(16rem,20rem)]">
              <div className="min-w-0">
                <h3 className="mb-3 text-sm font-bold uppercase tracking-wide text-gray-600 dark:text-gray-300">
                  Presets
                </h3>
                {/* Two rows of tiles are in view at the widest layout; further rows scroll inside the grid, so
                    the footer buttons never leave the screen on a short window. */}
                <div
                  aria-label="Document presets"
                  className="grid max-h-[22rem] grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-3 overflow-y-auto p-1"
                  role="group"
                  data-testid="new-image-preset-grid"
                >
                  {Object.entries(PRESETS).map(([id, preset]) => {
                    const selected = presetId === id;
                    const { title, physical } = splitPresetLabel(preset.label);
                    const pixels = id === 'custom' ? null : computePixelsFromPreset({ ...preset, id }, dpi);
                    return (
                      <button
                        key={id}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => choosePreset(id)}
                        data-testid={`new-image-preset-tile-${id}`}
                        className={`flex min-h-32 min-w-0 flex-col items-start gap-1 rounded-lg border-2 p-3 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
                          selected
                            ? 'border-blue-600 bg-blue-50 dark:border-blue-400 dark:bg-blue-950'
                            : 'border-gray-200 bg-white hover:border-gray-400 dark:border-gray-600 dark:bg-gray-800 dark:hover:border-gray-400'
                        }`}
                      >
                        <span
                          className={selected ? 'text-blue-600 dark:text-blue-400' : 'text-gray-500 dark:text-gray-400'}
                        >
                          <PresetIcon id={id} />
                        </span>
                        <span className="text-sm font-semibold text-gray-900 dark:text-gray-100">{title}</span>
                        {pixels ? (
                          <>
                            {physical && <span className="text-xs text-gray-600 dark:text-gray-300">{physical}</span>}
                            <span className="text-xs text-gray-600 dark:text-gray-300">
                              {pixels.width} × {pixels.height} px
                            </span>
                          </>
                        ) : (
                          <span className="text-xs text-gray-600 dark:text-gray-300">Any size in pixels</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="min-w-0 space-y-4 md:border-l md:border-gray-200 md:pl-6 dark:md:border-gray-700">
                <h3 className="text-sm font-bold uppercase tracking-wide text-gray-600 dark:text-gray-300">
                  Preset Details
                </h3>
                <div className="flex justify-center">
                  <AspectPreview height={height ?? 0} width={width ?? 0} />
                </div>
                <div>
                  <label htmlFor="presetSelect" className={LABEL_CLASS}>
                    Preset
                  </label>
                  <select
                    id="presetSelect"
                    value={presetId}
                    onChange={(e) => choosePreset(e.target.value)}
                    className="w-full rounded border px-3 py-2 text-gray-700 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200"
                    data-testid="new-image-preset-select"
                  >
                    {Object.entries(PRESETS).map(([id, p]) => (
                      <option key={id} value={id}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="widthInput" className={LABEL_CLASS}>
                      Width (px)
                    </label>
                    <input
                      type="number"
                      className={FIELD_CLASS}
                      id="widthInput"
                      min="1"
                      max="10000"
                      value={widthDraft}
                      onChange={(e) => {
                        setWidthDraft(e.target.value);
                        setPresetId('custom');
                      }}
                      required
                      aria-invalid={width === null}
                      aria-describedby={sizeInvalid ? 'new-image-size-error' : undefined}
                      data-testid="new-image-width-input"
                    />
                  </div>
                  <div>
                    <label htmlFor="heightInput" className={LABEL_CLASS}>
                      Height (px)
                    </label>
                    <input
                      type="number"
                      className={FIELD_CLASS}
                      id="heightInput"
                      min="1"
                      max="10000"
                      value={heightDraft}
                      onChange={(e) => {
                        setHeightDraft(e.target.value);
                        setPresetId('custom');
                      }}
                      required
                      aria-invalid={height === null}
                      aria-describedby={sizeInvalid ? 'new-image-size-error' : undefined}
                      data-testid="new-image-height-input"
                    />
                  </div>
                </div>
                {sizeInvalid && (
                  <p id="new-image-size-error" role="alert" className={ERROR_CLASS} data-testid="new-image-size-error">
                    Width and height must be whole numbers from 1 to 10,000.
                  </p>
                )}
                {physicalPreset && (
                  <div>
                    <label htmlFor="dpiInput" className={LABEL_CLASS}>
                      Resolution (pixels/inch)
                    </label>
                    <input
                      id="dpiInput"
                      type="number"
                      min={1}
                      max={2400}
                      value={dpiDraft}
                      onChange={(e) => {
                        setDpiDraft(e.target.value);
                        const v = parseWhole(e.target.value, MAX_DPI);
                        if (v === null) return;
                        setDpi(v);
                        if (presetId !== 'custom') {
                          const preset = PRESETS[presetId];
                          if (preset) {
                            const { width: w, height: h } = computePixelsFromPreset({ ...preset, id: presetId }, v);
                            setWidthDraft(String(clampSide(w)));
                            setHeightDraft(String(clampSide(h)));
                          }
                        }
                      }}
                      required
                      aria-invalid={dpiInvalid}
                      aria-describedby={dpiInvalid ? 'new-image-dpi-error' : undefined}
                      className={FIELD_CLASS}
                      data-testid="new-image-dpi-input"
                    />
                    {dpiInvalid && (
                      <p
                        id="new-image-dpi-error"
                        role="alert"
                        className={ERROR_CLASS}
                        data-testid="new-image-dpi-error"
                      >
                        Resolution must be a whole number from 1 to 2400.
                      </p>
                    )}
                    {sizeLimited && !dpiInvalid && (
                      <p
                        className="mb-0 mt-1 text-sm text-gray-700 dark:text-gray-300"
                        data-testid="new-image-size-limited"
                      >
                        Sides are limited to 10,000 px, so no resolution will be recorded.
                      </p>
                    )}
                  </div>
                )}
                <div>
                  <label htmlFor="bgColorInput" className={LABEL_CLASS}>
                    Background Contents
                  </label>
                  <div className="flex items-center gap-3">
                    <input
                      id="bgColorInput"
                      type="color"
                      value={background}
                      onChange={(e) => setBackground(e.target.value)}
                      className="h-10 w-16 shrink-0 cursor-pointer rounded border px-1 py-1 text-gray-700 disabled:cursor-not-allowed dark:border-gray-600 dark:bg-gray-700"
                      disabled={opacity === 0}
                      data-testid="new-image-background-color-input"
                    />
                    <span className="font-mono text-sm uppercase text-gray-700 dark:text-gray-300">
                      {opacity === 0 ? 'Transparent' : background}
                    </span>
                  </div>
                  <label
                    htmlFor="opacityInput"
                    className="mt-3 block text-sm font-bold text-gray-700 dark:text-gray-300"
                  >
                    Opacity: {(opacity * 100).toFixed(0)}%
                  </label>
                  <input
                    id="opacityInput"
                    type="range"
                    min="0"
                    max="1"
                    step="0.01"
                    value={opacity}
                    onChange={(e) => setOpacity(parseFloat(e.target.value))}
                    className="mt-2 w-full"
                    data-testid="new-image-opacity-input"
                  />
                </div>
              </div>
            </div>
            <div className="flex items-center justify-end rounded-b border-t border-solid border-gray-200 p-4 dark:border-gray-700">
              {refusal && (
                <p role="alert" className="mb-0 mr-auto pr-3 text-sm text-gray-700 dark:text-gray-300">
                  {refusal}
                </p>
              )}
              <button
                className={`${DIALOG_SECONDARY_BUTTON} border border-gray-300 dark:border-gray-600`}
                type="button"
                onClick={onClose}
                data-testid="new-image-dialog-cancel-button"
              >
                Close
              </button>
              <button
                className={`${PRIMARY_BUTTON} px-10 ml-3`}
                type="submit"
                disabled={sizeInvalid || dpiInvalid}
                data-testid="new-image-dialog-submit-button"
              >
                Create
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
};

export default NewImageDialog;
