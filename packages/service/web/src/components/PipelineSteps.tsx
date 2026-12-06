import { useEffect, useState } from "react";
import type { JobRecord, JobStep, JobStepName, JobStepStatus } from "../../../src/types.ts";
import { decodeBase64Json, errorMessage, GatewayError, getJob, parsePaymentAuthenticate } from "../lib/api.ts";
import type { GatewayFailure, RawObserveResponse } from "../lib/api.ts";
import { Badge, CodeBlock } from "./Shared.tsx";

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

export type Run =
  | { kind: "idle" }
  | { kind: "running"; jobId?: string; message: string }
  | { kind: "waiting"; jobId: string }
  | { kind: "completed"; jobId: string; steps: JobStep[] }
  | { kind: "challenge"; response: RawObserveResponse }
  | { kind: "failed"; jobId?: string; status?: number; failure: GatewayFailure };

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
  let decoded: unknown;
  if (value) {
    try {
      decoded = decode(value);
    } catch {
      decoded = "The console could not decode this header.";
    }
  }
  return (
    <div className="flow-small">
      <h4>{name}</h4>
      {value ? <>
        <p className="muted">Decoded payment terms</p>
        <CodeBlock value={decoded} />
        <details className="code-drawer">
          <summary>Raw header</summary>
          <CodeBlock value={value} raw />
        </details>
      </> : <p className="muted">The gateway did not expose this header.</p>}
    </div>
  );
}

export function PipelineSteps({
  run, job, canReplay, onReplay, onDismissReplay,
}: {
  run: Run;
  job: JobState | undefined;
  canReplay?: boolean;
  onReplay?: () => void;
  onDismissReplay?: () => void;
}) {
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
  const active = run.kind === "running" || run.kind === "waiting";
  const jobId = "jobId" in run ? run.jobId : undefined;
  const status = active ? "Running" : run.kind === "completed" ? "Complete"
    : run.kind === "challenge" ? "HTTP 402" : run.kind === "failed" ? "Failed" : "Idle";
  const tone = active || run.kind === "challenge" ? "progress" : run.kind === "completed" ? "good"
    : run.kind === "failed" ? "bad" : "neutral";

  return (
    <section className="panel" aria-labelledby="pipeline-title">
      <header className="panel-header row split wrap">
        <div>
          <p className="eyebrow">02 / Progress</p>
          <h2 id="pipeline-title">Observation pipeline</h2>
        </div>
        <Badge tone={tone}>{status}</Badge>
      </header>
      <div className="pipeline-context" role="status">
        {run.kind === "idle" && "Run an observation to see each stage."}
        {run.kind === "running" && jobId && <><span>Job </span><code>{jobId}</code></>}
        {run.kind === "running" && !jobId && run.message}
        {(run.kind === "waiting" || run.kind === "completed" || run.kind === "failed") && jobId && <><span>Job </span><code>{jobId}</code></>}
        {run.kind === "failed" && !jobId && "The request did not return a job ID."}
        {run.kind === "challenge" && "The gateway returned payment terms. No payment was sent."}
      </div>
      <ol className="pipeline-steps">
        {visibleStages.map(({ name, label }, index) => {
          const step = steps?.find((item) => item.name === name);
          const status = step?.status ?? (index === 0 && active ? "running" : index === 0 && run.kind === "challenge" ? "ok" : "pending");
          return (
            <li key={name}>
              <span className="step-number">{String(index + 1).padStart(2, "0")}</span>
              <div>
                <span className="step-label">{label}</span>
                {step?.detail && <p className="muted">{step.detail}</p>}
              </div>
              <Badge tone={tones[status]}>{status}</Badge>
              <span className="step-duration">{step?.durationMs === undefined ? "—" : step.durationMs >= 1_000
                ? `${(step.durationMs / 1_000).toFixed(2)} s` : `${step.durationMs} ms`}</span>
            </li>
          );
        })}
      </ol>
      {active && job?.error && <p className="panel-body muted">Could not refresh the job. {job.error}</p>}
      {run.kind === "challenge" && (
        <section className="panel-body flow pipeline-notice" aria-label="HTTP 402 payment challenge">
          <div className="row wrap"><Badge tone="progress">HTTP 402</Badge><h3>HTTP 402 Payment Required</h3></div>
          <PaymentHeader name="WWW-Authenticate: Payment" value={run.response.headers["WWW-Authenticate"]} decode={parsePaymentAuthenticate} />
          <PaymentHeader name="PAYMENT-REQUIRED" value={run.response.headers["PAYMENT-REQUIRED"]} decode={decodeBase64Json} />
        </section>
      )}
      {run.kind === "failed" && (
        <div className="panel-body flow-small pipeline-notice" role="alert">
          <div className="row wrap">
            <Badge tone="bad">{run.status ? `HTTP ${run.status}` : "Request failed"}</Badge>
            <span>{run.failure.charged === false ? "No payment was charged."
              : run.failure.charged === null ? "Payment status is unknown." : "A payment was charged."}</span>
          </div>
          <CodeBlock value={run.failure} />
        </div>
      )}
      {!active && canReplay && onReplay && (
        <div className="panel-body flow-small pipeline-notice" role="status">
          <p className="muted">A signed payment authorization is saved in this browser session.</p>
          <div className="row wrap">
            <button className="button" type="button" onClick={onReplay}>Replay last payment authorization</button>
            {onDismissReplay && (
              <button className="button button-small" type="button" onClick={onDismissReplay}>Dismiss</button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
