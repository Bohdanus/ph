/**
 * Resume state for the live Smudge preview (PEWORK-1403).
 *
 * Every pointer move renders the whole stroke so far. The dabs before the last spline segment come out
 * the same on every later move, so this keeps the engine state after them and runs only the rest.
 *
 * WHY THE RESULT IS THE FULL REPLAY'S, BYTE FOR BYTE. The dab list always comes from ALL the points, as
 * in a full replay; nothing is appended to an earlier preview. The state after `k` dabs is a function
 * of the arguments, the pickup pixels, the layer pixels and those `k` dabs, and each is compared with the
 * current move before the state is used:
 * - the consumed dabs by exact `x`, `y` and `step`. Being "before the last segment" is not enough: past
 *   the planner's `maxDabs` the step follows the total length, so an append moves the earliest dabs too;
 * - the layer by the bytes under the stroke's region, so a raster edited in place is noticed;
 * - the Sample All Layers composite by identity (it is composed once per committed document and never
 *   edited), and every argument except the points by value.
 * Any difference starts again from dab 0. The state holds linear floats, never the quantized preview, and
 * the engine's arithmetic does not depend on the raster window (`FloatRaster.x`), so the window can grow.
 *
 * The session belongs to one gesture surface. It is only ever a preview: a commit and every replay render
 * the stroke from the source. `render` answers `unsupported` when it cannot help, and the caller then
 * runs the ordinary full render.
 */

import type { Size } from '../contexts/general-types.ts';
import {
  advanceSmudgeDabs,
  copySmudgeCarry,
  createSmudgeCarry,
  resolveSmudgeRun,
  smudgeCarryBytes,
  unionDirty,
  type DirtyRect,
  type FloatRaster,
  type SmudgeCarry,
  type SmudgeRun,
} from '../util/smudge-engine.ts';
import { decodeSrgb8ToLinearPremul, encodeLinearPremulToSrgb8Pixel } from '../util/smudge-linear-color.ts';
import type { Dab } from '../util/smudge-spline.ts';
import type { DocumentSample } from './documentSample.ts';
import {
  smudgeEngineParams,
  type PixelRect,
  type SmudgePickupPlan,
  type SmudgePickupToolArgs,
} from './smudgePickup.ts';

/**
 * The most bytes a session may have allocated at any moment, scratch and read-backs included. It is checked
 * BEFORE each allocation; a stroke that would pass it keeps nothing and previews by full render. A stroke over a
 * whole 3840 x 2160 canvas holds 324 MiB (41 bytes a pixel), or 340 with the largest brush, so it still fits.
 * This is a count of live buffers: one that was just dropped stays in the process until the collector runs.
 */
export const SMUDGE_PREVIEW_MAX_BYTES = 384 * 1024 * 1024;

/** Bytes per window pixel of `source`, `encoded`, `raster`, `pickup` and `touched`, in the order `growCapacity` moves them. */
const PLANE_BYTES = [4, 4, 16, 16, 1] as const;
const STATE_BYTES = PLANE_BYTES.reduce((sum, bytes) => sum + bytes, 0);
/** `snapshotBox` copies `raster`, `encoded` and `touched`. */
const SNAPSHOT_BYTES = 16 + 4 + 1;
/** `readLayer` and `sample.read` each build a canvas and read it back. */
const READ_BYTES = 4 + 4;
/** One kept dab: an object with three boxed numbers. */
const DAB_BYTES = 96;

/** A session nobody has rendered with for this long drops its state; the next move rebuilds it. */
export const SMUDGE_PREVIEW_IDLE_MS = 5_000;

/** Spare pixels on a side that has to grow, so that a moving stroke does not reallocate on every move. */
const GROWTH_PAD_MIN = 128;

export type SmudgePreviewJob = {
  /** The layer bytes of `plan.region`. On success the finished stroke is written here. */
  pixels: Uint8ClampedArray;
  plan: SmudgePickupPlan;
  args: SmudgePickupToolArgs;
  /** Whole-pixel size of the layer raster. */
  size: Size;
  /** The layer-local pixels the stroke may write, inclusive. A region never crosses it. */
  window: DirtyRect;
  /** The layer bytes of any other rectangle inside `window`, or `null` without a read-back. */
  readLayer: (rect: PixelRect) => Uint8ClampedArray | null;
  /** Sample All Layers: the composite picked up from, and its bytes under a rectangle. */
  sample?: { source: DocumentSample; read: (rect: PixelRect) => Uint8ClampedArray | null };
};

export type SmudgePreviewStats = {
  /** Engine dabs run since the session was created. */
  dabsRun: number;
  /** Renders that continued from kept state. */
  resumed: number;
  /** Renders that started from dab 0. */
  rebuilt: number;
  /** What is held now. */
  residentBytes: number;
  /** The most that was allocated at once since the session was created. */
  peakBytes: number;
};

export type SmudgePreviewSession = {
  /** The raster-relative bounds written (`null`: the stroke changed nothing), or `unsupported`. */
  render: (job: SmudgePreviewJob) => { dirty: DirtyRect | null } | 'unsupported';
  release: () => void;
  stats: () => SmudgePreviewStats;
};

/** Everything but the points, dabs and pixels that a render depends on. `JSON` alone would read NaN as null. */
const keyOf = ({ args, size, window }: SmudgePreviewJob): string =>
  JSON.stringify([{ ...args, points: null }, size.width, size.height, window], (_name, value: unknown) =>
    typeof value === 'number' && !Number.isFinite(value) ? String(value) : value
  );

type State = {
  key: string;
  sample: DocumentSample | undefined;
  run: SmudgeRun;
  /** The allocated window. Only `loaded` holds pixels. */
  capacity: PixelRect;
  loaded: PixelRect;
  /** Layer bytes the state was computed from. */
  source: Uint8ClampedArray;
  /** `source` with the pixels the consumed dabs wrote replaced. */
  encoded: Uint8ClampedArray;
  /** Unquantized layer after the consumed dabs. */
  raster: Float32Array;
  pickup: Float32Array;
  touched: Uint8Array;
  carry: SmudgeCarry;
  tailCarry: SmudgeCarry;
  consumed: Dab[];
  dirty: DirtyRect | null;
};

/** Bytes a render needs beside the planes: `fixed` always, `tail` while the end of the stroke runs. */
type Needs = Readonly<{ fixed: number; tail: number }>;

const rectOf = (left: number, top: number, right: number, bottom: number): PixelRect => ({
  x: left,
  y: top,
  width: right - left + 1,
  height: bottom - top + 1,
});

const contains = (outer: PixelRect, inner: PixelRect): boolean =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width &&
  inner.y + inner.height <= outer.y + outer.height;

const sameRect = (a: PixelRect, b: PixelRect): boolean => contains(a, b) && contains(b, a);

const union = (a: PixelRect, b: PixelRect): PixelRect =>
  rectOf(
    Math.min(a.x, b.x),
    Math.min(a.y, b.y),
    Math.max(a.x + a.width, b.x + b.width) - 1,
    Math.max(a.y + a.height, b.y + b.height) - 1
  );

const areaOf = ({ width, height }: PixelRect): number => width * height;

/** `rect` with room on each side where it outgrew `previous`, inside `window`. */
const paddedCapacity = (rect: PixelRect, previous: PixelRect | null, window: DirtyRect): PixelRect => {
  const padX = Math.max(GROWTH_PAD_MIN, rect.width >> 2);
  const padY = Math.max(GROWTH_PAD_MIN, rect.height >> 2);
  const right = rect.x + rect.width - 1;
  const bottom = rect.y + rect.height - 1;
  const grows = (needed: boolean, pad: number): number => (needed ? pad : 0);
  const padded = rectOf(
    Math.max(window.left, rect.x - grows(!previous || rect.x < previous.x, padX)),
    Math.max(window.top, rect.y - grows(!previous || rect.y < previous.y, padY)),
    Math.min(window.right, right + grows(!previous || right >= previous.x + previous.width, padX)),
    Math.min(window.bottom, bottom + grows(!previous || bottom >= previous.y + previous.height, padY))
  );
  // Never smaller than what is already allocated: the arrays are copied into the new window.
  return previous ? union(padded, previous) : padded;
};

/** Most plane bytes alive at once while `growCapacity` moves the planes from `from` pixels to `to`, one at a time. */
const growthPeak = (from: number, to: number): number => {
  let live = from * STATE_BYTES;
  let peak = live;
  for (const bytes of PLANE_BYTES) {
    live += to * bytes;
    peak = Math.max(peak, live);
    live -= from * bytes;
  }
  return peak;
};

const words = (bytes: Uint8ClampedArray): Uint32Array => {
  const aligned = bytes.byteOffset % 4 === 0 ? bytes : bytes.slice();
  return new Uint32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength >> 2);
};

/** Whether the bytes read now for `region` are the ones the state was computed from, wherever it has any. */
const sourceUnchanged = (state: State, pixels: Uint8ClampedArray, region: PixelRect): boolean => {
  const { loaded, capacity } = state;
  const left = Math.max(region.x, loaded.x);
  const top = Math.max(region.y, loaded.y);
  const right = Math.min(region.x + region.width, loaded.x + loaded.width);
  const bottom = Math.min(region.y + region.height, loaded.y + loaded.height);
  const now = words(pixels);
  const kept = words(state.source);
  for (let y = top; y < bottom; y++) {
    let a = (y - region.y) * region.width + left - region.x;
    let b = (y - capacity.y) * capacity.width + left - capacity.x;
    for (let x = left; x < right; x++) if (now[a++] !== kept[b++]) return false;
  }
  return true;
};

const consumedIsPrefix = (consumed: readonly Dab[], dabs: readonly Dab[]): boolean => {
  if (consumed.length > dabs.length) return false;
  for (let index = 0; index < consumed.length; index++) {
    const a = consumed[index];
    const b = dabs[index];
    if (a.x !== b.x || a.y !== b.y || a.step !== b.step) return false;
  }
  return true;
};

/** Move the arrays to a larger window, one at a time so that only one is ever held twice. */
const growCapacity = (state: State, capacity: PixelRect): void => {
  const { loaded, capacity: old } = state;
  const area = capacity.width * capacity.height;
  const move = <T extends Uint8Array | Uint8ClampedArray | Float32Array>(from: T, to: T, channels: number): T => {
    for (let y = loaded.y; y < loaded.y + loaded.height; y++) {
      const start = ((y - old.y) * old.width + loaded.x - old.x) * channels;
      to.set(
        from.subarray(start, start + loaded.width * channels),
        ((y - capacity.y) * capacity.width + loaded.x - capacity.x) * channels
      );
    }
    return to;
  };
  state.source = move(state.source, new Uint8ClampedArray(area * 4), 4);
  state.encoded = move(state.encoded, new Uint8ClampedArray(area * 4), 4);
  state.raster = move(state.raster, new Float32Array(area * 4), 4);
  state.pickup = move(state.pickup, new Float32Array(area * 4), 4);
  state.touched = move(state.touched, new Uint8Array(area), 1);
  if (state.dirty) {
    const dx = old.x - capacity.x;
    const dy = old.y - capacity.y;
    const { left, top, right, bottom } = state.dirty;
    state.dirty = { left: left + dx, top: top + dy, right: right + dx, bottom: bottom + dy };
  }
  state.capacity = capacity;
};

/** Fill the part of `rect` that is not loaded yet from `layer` and `picked`, the bytes of `rect`. */
const loadPixels = (
  state: State,
  rect: PixelRect,
  layer: Uint8ClampedArray,
  picked: Uint8ClampedArray | null,
  loaded: PixelRect | null
): void => {
  const { capacity } = state;
  const span = (y: number, from: number, to: number): void => {
    if (to <= from) return;
    const input = ((y - rect.y) * rect.width + from - rect.x) * 4;
    const output = ((y - capacity.y) * capacity.width + from - capacity.x) * 4;
    const count = to - from;
    const bytes = layer.subarray(input, input + count * 4);
    state.source.set(bytes, output);
    state.encoded.set(bytes, output);
    const raster = state.raster.subarray(output, output + count * 4);
    decodeSrgb8ToLinearPremul(bytes, raster, count);
    // On the current layer the pickup starts equal to the raster: copy it now, before any dab writes either.
    if (picked)
      decodeSrgb8ToLinearPremul(
        picked.subarray(input, input + count * 4),
        state.pickup.subarray(output, output + count * 4),
        count
      );
    else state.pickup.set(raster, output);
  };
  const right = rect.x + rect.width;
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    if (!loaded || y < loaded.y || y >= loaded.y + loaded.height) span(y, rect.x, right);
    else {
      span(y, rect.x, loaded.x);
      span(y, loaded.x + loaded.width, right);
    }
  }
  state.loaded = rect;
};

/** Every raster pixel `dabs[start..]` can write, relative to `capacity`, or `null` when they all miss it. */
const depositBounds = (dabs: readonly Dab[], start: number, radius: number, capacity: PixelRect): DirtyRect | null => {
  let box: DirtyRect | null = null;
  for (let index = start; index < dabs.length; index++) {
    const { x, y } = dabs[index];
    const left = Math.max(0, Math.ceil(x - radius) - capacity.x);
    const top = Math.max(0, Math.ceil(y - radius) - capacity.y);
    const right = Math.min(capacity.width - 1, Math.floor(x + radius) - capacity.x);
    const bottom = Math.min(capacity.height - 1, Math.floor(y + radius) - capacity.y);
    if (left <= right && top <= bottom) box = unionDirty(box, { left, top, right, bottom });
  }
  return box;
};

/** Copy what the state holds under `box` and return the function that puts it back. */
const snapshotBox = (state: State, box: DirtyRect): (() => void) => {
  const stride = state.capacity.width;
  const width = box.right - box.left + 1;
  const height = box.bottom - box.top + 1;
  const raster = new Float32Array(width * height * 4);
  const encoded = new Uint8ClampedArray(width * height * 4);
  const touched = new Uint8Array(width * height);
  for (let row = 0; row < height; row++) {
    const from = (box.top + row) * stride + box.left;
    raster.set(state.raster.subarray(from * 4, (from + width) * 4), row * width * 4);
    encoded.set(state.encoded.subarray(from * 4, (from + width) * 4), row * width * 4);
    touched.set(state.touched.subarray(from, from + width), row * width);
  }
  return () => {
    for (let row = 0; row < height; row++) {
      const to = (box.top + row) * stride + box.left;
      state.raster.set(raster.subarray(row * width * 4, (row + 1) * width * 4), to * 4);
      state.encoded.set(encoded.subarray(row * width * 4, (row + 1) * width * 4), to * 4);
      state.touched.set(touched.subarray(row * width, (row + 1) * width), to);
    }
  };
};

const encodeTouched = (state: State, box: DirtyRect | null): void => {
  if (!box) return;
  for (let y = box.top; y <= box.bottom; y++) {
    for (let x = box.left; x <= box.right; x++) {
      const pixel = y * state.capacity.width + x;
      if (state.touched[pixel] !== 0) {
        encodeLinearPremulToSrgb8Pixel(state.raster, pixel * 4, state.encoded, pixel * 4);
      }
    }
  }
};

export const createSmudgePreviewSession = (maxBytes = SMUDGE_PREVIEW_MAX_BYTES): SmudgePreviewSession => {
  let state: State | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let dabsRun = 0;
  let resumed = 0;
  let rebuilt = 0;
  let peakBytes = 0;

  /** Whether every one of these totals is within the limit; only then is anything allocated for them. */
  const admit = (...totals: number[]): boolean => {
    const most = Math.max(...totals);
    if (!(most <= maxBytes)) return false;
    peakBytes = Math.max(peakBytes, most);
    return true;
  };

  const release = (): void => {
    state = null;
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = null;
  };

  /** A state holding the pixels of `plan.region` and no dabs yet. */
  const build = (job: SmudgePreviewJob, key: string, run: SmudgeRun, needs: Needs): State | null => {
    const { plan, window, pixels, sample } = job;
    const reads = sample ? areaOf(plan.region) * READ_BYTES : 0;
    const capacity = [paddedCapacity(plan.region, null, window), plan.region].find((rect) =>
      admit(areaOf(rect) * STATE_BYTES + needs.fixed + Math.max(reads, needs.tail))
    );
    if (!capacity) return null;
    const picked = sample ? sample.read(plan.region) : null;
    if (sample && !picked) return null;
    const area = areaOf(capacity);
    const next: State = {
      key,
      sample: sample?.source,
      run,
      capacity,
      loaded: plan.region,
      source: new Uint8ClampedArray(area * 4),
      encoded: new Uint8ClampedArray(area * 4),
      raster: new Float32Array(area * 4),
      pickup: new Float32Array(area * 4),
      touched: new Uint8Array(area),
      carry: createSmudgeCarry(run),
      tailCarry: createSmudgeCarry(run),
      consumed: [],
      dirty: null,
    };
    loadPixels(next, plan.region, pixels, picked, null);
    return next;
  };

  /** Extend the loaded pixels to cover `plan.region`. False when they cannot be read or would not fit. */
  const extend = (current: State, job: SmudgePreviewJob, needs: Needs): boolean => {
    const { region } = job.plan;
    const held = areaOf(current.capacity);
    if (contains(current.loaded, region)) return admit(held * STATE_BYTES + needs.fixed + needs.tail);
    const rect = union(current.loaded, region);
    const readsLayer = !sameRect(rect, region);
    const reads = areaOf(rect) * READ_BYTES * (Number(readsLayer) + Number(job.sample !== undefined));
    const choices = contains(current.capacity, rect)
      ? [current.capacity]
      : [paddedCapacity(rect, current.capacity, job.window), rect];
    const capacity = choices.find((next) => {
      const planes = next === current.capacity ? held * STATE_BYTES : growthPeak(held, areaOf(next));
      return admit(planes + needs.fixed + reads, areaOf(next) * STATE_BYTES + needs.fixed + needs.tail);
    });
    if (!capacity) return false;
    const layer = readsLayer ? job.readLayer(rect) : job.pixels;
    const picked = job.sample ? job.sample.read(rect) : null;
    if (!layer || (job.sample && !picked)) return false;
    if (capacity !== current.capacity) growCapacity(current, capacity);
    loadPixels(current, rect, layer, picked, current.loaded);
    return true;
  };

  const advance = (current: State, dabs: readonly Dab[], start: number, end: number, carry: SmudgeCarry) => {
    const { capacity } = current;
    const raster: FloatRaster = {
      width: capacity.width,
      height: capacity.height,
      data: current.raster,
      x: capacity.x,
      y: capacity.y,
    };
    dabsRun += end - start;
    const dirty = advanceSmudgeDabs(raster, dabs, start, end, current.run, carry, {
      pickupData: current.pickup,
      touched: current.touched,
    });
    encodeTouched(current, dirty);
    return dirty;
  };

  const renderOrThrow = (job: SmudgePreviewJob): { dirty: DirtyRect | null } | 'unsupported' => {
    const { plan, pixels, sample } = job;
    const { dabs, region } = plan;
    const key = keyOf(job);
    const run = resolveSmudgeRun(smudgeEngineParams(plan, job.args));
    if (!run) return 'unsupported';
    const planned = Math.min(plan.stableDabCount ?? 0, dabs.length);
    const tailBox = depositBounds(dabs, planned, run.diameter / 2, region);
    const needs: Needs = {
      fixed: 4 * smudgeCarryBytes(run) + dabs.length * DAB_BYTES,
      tail: tailBox ? (tailBox.right - tailBox.left + 1) * (tailBox.bottom - tailBox.top + 1) * SNAPSHOT_BYTES : 0,
    };

    if (
      state &&
      (state.key !== key ||
        state.sample?.bitmap !== sample?.source.bitmap ||
        state.sample?.x !== sample?.source.x ||
        state.sample?.y !== sample?.source.y ||
        !consumedIsPrefix(state.consumed, dabs) ||
        !sourceUnchanged(state, pixels, region) ||
        !extend(state, job, needs))
    ) {
      state = null;
    }
    if (state) resumed += 1;
    else {
      state = build(job, key, run, needs);
      if (!state) return 'unsupported';
      rebuilt += 1;
    }

    const current = state;
    const { capacity, consumed } = current;
    const stable = Math.max(consumed.length, planned);
    current.dirty = unionDirty(current.dirty, advance(current, dabs, consumed.length, stable, current.carry));
    for (let index = consumed.length; index < stable; index++) consumed.push(dabs[index]);

    // The rest may move with the next point: run it over a copy of what it writes, then put that back.
    const box = depositBounds(dabs, stable, current.run.diameter / 2, capacity);
    const restore = box ? snapshotBox(current, box) : null;
    copySmudgeCarry(current.carry, current.tailCarry);
    const tail = stable < dabs.length ? advance(current, dabs, stable, dabs.length, current.tailCarry) : null;
    const dirty = unionDirty(current.dirty, tail);

    const offsetX = capacity.x - region.x;
    const offsetY = capacity.y - region.y;
    if (dirty) {
      for (let row = 0; row < region.height; row++) {
        const from = ((row - offsetY) * capacity.width - offsetX) * 4;
        pixels.set(current.encoded.subarray(from, from + region.width * 4), row * region.width * 4);
      }
    }
    restore?.();

    return {
      dirty: dirty && {
        left: dirty.left + offsetX,
        top: dirty.top + offsetY,
        right: dirty.right + offsetX,
        bottom: dirty.bottom + offsetY,
      },
    };
  };

  const render = (job: SmudgePreviewJob): { dirty: DirtyRect | null } | 'unsupported' => {
    const { region, stableDabCount = 0 } = job.plan;
    if (
      job.args.preserveTexture === true ||
      // Nothing is stable (the planner widened the spacing): keeping state would only cost memory.
      stableDabCount === 0 ||
      job.pixels.length !== region.width * region.height * 4
    ) {
      release();
      return 'unsupported';
    }

    try {
      const result = renderOrThrow(job);
      if (result === 'unsupported') release();
      else {
        if (idleTimer !== null) clearTimeout(idleTimer);
        idleTimer = setTimeout(release, SMUDGE_PREVIEW_IDLE_MS);
      }
      return result;
    } catch {
      // Most likely an allocation. The state may be half advanced, and `pixels` is only written once
      // everything else has succeeded, so the full render can still take over from here.
      release();
      return 'unsupported';
    }
  };

  const stats = (): SmudgePreviewStats => ({
    dabsRun,
    resumed,
    rebuilt,
    residentBytes: state
      ? state.source.byteLength +
        state.encoded.byteLength +
        state.raster.byteLength +
        state.pickup.byteLength +
        state.touched.byteLength +
        4 * smudgeCarryBytes(state.run) +
        state.consumed.length * DAB_BYTES
      : 0,
    peakBytes,
  });

  return { render, release, stats };
};
