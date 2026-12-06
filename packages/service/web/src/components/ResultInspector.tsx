import { GlassActionButton } from "@/components/liquid-glass/glass-action-button";
import { GlassButton } from "@/components/liquid-glass/glass-button";
import { GlassCard } from "@/components/liquid-glass/glass-card";
import {
  GlassDropdownMenu,
  GlassDropdownMenuContent,
  GlassDropdownMenuItem,
  GlassDropdownMenuTrigger,
} from "@/components/liquid-glass/glass-dropdown-menu";
import { GlassTabs } from "@/components/liquid-glass/glass-tabs";
import { useId, useState } from "react";
import { encodeFunctionData, parseAbi, toHex } from "viem";
import { VARIANT_CONFIG } from "../../../src/config/variant.generated.ts";
import { base64Bytes, parseProof } from "../../../src/protocol/statement.ts";
import type { DecodedOutputValue, ObservationDetail, ObserveGatewayResponse, PolicyCatalogEntry, ServiceHealthResponse } from "../../../src/types.ts";
import { decodeBase64Json, errorMessage, jsonText } from "../lib/api.ts";
import { archivedCommitments, archivedStartedAtMs, formatArchived, publicPayload } from "../lib/evidence.ts";
import type { InspectorResult } from "../lib/evidence.ts";
import { verifyObservationInBrowser } from "../lib/verification/client.ts";
import type { BrowserVerifyResponse } from "../lib/verification/client.ts";
import { ChevronDownIcon } from "./Icons.tsx";
import { Badge, CodeBlock, formatDate } from "./Shared.tsx";
import { Alert, AlertDescription } from "./ui/alert.tsx";
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "./ui/card.tsx";

const TRUSTED_CONSUMER: string = VARIANT_CONFIG.defaults.contracts.consumerAddress;
const TRUSTED_CHAIN_ID: number = VARIANT_CONFIG.defaults.contracts.chainId;

type Verification =
  | { kind: "idle" }
  | { kind: "running" }
  | { kind: "complete"; data: BrowserVerifyResponse }
  | { kind: "failed"; message: string };

function displayValue(value: unknown) {
  if (value === undefined || value === null) return "Not recorded";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function download(id: string, value: unknown, prefix: string = VARIANT_CONFIG.variant.id) {
  const href = URL.createObjectURL(new Blob([jsonText(value)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = href;
  link.download = `${prefix}-${id.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(href), 1_000);
}

export function ResultInspector({
  result, health, policies,
}: {
  result: InspectorResult | undefined;
  health: ServiceHealthResponse | undefined;
  policies: PolicyCatalogEntry[];
}) {
  const titleId = useId();
  return (
    <Card aria-labelledby={titleId} className="bg-card/85 py-0 backdrop-blur-sm">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 border-b border-border/60 px-5 py-4 sm:px-6">
        <div className="grid gap-1">
          <p className="font-mono text-xs tracking-wide text-muted-foreground uppercase">03 / Evidence</p>
          <CardTitle id={titleId} className="font-display text-xl tracking-tight">Result</CardTitle>
        </div>
        {result && <Badge tone={result.source === "archive" ? "neutral" : "good"}>{result.source === "archive" ? "Archive replay" : "Observation received"}</Badge>}
      </CardHeader>
      {result
        ? <Result key={result.source + result.observation.observationId} {...{ result, health, policies }} />
        : (
          <CardContent className="grid gap-1 px-5 py-8 sm:px-6">
            <p className="font-medium">No observation selected.</p>
            <p className="wrap-anywhere text-sm text-muted-foreground">Run a request or open a saved observation from the archive.</p>
          </CardContent>
        )}
    </Card>
  );
}

function Result({
  result, health, policies,
}: {
  result: InspectorResult;
  health: ServiceHealthResponse | undefined;
  policies: PolicyCatalogEntry[];
}) {
  const [verification, setVerification] = useState<Verification>({ kind: "idle" });
  const [copyMessage, setCopyMessage] = useState<string>();
  const [transaction, setTransaction] = useState<{ kind: "running" } | { kind: "complete" | "failed"; message: string }>();
  const [tab, setTab] = useState<"overview" | "commitments" | "artifacts" | "receipt">("overview");
  const [artifactKey, setArtifactKey] = useState<string>("payload");

  const { observation, request } = result;
  const { observationId, evidenceKind, profileId, evidence, receipt } = observation;
  const payload = publicPayload(evidence);
  const detail = result.source === "live" ? undefined : result.observation;
  const live = result.source === "live" ? result.observation : undefined;
  const policyHash = live?.commitments.policyHash ?? detail?.policyHash;
  const catalog = policies.find((item) => item.policyHash === policyHash);
  const requestPolicy = request?.policy ?? detail?.policy;
  const knownPolicy = requestPolicy ?? catalog?.policy;
  const commitments = live?.commitments ?? {
    feedId: detail?.feedId,
    policyHash: detail?.policyHash,
    requestHash: detail?.requestHash,
    caBundleHash: detail?.caBundleHash,
    ...archivedCommitments(payload),
  };
  const clientChallenge = result.source !== "archive" ? request?.challenge : undefined;
  const expectedChallenge = clientChallenge ?? commitments.challenge;
  const verificationData = verification.kind === "complete" ? verification.data : undefined;
  const values = verificationData?.decoded?.formatted ?? live?.formatted ?? formatArchived(observation.decoded, knownPolicy);
  const entries = Object.entries(values);
  const primary = entries.find(([, value]) => value.display !== undefined) ?? entries[0];
  const headerReceipt = result.source === "live" ? result.headers["Payment-Receipt"] : undefined;
  const headerResponse = result.source === "live" ? result.headers["PAYMENT-RESPONSE"] : undefined;
  const showReceipt = Boolean(headerReceipt || headerResponse || (receipt && receipt.protocol !== "api-key"));

  let calldata: `0x${string}` | undefined;
  try {
    const envelope = parseProof(evidence);
    const bytes = base64Bytes(envelope.publicPayload, 262);
    if (bytes.length === 75 && knownPolicy?.output.length === 1 && knownPolicy.output[0]?.type === "u128") {
      calldata = encodeFunctionData({
        abi: parseAbi(["function consume(bytes,uint64,uint64,bytes)"]),
        functionName: "consume",
        args: [toHex(bytes), BigInt(envelope.chainValidFromMs), BigInt(envelope.chainValidUntilMs), toHex(base64Bytes(envelope.proof, 384))],
      });
    }
  } catch { /* An incomplete response has no transaction representation. */ }

  const contracts = health?.contracts;
  const consumerAddress = contracts?.consumerAddress?.trim();
  const canSubmitCalldata = Boolean(calldata && consumerAddress && TRUSTED_CONSUMER
    && Number.isSafeInteger(TRUSTED_CHAIN_ID) && TRUSTED_CHAIN_ID > 0 && contracts?.chainId === TRUSTED_CHAIN_ID
    && consumerAddress.toLowerCase() === TRUSTED_CONSUMER.toLowerCase());

  async function verify() {
    if (!knownPolicy || !payload || !expectedChallenge || verification.kind === "running") return;
    setVerification({ kind: "running" });
    let data: BrowserVerifyResponse;
    try {
      data = await verifyObservationInBrowser({
        policy: knownPolicy,
        evidence,
        expectedPolicyHash: request?.expectedPolicyHash ?? commitments.policyHash,
        expectedCaHash: commitments.caBundleHash,
        expectedChallenge,
        challengeSource: clientChallenge ? "client" : "archive",
      });
    } catch (error) {
      setVerification({ kind: "failed", message: errorMessage(error) });
      throw error;
    }
    setVerification({ kind: "complete", data });
    if (!data.ok) {
      throw new Error(data.error || "Local browser verification checks failed.");
    }
  }

  async function copyId() {
    try {
      await navigator.clipboard.writeText(observationId);
      setCopyMessage("Observation ID copied.");
    } catch {
      setCopyMessage("Could not copy. Select the ID under Overview.");
    }
  }

  async function submit() {
    if (!calldata || !consumerAddress || !contracts || !canSubmitCalldata) return;
    setTransaction({ kind: "running" });
    try {
      const { submitCalldata } = await import("../lib/wallet.ts");
      const hash = await submitCalldata({
        calldata,
        consumerAddress,
        trustedConsumerAddress: TRUSTED_CONSUMER,
        trustedChainId: TRUSTED_CHAIN_ID,
        chainId: contracts.chainId,
      });
      setTransaction({ kind: "complete", message: hash });
    } catch (error) {
      setTransaction({ kind: "failed", message: errorMessage(error) });
    }
  }

  const metadata = {
    "Observation ID": observationId,
    "Fetch started": formatDate(live?.header.startedAtMs ?? archivedStartedAtMs(payload)),
    "Observed at": formatDate(observedAt(live, detail)),
    "Source time": formatDate(sourceTime(live, detail)),
    "Evidence kind": evidenceKind,
    "Proof profile": profileId,
  };
  const recordedCommitments = {
    feedId: commitments.feedId,
    policyHash: commitments.policyHash,
    requestHash: commitments.requestHash,
    caBundleHash: commitments.caBundleHash,
    observationDigest: "observationDigest" in commitments ? commitments.observationDigest : undefined,
    challenge: commitments.challenge,
  };

  const artifactCandidates: Array<{ key: string; label: string; value: unknown } | null> = [
    payload ? { key: "payload", label: "Public payload", value: payload } : null,
    typeof evidence.proof === "string" ? { key: "proof", label: "Groth16 proof", value: evidence.proof } : null,
    calldata ? { key: "calldata", label: "EVM calldata", value: calldata } : null,
  ];
  const artifacts = artifactCandidates.filter((item): item is { key: string; label: string; value: unknown } => item !== null);
  const selectedArtifact = artifacts.find((item) => item.key === artifactKey) ?? artifacts[0];

  const mainTabs: Array<{ value: "overview" | "commitments" | "artifacts" | "receipt"; label: string }> = [
    { value: "overview", label: "Overview" },
    { value: "commitments", label: "Commitments" },
    { value: "artifacts", label: "Artifacts" },
  ];
  if (showReceipt) mainTabs.push({ value: "receipt", label: "Receipt" });

  const obsTime = observedAt(live, detail);
  const srcTime = sourceTime(live, detail);

  return (
    <>
      <CardContent className="grid min-w-0 gap-5 px-5 py-5 sm:px-6">
        <div className="relative isolate overflow-hidden rounded-3xl border border-border bg-muted/40 p-3">
          <div aria-hidden="true" className="dither-accent pointer-events-none absolute inset-0 opacity-75" />
          <GlassCard className="relative grid gap-3 rounded-2xl p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono text-xs uppercase opacity-65">{live?.feedName ?? detail?.feedName ?? "Custom policy"}</span>
              {verificationData && (
                <Badge tone={verificationData.ok ? "good" : "bad"}>
                  {verificationData.ok ? "Verified locally" : "Checks failed"}
                </Badge>
              )}
            </div>
            {primary && <Value name={primary[0]} value={primary[1]} />}
            <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs opacity-70">
              <span>Observed <span className="font-mono">{formatDate(obsTime)}</span></span>
              {srcTime != null && <span>Source <span className="font-mono">{formatDate(srcTime)}</span></span>}
            </div>
          </GlassCard>
        </div>

        {!knownPolicy && <p className="wrap-anywhere text-sm text-muted-foreground">The feed policy is missing from this observation.</p>}
        {copyMessage && <p role="status" className="text-sm text-muted-foreground">{copyMessage}</p>}
        {calldata && consumerAddress && !canSubmitCalldata && (
          <p className="wrap-anywhere text-xs text-muted-foreground">Pin {consumerAddress} in gateway.contracts.consumerAddress to enable submission.</p>
        )}
        {!payload && <p className="wrap-anywhere text-sm text-muted-foreground">This evidence does not include a public payload.</p>}

        {verification.kind === "failed" && (
          <Alert variant="destructive">
            <AlertDescription>{verification.message}</AlertDescription>
          </Alert>
        )}

        {verificationData && (
          <section className="grid min-w-0 content-start gap-3 rounded-2xl border border-border/70 bg-muted/40 p-4" aria-label="Proof verification" aria-live="polite">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">Browser ZK checks</h3>
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <Badge tone="neutral">Groth16 WASM · {verificationData.durationMs} ms</Badge>
                <Badge tone={verificationData.ok ? "good" : "bad"}>{verificationData.ok ? "Verified locally" : "Checks failed"}</Badge>
              </div>
            </div>
            <p className="wrap-anywhere text-sm text-muted-foreground">
              {verificationData.ok
                ? verificationData.challengeSource === "client"
                  ? "Verified locally in your browser (zero gateway calls) against this browser's challenge, the pinned verification key, and AWS Nitro Root-G1."
                  : "Verified locally in your browser (zero gateway calls) as a historical archive replay against the archived challenge, the pinned verification key, and AWS Nitro Root-G1."
                : "Local browser verification rejected this observation."}
            </p>
            {verificationData.error && <p className="text-sm text-destructive">{verificationData.error}</p>}
            <ul className="grid gap-2">
              {verificationData.checks.map((check) => (
                <li key={check.name} className="flex items-start gap-3 rounded-xl border bg-background/60 px-3 py-2">
                  <Badge tone={check.ok ? "good" : "bad"}>{check.ok ? "Pass" : "Fail"}</Badge>
                  <div className="min-w-0">
                    <span className="text-sm font-medium">{check.name}</span>
                    <p className="wrap-anywhere text-xs text-muted-foreground">{check.detail}</p>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        <GlassTabs
          aria-label="Evidence sections"
          size="sm"
          className="w-fit"
          value={tab}
          onValueChange={setTab}
          options={mainTabs}
        />

        {tab === "overview" && (
          <div className="grid gap-4">
            <dl className="grid min-w-0 gap-3 rounded-2xl border bg-muted/30 p-4 text-sm sm:grid-cols-2">
              {Object.entries(metadata).map(([label, value]) => (
                <div className="min-w-0 wrap-anywhere" key={label}>
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd className="font-medium">{displayValue(value)}</dd>
                </div>
              ))}
            </dl>
            {entries.length > 1 && (
              <div className="grid gap-2">
                <p className="text-xs font-medium text-muted-foreground uppercase">All decoded fields</p>
                <div className="max-h-56 overflow-auto"><CodeBlock value={values} /></div>
              </div>
            )}
          </div>
        )}

        {tab === "commitments" && (
          <dl className="grid min-w-0 gap-3 rounded-2xl border bg-muted/30 p-4 text-sm">
            {Object.entries(recordedCommitments).map(([name, value]) => (
              <div className="min-w-0" key={name}>
                <dt className="text-xs text-muted-foreground">{name}</dt>
                <dd><code>{displayValue(value)}</code></dd>
              </div>
            ))}
          </dl>
        )}

        {tab === "artifacts" && (
          artifacts.length > 0 ? (
            <div className="grid min-w-0 gap-3">
              <GlassTabs
                aria-label="Proof artifact selector"
                size="sm"
                className="w-fit"
                value={selectedArtifact?.key ?? null}
                onValueChange={setArtifactKey}
                options={artifacts.map((item) => ({ value: item.key, label: item.label }))}
              />
              {selectedArtifact && (
                <div className="max-h-72 overflow-auto">
                  <CodeBlock value={selectedArtifact.value} raw={typeof selectedArtifact.value === "string"} />
                </div>
              )}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">No proof artifacts attached to this observation.</p>
          )
        )}

        {tab === "receipt" && showReceipt && (
          <div className="grid min-w-0 gap-3 rounded-2xl border bg-muted/30 p-4 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="good">Settled</Badge>
              {receipt && (
                <span>
                  {receipt.protocol.toUpperCase()}
                  {receipt.amount && ` · ${receipt.amount} ${receipt.asset ?? ""}`}
                  {receipt.network && ` · ${receipt.network}`}
                </span>
              )}
            </div>
            <ReceiptHeader name="Payment-Receipt" value={headerReceipt ?? (receipt?.headerName?.toLowerCase() === "payment-receipt" ? receipt.headerValue : undefined)} />
            <ReceiptHeader name="PAYMENT-RESPONSE" value={headerResponse ?? (receipt?.headerName?.toLowerCase() === "payment-response" ? receipt.headerValue : undefined)} />
            {receipt?.reference && <p className="wrap-anywhere text-xs text-muted-foreground">Reference <code>{receipt.reference}</code></p>}
          </div>
        )}

        {transaction?.kind === "failed" && (
          <Alert variant="destructive">
            <AlertDescription>{transaction.message}</AlertDescription>
          </Alert>
        )}
        {transaction?.kind === "complete" && (
          <div className="grid min-w-0 content-start gap-2" role="status">
            <p className="text-sm font-medium">Transaction submitted</p>
            <CodeBlock value={transaction.message} raw />
          </div>
        )}
      </CardContent>

      <CardFooter className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 px-5 py-4 sm:px-6">
        <div className="flex flex-wrap items-center gap-2.5">
          <GlassDropdownMenu tempo="quick">
            <GlassDropdownMenuTrigger className="h-12 px-6 text-[15px]">
              Evidence actions
              <ChevronDownIcon />
            </GlassDropdownMenuTrigger>
            <GlassDropdownMenuContent align="start" className="dark:text-white">
              <GlassDropdownMenuItem onSelect={() => download(observationId, { ...observation, request, commitments }, health?.brand?.id ?? VARIANT_CONFIG.variant.id)}>
                Download evidence JSON
              </GlassDropdownMenuItem>
              <GlassDropdownMenuItem onSelect={() => void copyId()}>
                Copy observation ID
              </GlassDropdownMenuItem>
            </GlassDropdownMenuContent>
          </GlassDropdownMenu>

          {canSubmitCalldata && (
            <GlassButton
              material="clear"
              size="lg"
              type="button"
              disabled={transaction?.kind === "running"}
              onClick={() => void submit()}
            >
              {transaction?.kind === "running" ? "Check your wallet…" : "Submit On-Chain"}
            </GlassButton>
          )}
        </div>

        <GlassActionButton
          material="tinted"
          size="lg"
          className="bg-primary text-primary-foreground"
          pendingLabel="Verifying"
          successLabel="Verified in browser"
          errorLabel="Retry verification"
          resetKey={observationId}
          disabled={!knownPolicy || !payload || !expectedChallenge}
          onAction={verify}
        >
          Verify in browser
        </GlassActionButton>
      </CardFooter>
    </>
  );
}

function observedAt(live: ObserveGatewayResponse | undefined, detail: ObservationDetail | undefined) {
  return live?.observedAtMs ?? detail?.observedAtMs;
}

function sourceTime(live: ObserveGatewayResponse | undefined, detail: ObservationDetail | undefined) {
  return live?.header.sourceTimestampMs ?? detail?.sourceTimestampMs;
}

function Value({ name, value }: { name: string; value: DecodedOutputValue }) {
  return (
    <div className="grid gap-1">
      <p className="text-sm font-medium opacity-80">{name}</p>
      <p className="wrap-anywhere font-display text-4xl tracking-tight tabular-nums sm:text-5xl">{value.display ?? displayValue(value.raw)}</p>
      {value.display !== undefined && (
        <div className="flex min-w-0 flex-wrap items-center gap-3 text-xs opacity-70">
          <span>Raw integer <strong className="font-mono">{displayValue(value.raw)}</strong></span>
          <span>Scale <strong className="font-mono">{value.scale ?? "—"}</strong></span>
        </div>
      )}
    </div>
  );
}

function ReceiptHeader({ name, value }: { name: string; value: string | undefined }) {
  if (!value) return null;
  let decoded: unknown;
  try {
    decoded = decodeBase64Json(value);
  } catch {
    decoded = null;
  }
  return (
    <div className="grid gap-1.5">
      <p className="font-mono text-xs font-medium">{name}</p>
      {decoded !== null && <div className="max-h-40 overflow-auto"><CodeBlock value={decoded} /></div>}
      <div className="max-h-28 overflow-auto"><CodeBlock value={value} raw /></div>
    </div>
  );
}
