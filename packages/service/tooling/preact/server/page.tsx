import type { Context, Env, Input } from "hono";
import type { ComponentChildren } from "preact";
import { renderToString } from "preact-render-to-string";
import { applyCache, type CachePolicy } from "../cache/http";
import { allowed, isBuild, register, type StaticPaths } from "./plan";

export interface DocumentOptions {
  title?: string;
  description?: string;
  lang?: string;
  root?: { dir?: "ltr" | "rtl" | "auto"; [key: `data-${string}`]: string | undefined };
  head?: ComponentChildren;
  styles?: readonly string[];
  script?: string;
  nonce?: string;
}

type PageOptions<P extends string> = DocumentOptions & { cache?: CachePolicy | false; prerender?: boolean | StaticPaths<P> };

function Head({ title = "", description, head, styles, script, nonce }: DocumentOptions) {
  return (
    <head>
      <meta charset="utf-8" />
      {head}
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>{title}</title>
      {description && <meta name="description" content={description} />}
      {styles?.map((href) => (
        <link key={href} rel="stylesheet" href={href} />
      ))}
      {script && <script type="module" nonce={nonce} src={script} />}
    </head>
  );
}

// Write the same root attributes and head before both buffered and streamed content.
export function renderDocument(content: ComponentChildren, options: DocumentOptions) {
  if (options.root) {
    for (const key of Object.keys(options.root)) {
      if (key !== "dir" && !/^data-[a-z0-9_-]+$/.test(key)) throw new TypeError("Use dir or a data attribute on the document root");
    }
  }
  return renderToString(
    <html lang={options.lang ?? "en"} {...options.root}>
      <Head {...options} />
      <body>{content}</body>
    </html>,
  );
}

export function html(c: Context, content: ComponentChildren, options: DocumentOptions & { cache?: CachePolicy | false } = {}) {
  const body = renderDocument(content, options);
  if (isBuild(c.req.raw)) {
    if (options.nonce) throw new Error("A prerendered document cannot use a request nonce");
  } else {
    applyCache(c, options.nonce ? false : options.cache);
  }
  const res = c.html("<!doctype html>" + body);
  if (res.status !== 200 && options.cache) {
    res.headers.set("Cache-Control", "private, no-store");
    res.headers.delete("CDN-Cache-Control");
    res.headers.delete("Cache-Tag");
  }
  return res;
}

type View<E extends Env, P extends string, I extends Input> = (c: Context<E, P, I>) => ComponentChildren | Response | Promise<ComponentChildren | Response>;
type Page<E extends Env, P extends string, I extends Input> = (c: Context<E, P, I>) => Promise<Response>;

export function page<P extends string = string, E extends Env = Env, I extends Input = Input>(view: View<E, P, I>): Page<E, P, I>;
export function page<P extends string = string, E extends Env = Env, I extends Input = Input>(options: PageOptions<P>, view: View<E, P, I>): Page<E, P, I>;
export function page<P extends string = string, E extends Env = Env, I extends Input = Input>(first: PageOptions<P> | View<E, P, I>, second?: View<E, P, I>): Page<E, P, I> {
  const options = typeof first === "function" ? {} : first;
  const render = typeof first === "function" ? first : second;
  if (!render) throw new TypeError("Missing page view");
  const plan = options.prerender ?? false;
  if (typeof plan === "object" && plan.fallback === "generate" && !options.cache) throw new Error("On-demand generation needs a public cache policy");
  return register(async (c: Context<E, P, I>) => {
    if (!(await allowed(c, plan))) return c.notFound();
    const result = await render(c);
    return result instanceof Response ? result : html(c, result, options);
  }, plan);
}
