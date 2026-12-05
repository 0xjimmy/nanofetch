import { useState } from "react";
import { sha256, stringToHex } from "viem/utils";
import type { FeedPolicy, ObserveGatewayRequest, PolicyCatalogEntry, ServiceHealthResponse } from "../../../src/types.ts";
import { errorMessage, gatewayUrl, isRecord, jsonText } from "../lib/api.ts";
import { Badge, CopyBlock } from "./Shared.tsx";

export type ObserveMode = "key" | "inspect" | "wallet";
export type Quota = { remaining: string | undefined; limit: string | undefined };

const DEMO_KEY = "nf_demo_local_key";
const RAW_KIND = "raw-nitro-v2";
const GROUPS = [
  { name: "Binance Spot", prefix: "binance-spot-" },
  { name: "Binance Futures", prefix: "binance-futures-" },
  { name: "Hyperliquid", prefix: "hyperliquid-" },
  { name: "Lighter", prefix: "lighter-" },
];

function feedId(name: string) {
  return sha256(stringToHex("nanofetch:feed-id:v1" + name)).slice(2);
}

const customTemplate = jsonText({
  version: 1,
  name: "custom-btc-price",
  feedId: feedId("custom-btc-price"),
  request: { method: "GET", url: "https://api.binance.com/api/v3/trades?symbol=BTCUSDT&limit=1" },
  extract: { trade: "select_one($)" },
  output: [{ name: "lastPrice", type: "u128", scale: 8, expr: "dec(trade.price, 8)" }],
  time: { mode: "fetch", maxRequestDurationMs: 10_000 },
} satisfies FeedPolicy);

export function parsePolicy(text: string): FeedPolicy {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("Enter valid policy JSON.");
  }
  if (!isRecord(value) || value.version !== 1
    || typeof value.name !== "string" || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(value.name)
    || !isRecord(value.request) || typeof value.request.url !== "string"
    || (value.request.method !== "GET" && value.request.method !== "POST")
    || !Array.isArray(value.output) || value.output.length === 0
    || !value.output.every((field: unknown) => isRecord(field) && typeof field.type === "string")
    || !isRecord(value.time) || (value.time.mode !== "fetch" && value.time.mode !== "event")) {
    throw new Error("Use a version 1 policy with a valid name, request, output schema, and time mode.");
  }
  let target: URL;
  try {
    target = new URL(value.request.url);
  } catch {
    throw new Error("Enter a valid public HTTPS URL in the policy.");
  }
  if (!value.request.url.startsWith("https://") || target.username || target.password || target.hash) {
    throw new Error("Use a public HTTPS URL without credentials or a fragment.");
  }
  // The gateway validates the remaining policy rules. Match the protocol feed ID to the edited name.
  return { ...value, feedId: feedId(value.name) } as unknown as FeedPolicy;
}

function shell(value: string) {
  return "'" + value.replace(/'/g, "'\"'\"'") + "'";
}

function observationUrl(baseUrl: string) {
  return new URL(gatewayUrl(baseUrl, "/v1/observe"), window.location.origin).href;
}

function quoteAmount(health: ServiceHealthResponse | undefined, kind: string) {
  const quote = health?.pricing[kind] ?? health?.pricing[kind === "zk" ? "zk" : "raw"];
  const amount = quote?.trim().replace(/^\$/, "");
  return amount && /^\d+(\.\d{1,6})?$/.test(amount) ? amount : kind === "zk" ? "0.01" : "0.001";
}

export function Workbench({
  baseUrl, policies, policyError, health, busy, quota, onClearQuota, onRun,
}: {
  baseUrl: string;
  policies: PolicyCatalogEntry[];
  policyError: string | undefined;
  health: ServiceHealthResponse | undefined;
  busy: boolean;
  quota: Quota | undefined;
  onClearQuota: () => void;
  onRun: (mode: ObserveMode, body: ObserveGatewayRequest, key: string, maxAmount: string) => Promise<void>;
}) {
  const [mode, setMode] = useState<"fixed" | "custom">("fixed");
  const [access, setAccess] = useState<"api-key" | "pay">("api-key");
  const [name, setName] = useState("");
  const [policyText, setPolicyText] = useState(customTemplate);
  const [kind, setKind] = useState(RAW_KIND);
  const [challenge, setChallenge] = useState("");
  const [caDate, setCaDate] = useState("");
  const [key, setKey] = useState("");
  const [inputError, setInputError] = useState<string>();
  const selected = policies.find((feed) => feed.name === name)
    ?? policies.find((feed) => feed.name === "binance-spot-btcusdt-last")
    ?? policies[0];
  const groups = GROUPS.map((group) => ({ ...group, feeds: policies.filter((feed) => feed.name.startsWith(group.prefix)) }));
  const other = policies.filter((feed) => !GROUPS.some((group) => feed.name.startsWith(group.prefix)));
  if (other.length) groups.push({ name: "Other feeds", prefix: "", feeds: other });
  const supported = health?.prover.supportedEvidenceKinds ?? [];
  const kinds = [...new Set([...supported, ...(supported.length ? [] : [RAW_KIND]), "zk"])];
  const evidenceKind = kinds.includes(kind) ? kind : kinds[0] ?? RAW_KIND;
  const zkUnavailable = health?.prover.reachable === true && !supported.includes("zk") && health.prover.zkEnabled !== true;
  const amount = quoteAmount(health, evidenceKind);

  function buildRequest(): ObserveGatewayRequest {
    if (challenge && !/^[0-9a-f]{64}$/.test(challenge)) {
      throw new Error("Use exactly 64 lowercase hex characters for the challenge.");
    }
    const options = {
      evidenceKind,
      ...(challenge ? { challenge } : {}),
      ...(caDate ? { caDate } : {}),
    };
    if (mode === "custom") return { policy: parsePolicy(policyText), ...options };
    if (!selected) throw new Error("Load the policy catalog and select a feed.");
    return { feed: selected.name, expectedPolicyHash: selected.policyHash, ...options };
  }

  async function run(runMode: ObserveMode) {
    setInputError(undefined);
    try {
      if (runMode === "key" && !key.trim()) throw new Error("Enter an API key or fill the demo key.");
      await onRun(runMode, buildRequest(), key.trim(), amount);
    } catch (error) {
      setInputError(errorMessage(error));
    }
  }

  function generateChallenge() {
    setChallenge(Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join(""));
  }

  function updateKey(value: string) {
    setKey(value);
    onClearQuota();
  }

  let commandBody: string | undefined;
  let commandUrl: string | undefined;
  try {
    commandBody = shell(JSON.stringify(buildRequest()));
    commandUrl = shell(observationUrl(baseUrl));
  } catch {
    // Show the snippet after the request fields are valid.
  }
  const apiKeyArg = key.trim() === DEMO_KEY ? shell(`X-API-Key: ${DEMO_KEY}`) : '"X-API-Key: ${NANOFETCH_API_KEY}"';

  return (
    <section className="panel workbench" aria-labelledby="request-title">
      <header className="panel-header">
        <p className="eyebrow">01 / Request</p>
        <h2 id="request-title">Configure an observation</h2>
        <p className="muted">Select the HTTPS request and the evidence to return.</p>
      </header>
      <div className="panel-body flow">
        <div className="segmented" role="group" aria-label="Policy mode">
          <button type="button" aria-pressed={mode === "fixed"} onClick={() => setMode("fixed")}>Fixed Feed ({policies.length || 18})</button>
          <button type="button" aria-pressed={mode === "custom"} onClick={() => setMode("custom")}>Custom Public HTTPS Policy</button>
        </div>
        {mode === "fixed" ? (
          <div className="field flow-small">
            <label htmlFor="feed">Policy feed</label>
            <select id="feed" value={selected?.name ?? ""} onChange={(event) => setName(event.target.value)} disabled={!policies.length}>
              {!policies.length && <option value="">{policyError ? "Catalog unavailable" : "Waiting for catalog…"}</option>}
              {groups.filter((group) => group.feeds.length).map((group) => (
                <optgroup key={group.name} label={group.name}>
                  {group.feeds.map((feed) => (
                    <option value={feed.name} key={feed.name}>
                      {feed.pair} · {feed.priceType} · {feed.timeMode} time · {feed.policyHash.slice(0, 10)}…
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            {selected && <div className="row wrap">
              <Badge>{groups.find((group) => group.feeds.includes(selected))?.name ?? selected.venue}</Badge>
              <Badge>{selected.pair}</Badge>
              <Badge>{selected.timeMode} time</Badge>
              <span className="muted">policyHash <code title={selected.policyHash}>{selected.policyHash.slice(0, 12)}…</code></span>
            </div>}
            {policyError && <p className="muted">{policyError}</p>}
          </div>
        ) : (
          <div className="field flow-small">
            <label htmlFor="custom-policy">Custom policy JSON</label>
            <textarea id="custom-policy" className="code-input" rows={12} spellCheck={false}
              value={policyText} onChange={(event) => setPolicyText(event.target.value)} />
            <p className="muted">The console derives the feed ID from the policy name.</p>
          </div>
        )}
        <fieldset className="flow-small">
          <legend>Evidence kind</legend>
          <div className="row wrap">
            {kinds.map((value) => (
              <button className="button button-small choice" key={value} type="button"
                aria-pressed={evidenceKind === value} onClick={() => setKind(value)}>
                {value}{value === "zk" && zkUnavailable ? " (Parent 501 — tests zero-charge safety)" : ""}
              </button>
            ))}
          </div>
        </fieldset>
        <div className="field flow-small">
          <label htmlFor="challenge">Challenge <span className="muted">/ 32 bytes</span></label>
          <div className="row input-row">
            <input id="challenge" className="code-input" value={challenge} placeholder="64 lowercase hex characters"
              maxLength={64} spellCheck={false} autoComplete="off" onChange={(event) => setChallenge(event.target.value)} />
            <button className="button" type="button" onClick={generateChallenge}>Generate 32B Challenge</button>
          </div>
        </div>
        <div className="field flow-small short-field">
          <label htmlFor="ca-date">CA bundle date <span className="muted">/ optional</span></label>
          <input id="ca-date" type="date" value={caDate} onChange={(event) => setCaDate(event.target.value)} />
        </div>
      </div>
      <section className="panel-body flow payment-section" aria-label="Payment and access">
        <h3>Payment and access</h3>
        <div className="segmented" role="group" aria-label="Access mode">
          <button type="button" aria-pressed={access === "api-key"} onClick={() => setAccess("api-key")}>API Key</button>
          <button type="button" aria-pressed={access === "pay"} onClick={() => setAccess("pay")}>MPP / x402 Machine Pay</button>
        </div>
        {access === "api-key" ? (
          <>
            <div className="field flow-small">
              <div className="row wrap split">
                <label htmlFor="api-key">API key</label>
                <Badge tone={quota?.remaining === "0" ? "bad" : quota?.remaining !== undefined ? "good" : "neutral"}>
                  Quota {quota?.remaining ?? "—"} / {quota?.limit ?? "—"}
                </Badge>
              </div>
              <div className="row input-row">
                <input id="api-key" type="password" disabled={busy} value={key} onChange={(event) => updateKey(event.target.value)} autoComplete="off" />
                <button className="button" type="button" onClick={() => updateKey(DEMO_KEY)} disabled={busy}>Fill demo key</button>
              </div>
            </div>
            <button className="button button-primary" type="button" disabled={busy || (mode === "fixed" && !selected)}
              onClick={() => void run("key")}>Run Observe (API Key)</button>
            <CopyBlock label="API key command" value={commandUrl && commandBody
              ? `curl -i ${commandUrl} \\\n  -H 'Content-Type: application/json' \\\n  -H ${apiKeyArg} \\\n  --data ${commandBody}` : "Select a valid observation to generate the curl command."} />
          </>
        ) : (
          <>
            <div className="row wrap">
              <Badge tone="progress">${amount} USDC</Badge>
              <span className="muted">Base Sepolia · {evidenceKind}</span>
            </div>
            <div className="row wrap">
              <button className="button" type="button" disabled={busy || (mode === "fixed" && !selected)}
                onClick={() => void run("inspect")}>1. Inspect HTTP 402</button>
              <button className="button button-primary" type="button" disabled={busy || (mode === "fixed" && !selected)}
                onClick={() => void run("wallet")}>2. Pay &amp; Observe (Wallet)</button>
            </div>
            {!window.ethereum && <p className="muted">No browser wallet found. Use the terminal command to pay with a configured mppx account.</p>}
            <CopyBlock label="Machine payment command" value={commandUrl && commandBody
              ? `npx mppx ${commandUrl} --protocol auto --include \\\n  --json-body ${commandBody}`
              : "Select a valid observation to generate the npx mppx command."} />
          </>
        )}
        {inputError && <p className="inline-error" role="alert">{inputError}</p>}
      </section>
    </section>
  );
}
