/**
 * Device limits: what a pipeline needs, what to request, what the device actually granted
 * (PEWORK-211). Pure functions, no GPU objects, so every rule is unit-testable.
 *
 * Why this exists. `adapter.limits` can exceed the WebGPU defaults (a CI adapter offered
 * maxComputeWorkgroupStorageSize 32768 against the default 16384), but a device only gets the
 * defaults unless `requestDevice` is called with `requiredLimits` asking for more. Code that reads
 * `adapter.limits` and plans against it will then fail on a device that never received those
 * limits. So the profile has three separate facts, and this file keeps them apart:
 *
 *  - offered: `adapter.limits`, what the adapter COULD grant;
 *  - requested: the `requiredLimits` passed to `requestDevice`, only what the pipelines need beyond
 *    the defaults, clamped to what is offered (`requiredLimitsFor`);
 *  - granted: `device.limits` after `requestDevice`, checked against the request
 *    (`verifyGrantedLimits`).
 *
 * Only limits where a LARGER value is better are listed. The alignment limits
 * (minUniformBufferOffsetAlignment and friends) go the other way and are not requested here.
 *
 * `GPUSupportedLimits` exposes each limit as a prototype getter, not as an own enumerable
 * property, so `Object.entries` or a spread of it yields nothing. `readLimits` reads each known name
 * explicitly.
 */

/** Limits a PH pipeline can ask for. A larger value is better for every one of them. */
export const LIMIT_NAMES = [
  'maxTextureDimension2D',
  'maxTextureArrayLayers',
  'maxStorageBufferBindingSize',
  'maxBufferSize',
  'maxComputeWorkgroupStorageSize',
  'maxComputeInvocationsPerWorkgroup',
  'maxStorageTexturesPerShaderStage',
  'maxStorageBuffersPerShaderStage',
] as const;

export type LimitName = (typeof LIMIT_NAMES)[number];

/** A subset of limits by name. Absent means "not read" or "not asked for", never zero. */
export type LimitSet = Partial<Record<LimitName, number>>;

/** The WebGPU defaults for the limits above: what a device gets when `requiredLimits` is empty. */
export const WEBGPU_DEFAULT_LIMITS: Readonly<Record<LimitName, number>> = Object.freeze({
  maxTextureDimension2D: 8192,
  maxTextureArrayLayers: 256,
  maxStorageBufferBindingSize: 134_217_728,
  maxBufferSize: 268_435_456,
  maxComputeWorkgroupStorageSize: 16_384,
  maxComputeInvocationsPerWorkgroup: 256,
  maxStorageTexturesPerShaderStage: 4,
  maxStorageBuffersPerShaderStage: 8,
});

/** A need the adapter cannot meet: `offered` is null when the adapter's value could not be read. */
export type UnmetNeed = { name: LimitName; needed: number; offered: number | null };

export type RequiredLimits = {
  /** Pass as `requiredLimits` to `requestDevice`. Empty when the defaults already cover every need. */
  requiredLimits: LimitSet;
  /** Needs the adapter cannot meet, in `LIMIT_NAMES` order. */
  unmet: UnmetNeed[];
  /** Needs the defaults already cover, so nothing is requested for them. */
  metByDefault: LimitName[];
};

/** A requested limit the device did not grant: `granted` is null when it could not be read. */
export type LimitMismatch = { name: LimitName; requested: number; granted: number | null };

function isLimitValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * Reads the known limits from a `GPUSupportedLimits`-shaped value. Names whose value is missing or
 * not a finite non-negative number are left out. Never throws, even for a getter that throws.
 */
export function readLimits(source: unknown): LimitSet {
  const result: LimitSet = {};
  if (source === null || (typeof source !== 'object' && typeof source !== 'function')) return result;
  for (const name of LIMIT_NAMES) {
    let value: unknown;
    try {
      value = (source as Record<string, unknown>)[name];
    } catch {
      continue;
    }
    if (isLimitValue(value)) result[name] = value;
  }
  return result;
}

/**
 * The `requiredLimits` to pass to `requestDevice` for `needs`, given what the adapter offers.
 *
 * For each need, in `LIMIT_NAMES` order:
 *  - a need the defaults already cover (`needed <= default`) requests nothing: the spec raises any
 *    request below the default to the default, so asking would be noise;
 *  - a need above the default requests `min(needed, offered)`, and is listed as unmet when
 *    `needed > offered`, so the caller still gets the most the adapter will give;
 *  - an offered value that cannot be read leaves the need unmet and requests nothing, because
 *    requesting an unverified value can make `requestDevice` reject outright;
 *  - a need that is not a finite non-negative number is unmet (it can never be satisfied).
 */
export function requiredLimitsFor(adapterLimits: unknown, needs: unknown): RequiredLimits {
  const offered = readLimits(adapterLimits);
  const wanted =
    needs !== null && (typeof needs === 'object' || typeof needs === 'function')
      ? (needs as Record<string, unknown>)
      : {};
  const requiredLimits: LimitSet = {};
  const unmet: UnmetNeed[] = [];
  const metByDefault: LimitName[] = [];
  for (const name of LIMIT_NAMES) {
    let needed: unknown;
    try {
      needed = wanted[name];
    } catch {
      continue;
    }
    if (needed === undefined) continue;
    const offeredValue = offered[name] ?? null;
    if (!isLimitValue(needed)) {
      unmet.push({ name, needed: needed as number, offered: offeredValue });
      continue;
    }
    if (needed <= WEBGPU_DEFAULT_LIMITS[name]) {
      metByDefault.push(name);
      continue;
    }
    if (offeredValue === null) {
      unmet.push({ name, needed, offered: null });
      continue;
    }
    if (needed > offeredValue) unmet.push({ name, needed, offered: offeredValue });
    const clamped = Math.min(needed, offeredValue);
    if (clamped > WEBGPU_DEFAULT_LIMITS[name]) requiredLimits[name] = clamped;
  }
  return { requiredLimits, unmet, metByDefault };
}

/**
 * Limits in `requested` that `deviceLimits` (a `device.limits`) does not meet, in `LIMIT_NAMES`
 * order. A granted value larger than requested is fine; smaller or unreadable is a mismatch.
 */
export function verifyGrantedLimits(deviceLimits: unknown, requested: LimitSet): LimitMismatch[] {
  const granted = readLimits(deviceLimits);
  const mismatches: LimitMismatch[] = [];
  for (const name of LIMIT_NAMES) {
    const want = requested[name];
    if (want === undefined) continue;
    const got = granted[name] ?? null;
    if (got === null || got < want) mismatches.push({ name, requested: want, granted: got });
  }
  return mismatches;
}
