import type { Pos } from '../contexts/general-types.ts';
import {
  isAvailableFilterType,
  MAX_FILTER_STACK_LENGTH,
  normalizeFilterStack,
  type FilterStack,
  type FilterStackEntry,
} from './filter-stack.ts';
import {
  FILTER_EDGE_MODES,
  getFilterDefinition,
  isRegisteredFilterType,
  paramScale,
  type FilterAlgorithm,
  type FilterEdgeMode,
  type FilterParamSchema,
  type FilterParams,
  type FilterRaster,
  type RegisteredFilterType,
} from './filter-registry.ts';
import type { Layer } from '../contexts/layer-types.ts';

/**
 * Filter contract v2 (PEWORK-241, FLT-03): what a stored filter stack is, the two ways to read one,
 * and how its result meets the selection.
 *
 * Stored args: `{ version: 2, edge, filters: [{ id, type, algo, enabled, params }] }`. Each entry
 * names the algorithm its pixels were computed with (`filter-registry.ts`), and the stack names the
 * edge rule resolved when it was applied. Version 1 (`{ id, type, enabled }`, Invert only) is still
 * read and still replays with its own arithmetic, byte for byte.
 *
 * Two readers:
 * - `readStoredFilterStack` reads history and saved state. It is strict: an unknown version, type
 *   or algo, a parameter that is missing, unknown, not a value of its type (an integer, or a decimal
 *   with its number of digits), off its step or out of range, or any malformed field throws
 *   `FilterContractError` naming the entry. Nothing is dropped, so a
 *   document never reopens with a filter silently not applied.
 * - `normalizeFilterStackV2` reads what a panel holds. It is lenient: it drops what it cannot use,
 *   fills and clamps parameters, and upgrades to the current algorithm, because what it returns is
 *   applied anew rather than replayed.
 */

export type FilterStackEntryV2 = Readonly<{
  /** Stable within the stack, as in version 1. */
  id: string;
  type: RegisteredFilterType;
  /** The registry algorithm this entry's pixels are computed with. */
  algo: number;
  enabled: boolean;
  params: FilterParams;
}>;

export type FilterStackV2 = Readonly<{
  version: 2;
  /** Resolved at Apply time and replayed as stored; see `FilterEdgeMode`. */
  edge: FilterEdgeMode;
  filters: readonly FilterStackEntryV2[];
}>;

/** Either version, as history may hold it. */
export type StoredFilterStack = FilterStack | FilterStackV2;

export type FilterContractErrorCode =
  | 'malformed-stack'
  | 'unknown-version'
  | 'unknown-edge'
  | 'too-many-filters'
  | 'malformed-entry'
  | 'duplicate-id'
  | 'unknown-type'
  | 'unknown-algo'
  | 'bad-param';

/** A stored stack the strict reader refuses. `entryIndex` and `entryId` name the entry, when one is at fault. */
export class FilterContractError extends Error {
  readonly code: FilterContractErrorCode;
  readonly entryIndex?: number;
  readonly entryId?: string;

  constructor(code: FilterContractErrorCode, message: string, entry?: { index: number; id?: string }) {
    const where = entry ? `Filter entry ${entry.index}${entry.id === undefined ? '' : ` ("${entry.id}")`}: ` : '';
    super(`${where}${message}`);
    this.name = 'FilterContractError';
    this.code = code;
    if (entry) {
      this.entryIndex = entry.index;
      if (entry.id !== undefined) this.entryId = entry.id;
    }
  }
}

/**
 * A plain object, from any realm: history args may be structured clones, whose prototype is the
 * `Object.prototype` of the realm that cloned them. A class instance is not plain.
 */
const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
};

const own = (record: Record<string, unknown>, key: string): unknown =>
  Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;

const isEntryId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 64;

/**
 * `value` in whole units of `schema` (`paramScale`), or null when it is not exactly a value of the
 * schema's type: an integer for `integer`, the double nearest a decimal with `decimals` digits for
 * `decimal`. `u / scale` is correctly rounded, so it gives back `value` exactly when `value` is the
 * nearest double to `u / scale`, in every engine.
 */
const toUnits = (value: number, schema: FilterParamSchema): number | null => {
  const scale = paramScale(schema);
  const units = Math.round(value * scale);
  return Number.isSafeInteger(units) && units / scale === value ? units : null;
};

const isOnGrid = (value: number, schema: FilterParamSchema) => {
  const units = toUnits(value, schema);
  const min = toUnits(schema.min, schema);
  const max = toUnits(schema.max, schema);
  const step = toUnits(schema.step, schema);
  return (
    units !== null &&
    min !== null &&
    max !== null &&
    step !== null &&
    units >= min &&
    units <= max &&
    (units - min) % step === 0
  );
};

function readFilters(raw: Record<string, unknown>): unknown[] {
  const filters = own(raw, 'filters');
  if (!Array.isArray(filters)) throw new FilterContractError('malformed-stack', 'The filter list is missing.');
  const length = filters.length;
  if (length > MAX_FILTER_STACK_LENGTH) {
    throw new FilterContractError(
      'too-many-filters',
      `A stack holds at most ${MAX_FILTER_STACK_LENGTH} filters; this one holds ${length}.`
    );
  }
  // Array#map skips holes and reads inherited numeric properties. A strict history reader must
  // validate every stored slot explicitly, and snapshot it so later consumers only see dense data.
  const dense: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(filters, index)) {
      throw new FilterContractError('malformed-entry', 'The entry is missing.', { index });
    }
    dense.push(filters[index]);
  }
  return dense;
}

function readEntryId(
  candidate: unknown,
  index: number,
  seen: Set<string>
): { entry: Record<string, unknown>; id: string } {
  if (!isPlainRecord(candidate))
    throw new FilterContractError('malformed-entry', 'The entry is not an object.', { index });
  const id = own(candidate, 'id');
  if (!isEntryId(id)) throw new FilterContractError('malformed-entry', 'The entry has no valid id.', { index });
  if (seen.has(id)) throw new FilterContractError('duplicate-id', 'Another entry has the same id.', { index, id });
  seen.add(id);
  return { entry: candidate, id };
}

function readStoredStackV1(raw: Record<string, unknown>): FilterStack {
  const seen = new Set<string>();
  const filters = readFilters(raw).map((candidate, index): FilterStackEntry => {
    const { entry, id } = readEntryId(candidate, index, seen);
    const type = own(entry, 'type');
    if (!isAvailableFilterType(type)) {
      throw new FilterContractError('unknown-type', `Version 1 has no filter "${String(type)}".`, { index, id });
    }
    const enabled = own(entry, 'enabled');
    // Version 1 read a missing `enabled` as true; kept, so every stack it accepted replays the same.
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      throw new FilterContractError('malformed-entry', '`enabled` is not a boolean.', { index, id });
    }
    return { id, type, enabled: enabled !== false };
  });
  return { version: 1, filters };
}

function readStoredParams(
  raw: unknown,
  type: RegisteredFilterType,
  where: { index: number; id: string }
): FilterParams {
  if (!isPlainRecord(raw)) throw new FilterContractError('bad-param', 'The parameters are not an object.', where);
  const schemas = getFilterDefinition(type).params;
  for (const key of Object.keys(raw)) {
    if (!schemas.some((schema) => schema.key === key)) {
      throw new FilterContractError('bad-param', `"${type}" has no parameter "${key}".`, where);
    }
  }
  const params: Record<string, number> = {};
  for (const schema of schemas) {
    const value = own(raw, schema.key);
    if (typeof value !== 'number' || !isOnGrid(value, schema)) {
      throw new FilterContractError(
        'bad-param',
        `"${schema.key}" is ${JSON.stringify(value) ?? 'missing'}; it must be ${schema.type === 'integer' ? 'an integer' : `a number with at most ${schema.decimals} decimal${schema.decimals === 1 ? '' : 's'}`} from ${schema.min} to ${schema.max} in steps of ${schema.step}.`,
        where
      );
    }
    params[schema.key] = value;
  }
  return params;
}

function readStoredStackV2(raw: Record<string, unknown>): FilterStackV2 {
  const edge = own(raw, 'edge');
  if (!FILTER_EDGE_MODES.includes(edge as FilterEdgeMode)) {
    throw new FilterContractError('unknown-edge', `The edge mode "${String(edge)}" is not known.`);
  }
  const seen = new Set<string>();
  const filters = readFilters(raw).map((candidate, index): FilterStackEntryV2 => {
    const { entry, id } = readEntryId(candidate, index, seen);
    const type = own(entry, 'type');
    if (!isRegisteredFilterType(type)) {
      throw new FilterContractError('unknown-type', `No filter "${String(type)}" is registered.`, { index, id });
    }
    const algo = own(entry, 'algo');
    const algorithms = getFilterDefinition(type).algorithms;
    if (!Number.isSafeInteger(algo) || !Object.prototype.hasOwnProperty.call(algorithms, algo as number)) {
      throw new FilterContractError(
        'unknown-algo',
        `"${type}" has no algo ${JSON.stringify(algo) ?? 'missing'} (known: ${Object.keys(algorithms).join(', ')}).`,
        { index, id }
      );
    }
    const enabled = own(entry, 'enabled');
    if (typeof enabled !== 'boolean') {
      throw new FilterContractError('malformed-entry', '`enabled` is not a boolean.', { index, id });
    }
    const params = readStoredParams(own(entry, 'params'), type, { index, id });
    return { id, type, algo: algo as number, enabled, params };
  });
  return { version: 2, edge: edge as FilterEdgeMode, filters };
}

/**
 * The strict reader, for history replay and anything else that reproduces stored pixels. Returns
 * a fresh stack, or throws `FilterContractError`; it never drops an entry.
 */
export function readStoredFilterStack(input: unknown): StoredFilterStack {
  if (!isPlainRecord(input)) throw new FilterContractError('malformed-stack', 'The filter stack is not an object.');
  const version = own(input, 'version');
  if (version === 1) return readStoredStackV1(input);
  if (version === 2) return readStoredStackV2(input);
  throw new FilterContractError(
    'unknown-version',
    `Filter stack version ${JSON.stringify(version) ?? 'missing'} is not known.`
  );
}

/**
 * `value` as a valid setting of `schema`: missing or non-numeric is the default, the rest clamps and
 * snaps to the nearest step, in whole units so a decimal comes back as the double the strict reader
 * accepts (2.3, not 2.3000000000000003).
 */
export function clampFilterParam(value: unknown, schema: FilterParamSchema): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return schema.default;
  const scale = paramScale(schema);
  const min = Math.round(schema.min * scale);
  const max = Math.round(schema.max * scale);
  const step = Math.round(schema.step * scale);
  const units = Math.min(max, Math.max(min, Math.round(value * scale)));
  const snapped = min + Math.round((units - min) / step) * step;
  return (snapped > max ? snapped - step : snapped) / scale;
}

const defaultParams = (type: RegisteredFilterType): FilterParams =>
  Object.fromEntries(getFilterDefinition(type).params.map((schema) => [schema.key, schema.default]));

/**
 * The lenient reader, for what a panel holds: a version 1 or 2 stack, or anything else. Entries it
 * cannot use are dropped, parameters are filled and clamped, and every entry takes its filter's
 * current algorithm, because the result is applied anew. Never use it to replay history.
 */
export function normalizeFilterStackV2(input: unknown): FilterStackV2 {
  const raw = isPlainRecord(input) ? input : undefined;
  const edgeInput = raw ? own(raw, 'edge') : undefined;
  const edge = FILTER_EDGE_MODES.includes(edgeInput as FilterEdgeMode) ? (edgeInput as FilterEdgeMode) : 'clamp';
  if (raw && own(raw, 'version') === 1) {
    const filters = normalizeFilterStack(raw).filters.map(({ id, type, enabled }) => ({
      id,
      type,
      algo: getFilterDefinition(type).algo,
      enabled,
      params: defaultParams(type),
    }));
    return { version: 2, edge, filters };
  }
  const candidates = raw && own(raw, 'version') === 2 ? own(raw, 'filters') : undefined;
  const filters: FilterStackEntryV2[] = [];
  const seen = new Set<string>();
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    if (filters.length >= MAX_FILTER_STACK_LENGTH) break;
    if (!isPlainRecord(candidate)) continue;
    const id = own(candidate, 'id');
    const type = own(candidate, 'type');
    if (!isEntryId(id) || seen.has(id) || !isRegisteredFilterType(type)) continue;
    seen.add(id);
    const rawParams = own(candidate, 'params');
    const params = Object.fromEntries(
      getFilterDefinition(type).params.map((schema) => [
        schema.key,
        clampFilterParam(isPlainRecord(rawParams) ? own(rawParams, schema.key) : undefined, schema),
      ])
    );
    filters.push({
      id,
      type,
      algo: getFilterDefinition(type).algo,
      enabled: own(candidate, 'enabled') !== false,
      params,
    });
  }
  return { version: 2, edge, filters };
}

/**
 * The edge rule for a stack applied to `layer`, decided once, at Apply, and stored with the stack.
 * Replay reads the stored value and never calls this: loading a PSD can change whether a layer is
 * the Background.
 *
 * The Background clamps to its edge. Other layers clamp too for now: Photoshop's handling of them
 * (pad with transparency, then grow the layer by the halo) needs research before it is copied, and
 * a growing rule would be a new stored mode, so stacks stored as `clamp` keep replaying as `clamp`.
 */
export function resolveFilterEdgeMode(layer: Pick<Layer, 'isBedrock'>): FilterEdgeMode {
  if (layer.isBedrock) return 'clamp';
  return 'clamp';
}

/**
 * What Apply stores for the panel's `stack` on `layer`: the lenient reading, with the edge rule
 * resolved for that layer. The Filter Gallery still writes version 1 for Invert (PEWORK-241 keeps
 * that step minimal); switching it to version 2 is this call in its argument builder.
 */
export function filterStackForApply(stack: unknown, layer: Pick<Layer, 'isBedrock'>): FilterStackV2 {
  return { ...normalizeFilterStackV2(stack), edge: resolveFilterEdgeMode(layer) };
}

/**
 * Applies selection coverage once, as masked replacement in premultiplied space, between the
 * `original` and `filtered` straight-alpha RGBA8 pixels. Per pixel, with coverage k (0..255),
 * original (c0, a0) and filtered (c1, a1):
 * - k = 0 is the original bytes and k = 255 the filtered bytes, exactly, hidden colour included;
 * - otherwise A = a0 * (255 - k) + a1 * k, alpha = floor((A + 127) / 255), and each colour is
 *   floor((c0 * a0 * (255 - k) + c1 * a1 * k + floor(A / 2)) / A), or c0 when A = 0.
 * Every term is an integer below 2^25, so the arithmetic is exact.
 *
 * So a transparent green pixel half-covered by an opaque red result becomes (255, 0, 0, 128): the
 * colour of a transparent pixel does not take part, as straight mixing would make it.
 */
export function replaceByCoverage(
  original: Uint8ClampedArray,
  filtered: Uint8ClampedArray,
  mask: Uint8Array | Uint8ClampedArray
): Uint8ClampedArray {
  assertCoverageSizes(original, filtered, mask);
  const out = new Uint8ClampedArray(original.length);
  blendByCoverage(out, original, filtered, mask);
  return out;
}

function assertCoverageSizes(
  original: Uint8ClampedArray,
  filtered: Uint8ClampedArray,
  mask: Uint8Array | Uint8ClampedArray
): void {
  if (original.length !== filtered.length || original.length !== mask.length * 4) {
    throw new RangeError('The original, filtered and mask sizes do not match.');
  }
}

/**
 * The arithmetic of `replaceByCoverage`, into `out`. `out` may be `original` itself, since every byte of it is read
 * before it is written; it must share no memory with `filtered` or `mask`.
 */
function blendByCoverage(
  out: Uint8ClampedArray,
  original: Uint8ClampedArray,
  filtered: Uint8ClampedArray,
  mask: Uint8Array | Uint8ClampedArray
): void {
  for (let pixel = 0, offset = 0; pixel < mask.length; pixel++, offset += 4) {
    const k = mask[pixel];
    const source = k === 255 ? filtered : original;
    if (k === 0 || k === 255) {
      out[offset] = source[offset];
      out[offset + 1] = source[offset + 1];
      out[offset + 2] = source[offset + 2];
      out[offset + 3] = source[offset + 3];
      continue;
    }
    const w0 = original[offset + 3] * (255 - k);
    const w1 = filtered[offset + 3] * k;
    const total = w0 + w1;
    out[offset + 3] = Math.floor((total + 127) / 255);
    if (total === 0) {
      out[offset] = original[offset];
      out[offset + 1] = original[offset + 1];
      out[offset + 2] = original[offset + 2];
      continue;
    }
    const half = Math.floor(total / 2);
    for (let channel = offset; channel < offset + 3; channel++) {
      out[channel] = Math.floor((original[channel] * w0 + filtered[channel] * w1 + half) / total);
    }
  }
}

/**
 * Runs one filter's algorithm on a whole raster. The CPU reference is `runFilterCpu` (tests and
 * oracles only); the filter processor passes `runFilterAlgorithm` (`gpu-filter-dispatch.ts`), GPU only
 * for a filter with a GPU form. Either way the bytes are the CPU function's: a GPU form is registered
 * only when it is byte-identical.
 */
export type FilterAlgorithmRun = (
  algorithm: FilterAlgorithm,
  raster: FilterRaster,
  params: FilterParams,
  edge: FilterEdgeMode
) => Uint8ClampedArray;

export const runFilterCpu: FilterAlgorithmRun = (algorithm, raster, params, edge) =>
  algorithm.cpu(raster, params, edge);

/**
 * Runs a version 2 stack: every enabled filter in order on the WHOLE raster (pixels outside the
 * selection included, so a neighbourhood filter reads them), each through `run`, then the selection
 * once, by `replaceByCoverage`. Returns new pixels; `original` is not touched. The stack must come
 * from `readStoredFilterStack` or `normalizeFilterStackV2`. `run` has no default (PEWORK-1027 review):
 * a caller says which backend it means, so nothing reaches the CPU reference by leaving it out.
 */
export function applyFilterStackV2(
  original: Uint8ClampedArray,
  width: number,
  height: number,
  stack: FilterStackV2,
  mask: Uint8Array | null,
  run: FilterAlgorithmRun
): Uint8ClampedArray {
  const current = runFilterStack(original, width, height, stack, run);
  if (current === original) return original.slice();
  return mask ? replaceByCoverage(original, current, mask) : current;
}

/**
 * `applyFilterStackV2` written into `pixels`, for a caller that owns them alone, as the filter processor owns its
 * readback. The selection's blend then needs no second whole raster. The bytes and refusals are the same, and nothing
 * is written before every filter has run.
 *
 * With a `region`, `mask` holds the selection's coverage of that rectangle of the raster only, row by row: a pixel
 * outside it is not selected and keeps its bytes (PEWORK-2070). The filters still read and compute the whole raster.
 */
export function applyFilterStackV2InPlace(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  stack: FilterStackV2,
  mask: Uint8Array | null,
  run: FilterAlgorithmRun,
  region?: Pos
): void {
  const current = runFilterStack(pixels, width, height, stack, run);
  if (current === pixels) return;
  if (!mask) {
    pixels.set(current);
    return;
  }
  // Writing where another of the arrays still has to read would blend bytes that were already replaced.
  if (region) {
    const filtered = current.buffer === pixels.buffer ? current.slice() : current;
    const coverage = mask.buffer === pixels.buffer ? mask.slice() : mask;
    blendRegionByCoverage(pixels, filtered, coverage, width, height, region);
    return;
  }
  if (current.buffer === pixels.buffer || mask.buffer === pixels.buffer) {
    pixels.set(replaceByCoverage(pixels, current, mask));
    return;
  }
  assertCoverageSizes(pixels, current, mask);
  blendByCoverage(pixels, pixels, current, mask);
}

/** `blendByCoverage` into one rectangle of a `width` by `height` raster, `mask` holding that rectangle row by row. */
function blendRegionByCoverage(
  pixels: Uint8ClampedArray,
  filtered: Uint8ClampedArray,
  mask: Uint8Array,
  width: number,
  height: number,
  region: Pos
): void {
  const { x, y, width: columns, height: rows } = region;
  const inside =
    [x, y, columns, rows].every((value) => Number.isInteger(value) && value >= 0) &&
    x + columns <= width &&
    y + rows <= height;
  if (
    !inside ||
    pixels.length !== width * height * 4 ||
    filtered.length !== pixels.length ||
    mask.length !== columns * rows
  ) {
    throw new RangeError('The original, filtered and mask sizes do not match.');
  }
  for (let row = 0; row < rows; row++) {
    const start = ((y + row) * width + x) * 4;
    const line = pixels.subarray(start, start + columns * 4);
    const source = filtered.subarray(start, start + columns * 4);
    blendByCoverage(line, line, source, mask.subarray(row * columns, (row + 1) * columns));
  }
}

/** Every enabled filter in order on the whole raster; `original` itself when none ran. */
function runFilterStack(
  original: Uint8ClampedArray,
  width: number,
  height: number,
  stack: FilterStackV2,
  run: FilterAlgorithmRun
): Uint8ClampedArray {
  if (!Number.isInteger(width) || !Number.isInteger(height) || original.length !== width * height * 4) {
    throw new RangeError('The raster size does not match its pixels.');
  }
  let current = original;
  stack.filters.forEach((entry, index) => {
    if (!entry.enabled) return;
    const algorithm = getFilterDefinition(entry.type).algorithms[entry.algo];
    if (!algorithm) {
      throw new FilterContractError('unknown-algo', `"${entry.type}" has no algo ${entry.algo}.`, {
        index,
        id: entry.id,
      });
    }
    current = run(algorithm, { width, height, data: current }, entry.params, stack.edge);
  });
  return current;
}

/** `applyFilterStackV2` on the CPU reference alone. */
export const applyFilterStackV2Cpu = (
  original: Uint8ClampedArray,
  width: number,
  height: number,
  stack: FilterStackV2,
  mask: Uint8Array | null
): Uint8ClampedArray => applyFilterStackV2(original, width, height, stack, mask, runFilterCpu);

/**
 * Whether applying `stack` would leave every pixel as it is: each enabled filter's parameters are
 * its identity (`FilterDefinition.isIdentity`), or none is enabled. Coverage of an unchanged raster
 * is the raster, so the selection does not matter. Apply records nothing for such a stack.
 */
export function isIdentityFilterStack(stack: FilterStackV2): boolean {
  return stack.filters.every(
    (entry) => !entry.enabled || getFilterDefinition(entry.type).isIdentity?.(entry.params) === true
  );
}
