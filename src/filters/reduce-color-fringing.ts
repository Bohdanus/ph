/**
 * Colour fringe reduction as a registry-ready filter function (PEWORK-272).
 *
 * Straight-alpha RGBA8 in, a new `Uint8ClampedArray` out, the input never modified, the alpha byte of
 * every pixel kept. It removes purple and green fringes at high-contrast edges by replacing a fringe
 * pixel's chroma with that of its clean neighbours at the same lightness; see `util/defringe.ts` for
 * the method, its gates and its deliberate deviations from the spec text. This file only maps the
 * four stored integer parameters onto it and refuses anything outside them.
 *
 * NOT an Adobe command. `Layer > Matting > Defringe` fixes the border of a selection, which is a
 * different feature, and the nearest Photoshop controls are Lens Correction's "Fix Red/Cyan Fringe" and
 * "Fix Blue/Yellow Fringe". The name and menu placement are provisional and an owner decision.
 *
 * Deterministic by construction: the maths is `util/defringe.ts` on `deterministic-math.ts` (`+ - * /`
 * only), plus `amount / 100`, one division of an integer, correctly rounded by IEEE, so it gives the same
 * bytes on every engine. Under ADR 0011 D9 it is the QUALITY ORACLE only and is never stored: the shipped
 * filter is the integer GPU design whose byte oracle is `defringe-int.ts`, and the quality contract
 * measures that against this version (see `docs/implementation/ph-defringe-filter.md`).
 */

import { defringeRgba8, DEFRINGE_AXIAL_RADIUS_MAX, DEFRINGE_PROPAGATION_RADIUS_MAX } from '../util/defringe.ts';

export type FringeImage = Readonly<{ width: number; height: number; data: Uint8ClampedArray }>;

export type ReduceColorFringingParams = Readonly<{
  /** Integer percent 0..100: strength of the purple lobe. */
  purpleAmount: number;
  /** Integer percent 0..100: strength of the green lobe. */
  greenAmount: number;
  /** Whole pixels 0..3 the edge gate is widened by, enough for a fringe that wide. */
  fringeWidth: number;
  /** Whole pixels 1..8 of neighbourhood the clean colour is taken from. */
  reach: number;
}>;

export const FRINGE_MAX_AMOUNT = 100;
export const FRINGE_MAX_WIDTH = DEFRINGE_AXIAL_RADIUS_MAX;
export const FRINGE_MIN_REACH = 1;
export const FRINGE_MAX_REACH = DEFRINGE_PROPAGATION_RADIUS_MAX;
/** Pixels of context the result at a pixel depends on: the window and Sobel stages plus the widening. */
export const fringeHalo = (params: Pick<ReduceColorFringingParams, 'fringeWidth' | 'reach'>): number =>
  params.reach + Math.max(3, params.fringeWidth + 1);

const checkInteger = (name: string, value: number, min: number, max: number): void => {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer in ${min}..${max}, got ${value}`);
  }
};

export function reduceColorFringing(
  raster: FringeImage,
  params: ReduceColorFringingParams,
  edge: string = 'clamp'
): Uint8ClampedArray {
  if (edge !== 'clamp') throw new RangeError(`edge mode "${edge}" is not supported; only "clamp" exists`);
  checkInteger('purpleAmount', params.purpleAmount, 0, FRINGE_MAX_AMOUNT);
  checkInteger('greenAmount', params.greenAmount, 0, FRINGE_MAX_AMOUNT);
  checkInteger('fringeWidth', params.fringeWidth, 0, FRINGE_MAX_WIDTH);
  checkInteger('reach', params.reach, FRINGE_MIN_REACH, FRINGE_MAX_REACH);
  return defringeRgba8(raster, {
    purpleAmount: params.purpleAmount / 100,
    greenAmount: params.greenAmount / 100,
    axialRadius: params.fringeWidth,
    propagationRadius: params.reach,
  });
}
