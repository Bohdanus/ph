/**
 * PEWORK-1024: the magnification rules of the photo carousel, as plain numbers and one hook, so the component only
 * draws what this module decides.
 *
 * The effect is modelled on the macOS Dock but deliberately gentler, and it waits for the pointer to rest:
 *  - nothing happens until the pointer has stayed on one thumbnail for `DWELL_MS`;
 *  - once it has, the magnified thumbnail follows the pointer along the strip with no new delay, so sweeping across
 *    thirty photos is not sluggish;
 *  - it collapses when the pointer has left the strip for `COLLAPSE_GRACE_MS` (a short grace, so a pointer that
 *    slips off the edge and comes straight back keeps the effect).
 * Only a mouse or pen can start it. Touch has no hover, and keyboard focus never magnifies. There is deliberately no
 * reduced-motion branch: the owner decided the feature is wanted on every setup.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

/** How long the pointer must rest on a thumbnail before magnification begins. */
export const DWELL_MS = 700;
/** How long the pointer may be off the strip before an active magnification collapses. */
export const COLLAPSE_GRACE_MS = 300;
/** Duration of the grow and shrink animation. */
export const ANIMATION_MS = 160;

/** Scale of the hovered thumbnail (index 0) and of its neighbours one and two places away. */
export const SCALE_BY_DISTANCE: readonly number[] = [1.5, 1.25, 1.1];

/** Edge of one square thumbnail cell, in px. */
export const THUMB_SIZE = 88;
/** Side room so a magnified first or last cell is not clipped by the scroller. */
export const SIDE_ROOM_PX = Math.ceil(((SCALE_BY_DISTANCE[0] - 1) * THUMB_SIZE) / 2);

/** Scale for a cell `distance` places from the magnified one; 1 when nothing is magnified or it is too far away. */
export function scaleAt(center: number | null, index: number): number {
  if (center === null) return 1;
  return SCALE_BY_DISTANCE[Math.abs(index - center)] ?? 1;
}

type Timer = ReturnType<typeof setTimeout>;

export type Magnification = {
  /** Index of the magnified cell, or null while nothing is magnified. */
  center: number | null;
  /** Pointer entered a cell. Pass the event's pointerType so touch is ignored. */
  enter: (index: number, pointerType: string) => void;
  /** Pointer left the whole strip. */
  leave: () => void;
};

/**
 * @param ids the cells' stable identities in order. Cells are addressed by index, so any change to this sequence drops
 * a running dwell or collapse and any magnification: the index would now name a photo nobody rested on.
 */
export function useMagnification(ids: readonly string[]): Magnification {
  const count = ids.length;
  const topology = JSON.stringify(ids);
  const [center, setCenter] = useState<number | null>(null);
  const [renderedTopology, setRenderedTopology] = useState(topology);
  // The magnification is "armed" exactly while a cell is magnified: from the moment a dwell completes until the
  // collapse. That is what removes the delay, so the callbacks read it through a ref that follows the state.
  const centerRef = useRef<number | null>(null);
  useEffect(() => {
    centerRef.current = center;
  }, [center]);
  // A changed list clears the magnification, and fewer than two photos never show one. This is the documented way to
  // derive state from props: set it while rendering, not in an effect.
  if (renderedTopology !== topology) {
    setRenderedTopology(topology);
    setCenter(null);
  } else if (center !== null && count < 2) {
    setCenter(null);
  }
  const pending = useRef<number | null>(null);
  const dwellTimer = useRef<Timer | null>(null);
  const graceTimer = useRef<Timer | null>(null);

  const clearDwell = useCallback(() => {
    if (dwellTimer.current !== null) clearTimeout(dwellTimer.current);
    dwellTimer.current = null;
    pending.current = null;
  }, []);
  const clearGrace = useCallback(() => {
    if (graceTimer.current !== null) clearTimeout(graceTimer.current);
    graceTimer.current = null;
  }, []);
  const reset = useCallback(() => {
    clearDwell();
    clearGrace();
    centerRef.current = null;
    setCenter(null);
  }, [clearDwell, clearGrace]);

  const enter = useCallback(
    (index: number, pointerType: string) => {
      if (pointerType === 'touch') return;
      clearGrace();
      if (centerRef.current !== null) {
        clearDwell();
        centerRef.current = index;
        setCenter(index);
        return;
      }
      if (pending.current === index) return;
      clearDwell();
      pending.current = index;
      dwellTimer.current = setTimeout(() => {
        dwellTimer.current = null;
        pending.current = null;
        centerRef.current = index;
        setCenter(index);
      }, DWELL_MS);
    },
    [clearDwell, clearGrace]
  );

  const leave = useCallback(() => {
    clearDwell();
    if (centerRef.current === null) return;
    clearGrace();
    graceTimer.current = setTimeout(reset, COLLAPSE_GRACE_MS);
  }, [clearDwell, clearGrace, reset]);

  // The timers and the armed flag go with the old list. A layout effect, so no timer can fire between the commit that
  // shows the new list and this.
  const committedTopology = useRef(topology);
  useLayoutEffect(() => {
    if (committedTopology.current === topology) return;
    committedTopology.current = topology;
    clearDwell();
    clearGrace();
    centerRef.current = null;
  }, [topology, clearDwell, clearGrace]);

  // Timers never outlive the component.
  useEffect(
    () => () => {
      if (dwellTimer.current !== null) clearTimeout(dwellTimer.current);
      if (graceTimer.current !== null) clearTimeout(graceTimer.current);
    },
    []
  );

  return { center, enter, leave };
}
