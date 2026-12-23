import type { Context } from "hono";
import type { ComponentChildren } from "preact";
import { renderToString } from "preact-render-to-string";
import { applyCache } from "../cache/http";
import { renderDocument, type DocumentOptions } from "./page";

export interface StreamOptions extends DocumentOptions {
  timeout?: number;
  fallback?: ComponentChildren;
}

export interface Section {
  id: string;
  fallback: ComponentChildren;
  render(signal: AbortSignal): ComponentChildren | Promise<ComponentChildren>;
}

const ending = "</body></html>";
const encoder = new TextEncoder();

function send(c: Context, options: StreamOptions, initial: ComponentChildren, chunks: (signal: AbortSignal) => AsyncIterable<string>) {
  const { timeout, fallback } = options;
  if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 2147483647)) throw new RangeError("Use a positive timeout in milliseconds");
  const shell = renderDocument(initial, options);
  const failure = renderToString(<>{fallback}</>);
  const request = c.req.raw.signal;
  const work = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let iterator: AsyncIterator<string> | undefined;
  let output: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;

  function finish(reason: "done" | "failed" | "abort" | "cancel") {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    request.removeEventListener("abort", abort);
    if (reason !== "done") {
      work.abort();
      void iterator?.return?.().catch(() => {});
    }
    if (reason === "cancel") return;
    if (reason !== "abort") output.enqueue(encoder.encode((reason === "failed" ? failure : "") + ending));
    output.close();
  }
  function abort() {
    finish("abort");
  }

  applyCache(c, false);
  c.header("Content-Type", "text/html; charset=UTF-8");
  c.header("Content-Length", undefined);
  return c.body(
    new ReadableStream<Uint8Array>({
      start(controller) {
        output = controller;
        if (request.aborted) return abort();
        request.addEventListener("abort", abort, { once: true });
        if (timeout) timer = setTimeout(() => finish("failed"), timeout);
        output.enqueue(encoder.encode("<!doctype html>" + shell.slice(0, -ending.length)));
        iterator = chunks(work.signal)[Symbol.asyncIterator]();
      },
      async pull() {
        try {
          const result = await iterator!.next();
          if (closed) return;
          if (result.done) finish("done");
          else output.enqueue(encoder.encode(result.value));
        } catch {
          finish("failed");
        }
      },
      cancel() {
        finish("cancel");
      },
    }),
  );
}

export function stream(c: Context, sections: (signal: AbortSignal) => AsyncIterable<ComponentChildren>, options: StreamOptions = {}) {
  return send(c, options, null, async function* (signal) {
    for await (const node of sections(signal)) {
      if (signal.aborted) return;
      yield renderToString(<>{node}</>);
    }
  });
}

export function progressive(c: Context, sections: readonly Section[], options: DocumentOptions & { script: string; timeout?: number }) {
  const { script, head, ...document } = options;
  if (!script.trim()) throw new TypeError("A progressive page needs a browser entry");
  const ids = new Set<string>();
  const slots = sections.map(({ id, fallback }) => {
    if (!id.trim() || ids.has(id)) throw new TypeError("Each section needs a unique ID");
    ids.add(id);
    return (
      <div key={id} data-slot={id}>
        {fallback}
      </div>
    );
  });
  // A normal module waits for EOF. Start this entry during parsing.
  const earlyHead = (
    <>
      {head}
      <script type="module" async nonce={options.nonce} src={script} />
    </>
  );
  return send(c, { ...document, head: earlyHead }, <main>{slots}</main>, async function* (signal) {
    const pending = new Map<string, Promise<{ id: string; html: string }>>();
    async function resolve(section: Section) {
      const { id } = section;
      try {
        const content = await section.render(signal);
        if (!signal.aborted) {
          // The parser must see this marker after the closing tag before the client moves the template.
          return { id, html: renderToString(<template data-resolved={id}>{content}</template>) + "<!--resolved-->" };
        }
      } catch {
        /* Keep this slot's server fallback. */
      }
      return { id, html: "" };
    }
    for (const section of sections) pending.set(section.id, resolve(section));
    while (pending.size && !signal.aborted) {
      const result = await Promise.race(pending.values());
      pending.delete(result.id);
      if (result.html) yield result.html;
    }
  });
}

export function Deferred({ src, fallback }: { src: string; fallback: ComponentChildren }) {
  if (!src.startsWith("/") || src.startsWith("//") || src.includes("\\") || [...src].some((char) => char.charCodeAt(0) < 32))
    throw new TypeError("Use a root-relative fragment URL");
  return <div data-deferred={src}>{fallback}</div>;
}
