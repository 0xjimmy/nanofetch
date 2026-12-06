import { GlassButton } from "@/components/liquid-glass/glass-button";
import { GlassTabs } from "@/components/liquid-glass/glass-tabs";
import { useEffect, useState } from "react";
import type { JobRecord, JobStepName, JobStepStatus } from "../../../src/types.ts";
import { decodeBase64Json, errorMessage, GatewayError, getJob, parsePaymentAuthenticate } from "../lib/api.ts";
import { activeProofLabel } from "../lib/proof-progress.ts";
import type { Run } from "../lib/proof-progress.ts";
import { LoadingStatus } from "./Activity.tsx";
import { Badge, CodeBlock } from "./Shared.tsx";
import { Alert, AlertDescription } from "./ui/alert.tsx";
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "./ui/card.tsx";

const stages: ReadonlyArray<{ name: JobStepName; label: string }> = [
  { name: "auth_checked", label: "Authorize request" },
  { name: "fleet_ready", label: "Wait for Nitro" },
  { name: "cache_checked", label: "Look up cached proofs" },
  { name: "prover_dispatched", label: "Wait for EC2 proof" },
  { name: "nitro_fetched", label: "Fetch and attest" },
  { name: "proof_generated", label: "Generate ZK proof" },
  { name: "enclave_observed", label: "Verify ZK evidence" },
  { name: "archived_r2", label: "Archive verified observation" },
  { name: "payment_settled", label: "Settle payment or use quota" },
];

const tones = {
  pending: "neutral",
  running: "progress",
  ok: "good",
  skipped: "neutral",
  failed: "bad",
} satisfies Record<JobStepStatus, "neutral" | "progress" | "good" | "bad">;

type JobState = {
  baseUrl: string;
  jobId: string;
  job?: JobRecord;
  error?: string;
};

export function useJob(baseUrl: string, jobId: string | undefined, live: boolean) {
  const [state, setState] = useState<JobState>();

  useEffect(() => {
    if (!jobId) return;
    const controller = new AbortController();
    let timer: number | undefined;

    async function poll(id: string) {
      let again = live;
      try {
        const job = await getJob(baseUrl, id, controller.signal);
        if (controller.signal.aborted) return;
        setState({ baseUrl, jobId: id, job });
        again = live && job.status === "running";
      } catch (error) {
        if (controller.signal.aborted) return;
        if (!(error instanceof GatewayError && error.status === 404 && live)) {
          setState((prior) => ({
            baseUrl,
            jobId: id,
            job: prior?.baseUrl === baseUrl && prior.jobId === id ? prior.job : undefined,
            error: errorMessage(error),
          }));
        }
      }
      if (again) timer = window.setTimeout(() => void poll(id), 400);
    }

    void poll(jobId);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [baseUrl, jobId, live]);

  return state?.baseUrl === baseUrl && state.jobId === jobId ? state : undefined;
}

function PaymentHeader({ name, value, decode }: {
  name: string;
  value: string | undefined;
  decode: (value: string) => unknown;
}) {
  const [mode, setMode] = useState<"decoded" | "raw">("decoded");
  let decoded: unknown;
  if (value) {
    try {
      decoded = decode(value);
    } catch {
      decoded = "The console could not decode this header.";
    }
  }
  return (
    <div className="grid min-w-0 content-start gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-mono text-xs font-medium">{name}</h4>
        {value && (
          <GlassTabs
            aria-label={`${name} format`}
            size="sm"
            value={mode}
            onValueChange={setMode}
            options={[
              { value: "decoded", label: "Decoded" },
              { value: "raw", label: "Raw" },
            ]}
          />
        )}
      </div>
      {value
        ? <div className="max-h-48 overflow-auto"><CodeBlock value={mode === "decoded" ? decoded : value} raw={mode === "raw"} /></div>
        : <p className="wrap-anywhere text-sm text-muted-foreground">The gateway did not expose this header.</p>}
    </div>
  );
}

export function PipelineSteps({
  run, job, sandbox, canReplay, onReplay, onDismissReplay,
}: {
  run: Run;
  job: JobState | undefined;
  sandbox?: boolean;
  canReplay?: boolean;
  onReplay?: () => void;
  onDismissReplay?: () => void;
}) {
  const [challengeTab, setChallengeTab] = useState<"www" | "payment">("www");
  const steps = run.kind === "completed" && run.steps.length ? run.steps : job?.job?.steps;
  const parentBreakdownSkipped = steps?.some(
    (step) => step.name === "proof_generated" && step.status === "skipped",
  ) === true;
  const showParentBreakdown = !parentBreakdownSkipped;
  const visibleStages = stages.filter(({ name }) => {
    if (name === "prover_dispatched") return !showParentBreakdown;
    if (name === "nitro_fetched" || name === "proof_generated") return showParentBreakdown;
    return name !== "fleet_ready" || steps?.some((step) => step.name === name && step.status !== "skipped");
  });
  const activeLabel = activeProofLabel(run, steps);
  const active = activeLabel !== undefined;
  const jobId = "jobId" in run ? run.jobId : undefined;
  const status = active ? "Running" : run.kind === "completed" ? sandbox ? "Result ready" : "Proof received"
    : run.kind === "challenge" ? "HTTP 402" : run.kind === "failed" ? "Failed" : "Idle";
  const tone = active || run.kind === "challenge" ? "progress" : run.kind === "completed" ? "good"
    : run.kind === "failed" ? "bad" : "neutral";

  return (
    <Card aria-labelledby="pipeline-title" className="bg-card/85 py-0 backdrop-blur-sm">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 border-b border-border/60 px-5 py-4 sm:px-6">
        <div className="grid gap-1">
          <p className="font-mono text-xs tracking-wide text-muted-foreground uppercase">02 / Progress</p>
          <CardTitle id="pipeline-title" className="font-display text-xl tracking-tight">Proof progress</CardTitle>
        </div>
        <Badge tone={tone}>{status}</Badge>
      </CardHeader>

      <CardContent className="grid min-w-0 gap-4 px-5 py-4 sm:px-6">
        <div className="grid gap-1 wrap-anywhere text-sm text-muted-foreground">
          {activeLabel && <LoadingStatus>{activeLabel}…</LoadingStatus>}
          {run.kind === "idle" && "Run an observation to see each stage."}
          {(run.kind === "running" || run.kind === "waiting" || run.kind === "completed" || run.kind === "failed") && jobId && (
            <p className="flex flex-wrap items-center gap-2"><span>Job</span> <code>{jobId}</code></p>
          )}
          {run.kind === "failed" && !jobId && "The request did not return a job ID."}
          {run.kind === "challenge" && "The gateway returned payment terms. No payment was sent."}
        </div>

        {run.kind !== "idle" && (
          <ol className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border/70">
            {visibleStages.map(({ name, label }, index) => {
              const step = steps?.find((item) => item.name === name);
              const stepStatus = step?.status ?? (index === 0 && active ? "running" : index === 0 && run.kind === "challenge" ? "ok" : "pending");
              return (
                <li
                  key={name}
                  aria-current={stepStatus === "running" ? "step" : undefined}
                  className={`grid grid-cols-[1.5rem_minmax(0,1fr)_auto_auto] items-center gap-2.5 px-3.5 py-2.5 ${stepStatus === "running" ? "bg-muted/70" : ""}`}
                >
                  <span className="font-mono text-xs text-muted-foreground">{String(index + 1).padStart(2, "0")}</span>
                  <div className="min-w-0">
                    <span className="text-sm font-medium">{label}</span>
                    {step?.detail && <p className="wrap-anywhere text-xs text-muted-foreground">{step.detail}</p>}
                  </div>
                  <Badge tone={tones[stepStatus]}>
                    {stepStatus === "ok" ? "Done" : stepStatus === "running" ? "Running" : stepStatus === "failed" ? "Failed" : stepStatus === "skipped" ? "Skipped" : "Pending"}
                  </Badge>
                  <span className="text-right font-mono text-xs text-muted-foreground tabular-nums">
                    {step?.durationMs === undefined ? "—" : step.durationMs >= 1_000
                      ? `${(step.durationMs / 1_000).toFixed(2)} s` : `${step.durationMs} ms`}
                  </span>
                </li>
              );
            })}
          </ol>
        )}

        {active && job?.error && <p className="wrap-anywhere text-sm text-muted-foreground">Could not refresh the job. {job.error}</p>}

        {run.kind === "challenge" && (
          <section className="grid min-w-0 content-start gap-3 rounded-2xl border border-border/70 bg-muted/30 p-4" aria-label="HTTP 402 payment challenge">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Badge tone="progress">HTTP 402</Badge>
                <h3 className="text-sm font-semibold">Payment terms</h3>
              </div>
              <GlassTabs
                aria-label="Payment header"
                size="sm"
                value={challengeTab}
                onValueChange={setChallengeTab}
                options={[
                  { value: "www", label: "MPP (WWW-Auth)" },
                  { value: "payment", label: "x402 (Required)" },
                ]}
              />
            </div>
            {challengeTab === "www" ? (
              <PaymentHeader name="WWW-Authenticate: Payment" value={run.response.headers["WWW-Authenticate"]} decode={parsePaymentAuthenticate} />
            ) : (
              <PaymentHeader name="PAYMENT-REQUIRED" value={run.response.headers["PAYMENT-REQUIRED"]} decode={decodeBase64Json} />
            )}
          </section>
        )}

        {run.kind === "failed" && (
          <Alert variant="destructive">
            <AlertDescription className="grid gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Badge tone="bad">{run.status ? `HTTP ${run.status}` : "Request failed"}</Badge>
                <span>
                  {run.failure.charged === false ? "No payment was charged."
                    : run.failure.charged === null ? "Payment status is unknown." : "A payment was charged."}
                </span>
              </div>
              <div className="max-h-48 overflow-auto"><CodeBlock value={run.failure} /></div>
            </AlertDescription>
          </Alert>
        )}
      </CardContent>

      {!active && canReplay && onReplay && (
        <CardFooter className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 px-5 py-4 sm:px-6" role="status">
          <p className="wrap-anywhere text-xs text-muted-foreground">A signed payment authorization is saved in this browser session.</p>
          <div className="flex flex-wrap items-center gap-2">
            {onDismissReplay && (
              <GlassButton size="md" material="clear" type="button" onClick={onDismissReplay}>Dismiss</GlassButton>
            )}
            <GlassButton size="md" material="tinted" className="bg-primary text-primary-foreground" type="button" onClick={onReplay}>
              Replay payment
            </GlassButton>
          </div>
        </CardFooter>
      )}
    </Card>
  );
}
