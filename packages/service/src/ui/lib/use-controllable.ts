import { useSignal } from "@preact/signals";
import { read, write, type Reactive, type Setter } from "./reactive";

/**
 * Bind state that can be controlled from outside (plain value or signal) or
 * falls back to an internal signal.
 */
export function useControllable<T>(prop: Reactive<T> | undefined, initial: T): readonly [T, Setter<T>] {
  const internal = useSignal(initial);
  const value = prop === undefined ? internal.value : read(prop);
  const update: Setter<T> = (next) => {
    const resolved = typeof next === "function" ? (next as (current: T) => T)(value) : next;
    if (prop === undefined) internal.value = resolved;
    else write(prop, resolved);
  };
  return [value, update] as const;
}
