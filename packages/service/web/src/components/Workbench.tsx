import { useEffect, useState } from "react";
import { VARIANT_CONFIG } from "../../../src/config/variant.generated.ts";
import type { ObserveGatewayRequest, PolicyCatalogEntry, ServiceHealthResponse } from "../../../src/types.ts";
import { createChallenge, errorMessage, gatewayUrl } from "../lib/api.ts";
import { Badge, CopyBlock } from "./Shared.tsx";

export type ObserveMode = "key" | "inspect" | "x402" | "mpp";
export type Quota = { remaining: string | undefined; limit: string | undefined };

const DEMO_KEY: string = import.meta.env.VITE_DEMO_API_KEY || "nf_demo_local_key";

function shell(value: string) {
  return "'" + value.replace(/'/g, "'\"'\"'") + "'";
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
  const apiKeyEnabled = health?.auth?.apiKeyEnabled ?? true;
  const x402Enabled = health?.auth?.x402Enabled ?? true;
  const mppEnabled = health?.auth?.mppEnabled ?? true;
  const demoKeyEnabled = health?.auth?.demoKeyEnabled ?? Boolean(health?.sandbox);
  const paymentNetwork = health?.auth?.paymentNetwork;

  const [access, setAccess] = useState<"key" | "x402" | "mpp">("key");
  const [name, setName] = useState(health?.brand?.defaultFeed ?? VARIANT_CONFIG.defaultFeed);
  const [key, setKey] = useState("");
  const [inputError, setInputError] = useState<string>();

  useEffect(() => {
    if (access === "key" && !apiKeyEnabled) {
      if (x402Enabled) setAccess("x402");
      else if (mppEnabled) setAccess("mpp");
    } else if (access === "x402" && !x402Enabled) {
      if (apiKeyEnabled) setAccess("key");
      else if (mppEnabled) setAccess("mpp");
    } else if (access === "mpp" && !mppEnabled) {
      if (apiKeyEnabled) setAccess("key");
      else if (x402Enabled) setAccess("x402");
    }
  }, [access, apiKeyEnabled, mppEnabled, x402Enabled]);

  const selected = policies.find((item) => item.name === name) ?? policies[0];
  const body = selected ? { feed: selected.name, expectedPolicyHash: selected.policyHash } : undefined;
  const commandBody = body ? shell(JSON.stringify(body)) : undefined;
  const commandUrl = shell(new URL(gatewayUrl(baseUrl, "/v1/observe"), window.location.origin).href);
  const amount = access === "x402"
    ? (health?.auth?.x402PriceUsd ?? health?.pricing["zk-nitro-v2"] ?? "0.01")
    : (health?.auth?.mppPriceUsd ?? health?.pricing["zk-nitro-v2"] ?? "0.01");

  function updateKey(value: string) {
    setKey(value);
    onClearQuota();
  }

  async function run(mode: ObserveMode) {
    if (!body) return;
    setInputError(undefined);
    try {
      if (mode === "key" && !key.trim()) throw new Error("Enter an API key.");
      const requestBody = mode === "inspect" ? body : { ...body, challenge: createChallenge() };
      await onRun(mode, requestBody, key.trim(), amount);
    } catch (error) {
      setInputError(errorMessage(error));
    }
  }

  const subtitle = selected
    ? selected.description || [selected.venue, selected.market, selected.priceType].filter(Boolean).join(" · ")
    : undefined;

  return (
    <section className="panel flow" aria-label="Observation workbench">
      <header className="panel-header">
        <div><p className="eyebrow">Live request</p><h2>Observation workbench</h2></div>
        <Badge tone="good">{health?.sandbox ? "Sandbox mode" : "Barretenberg ZK"}</Badge>
      </header>
      <div className="panel-body flow">
        <div className="field flow-small">
          <label htmlFor="feed">Feed</label>
          <select id="feed" value={selected?.name ?? ""} disabled={busy || !selected}
            onChange={(event) => setName(event.target.value)}>
            {!selected && <option value="">No feeds loaded</option>}
            {policies.map((item) => <option value={item.name} key={item.name}>{item.name}</option>)}
          </select>
          {subtitle && <p className="muted">{subtitle}</p>}
          {policyError && <p className="inline-error">{policyError}</p>}
        </div>
      </div>
      <section className="panel-body flow payment-section" aria-label="Payment and access">
        <h3>Authentication</h3>
        <div className="segmented" role="group" aria-label="Access mode">
          {apiKeyEnabled && <button type="button" disabled={busy} aria-pressed={access === "key"} onClick={() => setAccess("key")}>API key</button>}
          {x402Enabled && <button type="button" disabled={busy} aria-pressed={access === "x402"} onClick={() => setAccess("x402")}>x402</button>}
          {mppEnabled && <button type="button" disabled={busy} aria-pressed={access === "mpp"} onClick={() => setAccess("mpp")}>MPP</button>}
        </div>
        {access === "key" && apiKeyEnabled ? (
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
                {demoKeyEnabled && (
                  <button className="button" type="button" onClick={() => updateKey(DEMO_KEY)} disabled={busy}>Fill demo key</button>
                )}
              </div>
            </div>
            <button className="button button-primary" type="button" disabled={busy || !body} onClick={() => void run("key")}>
              Prove observation
            </button>
            <CopyBlock label="API key command" value={commandBody
              ? `curl -i ${commandUrl} -H 'Content-Type: application/json' -H 'X-API-Key: YOUR_API_KEY' --data ${commandBody}`
              : "Select a feed to generate the curl command."} />
          </>
        ) : (x402Enabled || mppEnabled) ? (
          <>
            <div className="row wrap">
              <Badge tone="progress">{"$"}{amount} {paymentNetwork?.symbol ?? "USDC"}</Badge>
              <span className="muted">{paymentNetwork?.name ?? "Base Sepolia"}</span>
            </div>
            <div className="row wrap">
              <button className="button" type="button" disabled={busy || !body} onClick={() => void run("inspect")}>Inspect HTTP 402</button>
              <button className="button button-primary" type="button" disabled={busy || !body} onClick={() => void run(access)}>
                Pay and prove observation
              </button>
            </div>
            {!window.ethereum && <p className="muted">Connect an EVM wallet or use the terminal command.</p>}
            <CopyBlock label="Machine payment command" value={commandBody
              ? `npx mppx ${commandUrl} --protocol ${access} --include --json-body ${commandBody}`
              : "Select a feed to generate the mppx command."} />
          </>
        ) : (
          <p className="muted">All authentication methods are disabled in Admin settings.</p>
        )}
        {inputError && <p className="inline-error" role="alert">{inputError}</p>}
      </section>
    </section>
  );
}
