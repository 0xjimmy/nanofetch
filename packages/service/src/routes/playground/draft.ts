import { canonicalJson, decodePayload, parsePolicy, type Policy, type PublicFeedValue, type TrackedFeed } from "@nanofetch/sdk";
import type { browserClient } from "@/layout";
import { feedUnit, volumeURL } from "@/lib/feeds";
import { exampleObservation, examplePolicy } from "../../cloudflare/store";
import { parseMockPolicy } from "../api/validation";

export type Template =
  | { kind: "feed"; feed: TrackedFeed; policy: Policy; latest: PublicFeedValue | null }
  | { kind: "custom"; policy: Policy };

export async function feedTemplate(api: ReturnType<typeof browserClient>, feed: TrackedFeed): Promise<Template> {
  const [policy, latest] = await Promise.all([
    api.getPolicy(feed.policyHash),
    api.getFeedLatest(feed.policyHash).catch(() => null),
  ]);
  return { kind: "feed", feed, policy, latest };
}

const spot = [
  { path: "$.data.amount", value: "3420.50", unit: "USD" },
  { path: "$.data.base", value: "ETH", unit: "" },
  { path: "$.data.currency", value: "USD", unit: "" },
];
const volume = [
  { path: "$.volume", value: "1234.50", unit: "ETH" },
  { path: "$.last", value: "3420.50", unit: "USD" },
];

function sampleProgram(path: string): Policy["program"] {
  return { dslVersion: 1, bindings: {}, requires: [], outputs: [
    { name: path.split(".").at(-1)!, solType: "string", expr: path },
  ] };
}

export function customTemplate(url: string): Template {
  const policy = { ...examplePolicy, transport: { ...examplePolicy.transport, url } };
  if (!mockPolicy(policy)) policy.program = sampleProgram((url === volumeURL ? volume : spot)[0]!.path);
  return { kind: "custom", policy };
}

// Follow the example URL only while the user has kept its suggested extraction rule.
export function changeEndpoint(template: Template, draft: Policy, url: string) {
  const next = { ...draft, transport: { ...draft.transport, url } };
  if (template.kind === "custom") {
    const previous = customTemplate(draft.transport.url).policy.program;
    if (canonicalJson(draft.program) === canonicalJson(previous)) {
      const suggested = customTemplate(url).policy.program;
      if (canonicalJson(previous) !== canonicalJson(suggested)) next.program = suggested;
    }
  }
  return next;
}

export function mockPolicy(policy: Policy) {
  try { return parseMockPolicy(JSON.stringify(policy)); } catch { return null; }
}

export function trackedFeed(template: Template, draft: Policy) {
  if (template.kind === "feed" && canonicalJson(template.policy) === canonicalJson(draft)) return template.feed;
}

export function validateDraft(draft: Policy) {
  const endpoint = URL.parse(draft.transport.url);
  if (endpoint?.protocol !== "https:" || endpoint.username || endpoint.password) return "Enter an HTTPS URL without credentials.";
  if (draft.program.outputs.some(output => !output.expr.trim())) return "Enter an expression for each output.";
  try { parsePolicy(draft); } catch (error) {
    return error instanceof Error ? error.message : "Check the policy fields.";
  }
}

// Only show values for extraction rules we can reproduce locally. Never execute editor text.
export function targets(template: Template) {
  const price = {
    path: "$[0].price",
    unit: template.kind === "feed" ? feedUnit(template.feed) : "USD",
    program: examplePolicy.program,
  };
  const time = {
    path: "$[0].time", unit: "ms",
    program: { ...examplePolicy.program, outputs: examplePolicy.program.outputs.slice(1) },
  };
  const samples = [...spot, ...volume].map(item => ({ ...item, program: sampleProgram(item.path) }));
  return [price, time, ...samples];
}

export function previewTarget(template: Template, draft: Policy) {
  const program = canonicalJson(draft.program);
  const target = targets(template).find(item => canonicalJson(item.program) === program);
  if (!target || "value" in target) return target;
  const original = template.kind === "feed" && canonicalJson(template.policy.transport) === canonicalJson(draft.transport);
  const payload = original && template.latest ? template.latest.payload : exampleObservation.result.payload;
  const data = decodePayload(payload);
  const value = target.path === "$[0].time" ? String(data.tradeTimeMs) : data.priceUsd.slice(1);
  return { ...target, value };
}
