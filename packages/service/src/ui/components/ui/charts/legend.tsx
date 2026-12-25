import type { Signal } from "@preact/signals";
import type { ComponentChildren } from "preact";

type SeriesKeyProps = { id: string; label: string; color?: string | undefined; hidden?: Signal<readonly string[]> | null; children?: ComponentChildren; class?: string };

// Keep the label and color stable when a series is hidden or the cursor moves.
export function SeriesKey({ id, label, color, hidden, children, class: layout = "inline-flex items-center gap-1.5" }: SeriesKeyProps) {
  const content = (
    <>
      {color && <span class="size-2 shrink-0 rounded-full" style={{ background: color }} />}
      <span class="text-muted-foreground">{label} </span>
      {children}
    </>
  );
  if (!hidden) return <span class={layout}>{content}</span>;
  const visible = !hidden.value.includes(id);
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={visible}
      class={
        layout +
        " rounded-sm py-1 text-start select-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-[pressed=false]:line-through aria-[pressed=false]:opacity-60"
      }
      onClick={() => {
        const ids = hidden.peek();
        hidden.value = ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id];
      }}
    >
      {content}
    </button>
  );
}
