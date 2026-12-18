/**
 * INDEPENDENT per-pixel coverage oracle for PEWORK-1026: for every pixel, clip the polygon to that pixel's unit square
 * (one half-plane at a time) and take the shoelace area of what is left. It shares no code with rasterize.ts, whose
 * method is a row sweep of signed trapezoids; agreement between the two is the evidence.
 */
type P = { x: number; y: number };

function clipHalfPlane(poly: P[], inside: (p: P) => number): P[] {
  const out: P[] = [];
  for (let i = 0; i < poly.length; i += 1) {
    const cur = poly[i]!;
    const prev = poly[(i + poly.length - 1) % poly.length]!;
    const dc = inside(cur);
    const dp = inside(prev);
    const cross = (): P => {
      const t = dp / (dp - dc);
      return { x: prev.x + (cur.x - prev.x) * t, y: prev.y + (cur.y - prev.y) * t };
    };
    if (dc >= 0) {
      if (dp < 0) out.push(cross());
      out.push(cur);
    } else if (dp >= 0) out.push(cross());
  }
  return out;
}

function area(poly: P[]): number {
  let s = 0;
  for (let i = 0; i < poly.length; i += 1) {
    const a = poly[i]!;
    const b = poly[(i + 1) % poly.length]!;
    s += a.x * b.y - b.x * a.y;
  }
  return Math.abs(s) / 2;
}

/** Exact coverage of pixel (px, py) by a simple polygon. */
export function oraclePixelCoverage(polygon: readonly P[], px: number, py: number): number {
  let poly = polygon.map((p) => ({ ...p }));
  poly = clipHalfPlane(poly, (p) => p.x - px);
  poly = clipHalfPlane(poly, (p) => px + 1 - p.x);
  poly = clipHalfPlane(poly, (p) => p.y - py);
  poly = clipHalfPlane(poly, (p) => py + 1 - p.y);
  return poly.length < 3 ? 0 : area(poly);
}

/** Full-document oracle coverage, row-major W x H. */
export function oracleCoverage(polygon: readonly P[], width: number, height: number): Float64Array {
  const out = new Float64Array(width * height);
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1) out[y * width + x] = oraclePixelCoverage(polygon, x, y);
  return out;
}
