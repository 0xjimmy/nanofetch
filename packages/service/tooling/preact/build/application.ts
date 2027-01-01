import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Hono } from "hono";

export async function application(entry: string, assets: Record<string, string>): Promise<Pick<Hono, "fetch" | "routes" | "request">> {
  const { default: source } = await import(pathToFileURL(resolve(entry)).href);
  const app = typeof source === "function" ? source(assets) : source;
  if (!Array.isArray(app?.routes) || typeof app.request !== "function" || typeof app.fetch !== "function")
    throw new Error("Export a Hono app or a synchronous app factory from " + entry);
  return app;
}
