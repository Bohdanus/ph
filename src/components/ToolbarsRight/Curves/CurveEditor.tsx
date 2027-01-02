import React, { useRef } from 'react';
import { MAX_CURVE_KNOTS } from '../../../util/curves-adjust.ts';
import { insertKnot, moveKnot, nearestKnot, removeKnot } from '../../../util/curve-editor-model.ts';
import { bakeCurveLut, type CurveKnot } from '../../../util/pchip-curve.ts';

type CurveEditorProps = {
  knots: ReadonlyArray<CurveKnot>;
  onChange: (knots: CurveKnot[]) => void;
  /** Accessible name of the plot, for example "RGB curve". */
  label: string;
  /** Stroke colour of the curve. */
  stroke?: string;
};

const PLOT_SIZE = 100;
/** Pick radius for grabbing an existing knot, as a fraction of the plot. */
const PICK_RADIUS = 0.05;
/** One 8-bit step, the keyboard nudge. */
const KEY_STEP = 1 / 255;
const KEY_STEP_LARGE = 10 / 255;
const CURVE_SAMPLES = 65;

const toPlotX = (x: number) => x * PLOT_SIZE;
const toPlotY = (y: number) => (1 - y) * PLOT_SIZE;

type Drag = {
  index: number;
  pointerId: number;
  /** Client position of the last sample applied. */
  x: number;
  y: number;
  /** The `knots` that sample was applied against, and its result: the next event can arrive before the re-render. */
  from: ReadonlyArray<CurveKnot>;
  to: ReadonlyArray<CurveKnot>;
};

/** Whether `index` still names the dragged knot: every other knot in `knots` is where the drag left it. */
const holdsTheRest = (knots: ReadonlyArray<CurveKnot>, left: ReadonlyArray<CurveKnot>, index: number) =>
  knots.length === left.length &&
  knots.every((knot, i) => i === index || (knot[0] === left[i]![0] && knot[1] === left[i]![1]));

/**
 * A Photoshop-style curve plot: drag a knot to move it, click empty space to add one, double-click
 * (or press Delete on) an interior knot to remove it, arrow keys nudge the focused knot. The edit
 * rules live in `curve-editor-model.ts`; this component only turns pointer and key events into them.
 */
const CurveEditor: React.FC<CurveEditorProps> = ({ knots, onChange, label, stroke = 'currentColor' }) => {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const draggingRef = useRef<Drag | null>(null);
  // Whether each of the last two presses added a point: together they are the presses of a double-click.
  const recentInsertsRef = useRef<[boolean, boolean]>([false, false]);

  const toCurveSpace = (event: React.MouseEvent<SVGElement>): { x: number; y: number } | null => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return null;
    return {
      x: (event.clientX - rect.left) / rect.width,
      y: 1 - (event.clientY - rect.top) / rect.height,
    };
  };

  const handlePointerDown = (event: React.PointerEvent<SVGSVGElement>) => {
    // Only the primary button of the primary pointer edits: a right-click or a second finger must
    // not add a point. Browsers set `isPrimary` true for a mouse and for a first touch.
    // One drag at a time: a mouse and a pen are each primary, and the second must not take the first one's point. A
    // press by the pointer that owns the drag means its release never arrived, so the new press starts afresh.
    const stale = draggingRef.current;
    if (event.button > 0 || !event.isPrimary || (stale !== null && stale.pointerId !== event.pointerId)) return;
    // Cleared here and not only when a knot is taken: a press that lands on no knot ends the lost gesture too.
    draggingRef.current = null;
    const point = toCurveSpace(event);
    if (!point) return;
    let index = nearestKnot(knots, point.x, point.y, PICK_RADIUS);
    let accepted = knots;
    recentInsertsRef.current = [recentInsertsRef.current[1], index === null];
    if (index === null) {
      const inserted = insertKnot(knots, point.x, point.y);
      index = inserted.index;
      if (index !== null) {
        accepted = inserted.knots;
        onChange(inserted.knots);
      }
    }
    if (index === null) return;
    draggingRef.current = {
      index,
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      from: knots,
      to: accepted,
    };
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // Uncaptured, the release could land elsewhere and leave the drag held. The added point stays.
      draggingRef.current = null;
    }
  };

  /** Moves the dragged knot to where this event is, or ends a drag whose list was changed by something else. */
  const applySample = (drag: Drag, event: React.PointerEvent<SVGSVGElement>) => {
    // Not re-rendered since the last sample: build on its result. A key, a double-click or a refused Apply putting the
    // submitted curve back can leave the drag's index on another point.
    const rendered = knots !== drag.from;
    if (rendered && !holdsTheRest(knots, drag.to, drag.index)) {
      draggingRef.current = null;
      return;
    }
    const point = toCurveSpace(event);
    if (!point) return;
    const next = moveKnot(rendered ? knots : drag.to, drag.index, point.x, point.y);
    drag.x = event.clientX;
    drag.y = event.clientY;
    drag.from = knots;
    drag.to = next;
    onChange(next);
  };

  const handlePointerMove = (event: React.PointerEvent<SVGSVGElement>) => {
    const drag = draggingRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    applySample(drag, event);
  };

  // The release can carry a position no move reported. One at the last sample changes nothing, so a plain click on a
  // knot does not pull the knot to the pointer.
  const handlePointerUp = (event: React.PointerEvent<SVGSVGElement>) => {
    const drag = draggingRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    if (event.clientX !== drag.x || event.clientY !== drag.y) applySample(drag, event);
    endDrag(event);
  };

  const endDrag = (event: React.PointerEvent<SVGSVGElement>) => {
    if (draggingRef.current?.pointerId !== event.pointerId) return;
    draggingRef.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
  };

  const handleLostPointerCapture = (event: React.PointerEvent<SVGSVGElement>) => {
    if (draggingRef.current?.pointerId === event.pointerId) draggingRef.current = null;
  };

  // On the SVG, not the point: the press captures the pointer here, so the browser aims `dblclick` here too.
  const handleDoubleClick = (event: React.MouseEvent<SVGSVGElement>) => {
    // A double-click on empty plot adds a point; it must not take it straight back.
    if (recentInsertsRef.current.includes(true)) return;
    const point = toCurveSpace(event);
    const index = point && nearestKnot(knots, point.x, point.y, PICK_RADIUS);
    if (index !== null) onChange(removeKnot(knots, index));
  };

  const handleKeyDown = (event: React.KeyboardEvent<SVGCircleElement>, index: number) => {
    const knot = knots[index];
    if (!knot) return;
    const step = event.shiftKey ? KEY_STEP_LARGE : KEY_STEP;
    let dx = 0;
    let dy = 0;
    if (event.key === 'ArrowLeft') dx = -step;
    else if (event.key === 'ArrowRight') dx = step;
    else if (event.key === 'ArrowUp') dy = step;
    else if (event.key === 'ArrowDown') dy = -step;
    else if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      onChange(removeKnot(knots, index));
      return;
    } else return;
    event.preventDefault();
    onChange(moveKnot(knots, index, knot[0] + dx, knot[1] + dy));
  };

  const lut = bakeCurveLut(knots, CURVE_SAMPLES);
  const path = Array.from(
    lut,
    (y, i) => `${i === 0 ? 'M' : 'L'}${toPlotX(i / (CURVE_SAMPLES - 1)).toFixed(2)} ${toPlotY(y).toFixed(2)}`
  ).join(' ');

  return (
    <svg
      ref={svgRef}
      role="group"
      aria-label={label}
      viewBox={`0 0 ${PLOT_SIZE} ${PLOT_SIZE}`}
      className="h-32 w-32 touch-none select-none rounded border border-gray-400 bg-white dark:border-gray-600 dark:bg-gray-900"
      data-testid="curve-editor"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={endDrag}
      onLostPointerCapture={handleLostPointerCapture}
      onDoubleClick={handleDoubleClick}
    >
      {[25, 50, 75].map((line) => (
        <React.Fragment key={line}>
          <line
            x1={line}
            y1={0}
            x2={line}
            y2={PLOT_SIZE}
            stroke="currentColor"
            strokeOpacity={0.15}
            strokeWidth={0.5}
          />
          <line
            x1={0}
            y1={line}
            x2={PLOT_SIZE}
            y2={line}
            stroke="currentColor"
            strokeOpacity={0.15}
            strokeWidth={0.5}
          />
        </React.Fragment>
      ))}
      <line
        x1={0}
        y1={PLOT_SIZE}
        x2={PLOT_SIZE}
        y2={0}
        stroke="currentColor"
        strokeOpacity={0.3}
        strokeWidth={0.5}
        strokeDasharray="2 2"
      />
      <path d={path} fill="none" stroke={stroke} strokeWidth={1.5} data-testid="curve-path" />
      {knots.map((knot, index) => (
        <circle
          key={index}
          cx={toPlotX(knot[0])}
          cy={toPlotY(knot[1])}
          r={3}
          fill="white"
          stroke={stroke}
          strokeWidth={1.2}
          tabIndex={0}
          role="slider"
          aria-label={`${label} point ${index + 1} of ${knots.length}`}
          aria-orientation="vertical"
          aria-valuemin={0}
          aria-valuemax={255}
          aria-valuenow={Math.round(knot[1] * 255)}
          aria-valuetext={`input ${Math.round(knot[0] * 255)}, output ${Math.round(knot[1] * 255)}`}
          data-testid="curve-knot"
          onKeyDown={(event) => handleKeyDown(event, index)}
        />
      ))}
      <title>{`${label}, up to ${MAX_CURVE_KNOTS} points`}</title>
    </svg>
  );
};

export default CurveEditor;
