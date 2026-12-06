import { useEffect, useState } from "react";
import { VARIANT_CONFIG } from "../../src/config/variant.generated.ts";
import type { ObservationDetail, ObserveGatewayRequest, PolicyCatalogEntry, ServiceHealthResponse } from "../../src/types.ts";
import { AdminPanel } from "./components/AdminPanel.tsx";
import { ArchivePanel } from "./components/ArchivePanel.tsx";
import { DiscoveryPanel } from "./components/DiscoveryPanel.tsx";
import { PipelineSteps, useJob } from "./components/PipelineSteps.tsx";
import type { Run } from "./components/PipelineSteps.tsx";
import { ResultInspector } from "./components/ResultInspector.tsx";
import { StatusStrip } from "./components/StatusStrip.tsx";
import { Workbench } from "./components/Workbench.tsx";
import type { ObserveMode, Quota } from "./components/Workbench.tsx";
import { createJobId, errorMessage, getArchiveDetail, getCache, getFailure, getHealth, getPolicies, isObservation, isRecord, postObserveRaw } from "./lib/api.ts";
import type { RawObserveResponse } from "./lib/api.ts";
import type { InspectorResult } from "./lib/evidence.ts";
import { loadSavedPaymentAttempt, storeSavedPaymentAttempt } from "./lib/storage.ts";
import type { SavedPaymentAttempt } from "./lib/storage.ts";

const INITIAL_URL: string = import.meta.env.VITE_API_URL || "";
const tabs = [
  { id: "workbench", label: "Workbench" },
  { id: "archive", label: "Archive Replay" },
  { id: "discovery", label: "Agent Discovery" },
  { id: "admin", label: "Admin" },
] satisfies ReadonlyArray<{ id: string; label: string }>;

function initialTabFromPath(): string {
  return window.location.pathname.startsWith("/admin") ? "admin" : "workbench";
}

export function App() {
  const [revision, setRevision] = useState(0);
  const [brand, setBrand] = useState<{
    id: string; name: string; shortMark: string; tagline: string; description: string; themeColor: string;
  }>(() => ({ ...VARIANT_CONFIG.variant }));
  const [sandbox, setSandbox] = useState(false);

  useEffect(() => {
    document.title = `${brand.name} — ${brand.tagline}`;
  }, [brand.name, brand.tagline]);

  function refresh() {
    setRevision((value) => value + 1);
  }

  return (
    <main className="console">
      <header className="masthead">
        <div className="wordmark">
          <span className="brand-mark" aria-hidden="true">{brand.shortMark}</span>
          <span>{brand.name}</span>
          {sandbox && <span className="badge badge-progress">Local Sandbox (No AWS Nitro)</span>}
        </div>
        <p className="eyebrow">Demo &amp; operator console</p>
        <h1>{brand.tagline}</h1>
        <p className="muted">{brand.description}</p>
      </header>
      <Workspace
        baseUrl={INITIAL_URL}
        revision={revision}
        refresh={refresh}
        onHealthLoaded={(data) => {
          if (data?.brand) setBrand({ ...VARIANT_CONFIG.variant, ...data.brand });
          setSandbox(Boolean(data?.sandbox));
        }}
      />
    </main>
  );
}

function Workspace({ baseUrl, revision, refresh, onHealthLoaded }: {
  baseUrl: string;
  revision: number;
  refresh: () => void;
  onHealthLoaded: (health: ServiceHealthResponse | undefined) => void;
}) {
  const [tab, setTab] = useState(initialTabFromPath);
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
    const onPopState = () => setTab(initialTabFromPath());
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  function selectTab(next: string) {
    setTab(next);
    const targetPath = next === "admin" ? "/admin" : "/";
    if (window.location.pathname !== targetPath) {
      window.history.pushState(null, "", targetPath);
    }
  }

  useEffect(() => {
    let active = true;
    let fleet = false;
    let timer: number | undefined;
    const controller = new AbortController();
    async function readStatus() {
      let interval = 10_000;
      try {
        const data = await getHealth(baseUrl, controller.signal);
        if (!active) return;
        const phase = data.prover.fleetState;
        fleet = phase !== undefined;
        if (phase === "starting" || phase === "stopping") interval = 2_000;
        setHealth(data);
        onHealthLoaded(data);
        setGatewayError(undefined);
      } catch (error) {
        if (!active) return;
        setHealth(undefined);
        onHealthLoaded(undefined);
        setGatewayError(errorMessage(error));
      } finally {
        if (active) {
          setLoading(false);
          if (fleet) timer = window.setTimeout(() => void readStatus(), interval);
        }
      }
    }
    void readStatus();
    void getPolicies(baseUrl).then(
      (data) => { if (active) { setPolicies(data); setPolicyError(undefined); } },
      (error: unknown) => { if (active) { setPolicies([]); setPolicyError(errorMessage(error)); } },
    );
    void getCache(baseUrl).then(
      (data) => { if (active) setCacheEntries(data.length); },
      () => { if (active) setCacheEntries(undefined); },
    );
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timer);
    };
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
    void (async () => {
      try {
        const observation = await getArchiveDetail(baseUrl, record.observationId!, controller.signal);
        if (controller.signal.aborted) return;
        // For settled paid jobs in fleet mode, replay the saved credential once to obtain wire receipt headers.
        if (observation.receipt?.status === "settled" && lastAttempt) {
          try {
            const { replayPaymentAttempt } = await import("./lib/wallet.ts");
            const replayed = await replayPaymentAttempt(lastAttempt);
            if (!controller.signal.aborted && replayed.status >= 200 && replayed.status < 300 && isObservation(replayed.body)) {
              setLastAttempt(undefined);
              storeSavedPaymentAttempt(undefined);
              setCurrent({ source: "live", observation: replayed.body, request: request ?? lastAttempt.body, headers: replayed.headers });
              setRun({ kind: "completed", jobId: record.jobId, steps: record.steps });
              void getCache(baseUrl).then((data) => setCacheEntries(data.length), () => {});
              return;
            }
          } catch {
            // Keep lastAttempt saved so the user can manually replay for the wire receipt headers.
          }
        }
        setCurrent({ source: "queued", observation, request });
        setRun({ kind: "completed", jobId: record.jobId, steps: record.steps });
        void getCache(baseUrl).then((data) => setCacheEntries(data.length), () => {});
      } catch (error: unknown) {
        if (controller.signal.aborted) return;
        setRun({ kind: "failed", jobId: record.jobId, failure: {
          stage: "archive", code: "archive_read_failed", message: errorMessage(error), charged: null,
        } });
      }
    })();
    return () => controller.abort();
  }, [baseUrl, job?.job, lastAttempt, request, run]);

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
      if (mode === "mpp" || mode === "x402" || mode === "replay") saveAttempt(undefined);
      setCurrent({ source: "live", observation: response.body, request: body, headers: response.headers });
      setRun({ kind: "completed", jobId: response.body.jobId, steps: response.body.steps });
      void getCache(baseUrl).then((data) => setCacheEntries(data.length), () => {});
      return;
    }
    const failure = response.status >= 200 && response.status < 300
      ? { stage: "gateway", code: "invalid_response", message: "The response did not include an observation or job ID.", charged: null }
      : getFailure(response.status, response.body);
    if ((mode === "mpp" || mode === "x402" || mode === "replay") && failure.charged === false) saveAttempt(undefined);
    setRun({ kind: "failed", jobId: responseId, status: response.status, failure });
  }

  async function observe(mode: ObserveMode, body: ObserveGatewayRequest, key: string, maxAmount: string) {
    if (busy) return;
    const proposedId = createJobId();
    const wallet = mode === "mpp" || mode === "x402";
    let submitted = mode === "key";
    setRequest(body);
    setRun({ kind: "running", jobId: mode === "key" ? proposedId : undefined,
      message: wallet ? "Confirm access in your wallet." : "Requesting payment terms." });
    try {
      const response = wallet
        ? await (await import("./lib/wallet.ts")).payAndObserve({
          baseUrl, body, maxAmount, requestId: proposedId, protocol: mode,
          ...(health?.auth?.paymentNetwork ? { paymentNetwork: health.auth.paymentNetwork } : {}),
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
        stage: wallet && !submitted ? "wallet" : "network",
        code: wallet && !submitted ? "wallet_request_failed" : "request_failed",
        message: errorMessage(error),
        charged: wallet && submitted ? null : false,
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
      <StatusStrip {...{ health, loading, cacheEntries }} onRefresh={refreshGateway} error={gatewayError} />
      <nav className="navigation" aria-label="Console views">
        {tabs.map(({ id, label }) => <button key={id} type="button"
          aria-current={tab === id ? "page" : undefined} onClick={() => selectTab(id)}>{label}</button>)}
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
          <ResultInspector result={current} {...{ health, policies }} />
        </div>
      </div>
      {tab === "archive" && <div className="console-grid archive-grid">
        <ArchivePanel {...{ baseUrl, policies }} selectedId={archived?.observation.observationId} onSelect={selectArchive} />
        <ResultInspector result={archived} {...{ health, policies }} />
      </div>}
      {tab === "discovery" && <DiscoveryPanel baseUrl={baseUrl} />}
      {tab === "admin" && <AdminPanel baseUrl={baseUrl} onSettingsChanged={refresh} />}
      <footer className="footer"><span>{health?.brand?.name ?? VARIANT_CONFIG.variant.name}</span><span>HTTPS observation console</span></footer>
    </>
  );
}
