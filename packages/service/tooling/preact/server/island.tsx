import { createElement, type ComponentChildren, type ComponentType } from "preact";
import type { Activation } from "../island-types";

export type { Activation };

// A module in the head can finish after the first paint. Hold only plain island buttons until the entry has run.
// This fixed script never accepts props or request data. Forms, popovers and links keep their native actions.
const clicks = `{
const q=[],hold=e=>{
const b=e.target.closest?.('button[type=button]:not([popovertarget],[commandfor])');
if(!e.defaultPrevented&&b?.closest('[data-island]:not([data-active],[data-client-only],[data-when=manual])')){
e.stopImmediatePropagation();q.push(b)
}};
document.addEventListener("click",hold,true);
document.addEventListener("DOMContentLoaded",()=>{
document.removeEventListener("click",hold,true);
for(const b of q)if(b.isConnected)b.click()
},{once:true})
}`;

export function IslandClicks({ nonce }: { nonce?: string }) {
  return <script nonce={nonce} dangerouslySetInnerHTML={{ __html: clicks }} />;
}

type PublicProps<T> = T extends string | number | boolean | null
  ? T
  : T extends (...args: never[]) => unknown
    ? never
    : T extends object
      ? { [K in keyof T]: PublicProps<T[K]> }
      : never;

type Options<P> = { props: P & PublicProps<P>; when?: Activation } & ({ clientOnly: true; fallback?: ComponentChildren } | { clientOnly?: false; fallback?: never });

// Check before JSON.stringify can invoke toJSON, skip keys, or coerce numbers.
function validate(value: unknown, ancestors: Set<object>) {
  if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) return;
  if (!value || typeof value !== "object" || ancestors.has(value)) throw new TypeError("Island props must be acyclic JSON");
  const array = Array.isArray(value);
  const proto = Object.getPrototypeOf(value);
  if (array ? proto !== Array.prototype || Object.keys(value).length !== value.length : proto !== Object.prototype && proto !== null)
    throw new TypeError("Use plain objects and dense arrays for island props");
  ancestors.add(value);
  for (const key of Reflect.ownKeys(value)) {
    if (array && key === "length") continue;
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== "string" ||
      !field?.enumerable ||
      !("value" in field) ||
      (array && !/^(0|[1-9]\d*)$/.test(key)) ||
      key === "__proto__" ||
      (ancestors.size === 1 && ["key", "ref", "constructor"].includes(key))
    )
      throw new TypeError("Invalid island prop");
    validate(field.value, ancestors);
  }
  ancestors.delete(value);
}

export function island<P extends object>(name: string, View: ComponentType<P>) {
  if (!name.trim()) throw new TypeError("An island needs a name");
  return function Island({ props, when = "load", clientOnly, fallback }: Options<P>) {
    if (!props || typeof props !== "object" || Array.isArray(props)) throw new TypeError("Use a props object");
    validate(props, new Set());
    // Preact escapes quoted HTML attributes. Render the same JSON snapshot on both sides.
    const json = JSON.stringify(props);
    return (
      <div
        data-island={name}
        data-props={json}
        data-when={typeof when === "string" ? when : "media"}
        data-media={typeof when === "object" ? when.media : undefined}
        data-client-only={clientOnly || undefined}
      >
        {clientOnly ? fallback : createElement(View, JSON.parse(json))}
      </div>
    );
  };
}
