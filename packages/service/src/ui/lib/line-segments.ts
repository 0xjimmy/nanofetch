export type SegmentPoint = { x: number; y: number };

// Keep isolated samples so the caller can draw a dot.
export function lineSegments(values: readonly (number | null)[], x: (index: number) => number, y: (value: number) => number) {
  const runs: SegmentPoint[][] = [];
  let run: SegmentPoint[] | undefined;
  values.forEach((value, index) => {
    if (value === null || !Number.isFinite(value)) {
      run = undefined;
      return;
    }
    if (!run) runs.push((run = []));
    run.push({ x: x(index), y: y(value) });
  });
  return runs;
}

const fmt = (n: number) => Number(n.toFixed(3));

// Fritsch-Carlson monotone cubic Hermite spline. Passes through every sample
// without overshooting local extrema.
export function monotonePath(points: readonly SegmentPoint[]): string {
  const n = points.length;
  if (!n) return "";
  const first = points[0]!;
  if (n === 1) return `M${fmt(first.x)} ${fmt(first.y)}`;
  if (n === 2) return `M${fmt(first.x)} ${fmt(first.y)}L${fmt(points[1]!.x)} ${fmt(points[1]!.y)}`;

  const h = new Array<number>(n - 1);
  const d = new Array<number>(n - 1);
  for (let i = 0; i < n - 1; i++) {
    const dx = points[i + 1]!.x - points[i]!.x;
    h[i] = dx;
    d[i] = dx > 0 ? (points[i + 1]!.y - points[i]!.y) / dx : 0;
  }

  const m = new Array<number>(n);
  m[0] = d[0]!;
  m[n - 1] = d[n - 2]!;
  for (let i = 1; i < n - 1; i++) {
    const d0 = d[i - 1]!;
    const d1 = d[i]!;
    if (d0 * d1 <= 0 || h[i - 1]! <= 0 || h[i]! <= 0) {
      m[i] = 0;
    } else {
      const w1 = 2 * h[i]! + h[i - 1]!;
      const w2 = h[i]! + 2 * h[i - 1]!;
      m[i] = (w1 + w2) / (w1 / d0 + w2 / d1);
    }
  }

  for (let i = 0; i < n - 1; i++) {
    const di = d[i]!;
    if (di === 0) {
      m[i] = 0;
      m[i + 1] = 0;
      continue;
    }
    const a = m[i]! / di;
    const b = m[i + 1]! / di;
    const s = a * a + b * b;
    if (s > 9) {
      const tau = 3 / Math.sqrt(s);
      m[i] = tau * a * di;
      m[i + 1] = tau * b * di;
    }
  }

  let path = `M${fmt(first.x)} ${fmt(first.y)}`;
  for (let i = 0; i < n - 1; i++) {
    const p0 = points[i]!;
    const p1 = points[i + 1]!;
    const dx = h[i]!;
    if (dx <= 0) {
      path += `L${fmt(p1.x)} ${fmt(p1.y)}`;
      continue;
    }
    const c1x = p0.x + dx / 3;
    const c1y = p0.y + (m[i]! * dx) / 3;
    const c2x = p1.x - dx / 3;
    const c2y = p1.y - (m[i + 1]! * dx) / 3;
    path += `C${fmt(c1x)} ${fmt(c1y)} ${fmt(c2x)} ${fmt(c2y)} ${fmt(p1.x)} ${fmt(p1.y)}`;
  }
  return path;
}
