import type { JSX } from "preact";
import { Check } from "../../lib/icons";
import { read, type Reactive } from "../../lib/reactive";
import { isWritableSignal } from "../../lib/writable-signal";
import { cn } from "../../lib/utils";

export type StepperProps = Omit<JSX.IntrinsicElements["ol"], "class" | "className" | "children"> & {
  steps: readonly string[];
  current: Reactive<number>;
  onStepChange?: (index: number) => void;
  disabled?: boolean;
  class?: string;
  className?: string;
};

export function Stepper({ steps, current, onStepChange, disabled, class: classes, className, ...props }: StepperProps) {
  const index = read(current);
  return (
    <ol data-slot="stepper" aria-label="Progress" class={cn("flex w-full", classes, className)} {...props}>
      {steps.map((label, i) => {
        const completed = i < index;
        return (
          <li
            key={i}
            data-state={completed ? "completed" : i === index ? "current" : "upcoming"}
            aria-current={i === index ? "step" : undefined}
            class={cn(
              "relative min-w-0 flex-1 text-center after:absolute after:start-[calc(50%+1rem)] after:top-4 after:h-px after:w-[calc(100%-2rem)] last:after:hidden",
              completed ? "after:bg-primary" : "after:bg-border",
            )}
          >
            <button
              type="button"
              disabled={disabled || !completed || (!isWritableSignal(current) && !onStepChange)}
              class={cn(
                "inline-flex w-full flex-col items-center gap-1 rounded-md px-0.5 py-0.5 text-xs font-medium focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none enabled:cursor-pointer enabled:hover:underline",
                i > index && "text-muted-foreground",
              )}
              onClick={() => {
                if (isWritableSignal(current)) current.value = i;
                else onStepChange?.(i);
              }}
            >
              <span
                aria-hidden="true"
                class={cn(
                  "grid size-7 place-items-center rounded-full border",
                  completed && "border-primary bg-primary text-primary-foreground",
                  i === index && "border-primary ring-1 ring-primary",
                )}
              >
                {completed ? <Check class="size-4" /> : i + 1}
              </span>
              <span class="max-w-full wrap-anywhere">
                {completed && <span class="sr-only">Completed, </span>}
                {label}
              </span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}
