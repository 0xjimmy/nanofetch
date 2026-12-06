import { GlassBadge } from "@/components/liquid-glass/glass-badge";
import { GlassButton } from "@/components/liquid-glass/glass-button";
import { GlassCard } from "@/components/liquid-glass/glass-card";
import { lazy, Suspense } from "react";
import { BackdropGrid, DitherBand } from "./DitherBand.tsx";
import { ArrowRightIcon, ArrowUpRightIcon, CpuIcon, GlobeIcon, LockIcon, ShieldCheckIcon } from "./Icons.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "./ui/card.tsx";

const SampleProofAction = lazy(() => import("./SampleProofAction.tsx").then(({ SampleProofAction }) => ({ default: SampleProofAction })));

const stages = [
  {
    step: "01",
    name: "HTTPS origin",
    detail: "Query a public REST API over TLS 1.3 inside an isolated enclave egress tunnel.",
    Icon: GlobeIcon,
  },
  {
    step: "02",
    name: "Nitro enclave",
    detail: "AWS Nitro measures PCR0–PCR2 and applies the deterministic feed policy to the response.",
    Icon: CpuIcon,
  },
  {
    step: "03",
    name: "UltraHonk ZK",
    detail: "Barretenberg proves the enclave signature, CA chain, and extracted values in zero knowledge.",
    Icon: LockIcon,
  },
  {
    step: "04",
    name: "Client verification",
    detail: "Verify the attestation and ZK proof directly in your browser or settle on-chain.",
    Icon: ShieldCheckIcon,
  },
] as const;

const specimen = {
  feed: "hyperliquid-perp-btc-mark",
  endpoint: "POST https://api.hyperliquid.xyz/info",
  extract: "$.ctx.markPx -> u128 (scale 8)",
  proof: "zk-nitro-v2 · Barretenberg UltraHonk",
  access: "API key · x402 · MPP",
};

export function HomePage({ onOpenSample }: { onOpenSample: (signal: AbortSignal) => Promise<void> }) {
  return (
    <div className="grid gap-12 pb-12">
      <section
        aria-labelledby="home-title"
        className="relative isolate flex min-h-[29rem] flex-col items-center justify-center gap-6 overflow-hidden rounded-[2rem] border border-border bg-card px-5 pt-14 pb-28 text-center md:min-h-[34rem]"
      >
        <BackdropGrid />
        <DitherBand className="h-48 sm:h-60" />

        <div className="relative flex flex-wrap items-center justify-center gap-2.5">
          <Badge variant="outline" className="rounded-full bg-background/80 px-3 py-1 font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
            Verifiable HTTPS Oracle
          </Badge>
          <GlassBadge className="bg-primary text-primary-foreground">
            Nitro
          </GlassBadge>
        </div>

        <h1
          id="home-title"
          className="relative max-w-[20ch] font-display text-[clamp(2.75rem,7vw,5.4rem)] leading-[0.96] tracking-tight text-balance"
        >
          Prove any public API in your browser.
        </h1>

        <p className="relative max-w-[52ch] text-base leading-relaxed text-balance text-muted-foreground sm:text-lg">
          NanoFetch fetches live HTTPS endpoints inside AWS Nitro Enclaves, binds the response to a Barretenberg UltraHonk proof, and verifies every claim locally with zero trust in the gateway.
        </p>

        <div className="relative mt-2 flex flex-wrap items-center justify-center gap-3">
          <GlassButton asChild size="lg" material="tinted" className="bg-primary text-primary-foreground" icon={<ArrowRightIcon />}>
            <a href="/playground">Open Playground</a>
          </GlassButton>
          <GlassButton asChild size="lg" material="clear" icon={<ArrowUpRightIcon />}>
            <a href="/docs">Read Docs</a>
          </GlassButton>
        </div>
      </section>

      <section aria-labelledby="specimen-title" className="grid gap-5">
        <div className="flex flex-wrap items-end justify-between gap-3 px-1">
          <div className="grid gap-1">
            <p className="font-mono text-xs tracking-wider text-muted-foreground uppercase">Product preview</p>
            <h2 id="specimen-title" className="font-display text-2xl tracking-tight sm:text-3xl">What a verifiable observation contains</h2>
          </div>
          <Badge variant="secondary" className="font-mono text-xs">Zero-trust verification</Badge>
        </div>

        <div className="relative isolate grid gap-5 overflow-hidden rounded-[2rem] border border-border bg-muted/40 p-5 sm:p-7 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)]">
          <div aria-hidden="true" className="dither-accent pointer-events-none absolute inset-0 opacity-75" />

          <GlassCard className="relative flex flex-col justify-between gap-6 rounded-3xl p-6">
            <div className="grid gap-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-xs uppercase opacity-65">Feed policy · {specimen.feed}</span>
                <Badge variant="outline" className="font-mono text-[11px]">
                  Attested + ZK
                </Badge>
              </div>
              <div className="grid gap-2">
                <p className="font-display text-3xl tracking-tight sm:text-4xl">BTC · Perpetual Mark</p>
                <p className="text-sm leading-relaxed opacity-75">
                  Instead of trusting an oracle operator, clients verify a Nitro COSE attestation, X.509 root pin, and Barretenberg UltraHonk proof over the exact extracted JSON fields.
                </p>
              </div>
              <dl className="grid gap-2.5 rounded-2xl border border-current/10 bg-current/[0.04] p-4 font-mono text-xs">
                <div className="flex flex-wrap justify-between gap-2">
                  <dt className="opacity-60">Origin</dt>
                  <dd className="break-all">{specimen.endpoint}</dd>
                </div>
                <div className="flex flex-wrap justify-between gap-2">
                  <dt className="opacity-60">Extraction</dt>
                  <dd className="break-all">{specimen.extract}</dd>
                </div>
                <div className="flex flex-wrap justify-between gap-2">
                  <dt className="opacity-60">Proof system</dt>
                  <dd>{specimen.proof}</dd>
                </div>
                <div className="flex flex-wrap justify-between gap-2">
                  <dt className="opacity-60">Metering</dt>
                  <dd>{specimen.access}</dd>
                </div>
              </dl>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-current/10 pt-4">
              <span className="text-xs opacity-70">Inspect a real archived proof or trigger a live enclave request.</span>
              <Suspense fallback={<Button size="lg" asChild><a href="/playground?view=archive">Open sample proof</a></Button>}>
                <SampleProofAction onOpen={onOpenSample} />
              </Suspense>
            </div>
          </GlassCard>

          <ol className="relative grid gap-4 sm:grid-cols-2">
            {stages.map(({ step, name, detail, Icon }) => (
              <li key={name} className="min-w-0">
                <GlassCard className="flex h-full flex-col justify-between gap-4 rounded-3xl p-5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="grid size-10 place-items-center rounded-2xl border border-current/10 bg-current/[0.05]">
                      <Icon className="size-5" />
                    </span>
                    <span className="font-mono text-xs font-medium opacity-60">{step}</span>
                  </div>
                  <div className="grid gap-1.5">
                    <h3 className="font-display text-xl tracking-tight">{name}</h3>
                    <p className="text-sm leading-relaxed opacity-75">{detail}</p>
                  </div>
                </GlassCard>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section aria-label="What you can trust">
        <Card className="border-border bg-card py-0">
          <CardHeader className="px-6 pt-5 pb-2">
            <p className="font-mono text-xs tracking-wider text-muted-foreground uppercase">Cryptographic boundary</p>
            <CardTitle className="font-display text-xl tracking-tight">What the proof guarantees</CardTitle>
          </CardHeader>
          <CardContent className="px-6 pb-4">
            <p className="max-w-[70ch] text-sm leading-relaxed text-muted-foreground">
              The attestation and ZK proof establish that a measured AWS Nitro Enclave fetched the specified HTTPS origin under your pinned CA bundle and extracted the result according to the policy. The upstream API remains responsible for the accuracy of the source data.
            </p>
          </CardContent>
          <CardFooter className="justify-end border-t border-border/70 px-6 py-4">
            <GlassButton asChild size="md" material="clear" icon={<ArrowUpRightIcon />}>
              <a href="/docs#verification">Verification guide</a>
            </GlassButton>
          </CardFooter>
        </Card>
      </section>
    </div>
  );
}
