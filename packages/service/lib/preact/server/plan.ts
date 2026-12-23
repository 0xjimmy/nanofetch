import type { Context, MiddlewareHandler } from "hono";
import type { ParamKeys } from "hono/types";
import { findTargetHandler } from "hono/utils/handler";

type Params<P extends string> = string extends P ? Record<string, string> : { [K in ParamKeys<P> as K extends `${infer Key}?` ? Key : K]: string };

export type StaticPaths<P extends string = string> = { params: () => readonly Params<P>[] | Promise<readonly Params<P>[]>; fallback?: "404" | "server" | "generate" };

type Plan = boolean | StaticPaths;
// The bundle and build helper load separate module instances. Symbols carry metadata
// on this handler and this local Request without sharing mutable process state.
const planKey = Symbol.for("@0xjimmy/preact/plan");
const buildKey = Symbol.for("@0xjimmy/preact/build");

// The build and Hono share a Request object. Network headers cannot select build behavior.
export function buildRequest(request: Request) {
  Object.defineProperty(request, buildKey, { value: true });
  return request;
}

export function isBuild(request: Request) {
  return Object.hasOwn(request, buildKey);
}

export function getPrerender(handler: object): Plan {
  const target = typeof handler === "function" ? findTargetHandler(handler) : handler;
  return (target as { [planKey]?: Plan })[planKey] ?? false;
}

export function register<T extends object>(handler: T, plan: Plan) {
  if (plan) Object.defineProperty(handler, planKey, { value: plan });
  return handler;
}

export async function allowed(c: Context, plan: Plan) {
  if (typeof plan === "boolean" || isBuild(c.req.raw) || (plan.fallback && plan.fallback !== "404")) return true;
  const params = c.req.param();
  return (await plan.params()).some((entry) => Object.keys(entry).length === Object.keys(params).length && Object.entries(entry).every(([key, value]) => params[key] === value));
}

// Keep the route callback on Hono so TypeScript can infer its parameters, validators and response.
export function staticRoute(plan: true | StaticPaths = true): MiddlewareHandler {
  return register<MiddlewareHandler>(async (c, next) => ((await allowed(c, plan)) ? next() : c.notFound()), plan);
}
