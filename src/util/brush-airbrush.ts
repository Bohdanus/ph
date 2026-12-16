export const AIRBRUSH_INTERVAL_MS = 8.3;
export const AIRBRUSH_MAX_DABS_PER_FRAME = 8;
export const PAINT_FLOW_MIN = 1;
export const PAINT_FLOW_MAX = 100;
export const PAINT_FLOW_DEFAULT = 50;

export type AirbrushEmitterOptions = {
  intervalMs?: number;
  maxDabsPerFrame?: number;
};

export type AirbrushEmitter = {
  accumulate: (dt: number) => number;
  debt: () => number;
  reset: () => void;
};

export const createAirbrushEmitter = (options: AirbrushEmitterOptions = {}): AirbrushEmitter => {
  const { intervalMs = AIRBRUSH_INTERVAL_MS, maxDabsPerFrame = AIRBRUSH_MAX_DABS_PER_FRAME } = options;
  const interval = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : AIRBRUSH_INTERVAL_MS;
  const cap = Number.isFinite(maxDabsPerFrame) && maxDabsPerFrame > 0 ? Math.floor(maxDabsPerFrame) : 0;

  let debtMs = 0;

  /**
   * `dt` ms of elapsed time becomes `floor(debt / interval)` dabs, at most `cap` of them; the rest of the whole
   * intervals are dropped (a long pause is not a burst) and only the fraction of one interval stays as debt.
   *
   * The debt must stay finite and less than one interval, whatever the option: an interval so small that
   * `dt / interval` overflows (Number.MIN_VALUE) made `whole` Infinity, `debt - whole * interval` became -Infinity,
   * and the emitter never emitted again; a huge interval could overflow `debt + dt` to Infinity, then NaN. So the
   * elapsed sum is clamped to the largest finite number, and when the subtraction does not leave less than one
   * interval, the exact remainder (`%`) is used instead. A negative rounding residue is clamped to zero
   * so it cannot delay the next dab.
   */
  const accumulate = (dt: number): number => {
    if (!Number.isFinite(dt) || dt <= 0) return 0;
    const total = Math.min(debtMs + dt, Number.MAX_VALUE);
    const whole = Math.floor(total / interval);
    if (whole <= 0) {
      debtMs = total;
      return 0;
    }
    const rest = total - whole * interval;
    debtMs = rest > -interval && rest < interval ? Math.max(0, rest) : total % interval;
    return Math.min(whole, cap);
  };

  return {
    accumulate,
    debt: () => debtMs,
    reset: () => {
      debtMs = 0;
    },
  };
};
