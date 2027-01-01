import { Signal, type ReadonlySignal } from "@preact/signals";

// Computed values also pass instanceof Signal. Only a writable value has a setter.
export function isWritableSignal<T>(value: T | ReadonlySignal<T>): value is Signal<T> {
  return value instanceof Signal && !!Object.getOwnPropertyDescriptor(Object.getPrototypeOf(value), "value")?.set;
}
