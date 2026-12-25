import type { RefObject } from "preact";
import { useLayoutEffect } from "preact/hooks";

type Side = "top" | "right" | "bottom" | "left";
type Align = "start" | "center" | "end";
type Placement = { side: Side | "inline-end"; align?: Align; offset: number; matchWidth?: boolean; selectAlignment?: boolean };
const opposite: Record<Side, Side> = { top: "bottom", bottom: "top", left: "right", right: "left" };

function place(panel: HTMLElement, anchor: HTMLElement, { side: requested, align = "center", offset, matchWidth, selectAlignment }: Placement) {
  const { clientWidth, clientHeight } = document.documentElement;
  const edge = 8;
  const rect = anchor.getBoundingClientRect();
  const rtl = getComputedStyle(anchor).direction === "rtl";
  const preferred = requested === "inline-end" ? (rtl ? "left" : "right") : requested;
  if (matchWidth) panel.style.width = `${rect.width}px`;
  const width = panel.offsetWidth;
  const height = panel.offsetHeight;
  const room = { top: rect.top, right: clientWidth - rect.right, bottom: clientHeight - rect.bottom, left: rect.left };
  const fits = preferred === "top" || preferred === "bottom" ? height : width;
  const other = opposite[preferred];
  const side = room[preferred] < fits + offset + edge && room[other] > room[preferred] ? other : preferred;
  const vertical = side === "top" || side === "bottom";
  const x = vertical
    ? align === "center"
      ? rect.left + (rect.width - width) / 2
      : (align === "start") !== rtl
        ? rect.left
        : rect.right - width
    : side === "left"
      ? rect.left - width - offset
      : rect.right + offset;
  let y = !vertical
    ? align === "center"
      ? rect.top + (rect.height - height) / 2
      : align === "start"
        ? rect.top
        : rect.bottom - height
    : side === "top"
      ? rect.top - height - offset
      : rect.bottom + offset;

  const selected = selectAlignment ? panel.querySelector('[role="option"][aria-selected="true"]') : null;
  if (selected) {
    const row = selected.getBoundingClientRect();
    const rowCenter = row.top - panel.getBoundingClientRect().top + panel.scrollTop + row.height / 2;
    const center = rect.top + rect.height / 2;
    y = Math.max(edge, Math.min(clientHeight - height - edge, center - rowCenter));
    panel.scrollTop = rowCenter - (center - y);
  }
  panel.dataset["side"] = side;
  panel.style.left = `${Math.max(edge, Math.min(clientWidth - width - edge, x))}px`;
  panel.style.top = `${Math.max(edge, Math.min(clientHeight - height - edge, y))}px`;
}

function observeLayer(panel: HTMLElement, anchor: HTMLElement, placement: Placement) {
  if (!panel.matches(":popover-open")) panel.showPopover();
  const update = () => place(panel, anchor, placement);
  const onScroll = (event: Event) => {
    if (!(event.target instanceof Node && panel.contains(event.target))) update();
  };
  update();
  const observer = new ResizeObserver(update);
  observer.observe(panel);
  observer.observe(anchor);
  window.addEventListener("resize", update);
  window.addEventListener("scroll", onScroll, true);
  return () => {
    observer.disconnect();
    window.removeEventListener("resize", update);
    window.removeEventListener("scroll", onScroll, true);
  };
}

/** Use the top layer without detaching the panel from its theme or modal. */
export function useAnchoredLayer(
  panel: RefObject<HTMLElement | null>,
  getAnchor: () => HTMLElement | null,
  open: boolean,
  { side, align = "center", offset, matchWidth = false, selectAlignment = false }: Placement,
) {
  useLayoutEffect(() => {
    const element = panel.current;
    if (!element) return;
    if (!open) {
      if (element.matches(":popover-open")) element.hidePopover();
      return;
    }
    const anchor = getAnchor();
    if (!anchor) return;
    return observeLayer(element, anchor, { side, align, offset, matchWidth, selectAlignment });
  }, [open, side, align, offset, matchWidth, selectAlignment]);
}

/** Keep native disclosure behavior while moving its panel above clipping parents. */
export function useDisclosureLayer(panel: RefObject<HTMLElement | null>, side: Placement["side"], offset = 4) {
  useLayoutEffect(() => {
    const element = panel.current;
    const details = element?.parentElement;
    const trigger = details?.querySelector<HTMLElement>(":scope > summary");
    if (!element || !(details instanceof HTMLDetailsElement) || !trigger) return;
    let disconnect: (() => void) | undefined;
    const sync = () => {
      disconnect?.();
      if (details.open) disconnect = observeLayer(element, trigger, { side, offset, align: "start" });
      else if (element.matches(":popover-open")) element.hidePopover();
    };
    details.addEventListener("toggle", sync);
    sync();
    return () => {
      details.removeEventListener("toggle", sync);
      disconnect?.();
    };
  }, [panel, side, offset]);
}
