export type DisplayLabel = Readonly<{ text: string; ordinal?: number }>;

/**
 * Display names by position: a label shared by several photos gets " (n)" in order of appearance. Generated names
 * skip any name already shown, so a photo literally called "IMG (2)" can never collide with the second "IMG".
 */
export function displayLabels(photos: readonly Readonly<{ label: string }>[]): DisplayLabel[] {
  const totals = new Map<string, number>();
  for (const p of photos) totals.set(p.label, (totals.get(p.label) ?? 0) + 1);
  const used = new Set<string>();
  for (const [label, count] of totals) if (count < 2) used.add(label);
  const seen = new Map<string, number>();
  return photos.map((p) => {
    if ((totals.get(p.label) ?? 0) < 2) return { text: p.label };
    let n = seen.get(p.label) ?? 0;
    let candidate: string;
    do {
      n += 1;
      candidate = `${p.label} (${n})`;
    } while (used.has(candidate));
    seen.set(p.label, n);
    used.add(candidate);
    return { text: candidate, ordinal: n };
  });
}
