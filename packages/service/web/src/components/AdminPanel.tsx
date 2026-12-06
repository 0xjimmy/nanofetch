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
import { Badge, CopyBlock } from "./Shared.tsx";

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
      setNotice("Gateway settings saved. Demo console and API updated live.");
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
      <section className="panel">
        <div className="panel-body"><p className="muted" role="status">Checking Auth.js admin session…</p></div>
      </section>
    );
  }

  if (authConfig && !authConfig.enabled) {
    return (
      <section className="panel">
        <header className="panel-header">
          <p className="eyebrow">Admin panel</p>
          <h2>Admin authentication not configured</h2>
          <p className="muted">Set <code>ADMIN_EMAILS</code> and the <code>AuthSecret</code> secret to enable Auth.js (Email + Passkey) admin access.</p>
        </header>
      </section>
    );
  }

  if (!overview) {
    return (
      <section className="panel admin-auth-panel" aria-labelledby="admin-signin-title">
        <header className="panel-header">
          <p className="eyebrow">Auth.js · Email + Passkey</p>
          <h2 id="admin-signin-title">Admin sign in</h2>
          <p className="muted">
            Sign in with a registered Passkey or request a one-time magic link sent to an allowlisted admin email.
          </p>
        </header>
        <div className="panel-body flow">
          {error && <p className="inline-error" role="alert">{error}</p>}
          {emailSent && (
            <div className="status-banner flow-small">
              <p>{emailSent}</p>
              {sandboxLink && (
                <div>
                  <p className="muted">Open your local sign-in link.</p>
                  <a className="button button-primary" href={sandboxLink}>Complete Sandbox Email Sign-In</a>
                </div>
              )}
            </div>
          )}
          <div className="flow-small">
            <button className="button button-primary" type="button" disabled={signingIn} onClick={() => void handlePasskeySignIn()}>
              {signingIn ? "Waiting for authenticator…" : "Sign in with Passkey"}
            </button>
            <p className="muted">First time? Sign in with your admin email below, then enroll a Passkey from the dashboard.</p>
          </div>
          <hr className="divider" />
          <div className="field flow-small">
            <label htmlFor="admin-email">Admin email</label>
            <form
              className="row input-row"
              onSubmit={(event) => {
                event.preventDefault();
                void handleEmailSignIn();
              }}
            >
              <input
                id="admin-email"
                type="email"
                placeholder="admin@example.com"
                value={email}
                disabled={signingIn}
                onChange={(event) => setEmail(event.target.value)}
              />
              <button className="button" type="submit" disabled={signingIn || !email.trim()}>
                Send magic link
              </button>
            </form>
            {authConfig?.emailDelivery === "unconfigured" && (
              <p className="inline-error">Configure email delivery for this deployment to send login links.</p>
            )}
          </div>
        </div>
      </section>
    );
  }

  return (
    <div className="flow">
      <section className="panel">
        <header className="panel-header row split wrap">
          <div>
            <p className="eyebrow">Authenticated via Auth.js ({overview.session.via})</p>
            <h2>Admin control panel</h2>
            <p className="muted">Signed in as <strong>{overview.session.email}</strong> · {overview.session.passkeyCount} passkey(s) enrolled</p>
          </div>
          <div className="row wrap">
            <button className="button" type="button" onClick={() => void handleRegisterPasskey()}>Register Passkey</button>
            <button className="button" type="button" onClick={() => void load()}>Refresh</button>
            <button className="button" type="button" onClick={() => void handleSignOut()}>Sign out</button>
          </div>
        </header>
        {(error || notice) && (
          <div className="panel-body flow-small">
            {error && <p className="inline-error" role="alert">{error}</p>}
            {notice && <p className="status-banner" role="status">{notice}</p>}
          </div>
        )}
      </section>

      <div className="console-grid">
        <section className="panel">
          <header className="panel-header">
            <p className="eyebrow">Access & Pricing</p>
            <h3>Auth methods & machine payments</h3>
            <p className="muted">Enable or disable API keys, x402, and MPP independently and set per-method USD pricing.</p>
          </header>
          <div className="panel-body flow">
            <div className="admin-toggle-grid">
              <label className="checkbox-row">
                <input type="checkbox" checked={apiKeyEnabled} onChange={(e) => setApiKeyEnabled(e.target.checked)} />
                <span>Enable API keys</span>
              </label>
              <label className="checkbox-row">
                <input type="checkbox" checked={allowInlinePolicies} onChange={(e) => setAllowInlinePolicies(e.target.checked)} />
                <span>Allow arbitrary inline policies</span>
              </label>
              <label className="checkbox-row">
                <input type="checkbox" checked={demoKeyEnabled} onChange={(e) => setDemoKeyEnabled(e.target.checked)} />
                <span>Show quick demo key button in Demo Console</span>
              </label>
            </div>

            <div className="admin-price-grid">
              <div className="field flow-small">
                <label className="checkbox-row">
                  <input type="checkbox" checked={x402Enabled} onChange={(e) => setX402Enabled(e.target.checked)} />
                  <span>Enable x402</span>
                </label>
                <label htmlFor="x402-price">x402 price (USD)</label>
                <input id="x402-price" value={x402PriceUsd} disabled={!x402Enabled} onChange={(e) => setX402PriceUsd(e.target.value)} />
              </div>
              <div className="field flow-small">
                <label className="checkbox-row">
                  <input type="checkbox" checked={mppEnabled} onChange={(e) => setMppEnabled(e.target.checked)} />
                  <span>Enable MPP</span>
                </label>
                <label htmlFor="mpp-price">MPP price (USD)</label>
                <input id="mpp-price" value={mppPriceUsd} disabled={!mppEnabled} onChange={(e) => setMppPriceUsd(e.target.value)} />
              </div>
            </div>

            <div className="field flow-small">
              <label htmlFor="payment-network">Payment network</label>
              <select
                id="payment-network"
                value={networkPreset}
                onChange={(e) => setNetworkPreset(e.target.value as PaymentNetworkPreset)}
              >
                <option value="base-sepolia-usdc">Base Sepolia USDC (eip155:84532)</option>
                <option value="base-mainnet-usdc">Base Mainnet USDC (eip155:8453)</option>
                {networkPreset === "custom" && <option value="custom">Custom EIP-3009</option>}
              </select>
            </div>

            <div className="field flow-small">
              <label htmlFor="payment-recipient">Payment recipient (EVM 0x address)</label>
              <input id="payment-recipient" placeholder="0x..." value={recipient} onChange={(e) => setRecipient(e.target.value)} />
              {!overview.paymentsConfigured && (x402Enabled || mppEnabled) && (
                <p className="muted">Set a recipient address (and MppSecretKey secret) to activate live 402 payment challenges.</p>
              )}
            </div>

            <div className="admin-price-grid">
              <div className="field flow-small">
                <label htmlFor="payment-facilitator">x402 Facilitator URL</label>
                <input id="payment-facilitator" value={facilitatorUrl} onChange={(e) => setFacilitatorUrl(e.target.value)} />
              </div>
              <div className="field flow-small">
                <label htmlFor="payment-realm">MPP Realm</label>
                <input id="payment-realm" value={realm} onChange={(e) => setRealm(e.target.value)} />
              </div>
            </div>

            <div className="field flow-small">
              <label htmlFor="payment-rpc">Optional EVM RPC URL (on-chain receipt reconciliation)</label>
              <input id="payment-rpc" placeholder="https://sepolia.base.org" value={rpcUrl} onChange={(e) => setRpcUrl(e.target.value)} />
            </div>

            <button className="button button-primary" type="button" disabled={savingSettings} onClick={() => void handleSaveSettings()}>
              {savingSettings ? "Saving…" : "Save gateway settings"}
            </button>
          </div>
        </section>

        <section className="panel">
          <header className="panel-header">
            <p className="eyebrow">API Keys</p>
            <h3>Manage API keys & quotas</h3>
            <p className="muted">Plaintext keys are shown once on creation; D1 stores only SHA-256 digests.</p>
          </header>
          <div className="panel-body flow">
            <div className="admin-price-grid">
              <div className="field flow-small">
                <label htmlFor="new-key-label">Label</label>
                <input id="new-key-label" placeholder="Partner / Bot name" value={newKeyLabel} onChange={(e) => setNewKeyLabel(e.target.value)} />
              </div>
              <div className="field flow-small">
                <label htmlFor="new-key-quota">Quota limit</label>
                <input id="new-key-quota" type="number" min={1} value={newKeyQuota} onChange={(e) => setNewKeyQuota(e.target.value)} />
              </div>
            </div>
            <button className="button button-primary" type="button" disabled={creatingKey || !newKeyLabel.trim()} onClick={() => void handleCreateApiKey()}>
              {creatingKey ? "Creating…" : "Create API key"}
            </button>
            {createdKey && <CopyBlock label="New API key (shown once)" value={createdKey} />}
            <div className="table-scroll">
              <table className="archive-table">
                <thead>
                  <tr><th>Label</th><th>Quota</th><th>Status</th><th>Actions</th></tr>
                </thead>
                <tbody>
                  {overview.apiKeys.map((k) => (
                    <tr key={k.keyHash}>
                      <td>
                        <strong>{k.label}</strong>
                        <p className="muted"><code>{k.keyHash.slice(0, 12)}…</code></p>
                      </td>
                      <td>{k.quotaUsed} / {k.quotaLimit}</td>
                      <td><Badge tone={k.disabled ? "bad" : "good"}>{k.disabled ? "Disabled" : "Active"}</Badge></td>
                      <td>
                        <div className="row wrap">
                          <button
                            className="button button-small"
                            type="button"
                            onClick={() => void patchAdminApiKey(baseUrl, k.keyHash, { disabled: !k.disabled }).then(() => load())}
                          >
                            {k.disabled ? "Enable" : "Disable"}
                          </button>
                          <button
                            className="button button-small"
                            type="button"
                            onClick={() => void deleteAdminApiKey(baseUrl, k.keyHash).then(() => load())}
                          >
                            Delete
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                  {overview.apiKeys.length === 0 && (
                    <tr><td colSpan={4} className="muted">No API keys configured yet.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      </div>

      <section className="panel">
        <header className="panel-header">
          <p className="eyebrow">Feed Policies</p>
          <h3>Catalog & custom HTTPS policies</h3>
          <p className="muted">Policies saved here are validated identically to the enclave and take effect immediately with zero EC2 rebuild.</p>
        </header>
        <div className="panel-body console-grid">
          <div className="table-scroll">
            <table className="archive-table">
              <thead>
                <tr><th>Feed</th><th>Source</th><th>Status</th><th>Actions</th></tr>
              </thead>
              <tbody>
                {overview.policies.map((p) => (
                  <tr key={p.name}>
                    <td>
                      <strong>{p.name}</strong>
                      <p className="muted"><code>{p.policyHash.slice(0, 12)}…</code></p>
                    </td>
                    <td><Badge>{p.source ?? "bundled"}</Badge></td>
                    <td><Badge tone={p.enabled === false ? "bad" : "good"}>{p.enabled === false ? "Disabled" : "Enabled"}</Badge></td>
                    <td>
                      <div className="row wrap">
                        <button className="button button-small" type="button" onClick={() => setPolicyDraft(JSON.stringify(p.policy, null, 2))}>
                          Edit JSON
                        </button>
                        <button className="button button-small" type="button" onClick={() => void handleTogglePolicy(p)}>
                          {p.enabled === false ? "Enable" : "Disable"}
                        </button>
                        {p.source === "custom" && (
                          <button className="button button-small" type="button" onClick={() => void handleDeletePolicy(p)}>
                            Remove
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flow">
            <div className="field flow-small">
              <label htmlFor="policy-json-editor">Add or update policy JSON (feedId is auto-computed if omitted)</label>
              <textarea
                id="policy-json-editor"
                className="code-input"
                rows={18}
                value={policyDraft}
                onChange={(e) => setPolicyDraft(e.target.value)}
              />
            </div>
            <div className="row wrap">
              <button className="button button-primary" type="button" disabled={savingPolicy} onClick={() => void handleSavePolicy()}>
                {savingPolicy ? "Validating & saving…" : "Validate & save policy"}
              </button>
              <button className="button" type="button" onClick={() => setPolicyDraft(DRAFT_POLICY_TEMPLATE)}>
                Load sample template
              </button>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
