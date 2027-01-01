import { computed, useComputed, useSignal, useSignalEffect } from "@preact/signals";
import type { ComponentChildren } from "preact";
import { useMemo } from "preact/hooks";
import { Check, Copy } from "../../lib/icons";
import { Button, type ButtonProps } from "./button";

export type CopyButtonProps = Omit<ButtonProps, "children" | "value"> & {
  value: string | (() => string);
  label?: string;
  icon?: ComponentChildren;
};

export function CopyButton({ value, label, icon, variant = "ghost", size = label ? "sm" : "icon-xs", onClick, ...props }: CopyButtonProps) {
  const status = useSignal<"" | "Copied" | "Copy failed">("");
  const copied = useComputed(() => status.value === "Copied" || undefined);
  const glyph = useMemo(() => computed(() => copied.value ? <Check aria-hidden="true" /> : icon ?? <Copy aria-hidden="true" />), [copied, icon]);
  const text = useMemo(() => label === undefined ? null : computed(() => status.value || label), [status, label]);

  useSignalEffect(() => {
    if (!status.value) return;
    const timer = window.setTimeout(() => { status.value = ""; }, 2000);
    return () => window.clearTimeout(timer);
  });

  return <>
    <Button data-slot="copy-button" data-copied={copied} aria-label={label ? undefined : "Copy"}
      type="button" variant={variant} size={size} {...props} onClick={async (event) => {
        onClick?.(event);
        if (event.defaultPrevented) return;
        try {
          await navigator.clipboard.writeText(typeof value === "function" ? value() : value);
          status.value = "Copied";
        } catch {
          status.value = "Copy failed";
        }
      }}>
      {glyph}{text}
    </Button>
    <span aria-live="polite" class="sr-only">{status}</span>
  </>;
}
