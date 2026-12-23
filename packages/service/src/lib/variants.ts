/**
 * A small, strongly typed replacement for `class-variance-authority`.
 */

type VariantRecord = Record<string, Record<string, string>>;

export type VariantSelection<V extends VariantRecord> = {
  [K in keyof V]?: keyof V[K] | null | undefined;
};

/** Extract variant props from a variant record or a variant function. */
export type VariantProps<T> = T extends VariantFn<infer V>
  ? VariantSelection<V>
  : T extends VariantRecord
    ? VariantSelection<T>
    : never;

export interface VariantsConfig<V extends VariantRecord> {
  variants: V;
  defaultVariants?: VariantSelection<V>;
  compoundVariants?: ReadonlyArray<
    VariantSelection<V> & {
      class?: string;
      className?: string;
    }
  >;
}

export type VariantPropsInput<V extends VariantRecord> = VariantSelection<V> & {
  class?: string;
  className?: string;
};

export type VariantFn<V extends VariantRecord> = (props?: VariantPropsInput<V>) => string;

/** Build a variant function from a base class string and variant definitions. */
export function variants<V extends VariantRecord>(base: string, config: VariantsConfig<V>): VariantFn<V> {
  const { variants: definitions, defaultVariants, compoundVariants } = config;
  const keys = Object.keys(definitions) as Array<keyof V>;
  return (props) => {
    const chosen = (props ?? {}) as Record<keyof V, unknown> & { class?: string; className?: string };
    const defaults = (defaultVariants ?? {}) as Record<keyof V, unknown>;
    const classes: string[] = [base];
    for (const key of keys) {
      const value = chosen[key] ?? defaults[key];
      if (value === null || value === undefined) continue;
      const group: Record<string, string> | undefined = definitions[key];
      const entry = group?.[String(value)];
      if (entry !== undefined) classes.push(entry);
    }
    for (const compound of compoundVariants ?? []) {
      const entry = compound as Record<keyof V, unknown> & { class?: string; className?: string };
      let matches = true;
      for (const key of keys) {
        const expected = entry[key];
        if (expected === null || expected === undefined) continue;
        const actual = chosen[key] ?? defaults[key];
        if (actual !== expected) {
          matches = false;
          break;
        }
      }
      if (matches) classes.push(entry.class ?? entry.className ?? "");
    }
    classes.push(chosen.class ?? chosen.className ?? "");
    return classes.filter(Boolean).join(" ");
  };
}
