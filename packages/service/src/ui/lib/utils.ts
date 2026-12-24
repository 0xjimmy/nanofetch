/**
 * Class name utilities with no runtime dependencies.
 *
 * `cn` joins class names and resolves the common Tailwind conflicts that
 * component overrides need: a later `bg-accent` replaces an earlier
 * `bg-primary` inside the same variant scope.
 */

export type ClassValue =
  string | number | bigint | null | undefined | false | ClassValue[] | Record<string, boolean | null | undefined> | { readonly value: string | null | undefined };

function flatten(value: ClassValue, out: string[]): void {
  if (value === null || value === undefined || value === false || value === 0) return;
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (typeof value === "number" || typeof value === "bigint") {
    out.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) flatten(item, out);
    return;
  }
  // A signal-like object: reading value during render subscribes the component.
  if ("value" in value && (typeof value.value === "string" || value.value === null || value.value === undefined)) {
    flatten(value.value, out);
    return;
  }
  for (const [key, enabled] of Object.entries(value)) {
    if (enabled) out.push(key);
  }
}

const SIZES = new Set(["3xs", "2xs", "xs", "sm", "md", "base", "lg", "xl", "2xl", "3xl", "4xl", "5xl", "6xl", "7xl", "8xl", "9xl"]);
const TEXT_ALIGN = new Set(["left", "center", "right", "justify", "start", "end"]);
const BORDER_STYLE = new Set(["solid", "dashed", "dotted", "double", "hidden", "none"]);
const FONT_WEIGHT = new Set(["thin", "extralight", "light", "normal", "medium", "semibold", "bold", "extrabold", "black"]);
const ROUNDED_SIDES = new Set(["s", "e", "t", "r", "b", "l", "ss", "se", "ee", "es", "tl", "tr", "br", "bl"]);
const AXES = new Set(["x", "y", "t", "r", "b", "l", "s", "e", "start", "end"]);

/** Split a class into its variant prefixes and its utility name. */
function splitVariants(className: string): { scope: string; utility: string } {
  let scope = "";
  let rest = className;
  for (;;) {
    const bracket = rest.startsWith("[");
    let colon = -1;
    if (bracket) {
      let depth = 0;
      for (let i = 0; i < rest.length; i += 1) {
        const ch = rest[i];
        if (ch === "[") depth += 1;
        else if (ch === "]") {
          depth -= 1;
          if (depth === 0) {
            colon = rest.indexOf(":", i);
            break;
          }
        }
      }
    } else {
      colon = rest.indexOf(":");
    }
    if (colon < 0) return { scope, utility: rest };
    scope += `${rest.slice(0, colon + 1)}`;
    rest = rest.slice(colon + 1);
  }
}

function groupOf(utility: string): string | null {
  if (utility === "") return null;
  if (utility.startsWith("-")) return groupOf(utility.slice(1));
  // Tailwind joins the spacing axis to the prefix (px-4, mt-2, etc.).
  if (/^[pm][xytrblse]-/.test(utility)) return utility.slice(0, 2);
  if (utility.includes("[")) return null;

  const parts = utility.split("-");
  const first = parts[0] ?? "";
  const second = parts[1];
  if ((first === "min" || first === "max") && (second === "w" || second === "h")) return `${first}-${second}`;
  if (first === "pointer" && second === "events") return "pointer-events";
  if (first === "scroll" && second === "fade") return null;

  if (["block", "inline", "inline-block", "inline-flex", "inline-grid", "flow-root", "contents", "hidden", "flex", "grid", "table"].includes(utility)) return "display";
  if (first === "flex") {
    if (second === "row" || second === "row-reverse" || second === "col" || second === "col-reverse") return "flex-direction";
    if (second === "wrap" || second === "wrap-reverse" || second === "nowrap") return "flex-wrap";
    return "flex-value";
  }
  if (first === "grid") {
    if (second === "cols" || second === "rows" || second === "flow" || second === "auto-cols" || second === "auto-rows") return `grid-${second}`;
    return "grid-auto";
  }
  if (first === "overflow") return second === "x" || second === "y" ? `overflow-${second}` : "overflow";

  switch (first) {
    case "text": {
      if (second === undefined) return "text-size";
      if (SIZES.has(second)) return "text-size";
      if (TEXT_ALIGN.has(second)) return "text-align";
      if (second === "wrap" || second === "nowrap" || second === "balance" || second === "pretty" || second === "ellipsis" || second === "clip") return "text-wrap";
      if (second === "opacity") return null;
      return "text-color";
    }
    case "font": {
      if (second !== undefined && FONT_WEIGHT.has(second)) return "font-weight";
      return "font-family";
    }
    case "border": {
      if (second === undefined) return "border-width";
      if (BORDER_STYLE.has(second)) return "border-style";
      if (AXES.has(second)) {
        const third = parts[2];
        if (third === undefined || /^\d+$/.test(third)) return `border-${second}-width`;
        return `border-${second}-color`;
      }
      if (/^\d+$/.test(second)) return "border-width";
      return "border-color";
    }
    case "rounded": {
      if (second === undefined) return "rounded";
      if (ROUNDED_SIDES.has(second)) return `rounded-${second}`;
      return "rounded";
    }
    case "ring":
      return second === undefined || /^\d+$/.test(second ?? "") ? "ring-width" : "ring-color";
    case "outline":
      return second === undefined || /^\d+$/.test(second ?? "") ? "outline-width" : "outline-color";
    case "shadow":
      return "shadow";
    case "bg":
      return "bg";
    case "p":
    case "m":
    case "gap":
    case "space":
    case "inset":
      if (second !== undefined && AXES.has(second)) return `${first}-${second}`;
      return first;
    case "w":
    case "h":
    case "size":
    case "basis":
    case "grow":
    case "shrink":
    case "z":
    case "order":
    case "opacity":
    case "transition":
    case "duration":
    case "ease":
    case "translate":
    case "scale":
    case "rotate":
    case "cursor":
    case "items":
    case "justify":
    case "self":
    case "place":
    case "content":
    case "aspect":
    case "object":
    case "columns":
    case "leading":
    case "tracking":
    case "whitespace":
    case "break":
    case "list":
    case "decoration":
    case "underline":
    case "indent":
    case "align":
    case "table":
    case "caption":
    case "fill":
    case "stroke":
    case "select":
    case "resize":
    case "scroll":
    case "touch":
    case "will-change":
    case "origin":
    case "delay":
    case "animate":
      return first;
    default:
      return null;
  }
}

function conflictKey(className: string): string | null {
  const { scope, utility } = splitVariants(className);
  const group = groupOf(utility);
  return group === null ? null : `${scope}${group}`;
}

function mergeClasses(classes: readonly string[]): string[] {
  const result: string[] = [];
  const lastIndex = new Map<string, number>();
  for (const className of classes) {
    const key = conflictKey(className);
    if (key === null) {
      result.push(className);
      continue;
    }
    // A later shorthand replaces all earlier sides in the same variant.
    const spacing = /^(.*:)?([pm])$/.exec(key);
    if (spacing) {
      for (const axis of "xytrblse") {
        const index = lastIndex.get(key + axis);
        if (index !== undefined) result[index] = "";
      }
    }
    const previous = lastIndex.get(key);
    if (previous !== undefined) result[previous] = "";
    lastIndex.set(key, result.length);
    result.push(className);
  }
  return result.filter((className) => className !== "");
}

// Reuse repeated class lists in the browser. Do not retain application input across server requests.
const merged = typeof document === "undefined" ? undefined : new Map<string, string>();

/** Join class values and resolve common Tailwind conflicts. */
export function cn(...inputs: ClassValue[]): string {
  const classes: string[] = [];
  for (const input of inputs) flatten(input, classes);
  // Read reactive inputs before lookup so a hit still subscribes the caller.
  const key = classes.join(" ");
  if (!/\s/.test(key)) return key;
  const hit = merged?.get(key);
  if (hit !== undefined) return hit;
  const result = mergeClasses(key.split(/\s+/)).join(" ");
  if (merged && key.length <= 4096) {
    if (merged.size >= 256) merged.clear();
    merged.set(key, result);
  }
  return result;
}
