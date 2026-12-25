import { batch, computed, signal, useSignal, type Signal } from "@preact/signals";
import { useMemo } from "preact/hooks";
import { useChartOptions } from "./options";

export function markId(target: EventTarget | null) {
  return target instanceof Element ? target.closest("[data-chart-mark]")?.getAttribute("data-chart-mark") : null;
}

// Keep the caller's empty value ("" or null).
// Only explicit actions write the caller's signal.
export function useMarkSelection<T extends "" | null>(empty: T, external?: Signal<string | T>) {
  const { hover, selection, outline, highlight } = useChartOptions();
  const local = useSignal<string | T>(empty);
  const pin = external ?? local;
  const preview = useMemo(() => signal<string | null>(null), [hover, selection, pin]);
  const active = useMemo(() => computed(() => preview.value ?? (selection ? pin.value : empty)), [preview, selection, pin, empty]);
  function leave() {
    preview.value = null;
  }
  function choose(id: string | T) {
    batch(() => {
      leave();
      if (selection) pin.value = id;
      else preview.value = id;
    });
  }
  function toggle(id: string) {
    if (selection) choose(pin.peek() === id ? empty : id);
  }
  function escape(event: Pick<KeyboardEvent, "key">) {
    if (event.key === "Escape") choose(empty);
  }
  function enter(id: string, event: Pick<PointerEvent, "pointerType">) {
    if (hover && event.pointerType !== "touch") preview.value = id;
  }
  // One set of handlers per plot, even when a calendar has hundreds of cells.
  const previewEvents = {
    onPointerOver(event: PointerEvent) {
      if (event.buttons) return;
      const id = markId(event.target);
      if (id != null) enter(id, event);
      else leave();
    },
    onPointerLeave: leave,
    onPointerCancel: leave,
  };
  const marks = {
    ...previewEvents,
    onClick(event: MouseEvent) {
      const id = markId(event.target);
      if (id != null) toggle(id);
    },
  };
  return { marks, previewEvents, active, pin, preview, selection, outline, highlight, enter, leave, choose, toggle, escape };
}
