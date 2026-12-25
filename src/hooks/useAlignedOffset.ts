import { useLayoutEffect, useRef } from 'react';
import type { Point } from '../contexts/general-types.ts';

/** Answers `hold` with what the write said; a write that throws was refused. */
export async function settleAfter(
  write: boolean | Promise<boolean>,
  settle: ((accepted: boolean) => void) | null
): Promise<void> {
  let accepted = false;
  try {
    accepted = await write;
  } finally {
    settle?.(accepted);
  }
}

type AlignedOffsetParams = {
  /** The offset held in the tool's arguments; nothing before a stroke's write is accepted. */
  stored: Point | null | undefined;
  source: Point | null;
  /** Document and layer identity. A write still pending when it changes may no longer fix the offset. */
  scope: string;
  /** Whether the tool that owns the offset is still the current one. */
  active: boolean;
  publish: (offset: Point) => void;
};

/**
 * The source-to-cursor offset that Aligned sampling keeps from one Alt/Option-click to the next:
 * the first stroke after the click fixes it, and later strokes read at it wherever they are pressed.
 */
export function useAlignedOffset({ stored, source, scope, active, publish }: AlignedOffsetParams) {
  const heldRef = useRef<Point | null>(stored ?? null);
  const acceptedRef = useRef<Point | null>(stored ?? null);
  const epochRef = useRef(0);
  // Strokes of this epoch whose write has not answered. They all read at the one held offset.
  const pendingRef = useRef(0);
  const latestRef = useRef({ active, publish });

  useLayoutEffect(() => {
    latestRef.current = { active, publish };
  }, [active, publish]);

  /** Takes from every write still pending its right to fix the offset. */
  const invalidate = () => {
    epochRef.current++;
    pendingRef.current = 0;
  };

  const storedX = stored?.x;
  const storedY = stored?.y;
  useLayoutEffect(() => {
    invalidate();
    const offset = storedX === undefined || storedY === undefined ? null : { x: storedX, y: storedY };
    heldRef.current = offset;
    acceptedRef.current = offset;
    return invalidate;
  }, [scope, source?.x, source?.y, storedX, storedY]);

  return {
    /** The offset the next aligned stroke reads at, or null while none is fixed. */
    current: (): Point | null => heldRef.current,
    /** A new Alt/Option-click forgets the offset, including one a pending write would fix. */
    reset: () => {
      invalidate();
      heldRef.current = null;
      acceptedRef.current = null;
    },
    /**
     * Call at pointer-up, before awaiting the write, and call the result with its answer. A stroke
     * pressed while the write is pending reads at the same offset, but only an accepted write fixes it.
     */
    hold: (offset: Point) => {
      const epoch = epochRef.current;
      heldRef.current = offset;
      pendingRef.current++;
      return (accepted: boolean) => {
        if (epoch !== epochRef.current) return;
        pendingRef.current--;
        if (!latestRef.current.active) return;
        if (!accepted) {
          // An earlier write still pending lent the same offset, so it stays held.
          if (pendingRef.current === 0) heldRef.current = acceptedRef.current;
          return;
        }
        if (acceptedRef.current) return;
        acceptedRef.current = offset;
        heldRef.current = offset;
        latestRef.current.publish(offset);
      };
    },
  };
}
