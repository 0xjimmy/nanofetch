import { GlassButton } from "@/components/liquid-glass/glass-button";
import { GlassCard } from "@/components/liquid-glass/glass-card";
import { GlassTabs } from "@/components/liquid-glass/glass-tabs";
import { useState } from "react";
import { BackdropGrid, DitherBand } from "./DitherBand.tsx";
import { ArrowRightIcon, ArrowUpRightIcon, CpuIcon, GlobeIcon, KeyIcon, LockIcon, ShieldCheckIcon } from "./Icons.tsx";
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "./ui/card.tsx";

const schemaExamples = {
  market: {
    title: "BTC Mark Price",
    summary: "Fetch a live perpetual mark price from Hyperliquid with a proof any contract or agent can check.",
    rows: [
      ["Endpoint", "POST api.hyperliquid.xyz/info"],
      ["Value", "BTC mark price"],
      ["Verify on", "Browser · EVM · Solana"],
    ] as const,
    snippet: `{
  "name": "hyperliquid-perp-btc-mark",
  "request": {
    "method": "POST",
    "url": "https://api.hyperliquid.xyz/info",
    "body": { "type": "metaAndAssetCtxs" }
  },
  "output": [{ "name": "markPrice", "expr": "dec(ctx.markPx, 8)" }]
}`,
  },
  custom: {
    title: "Any Public JSON API",
    summary: "Point at any public REST endpoint—weather, sports, rates, or exchange data—and extract the fields you need.",
    rows: [
      ["Endpoint", "GET api.open-meteo.com/v1/forecast"],
      ["Value", "City temperature (°C)"],
      ["TLS trust", "Default roots or custom CA upload"],
    ] as const,
    snippet: `{
  "name": "tokyo-temperature",
  "request": {
    "method": "GET",
    "url": "https://api.open-meteo.com/v1/forecast?latitude=35.68&longitude=139.69&current=temperature_2m"
  },
  "output": [{ "name": "tempC", "expr": "dec($.current.temperature_2m, 2)" }]
}`,
  },
} as const;

const proofPipeline = [
  {
    step: "01",
    title: "End Server",
    detail: "Public HTTPS API responds over TLS 1.3 verified against a pinned CA root.",
    Icon: GlobeIcon,
    accent: "default",
  },
  {
    step: "02",
    title: "AWS Nitro Instance",
    detail: "Isolated enclave runs the approved code, extracts JSON, and signs a Nitro attestation.",
    Icon: CpuIcon,
    accent: "default",
  },
  {
    step: "03",
    title: "ZK Proof",
    detail: "Attestation, CA check, and extracted value compress into one 384-byte proof.",
    Icon: LockIcon,
    accent: "positive",
  },
  {
    step: "04",
    title: "Independent Verifier",
    detail: "Browser, EVM, or Solana verifies the proof (~12 ms in browser) with zero server trust.",
    Icon: ShieldCheckIcon,
    accent: "positive",
  },
] as const;

const trustPillars = [
  { name: "End Server", note: "The upstream API returns accurate data." },
  { name: "CA Root", note: "The chosen HTTPS certificate authority." },
  { name: "Nitro Attestation", note: "AWS Nitro hardware isolation & signing." },
  { name: "ZK Proof", note: "Open-source proof circuit & verifier." },
] as const;

type ComparisonRow = {
  oracle: string;
  highlight?: boolean;
  trustRoot: string;
  selfHost: { label: string; tone: "good" | "warn" | "muted" };
  liveness: string;
  scope: string;
};

const comparisonRows: readonly ComparisonRow[] = [
  {
    oracle: "NanoFetch",
    highlight: true,
    trustRoot: "AWS Nitro TEE + ZK proof",
    selfHost: { label: "Yes", tone: "good" },
    liveness: "Any host or yourself",
    scope: "Any public HTTPS API",
  },
  {
    oracle: "Chainlink",
    trustRoot: "Oracle node committee",
    selfHost: { label: "No", tone: "muted" },
    liveness: "Chainlink network",
    scope: "Curated feeds",
  },
  {
    oracle: "Pyth",
    trustRoot: "Publishers & routers",
    selfHost: { label: "Relay only", tone: "warn" },
    liveness: "Pyth network",
    scope: "Curated feeds",
  },
  {
    oracle: "RedStone",
    trustRoot: "Whitelisted signers",
    selfHost: { label: "Relay only", tone: "warn" },
    liveness: "RedStone signers",
    scope: "Curated feeds",
  },
  {
    oracle: "UMA",
    trustRoot: "Bonds & token voting",
    selfHost: { label: "Bonded", tone: "warn" },
    liveness: "Token voters",
    scope: "Subjective events (hours–days)",
  },
  {
    oracle: "Primus zkTLS",
    trustRoot: "Attestor + TLS proof",
    selfHost: { label: "Limited", tone: "warn" },
    liveness: "Attestor network",
    scope: "Public & private HTTPS",
  },
];

export function HomePage(_props: { onOpenSample?: (signal: AbortSignal) => Promise<void> }) {
  const [schemaTab, setSchemaTab] = useState<"market" | "custom">("market");
  const activeSchema = schemaExamples[schemaTab];

  return (
    <div className="grid gap-14 pb-12">
      {/* Borderless Hero with visible light-mode tinted dither + grid */}
      <section
        aria-labelledby="home-title"
        className="relative isolate flex min-h-[26rem] flex-col items-center justify-center gap-6 overflow-hidden rounded-[2rem] bg-positive/[0.045] px-5 pt-14 pb-28 text-center md:min-h-[30rem] dark:bg-positive/[0.06]"
      >
        <BackdropGrid />
        <DitherBand className="h-44 sm:h-56" />

        <h1
          id="home-title"
          className="relative max-w-[18ch] font-display text-[clamp(2.8rem,7vw,5.4rem)] leading-[0.95] tracking-tight text-balance"
        >
          Prove any API endpoint.
        </h1>

        <p className="relative max-w-[50ch] text-base leading-relaxed text-balance text-muted-foreground sm:text-lg">
          Fetch data from any public HTTPS API with a cryptographic proof of where it came from. Pay per request or run the prover yourself.
        </p>

        <div className="relative mt-1 flex flex-wrap items-center justify-center gap-3">
          <GlassButton asChild size="lg" material="tinted" className="bg-primary text-primary-foreground" icon={<ArrowRightIcon />}>
            <a href="/playground">Open Playground</a>
          </GlassButton>
          <GlassButton asChild size="lg" material="clear" icon={<ArrowUpRightIcon />}>
            <a href="/docs">Docs</a>
          </GlassButton>
        </div>
      </section>

      {/* Custom Schemas + Hosted vs Self-Hosted */}
      <section aria-labelledby="specimen-title" className="grid gap-5">
        <div className="flex flex-wrap items-end justify-between gap-3 px-1">
          <h2 id="specimen-title" className="font-display text-2xl tracking-tight sm:text-3xl">
            Custom schemas. Hosted or self-hosted.
          </h2>
          <GlassTabs
            aria-label="Schema preview examples"
            size="sm"
            className="w-fit"
            value={schemaTab}
            onValueChange={(value) => setSchemaTab(value)}
            options={[
              { value: "market", label: "Market price" },
              { value: "custom", label: "Custom API" },
            ]}
          />
        </div>

        <div className="grid gap-5 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]">
          <GlassCard className="flex flex-col justify-between gap-5 rounded-3xl p-6">
            <div className="grid gap-4">
              <div className="grid gap-1.5">
                <p className="font-display text-2xl tracking-tight sm:text-3xl">{activeSchema.title}</p>
                <p className="text-sm leading-relaxed opacity-75">{activeSchema.summary}</p>
              </div>
              <dl className="grid gap-2 rounded-2xl border border-current/10 bg-current/[0.03] p-3.5 font-mono text-xs">
                {activeSchema.rows.map(([key, val]) => (
                  <div key={key} className="flex flex-wrap justify-between gap-2">
                    <dt className="opacity-60">{key}</dt>
                    <dd className="break-all text-right">{val}</dd>
                  </div>
                ))}
              </dl>
              <pre className="m-0 text-[11px] leading-relaxed"><code>{activeSchema.snippet}</code></pre>
            </div>

            <div className="flex flex-wrap items-center justify-end border-t border-current/10 pt-4">
              <GlassButton asChild size="md" material="tinted" className="bg-primary text-primary-foreground" icon={<ArrowRightIcon />}>
                <a href="/playground">Open Playground</a>
              </GlassButton>
            </div>
          </GlassCard>

          <div className="grid gap-4">
            <Card className="justify-between bg-card/90 py-0">
              <CardHeader className="flex flex-row items-center justify-between border-b border-border/60 px-6 py-4">
                <CardTitle className="font-display text-xl tracking-tight">Use as a service</CardTitle>
                <KeyIcon className="size-4 text-muted-foreground" />
              </CardHeader>
              <CardContent className="grid gap-2 px-6 py-4 text-sm text-muted-foreground">
                <p>Pay per proof over <strong className="text-foreground">x402</strong> or <strong className="text-foreground">MPP</strong>, or use an API key.</p>
                <p>Ready for AI agents and web apps with zero infrastructure to manage.</p>
                <p>Manage feeds, pricing, and keys live from the built-in admin panel.</p>
              </CardContent>
              <CardFooter className="border-t border-border/60 px-6 py-3.5">
                <GlassButton asChild size="md" material="clear" icon={<ArrowUpRightIcon />}>
                  <a href="/docs#quickstart">Quickstart</a>
                </GlassButton>
              </CardFooter>
            </Card>

            <Card className="justify-between border-positive/30 bg-card/90 py-0">
              <CardHeader className="flex flex-row items-center justify-between border-b border-border/60 px-6 py-4">
                <CardTitle className="font-display text-xl tracking-tight">Self-host the prover</CardTitle>
                <GlobeIcon className="size-4 text-positive" />
              </CardHeader>
              <CardContent className="grid gap-2 px-6 py-4 text-sm text-muted-foreground">
                <p>Deploy your own prover on AWS with one command—or run the full hosted stack.</p>
                <p>If our gateway goes offline, another prover can still produce fresh proofs your verifier accepts.</p>
                <p>No operator registration, bonding, or feed approval gatekeepers.</p>
              </CardContent>
              <CardFooter className="border-t border-border/60 px-6 py-3.5">
                <GlassButton asChild size="md" material="clear" icon={<ArrowRightIcon />}>
                  <a href="/docs#self-host">Self-host guide</a>
                </GlassButton>
              </CardFooter>
            </Card>
          </div>
        </div>
      </section>

      {/* Stylized Minimal Proof Generation Flow + Trust Assumptions */}
      <section aria-labelledby="proof-flow-title" className="grid gap-5">
        <h2 id="proof-flow-title" className="px-1 font-display text-2xl tracking-tight sm:text-3xl">
          Proof generation &amp; trust model
        </h2>

        <div className="relative isolate grid gap-6 overflow-hidden rounded-[2rem] border border-border bg-positive/[0.035] p-5 sm:p-7 dark:bg-positive/[0.05]">
          <div aria-hidden="true" className="dither-accent pointer-events-none absolute inset-0 opacity-85" />

          {/* 4-node connected flow chart */}
          <ol className="relative grid gap-3 lg:grid-cols-4">
            {proofPipeline.map(({ step, title, detail, Icon, accent }, index) => (
              <li key={title} className="relative min-w-0">
                <Card
                  className={
                    accent === "positive"
                      ? "flex h-full flex-col justify-between gap-4 rounded-2xl border-positive/35 bg-card p-5 shadow-xs"
                      : "flex h-full flex-col justify-between gap-4 rounded-2xl border-border bg-card p-5 shadow-xs"
                  }
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={
                        accent === "positive"
                          ? "grid size-9 place-items-center rounded-xl border border-positive/30 bg-positive/12 text-positive"
                          : "grid size-9 place-items-center rounded-xl border border-border bg-muted text-foreground"
                      }
                    >
                      <Icon className="size-4.5" />
                    </span>
                    <span className="font-mono text-xs text-muted-foreground">{step}</span>
                  </div>
                  <div className="grid gap-1.5">
                    <h3 className="font-display text-lg tracking-tight text-foreground">{title}</h3>
                    <p className="text-sm leading-relaxed text-muted-foreground">{detail}</p>
                  </div>
                </Card>
                {index < proofPipeline.length - 1 && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1/2 -right-3 z-10 hidden size-6 -translate-y-1/2 place-items-center rounded-full border border-positive/35 bg-background text-positive shadow-xs lg:grid"
                  >
                    <ArrowRightIcon className="size-3.5" />
                  </span>
                )}
              </li>
            ))}
          </ol>

          {/* Trust Assumptions + Spawn Your Own Deployment callout */}
          <div className="relative grid gap-4 rounded-2xl border border-border bg-background/92 p-5 backdrop-blur-sm">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {trustPillars.map(({ name, note }, idx) => (
                <div key={name} className="grid gap-1 rounded-xl border border-border/80 bg-muted/35 px-3.5 py-3">
                  <p className="font-mono text-xs font-medium text-foreground">
                    {idx + 1}. {name}
                  </p>
                  <p className="text-xs leading-relaxed text-muted-foreground">{note}</p>
                </div>
              ))}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/70 pt-4">
              <p className="max-w-[66ch] text-sm leading-relaxed text-muted-foreground">
                <strong className="text-foreground">Zero gateway lock-in:</strong> you only trust the end server, CA root, AWS Nitro attestation, and ZK proof—never our hosted gateway. Spawn your own deployment and generate your own proofs whenever you want.
              </p>
              <div className="flex flex-wrap gap-2">
                <GlassButton asChild size="md" material="clear" icon={<ArrowUpRightIcon />}>
                  <a href="/docs#self-host">Self-host guide</a>
                </GlassButton>
                <GlassButton asChild size="md" material="clear" icon={<ArrowUpRightIcon />}>
                  <a href="/status">Service status</a>
                </GlassButton>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Comparison Matrix */}
      <section aria-labelledby="compare-title" className="grid gap-5">
        <h2 id="compare-title" className="px-1 font-display text-2xl tracking-tight sm:text-3xl">
          How NanoFetch compares
        </h2>

        <Card className="overflow-hidden border-border bg-card py-0">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[42rem] border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/50 font-mono text-xs text-muted-foreground">
                  <th className="px-5 py-3.5 font-medium">Oracle</th>
                  <th className="px-4 py-3.5 font-medium">Trust model</th>
                  <th className="px-4 py-3.5 font-medium">Self-host fresh proofs</th>
                  <th className="px-4 py-3.5 font-medium">Liveness</th>
                  <th className="px-5 py-3.5 font-medium">Data scope</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/70">
                {comparisonRows.map((row) => (
                  <tr
                    key={row.oracle}
                    className={row.highlight ? "bg-positive/[0.06] font-medium" : "hover:bg-muted/30"}
                  >
                    <td className="px-5 py-3.5 font-display text-base tracking-tight text-foreground">
                      {row.oracle}
                    </td>
                    <td className="px-4 py-3.5 text-muted-foreground">{row.trustRoot}</td>
                    <td className="px-4 py-3.5">
                      <span
                        className={
                          row.selfHost.tone === "good"
                            ? "inline-flex items-center rounded-full border border-positive/30 bg-positive/10 px-2.5 py-0.5 font-mono text-xs text-positive"
                            : row.selfHost.tone === "warn"
                              ? "inline-flex items-center rounded-full border border-warning/30 bg-warning/10 px-2.5 py-0.5 font-mono text-xs text-warning"
                              : "inline-flex items-center rounded-full border border-border bg-muted px-2.5 py-0.5 font-mono text-xs text-muted-foreground"
                        }
                      >
                        {row.selfHost.label}
                      </span>
                    </td>
                    <td className="px-4 py-3.5 text-muted-foreground">{row.liveness}</td>
                    <td className="px-5 py-3.5 text-muted-foreground">{row.scope}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      </section>
    </div>
  );
}
