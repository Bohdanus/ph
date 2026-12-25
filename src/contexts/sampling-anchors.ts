import { isEqual } from 'lodash-es';
import { lastSavedSettings } from '../tools/settings.ts';
import { SET_DOCUMENT_FRAME_ACTION } from '../util/constants.ts';
import type { Point } from './general-types.ts';
import type { HistoryItem } from './history-types.ts';
import type { ToolArgs } from './tool-types.ts';

/** The tools that keep an Alt/Option-clicked source and the offset Aligned fixed from it. */
const SAMPLING_TOOLS = ['clone-stamp', 'healing-brush'] as const;

type SamplingTool = (typeof SAMPLING_TOOLS)[number];
type Anchor = { source: Point | null; alignedOffset: Point | null };

/**
 * While a painted layer is selected, its settings are not promoted to the session. Where the user has just
 * Alt-clicked is theirs rather than the layer's, so a change to the source or the offset still is.
 */
export function keepSamplingAnchorChange(previous: ToolArgs, next: ToolArgs): void {
  const tool = SAMPLING_TOOLS.find((name) => name === next.toolName);
  if (!tool || previous.toolName !== tool) return;
  const before = previous as Partial<Anchor>;
  const after = next as Partial<Anchor>;
  if (isEqual(before.source, after.source) && isEqual(before.alignedOffset, after.alignedOffset)) return;
  const settings = lastSavedSettings as Record<SamplingTool, Anchor>;
  settings[tool] = { ...settings[tool], source: after.source ?? null, alignedOffset: after.alignedOffset ?? null };
}

/** Changes when the Image Size entries in force do: apply, undo, redo, or switching one off. */
export function resampleKey(history: readonly HistoryItem[], historyIndex: number): string {
  return history
    .slice(0, historyIndex + 1)
    .filter(
      (item) =>
        !item.disabled &&
        item.actionName === SET_DOCUMENT_FRAME_ACTION &&
        (item.args as { command?: unknown } | undefined)?.command === 'image-size'
    )
    .map((item) => item.id)
    .join('|');
}

/** A resampled document has other content at those points, so the source has to be clicked again. */
export function dropSamplingAnchors(): void {
  const settings = lastSavedSettings as Record<SamplingTool, Anchor>;
  for (const tool of SAMPLING_TOOLS) settings[tool] = { ...settings[tool], source: null, alignedOffset: null };
}

/** Anchors of documents that are not live, by document and tool. */
export type ParkedSamplingAnchors = Map<`${string}|${SamplingTool}`, Anchor>;

/**
 * A source and an offset are positions on one image, so they follow their document out of the
 * session settings: a switch back to it restores them, and any other document starts without one.
 * A replacement that keeps the document's ID is a new editing scope and drops them.
 */
export function moveSamplingAnchors(parked: ParkedSamplingAnchors, outgoing: string, incoming: string): void {
  const settings = lastSavedSettings as Record<SamplingTool, Anchor>;
  const replaced = outgoing === incoming;
  for (const tool of SAMPLING_TOOLS) {
    const current = settings[tool];
    if (!replaced && (current.source || current.alignedOffset)) {
      parked.set(`${outgoing}|${tool}`, { source: current.source, alignedOffset: current.alignedOffset });
    } else {
      parked.delete(`${outgoing}|${tool}`);
    }
    const restored = replaced ? undefined : parked.get(`${incoming}|${tool}`);
    // The session settings hold the live document's anchors, so no copy of them stays parked.
    parked.delete(`${incoming}|${tool}`);
    settings[tool] = { ...current, source: restored?.source ?? null, alignedOffset: restored?.alignedOffset ?? null };
  }
}

/** A document that is no longer open will not come back, so neither will its anchors. */
export function pruneSamplingAnchors(parked: ParkedSamplingAnchors, open: ReadonlySet<string>): void {
  for (const key of parked.keys()) {
    if (!open.has(key.slice(0, key.lastIndexOf('|')))) parked.delete(key);
  }
}
