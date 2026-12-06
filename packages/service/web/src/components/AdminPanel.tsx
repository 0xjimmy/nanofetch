import { GlassButton } from "@/components/liquid-glass/glass-button";
import { GlassCard } from "@/components/liquid-glass/glass-card";
import { GlassInput } from "@/components/liquid-glass/glass-input";
import { GlassSelect } from "@/components/liquid-glass/glass-select";
import { GlassTabs } from "@/components/liquid-glass/glass-tabs";
import { useCallback, useEffect, useState } from "react";
import type { PaymentNetworkPreset, PolicyCatalogEntry } from "../../../src/types.ts";
import {
  createAdminApiKey,
  deleteAdminApiKey,
  deleteAdminPolicy,
  getAdminOverview,
  getAuthConfig,
  patchAdminApiKey,
  requestEmailSignIn,
  runPasskeyFlow,
  saveAdminSettings,
  signOutAdmin,
  toggleAdminPolicy,
  upsertAdminPolicy,
} from "../lib/admin-api.ts";
import type { AdminOverview, AuthPublicConfig } from "../lib/admin-api.ts";
import { errorMessage } from "../lib/api.ts";
import { LoadingStatus, Spinner } from "./Activity.tsx";
import { LockIcon, RefreshIcon } from "./Icons.tsx";
import { Badge, CopyBlock } from "./Shared.tsx";
import { Alert, AlertDescription } from "./ui/alert.tsx";
import { Button } from "./ui/button.tsx";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "./ui/card.tsx";
import { Input } from "./ui/input.tsx";
import { Label } from "./ui/label.tsx";
import { Separator } from "./ui/separator.tsx";
import { Switch } from "./ui/switch.tsx";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table.tsx";
import { Textarea } from "./ui/textarea.tsx";

const DRAFT_POLICY_TEMPLATE = JSON.stringify({
  version: 1,
  name: "custom-example-feed",
  description: "Example custom HTTPS JSON observation",
  request: {
    method: "GET",
    url: "https://api.binance.com/api/v3/ticker/price?symbol=ETHUSDT",
  },
  output: [
    { name: "symbol", type: "utf8", maxLen: 16, expr: "$.symbol" },
    { name: "price", type: "u128", scale: 8, expr: "dec($.price, 8)" },
  ],
  time: {
    mode: "fetch",
    maxRequestDurationMs: 10000,
  },
}, null, 2);

export function AdminPanel({
  baseUrl,
  onSettingsChanged,
}: {
  baseUrl: string;
  onSettingsChanged: () => void;
}) {
  const [authConfig, setAuthConfig] = useState<AuthPublicConfig>();
  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [section, setSection] = useState<"settings" | "keys" | "policies">("settings");

  // Auth.js Email + Passkey sign-in state
  const [email, setEmail] = useState("");
  const [signingIn, setSigningIn] = useState(false);
  const [emailSent, setEmailSent] = useState<string>();
  const [sandboxLink, setSandboxLink] = useState<string>();

  // Policy form state
  const [policyDraft, setPolicyDraft] = useState(DRAFT_POLICY_TEMPLATE);
  const [savingPolicy, setSavingPolicy] = useState(false);

  // Settings form state
  const [apiKeyEnabled, setApiKeyEnabled] = useState(true);
  const [x402Enabled, setX402Enabled] = useState(true);
  const [x402PriceUsd, setX402PriceUsd] = useState("0.01");
  const [mppEnabled, setMppEnabled] = useState(true);
  const [mppPriceUsd, setMppPriceUsd] = useState("0.01");
  const [allowInlinePolicies, setAllowInlinePolicies] = useState(true);
  const [demoKeyEnabled, setDemoKeyEnabled] = useState(false);
  const [networkPreset, setNetworkPreset] = useState<PaymentNetworkPreset>("base-sepolia-usdc");
  const [recipient, setRecipient] = useState("");
  const [facilitatorUrl, setFacilitatorUrl] = useState("https://x402.org/facilitator");
  const [realm, setRealm] = useState("nanofetch");
  const [rpcUrl, setRpcUrl] = useState("");
  const [savingSettings, setSavingSettings] = useState(false);

  // API key form state
  const [newKeyLabel, setNewKeyLabel] = useState("");
  const [newKeyQuota, setNewKeyQuota] = useState("100");
  const [createdKey, setCreatedKey] = useState<string>();
  const [creatingKey, setCreatingKey] = useState(false);

  const hydrateSettings = useCallback((data: AdminOverview) => {
    const s = data.settings;
    setApiKeyEnabled(s.auth.apiKey.enabled);
    setX402Enabled(s.auth.x402.enabled);
    setX402PriceUsd(s.auth.x402.priceUsd);
    setMppEnabled(s.auth.mpp.enabled);
    setMppPriceUsd(s.auth.mpp.priceUsd);
    setAllowInlinePolicies(s.allowInlinePolicies);
    setDemoKeyEnabled(s.demoKeyEnabled);
    setNetworkPreset(s.payments.network.preset);
    setRecipient(s.payments.recipient);
    setFacilitatorUrl(s.payments.facilitatorUrl);
    setRealm(s.payments.realm);
    setRpcUrl(s.payments.rpcUrl);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      const cfg = await getAuthConfig(baseUrl);
      setAuthConfig(cfg);
      const firstSandboxEmail = cfg.sandboxAdminEmails?.[0];
      if (firstSandboxEmail) {
        setEmail((prev) => prev || firstSandboxEmail);
      }
      if (!cfg.enabled) {
        setOverview(null);
        return;
      }
      try {
        const data = await getAdminOverview(baseUrl);
        setOverview(data);
        hydrateSettings(data);
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (status === 401) {
          setOverview(null);
        } else {
          setError(errorMessage(err));
        }
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [baseUrl, hydrateSettings]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleEmailSignIn() {
    if (!email.trim()) return;
    setSigningIn(true);
    setError(undefined);
    setEmailSent(undefined);
    setSandboxLink(undefined);
    try {
      const res = await requestEmailSignIn(baseUrl, email);
      setEmailSent(`Sign-in link dispatched for ${email.trim().toLowerCase()}.`);
      if (res.sandboxUrl) setSandboxLink(res.sandboxUrl);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSigningIn(false);
    }
  }

  async function handlePasskeySignIn() {
    setSigningIn(true);
    setError(undefined);
    try {
      await runPasskeyFlow(baseUrl, "authenticate");
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSigningIn(false);
    }
  }

  async function handleRegisterPasskey() {
    setNotice(undefined);
    setError(undefined);
    try {
      await runPasskeyFlow(baseUrl, "register");
      setNotice("Passkey registered for this admin account.");
      await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function handleSignOut() {
    await signOutAdmin(baseUrl);
    setOverview(null);
    setNotice("Signed out.");
  }

  async function handleSaveSettings() {
    setSavingSettings(true);
    setError(undefined);
    setNotice(undefined);
    try {
      await saveAdminSettings(baseUrl, {
        allowInlinePolicies,
        demoKeyEnabled,
        auth: {
          apiKey: { enabled: apiKeyEnabled },
          x402: { enabled: x402Enabled, priceUsd: x402PriceUsd.trim() },
          mpp: { enabled: mppEnabled, priceUsd: mppPriceUsd.trim() },
        },
        payments: {
          network: networkPreset === "custom" ? overview?.settings.payments.network : { preset: networkPreset },
          recipient: recipient.trim(),
          facilitatorUrl: facilitatorUrl.trim(),
          realm: realm.trim(),
          rpcUrl: rpcUrl.trim(),
        },
      });
      setNotice("Gateway settings saved. Playground and API updated live.");
      await load();
      onSettingsChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleSavePolicy() {
    setSavingPolicy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const parsed: unknown = JSON.parse(policyDraft);
      const res = await upsertAdminPolicy(baseUrl, parsed, true);
      setNotice(`Saved policy "${res.policy.name}" (${res.policy.policyHash.slice(0, 12)}…).`);
      await load();
      onSettingsChanged();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSavingPolicy(false);
    }
  }

  async function handleTogglePolicy(entry: PolicyCatalogEntry) {
    setError(undefined);
    try {
      await toggleAdminPolicy(baseUrl, entry.name, entry.enabled === false);
      setNotice(`${entry.enabled === false ? "Enabled" : "Disabled"} policy "${entry.name}".`);
      await load();
      onSettingsChanged();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function handleDeletePolicy(entry: PolicyCatalogEntry) {
    setError(undefined);
    try {
      await deleteAdminPolicy(baseUrl, entry.name);
      setNotice(entry.source === "custom" ? `Removed custom policy "${entry.name}".` : `Reset "${entry.name}" to bundled default.`);
      await load();
      onSettingsChanged();
    } catch (err) {
      setError(errorMessage(err));
    }
  }

  async function handleCreateApiKey() {
    if (!newKeyLabel.trim()) return;
    setCreatingKey(true);
    setError(undefined);
    setCreatedKey(undefined);
    try {
      const res = await createAdminApiKey(baseUrl, newKeyLabel.trim(), Number(newKeyQuota) || 100);
      setCreatedKey(res.apiKey);
      setNewKeyLabel("");
      setNotice(`Created API key "${res.record.label}". Copy it now—only its SHA-256 hash is stored.`);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setCreatingKey(false);
    }
  }

  if (loading) {
    return (
      <Card className="bg-card/85 py-6 backdrop-blur-sm">
        <CardContent><LoadingStatus>Checking admin session…</LoadingStatus></CardContent>
      </Card>
    );
  }

  if (authConfig && !authConfig.enabled) {
    return (
      <Card className="bg-card/85 py-0 backdrop-blur-sm">
        <CardHeader className="px-6 py-5">
          <p className="font-mono text-xs font-medium tracking-wider text-muted-foreground uppercase">Admin panel</p>
          <CardTitle className="font-display text-2xl">Admin authentication not configured</CardTitle>
          <CardDescription>
            Set <code>ADMIN_EMAILS</code> and the <code>AuthSecret</code> secret to enable Auth.js (Email + Passkey) admin access.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  if (!overview) {
    return (
      <div className="relative isolate flex justify-center overflow-hidden rounded-[2rem] border border-border bg-muted/40 p-5 sm:p-10">
        <div aria-hidden="true" className="dither-accent pointer-events-none absolute inset-0 opacity-60" />
        <GlassCard aria-labelledby="admin-signin-title" className="relative grid w-full max-w-lg gap-5 rounded-3xl p-6 sm:p-7">
          <div className="grid gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <p className="font-mono text-xs font-medium tracking-wider uppercase opacity-65">Auth.js · Email + Passkey</p>
              <LockIcon className="size-4 opacity-60" />
            </div>
            <h2 id="admin-signin-title" className="font-display text-2xl tracking-tight">Admin sign in</h2>
            <p className="text-sm leading-relaxed opacity-75">
              Sign in with a registered Passkey or request a one-time magic link sent to an allowlisted admin email.
            </p>
          </div>

          {error && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          {emailSent && (
            <Alert variant="positive" className="grid gap-2">
              <AlertDescription className="grid gap-2 text-positive">
                <p>{emailSent}</p>
                {sandboxLink && (
                  <div className="grid gap-2 pt-1">
                    <p className="text-xs text-muted-foreground">Open your local sign-in link:</p>
                    <GlassButton asChild size="md" material="tinted" className="w-fit bg-primary text-primary-foreground">
                      <a href={sandboxLink}>Complete sandbox email sign-in</a>
                    </GlassButton>
                  </div>
                )}
              </AlertDescription>
            </Alert>
          )}

          {authConfig?.emailDelivery === "unconfigured" && (
            <Alert variant="destructive">
              <AlertDescription>Configure email delivery for this deployment to send login links.</AlertDescription>
            </Alert>
          )}

          <form
            id="admin-email-form"
            className="grid gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void handleEmailSignIn();
            }}
          >
            <Label htmlFor="admin-email">Admin email</Label>
            <GlassInput
              id="admin-email"
              type="email"
              size="lg"
              placeholder="admin@example.com"
              clearLabel="Clear email"
              value={email}
              disabled={signingIn}
              onValueChange={setEmail}
              className="w-full"
            />
          </form>

          <p className="text-xs opacity-65">
            First time? Request a magic link with your allowlisted email, then enroll a Passkey inside the dashboard.
          </p>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-current/10 pt-4">
            <GlassButton
              size="lg"
              material="clear"
              type="submit"
              form="admin-email-form"
              disabled={signingIn || !email.trim()}
            >
              Send magic link
            </GlassButton>
            <GlassButton
              size="lg"
              material="tinted"
              className="bg-primary text-primary-foreground"
              type="button"
              disabled={signingIn}
              onClick={() => void handlePasskeySignIn()}
            >
              {signingIn && <Spinner />}
              {signingIn ? "Signing in…" : "Sign in with Passkey"}
            </GlassButton>
          </div>
        </GlassCard>
      </div>
    );
  }

  return (
    <div className="grid min-w-0 content-start gap-6">
      <Card className="bg-card/85 py-0 backdrop-blur-sm">
        <CardHeader className="px-6 py-5">
          <p className="font-mono text-xs font-medium tracking-wider text-muted-foreground uppercase">
            Authenticated via Auth.js ({overview.session.via})
          </p>
          <CardTitle className="font-display text-2xl tracking-tight">Admin control panel</CardTitle>
          <CardDescription>
            Signed in as <strong className="text-foreground">{overview.session.email}</strong> · {overview.session.passkeyCount} passkey(s) enrolled
          </CardDescription>
        </CardHeader>
        {(error || notice) && (
          <CardContent className="grid gap-2 px-6 pb-5">
            {error && (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            {notice && (
              <Alert variant="positive" role="status">
                <AlertDescription className="text-positive">{notice}</AlertDescription>
              </Alert>
            )}
          </CardContent>
        )}
        <CardFooter className="flex flex-wrap items-center justify-end gap-2.5 border-t border-border/60 px-6 py-4">
          <GlassButton size="md" material="clear" icon={<RefreshIcon />} type="button" onClick={() => void load()}>
            Refresh
          </GlassButton>
          <GlassButton size="md" material="clear" type="button" onClick={() => void handleSignOut()}>
            Sign out
          </GlassButton>
          <GlassButton size="md" material="tinted" className="bg-primary text-primary-foreground" type="button" onClick={() => void handleRegisterPasskey()}>
            Register Passkey
          </GlassButton>
        </CardFooter>
      </Card>

      <GlassTabs
        aria-label="Admin sections"
        size="md"
        className="w-fit"
        value={section}
        onValueChange={setSection}
        options={[
          { value: "settings", label: "Access & pricing" },
          { value: "keys", label: `API keys (${overview.apiKeys.length})` },
          { value: "policies", label: `Feed policies (${overview.policies.length})` },
        ]}
      />

      {section === "settings" && (
        <Card className="bg-card/85 py-0 backdrop-blur-sm">
          <CardHeader className="border-b border-border/60 px-6 py-5">
            <p className="font-mono text-xs font-medium tracking-wider text-muted-foreground uppercase">Access & Pricing</p>
            <CardTitle className="font-display text-xl">Auth methods & machine payments</CardTitle>
            <CardDescription>Enable or disable API keys, x402, and MPP independently and set per-method USD pricing.</CardDescription>
          </CardHeader>
          <CardContent className="grid min-w-0 content-start gap-5 px-6 py-5">
            <div className="grid gap-3 sm:grid-cols-3">
              <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border bg-muted/30 px-4 py-3 text-sm font-medium">
                <span>Enable API keys</span>
                <Switch checked={apiKeyEnabled} onCheckedChange={setApiKeyEnabled} />
              </label>
              <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border bg-muted/30 px-4 py-3 text-sm font-medium">
                <span>Inline policies</span>
                <Switch checked={allowInlinePolicies} onCheckedChange={setAllowInlinePolicies} />
              </label>
              <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border bg-muted/30 px-4 py-3 text-sm font-medium">
                <span>Quick demo key</span>
                <Switch checked={demoKeyEnabled} onCheckedChange={setDemoKeyEnabled} />
              </label>
            </div>

            <Separator />

            <div className="grid min-w-0 gap-4 sm:grid-cols-2">
              <div className="grid content-start gap-3 rounded-2xl border bg-muted/20 p-4">
                <label className="flex cursor-pointer items-center justify-between gap-2 text-sm font-medium">
                  <span>Enable x402</span>
                  <Switch checked={x402Enabled} onCheckedChange={setX402Enabled} />
                </label>
                <div className="grid gap-1.5">
                  <Label htmlFor="x402-price">x402 price (USD)</Label>
                  <Input id="x402-price" value={x402PriceUsd} disabled={!x402Enabled} onChange={(e) => setX402PriceUsd(e.target.value)} />
                </div>
              </div>
              <div className="grid content-start gap-3 rounded-2xl border bg-muted/20 p-4">
                <label className="flex cursor-pointer items-center justify-between gap-2 text-sm font-medium">
                  <span>Enable MPP</span>
                  <Switch checked={mppEnabled} onCheckedChange={setMppEnabled} />
                </label>
                <div className="grid gap-1.5">
                  <Label htmlFor="mpp-price">MPP price (USD)</Label>
                  <Input id="mpp-price" value={mppPriceUsd} disabled={!mppEnabled} onChange={(e) => setMppPriceUsd(e.target.value)} />
                </div>
              </div>
            </div>

            <div className="grid min-w-0 gap-4 sm:grid-cols-2">
              <GlassSelect
                label="Payment network"
                className="w-full"
                tempo="quick"
                value={networkPreset}
                options={[
                  { value: "base-sepolia-usdc", label: "Base Sepolia USDC (eip155:84532)" },
                  { value: "base-mainnet-usdc", label: "Base Mainnet USDC (eip155:8453)" },
                  ...(networkPreset === "custom" ? [{ value: "custom", label: "Custom EIP-3009" }] : []),
                ]}
                onValueChange={(next) => { if (next) setNetworkPreset(next as PaymentNetworkPreset); }}
              />
              <div className="grid content-start gap-2">
                <Label htmlFor="payment-recipient">Payment recipient (EVM 0x address)</Label>
                <Input id="payment-recipient" placeholder="0x..." value={recipient} onChange={(e) => setRecipient(e.target.value)} />
              </div>
            </div>

            {!overview.paymentsConfigured && (x402Enabled || mppEnabled) && (
              <Alert>
                <AlertDescription>Set a recipient address (and MppSecretKey secret) to activate live 402 payment challenges.</AlertDescription>
              </Alert>
            )}

            <div className="grid min-w-0 gap-4 sm:grid-cols-3">
              <div className="grid content-start gap-1.5">
                <Label htmlFor="payment-facilitator">x402 Facilitator URL</Label>
                <Input id="payment-facilitator" value={facilitatorUrl} onChange={(e) => setFacilitatorUrl(e.target.value)} />
              </div>
              <div className="grid content-start gap-1.5">
                <Label htmlFor="payment-realm">MPP Realm</Label>
                <Input id="payment-realm" value={realm} onChange={(e) => setRealm(e.target.value)} />
              </div>
              <div className="grid content-start gap-1.5">
                <Label htmlFor="payment-rpc">Optional EVM RPC URL</Label>
                <Input id="payment-rpc" placeholder="https://sepolia.base.org" value={rpcUrl} onChange={(e) => setRpcUrl(e.target.value)} />
              </div>
            </div>
          </CardContent>
          <CardFooter className="justify-end border-t border-border/60 px-6 py-4">
            <GlassButton
              size="md"
              material="tinted"
              className="bg-primary text-primary-foreground"
              type="button"
              disabled={savingSettings}
              onClick={() => void handleSaveSettings()}
            >
              {savingSettings && <Spinner />}
              {savingSettings ? "Saving…" : "Save gateway settings"}
            </GlassButton>
          </CardFooter>
        </Card>
      )}

      {section === "keys" && (
        <Card className="bg-card/85 py-0 backdrop-blur-sm">
          <CardHeader className="border-b border-border/60 px-6 py-5">
            <p className="font-mono text-xs font-medium tracking-wider text-muted-foreground uppercase">API Keys</p>
            <CardTitle className="font-display text-xl">Manage API keys & quotas</CardTitle>
            <CardDescription>Plaintext keys are shown once on creation; D1 stores only SHA-256 digests.</CardDescription>
          </CardHeader>
          <CardContent className="grid min-w-0 content-start gap-5 px-6 py-5">
            <div className="grid min-w-0 gap-4 sm:grid-cols-2">
              <div className="grid content-start gap-1.5">
                <Label htmlFor="new-key-label">Label</Label>
                <Input id="new-key-label" placeholder="Partner / Bot name" value={newKeyLabel} onChange={(e) => setNewKeyLabel(e.target.value)} />
              </div>
              <div className="grid content-start gap-1.5">
                <Label htmlFor="new-key-quota">Quota limit</Label>
                <Input id="new-key-quota" type="number" min={1} value={newKeyQuota} onChange={(e) => setNewKeyQuota(e.target.value)} />
              </div>
            </div>
            {createdKey && <CopyBlock label="New API key (shown once)" value={createdKey} />}
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Label</TableHead>
                  <TableHead>Quota</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {overview.apiKeys.map((k) => (
                  <TableRow key={k.keyHash}>
                    <TableCell>
                      <strong>{k.label}</strong>
                      <p className="wrap-anywhere text-xs text-muted-foreground"><code>{k.keyHash.slice(0, 12)}…</code></p>
                    </TableCell>
                    <TableCell className="font-mono text-xs">{k.quotaUsed} / {k.quotaLimit}</TableCell>
                    <TableCell><Badge tone={k.disabled ? "bad" : "good"}>{k.disabled ? "Disabled" : "Active"}</Badge></TableCell>
                    <TableCell>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          variant="ghost"
                          size="sm"
                          type="button"
                          onClick={() => void patchAdminApiKey(baseUrl, k.keyHash, { disabled: !k.disabled }).then(() => load())}
                        >
                          {k.disabled ? "Enable" : "Disable"}
                        </Button>
                        <Button
                          variant="destructive"
                          size="sm"
                          type="button"
                          onClick={() => void deleteAdminApiKey(baseUrl, k.keyHash).then(() => load())}
                        >
                          Delete
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
                {overview.apiKeys.length === 0 && (
                  <TableRow><TableCell colSpan={4} className="text-muted-foreground">No API keys configured yet.</TableCell></TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
          <CardFooter className="justify-end border-t border-border/60 px-6 py-4">
            <GlassButton
              size="md"
              material="tinted"
              className="bg-primary text-primary-foreground"
              type="button"
              disabled={creatingKey || !newKeyLabel.trim()}
              onClick={() => void handleCreateApiKey()}
            >
              {creatingKey && <Spinner />}
              {creatingKey ? "Creating…" : "Create API key"}
            </GlassButton>
          </CardFooter>
        </Card>
      )}

      {section === "policies" && (
        <Card className="bg-card/85 py-0 backdrop-blur-sm">
          <CardHeader className="border-b border-border/60 px-6 py-5">
            <p className="font-mono text-xs font-medium tracking-wider text-muted-foreground uppercase">Feed Policies</p>
            <CardTitle className="font-display text-xl">Catalog & custom HTTPS policies</CardTitle>
            <CardDescription>Policies saved here are validated identically to the enclave and take effect immediately with zero EC2 rebuild.</CardDescription>
          </CardHeader>
          <CardContent className="grid items-start gap-6 px-6 py-5 lg:grid-cols-2">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Feed</TableHead>
                  <TableHead>Source</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {overview.policies.map((p) => (
                  <TableRow key={p.name}>
                    <TableCell>
                      <strong>{p.name}</strong>
                      <p className="wrap-anywhere text-xs text-muted-foreground"><code>{p.policyHash.slice(0, 12)}…</code></p>
                    </TableCell>
                    <TableCell><Badge>{p.source ?? "bundled"}</Badge></TableCell>
                    <TableCell><Badge tone={p.enabled === false ? "bad" : "good"}>{p.enabled === false ? "Disabled" : "Enabled"}</Badge></TableCell>
                    <TableCell>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button variant="outline" size="sm" type="button" onClick={() => setPolicyDraft(JSON.stringify(p.policy, null, 2))}>
                          Edit JSON
                        </Button>
                        <Button variant="ghost" size="sm" type="button" onClick={() => void handleTogglePolicy(p)}>
                          {p.enabled === false ? "Enable" : "Disable"}
                        </Button>
                        {p.source === "custom" && (
                          <Button variant="destructive" size="sm" type="button" onClick={() => void handleDeletePolicy(p)}>
                            Remove
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>

            <div className="grid min-w-0 content-start gap-2">
              <Label htmlFor="policy-json-editor">Add or update policy JSON (feedId is auto-computed if omitted)</Label>
              <Textarea
                id="policy-json-editor"
                className="min-h-80 font-mono text-xs"
                rows={18}
                value={policyDraft}
                onChange={(e) => setPolicyDraft(e.target.value)}
              />
            </div>
          </CardContent>
          <CardFooter className="flex flex-wrap items-center justify-end gap-2.5 border-t border-border/60 px-6 py-4">
            <GlassButton size="md" material="clear" type="button" onClick={() => setPolicyDraft(DRAFT_POLICY_TEMPLATE)}>
              Load sample template
            </GlassButton>
            <GlassButton
              size="md"
              material="tinted"
              className="bg-primary text-primary-foreground"
              type="button"
              disabled={savingPolicy}
              onClick={() => void handleSavePolicy()}
            >
              {savingPolicy && <Spinner />}
              {savingPolicy ? "Validating & saving…" : "Validate & save policy"}
            </GlassButton>
          </CardFooter>
        </Card>
      )}
    </div>
  );
}
