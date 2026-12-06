import { GlassButton } from "@/components/liquid-glass/glass-button";
import { GlassInput } from "@/components/liquid-glass/glass-input";
import { GlassSlideToConfirm } from "@/components/liquid-glass/glass-slide-to-confirm";
import { GlassTabs } from "@/components/liquid-glass/glass-tabs";
import { useState } from "react";
import { VARIANT_CONFIG } from "../../../src/config/variant.generated.ts";
import type { ObserveGatewayRequest, PolicyCatalogEntry, ServiceHealthResponse } from "../../../src/types.ts";
import { accessOptions, selectAccess } from "../lib/access-options.ts";
import type { AccessMode } from "../lib/access-options.ts";
import { createChallenge, errorMessage, gatewayUrl } from "../lib/api.ts";
import { marketLabel } from "../lib/markets.ts";
import { Spinner } from "./Activity.tsx";
import { KeyIcon } from "./Icons.tsx";
import { MarketPicker } from "./MarketPicker.tsx";
import { Badge, CodeBlock, CopyBlock } from "./Shared.tsx";
import { Alert, AlertDescription } from "./ui/alert.tsx";
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "./ui/card.tsx";
import { Label } from "./ui/label.tsx";

export type ObserveMode = AccessMode | "inspect";
export type Quota = { remaining: string | undefined; limit: string | undefined };

const PUBLIC_DEMO_KEY: string = import.meta.env.VITE_DEMO_API_KEY || "";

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
  onRun: (mode: ObserveMode, body: ObserveGatewayRequest, key: string, maxAmount: string) => Promise<boolean>;
}) {
  const options = accessOptions(health?.auth);
  const demoKey = health?.auth?.demoKeyEnabled ? (health.sandbox ? "nf_demo_local_key" : PUBLIC_DEMO_KEY) : "";
  const paymentNetwork = health?.auth?.paymentNetwork;
  const noWalletPayments = health?.auth?.paymentsConfigured === false;

  const [section, setSection] = useState<"configure" | "policy" | "cli">("configure");
  const [preferredAccess, setPreferredAccess] = useState<AccessMode>("key");
  const [lastMode, setLastMode] = useState<ObserveMode>();
  const [name, setName] = useState(health?.brand?.defaultFeed ?? VARIANT_CONFIG.defaultFeed);
  const [key, setKey] = useState("");
  const [inputError, setInputError] = useState<string>();

  const access = selectAccess(options, preferredAccess);
  const selected = policies.find((item) => item.name === name) ?? policies[0];
  const body = selected ? { feed: selected.name, expectedPolicyHash: selected.policyHash } : undefined;
  const commandBody = body ? shell(JSON.stringify(body)) : undefined;
  const commandUrl = shell(new URL(gatewayUrl(baseUrl, "/v1/observe"), window.location.origin).href);
  const amount = access === "x402"
    ? (health?.auth?.x402PriceUsd ?? health?.pricing["zk-nitro-v3"] ?? "0.01")
    : (health?.auth?.mppPriceUsd ?? health?.pricing["zk-nitro-v3"] ?? "0.01");

  function updateKey(value: string) {
    setKey(value);
    onClearQuota();
  }

  async function run(mode: ObserveMode) {
    if (!body) return false;
    setInputError(undefined);
    try {
      if (mode === "key" && !key.trim()) throw new Error("Enter an API key.");
      const requestBody = mode === "inspect" ? body : { ...body, challenge: createChallenge() };
      setLastMode(mode);
      return await onRun(mode, requestBody, key.trim(), amount);
    } catch (error) {
      setInputError(errorMessage(error));
      return false;
    }
  }

  async function confirm(mode: AccessMode) {
    if (!await run(mode)) throw new Error("The query did not complete.");
  }

  return (
    <Card aria-labelledby="workbench-title" className="bg-card/85 py-0 backdrop-blur-sm">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 border-b border-border/60 px-5 py-4 sm:px-6">
        <div className="grid gap-1">
          <p className="font-mono text-xs tracking-wide text-muted-foreground uppercase">01 / Request</p>
          <CardTitle id="workbench-title" className="font-display text-xl tracking-tight">Configure an observation</CardTitle>
        </div>
        <Badge tone={health?.sandbox ? "neutral" : "good"}>{health?.sandbox ? "Sandbox mode" : "Nitro proof"}</Badge>
      </CardHeader>

      <CardContent className="grid min-w-0 gap-5 px-5 py-5 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-muted/35 p-4">
          <div className="grid min-w-0 gap-0.5">
            <p className="font-medium">{selected ? `${selected.pair.toUpperCase()} · ${marketLabel(selected.market)}` : "No feed selected"}</p>
            {selected && <p className="text-sm text-muted-foreground">{marketLabel(selected.venue)} · {marketLabel(selected.priceType)}</p>}
          </div>
          <MarketPicker catalog={policies} selected={selected} disabled={busy} onSelect={(feed) => setName(feed.name)} />
        </div>

        {policyError && (
          <Alert variant="destructive">
            <AlertDescription>{policyError}</AlertDescription>
          </Alert>
        )}

        <GlassTabs
          aria-label="Request inspector views"
          size="sm"
          className="w-fit"
          value={section}
          onValueChange={setSection}
          options={[
            { value: "configure", label: "Access & auth" },
            { value: "policy", label: "Feed policy" },
            { value: "cli", label: "CLI command" },
          ]}
        />

        {section === "configure" && (
          <div className="grid min-w-0 gap-4">
            {options.length > 0 && (
              <div className="grid gap-2">
                <Label>Access method</Label>
                <GlassTabs
                  aria-label="Access method"
                  size="md"
                  className={busy ? "w-fit pointer-events-none opacity-60" : "w-fit"}
                  value={access ?? null}
                  onValueChange={(val) => {
                    setPreferredAccess(val);
                    setInputError(undefined);
                  }}
                  options={options.map(({ value, label }) => ({ value, label }))}
                />
              </div>
            )}

            {access === "key" ? (
              <div className="grid min-w-0 gap-2.5">
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <Label htmlFor="api-key">API key</Label>
                  <Badge tone={quota?.remaining === "0" ? "bad" : quota?.remaining !== undefined ? "good" : "neutral"}>
                    Quota {quota?.remaining ?? "—"} / {quota?.limit ?? "—"}
                  </Badge>
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap">
                  <GlassInput
                    id="api-key"
                    type="password"
                    size="lg"
                    start={<KeyIcon className="size-4" />}
                    placeholder="Enter API key"
                    clearLabel="Clear API key"
                    disabled={busy}
                    value={key}
                    onValueChange={(next) => updateKey(next)}
                    autoComplete="off"
                    className="w-full min-w-0 flex-1"
                  />
                  {demoKey && (
                    <GlassButton size="lg" material="clear" type="button" onClick={() => updateKey(demoKey)} disabled={busy}>
                      Use demo key
                    </GlassButton>
                  )}
                </div>
              </div>
            ) : access ? (
              <div className="grid min-w-0 gap-3 rounded-2xl border border-border/70 bg-muted/40 p-4">
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <Badge tone="progress">{"$"}{amount} {paymentNetwork?.symbol ?? "USDC"}</Badge>
                  <span className="wrap-anywhere text-sm text-muted-foreground">{paymentNetwork?.name ?? "Base Sepolia"}</span>
                </div>
                {noWalletPayments
                  ? <p className="text-sm text-muted-foreground">Wallet payments are not configured on this gateway.</p>
                  : !window.ethereum && <p className="text-sm text-muted-foreground">Connect an EVM wallet or copy the terminal command under CLI command.</p>}
              </div>
            ) : (
              <p className="wrap-anywhere text-sm text-muted-foreground">All authentication methods are disabled in Admin settings.</p>
            )}

            {inputError && (
              <Alert variant="destructive">
                <AlertDescription>{inputError}</AlertDescription>
              </Alert>
            )}
          </div>
        )}

        {section === "policy" && (
          selected ? (
            <div className="grid min-w-0 gap-3">
              <p className="wrap-anywhere rounded-xl border bg-muted/40 px-3.5 py-2 font-mono text-xs">{selected.method} {selected.url}</p>
              <div className="max-h-72 overflow-auto">
                <CodeBlock value={selected.policy} />
              </div>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">Select a feed to inspect its deterministic policy.</p>
          )
        )}

        {section === "cli" && (
          access === "key" ? (
            <CopyBlock
              label="cURL (API key)"
              value={commandBody
                ? `curl -i ${commandUrl} -H 'Content-Type: application/json' -H 'X-API-Key: YOUR_API_KEY' --data ${commandBody}`
                : "Select a feed to generate the curl command."}
            />
          ) : access ? (
            <CopyBlock
              label={`mppx (${access})`}
              value={commandBody
                ? `npx mppx ${commandUrl} --protocol ${access} --include --json-body ${commandBody}`
                : "Select a feed to generate the mppx command."}
            />
          ) : (
            <p className="text-sm text-muted-foreground">Enable an access method in Admin to generate CLI commands.</p>
          )
        )}
      </CardContent>

      {(access === "key" || access === "x402" || access === "mpp") && (
        <CardFooter className="grid gap-3 border-t border-border/60 px-5 py-4 sm:px-6">
          {access === "key" ? (
            <div className="grid w-full gap-1.5">
              <GlassSlideToConfirm
                size="md"
                shimmer
                hint={false}
                disabled={!body || !key.trim() || (busy && lastMode !== "key")}
                fillClassName="bg-primary text-primary-foreground"
                pendingLabel="Querying"
                successLabel={health?.sandbox ? "Result ready" : "Proof ready"}
                errorLabel="Try again"
                resetAfter={2600}
                className="w-full"
                onConfirm={() => confirm("key")}
              >
                Slide to query
              </GlassSlideToConfirm>
              <p className="text-xs text-muted-foreground">Slide to confirm, or press End with the control focused.</p>
            </div>
          ) : (
            <div className="grid w-full gap-3">
              <GlassSlideToConfirm
                size="md"
                shimmer
                hint={false}
                disabled={!body || noWalletPayments || (busy && lastMode !== access)}
                fillClassName="bg-primary text-primary-foreground"
                pendingLabel="Querying"
                successLabel="Proof ready"
                errorLabel="Try again"
                resetAfter={2600}
                className="w-full"
                onConfirm={() => confirm(access)}
              >
                Slide to pay and query
              </GlassSlideToConfirm>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">Slide to authorize, or inspect terms first.</p>
                <GlassButton size="md" material="clear" type="button" disabled={busy || !body} onClick={() => void run("inspect")}>
                  {busy && lastMode === "inspect" && <Spinner />}
                  Inspect payment terms
                </GlassButton>
              </div>
            </div>
          )}
        </CardFooter>
      )}
    </Card>
  );
}
