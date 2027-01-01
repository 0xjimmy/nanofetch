// Keep the ramp in plot coordinates so separate runs on either side of a gap use the same tint.
export function AreaGradient({ id, color }: { id: string; color: string }) {
  return (
    <defs>
      <linearGradient id={id} x1="0" y1="0" x2="0" y2="100%" gradientUnits="userSpaceOnUse">
        <stop stop-color={color} stop-opacity="calc(var(--plot-fill, .18) * 1.7)" />
        <stop offset="1" stop-color={color} stop-opacity="calc(var(--plot-fill, .18) * .12)" />
      </linearGradient>
    </defs>
  );
}
