/**
 * PEWORK-1024: how a mouse wheel moves the carousel sideways. Pure, so the rules are testable without a layout engine.
 *
 * A browser reports wheel movement in pixels, lines or pages (`deltaMode` 0, 1, 2). Firefox sends a mouse notch as
 * about three lines, so reading `deltaY` as pixels would move the strip a few pixels per notch.
 */

/** One wheel line in px: three lines, the usual notch, come to about the 120 px a pixel-mode browser reports. */
export const WHEEL_LINE_PX = 40;

/** A wheel movement in px for `deltaMode` 0 (pixel), 1 (line) or 2 (page); a page is one visible width. */
export function wheelDeltaPx(delta: number, deltaMode: number, pageWidth: number): number {
  if (!Number.isFinite(delta)) return 0;
  if (deltaMode === 1) return delta * WHEEL_LINE_PX;
  if (deltaMode === 2) return delta * Math.max(pageWidth, 1);
  return delta;
}

/**
 * The sideways movement for a wheel event over a strip, or 0 when the browser should keep it: a gesture that is
 * mostly horizontal, a strip with nothing to scroll, a movement that would go past either end (so the page still
 * scrolls there instead of the wheel being swallowed), and a movement of no size.
 */
export function stripWheelDelta(
  event: { deltaX: number; deltaY: number; deltaMode: number },
  strip: { scrollLeft: number; scrollWidth: number; clientWidth: number }
): number {
  if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return 0;
  const max = strip.scrollWidth - strip.clientWidth;
  if (!(max > 0)) return 0;
  const delta = wheelDeltaPx(event.deltaY, event.deltaMode, strip.clientWidth);
  if (delta === 0) return 0;
  if (delta < 0 && strip.scrollLeft <= 0) return 0;
  if (delta > 0 && strip.scrollLeft >= max - 1) return 0;
  return delta;
}
