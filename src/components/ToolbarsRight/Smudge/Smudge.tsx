import React, { useEffect, useRef, type ChangeEvent } from 'react';
import { TOOLBAR_NUMERIC_READOUT_BOLD_CLASS } from '../numeric-readout.ts';
import { useCurrentTool } from '../../../contexts/useCurrentTool.tsx';
import {
  BRUSH_HARDNESS_MAX,
  BRUSH_HARDNESS_MIN,
  BRUSH_SIZE_MAX,
  BRUSH_SIZE_MIN,
  clampBrushTipSettings,
} from '../../../util/brush-engine.ts';
import { SMUDGE_STRENGTH_MAX, SMUDGE_STRENGTH_MIN, type SmudgeMode } from '../../../tools/smudge.ts';
import type { ToolPatch } from '../../../contexts/tool-types.ts';
import { TouchSlider } from '../../Common/TouchSlider.tsx';

/**
 * Layout copied from `Paint/Paint.tsx`, which is the house shape for a paint family's
 * options bar: a column per control, the label and its live readout in the same line, and the
 * slider underneath.
 *
 * There is no `buttonStyles.ts` constant here because this bar has no buttons — every control
 * the Smudge's args can hold is a slider, and a `Mode` button would have to be a control the
 * args cannot store. Inventing one is the failure this bar is written against: a control that
 * looks live and silently drops the setting.
 */
const FIELD_CLASS = 'flex min-w-28 flex-col text-[10px] font-medium text-gray-700 dark:text-gray-300';
const VALUE_CLASS = TOOLBAR_NUMERIC_READOUT_BOLD_CLASS;
const SLIDER_CLASS = 'h-1.5 w-28 cursor-pointer appearance-none rounded-lg bg-gray-200 dark:bg-gray-700';
const SELECT_CLASS = 'h-7 rounded border border-gray-300 bg-white px-2 text-xs dark:border-gray-600 dark:bg-gray-800';
const CHECKBOX_LABEL_CLASS =
  'flex cursor-pointer select-none items-center gap-1.5 text-xs font-medium text-gray-700 dark:text-gray-300';

/** Photoshop's Smudge `Mode` menu, in its order. Each entry is a deposit mode of the carried-pickup renderer. */
export const SMUDGE_MODES: ReadonlyArray<{ value: SmudgeMode; label: string }> = [
  { value: 'normal', label: 'Normal' },
  { value: 'darken', label: 'Darken' },
  { value: 'lighten', label: 'Lighten' },
  { value: 'hue', label: 'Hue' },
  { value: 'saturation', label: 'Saturation' },
  { value: 'color', label: 'Color' },
  { value: 'luminosity', label: 'Luminosity' },
];

const isSmudgeMode = (value: string): value is SmudgeMode => SMUDGE_MODES.some((entry) => entry.value === value);

/**
 * `strength` as the slider percentage it already is, clamped for display.
 *
 * `SmudgeToolArgs.strength` is Photoshop's `Strength`: a PERCENTAGE of the carried colour
 * blended per dab, seeded at 50 by `defaultSettings.smudge`. The brush engine takes the
 * same quantity as a 0-1 `opacity`; `SMUDGE_STRENGTH_SCALE` is the divisor the processor uses
 * for that mapping, and the bar keeps the percentage so the number on screen is the number the
 * user picked in Photoshop. A non-finite value falls to the near end, for the reason
 * `clampBrushTipSettings` gives: `NaN` reaching either end of a range is the dangerous case,
 * because it propagates.
 */
const toPercent = (strength: number): number =>
  Number.isFinite(strength) ? Math.round(Math.min(SMUDGE_STRENGTH_MAX, Math.max(SMUDGE_STRENGTH_MIN, strength))) : 0;

/**
 * The Photoshop Smudge options bar, in Photoshop's order: the tip (`Size`, `Hardness`), `Mode`,
 * `Strength`, `Sample All Layers`, `Finger Painting`.
 *
 * Every control writes a field `SmudgeToolArgs` carries and the version-2 renderer reads
 * (`src/tools/smudgeV2.ts`). `points` and the per-gesture fields (`algorithm`, the foreground
 * `color`, the layer geometry) are stamped by `SmudgeToolArea` at pointer-down, not set here.
 *
 * - `Mode` is the deposit mode of the carried colour (Normal, Darken, Lighten, Hue, Saturation,
 *   Color, Luminosity), not the layer's blend mode.
 * - `Sample All Layers` picks colour up from every visible layer and writes to the active layer
 *   only; the preview and both replays hand the renderer the stroke-start document composite
 *   (`src/tools/documentSample.ts`).
 * - `Finger Painting` starts each stroke with a drop of the foreground colour; Alt/Option held
 *   at pointer-down reverses it for that stroke, as in Photoshop.
 *
 * Not shown: the `Brush Preset Picker`, because this editor has one tip shape and
 * `Size`/`Hardness` are its live parameters.
 *
 * `aria-label` carries the accessible name on each input, because the visible `<label>` also
 * holds a live numeric readout — without it the computed name would change as the user drags
 * ("Size 40px" becoming "Size 41px"), and a control whose name moves under the pointer cannot
 * be found by one.
 */
const Smudge: React.FC<{}> = () => {
  const { getToolArgs, patchToolArgs } = useCurrentTool();
  const pendingPatchRef = useRef<ToolPatch<'smudge'> | null>(null);
  const rafIdRef = useRef<number | null>(null);

  /**
   * Coalesce the frame's writes into one `patchToolArgs`, the shape `Levels.tsx` uses for the
   * same reason. A drag emits an event per pointer sample, and each `setToolArgs` re-renders
   * the panel and calls `saveLastSettings`, so unthrottled a single drag is hundreds of
   * renders and hundreds of `saveLastSettings` calls.
   *
   * Patches MERGE rather than replace: each control writes a disjoint field, so the last write
   * per field in a frame is the one that must survive, and merging is what lets two sliders
   * dragged in the same frame both land.
   */
  const throttledPatch = (patch: ToolPatch<'smudge'>) => {
    pendingPatchRef.current = { ...pendingPatchRef.current, ...patch };

    if (rafIdRef.current === null) {
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = null;
        const pending = pendingPatchRef.current;
        pendingPatchRef.current = null;
        if (pending) patchToolArgs('smudge', pending);
      });
    }
  };

  // A frame scheduled by a drag that unmounted mid-drag would call `patchToolArgs` on a tool
  // that is no longer showing, re-seeding the args for a different tool.
  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      pendingPatchRef.current = null;
    };
  }, []);

  const args = getToolArgs('smudge');
  if (!args) return null;

  /**
   * What the sliders RENDER is the clamped value, not `args` verbatim.
   *
   * The args object holds per-session module state — written by
   * `saveLastSettings()` to `lastSavedSettings` in `src/tools/settings.ts`, not
   * serialized to `localStorage` — and a hand-edited default outside Photoshop's
   * range would populate it with an out-of-bounds value, so a
   * controlled `<input type="range">` whose `value` is out of its own `min`/`max`
   * pins the thumb to the bound while reporting the raw value, so the readout
   * and the thumb disagree.
   * Clamping once, here, and deriving every control from that one copy also means the bar and
   * the processor agree on what the tip is without each re-deriving it.
   */
  const tip = clampBrushTipSettings({ size: args.size, hardness: args.hardness });
  const strength = toPercent(args.strength);

  const handleSizeChange = (event: ChangeEvent<HTMLInputElement>) => {
    throttledPatch({ size: Number(event.target.value) });
  };

  const handleHardnessChange = (event: ChangeEvent<HTMLInputElement>) => {
    throttledPatch({ hardness: Number(event.target.value) });
  };

  const handleStrengthChange = (event: ChangeEvent<HTMLInputElement>) => {
    throttledPatch({ strength: Number(event.target.value) });
  };

  const handleModeChange = (event: ChangeEvent<HTMLSelectElement>) => {
    const value = event.target.value;
    if (isSmudgeMode(value)) patchToolArgs('smudge', { mode: value });
  };

  const handleSampleAllLayersChange = (event: ChangeEvent<HTMLInputElement>) => {
    patchToolArgs('smudge', { sampleAllLayers: event.target.checked });
  };

  const handleFingerPaintingChange = (event: ChangeEvent<HTMLInputElement>) => {
    patchToolArgs('smudge', { fingerPainting: event.target.checked });
  };

  const mode: SmudgeMode = args.mode && isSmudgeMode(args.mode) ? args.mode : 'normal';

  return (
    <div className="flex h-full flex-row items-center gap-5">
      <label htmlFor="smudge-size" className={FIELD_CLASS}>
        Size <span className={VALUE_CLASS}>{tip.size}px</span>
        <TouchSlider
          id="smudge-size"
          data-bar-pin
          aria-label="Size"
          className={SLIDER_CLASS}
          max={BRUSH_SIZE_MAX}
          min={BRUSH_SIZE_MIN}
          step="1"
          value={tip.size}
          onChange={handleSizeChange}
        />
      </label>

      <label htmlFor="smudge-hardness" className={FIELD_CLASS}>
        Hardness <span className={VALUE_CLASS}>{tip.hardness}%</span>
        <TouchSlider
          id="smudge-hardness"
          aria-label="Hardness"
          className={SLIDER_CLASS}
          max={BRUSH_HARDNESS_MAX}
          min={BRUSH_HARDNESS_MIN}
          step="1"
          value={tip.hardness}
          onChange={handleHardnessChange}
        />
      </label>

      <label htmlFor="smudge-mode" className={FIELD_CLASS}>
        Mode
        <select id="smudge-mode" aria-label="Mode" className={SELECT_CLASS} value={mode} onChange={handleModeChange}>
          {SMUDGE_MODES.map((entry) => (
            <option key={entry.value} value={entry.value}>
              {entry.label}
            </option>
          ))}
        </select>
      </label>

      <label htmlFor="smudge-strength" className={FIELD_CLASS}>
        Strength <span className={VALUE_CLASS}>{strength}%</span>
        <TouchSlider
          id="smudge-strength"
          data-bar-pin
          aria-label="Strength"
          className={SLIDER_CLASS}
          max={SMUDGE_STRENGTH_MAX}
          min={SMUDGE_STRENGTH_MIN}
          step="1"
          value={strength}
          onChange={handleStrengthChange}
        />
      </label>

      <label htmlFor="smudge-sample-all-layers" className={CHECKBOX_LABEL_CLASS}>
        <input
          id="smudge-sample-all-layers"
          type="checkbox"
          checked={args.sampleAllLayers === true}
          onChange={handleSampleAllLayersChange}
        />
        Sample All Layers
      </label>

      <label htmlFor="smudge-finger-painting" className={CHECKBOX_LABEL_CLASS}>
        <input
          id="smudge-finger-painting"
          type="checkbox"
          checked={args.fingerPainting === true}
          onChange={handleFingerPaintingChange}
        />
        Finger Painting
      </label>
    </div>
  );
};

export default Smudge;
