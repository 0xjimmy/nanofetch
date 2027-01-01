import { computed, type ReadonlySignal } from "@preact/signals";
import { createContext, type JSX } from "preact";
import { useContext, useId, useMemo } from "preact/hooks";
import { cn } from "../../lib/utils";
import { isWritableSignal } from "../../lib/writable-signal";

export type RadioGroupProps = Omit<JSX.IntrinsicElements["div"], "onChange"> & {
  value?: string | ReadonlySignal<string>;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  name?: string;
};

const RadioGroupContext = createContext<{ name: string; defaultValue: string; selected: RadioGroupProps["value"]; onValueChange: RadioGroupProps["onValueChange"] } | null>(null);

export function RadioGroup({ class: classProp, className, value, defaultValue = "", onValueChange, name, ...props }: RadioGroupProps) {
  const groupId = useId();
  return (
    <RadioGroupContext.Provider value={{ name: name ?? groupId, defaultValue, selected: value, onValueChange }}>
      <div role="radiogroup" data-slot="radio-group" className={cn("grid gap-2", classProp, className)} {...props} />
    </RadioGroupContext.Provider>
  );
}

export type RadioGroupItemProps = Omit<Extract<JSX.IntrinsicElements["input"], { type: "radio" }>, "type" | "checked" | "onChange" | "name" | "value"> & {
  value: string;
  id?: string;
};

export function RadioGroupItem({ value, id, ...props }: RadioGroupItemProps) {
  const group = useContext(RadioGroupContext);
  if (!group) throw new Error("RadioGroupItem must be used inside RadioGroup");
  const { name, selected, defaultValue, onValueChange } = group;
  const checked = useMemo(() => {
    if (selected === undefined) return undefined;
    if (typeof selected === "string") return selected === value;
    return computed(() => selected.value === value);
  }, [selected, value]);

  return (
    <input
      {...props}
      type="radio"
      data-slot="radio"
      id={id ?? `${name}-${value}`}
      name={name}
      value={value}
      defaultChecked={selected === undefined && defaultValue === value}
      checked={checked}
      onChange={
        selected === undefined && !onValueChange
          ? undefined
          : ({ currentTarget }) => {
              if (isWritableSignal(selected)) selected.value = value;
              onValueChange?.(value);
              if (selected === undefined || selected.valueOf() === value) return;
              // A rejected selection must restore the radio the browser just unchecked.
              const root = currentTarget.closest('[data-slot="radio-group"]');
              if (!root) return;
              for (const radio of root.querySelectorAll<HTMLInputElement>('input[type="radio"]')) {
                if (radio.name === name) radio.checked = radio.value === selected.valueOf();
              }
            }
      }
    />
  );
}
