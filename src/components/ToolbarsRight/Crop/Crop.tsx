import React, { useRef, useState } from 'react';
import {
  CROP_OVERLAYS,
  GRID_DIVISIONS_DEFAULT,
  GRID_DIVISIONS_MAX,
  GRID_DIVISIONS_MIN,
  type CropToolArgs,
  type CropOverlayType,
  type CropOverlayVisibility,
} from '../../../tools/crop.ts';
import { useCurrentTool } from '../../../contexts/useCurrentTool.tsx';
import { useStore } from '../../../contexts/StoreContext.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from '../buttonStyles.ts';
import { refitRectWidthToAspect } from '../../../util/rect-aspect.ts';
import { canvasRectToDocumentFrame, documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { deleteCroppedCropRefusal } from '../../../contexts/delete-cropped.ts';
import { commitCropDraft, cropDraftKey, useCropRefusal } from '../../../tools/crop-commit.ts';
import { sortRoundRect } from '../../../util/rect.ts';

const aspectRatios = [
  { label: 'Free', value: null },
  { label: 'Original Ratio', value: 'original' },
  { label: 'Square (1:1)', value: 1 },
  { label: '3:4', value: 3 / 4 },
  { label: '4:3', value: 4 / 3 },
  { label: '16:9', value: 16 / 9 },
  { label: '9:16', value: 9 / 16 },
];

const overlayLabels: Record<CropOverlayType, string> = {
  ruleOfThirds: 'Rule of Thirds',
  grid: 'Grid',
  diagonal: 'Diagonal',
  triangle: 'Triangle',
  goldenRatio: 'Golden Ratio',
  goldenSpiral: 'Golden Spiral',
};

/**
 * The grid count, kept as typed while it is not a whole number in range, so it can be cleared and retyped (PEWORK-2303).
 * Blur and Enter settle it by rounding and clamping; Escape closes Settings and drops it.
 */
function GridDivisionsInput({
  divisions,
  documentId,
  revision,
  onDivisions,
}: {
  divisions: number;
  documentId: string;
  /** `toolArgsSourceRevision`: moves when the args are loaded from somewhere other than this bar. */
  revision: number;
  onDivisions: (next: number) => void;
}) {
  const [draft, setDraft] = useState<{ text: string; divisions: number; documentId: string; revision: number } | null>(
    null
  );
  // Read by the blur that closing Settings causes, before the render that would drop the draft.
  const draftRef = useRef(draft);
  const isCurrent = (entry: typeof draft) =>
    entry?.divisions === divisions && entry.documentId === documentId && entry.revision === revision;
  const keep = (next: typeof draft) => {
    draftRef.current = next;
    setDraft(next);
  };
  // Dropped, not only ignored, so the text cannot come back if the accepted count later returns.
  if (draft && !isCurrent(draft)) setDraft(null);
  const settle = () => {
    // The state says whether a drop has happened, the ref whether Escape has: neither alone covers both.
    const pending = draft && draftRef.current;
    keep(null);
    if (!pending || !isCurrent(pending) || pending.text === '') return;
    const value = Math.round(Number(pending.text));
    const next = Math.max(GRID_DIVISIONS_MIN, Math.min(GRID_DIVISIONS_MAX, value));
    if (Number.isFinite(value) && next !== divisions) onDivisions(next);
  };

  return (
    <input
      id="crop-grid-divisions"
      type="number"
      min={GRID_DIVISIONS_MIN}
      max={GRID_DIVISIONS_MAX}
      step={1}
      data-own-enter
      value={draft && isCurrent(draft) ? draft.text : divisions}
      onChange={(event) => {
        const text = event.target.value;
        const value = text === '' ? Number.NaN : Number(text);
        const valid = Number.isInteger(value) && value >= GRID_DIVISIONS_MIN && value <= GRID_DIVISIONS_MAX;
        keep({ text, divisions: valid ? value : divisions, documentId, revision });
        if (valid && value !== divisions) onDivisions(value);
      }}
      onBlur={settle}
      onKeyDown={(event) => {
        if (event.key === 'Enter') settle();
        if (event.key === 'Escape') keep(null);
      }}
      className="w-16 rounded border border-gray-300 bg-white px-2 py-1 dark:border-gray-600 dark:bg-gray-800"
    />
  );
}

const Crop: React.FC<{}> = () => {
  const [{ totalSize, documentFrame, layers, documentId, historyIndex }] = useStore();
  const { applyDocumentCrop } = useLayers();
  const { toolArgs, setToolArgs, toolArgsSourceRevision } = useCurrentTool();

  const args = toolArgs as CropToolArgs;
  const {
    aspectRatio,
    useOriginalAspectRatio = false,
    rect,
    preRatioRect,
    overlayType = 'ruleOfThirds',
    overlayOrientation = 0,
    overlayVisibility = 'always',
    gridDivisions = GRID_DIVISIONS_DEFAULT,
    angle,
    deleteCroppedPixels = false,
  } = args;
  const currentFrame = documentFrame ?? documentFrameFromSize(totalSize);
  const draft = cropDraftKey(documentId, historyIndex, args);
  // Read from sizes on every render, so the reason is on screen before Apply or Enter is pressed.
  const liveRefusal =
    deleteCroppedPixels && rect
      ? deleteCroppedCropRefusal(canvasRectToDocumentFrame(sortRoundRect(rect), currentFrame), angle ?? 0, layers)
      : null;
  const commitRefusal = useCropRefusal(draft);
  const refusal = liveRefusal ?? commitRefusal;
  const originalAspectRatio =
    currentFrame.width > 0 && currentFrame.height > 0 ? currentFrame.width / currentFrame.height : null;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const orientationValue =
    typeof overlayOrientation === 'number' ? overlayOrientation : overlayOrientation === 'flipped' ? 1 : 0;
  const orientationCount = overlayType === 'triangle' ? 4 : 8;
  const clearDraft = () =>
    args.angle === undefined
      ? { ...args, rect: null, preRatioRect: null }
      : { ...args, angle: 0, rect: null, preRatioRect: null };

  const onChange = setToolArgs;

  /**
   * A ratio change publishes the refitted rect, because the store has to hold what the user is
   * shown — `Apply` hands the published `rect` and `angle` to `applyDocumentCrop`, and refitting only
   * the overlay's private ref would crop the document to a region the user never saw.
   *
   * Publishing it is a REGRESSION-CAUSED loss, and this is the way back: the pre-ratio rect was
   * never stored anywhere, so switching back to `Free` had nothing to restore and left the rect
   * 16:9 shaped. `preRatioRect` records it on the args the store holds — panel state would go stale the
   * moment the user drags a new rect with the ratio still set — and the first ratio choice wins, so
   * cycling through several presets still returns the user's original framing and not the last
   * intermediate fit.
   */
  const onRatioChange = (newAspectRatio: number | null, isOriginalRatio = false) => {
    const nextArgs: CropToolArgs = { ...args };
    delete nextArgs.useOriginalAspectRatio;

    if (!newAspectRatio) {
      nextArgs.aspectRatio = newAspectRatio;
      nextArgs.rect = preRatioRect ?? rect;
      nextArgs.preRatioRect = null;
      onChange(nextArgs);
      return;
    }

    nextArgs.aspectRatio = newAspectRatio;
    nextArgs.rect = rect ? { ...rect, ...refitRectWidthToAspect(rect, newAspectRatio) } : rect;
    nextArgs.preRatioRect = preRatioRect ?? rect ?? null;
    if (isOriginalRatio) nextArgs.useOriginalAspectRatio = true;
    onChange(nextArgs);
  };

  return (
    <div className="flex flex-row items-center gap-6 h-full">
      <div className="flex items-center gap-2">
        <label
          htmlFor="aspect-ratio"
          className="whitespace-nowrap text-sm font-medium text-gray-700 dark:text-gray-300"
        >
          Aspect Ratio
        </label>
        <select
          id="aspect-ratio"
          data-bar-pin
          value={useOriginalAspectRatio ? 'original' : (aspectRatio ?? '')}
          onChange={(e) => {
            const val = e.target.value;
            if (val === 'original') {
              if (originalAspectRatio !== null) onRatioChange(originalAspectRatio, true);
              return;
            }
            onRatioChange(val === '' ? null : Number(val));
          }}
          className="rounded border border-gray-300 bg-white px-3 py-1 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-700 dark:text-white"
        >
          {aspectRatios.map((ratio) => (
            <option key={ratio.label} value={ratio.value ?? ''}>
              {ratio.label}
            </option>
          ))}
        </select>
      </div>

      <div className="flex items-center gap-2">
        <label
          htmlFor="crop-overlay"
          className="whitespace-nowrap text-sm font-medium text-gray-700 dark:text-gray-300"
        >
          Overlay
        </label>
        <select
          id="crop-overlay"
          value={overlayType}
          onChange={(event) =>
            onChange({ ...args, overlayType: event.target.value as CropOverlayType, overlayOrientation: 0 })
          }
          className="rounded border border-gray-300 bg-white px-3 py-1 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-700 dark:text-white"
        >
          {CROP_OVERLAYS.map((type) => (
            <option key={type} value={type}>
              {overlayLabels[type]}
            </option>
          ))}
        </select>
      </div>

      {/* While it is open, Escape dismisses this popover and leaves the draft (PEWORK-1895). The crop tool listens at
          window capture, so `data-own-escape` is how it knows to let the key through to the handler here. */}
      <div
        className="relative"
        data-own-escape={settingsOpen || undefined}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || !settingsOpen) return;
          event.preventDefault();
          event.stopPropagation();
          setSettingsOpen(false);
          settingsButtonRef.current?.focus();
        }}
      >
        <button
          ref={settingsButtonRef}
          type="button"
          aria-label="Crop settings"
          aria-expanded={settingsOpen}
          className={SECONDARY_BUTTON}
          onClick={(event) => {
            // Not every browser focuses a clicked button, and Escape has to start from inside the popover.
            event.currentTarget.focus();
            setSettingsOpen((open) => !open);
          }}
        >
          Settings
        </button>
        {settingsOpen && (
          <div
            role="menu"
            aria-label="Crop settings menu"
            className="absolute left-0 top-full z-50 mt-1 flex min-w-64 flex-col gap-3 rounded border border-gray-300 bg-white p-3 text-sm shadow-lg dark:border-gray-600 dark:bg-gray-700 dark:text-white"
          >
            <label className="flex items-center justify-between gap-3" htmlFor="crop-overlay-visibility">
              <span>Overlay visibility</span>
              <select
                id="crop-overlay-visibility"
                value={overlayVisibility}
                onChange={(event) =>
                  onChange({ ...args, overlayVisibility: event.target.value as CropOverlayVisibility })
                }
                className="rounded border border-gray-300 bg-white px-2 py-1 dark:border-gray-600 dark:bg-gray-800"
              >
                <option value="always">Always Show</option>
                <option value="auto">Auto Show</option>
                <option value="never">Never Show</option>
              </select>
            </label>

            {(overlayType === 'triangle' || overlayType === 'goldenSpiral') && (
              <label className="flex items-center justify-between gap-3" htmlFor="crop-overlay-orientation">
                <span>Orientation</span>
                <select
                  id="crop-overlay-orientation"
                  value={orientationValue}
                  onChange={(event) => onChange({ ...args, overlayOrientation: Number(event.target.value) })}
                  className="rounded border border-gray-300 bg-white px-2 py-1 dark:border-gray-600 dark:bg-gray-800"
                >
                  {Array.from({ length: orientationCount }, (_, index) => (
                    <option key={index} value={index}>
                      {index + 1} of {orientationCount}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <label className="flex items-center justify-between gap-3" htmlFor="crop-grid-divisions">
              <span>Grid divisions</span>
              <GridDivisionsInput
                divisions={gridDivisions}
                documentId={documentId}
                revision={toolArgsSourceRevision}
                onDivisions={(next) => onChange({ ...args, gridDivisions: next })}
              />
            </label>
          </div>
        )}
      </div>

      <label className="flex items-center gap-2 whitespace-nowrap text-sm font-medium text-gray-700 dark:text-gray-300">
        <input
          id="crop-delete-pixels"
          type="checkbox"
          checked={deleteCroppedPixels}
          onChange={(event) => onChange({ ...args, deleteCroppedPixels: event.target.checked })}
        />
        Delete Cropped Pixels
      </label>

      {refusal && (
        <div
          id="crop-refusal"
          role="status"
          aria-live="polite"
          data-testid="crop-refusal"
          className="max-w-72 rounded border border-amber-200 bg-amber-50 px-2 py-1 text-[10px] text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200"
        >
          {refusal}
        </div>
      )}

      <div className="flex gap-2">
        <button
          className={PRIMARY_BUTTON}
          disabled={!rect || liveRefusal !== null}
          aria-describedby={refusal ? 'crop-refusal' : undefined}
          onClick={() => {
            if (commitCropDraft(applyDocumentCrop, args, draft)) onChange(clearDraft());
          }}
        >
          Apply
        </button>

        <button className={SECONDARY_BUTTON} disabled={!rect} onClick={() => onChange(clearDraft())}>
          Clear
        </button>
      </div>
    </div>
  );
};

// A ratio change only reshapes the overlay's private `startRectRef`, so without publishing the
// refit here `Apply` would hand the pre-ratio rect to `applyDocumentCrop` and the document would
// be cropped to a region the user never saw. The refit itself is `refitRectWidthToAspect`, the one
// implementation shared with `useRect`: this panel used to carry a byte-equal private copy of the
// hook's `adjustWidthRatio`, and the only thing keeping the two in step was a comment, so a
// one-sided edit (including flipping the axis to fit the height) left both suites green.
export default Crop;
