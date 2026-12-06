import { GlassButton } from "@/components/liquid-glass/glass-button";
import { GlassInput } from "@/components/liquid-glass/glass-input";
import { GlassSelect } from "@/components/liquid-glass/glass-select";
import { GlassSlideToConfirm } from "@/components/liquid-glass/glass-slide-to-confirm";
import { GlassTabs } from "@/components/liquid-glass/glass-tabs";
import { useEffect, useRef, useState } from "react";
import type { ChangeEvent } from "react";
import { VARIANT_CONFIG } from "../../../src/config/variant.generated.ts";
import { computeFeedId, validateAndHashPolicy } from "../../../src/protocol/policy.ts";
import type { FeedPolicy, ObserveGatewayRequest, PolicyCatalogEntry, ServiceHealthResponse } from "../../../src/types.ts";
import { accessOptions, selectAccess } from "../lib/access-options.ts";
import type { AccessMode } from "../lib/access-options.ts";
import { createChallenge, errorMessage, gatewayUrl } from "../lib/api.ts";
import { CURL_CAEXTRACT_URL, parseCustomCaPem } from "../lib/ca.ts";
import type { ParsedCustomCa } from "../lib/ca.ts";
import { marketLabel, normalizeMarketType } from "../lib/markets.ts";
import type { ResolvedMarketSelection } from "../lib/markets.ts";
import { Spinner } from "./Activity.tsx";
import { ArrowUpRightIcon, KeyIcon } from "./Icons.tsx";
import { MarketPicker } from "./MarketPicker.tsx";
import { Badge, CodeBlock, CopyBlock } from "./Shared.tsx";
import { Alert, AlertDescription } from "./ui/alert.tsx";
import { Button } from "./ui/button.tsx";
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "./ui/card.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { Textarea } from "./ui/textarea.tsx";

export type ObserveMode = AccessMode | "inspect";
export type Quota = { remaining: string | undefined; limit: string | undefined };

const PUBLIC_DEMO_KEY: string = import.meta.env.VITE_DEMO_API_KEY || "";

const DEFAULT_CUSTOM_API_DRAFT = {
  name: "custom-https-api",
  method: "GET" as "GET" | "POST",
  url: "https://api.binance.com/api/v3/ticker/price?symbol=ETHUSDT",
  bodyText: "",
  fieldName: "price",
  fieldType: "u128",
  fieldScale: "8",
  fieldExpr: "dec($.price, 8)",
};

function shell(value: string) {
  return "'" + value.replace(/'/g, "'\"'\"'") + "'";
}

function catalogToSelection(entry: PolicyCatalogEntry): ResolvedMarketSelection {
  return {
    source: "catalog",
    catalogFeed: entry,
    name: entry.name,
    market: normalizeMarketType(entry.market) === "spot" ? "spot" : "perp",
    pair: entry.pair.toUpperCase(),
    venue: entry.venue,
    priceType: entry.priceType,
    method: entry.method,
    url: entry.url,
    policy: entry.policy,
    policyHash: entry.policyHash,
  };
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
  const demoKey = health?.auth?.demoKey ?? (health?.auth?.demoKeyEnabled ? (health.sandbox ? "nf_demo_local_key" : PUBLIC_DEMO_KEY) : "");
  const publicNoAuth = Boolean(health?.auth?.publicDemoNoAuth ?? (health?.auth?.demoKeyEnabled && !health?.auth?.paymentsConfigured));
  const paymentNetwork = health?.auth?.paymentNetwork;
  const noWalletPayments = health?.auth?.paymentsConfigured === false;
  const inlineAllowed = health?.auth?.allowInlinePolicies ?? VARIANT_CONFIG.defaults.allowInlinePolicies;

  const [sourceMode, setSourceMode] = useState<"market" | "custom">("market");
  const [section, setSection] = useState<"configure" | "ca" | "policy" | "cli">("configure");
  const [preferredAccess, setPreferredAccess] = useState<AccessMode>("key");
  const [lastMode, setLastMode] = useState<ObserveMode>();
  const [selection, setSelection] = useState<ResolvedMarketSelection>();
  const [key, setKey] = useState("");
  const autoFilledDemoRef = useRef(false);
  const [inputError, setInputError] = useState<string>();

  useEffect(() => {
    if (demoKey && !autoFilledDemoRef.current && !key) {
      autoFilledDemoRef.current = true;
      setKey(demoKey);
    }
  }, [demoKey, key]);

  // Custom API policy builder state
  const [customInputKind, setCustomInputKind] = useState<"builder" | "json">("builder");
  const [customName, setCustomName] = useState(DEFAULT_CUSTOM_API_DRAFT.name);
  const [customMethod, setCustomMethod] = useState<"GET" | "POST">(DEFAULT_CUSTOM_API_DRAFT.method);
  const [customUrl, setCustomUrl] = useState(DEFAULT_CUSTOM_API_DRAFT.url);
  const [customBodyText, setCustomBodyText] = useState(DEFAULT_CUSTOM_API_DRAFT.bodyText);
  const [customFieldName, setCustomFieldName] = useState(DEFAULT_CUSTOM_API_DRAFT.fieldName);
  const [customFieldType, setCustomFieldType] = useState(DEFAULT_CUSTOM_API_DRAFT.fieldType);
  const [customFieldScale, setCustomFieldScale] = useState(DEFAULT_CUSTOM_API_DRAFT.fieldScale);
  const [customFieldExpr, setCustomFieldExpr] = useState(DEFAULT_CUSTOM_API_DRAFT.fieldExpr);
  const [customJsonText, setCustomJsonText] = useState("");
  const [customResolved, setCustomResolved] = useState<{ policy: FeedPolicy; policyHash: string }>();
  const [customPolicyError, setCustomPolicyError] = useState<string>();

  // CA bundle selection state (default pinned latest from curl.se; optional custom .pem upload)
  const [caMode, setCaMode] = useState<"pinned" | "custom">("pinned");
  const [customCaText, setCustomCaText] = useState("");
  const [customCaFileName, setCustomCaFileName] = useState<string>();
  const [parsedCustomCa, setParsedCustomCa] = useState<ParsedCustomCa>();
  const [customCaError, setCustomCaError] = useState<string>();

  const defaultCatalogEntry = policies.find((item) => item.name === (health?.brand?.defaultFeed ?? VARIANT_CONFIG.defaultFeed)) ?? policies[0];
  const activeMarket = selection ?? (defaultCatalogEntry ? catalogToSelection(defaultCatalogEntry) : undefined);

  // Build and validate custom API policy live whenever in Custom API mode
  useEffect(() => {
    if (sourceMode !== "custom") return;
    let cancelled = false;
    void (async () => {
      try {
        let draft: Record<string, unknown>;
        if (customInputKind === "json") {
          const parsed = JSON.parse(customJsonText) as Record<string, unknown>;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("Policy JSON must be an object.");
          }
          const name = typeof parsed["name"] === "string" ? parsed["name"] : "";
          draft = {
            ...parsed,
            feedId: typeof parsed["feedId"] === "string" && /^[0-9a-f]{64}$/.test(parsed["feedId"])
              ? parsed["feedId"]
              : await computeFeedId(name),
          };
        } else {
          const slug = customName.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
          if (!slug) throw new Error("Provide a feed name (lowercase letters, digits, hyphens).");
          const feedId = await computeFeedId(slug);
          const request: Record<string, unknown> = { method: customMethod, url: customUrl.trim() };
          if (customMethod === "POST" && customBodyText.trim()) {
            request["headers"] = { "content-type": ["application/json"] };
            request["body"] = JSON.parse(customBodyText);
          }
          const outputField: Record<string, unknown> = {
            name: customFieldName.trim() || "value",
            type: customFieldType,
            expr: customFieldExpr.trim(),
          };
          if (/^[ui]\d+$/.test(customFieldType) && customFieldScale.trim() !== "") {
            outputField["scale"] = Number(customFieldScale);
          } else if (customFieldType === "utf8") {
            outputField["maxLen"] = 64;
          }
          draft = {
            version: 1,
            name: slug,
            feedId,
            request,
            output: [outputField],
            time: { mode: "fetch", maxRequestDurationMs: 10000 },
          };
        }
        const validated = await validateAndHashPolicy(draft);
        if (!cancelled) {
          setCustomResolved(validated);
          setCustomPolicyError(undefined);
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setCustomResolved(undefined);
          setCustomPolicyError(err instanceof Error ? err.message : "Invalid policy definition.");
        }
      }
    })();
    return () => { cancelled = true; };
  }, [
    sourceMode, customInputKind, customJsonText, customName, customMethod, customUrl,
    customBodyText, customFieldName, customFieldType, customFieldScale, customFieldExpr,
  ]);

  // Parse and validate custom CA PEM live
  useEffect(() => {
    if (caMode !== "custom") return;
    if (!customCaText.trim()) {
      setParsedCustomCa(undefined);
      setCustomCaError(undefined);
      return;
    }
    let cancelled = false;
    void parseCustomCaPem(customCaText).then(
      (res) => {
        if (!cancelled) {
          setParsedCustomCa(res);
          setCustomCaError(undefined);
        }
      },
      (err: unknown) => {
        if (!cancelled) {
          setParsedCustomCa(undefined);
          setCustomCaError(err instanceof Error ? err.message : "Invalid PEM certificate bundle.");
        }
      },
    );
    return () => { cancelled = true; };
  }, [caMode, customCaText]);

  const access = selectAccess(options, preferredAccess);
  const pinnedCaHash = VARIANT_CONFIG.trustedCaHashes[0] ?? "";
  const pinnedCaDate = VARIANT_CONFIG.caDate;

  const activePolicy = sourceMode === "custom" ? customResolved?.policy : activeMarket?.policy;
  const activePolicyHash = sourceMode === "custom" ? customResolved?.policyHash : activeMarket?.policyHash;

  const caFields: Partial<ObserveGatewayRequest> = caMode === "custom" && parsedCustomCa
    ? { caPem: parsedCustomCa.pem, expectedCaHash: parsedCustomCa.sha256 }
    : {};

  let body: ObserveGatewayRequest | undefined;
  if (caMode !== "custom" || parsedCustomCa) {
    if (sourceMode === "custom") {
      if (customResolved) {
        body = { policy: customResolved.policy, expectedPolicyHash: customResolved.policyHash, ...caFields };
      }
    } else if (activeMarket) {
      body = activeMarket.source === "catalog"
        ? { feed: activeMarket.name, expectedPolicyHash: activeMarket.policyHash, ...caFields }
        : { policy: activeMarket.policy, expectedPolicyHash: activeMarket.policyHash, ...caFields };
    }
  }

  const cliBodyForDisplay = body && body.caPem
    ? { ...body, caPem: "<PASTE_OR_UPLOAD_PEM_CONTENTS>" }
    : body;
  const commandBody = cliBodyForDisplay ? shell(JSON.stringify(cliBodyForDisplay)) : undefined;
  const commandUrl = shell(new URL(gatewayUrl(baseUrl, "/v1/observe"), window.location.origin).href);
  const amount = access === "x402"
    ? (health?.auth?.x402PriceUsd ?? health?.pricing["zk-nitro-v3"] ?? "0.01")
    : (health?.auth?.mppPriceUsd ?? health?.pricing["zk-nitro-v3"] ?? "0.01");

  function updateKey(value: string) {
    setKey(value);
    onClearQuota();
  }

  async function handleCaFileUpload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setCustomCaFileName(file.name);
    setCustomCaText(text);
    setCaMode("custom");
  }

  async function run(mode: ObserveMode) {
    if (!body) return false;
    setInputError(undefined);
    try {
      if (mode === "key" && !key.trim() && !publicNoAuth) throw new Error("Enter an API key.");
      if (caMode === "custom" && !parsedCustomCa) throw new Error(customCaError ?? "Upload or paste a valid CA .pem bundle.");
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
        <div className="flex flex-wrap items-center gap-2">
          <GlassTabs
            aria-label="Request source"
            size="sm"
            className="w-fit"
            value={sourceMode}
            onValueChange={(val) => {
              if (val === "custom" && !customJsonText && activePolicy) {
                setCustomJsonText(JSON.stringify(activePolicy, null, 2));
              }
              setSourceMode(val === "custom" ? "custom" : "market");
            }}
            options={[
              { value: "market", label: "Markets" },
              ...(inlineAllowed ? [{ value: "custom", label: "Custom API" }] : []),
            ]}
          />
          <Badge tone={health?.sandbox ? "neutral" : "good"}>{health?.sandbox ? "Sandbox mode" : "Nitro proof"}</Badge>
        </div>
      </CardHeader>

      <CardContent className="grid min-w-0 gap-5 px-5 py-5 sm:px-6">
        {sourceMode === "market" ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-muted/35 p-4">
            <div className="grid min-w-0 gap-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <p className="font-medium">
                  {activeMarket ? `${activeMarket.pair} · ${marketLabel(activeMarket.market)}` : "No feed selected"}
                </p>
                {activeMarket?.source === "dynamic" && <Badge tone="neutral">Inline policy</Badge>}
              </div>
              {activeMarket && (
                <p className="text-sm text-muted-foreground">
                  {marketLabel(activeMarket.venue)} · {marketLabel(activeMarket.priceType)}
                </p>
              )}
            </div>
            <MarketPicker
              catalog={policies}
              selected={activeMarket}
              disabled={busy}
              onSelect={(next) => setSelection(next)}
            />
          </div>
        ) : (
          <div className="grid min-w-0 gap-4 rounded-2xl border border-border bg-muted/30 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-medium">Custom HTTPS API request</p>
              <GlassTabs
                aria-label="Custom policy editor mode"
                size="sm"
                className="w-fit"
                value={customInputKind}
                onValueChange={(next) => {
                  if (next === "json" && customResolved) {
                    setCustomJsonText(JSON.stringify(customResolved.policy, null, 2));
                  }
                  setCustomInputKind(next === "json" ? "json" : "builder");
                }}
                options={[
                  { value: "builder", label: "Form" },
                  { value: "json", label: "Policy JSON" },
                ]}
              />
            </div>

            {customInputKind === "builder" ? (
              <div className="grid gap-3">
                <div className="grid gap-3 sm:grid-cols-[8rem_minmax(0,1fr)]">
                  <GlassSelect
                    label="Method"
                    className="w-full"
                    tempo="quick"
                    value={customMethod}
                    options={[
                      { value: "GET", label: "GET" },
                      { value: "POST", label: "POST" },
                    ]}
                    onValueChange={(next) => { if (next === "GET" || next === "POST") setCustomMethod(next); }}
                  />
                  <div className="grid gap-1.5">
                    <Label htmlFor="custom-api-url">HTTPS URL</Label>
                    <Input
                      id="custom-api-url"
                      value={customUrl}
                      onChange={(e) => setCustomUrl(e.target.value)}
                      placeholder="https://api.example.com/v1/ticker"
                      disabled={busy}
                    />
                  </div>
                </div>

                {customMethod === "POST" && (
                  <div className="grid gap-1.5">
                    <Label htmlFor="custom-api-body">JSON Request Body</Label>
                    <Textarea
                      id="custom-api-body"
                      rows={3}
                      className="font-mono text-xs"
                      value={customBodyText}
                      onChange={(e) => setCustomBodyText(e.target.value)}
                      placeholder='{"type":"metaAndAssetCtxs"}'
                      disabled={busy}
                    />
                  </div>
                )}

                <div className="grid gap-3 sm:grid-cols-3">
                  <div className="grid gap-1.5">
                    <Label htmlFor="custom-field-name">Output field</Label>
                    <Input id="custom-field-name" value={customFieldName} onChange={(e) => setCustomFieldName(e.target.value)} disabled={busy} />
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor="custom-field-type">Type</Label>
                    <Input id="custom-field-type" value={customFieldType} onChange={(e) => setCustomFieldType(e.target.value)} placeholder="u128 or utf8" disabled={busy} />
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor="custom-field-scale">Scale (for ints)</Label>
                    <Input id="custom-field-scale" value={customFieldScale} onChange={(e) => setCustomFieldScale(e.target.value)} placeholder="8" disabled={busy} />
                  </div>
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="grid gap-1.5">
                    <Label htmlFor="custom-field-expr">Extraction expression</Label>
                    <Input
                      id="custom-field-expr"
                      className="font-mono text-xs"
                      value={customFieldExpr}
                      onChange={(e) => setCustomFieldExpr(e.target.value)}
                      placeholder="dec($.price, 8)"
                      disabled={busy}
                    />
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor="custom-feed-name">Policy slug</Label>
                    <Input id="custom-feed-name" value={customName} onChange={(e) => setCustomName(e.target.value)} disabled={busy} />
                  </div>
                </div>
              </div>
            ) : (
              <div className="grid gap-1.5">
                <Label htmlFor="custom-policy-json">FeedPolicy JSON (feedId is auto-computed if omitted)</Label>
                <Textarea
                  id="custom-policy-json"
                  rows={10}
                  className="font-mono text-xs"
                  value={customJsonText}
                  onChange={(e) => setCustomJsonText(e.target.value)}
                  disabled={busy}
                />
              </div>
            )}

            {customPolicyError && (
              <Alert variant="destructive">
                <AlertDescription>{customPolicyError}</AlertDescription>
              </Alert>
            )}
          </div>
        )}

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
            { value: "ca", label: caMode === "custom" ? "CA bundle (custom)" : "CA bundle" },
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
                  <Label htmlFor="api-key">{publicNoAuth ? "API key (optional in public demo)" : "API key"}</Label>
                  {publicNoAuth || (demoKey && key === demoKey) ? (
                    <Badge tone="good">Public demo · Unrestricted</Badge>
                  ) : (
                    <Badge tone={quota?.remaining === "0" ? "bad" : quota?.remaining !== undefined ? "good" : "neutral"}>
                      Quota {quota?.remaining ?? "—"} / {quota?.limit ?? "—"}
                    </Badge>
                  )}
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap">
                  <GlassInput
                    id="api-key"
                    type="password"
                    size="lg"
                    start={<KeyIcon className="size-4" />}
                    placeholder={publicNoAuth ? "Optional — public demo works without a key" : "Enter API key"}
                    clearLabel="Clear API key"
                    disabled={busy}
                    value={key}
                    onValueChange={(next) => updateKey(next)}
                    autoComplete="off"
                    className="w-full min-w-0 flex-1"
                  />
                  {demoKey && (
                    <GlassButton size="lg" material="clear" type="button" onClick={() => updateKey(demoKey)} disabled={busy}>
                      Fill demo key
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

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/60 bg-muted/25 px-3.5 py-2.5 text-xs">
              <span className="text-muted-foreground">
                TLS CA bundle:{" "}
                {caMode === "custom" && parsedCustomCa
                  ? <strong className="text-foreground">Custom ({parsedCustomCa.certCount} certs · {parsedCustomCa.sha256.slice(0, 12)}…)</strong>
                  : <strong className="text-foreground">Pinned curl.se {pinnedCaDate} ({pinnedCaHash.slice(0, 12)}…)</strong>}
              </span>
              <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={() => setSection("ca")}>
                Configure CA
              </Button>
            </div>

            {inputError && (
              <Alert variant="destructive">
                <AlertDescription>{inputError}</AlertDescription>
              </Alert>
            )}
          </div>
        )}

        {section === "ca" && (
          <div className="grid min-w-0 gap-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <GlassTabs
                aria-label="CA bundle mode"
                size="sm"
                className="w-fit"
                value={caMode}
                onValueChange={(next) => setCaMode(next === "custom" ? "custom" : "pinned")}
                options={[
                  { value: "pinned", label: `Pinned latest (${pinnedCaDate})` },
                  { value: "custom", label: "Custom .pem upload" },
                ]}
              />
              <a
                href={CURL_CAEXTRACT_URL}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
              >
                Get CA bundles from curl.se
                <ArrowUpRightIcon className="size-3.5" />
              </a>
            </div>

            {caMode === "pinned" ? (
              <div className="grid gap-2 rounded-2xl border border-border/70 bg-muted/35 p-4 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-foreground">Default pinned Mozilla CA bundle</span>
                  <Badge tone="good">curl.se · {pinnedCaDate}</Badge>
                </div>
                <p className="break-all font-mono text-muted-foreground">SHA-256: {pinnedCaHash}</p>
                <p className="text-muted-foreground">
                  The Nitro enclave validates the upstream TLS 1.3 chain against this pinned bundle and commits its SHA-256 into the Groth16 proof.
                </p>
              </div>
            ) : (
              <div className="grid gap-3 rounded-2xl border border-border/70 bg-muted/35 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label htmlFor="custom-ca-file">Upload a CA bundle (.pem / .crt)</Label>
                  {customCaFileName && <Badge tone="neutral">{customCaFileName}</Badge>}
                </div>
                <Input
                  id="custom-ca-file"
                  type="file"
                  accept=".pem,.crt,.cer,application/x-pem-file,text/plain"
                  disabled={busy}
                  onChange={(e) => void handleCaFileUpload(e)}
                />
                <div className="grid gap-1.5">
                  <Label htmlFor="custom-ca-paste">Or paste PEM certificates directly</Label>
                  <Textarea
                    id="custom-ca-paste"
                    rows={4}
                    className="font-mono text-xs"
                    placeholder="-----BEGIN CERTIFICATE-----&#10;...&#10;-----END CERTIFICATE-----"
                    value={customCaText}
                    onChange={(e) => {
                      setCustomCaFileName(undefined);
                      setCustomCaText(e.target.value);
                    }}
                    disabled={busy}
                  />
                </div>
                {parsedCustomCa && (
                  <div className="grid gap-1 rounded-xl border border-border/60 bg-background/60 px-3 py-2 text-xs">
                    <span className="font-medium text-foreground">
                      Valid PEM ({parsedCustomCa.certCount} certificate{parsedCustomCa.certCount === 1 ? "" : "s"}, {(parsedCustomCa.bytes / 1024).toFixed(1)} KiB)
                    </span>
                    <span className="break-all font-mono text-muted-foreground">SHA-256: {parsedCustomCa.sha256}</span>
                  </div>
                )}
                {customCaError && (
                  <Alert variant="destructive">
                    <AlertDescription>{customCaError}</AlertDescription>
                  </Alert>
                )}
                <p className="text-xs text-muted-foreground">
                  Download official dated Mozilla CA bundles from{" "}
                  <a href={CURL_CAEXTRACT_URL} target="_blank" rel="noreferrer" className="underline">
                    curl.se/docs/caextract.html
                  </a>
                  . Custom CA bundles are committed by SHA-256 inside the Groth16 proof so verifiers check the exact bundle used.
                </p>
              </div>
            )}
          </div>
        )}

        {section === "policy" && (
          activePolicy ? (
            <div className="grid min-w-0 gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-muted/40 px-3.5 py-2 font-mono text-xs">
                <span className="wrap-anywhere">{activePolicy.request.method} {activePolicy.request.url}</span>
                {activePolicyHash && <span className="text-muted-foreground">{activePolicyHash.slice(0, 12)}…</span>}
              </div>
              <div className="max-h-72 overflow-auto">
                <CodeBlock value={activePolicy} />
              </div>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">Select a market or configure a valid custom API policy to inspect it.</p>
          )
        )}

        {section === "cli" && (
          access === "key" ? (
            <CopyBlock
              label={publicNoAuth ? "cURL (public demo — no auth required)" : "cURL (API key)"}
              value={commandBody
                ? publicNoAuth
                  ? `curl -i ${commandUrl} -H 'Content-Type: application/json' --data ${commandBody}`
                  : `curl -i ${commandUrl} -H 'Content-Type: application/json' -H 'X-API-Key: ${demoKey || "YOUR_API_KEY"}' --data ${commandBody}`
                : "Configure a valid request to generate the curl command."}
            />
          ) : access ? (
            <CopyBlock
              label={`mppx (${access})`}
              value={commandBody
                ? `npx mppx ${commandUrl} --protocol ${access} --include --json-body ${commandBody}`
                : "Configure a valid request to generate the mppx command."}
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
                disabled={!body || (!publicNoAuth && !key.trim()) || (busy && lastMode !== "key")}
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
