import { SET_DOCUMENT_FRAME_ACTION, SET_DOCUMENT_RESOLUTION_ACTION } from '../util/constants.ts';
import type { HistoryItem } from './history-types.ts';

/**
 * The resolution of a document, in pixels per inch (ppi), or null when nobody has set one.
 *
 * It belongs to the document, never to a layer, and it changes no pixel: it only says how large the
 * image is meant to be, `pixels / ppi` inches. It is not a printer's dots per inch, which counts ink
 * dots, belongs to a device and does not exist in this app.
 *
 * Null is the state of every document from before this value existed and of every file that names no
 * usable resolution. Such a document is saved without one. Only the display assumes a value for it,
 * `ASSUMED_PPI`, and that value is stored only when the user makes a choice that depends on it.
 */
export type DocumentResolution = number | null;

/** What physical sizes are shown with when the document has no resolution. Never stored by itself. */
export const ASSUMED_PPI = 72;

/** This app's own limits. The upper one is the largest whole value a PSD can hold (signed 16.16). */
export const MIN_PPI = 1;
export const MAX_PPI = 32767;

/** PSD keeps the value in 1/65536 steps, and so does the app, so that a saved document reopens equal. */
const PSD_STEPS = 65536;

/**
 * `value` as a resolution, or null for anything that is not one: another type, NaN, infinity, zero,
 * negative, or outside the limits. Every resolution enters the app through here, so file metadata
 * cannot bring in a value the rest of the code would have to guard against.
 */
export function toDocumentResolution(value: unknown): DocumentResolution {
  if (typeof value !== 'number' || !(value >= MIN_PPI && value <= MAX_PPI)) return null;
  return Math.round(value * PSD_STEPS) / PSD_STEPS;
}

/**
 * Axes one PNG unit apart (a pixel per metre, 0.0254 ppi) still agree. When only one of them reads
 * back as a whole ppi, the half unit it moves by widens the gap to at most 0.0381.
 */
const AXIS_TOLERANCE_PPI = 0.04;

/**
 * The one resolution of a file that names one for each axis. Files that disagree with themselves by
 * more than rounding describe pixels that are not square, which one number cannot say: null.
 */
export function squareResolution(horizontal: unknown, vertical: unknown): DocumentResolution {
  const x = toDocumentResolution(horizontal);
  const y = toDocumentResolution(vertical);
  return x !== null && y !== null && Math.abs(x - y) <= AXIS_TOLERANCE_PPI ? x : null;
}

/** A change of the document's resolution, as history records it. */
export type ResolutionChange = Readonly<{ previous: DocumentResolution; next: number }>;

const isStored = (value: unknown): value is number =>
  typeof value === 'number' && toDocumentResolution(value) === value;

export function isResolutionChange(value: unknown): value is ResolutionChange {
  if (!value || typeof value !== 'object') return false;
  const { previous, next } = value as Partial<ResolutionChange>;
  return isStored(next) && (previous === null || isStored(previous));
}

/** The resolution change `args` of a history entry carry, if any. It is not checked. */
export function recordedResolutionChange(args: unknown): unknown {
  return args && typeof args === 'object' ? (args as { resolution?: unknown }).resolution : undefined;
}

/**
 * The resolution before the first entry. Only history changes it, so it is what the first entry that
 * changes it, switched off or not, recorded as `previous`. Without such an entry it is `current`.
 */
export function resolutionBaseline(history: readonly HistoryItem[], current: DocumentResolution): DocumentResolution {
  for (const item of history) {
    // Only the two document actions carry the field; a tool may use the same name for something else.
    if (item?.actionName !== SET_DOCUMENT_FRAME_ACTION && item?.actionName !== SET_DOCUMENT_RESOLUTION_ACTION) continue;
    const change = recordedResolutionChange(item.args);
    if (isResolutionChange(change)) return change.previous;
  }
  return current;
}

export const CM_PER_INCH = 2.54;
