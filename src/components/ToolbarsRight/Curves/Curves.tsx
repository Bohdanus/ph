import React, { useEffect, useId, useRef, useState } from 'react';
import { useCurrentTool } from '../../../contexts/useCurrentTool.tsx';
import { useApplyCurves } from '../../../hooks/useApplyCurves.ts';
import { defaultSettings } from '../../../tools/settings.ts';
import type { CurvesToolArgs } from '../../../tools/curves.ts';
import {
  CURVES_CHANNELS,
  isIdentityCurves,
  normalizeCurvesAdjustment,
  type CurvesChannel,
} from '../../../util/curves-adjust.ts';
import { editableKnots } from '../../../util/curve-editor-model.ts';
import type { CurveKnot } from '../../../util/pchip-curve.ts';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from '../buttonStyles.ts';
import { rasterCommandFailure, type RasterCommandResult } from '../../../hooks/raster-command-refusal.ts';
import CurveEditor from './CurveEditor.tsx';
import { RasterCommandNotice } from '../RasterCommandNotice.tsx';

const CHANNEL_LABELS: Record<CurvesChannel, string> = { rgb: 'RGB', red: 'Red', green: 'Green', blue: 'Blue' };
const CHANNEL_STROKES: Record<CurvesChannel, string> = {
  rgb: 'currentColor',
  red: '#dc2626',
  green: '#16a34a',
  blue: '#2563eb',
};

/**
 * `Image ▸ Adjustments ▸ Curves`. Edits are held in the tool args and committed once, on Apply, as a
 * single history entry. There is no live canvas preview yet: Photoshop has one, this panel does not.
 *
 * Nothing is refused silently. The hook's `status` is shown beside Apply: the reason known in
 * advance (a locked layer, the pixel limit), which also disables Apply, or the
 * reason the last Apply was refused for, with Apply enabled again.
 *
 * Apply empties the panel as it commits, like Photoshop's dialog closing on OK: leaving the curve in
 * place would make a second press adjust the already adjusted pixels again. If the commit is refused
 * the curve is put back, so the edits are not lost and the notice explains why.
 *
 * Whether to put it back is decided by identity, not by value. The empty panel is itself a value an
 * edit can return to (draw a point, press Reset), so "the panel is empty again" cannot tell "nobody
 * touched it" from "the user cleared it on purpose", and a late refusal would bring the old curve back
 * over that. A draft revision counts every edit and every Reset; a refusal restores only
 * the draft it was submitted from, in the same document and on the same layer, in a panel that is still
 * mounted. While a commit is in flight Apply is disabled, which the synchronous guard alone would not
 * show: it refuses a second press silently.
 */
const Curves: React.FC<{}> = () => {
  const { toolArgs, setToolArgs } = useCurrentTool();
  const { applyCurves, refusal, status, fence } = useApplyCurves();
  const statusId = useId();
  const [channel, setChannel] = useState<CurvesChannel>('rgb');
  const [pending, setPending] = useState(false);
  // Bumped when Reset or Apply replaces the draft: the plot is remounted, so a drag still held cannot edit the new one.
  const [draft, setDraft] = useState(0);
  const applyingRef = useRef(false);
  const mountedRef = useRef(true);
  // Bumped by every edit and every Reset, so a late refusal can tell its own draft from a later one.
  const revisionRef = useRef(0);
  const latestFenceRef = useRef(fence);

  // Stored args can be missing, partial or corrupt: normalise, so the panel cannot throw on them.
  const args = toolArgs as CurvesToolArgs;
  const curves = normalizeCurvesAdjustment(args.curves);
  const knots = editableKnots(curves[channel]);
  const unchanged = isIdentityCurves(curves);
  const latestCurvesRef = useRef(curves);

  useEffect(() => {
    latestCurvesRef.current = curves;
    latestFenceRef.current = fence;
  });
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleChange = (next: CurveKnot[]) => {
    revisionRef.current += 1;
    setToolArgs({ ...args, toolName: 'curves', curves: { ...curves, [channel]: next } });
  };

  const handleReset = () => {
    revisionRef.current += 1;
    setDraft((previous) => previous + 1);
    setToolArgs({ ...defaultSettings.curves });
  };

  const handleApply = async () => {
    if (applyingRef.current || unchanged || refusal !== null) return;
    applyingRef.current = true;
    setPending(true);
    const submitted = curves;
    const submittedFence = fence;
    const submittedRevision = revisionRef.current;
    setDraft((previous) => previous + 1);
    setToolArgs({ ...defaultSettings.curves });
    try {
      // Anything that goes wrong after the optimistic reset is a refusal: the curve must come back.
      const result: RasterCommandResult = await applyCurves(submitted).catch((error: unknown): RasterCommandResult => {
        console.error('Curves apply rejected', error);
        return { ok: false, refusal: rasterCommandFailure('curves', 'commit-refused') };
      });
      // Put the curve back only if it is still the same draft, in the same document and on the same
      // layer, and the panel is still there.
      if (
        !result.ok &&
        mountedRef.current &&
        revisionRef.current === submittedRevision &&
        latestFenceRef.current === submittedFence &&
        isIdentityCurves(latestCurvesRef.current)
      ) {
        setToolArgs({ toolName: 'curves', curves: submitted });
      }
    } finally {
      applyingRef.current = false;
      if (mountedRef.current) setPending(false);
    }
  };

  // The plot is taller than the 50px options bar: `options-hanging-panel` in `index.scss` keeps it
  // off the menu bar (PEWORK-260).
  return (
    <div className="options-hanging-anchor">
      <div className="options-hanging-panel flex flex-row items-center gap-4" data-testid="curves-panel">
        <div role="radiogroup" aria-label="Channel" className="flex flex-col gap-1">
          {CURVES_CHANNELS.map((name) => (
            <button
              key={name}
              type="button"
              role="radio"
              aria-checked={channel === name}
              className={`${SECONDARY_BUTTON} h-6 px-2 text-[10px] ${channel === name ? 'ring-2 ring-blue-500' : ''}`}
              onClick={() => setChannel(name)}
              data-testid={`curves-channel-${name}`}
            >
              {CHANNEL_LABELS[name]}
            </button>
          ))}
        </div>
        <CurveEditor
          key={`${channel}:${draft}`}
          knots={knots}
          onChange={handleChange}
          label={`${CHANNEL_LABELS[channel]} curve`}
          stroke={CHANNEL_STROKES[channel]}
        />
        <div className="flex flex-col gap-2">
          <button
            type="button"
            className={PRIMARY_BUTTON}
            onClick={() => void handleApply()}
            disabled={unchanged || refusal !== null || pending}
            title={refusal?.message}
            aria-describedby={status ? statusId : undefined}
            data-testid="curves-apply"
          >
            Apply
          </button>
          <button
            type="button"
            className={`${SECONDARY_BUTTON} h-9`}
            onClick={handleReset}
            disabled={unchanged}
            data-testid="curves-reset"
          >
            Reset
          </button>
        </div>
        <RasterCommandNotice id={statusId} refusal={status} />
      </div>
    </div>
  );
};

export default Curves;
