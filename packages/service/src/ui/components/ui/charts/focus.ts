import type { TargetedEvent } from "preact";

// Clicking an already keyboard-focused SVG can leave :focus-visible set.
// Keep focus and pointer capture intact. Only change how the focus ring is painted.
function keyboard(event: TargetedEvent<Element>) {
  event.currentTarget.removeAttribute("data-pointer-focus");
}
export const plotFocus = {
  onPointerDownCapture(event: TargetedEvent<Element>) {
    const plot = event.currentTarget;
    const active = plot.ownerDocument.activeElement;
    if (active && plot.contains(active) && active.matches(":focus-visible")) plot.toggleAttribute("data-pointer-focus", true);
  },
  onKeyDownCapture: keyboard,
  onBlurCapture: keyboard,
};
export const plotOutline = "select-none not-focus-visible:outline-none focus-visible:outline-2 focus-visible:outline-ring data-pointer-focus:outline-none!";

// Clickable pictures keep Escape in the chart. Their legend or select owns the Tab stop.
export function plotImage(classes = "") {
  return { ...plotFocus, role: "img", tabIndex: -1, class: "w-full " + plotOutline + " " + classes } as const;
}
