import { lastSavedSettings } from '../tools/settings.ts';
import type { Point } from './general-types.ts';

/** The tools that keep an Alt/Option-clicked source and the offset Aligned fixed from it. */
const SAMPLING_TOOLS = ['clone-stamp', 'healing-brush'] as const;

type SamplingTool = (typeof SAMPLING_TOOLS)[number];
type Anchor = { source: Point | null; alignedOffset: Point | null };

/** Anchors of documents that are not live, by document and tool. */
export type ParkedSamplingAnchors = Map<`${string}|${SamplingTool}`, Anchor>;

/**
 * A source and an offset are positions on one image, so they follow their document out of the
 * session settings: a switch back to it restores them, and any other document starts without one.
 * A replacement that keeps the document's ID is a new editing scope and drops them.
 */
export function moveSamplingAnchors(parked: ParkedSamplingAnchors, outgoing: string, incoming: string): void {
  const settings = lastSavedSettings as Record<SamplingTool, Anchor>;
  for (const tool of SAMPLING_TOOLS) {
    const current = settings[tool];
    parked.set(`${outgoing}|${tool}`, { source: current.source, alignedOffset: current.alignedOffset });
    const restored = outgoing === incoming ? undefined : parked.get(`${incoming}|${tool}`);
    settings[tool] = { ...current, source: restored?.source ?? null, alignedOffset: restored?.alignedOffset ?? null };
  }
}
