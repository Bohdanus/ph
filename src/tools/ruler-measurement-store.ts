import { useSyncExternalStore } from 'react';

import type { DocumentFrame } from '../contexts/document-frame.ts';
import type { RulerMeasurement } from './ruler.ts';

/**
 * The measuring line, shared between the canvas gesture and the options bar.
 *
 * The Ruler is the first tool in this app whose *options bar* is a function of a *gesture in
 * progress* rather than of a setting: Adobe puts X, Y, W, H, A, D1 and D2 in the bar, so
 * `RulerToolArea` produces numbers and `Ruler` displays them, and they are not in a parent-child
 * relationship. `RulerToolArea` lives under the canvas and `Ruler` under the options strip.
 *
 * It is a module store rather than app-store state on purpose, and the reason is the same one
 * `PIXEL_FREE_TOOLS` gives for the tool having no processor: a measurement is not part of the
 * document. Nothing here is history, nothing here is durable, nothing here can be exported, and a
 * measurement that reached `StoreContext` would be a field that undo has no opinion about and that
 * the document-replacement paths would each have to decide about. The `useSyncExternalStore` shape
 * is the one `src/components/SidebarLeft/toolbar-fit-store.ts` already uses, so a second reader of
 * this pattern will recognise it.
 *
 * **Scope of the value.** It outlives the tool area's mount, because Adobe's own sentence is
 * "If your document has an existing measuring line, selecting the Ruler tool causes it to be
 * displayed" — a line that vanished on every tool switch could never satisfy that. It is dropped
 * when the DOCUMENT or its FRAME changes instead: another document id (File New and Open make a new
 * one, so a same-size document is still a different document) or another frame x, y, width or
 * height (a crop, a canvas resize, an origin that has moved). See `syncRulerFrame`.
 */
const NO_MEASUREMENT: RulerMeasurement | null = null;

let current: RulerMeasurement | null = NO_MEASUREMENT;
let frameKey = '';
let listeners: readonly (() => void)[] = [];

const emit = () => {
  for (const listener of listeners) listener();
};

/**
 * Publishes the line. The object is stored by reference, so a caller that mutates the measurement
 * it just published would mutate the snapshot every subscriber is holding; nothing here mutates,
 * and `measureRuler` only reads.
 */
export const setRulerMeasurement = (measurement: RulerMeasurement | null): void => {
  if (current === measurement) return;
  current = measurement;
  emit();
};

/** Adobe's `Clear` in the tool options bar: "To remove the line", click Clear. */
export const clearRulerMeasurement = (): void => setRulerMeasurement(null);

/** Which document, and which frame of it, a measuring line was drawn on. */
export type RulerFrameIdentity = Readonly<{ documentId: string }> & DocumentFrame;

/**
 * Drops a line that belongs to a document or a frame that is no longer the one on screen.
 *
 * Called from the tool area with the current identity whenever it changes. The line is kept only
 * while the document id, the frame origin (x, y) and the frame size are all unchanged: a same-size
 * File New or Open has another id, a crop or origin shift moves x or y, a resize changes the size.
 * The sync runs only while the tool area is mounted, so the id is also what stops a line drawn on
 * one document being shown on a different, same-sized one after the tool was hidden in between;
 * the same document coming back keeps its own line. An unchanged identity is the overwhelmingly
 * common case, so the comparison is a string compare and the subscribers are not woken.
 */
export const syncRulerFrame = (frame: RulerFrameIdentity): void => {
  const key = JSON.stringify([frame.documentId, frame.x, frame.y, frame.width, frame.height]);
  if (key === frameKey) return;
  frameKey = key;
  if (current === NO_MEASUREMENT) return;
  current = NO_MEASUREMENT;
  emit();
};

/** Test seam: the whole module state, so a test can start from a known line. */
export const resetRulerMeasurementForTest = (): void => {
  current = NO_MEASUREMENT;
  frameKey = '';
  listeners = [];
};

const subscribe = (onStoreChange: () => void): (() => void) => {
  listeners = [...listeners, onStoreChange];
  return () => {
    listeners = listeners.filter((listener) => listener !== onStoreChange);
  };
};

const getSnapshot = (): RulerMeasurement | null => current;

export const useRulerMeasurement = (): RulerMeasurement | null =>
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
