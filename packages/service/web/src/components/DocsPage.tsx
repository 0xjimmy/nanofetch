import { GlassButton } from "@/components/liquid-glass/glass-button";
import { GlassTabs } from "@/components/liquid-glass/glass-tabs";
import { useEffect, useState } from "react";
import { VARIANT_CONFIG } from "../../../src/config/variant.generated.ts";
import { gatewayUrl } from "../lib/api.ts";
import { DiscoveryPanel } from "./DiscoveryPanel.tsx";
import { ArrowRightIcon, ArrowUpRightIcon } from "./Icons.tsx";
import { Badge, CopyBlock } from "./Shared.tsx";
import { Button } from "./ui/button.tsx";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "./ui/card.tsx";

const docPages = [
  { id: "quickstart", title: "Quickstart", summary: "Send an observation request using an API key, x402, or MPP." },
  { id: "jobs", title: "Live jobs", summary: "Handle immediate 200 responses and poll queued 202 Nitro jobs." },
  { id: "verification", title: "Verification and replay", summary: "Verify the Groth16 proof and Nitro evidence in browser or via API." },
  { id: "policies", title: "Feed policies", summary: "Inspect deterministic HTTPS request templates and field extraction rules." },
  { id: "trust", title: "Trust and freshness", summary: "Understand enclave PCR measurements, CA pinning, and challenge freshness." },
] as const;

type DocPageId = (typeof docPages)[number]["id"];

function isDocPageId(value: string): value is DocPageId {
  return docPages.some((item) => item.id === value);
}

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
  const request = JSON.stringify({ feed: VARIANT_CONFIG.defaultFeed });
  const command = [
    `curl -i '${observeUrl}' \\`,
    "  -H 'Content-Type: application/json' \\",
    '  -H "X-API-Key: $NANOFETCH_API_KEY" \\',
    `  --data '${request}'`,
  ].join("\n");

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
        <div className="grid items-start gap-6 lg:grid-cols-[14.5rem_minmax(0,1fr)]">
          <nav aria-label="Documentation chapters" className="grid gap-1 rounded-2xl border border-border/70 bg-card/75 p-2 backdrop-blur-sm lg:sticky lg:top-20">
            <p className="px-2.5 py-1.5 font-mono text-[11px] tracking-wider text-muted-foreground uppercase">Chapters</p>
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

          <Card className="min-h-[26rem] justify-between bg-card/85 py-0 backdrop-blur-sm">
            <div>
              <CardHeader className="border-b border-border/60 px-6 py-5">
                <p className="font-mono text-xs tracking-wider text-muted-foreground uppercase">
                  Chapter {String(currentIndex + 1).padStart(2, "0")}
                </p>
                <CardTitle className="font-display text-2xl tracking-tight">{currentMeta.title}</CardTitle>
                <CardDescription>{currentMeta.summary}</CardDescription>
              </CardHeader>

              <CardContent className="grid gap-4 px-6 py-6 text-sm leading-relaxed">
                {activePage === "quickstart" && (
                  <>
                    <p>
                      Choose a feed from the public catalog, or pass an inline policy if enabled on the gateway. Every request can be authorized with an API key or settled per call via <strong>x402</strong> or <strong>MPP</strong>.
                    </p>
                    <CopyBlock label="Request an observation with an API key" value={command} />
                    <p className="text-muted-foreground">
                      To pay per request from a wallet, open the Playground and choose <strong>x402</strong> or <strong>MPP</strong>, then click <strong>Inspect payment terms</strong> to preview the amount and network before signing.
                    </p>
                  </>
                )}

                {activePage === "jobs" && (
                  <>
                    <p>
                      When the Nitro prover is warm and responds quickly, <code>POST /v1/observe</code> returns <code>200 OK</code> with the complete observation and proof bundle inline.
                    </p>
                    <p>
                      When an EC2 Nitro host is waking from standby or proving takes longer than the synchronous window, the gateway returns <code>202 Accepted</code> with a <code>jobId</code>.
                    </p>
                    <p className="text-muted-foreground">
                      Poll <code>GET /v1/jobs/:id</code> for step-by-step progress. Once completed, fetch the archived evidence from <code>GET /v1/archive/:observationId</code>. The Playground handles polling and replay automatically.
                    </p>
                  </>
                )}

                {activePage === "verification" && (
                  <>
                    <p>
                      Open any observation in the Playground and click <strong>Verify in browser</strong>. Groth16 WASM runs locally in your browser to validate the proof, AWS Root-G1 chain, PCR0–PCR2 measurements, and challenge commitment against the single pinned verification key with zero gateway calls.
                    </p>
                    <p>
                      <strong>Archive replay</strong> re-verifies a saved historical observation against its recorded challenge; it proves historical authenticity, not current freshness.
                    </p>
                    <p className="text-muted-foreground">
                      For headless pipelines or scripts, send the feed or policy, evidence JSON, and <code>expectedChallenge</code> to <code>POST /v1/verify</code>.
                    </p>
                  </>
                )}

                {activePage === "policies" && (
                  <>
                    <p>
                      A feed policy locks down the exact HTTPS method, URL, headers, JSONPath/decimal extraction rules, and timing limits enforced inside the Nitro enclave.
                    </p>
                    <p>
                      You can inspect every catalog policy in the Playground under the <strong>Feed policy</strong> tab before running a request.
                    </p>
                    <p className="text-muted-foreground">
                      If the gateway permits inline policies, send a <code>policy</code> object instead of a <code>feed</code> slug. Operators can manage catalog policies live in Admin without rebuilding the enclave image.
                    </p>
                  </>
                )}

                {activePage === "trust" && (
                  <>
                    <p>
                      Each proof cryptographically binds the extracted output to a measured AWS Nitro Enclave image (pinned PCR0–PCR2), the exact HTTPS request defined by the policy, and the pinned TLS CA bundle digest.
                    </p>
                    <p>
                      It does <strong>not</strong> guarantee that an upstream API reported truthful market data—only that the data genuinely came from that HTTPS origin under those rules.
                    </p>
                    <p>
                      Proofs use <code>gnark</code> Groth16 over BN254 for 384-byte proofs and fast on-chain and browser verification, which relies on a circuit-specific setup ceremony and classical pairing assumptions. Because the proof profile is decoupled from the enclave payload, the proving scheme can be replaced by a fast post-quantum backend when practical.
                    </p>
                    <p className="text-muted-foreground">
                      Always supply a fresh, unpredictable 32-byte <code>challenge</code> and verify the policy hash, CA bundle digest, challenge, and source timestamp before consuming an observation.
                    </p>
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
                      <a href={gatewayUrl(baseUrl, "/v1/policies")}>Policy catalog</a>
                    </GlassButton>
                  </>
                )}
                {activePage === "verification" && (
                  <GlassButton asChild size="md" material="clear" icon={<ArrowUpRightIcon />}>
                    <a href="/playground?view=archive">Open archive replay</a>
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
