import type { RasterCommandRefusal } from '../../hooks/raster-command-refusal.ts';

/**
 * Why Curves or the Filter Gallery cannot change the active layer, in the options bar next to
 * Apply. The same inline status as `SelectionPixelBudgetNotice`, so a refusal reads like the other
 * limit the bar already explains. `id` lets Apply point at it with `aria-describedby`.
 */
export function RasterCommandNotice({ id, refusal }: { id: string; refusal: RasterCommandRefusal | null }) {
  if (!refusal) return null;
  return (
    <div
      id={id}
      aria-live="polite"
      className="max-w-72 rounded border border-amber-200 bg-amber-50 px-2 py-1 text-[10px] text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200"
      data-code={refusal.code}
      data-testid="raster-command-notice"
      role="status"
    >
      {refusal.message}
    </div>
  );
}
