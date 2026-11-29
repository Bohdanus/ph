/**
 * The land supervisor passes this marker only to its gated worker. Consume it
 * before the worker launches any children, so a watcher cannot inherit a stale
 * claim after the supervisor has released the kernel lock.
 */
export const hasLandLock = process.env.PH_LAND_HELD === '1';
if (hasLandLock) delete process.env.PH_LAND_HELD;
