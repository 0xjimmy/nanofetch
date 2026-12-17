import { GlassButton } from "@/components/liquid-glass/glass-button";
import { GlassTabs } from "@/components/liquid-glass/glass-tabs";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { MouseEvent, ReactNode } from "react";
import { VARIANT_CONFIG } from "../../src/config/variant.generated.ts";
import type { ObservationDetail, ObserveGatewayRequest, PolicyCatalogEntry, ServiceHealthResponse } from "../../src/types.ts";
import { LoadingStatus, ProofSweep } from "./components/Activity.tsx";
import { ArchivePanel } from "./components/ArchivePanel.tsx";
import { HomePage } from "./components/HomePage.tsx";
import { PipelineSteps, useJob } from "./components/PipelineSteps.tsx";
import { Badge } from "./components/Shared.tsx";
import { SiteHeader } from "./components/SiteHeader.tsx";
import { StatusStrip } from "./components/StatusStrip.tsx";
import { Alert, AlertDescription } from "./components/ui/alert.tsx";
import type { ObserveMode, Quota } from "./components/Workbench.tsx";
import { createJobId, errorMessage, gatewayUrl, getArchive, getArchiveDetail, getFailure, getHealth, getPolicies, isObservation, isRecord, postObserveRaw } from "./lib/api.ts";
import type { RawObserveResponse } from "./lib/api.ts";
import type { InspectorResult } from "./lib/evidence.ts";
import { getPage, pages, readView } from "./lib/navigation.ts";
import { querySettled } from "./lib/proof-progress.ts";
import type { Run } from "./lib/proof-progress.ts";
import { loadSavedPaymentAttempt, storeSavedPaymentAttempt } from "./lib/storage.ts";
import type { SavedPaymentAttempt } from "./lib/storage.ts";
import { readTheme, saveTheme } from "./lib/theme.ts";

const INITIAL_URL: string = import.meta.env.VITE_API_URL || "";
const AdminPanel = lazy(() => import("./components/AdminPanel.tsx").then(({ AdminPanel }) => ({ default: AdminPanel })));
const DocsPage = lazy(() => import("./components/DocsPage.tsx").then(({ DocsPage }) => ({ default: DocsPage })));
const ResultInspector = lazy(() => import("./components/ResultInspector.tsx").then(({ ResultInspector }) => ({ default: ResultInspector })));
const Workbench = lazy(() => import("./components/Workbench.tsx").then(({ Workbench }) => ({ default: Workbench })));

export function App() {
  const baseUrl = INITIAL_URL;
  const [view, setView] = useState(() => readView(window.location));
  const [playgroundVisited, setPlaygroundVisited] = useState(view.page === "/playground");
  const [theme, setTheme] = useState(readTheme);
  const [revision, setRevision] = useState(0);
  const [checkedAt, setCheckedAt] = useState<number>();
  const [health, setHealth] = useState<ServiceHealthResponse>();
  const [loading, setLoading] = useState(true);
  const [gatewayError, setGatewayError] = useState<string>();
  const [policies, setPolicies] = useState<PolicyCatalogEntry[]>([]);
  const [policyError, setPolicyError] = useState<string>();
  const [run, setRun] = useState<Run>({ kind: "idle" });
  const [quota, setQuota] = useState<Quota>();
  const [current, setCurrent] = useState<InspectorResult>();
  const [archived, setArchived] = useState<InspectorResult>();
  const [request, setRequest] = useState<ObserveGatewayRequest>();
  const [lastAttempt, setLastAttempt] = useState<SavedPaymentAttempt | undefined>(() => loadSavedPaymentAttempt());
  const main = useRef<HTMLElement>(null);
  const queryCompletion = useRef<((ok: boolean) => void) | undefined>(undefined);
  const previousPage = useRef(view.page);
  const busy = run.kind === "running" || run.kind === "waiting";
  const monitorGateway = busy || view.page === "/status" || view.page === "/playground";
  const brand = health?.brand ?? VARIANT_CONFIG.variant;

  function saveAttempt(next: SavedPaymentAttempt | undefined) {
    setLastAttempt(next);
    storeSavedPaymentAttempt(next);
  }
  const job = useJob(baseUrl, "jobId" in run ? run.jobId : undefined, busy);

  useEffect(() => {
    const settled = querySettled(run);
    if (settled === undefined || !queryCompletion.current) return;
    const complete = queryCompletion.current;
    queryCompletion.current = undefined;
    complete(settled);
  }, [run]);

  useEffect(() => {
    window.addEventListener("popstate", updateView);
    return () => window.removeEventListener("popstate", updateView);
  }, []);

  useEffect(() => {
    const pageTitle = pages.find(({ path }) => path === view.page)?.title ?? "Page not found";
    document.title = `${view.page === "/" ? brand.tagline : pageTitle} | ${brand.name}`;
    const canonical = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
    if (canonical && view.page) {
      canonical.href = new URL(view.page, canonical.href).href;
      document.querySelector('meta[property="og:url"]')?.setAttribute("content", canonical.href);
      document.querySelector('meta[property="og:title"]')?.setAttribute("content", document.title);
    }
  }, [brand.name, brand.tagline, view.page]);

  useEffect(() => {
    if (previousPage.current === view.page) return;
    previousPage.current = view.page;
    if (!view.hash) {
      window.scrollTo(0, 0);
      main.current?.focus({ preventScroll: true });
    }
  }, [view.page, view.hash]);

  function updateView() {
    const next = readView(window.location);
    setView(next);
    if (next.page === "/playground") setPlaygroundVisited(true);
  }

  function followAppLink(event: MouseEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!(link instanceof HTMLAnchorElement) || link.hasAttribute("download") || (link.target && link.target !== "_self")) return;
    const url = new URL(link.href);
    if (url.origin !== window.location.origin || !getPage(url.pathname)) return;
    if (url.hash && url.pathname === window.location.pathname && url.search === window.location.search) return;
    event.preventDefault();
    navigate(url.pathname + url.search + url.hash);
  }

  function navigate(path: string) {
    if (path === window.location.pathname + window.location.search + window.location.hash) return;
    window.history.pushState(null, "", path);
    updateView();
  }

  function toggleTheme() {
    const next = theme === "light" ? "dark" : "light";
    setTheme(next);
    saveTheme(next);
  }

  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    const controller = new AbortController();
    async function readStatus() {
      let interval = 15_000;
      try {
        const data = await getHealth(baseUrl, controller.signal);
        if (!active) return;
        const phase = data.prover.fleetState;
        if (phase === "starting" || phase === "stopping") interval = 2_000;
        setHealth(data);
        setGatewayError(undefined);
      } catch (error) {
        if (!active) return;
        setHealth(undefined);
        setGatewayError(errorMessage(error));
      } finally {
        if (active) {
          setCheckedAt(Date.now());
          setLoading(false);
          if (monitorGateway) timer = window.setTimeout(() => void readStatus(), interval);
        }
      }
    }
    void readStatus();
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [baseUrl, monitorGateway, revision]);

  useEffect(() => {
    if (!playgroundVisited) return;
    let active = true;
    void getPolicies(baseUrl).then(
      (data) => { if (active) { setPolicies(data); setPolicyError(undefined); } },
      (error: unknown) => { if (active) { setPolicies([]); setPolicyError(errorMessage(error)); } },
    );
    return () => { active = false; };
  }, [baseUrl, playgroundVisited, revision]);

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
              return;
            }
          } catch {
            // Keep lastAttempt saved so the user can manually replay for the wire receipt headers.
          }
        }
        setCurrent({ source: "queued", observation, request });
        setRun({ kind: "completed", jobId: record.jobId, steps: record.steps });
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

  async function openSample(signal: AbortSignal) {
    const [latest] = await getArchive(baseUrl, { limit: 1 }, signal);
    if (!latest) throw new Error("No saved observations yet. Check the archive again later.");
    const observation = await getArchiveDetail(baseUrl, latest.observationId, signal);
    if (signal.aborted) return;
    selectArchive(observation);
    navigate("/playground?view=archive");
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
      return;
    }
    const failure = response.status >= 200 && response.status < 300
      ? { stage: "gateway", code: "invalid_response", message: "The response did not include an observation or job ID.", charged: null }
      : getFailure(response.status, response.body);
    if ((mode === "mpp" || mode === "x402" || mode === "replay") && failure.charged === false) saveAttempt(undefined);
    setRun({ kind: "failed", jobId: responseId, status: response.status, failure });
  }

  async function observe(mode: ObserveMode, body: ObserveGatewayRequest, key: string, maxAmount: string) {
    if (busy || queryCompletion.current) return false;
    const proposedId = createJobId();
    const completion = new Promise<boolean>((resolve) => { queryCompletion.current = resolve; });
    const wallet = mode === "mpp" || mode === "x402";
    let submitted = mode === "key";
    setRequest(body);
    setRun({ kind: "running", jobId: mode === "key" ? proposedId : undefined,
      message: wallet ? "Confirm payment in your wallet" : mode === "inspect" ? "Requesting payment terms" : "Submitting the request" });
    try {
      const response = wallet
        ? await (await import("./lib/wallet.ts")).payAndObserve({
          baseUrl, body, maxAmount, requestId: proposedId, protocol: mode,
          ...(health?.auth?.paymentNetwork ? { paymentNetwork: health.auth.paymentNetwork } : {}),
          onAttempt: (attempt) => {
            submitted = true;
            saveAttempt(attempt);
            setRun({ kind: "running", jobId: proposedId, message: "Sending payment authorization" });
          },
        })
        : await postObserveRaw(baseUrl, body, mode === "key" && key ? { "X-API-Key": key } : undefined, mode === "key" ? proposedId : undefined);
      handleObserveResponse(mode, body, response);
    } catch (error) {
      setRun({ kind: "failed", failure: {
        stage: wallet && !submitted ? "wallet" : "network",
        code: wallet && !submitted ? "wallet_request_failed" : "request_failed",
        message: errorMessage(error),
        charged: wallet && submitted ? null : false,
      } });
    }
    return completion;
  }

  async function replayAttempt() {
    if (!lastAttempt || busy) return;
    setRequest(lastAttempt.body);
    setRun({ kind: "running", jobId: lastAttempt.jobId, message: "Replaying payment authorization" });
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
    setRevision((value) => value + 1);
  }

  const demoTab = view.archive ? "archive" : "live";

  return (
    <div className="min-h-dvh" onClick={followAppLink}>
      <ProofSweep run={run} visible={view.page === "/playground" && !view.archive} />
      <a href="#main-content" className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-30 focus:rounded-md focus:bg-background focus:p-3">Skip to content</a>
      <SiteHeader name={brand.name} mark={brand.shortMark} page={view.page} theme={theme} onToggleTheme={toggleTheme} />
      <main id="main-content" ref={main} tabIndex={-1} data-home={view.page === "/" || undefined}
        className="mx-auto grid min-h-[70vh] max-w-7xl content-start gap-6 px-4 py-7 outline-none sm:px-6 sm:py-10">
        {view.page === "/" && <HomePage onOpenSample={openSample} />}
        {playgroundVisited && (
          <div hidden={view.page !== "/playground"} className="grid gap-6">
            <PageHeading label="Observation console" title="Run and verify a query">
              Choose a feed and an access method. Follow your request from the gateway to the proof.
            </PageHeading>
            {health?.sandbox && (
              <Alert>
                <AlertDescription>
                  <strong className="font-medium text-foreground">Local sandbox.</strong> New observations use placeholder proofs. Use a live gateway for cryptographic verification.
                </AlertDescription>
              </Alert>
            )}
            <div className="grid gap-5">
              <GlassTabs
                aria-label="Playground views"
                size="md"
                className="w-fit"
                value={demoTab}
                onValueChange={(value) => navigate(value === "archive" ? "/playground?view=archive" : "/playground")}
                options={[
                  { value: "live", label: "Live query" },
                  { value: "archive", label: "Archive replay" },
                ]}
              />

              {demoTab === "live" ? (
                <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
                  <Suspense fallback={<LoadingPage />}>
                    <Workbench {...{ baseUrl, policies, policyError, health, busy, quota }} onClearQuota={() => setQuota(undefined)} onRun={observe} />
                  </Suspense>
                  <div className="grid min-w-0 gap-6">
                    <PipelineSteps {...{ run, job }} sandbox={health?.sandbox} canReplay={Boolean(lastAttempt)}
                      onReplay={() => void replayAttempt()} onDismissReplay={() => saveAttempt(undefined)} />
                    <Suspense fallback={<LoadingPage />}><ResultInspector result={current} {...{ health, policies }} /></Suspense>
                  </div>
                </div>
              ) : (
                <div className="grid items-start gap-6 lg:grid-cols-2">
                  <ArchivePanel {...{ baseUrl, policies }} selectedId={archived?.observation.observationId} onSelect={selectArchive} />
                  <Suspense fallback={<LoadingPage />}><ResultInspector result={archived} {...{ health, policies }} /></Suspense>
                </div>
              )}
            </div>
          </div>
        )}
        {view.page === "/docs" && <>
          <PageHeading label="Developer guide" title="Documentation">Call the gateway, follow a job, and verify the evidence.</PageHeading>
          <Suspense fallback={<LoadingPage />}><DocsPage baseUrl={baseUrl} hash={view.hash} /></Suspense>
        </>}
        {view.page === "/status" && <>
          <PageHeading label="Live gateway data" title="Service status">See the gateway, Nitro prover, verifier, archive, and proof cache.</PageHeading>
          <StatusStrip health={health} loading={loading} checkedAt={checkedAt} onRefresh={refreshGateway} error={gatewayError} />
          <p className="text-sm text-muted-foreground">To follow an individual proof job, <a href="/playground" className="font-medium text-foreground underline underline-offset-4">open the playground</a>.</p>
        </>}
        {view.page === "/admin" && <>
          <PageHeading label="Operator access" title="Admin">Sign in to manage policies, API keys, and payment settings.</PageHeading>
          <Suspense fallback={<LoadingPage />}><AdminPanel baseUrl={baseUrl} onSettingsChanged={refreshGateway} /></Suspense>
        </>}
        {!view.page && <>
          <PageHeading label="404" title="Page not found">This page is not part of {brand.name}.</PageHeading>
          <GlassButton asChild size="md" material="tinted" className="w-fit bg-primary text-primary-foreground">
            <a href="/">Back to home</a>
          </GlassButton>
        </>}
      </main>
      <footer className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 border-t border-border/60 px-4 py-6 text-sm text-muted-foreground sm:px-6">
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-foreground">{brand.name}</span>
          {health?.sandbox && <Badge>Local sandbox</Badge>}
        </span>
        <div className="flex flex-wrap gap-4">
          <a className="hover:text-foreground hover:underline" href="/docs">Docs</a>
          <a className="hover:text-foreground hover:underline" href={gatewayUrl(baseUrl, "/openapi.json")}>OpenAPI</a>
          <a className="hover:text-foreground hover:underline" href={gatewayUrl(baseUrl, "/llms.txt")}>llms.txt</a>
          <a className="hover:text-foreground hover:underline" href="/admin" aria-current={view.page === "/admin" ? "page" : undefined}>Admin</a>
        </div>
      </footer>
    </div>
  );
}

function PageHeading({ label, title, children }: { label: string; title: string; children: ReactNode }) {
  return (
    <header className="grid gap-2">
      <p className="font-mono text-xs font-medium tracking-wider text-muted-foreground uppercase">{label}</p>
      <h1 className="font-display text-4xl tracking-tight sm:text-5xl">{title}</h1>
      <p className="max-w-2xl text-base text-muted-foreground">{children}</p>
    </header>
  );
}

function LoadingPage() {
  return <LoadingStatus>Loading…</LoadingStatus>;
}
