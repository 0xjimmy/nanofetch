// Resolve the palette in CSS. Theme edits must not recalculate geometry.
export const ink = "var(--foreground)";
export const muted = "var(--muted-foreground)";
export const paper = "var(--background)";
export const radius = "var(--plot-radius, 4)";
export const grid = "var(--border)";
export const stroke = "var(--plot-stroke, 2)";
export const seriesColor = (i: number) => `var(--chart-${1 + (i % 5)})`;

// Only for keyed marks with matching geometry. Live traces move as a group.
export const markMotion = "motion-safe:transition-[x,y,width,height,cx,cy,r,d,transform,stroke-dasharray,fill-opacity] motion-safe:duration-[var(--plot-duration,180ms)] ease-out";
export const fade = "motion-safe:transition-opacity motion-safe:duration-[var(--plot-duration,180ms)]";
