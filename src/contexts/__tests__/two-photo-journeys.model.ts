/**
 * A model of what each photo of a workspace holds, written without looking at how the editor keeps it.
 *
 * Nothing here imports production code. A photo is a stack of 2x2 opaque layers on a 4x2 document, with its own history
 * (a list of whole-stack snapshots and a cursor), selection, view, ruler line and colour samplers. The model states what a
 * user expects of two open photos; the journeys test compares it with the real providers after every step.
 */
export type Rgba = readonly [number, number, number, number];
export const CLEAR: Rgba = [0, 0, 0, 0];
export const DOC = { width: 4, height: 2 };

export type MLayer = {
  /** Model identity, stable for the life of the photo. The real id is bound by the driver. */
  mid: number;
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  px: Rgba[];
  visible: boolean;
};

export type View = { zoom: number; panX: number; panY: number };
export type Line = { sx: number; sy: number; ex: number; ey: number };
export type Rect = { x: number; y: number; w: number; h: number };
export const DEFAULT_VIEW: View = { zoom: 1, panX: 0, panY: 0 };

export type MPhoto = {
  docId: string;
  snaps: MLayer[][];
  cur: number;
  nextMid: number;
  view: View;
  ruler: Line | null;
  samplers: { x: number; y: number }[];
  selection: Rect | null;
};

export type Clip = { w: number; h: number; px: Rgba[] };

export type Model = {
  photos: MPhoto[];
  /** Index into `photos` of the photo on screen. */
  live: number;
  clip: Clip | null;
};

const cloneLayer = (l: MLayer): MLayer => ({ ...l, px: l.px.map((p) => [...p] as unknown as Rgba) });
export const cloneStack = (s: MLayer[]): MLayer[] => s.map(cloneLayer);

export function newPhoto(docId: string, stack: MLayer[]): MPhoto {
  return {
    docId,
    snaps: [cloneStack(stack)],
    cur: 0,
    nextMid: stack.length,
    view: { ...DEFAULT_VIEW },
    ruler: null,
    samplers: [],
    selection: null,
  };
}

export const stackOf = (p: MPhoto): MLayer[] => p.snaps[p.cur];

/** Pushes an edit: everything after the cursor is dropped, the new stack becomes the cursor. */
export function commit(p: MPhoto, stack: MLayer[]): void {
  p.snaps = [...p.snaps.slice(0, p.cur + 1), cloneStack(stack)];
  p.cur = p.snaps.length - 1;
}

export const same = (a: Rgba, b: Rgba) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];

/** The topmost visible layer that has a pixel at (x, y) wins; every pixel in this model is opaque or fully clear. */
export function compositeAt(stack: MLayer[], x: number, y: number): Rgba {
  for (let i = stack.length - 1; i >= 0; i--) {
    const l = stack[i];
    if (!l.visible) continue;
    if (x < l.x || y < l.y || x >= l.x + l.w || y >= l.y + l.h) continue;
    const p = l.px[(y - l.y) * l.w + (x - l.x)];
    if (p[3] === 255) return p;
  }
  return CLEAR;
}

export function composite(stack: MLayer[]): Rgba[] {
  const out: Rgba[] = [];
  for (let y = 0; y < DOC.height; y++) for (let x = 0; x < DOC.width; x++) out.push(compositeAt(stack, x, y));
  return out;
}

/** What a rectangular copy reads off the composite. */
export function copyRegion(stack: MLayer[], r: Rect): Clip {
  const px: Rgba[] = [];
  for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) px.push(compositeAt(stack, x, y));
  return { w: r.w, h: r.h, px };
}

/** Where a clip pasted into the document lands: centred, as the card for the clipboard says. */
export function pastePos(clip: Clip): { x: number; y: number } {
  return {
    x: Math.max(0, Math.round((DOC.width - clip.w) / 2)),
    y: Math.max(0, Math.round((DOC.height - clip.h) / 2)),
  };
}

export const countUnique = (l: MLayer, at: number): boolean => l.px.filter((p) => same(p, l.px[at])).length === 1;

/** A tolerance-0 fill of a pixel nothing else in the layer shares changes that one pixel. */
export function paintCell(stack: MLayer[], mid: number, cell: number, color: Rgba): MLayer[] {
  const next = cloneStack(stack);
  const l = next.find((x) => x.mid === mid)!;
  l.px[cell] = color;
  return next;
}

export function pasteLayer(p: MPhoto, clip: Clip, name: string): MLayer[] {
  const at = pastePos(clip);
  const next = cloneStack(stackOf(p));
  next.push({
    mid: p.nextMid++,
    name,
    x: at.x,
    y: at.y,
    w: clip.w,
    h: clip.h,
    px: clip.px.map((c) => [...c] as unknown as Rgba),
    visible: true,
  });
  return next;
}

/** Deterministic generator. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)],
    chance: (p: number) => next() < p,
  };
}
