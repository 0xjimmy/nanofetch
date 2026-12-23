import { cloneElement, isValidElement, type ComponentChildren, type VNode } from "preact";

export type SlotProps = {
  children?: ComponentChildren;
} & Record<string, unknown>;

/** Merge props into a single child element, like Radix's Slot. */
export function Slot({ children, ...props }: SlotProps) {
  if (isValidElement(children)) {
    return cloneElement(children as VNode<Record<string, unknown>>, props);
  }
  return <>{children}</>;
}
