import { type ChangeEvent, type PointerEvent as ReactPointerEvent, useRef, useState } from 'react';
import { SECONDARY_BUTTON } from '../buttonStyles.ts';
import { useStore } from '../../../contexts/StoreContext.tsx';
import {
  absoluteViewZoom,
  clampAbsoluteViewZoom,
  DEFAULT_VIEW_STATE,
  formatViewZoomPercent,
  formatZoomPresetPercent,
  minimumSliderZoomForCurrentView,
  minimumZoomOverrideForMagnification,
  resetViewTransformPreservingPreferences,
  VIEW_ZOOM_SLIDER_STEPS,
  ZOOM_PRESETS,
  relativeViewZoomForMagnification,
  sliderPositionToViewZoom,
  viewZoomToSliderPosition,
} from '../../../contexts/view-state.ts';
import { useDevicePixelRatio } from '../../../hooks/useDevicePixelRatio.ts';
import { useWorkspaceFitScale } from '../../../hooks/useWorkspaceFitScale.ts';

function ViewButtons({
  fitScale,
  devicePixelRatio,
  testIdPrefix,
}: {
  fitScale: number;
  devicePixelRatio: number;
  testIdPrefix?: string;
}) {
  const [{ viewState, setViewState }] = useStore();
  return (
    <div className="flex items-center gap-1">
      <button
        data-testid={testIdPrefix ? `${testIdPrefix}-fit-on-screen` : undefined}
        data-bar-pin
        type="button"
        onClick={() => setViewState(resetViewTransformPreservingPreferences(viewState ?? DEFAULT_VIEW_STATE))}
        className={SECONDARY_BUTTON}
      >
        Fit On Screen
      </button>
      <button
        type="button"
        onClick={() =>
          setViewState({
            panX: 0,
            panY: 0,
            zoom: relativeViewZoomForMagnification(1, fitScale, 1, devicePixelRatio),
            fitScaleCompensation: 1,
            rotation: 0,
            minimumZoomOverride: undefined,
          })
        }
        className={SECONDARY_BUTTON}
        data-bar-pin
      >
        100%
      </button>
    </div>
  );
}

export function Hand() {
  const [{ viewState, setViewState, documentFrame }] = useStore();
  const fitScale = useWorkspaceFitScale();
  const devicePixelRatio = useDevicePixelRatio();
  const state = viewState ?? DEFAULT_VIEW_STATE;
  const magnification = absoluteViewZoom(state, fitScale, devicePixelRatio);
  const minimumZoom = minimumSliderZoomForCurrentView(documentFrame, magnification, state.minimumZoomOverride);
  const step = (factor: number) => {
    const next = Math.min(32, Math.max(minimumZoom, magnification * factor));
    setViewState({
      zoom: relativeViewZoomForMagnification(next, fitScale, state.fitScaleCompensation, devicePixelRatio),
      minimumZoomOverride: minimumZoomOverrideForMagnification(
        documentFrame,
        next,
        minimumZoom,
        state.minimumZoomOverride
      ),
    });
  };

  return (
    <div className="flex items-center gap-2">
      <span data-testid="hand-zoom-level" className="font-mono font-bold text-gray-900 dark:text-gray-200">
        {formatViewZoomPercent(magnification)}
      </span>
      <button
        data-bar-pin
        data-testid="hand-zoom-out"
        type="button"
        onClick={() => step(0.8)}
        className={SECONDARY_BUTTON}
      >
        −
      </button>
      <button
        data-bar-pin
        data-testid="hand-zoom-in"
        type="button"
        onClick={() => step(1.25)}
        className={SECONDARY_BUTTON}
      >
        +
      </button>
      <ViewButtons devicePixelRatio={devicePixelRatio} fitScale={fitScale} testIdPrefix="hand" />
    </div>
  );
}

/** Keyed so that a slider held on one photo lets go when another replaces it. */
export function Zoom() {
  const [{ documentId, documentRevision }] = useStore();
  return <PhotoZoom key={`${documentId}:${documentRevision}`} />;
}

function PhotoZoom() {
  const [{ viewState, setViewState, documentFrame }] = useStore();
  const fitScale = useWorkspaceFitScale();
  const devicePixelRatio = useDevicePixelRatio();
  const state = viewState ?? DEFAULT_VIEW_STATE;
  const zoom = absoluteViewZoom(state, fitScale, devicePixelRatio);
  const minimumZoom = minimumSliderZoomForCurrentView(documentFrame, zoom, state.minimumZoomOverride);
  const [interactionMinimumZoom, setInteractionMinimumZoom] = useState<number | null>(null);
  const sliderPointerIdRef = useRef<number | null>(null);
  const activeMinimumZoom = interactionMinimumZoom ?? minimumZoom;
  const matchingPreset = ZOOM_PRESETS.find((preset) => Math.abs(preset - zoom) < Math.max(1e-8, preset * 1e-6));

  const selectPreset = (event: ChangeEvent<HTMLSelectElement>) => {
    const requested = Number(event.currentTarget.value);
    if (!Number.isFinite(requested)) return;
    const magnification = clampAbsoluteViewZoom(requested, minimumZoom);
    setViewState({
      zoom: relativeViewZoomForMagnification(magnification, fitScale, state.fitScaleCompensation, devicePixelRatio),
      minimumZoomOverride: minimumZoomOverrideForMagnification(
        documentFrame,
        magnification,
        minimumZoom,
        state.minimumZoomOverride
      ),
    });
  };

  const beginSliderInteraction = () => setInteractionMinimumZoom((current) => current ?? minimumZoom);
  const endSliderInteraction = () => setInteractionMinimumZoom(null);
  const beginPointerInteraction = (event: ReactPointerEvent<HTMLInputElement>) => {
    if (sliderPointerIdRef.current !== null && sliderPointerIdRef.current !== event.pointerId) {
      event.preventDefault();
      return;
    }
    sliderPointerIdRef.current = event.pointerId;
    // Range inputs have optional implicit capture. Pin the owner explicitly so
    // dragging off the control cannot strand the frozen zoom floor after blur.
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Capture is refused for a detached slider or a pointer the browser no longer has. No ending may then reach this
      // control, so the press is refused instead of being left as the slider's owner.
      // This press froze no floor yet; one that is frozen belongs to a held key and stays.
      sliderPointerIdRef.current = null;
      event.preventDefault();
      return;
    }
    beginSliderInteraction();
  };
  const endPointerInteraction = (event: ReactPointerEvent<HTMLInputElement>) => {
    if (sliderPointerIdRef.current !== event.pointerId) return;
    sliderPointerIdRef.current = null;
    endSliderInteraction();
  };
  const beginKeyboardInteraction = () => {
    if (sliderPointerIdRef.current === null) beginSliderInteraction();
  };
  const endKeyboardInteraction = () => {
    if (sliderPointerIdRef.current === null) endSliderInteraction();
  };
  const endBlurInteraction = () => {
    // Blur carries no pointer identity. Keep the frozen zoom floor until the
    // pointer that started the interaction ends it.
    if (sliderPointerIdRef.current !== null) return;
    endSliderInteraction();
  };

  return (
    <div className="flex items-center gap-2">
      <label
        className="w-24 shrink-0 whitespace-nowrap text-right tabular-nums text-gray-700 dark:text-gray-200"
        htmlFor="view-zoom-slider"
        data-bar-pin
      >
        Zoom {formatViewZoomPercent(zoom)}
      </label>
      <input
        className="w-80 shrink-0"
        id="view-zoom-slider"
        data-bar-pin
        type="range"
        min={0}
        max={VIEW_ZOOM_SLIDER_STEPS}
        step={1}
        value={viewZoomToSliderPosition(zoom, activeMinimumZoom)}
        onPointerDown={beginPointerInteraction}
        onPointerUp={endPointerInteraction}
        onPointerCancel={endPointerInteraction}
        onLostPointerCapture={endPointerInteraction}
        onKeyDown={beginKeyboardInteraction}
        onKeyUp={endKeyboardInteraction}
        onBlur={endBlurInteraction}
        onChange={(event) => {
          const magnification = sliderPositionToViewZoom(Number(event.currentTarget.value), activeMinimumZoom);
          setViewState({
            zoom: relativeViewZoomForMagnification(
              magnification,
              fitScale,
              state.fitScaleCompensation,
              devicePixelRatio
            ),
            minimumZoomOverride: minimumZoomOverrideForMagnification(
              documentFrame,
              magnification,
              activeMinimumZoom,
              state.minimumZoomOverride
            ),
          });
        }}
      />
      <label className="flex items-center gap-1 text-sm text-gray-700 dark:text-gray-200" htmlFor="view-zoom-preset">
        Preset
        <select
          aria-label="Zoom preset"
          className="h-7 rounded border border-gray-300 bg-white px-2 text-xs dark:border-gray-600 dark:bg-gray-800"
          data-testid="zoom-preset"
          id="view-zoom-preset"
          onChange={selectPreset}
          value={matchingPreset === undefined ? 'custom' : String(matchingPreset)}
        >
          {matchingPreset === undefined && (
            <option value="custom" disabled>
              Custom ({formatViewZoomPercent(zoom)})
            </option>
          )}
          {ZOOM_PRESETS.map((preset) => (
            <option key={preset} value={preset}>
              {formatZoomPresetPercent(preset)}
            </option>
          ))}
        </select>
      </label>
      <label className="flex items-center gap-1 whitespace-nowrap text-sm text-gray-700 dark:text-gray-200">
        <input
          aria-label="Scrubby Zoom"
          checked={state.scrubbyZoomEnabled !== false}
          data-testid="scrubby-zoom-toggle"
          onChange={(event) => setViewState({ scrubbyZoomEnabled: event.currentTarget.checked })}
          type="checkbox"
        />
        Scrubby Zoom
      </label>
      <label className="flex items-center gap-1 whitespace-nowrap text-sm text-gray-700 dark:text-gray-200">
        <input
          aria-label="Pixel Grid"
          checked={state.showPixelGrid !== false}
          data-testid="pixel-grid-toggle"
          onChange={(event) => setViewState({ showPixelGrid: event.currentTarget.checked })}
          type="checkbox"
        />
        Pixel Grid
      </label>
      <ViewButtons devicePixelRatio={devicePixelRatio} fitScale={fitScale} />
    </div>
  );
}

export function RotateView() {
  const [{ viewState, setViewState, documentId, documentRevision }] = useStore();
  const rotation = (viewState ?? DEFAULT_VIEW_STATE).rotation;
  // An unfinished entry: the field is left as typed while the angle and the photo it was typed against are on show.
  const [unfinished, setUnfinished] = useState<{ rotation: number; document: string } | null>(null);
  const document = `${documentId}:${documentRevision}`;
  const isUnfinished = unfinished?.rotation === rotation && unfinished.document === document;
  // Dropped, not only ignored, so the blank cannot come back if the angle later returns.
  if (unfinished && !isUnfinished) setUnfinished(null);
  const clearDraft = () => setUnfinished(null);
  const normalizeRotation = (degrees: number) => {
    if (!Number.isFinite(degrees)) return 0;
    const wrapped = ((((degrees + 180) % 360) + 360) % 360) - 180;
    return wrapped === -180 ? 180 : wrapped;
  };
  return (
    <div className="flex items-center gap-1">
      <label className="text-gray-700 dark:text-gray-200" htmlFor="view-rotation-slider">
        Rotation {Math.round(rotation)}°
      </label>
      <input
        data-testid="rotate-view-angle"
        data-bar-pin
        id="view-rotation-slider"
        type="number"
        min={-180}
        max={180}
        step="any"
        value={isUnfinished ? '' : rotation}
        onChange={(event) => {
          // An emptied field or a lone minus sign is not an angle: the view stays as it is until one is typed.
          const text = event.target.value;
          const degrees = text === '' ? Number.NaN : Number(text);
          if (!Number.isFinite(degrees)) {
            setUnfinished({ rotation, document });
            return;
          }
          clearDraft();
          setViewState({ rotation: normalizeRotation(degrees) });
        }}
        onBlur={clearDraft}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === 'Escape') clearDraft();
        }}
      />
      <button
        data-testid="rotate-view-reset"
        data-bar-pin
        type="button"
        onClick={() => {
          clearDraft();
          setViewState({ rotation: 0 });
        }}
        className={SECONDARY_BUTTON}
      >
        Reset View
      </button>
    </div>
  );
}
