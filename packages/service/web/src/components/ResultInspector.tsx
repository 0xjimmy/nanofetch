import { useId, useState } from "react";
import type { DecodedOutputValue, FeedPolicy, PolicyCatalogEntry, ServiceHealthResponse, VerifyResponse } from "../../../src/types.ts";
import { decodeBase64Json, errorMessage, isRecord, jsonText, postVerify } from "../lib/api.ts";
import { archivedCommitments, archivedStartedAtMs, canonicalPayload, formatArchived } from "../lib/evidence.ts";
import type { InspectorResult } from "../lib/evidence.ts";
import { parseCustomSelectors } from "../lib/storage.ts";
import { Badge, CodeBlock, formatDate } from "./Shared.tsx";
import { parsePolicy } from "./Workbench.tsx";

const commitmentNames = ["feedId", "policyHash", "requestHash", "caBundleHash", "observationDigest", "challenge"];
const TRUSTED_VERIFIER: string = (import.meta.env.VITE_VERIFIER_CONTRACT_ADDRESS || "").trim();
const TRUSTED_CHAIN_ID = Number(import.meta.env.VITE_VERIFIER_CHAIN_ID || "84532");
const TRUSTED_SELECTORS = parseCustomSelectors(import.meta.env.VITE_VERIFIER_SELECTORS);

type Verification =
  | { kind: "idle" }
  | { kind: "running" }
  | { kind: "complete"; data: VerifyResponse }
  | { kind: "failed"; message: string };

function displayValue(value: unknown) {
  if (value === undefined || value === null) return "Not recorded";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function download(id: string, value: unknown) {
  const href = URL.createObjectURL(new Blob([jsonText(value)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = href;
  link.download = `nanofetch-${id.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(href), 1_000);
}

function savedPolicy(value: unknown): FeedPolicy | undefined {
  if (!isRecord(value)) return;
  try {
    return parsePolicy(JSON.stringify(value));
  } catch {
    return;
  }
}

export function ResultInspector({
  result, baseUrl, health, policies,
}: {
  result: InspectorResult | undefined;
  baseUrl: string;
  health: ServiceHealthResponse | undefined;
  policies: PolicyCatalogEntry[];
}) {
  const titleId = useId();
  return (
    <section className="panel" aria-labelledby={titleId}>
      <header className="panel-header row split wrap">
        <div>
          <p className="eyebrow">03 / Evidence</p>
          <h2 id={titleId}>Result inspector</h2>
        </div>
        {result && <Badge tone={result.source === "archive" ? "neutral" : "good"}>{result.source === "archive" ? "Archive replay" : "Observation received"}</Badge>}
      </header>
      {result ? <Result key={result.source + result.observation.observationId} {...{ result, baseUrl, health, policies }} />
        : <div className="empty-state"><p>No observation selected.</p><p className="muted">Run a request or open a saved observation.</p></div>}
    </section>
  );
}

function Result({
  result, baseUrl, health, policies,
}: {
  result: InspectorResult;
  baseUrl: string;
  health: ServiceHealthResponse | undefined;
  policies: PolicyCatalogEntry[];
}) {
  const policyInputId = useId();
  const [verification, setVerification] = useState<Verification>({ kind: "idle" });
  const [policyText, setPolicyText] = useState("");
  const [transaction, setTransaction] = useState<{ kind: "running" } | { kind: "complete" | "failed"; message: string }>();
  const { observation, request } = result;
  const { observationId, evidenceKind, profileId, feedName, evidence, receipt } = observation;
  const payload = canonicalPayload(evidence);
  const archived = result.source === "archive" ? result.observation : undefined;
  const live = result.source === "live" ? result.observation : undefined;
  const policyHash = live?.commitments.policyHash ?? archived?.policyHash;
  const catalog = policies.find((item) => item.policyHash === policyHash);
  const requestPolicy = request?.policy ?? archived?.policy ?? savedPolicy(evidence.policy);
  const verifyFeed = request?.feed ?? catalog?.name ?? (feedName && !requestPolicy ? feedName : undefined);
  const knownPolicy = requestPolicy ?? catalog?.policy;
  const needPolicy = !verifyFeed && !knownPolicy;
  const attestationDoc = evidence.attestationDoc ?? evidence.rawEvidence?.attestationDoc;
  const commitments = live?.commitments ?? {
    feedId: archived?.feedId,
    policyHash: archived?.policyHash,
    requestHash: archived?.requestHash,
    caBundleHash: archived?.caBundleHash,
    ...archivedCommitments(payload),
  };
  const verificationData = verification.kind === "complete" ? verification.data : undefined;
  const values = verificationData?.decoded?.formatted ?? live?.formatted ?? formatArchived(observation.decoded, knownPolicy);
  const entries = Object.entries(values);
  const primary = entries.find(([, value]) => value.display !== undefined) ?? entries[0];
  const headerReceipt = result.source === "live" ? result.headers["Payment-Receipt"] : undefined;
  const headerResponse = result.source === "live" ? result.headers["PAYMENT-RESPONSE"] : undefined;
  const showReceipt = headerReceipt || headerResponse || (receipt && receipt.protocol !== "api-key");
  const calldata = live?.evmCalldata ?? evidence.evmCalldata;
  const contracts = health?.contracts;
  const verifierAddress = contracts?.verifierAddress?.trim();
  const canSubmitCalldata = Boolean(calldata && verifierAddress && TRUSTED_VERIFIER && TRUSTED_SELECTORS.valid
    && Number.isSafeInteger(TRUSTED_CHAIN_ID) && TRUSTED_CHAIN_ID > 0 && contracts?.chainId === TRUSTED_CHAIN_ID
    && verifierAddress.toLowerCase() === TRUSTED_VERIFIER.toLowerCase());

  async function verify() {
    if (!payload) return;
    setVerification({ kind: "running" });
    try {
      const chosenPolicy = knownPolicy ?? (needPolicy ? parsePolicy(policyText) : undefined);
      const data = await postVerify(baseUrl, {
        ...(chosenPolicy && (requestPolicy || !verifyFeed) ? { policy: chosenPolicy } : verifyFeed ? { feed: verifyFeed } : {}),
        canonicalPayload: payload,
        ...(attestationDoc ? { attestationDoc } : {}),
        expectedPolicyHash: commitments.policyHash,
        expectedCaHash: commitments.caBundleHash,
        expectedChallenge: commitments.challenge,
      });
      setVerification({ kind: "complete", data });
    } catch (error) {
      setVerification({ kind: "failed", message: errorMessage(error) });
    }
  }

  async function submit() {
    if (!calldata || !verifierAddress || !contracts || !canSubmitCalldata) return;
    setTransaction({ kind: "running" });
    try {
      const { submitCalldata } = await import("../lib/wallet.ts");
      const hash = await submitCalldata({
        calldata,
        verifierAddress,
        trustedVerifierAddress: TRUSTED_VERIFIER,
        trustedChainId: TRUSTED_CHAIN_ID,
        ...(TRUSTED_SELECTORS.selectors.length ? { allowedSelectors: TRUSTED_SELECTORS.selectors } : {}),
        chainId: contracts.chainId,
      });
      setTransaction({ kind: "complete", message: hash });
    } catch (error) {
      setTransaction({ kind: "failed", message: errorMessage(error) });
    }
  }

  const metadata = [
    ["observationId", observationId],
    ["startedAt", formatDate(live?.header.startedAtMs ?? archivedStartedAtMs(payload))],
    ["observedAt", formatDate(live?.observedAtMs ?? archived?.observedAtMs)],
    ["sourceTimestamp", formatDate(live?.header.sourceTimestampMs ?? archived?.sourceTimestampMs)],
    ["evidenceKind", evidenceKind],
    ["profileId", profileId],
  ];

  return (
    <div className="panel-body flow">
      {primary && <Value name={primary[0]} value={primary[1]} />}
      <dl className="metadata-grid">
        {metadata.map(([label, value]) => <div className="metadata-cell" key={label}><dt>{label}</dt><dd>{displayValue(value)}</dd></div>)}
      </dl>
      {entries.length > 1 && <details className="code-drawer">
        <summary>All decoded fields</summary>
        <CodeBlock value={values} />
      </details>}
      <section className="flow-small" aria-label="Commitments">
        <h3>Commitments</h3>
        <table className="commitments">
          <thead><tr><th scope="col">Field</th><th scope="col">Value</th></tr></thead>
          <tbody>{commitmentNames.map((name) => (
            <tr key={name}>
              <th scope="row">{name}</th>
              <td><code>{displayValue(Object.entries(commitments).find(([key]) => key === name)?.[1])}</code></td>
            </tr>
          ))}</tbody>
        </table>
      </section>
      {showReceipt && (
        <section className="receipt flow-small" aria-label="Payment receipt">
          <div className="row split wrap"><h3>Payment-Receipt</h3><Badge tone="good">Settled</Badge></div>
          {receipt && <p>{receipt.protocol.toUpperCase()}{receipt.amount && ` · ${receipt.amount} ${receipt.asset ?? ""}`}{receipt.network && ` · ${receipt.network}`}</p>}
          <ReceiptHeader name="Payment-Receipt" value={headerReceipt ?? (receipt?.headerName?.toLowerCase() === "payment-receipt" ? receipt.headerValue : undefined)} />
          <ReceiptHeader name="PAYMENT-RESPONSE" value={headerResponse ?? (receipt?.headerName?.toLowerCase() === "payment-response" ? receipt.headerValue : undefined)} />
          {receipt?.reference && <p className="muted">Reference <code>{receipt.reference}</code></p>}
        </section>
      )}
      {needPolicy && payload && (
        <div className="field flow-small">
          <label htmlFor={policyInputId}>Archived custom policy JSON</label>
          <textarea id={policyInputId} className="code-input" rows={5} spellCheck={false}
            value={policyText} onChange={(event) => setPolicyText(event.target.value)} />
          <p className="muted">Use the policy that produced this observation.</p>
        </div>
      )}
      <div className="row wrap">
        <button className="button button-primary" type="button" disabled={!payload || verification.kind === "running" || (needPolicy && !policyText.trim())}
          onClick={() => void verify()}>{verification.kind === "running" ? "Checking payload…" : "Verify Payload (/v1/verify)"}</button>
        <button className="button" type="button" onClick={() => download(observationId, { ...observation, request, commitments })}>
          Download Evidence JSON
        </button>
        {canSubmitCalldata && <button className="button" type="button" disabled={transaction?.kind === "running"}
          onClick={() => void submit()}>{transaction?.kind === "running" ? "Check your wallet…" : "Submit On-Chain"}</button>}
      </div>
      {calldata && verifierAddress && !canSubmitCalldata && (
        <p className="muted">Configure VITE_VERIFIER_CONTRACT_ADDRESS matching {verifierAddress} to enable on-chain calldata submission.</p>
      )}
      {!payload && <p className="muted">This evidence does not include a canonical payload.</p>}
      {verification.kind === "failed" && <p className="inline-error" role="alert">{verification.message}</p>}
      {verificationData && (
        <section className="verification flow-small" aria-label="Payload verification" aria-live="polite">
          <div className="row split wrap">
            <h3>Payload checks</h3>
            <Badge tone={verificationData.ok ? "good" : "bad"}>{verificationData.ok ? "Verified" : "Checks failed"}</Badge>
          </div>
          <p className="muted">
            {verificationData.checks.some((check) => check.name === "nitro_attestation" && check.ok)
              ? "Verified payload commitments and AWS Nitro attestation."
              : "These checks do not verify a Nitro attestation or ZK proof."}
          </p>
          {verificationData.error && <p>{verificationData.error}</p>}
          <ul className="check-rows">
            {verificationData.checks.map((check) => <li key={check.name}>
              <Badge tone={check.ok ? "good" : "bad"}>{check.ok ? "Pass" : "Fail"}</Badge>
              <div><span className="field-label">{check.name}</span><p className="muted">{check.detail}</p></div>
            </li>)}
          </ul>
        </section>
      )}
      {transaction?.kind === "failed" && <p className="inline-error" role="alert">{transaction.message}</p>}
      {transaction?.kind === "complete" && <div className="flow-small" role="status"><p>Transaction submitted</p><CodeBlock value={transaction.message} raw /></div>}
    </div>
  );
}

function Value({ name, value }: { name: string; value: DecodedOutputValue }) {
  return (
    <div className="value-block">
      <p className="field-label">{name}</p>
      <p className="value-display">{value.display ?? displayValue(value.raw)}</p>
      {value.display !== undefined && (
        <div className="row wrap value-details">
          <span>Raw integer <strong>{displayValue(value.raw)}</strong></span>
          <span>Scale <strong>{value.scale ?? "—"}</strong></span>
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
  return <details className="code-drawer">
    <summary>{name}</summary>
    {decoded !== null && <CodeBlock value={decoded} />}
    <CodeBlock value={value} raw />
  </details>;
}
