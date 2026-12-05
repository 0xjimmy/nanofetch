import { useEffect, useState } from "react";
import type { ObservationDetail, ObserveGatewayRequest, PolicyCatalogEntry, ServiceHealthResponse } from "../../src/types.ts";
import { ArchivePanel } from "./components/ArchivePanel.tsx";
import { DiscoveryPanel } from "./components/DiscoveryPanel.tsx";
import { PipelineSteps, useJob } from "./components/PipelineSteps.tsx";
import type { Run } from "./components/PipelineSteps.tsx";
import { ResultInspector } from "./components/ResultInspector.tsx";
import { StatusStrip } from "./components/StatusStrip.tsx";
import { Workbench } from "./components/Workbench.tsx";
import type { ObserveMode, Quota } from "./components/Workbench.tsx";
import { errorMessage, getArchiveDetail, getCache, getFailure, getHealth, getPolicies, isObservation, isRecord, postObserveRaw } from "./lib/api.ts";
import type { RawObserveResponse } from "./lib/api.ts";
import type { InspectorResult } from "./lib/evidence.ts";
import { loadSavedPaymentAttempt, storeSavedPaymentAttempt } from "./lib/storage.ts";
import type { SavedPaymentAttempt } from "./lib/storage.ts";

const INITIAL_URL: string = import.meta.env.VITE_API_URL || "";
const tabs = [
  { id: "workbench", label: "Workbench" },
  { id: "archive", label: "Archive Replay" },
  { id: "discovery", label: "Agent Discovery" },
] satisfies ReadonlyArray<{ id: string; label: string }>;

export function App() {
  const [baseUrl, setBaseUrl] = useState(INITIAL_URL);
  const [url, setUrl] = useState(INITIAL_URL);
  const [revision, setRevision] = useState(0);

  function refresh() {
    setBaseUrl(url.trim());
    setRevision((value) => value + 1);
  }

  return (
    <main className="console">
      <header className="masthead">
        <div className="wordmark"><span className="brand-mark" aria-hidden="true">N</span> NanoFetch</div>
        <p className="eyebrow">Demo console</p>
        <h1>Verifiable HTTPS Oracle</h1>
        <p className="muted">Make an HTTPS observation, inspect the payment terms, or replay saved evidence.</p>
      </header>
      <Workspace key={baseUrl} {...{ baseUrl, url, setUrl, revision, refresh }} />
    </main>
  );
}

function Workspace({ baseUrl, url, setUrl, revision, refresh }: {
  baseUrl: string;
  url: string;
  setUrl: (url: string) => void;
  revision: number;
  refresh: () => void;
}) {
  const [tab, setTab] = useState("workbench");
  const [health, setHealth] = useState<ServiceHealthResponse>();
  const [loading, setLoading] = useState(true);
  const [gatewayError, setGatewayError] = useState<string>();
  const [policies, setPolicies] = useState<PolicyCatalogEntry[]>([]);
  const [policyError, setPolicyError] = useState<string>();
  const [cacheEntries, setCacheEntries] = useState<number>();
  const [run, setRun] = useState<Run>({ kind: "idle" });
  const [quota, setQuota] = useState<Quota>();
  const [current, setCurrent] = useState<InspectorResult>();
  const [archived, setArchived] = useState<InspectorResult>();
  const [request, setRequest] = useState<ObserveGatewayRequest>();
  const [lastAttempt, setLastAttempt] = useState<SavedPaymentAttempt | undefined>(() => loadSavedPaymentAttempt());
  const busy = run.kind === "running" || run.kind === "waiting";

  function saveAttempt(next: SavedPaymentAttempt | undefined) {
    setLastAttempt(next);
    storeSavedPaymentAttempt(next);
  }
  const job = useJob(baseUrl, "jobId" in run ? run.jobId : undefined, busy);

  useEffect(() => {
    let active = true;
    void getHealth(baseUrl).then(
      (data) => { if (active) { setHealth(data); setGatewayError(undefined); setLoading(false); } },
      (error: unknown) => { if (active) { setHealth(undefined); setGatewayError(errorMessage(error)); setLoading(false); } },
    );
    void getPolicies(baseUrl).then(
      (data) => { if (active) { setPolicies(data); setPolicyError(undefined); } },
      (error: unknown) => { if (active) { setPolicies([]); setPolicyError(errorMessage(error)); } },
    );
    void getCache(baseUrl).then(
      (data) => { if (active) setCacheEntries(data.length); },
      () => { if (active) setCacheEntries(undefined); },
    );
    return () => { active = false; };
  }, [baseUrl, revision]);

  useEffect(() => {
    const record = job?.job;
    if (run.kind !== "waiting" || !record || record.jobId !== run.jobId || record.status === "running") return;
    if (record.status === "failed" || !record.observationId) {
      setRun({ kind: "failed", jobId: record.jobId, failure: record.error
        ? { ...record.error, charged: record.error.charged ?? null }
        : { stage: "archive", code: "observation_missing", message: "The job did not return an observation ID.", charged: null } });
      return;
    }
    const controller = new AbortController();
    void getArchiveDetail(baseUrl, record.observationId, controller.signal).then(
      (observation) => {
        if (controller.signal.aborted) return;
        setCurrent({ source: "archive", observation, request });
        setRun({ kind: "completed", jobId: record.jobId, steps: record.steps });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setRun({ kind: "failed", jobId: record.jobId, failure: {
          stage: "archive", code: "archive_read_failed", message: errorMessage(error), charged: null,
        } });
      },
    );
    return () => controller.abort();
  }, [baseUrl, job?.job, request, run]);

  function selectArchive(observation: ObservationDetail) {
    setArchived({ source: "archive", observation, request: observation.observationId === current?.observation.observationId ? current.request : undefined });
  }

  function handleObserveResponse(mode: ObserveMode | "replay", body: ObserveGatewayRequest, response: RawObserveResponse) {
    const responseId = response.headers["X-NanoFetch-Job-Id"] ?? (isRecord(response.body) && typeof response.body.jobId === "string"
      ? response.body.jobId : undefined);

    if (mode === "key") {
      const remaining = response.headers["X-RateLimit-Remaining"];
      const limit = response.headers["X-RateLimit-Limit"];
      if (remaining !== undefined || limit !== undefined) setQuota({ remaining, limit });
      else if (response.status === 429 && getFailure(response.status, response.body).code === "quota_exceeded") {
        setQuota((prior) => ({ remaining: "0", limit: prior?.limit }));
      }
    }

    if (mode === "inspect" && response.status === 402) {
      setRun({ kind: "challenge", response });
      return;
    }
    if (response.status === 202 && responseId) {
      setRun({ kind: "waiting", jobId: responseId });
      return;
    }
    if (response.status >= 200 && response.status < 300 && isObservation(response.body)) {
      if (mode === "wallet" || mode === "replay") saveAttempt(undefined);
      setCurrent({ source: "live", observation: response.body, request: body, headers: response.headers });
      setRun({ kind: "completed", jobId: response.body.jobId, steps: response.body.steps });
      void getCache(baseUrl).then((data) => setCacheEntries(data.length), () => {});
      return;
    }
    const failure = response.status >= 200 && response.status < 300
      ? { stage: "gateway", code: "invalid_response", message: "The response did not include an observation or job ID.", charged: null }
      : getFailure(response.status, response.body);
    if ((mode === "wallet" || mode === "replay") && failure.charged === false) saveAttempt(undefined);
    setRun({ kind: "failed", jobId: responseId, status: response.status, failure });
  }

  async function observe(mode: ObserveMode, body: ObserveGatewayRequest, key: string, maxAmount: string) {
    if (busy) return;
    const proposedId = `job_${crypto.randomUUID()}`;
    let submitted = mode === "key";
    setRequest(body);
    setRun({ kind: "running", jobId: mode === "key" ? proposedId : undefined,
      message: mode === "wallet" ? "Confirm access in your wallet." : "Requesting payment terms." });
    try {
      const response = mode === "wallet"
        ? await (await import("./lib/wallet.ts")).payAndObserve({
          baseUrl, body, maxAmount, requestId: proposedId,
          onAttempt: (attempt) => {
            submitted = true;
            saveAttempt(attempt);
            setRun({ kind: "running", jobId: proposedId, message: "Payment authorization sent." });
          },
        })
        : await postObserveRaw(baseUrl, body, mode === "key" ? { "X-API-Key": key } : undefined, mode === "key" ? proposedId : undefined);
      handleObserveResponse(mode, body, response);
    } catch (error) {
      setRun({ kind: "failed", failure: {
        stage: mode === "wallet" && !submitted ? "wallet" : "network",
        code: mode === "wallet" && !submitted ? "wallet_request_failed" : "request_failed",
        message: errorMessage(error),
        charged: mode === "wallet" && submitted ? null : false,
      } });
    }
  }

  async function replayAttempt() {
    if (!lastAttempt || busy) return;
    setRequest(lastAttempt.body);
    setRun({ kind: "running", jobId: lastAttempt.jobId, message: "Replaying saved payment authorization." });
    try {
      const { replayPaymentAttempt } = await import("./lib/wallet.ts");
      const response = await replayPaymentAttempt(lastAttempt);
      handleObserveResponse("replay", lastAttempt.body, response);
    } catch (error) {
      setRun({ kind: "failed", jobId: lastAttempt.jobId, failure: {
        stage: "network", code: "replay_failed", message: errorMessage(error), charged: null,
      } });
    }
  }

  function refreshGateway() {
    setLoading(true);
    refresh();
  }

  return (
    <>
      <StatusStrip {...{ url, health, loading, cacheEntries }} onUrlChange={setUrl} onRefresh={refreshGateway} error={gatewayError} />
      <nav className="navigation" aria-label="Console views">
        {tabs.map(({ id, label }) => <button key={id} type="button"
          aria-current={tab === id ? "page" : undefined} onClick={() => setTab(id)}>{label}</button>)}
      </nav>
      <div hidden={tab !== "workbench"} className="console-grid">
        <Workbench {...{ baseUrl, policies, policyError, health, busy, quota }} onClearQuota={() => setQuota(undefined)} onRun={observe} />
        <div className="right-column">
          <PipelineSteps
            {...{ run, job }}
            canReplay={Boolean(lastAttempt)}
            onReplay={() => void replayAttempt()}
            onDismissReplay={() => saveAttempt(undefined)}
          />
          <ResultInspector result={current} {...{ baseUrl, health, policies }} />
        </div>
      </div>
      {tab === "archive" && <div className="console-grid archive-grid">
        <ArchivePanel {...{ baseUrl, policies }} selectedId={archived?.observation.observationId} onSelect={selectArchive} />
        <ResultInspector result={archived} {...{ baseUrl, health, policies }} />
      </div>}
      {tab === "discovery" && <DiscoveryPanel baseUrl={baseUrl} />}
      <footer className="footer"><span>NanoFetch</span><span>HTTPS observation console</span></footer>
    </>
  );
}
