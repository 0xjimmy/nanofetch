// Keep isolated samples so the caller can draw a dot.
export function lineSegments(values: readonly (number | null)[], x: (index: number) => number, y: (value: number) => number) {
  type Point = { x: number; y: number };
  const runs: Point[][] = [];
  let run: Point[] | undefined;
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
