import { isWritableSignal } from "./writable-signal";
import { Signal, type ReadonlySignal } from "@preact/signals";

/** A value that can be passed directly or as a signal. */
export type Reactive<T> = T | ReadonlySignal<T>;

/** Map every property of a props object to a reactive value. */
export type ReactiveProps<T> = {
  [K in keyof T]: Reactive<T[K]>;
};

/** A read-only signal, re-exported for prop declarations. */
export type SignalOf<T> = ReadonlySignal<T>;

/** Read a plain value or a signal. Reading a signal during render subscribes the component. */
export function read<T>(value: Reactive<T>): T {
  return (value instanceof Signal ? value.value : value) as T;
}

/** Write a next value when the target is a writable signal. */
export function write<T>(value: Reactive<T>, next: T): void {
  if (isWritableSignal(value)) value.value = next;
}

/** Check whether a reactive value is a signal. */
export function isSignal<T>(value: Reactive<T>): value is ReadonlySignal<T> {
  return value instanceof Signal;
}

/** A signal that can also be set from outside, used for uncontrolled component state. */
export type Setter<T> = (next: T | ((current: T) => T)) => void;

/** Turn a signal into a stable setter. */
export function setter<T>(target: Signal<T>): Setter<T> {
  return (next) => {
    target.value = typeof next === "function" ? (next as (current: T) => T)(target.value) : next;
  };
}
