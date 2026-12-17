import { GlassButton } from "@/components/liquid-glass/glass-button";
import { GlassTabs } from "@/components/liquid-glass/glass-tabs";
import { useEffect, useState } from "react";
import { VARIANT_CONFIG } from "../../../src/config/variant.generated.ts";
import { gatewayUrl } from "../lib/api.ts";
import { VK_SHA256 } from "../lib/verification/trust.generated.ts";
import { DiscoveryPanel } from "./DiscoveryPanel.tsx";
import { ArrowRightIcon, ArrowUpRightIcon } from "./Icons.tsx";
import { Badge, CopyBlock } from "./Shared.tsx";
import { Button } from "./ui/button.tsx";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "./ui/card.tsx";

const REPO_BASE = "https://github.com/0xjimmy/nanofetch/blob/main";

const docPages = [
  { id: "quickstart", title: "Quickstart & payments", summary: "Request a live proof with an API key, x402, or MPP in one command." },
  { id: "policies", title: "Custom schemas", summary: "Author deterministic inline feed policies for any public HTTPS API." },
  { id: "jobs", title: "ZK + TEE flow & jobs", summary: "Follow how Nitro attests, gnark proves, and 202 async wake jobs settle." },
  { id: "verification", title: "Verification & consumers", summary: "Verify one 384-byte Groth16 proof in browser WASM, via API, EVM, or Solana." },
  { id: "self-host", title: "Self-host & deploy", summary: "Run locally, deploy Prover-Only (AWS), or launch Full Hosted (AWS + Cloudflare)." },
  { id: "trust", title: "Trust model & boundaries", summary: "Inspect exact trust assumptions, pinned PCR0–PCR2, CA digests, and replay rules." },
  { id: "specs", title: "Repo specs (./docs)", summary: "Minimal index of canonical architecture specs, benchmarks, and ops runbooks." },
] as const;

type DocPageId = (typeof docPages)[number]["id"];

function isDocPageId(value: string): value is DocPageId {
  return docPages.some((item) => item.id === value);
}

const deployTiers = [
  {
    tier: "Tier 1 · Local Sandbox",
    flag: "sandbox",
    clouds: "None",
    idle: "$0 / mo",
    active: "$0 / hr",
    includes: "Local Node gateway, Playground, Docs, Admin Panel & simulated observations",
  },
  {
    tier: "Tier 2 · Prover-Only",
    flag: "prover-only",
    clouds: "AWS only",
    idle: "~$2.45 / mo",
    active: "$0.2564 / hr Spot",
    includes: "Nitro EC2 (c8a.4xlarge), VPC Lambda proxy, stateless Verifier Lambda, FleetControl & S3",
  },
  {
    tier: "Tier 3 · Full Hosted",
    flag: "hosted",
    clouds: "AWS + Cloudflare",
    idle: "~$7.45 / mo",
    active: "$0.2564 / hr Spot",
    includes: "Tier 2 + Cloudflare Worker (API + UI + /admin), D1 index, R2 archive & NitroFleet DO",
  },
] as const;

const repoDocs = [
  {
    path: "docs/spec.md",
    title: "Oracle protocol specification",
    summary: "Canonical request-to-proof flow, NSM timing rules, replay protection, and trust boundaries.",
  },
  {
    path: "docs/nitro-proof.md",
    title: "Wire format & benchmarks",
    summary: "384 B Groth16 envelope layout, EVM/Solana/browser measurements, and EC2 Spot unit economics.",
  },
  {
    path: "docs/self-hosting.md",
    title: "Self-hosting & SST v4 guide",
    summary: "AWS/Cloudflare auth setup, deployment tiers, Email + Passkey Admin auth, and CI/CD split.",
  },
  {
    path: "docs/variant-customization.md",
    title: "Custom variants & feeds",
    summary: "Forking via nanofetch.config.json, adding bundled feeds, and pinning custom CA bundles.",
  },
  {
    path: "docs/operations.md",
    title: "Day-2 operations runbooks",
    summary: "CA rotation, enclave/circuit upgrades, fleet troubleshooting, and stage teardown.",
  },
  {
    path: "docs/self-hosting-agent.md",
    title: "Autonomous agent deploy runbook",
    summary: "Machine-checkable CLI commands and JSON outputs for agent-driven provisioning.",
  },
] as const;

export function DocsPage({ baseUrl, hash }: { baseUrl: string; hash: string }) {
  const [section, setSection] = useState<"guides" | "reference">(() => (hash === "#reference" ? "reference" : "guides"));
  const [activePage, setActivePage] = useState<DocPageId>(() => {
    const slug = hash.slice(1);
    return isDocPageId(slug) ? slug : "quickstart";
  });

  useEffect(() => {
    function syncFromHash() {
      const slug = window.location.hash.slice(1);
      if (slug === "reference") {
        setSection("reference");
        return;
      }
      setSection("guides");
      if (isDocPageId(slug)) {
        setActivePage(slug);
      }
    }
    syncFromHash();
    window.addEventListener("hashchange", syncFromHash);
    return () => window.removeEventListener("hashchange", syncFromHash);
  }, [hash]);

  function selectPage(id: DocPageId) {
    setSection("guides");
    setActivePage(id);
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}#${id}`);
  }

  function changeSection(next: "guides" | "reference") {
    setSection(next);
    const targetHash = next === "reference" ? "#reference" : `#${activePage}`;
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${targetHash}`);
  }

  const observeUrl = new URL(gatewayUrl(baseUrl, "/v1/observe"), window.location.origin).href;
  const verifyUrl = new URL(gatewayUrl(baseUrl, "/v1/verify"), window.location.origin).href;
  const defaultFeed = VARIANT_CONFIG.defaultFeed;

  const apiKeyCommand = [
    `curl -i '${observeUrl}' \\`,
    "  -H 'Content-Type: application/json' \\",
    '  -H "X-API-Key: $NANOFETCH_API_KEY" \\',
    `  --data '{"feed":"${defaultFeed}"}'`,
  ].join("\n");

  const mppxCommand = [
    "# Fund a Base Sepolia USDC wallet and export MPPX_PRIVATE_KEY",
    `npx mppx '${observeUrl}' \\`,
    "  -X POST -H 'Content-Type: application/json' \\",
    `  -d '{"feed":"${defaultFeed}"}'`,
  ].join("\n");

  const inlinePolicyCommand = `curl -sS '${observeUrl}' \\
  -H 'Content-Type: application/json' \\
  -H "X-API-Key: $NANOFETCH_API_KEY" \\
  --data '{
    "challenge": "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "policy": {
      "version": 1,
      "name": "binance-ethusdt-spot",
      "request": {
        "method": "GET",
        "url": "https://api.binance.com/api/v3/ticker/price?symbol=ETHUSDT"
      },
      "output": [
        { "name": "price", "type": "u128", "scale": 8, "expr": "dec($.price, 8)" }
      ],
      "time": { "mode": "fetch", "maxRequestDurationMs": 10000 }
    }
  }'`;

  const verifyCommand = `curl -sS '${verifyUrl}' \\
  -H 'Content-Type: application/json' \\
  --data '{
    "feed": "${defaultFeed}",
    "expectedChallenge": "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "evidence": { "...": "paste observation.evidence JSON from /v1/observe or /v1/archive/:id" }
  }'`;

  const selfHostCommands = `# 1. Try locally with zero cloud accounts (simulated proofs)
pnpm install --frozen-lockfile
pnpm nf sandbox

# 2. Or iterate locally against a deployed AWS Nitro stage (live prover + verifier)
pnpm nf dev --stage production

# 3. Deploy your own AWS Nitro Prover-Only stack (~$2.45/mo idle, $0/hr EC2 stopped)
pnpm sst:install
pnpm nf doctor --tier prover-only --stage my-prover
pnpm nf proof fetch
pnpm nf deploy --stage my-prover --tier prover-only --stop-after-verify

# 4. Or deploy Full Hosted (AWS Nitro + Cloudflare Worker, D1, R2 & /admin)
export ADMIN_EMAILS="you@example.com"
pnpm nf doctor --tier hosted --stage staging
pnpm nf deploy --stage staging --tier hosted --stop-after-verify`;

  const configSnippet = `{
  "variant": { "id": "nanofetch", "name": "NanoFetch" },
  "aws": { "region": "us-east-1", "instanceType": "c8a.4xlarge", "idleStopMinutes": 5 },
  "trust": { "ca": { "sha256": "<pinned-pem-sha256>" } },
  "cloudflare": { "productionDomain": ${JSON.stringify(VARIANT_CONFIG.productionDomain)} },
  "gateway": {
    "admin": { "emailDelivery": "cloudflare", "emails": ["you@example.com"] }
  }
}`;

  const currentIndex = docPages.findIndex((item) => item.id === activePage);
  const currentMeta = docPages[currentIndex] ?? docPages[0];
  const prevMeta = currentIndex > 0 ? docPages[currentIndex - 1] : undefined;
  const nextMeta = currentIndex >= 0 && currentIndex < docPages.length - 1 ? docPages[currentIndex + 1] : undefined;

  return (
    <div className="grid gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <GlassTabs
          aria-label="Documentation mode"
          size="md"
          className="w-fit"
          value={section}
          onValueChange={changeSection}
          options={[
            { value: "guides", label: "Guides" },
            { value: "reference", label: "API reference" },
          ]}
        />
        {section === "guides" && (
          <Badge tone="neutral">{currentIndex + 1} / {docPages.length} · {currentMeta.title}</Badge>
        )}
      </div>

      {section === "guides" ? (
        <div className="grid items-start gap-6 lg:grid-cols-[15.5rem_minmax(0,1fr)]">
          <nav aria-label="Documentation chapters" className="grid gap-1 rounded-2xl border border-border/70 bg-card/75 p-2 backdrop-blur-sm lg:sticky lg:top-20">
            {docPages.map((item, idx) => (
              <Button
                key={item.id}
                type="button"
                size="sm"
                variant={activePage === item.id ? "secondary" : "ghost"}
                className="justify-start gap-2.5 font-normal"
                aria-current={activePage === item.id ? "page" : undefined}
                onClick={() => selectPage(item.id)}
              >
                <span className="font-mono text-xs text-muted-foreground">{String(idx + 1).padStart(2, "0")}</span>
                <span className={activePage === item.id ? "font-medium" : undefined}>{item.title}</span>
              </Button>
            ))}
          </nav>

          <Card className="min-h-[28rem] justify-between bg-card/85 py-0 backdrop-blur-sm">
            <div>
              <CardHeader className="border-b border-border/60 px-6 py-5">
                <CardTitle className="font-display text-2xl tracking-tight">{currentMeta.title}</CardTitle>
                <CardDescription>{currentMeta.summary}</CardDescription>
              </CardHeader>

              <CardContent className="grid gap-5 px-6 py-6 text-sm leading-relaxed">
                {activePage === "quickstart" && (
                  <>
                    <p>
                      Call <code>POST /v1/observe</code> with a catalog feed slug (from <code>GET /v1/policies</code>) or an inline HTTPS schema. Authorize via an API key, or pay per verified proof with <strong>x402</strong> / <strong>MPP</strong> in Base Sepolia USDC.
                    </p>
                    <CopyBlock label="Option 1 · Request with an API key" value={apiKeyCommand} />
                    <CopyBlock label="Option 2 · Autonomous agent pay-per-proof (MPP / x402)" value={mppxCommand} />
                    <div className="grid gap-1.5 rounded-2xl border border-border/70 bg-muted/40 p-4 text-xs text-muted-foreground">
                      <p className="font-medium text-foreground">HTTP 402 settlement safety</p>
                      <p>
                        Unpaid calls return <code>402 Payment Required</code> with <code>PAYMENT-REQUIRED</code> (x402) and <code>WWW-Authenticate</code> (MPP) terms. The gateway verifies and archives the Groth16 proof <strong>before</strong> settling payment—failed or pending jobs incur zero proof fee, and retrying with the same body + credential replays your receipt without double-charging.
                      </p>
                    </div>
                  </>
                )}

                {activePage === "policies" && (
                  <>
                    <p>
                      Every observation is bound to a canonical JSON policy that fixes the HTTP method, URL, optional request body/headers, extraction expressions, typed outputs, and timing bounds. Any change to a URL or selector changes <code>policyHash</code> and <code>requestHash</code> inside the Groth16 statement.
                    </p>
                    <CopyBlock label="Inline custom HTTPS schema request (when inline policies are enabled)" value={inlinePolicyCommand} />
                    <div className="grid gap-2.5 sm:grid-cols-2">
                      <div className="rounded-2xl border border-border/70 bg-muted/35 p-4">
                        <p className="text-xs font-medium text-foreground">Extraction primitives</p>
                        <ul className="mt-2 grid gap-1 text-xs text-muted-foreground">
                          <li><code>dec($.price, 8)</code> — fixed-point decimal scaling to <code>u128</code> / <code>i64</code></li>
                          <li><code>find_index($.0.universe, .name == &quot;BTC&quot;)</code> — safe array lookup</li>
                          <li><code>select_one($)</code> — enforces single-element responses</li>
                          <li>Rejects duplicate JSON keys, missing fields &amp; integer overflow</li>
                        </ul>
                      </div>
                      <div className="rounded-2xl border border-border/70 bg-muted/35 p-4">
                        <p className="text-xs font-medium text-foreground">Custom CA bundle (.pem)</p>
                        <ul className="mt-2 grid gap-1 text-xs text-muted-foreground">
                          <li>Default uses the pinned Mozilla / curl.se root bundle.</li>
                          <li>Upload a custom <code>.pem</code> CA bundle in the Playground&apos;s <strong>CA bundle</strong> tab or pass it directly to the enclave.</li>
                          <li>The exact SHA-256 of the PEM bytes is committed in <code>caBundleHash</code>.</li>
                        </ul>
                      </div>
                    </div>
                  </>
                )}

                {activePage === "jobs" && (
                  <>
                    <p>
                      NanoFetch splits TLS extraction from ZK proving so the enclave stays tiny and auditable while the EC2 parent generates compact proofs:
                    </p>
                    <ol className="grid gap-2 rounded-2xl border border-border/70 bg-muted/35 p-4 text-xs">
                      <li><strong className="text-foreground">1. Start-time anchor:</strong> Measured Go enclave requests a signed start timestamp from the Nitro Security Module (NSM).</li>
                      <li><strong className="text-foreground">2. Authenticated TLS 1.3:</strong> Enclave validates the server certificate against the pinned CA bytes and NSM time, sends the serialized HTTP/1.1 request once, and requires a bounded uncompressed <code>200 OK</code>.</li>
                      <li><strong className="text-foreground">3. Deterministic extract &amp; attest:</strong> Enclave parses JSON strictly, encodes the canonical payload, and obtains an NSM COSE attestation binding <code>SHA256(&quot;nanofetch:observe:v2&quot; || payload)</code>, <code>PCR0–PCR2</code>, and end time.</li>
                      <li><strong className="text-foreground">4. Single Groth16 proof:</strong> EC2 parent runs <code>gnark</code> (BN254, profile <code>zk-nitro-v3</code>) to prove the COSE signature, AWS Root-G1 chain, PCRs, and payload digest in one 384-byte proof (~6.6 s warm p50).</li>
                    </ol>
                    <div className="grid gap-1.5 rounded-2xl border border-border/70 bg-muted/35 p-4 text-xs text-muted-foreground">
                      <p className="font-medium text-foreground">Sync 200 vs Async 202 (Auto-wake EC2)</p>
                      <p>
                        Warm provers return <code>200 OK</code> inline. If the EC2 host is stopped at <code>$0/hr</code> idle, the gateway queues the job in a Durable Object, wakes EC2 via <code>NitroFleetControl</code>, and returns <code>202 Accepted</code> with <code>jobId</code>. Poll <code>GET /v1/jobs/:id</code>, then fetch the settled proof from <code>GET /v1/archive/:observationId</code>.
                      </p>
                    </div>
                  </>
                )}

                {activePage === "verification" && (
                  <>
                    <p>
                      Every observation uses one constant-size <strong>384-byte Groth16 proof</strong> pinned to verification key SHA-256 <code>{VK_SHA256.slice(0, 20)}…</code>. Any consumer reconstructs the public statement from its own trusted <code>PCR0–PCR2</code>, policy hash, CA digest, challenge, and clock—no gateway trust required.
                    </p>
                    <div className="grid gap-2.5 sm:grid-cols-3">
                      <div className="rounded-2xl border border-border/70 bg-muted/35 p-3.5">
                        <p className="text-xs text-muted-foreground">Browser WASM</p>
                        <p className="font-display text-xl">12.4 ms p50</p>
                      </div>
                      <div className="rounded-2xl border border-border/70 bg-muted/35 p-3.5">
                        <p className="text-xs text-muted-foreground">EVM (Solidity)</p>
                        <p className="font-display text-xl">390,988 gas</p>
                      </div>
                      <div className="rounded-2xl border border-border/70 bg-muted/35 p-3.5">
                        <p className="text-xs text-muted-foreground">Solana (Rust)</p>
                        <p className="font-display text-xl">140,674 CU</p>
                      </div>
                    </div>
                    <CopyBlock label="Headless API verification (POST /v1/verify)" value={verifyCommand} />
                    <p className="text-xs text-muted-foreground">
                      <strong>Archive replay vs live freshness:</strong> Re-verifying an archived proof checks historical authenticity against its recorded challenge. For live actions (e.g. a swap or settlement), supply a fresh unpredictable 32-byte <code>challenge</code> and enforce a tight <code>maxAge</code> window in your consumer.
                    </p>
                  </>
                )}

                {activePage === "self-host" && (
                  <>
                    <p>
                      Self-host NanoFetch—or run a second independent prover targeting the exact same verifier—from one declarative <code>nanofetch.config.json</code>, unified SST v4 stack (<code>sst.config.ts</code>), and the <code>pnpm nf</code> CLI. EC2 exposes <strong>zero public inbound ports</strong> (private VPC Lambda proxy only) and auto-stops after 5 minutes idle.
                    </p>
                    <div className="overflow-x-auto rounded-2xl border border-border/70">
                      <table className="w-full min-w-[36rem] border-collapse text-left text-xs">
                        <thead>
                          <tr className="border-b border-border bg-muted/50 font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
                            <th className="px-3.5 py-2.5">Tier</th>
                            <th className="px-3.5 py-2.5">Clouds</th>
                            <th className="px-3.5 py-2.5">Idle / mo</th>
                            <th className="px-3.5 py-2.5">Active</th>
                            <th className="px-3.5 py-2.5">What runs</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border/60">
                          {deployTiers.map((row) => (
                            <tr key={row.flag}>
                              <td className="px-3.5 py-2.5 font-medium text-foreground">{row.tier}</td>
                              <td className="px-3.5 py-2.5 text-muted-foreground">{row.clouds}</td>
                              <td className="px-3.5 py-2.5 font-mono text-foreground">{row.idle}</td>
                              <td className="px-3.5 py-2.5 font-mono text-muted-foreground">{row.active}</td>
                              <td className="px-3.5 py-2.5 text-muted-foreground">{row.includes}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <CopyBlock label="Deploy & local dev commands (pnpm nf)" value={selfHostCommands} />
                    <CopyBlock label="Key fields in nanofetch.config.json" value={configSnippet} />
                  </>
                )}

                {activePage === "trust" && (
                  <>
                    <p>
                      A verified proof guarantees that an enclave running the pinned image authenticated the configured HTTPS endpoint, sent the exact policy request, and extracted the result deterministically. Switching who runs the prover never alters these rules.
                    </p>
                    <div className="grid gap-2.5">
                      {[
                        ["Upstream origin", "The HTTPS API serves truthful data. A proof proves what the API returned, not that the venue was honest."],
                        ["Pinned HTTPS CAs", "Your selected CA bundle certifies the origin honestly. Updating CAs changes caBundleHash without rebuilding the enclave."],
                        ["AWS Nitro TEE & PKI", "Hardware isolation protects the TLS session and AWS Nitro PKI signs enclave measurements (PCR0–PCR2) and NSM time."],
                        ["Reviewed release & policy", "Consumer pins expected PCR0–PCR2, policy bytes, CA digest, and VK from trusted sources and enforces challenge + freshness."],
                        ["Proving system", "gnark Groth16 over BN254 relies on a circuit-specific ceremony and classical pairing assumptions. Decoupled profileId allows swapping to a post-quantum backend later."],
                      ].map(([title, desc]) => (
                        <div key={title} className="grid gap-0.5 rounded-xl border border-border/70 bg-muted/30 px-4 py-3 sm:grid-cols-[12rem_minmax(0,1fr)] sm:gap-4">
                          <span className="font-mono text-xs font-medium text-foreground">{title}</span>
                          <span className="text-xs text-muted-foreground">{desc}</span>
                        </div>
                      ))}
                    </div>
                  </>
                )}

                {activePage === "specs" && (
                  <>
                    <p>
                      Deep architectural specs, wire formats, cost models, and day-2 runbooks live directly in <code>./docs/</code> in the repository:
                    </p>
                    <p>Contact <a href="mailto:james@nanofetch.dev">james@nanofetch.dev</a> for help with NanoFetch.</p>
                    <div className="grid gap-3 sm:grid-cols-2">
                      {repoDocs.map((doc) => (
                        <a
                          key={doc.path}
                          href={`${REPO_BASE}/${doc.path}`}
                          target="_blank"
                          rel="noreferrer"
                          className="group grid gap-1.5 rounded-2xl border border-border/80 bg-muted/25 p-4 transition-colors hover:border-foreground/30 hover:bg-muted/50"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <code className="text-xs font-medium text-foreground">{doc.path}</code>
                            <ArrowUpRightIcon className="size-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
                          </div>
                          <p className="font-display text-base tracking-tight text-foreground">{doc.title}</p>
                          <p className="text-xs text-muted-foreground">{doc.summary}</p>
                        </a>
                      ))}
                    </div>
                  </>
                )}
              </CardContent>
            </div>

            <CardFooter className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 px-6 py-4">
              <div className="flex flex-wrap items-center gap-2">
                {activePage === "quickstart" && (
                  <>
                    <GlassButton asChild size="md" material="tinted" className="bg-primary text-primary-foreground" icon={<ArrowUpRightIcon />}>
                      <a href="/playground">Open Playground</a>
                    </GlassButton>
                    <GlassButton asChild size="md" material="clear">
                      <a href={gatewayUrl(baseUrl, "/llms.txt")}>llms.txt</a>
                    </GlassButton>
                  </>
                )}
                {activePage === "policies" && (
                  <GlassButton asChild size="md" material="clear" icon={<ArrowUpRightIcon />}>
                    <a href={gatewayUrl(baseUrl, "/v1/policies")}>Inspect live catalog JSON</a>
                  </GlassButton>
                )}
                {activePage === "verification" && (
                  <GlassButton asChild size="md" material="clear" icon={<ArrowUpRightIcon />}>
                    <a href="/playground?view=archive">Open archive replay</a>
                  </GlassButton>
                )}
                {activePage === "trust" && (
                  <GlassButton asChild size="md" material="clear" icon={<ArrowUpRightIcon />}>
                    <a href="/status">View pinned PCR0–PCR2</a>
                  </GlassButton>
                )}
                {activePage === "self-host" && (
                  <GlassButton asChild size="md" material="clear" icon={<ArrowUpRightIcon />}>
                    <a href={`${REPO_BASE}/docs/self-hosting.md`} target="_blank" rel="noreferrer">Full self-hosting.md</a>
                  </GlassButton>
                )}
              </div>

              <div className="ml-auto flex flex-wrap items-center gap-2">
                {prevMeta && (
                  <GlassButton type="button" size="md" material="clear" onClick={() => selectPage(prevMeta.id)}>
                    Previous: {prevMeta.title}
                  </GlassButton>
                )}
                {nextMeta && (
                  <GlassButton type="button" size="md" material="clear" icon={<ArrowRightIcon />} onClick={() => selectPage(nextMeta.id)}>
                    Next: {nextMeta.title}
                  </GlassButton>
                )}
              </div>
            </CardFooter>
          </Card>
        </div>
      ) : (
        <div id="reference" className="grid gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <GlassButton asChild size="md" material="clear" icon={<ArrowUpRightIcon />}>
              <a href={gatewayUrl(baseUrl, "/openapi.json")}>OpenAPI JSON</a>
            </GlassButton>
            <GlassButton asChild size="md" material="clear" icon={<ArrowUpRightIcon />}>
              <a href={gatewayUrl(baseUrl, "/llms.txt")}>Agent instructions</a>
            </GlassButton>
          </div>
          <DiscoveryPanel baseUrl={baseUrl} />
        </div>
      )}
    </div>
  );
}
