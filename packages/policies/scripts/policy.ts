import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import schema from "../feed-policy.schema.json" with { type: "json" };

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Policy = { [key: string]: Json } & {
  name: string;
  feedId: string;
  request: { url: string; headers?: Record<string, Json> };
  output: OutputField[];
};

type OutputField = { name?: string; fields?: OutputField[]; items?: OutputField };

function checkOutputNames(fields: OutputField[]): void {
  const names = new Set<string>();
  for (const field of fields) {
    if (field.name !== undefined) {
      if (names.has(field.name)) throw new Error("Duplicate output name: " + field.name);
      names.add(field.name);
    }
    if (field.fields) checkOutputNames(field.fields);
    if (field.items) checkOutputNames([field.items]);
  }
}

const ajv = new Ajv2020({ ownProperties: true });
const matchesSchema = ajv.compile<Policy>(schema);
const jsonString = /"(?:[^"\\]|\\.)*"/g;

export function computeFeedId(name: string): string {
  return createHash("sha256").update("nanofetch:feed-id:v1").update(name).digest("hex");
}

function canonicalJson(value: Json): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const parts: string[] = [];
  if (Array.isArray(value)) {
    for (const item of value) parts.push(canonicalJson(item));
    return "[" + parts.join(",") + "]";
  }
  for (const key of Object.keys(value).sort()) {
    parts.push(JSON.stringify(key) + ":" + canonicalJson(value[key]!));
  }
  return "{" + parts.join(",") + "}";
}

export function computePolicyHash(policy: Policy): string {
  return createHash("sha256").update("nanofetch:policy:v1").update(canonicalJson(policy)).digest("hex");
}

export function readPolicy(file: string): Record<string, Json> {
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file));
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected a policy object");
  }
  // Each object member has one colon outside strings. JSON.parse drops duplicate members.
  for (const token of raw.matchAll(jsonString)) {
    if (!(JSON.parse(token[0]) as string).isWellFormed()) throw new Error("Unpaired Unicode surrogate");
  }
  const syntax = raw.replace(jsonString, "");
  const parsedSyntax = JSON.stringify(value).replace(jsonString, "");
  if (syntax.split(":").length !== parsedSyntax.split(":").length) {
    throw new Error("Duplicate policy key");
  }
  for (const token of syntax.match(/-?\d[\d.eE+-]*/g) ?? []) {
    if (!/^-?\d+$/.test(token) || !Number.isSafeInteger(Number(token))) {
      throw new Error("Policy numbers must use safe integer literals");
    }
  }
  // JSON.parse limits the values in this object to JSON types.
  return value as Record<string, Json>;
}

export function validatePolicy(value: Record<string, Json>): asserts value is Policy {
  if (!matchesSchema(value)) throw new Error(ajv.errorsText(matchesSchema.errors));
  if (value.feedId !== computeFeedId(value.name)) throw new Error("feedId does not match name");
  checkOutputNames(value.output);
  const url = new URL(value.request.url);
  if (url.username || url.password || url.port === "0") throw new Error("Invalid HTTPS authority");
  if (/\{[A-Za-z_][A-Za-z0-9_]*\}/.test(JSON.stringify(value.request))) {
    throw new Error("Use a fixed request without placeholders");
  }
  const reserved = new Set(["host", "connection", "content-length", "transfer-encoding", "accept-encoding", "user-agent", "trailer", "upgrade", "expect"]);
  const headerNames = new Set<string>();
  for (const name of Object.keys(value.request.headers ?? {})) {
    if (reserved.has(name.toLowerCase())) throw new Error("Header is set by the transport: " + name);
    if (headerNames.has(name.toLowerCase())) throw new Error("Duplicate HTTP header: " + name);
    headerNames.add(name.toLowerCase());
  }
}
