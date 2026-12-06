import { encodeFunctionData, parseAbi, toHex } from "viem";
import { base64Bytes, parseProof } from "../../../src/protocol/statement.ts";
import { useId, useState } from "react";
import { VARIANT_CONFIG } from "../../../src/config/variant.generated.ts";
import type { DecodedOutputValue, PolicyCatalogEntry, ServiceHealthResponse } from "../../../src/types.ts";
import { decodeBase64Json, errorMessage, jsonText } from "../lib/api.ts";
import { archivedCommitments, archivedStartedAtMs, publicPayload, formatArchived } from "../lib/evidence.ts";
import type { InspectorResult } from "../lib/evidence.ts";
import { parseCustomSelectors } from "../lib/storage.ts";
import { verifyObservationInBrowser } from "../lib/verification/client.ts";
import type { BrowserVerifyResponse } from "../lib/verification/client.ts";
import { Badge, CodeBlock, formatDate } from "./Shared.tsx";

const commitmentNames = ["feedId", "policyHash", "requestHash", "caBundleHash", "observationDigest", "challenge"];
const TRUSTED_VERIFIER: string = (import.meta.env.VITE_VERIFIER_CONTRACT_ADDRESS || "").trim();
const TRUSTED_CHAIN_ID = Number(import.meta.env.VITE_VERIFIER_CHAIN_ID || "84532");
const TRUSTED_SELECTORS = parseCustomSelectors(import.meta.env.VITE_VERIFIER_SELECTORS);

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
    <section className="panel" aria-labelledby={titleId}>
      <header className="panel-header row split wrap">
        <div>
          <p className="eyebrow">03 / Evidence</p>
          <h2 id={titleId}>Result inspector</h2>
        </div>
        {result && <Badge tone={result.source === "archive" ? "neutral" : "good"}>{result.source === "archive" ? "Archive replay" : "Observation received"}</Badge>}
      </header>
      {result ? <Result key={result.source + result.observation.observationId} {...{ result, health, policies }} />
        : <div className="empty-state"><p>No observation selected.</p><p className="muted">Run a request or open a saved observation.</p></div>}
    </section>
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
  const [transaction, setTransaction] = useState<{ kind: "running" } | { kind: "complete" | "failed"; message: string }>();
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
  const showReceipt = headerReceipt || headerResponse || (receipt && receipt.protocol !== "api-key");
  let calldata: `0x${string}` | undefined;
  try {
    const envelope = parseProof(evidence);
    const bytes = base64Bytes(envelope.publicPayload, 262);
    if (bytes.length === 75 && knownPolicy?.output.length === 1 && knownPolicy.output[0]?.type === "u128") {
      calldata = encodeFunctionData({
        abi: parseAbi(["function consume(bytes,uint64,uint64,bytes)"]), functionName: "consume",
        args: [toHex(bytes), BigInt(envelope.chainValidFromMs), BigInt(envelope.chainValidUntilMs), toHex(base64Bytes(envelope.proof,384))],
      });
    }
  } catch { /* An incomplete response has no transaction representation. */ }
  const contracts = health?.contracts;
  const verifierAddress = contracts?.verifierAddress?.trim();
  const canSubmitCalldata = Boolean(calldata && verifierAddress && TRUSTED_VERIFIER && TRUSTED_SELECTORS.valid
    && Number.isSafeInteger(TRUSTED_CHAIN_ID) && TRUSTED_CHAIN_ID > 0 && contracts?.chainId === TRUSTED_CHAIN_ID
    && verifierAddress.toLowerCase() === TRUSTED_VERIFIER.toLowerCase());

  async function verify() {
    if (!knownPolicy || !payload || !expectedChallenge) return;
    setVerification({ kind: "running" });
    try {
      const data = await verifyObservationInBrowser({
        policy: knownPolicy,
        evidence,
        expectedPolicyHash: request?.expectedPolicyHash ?? commitments.policyHash,
        expectedCaHash: commitments.caBundleHash,
        expectedChallenge,
        challengeSource: clientChallenge ? "client" : "archive",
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
    ["observedAt", formatDate(live?.observedAtMs ?? detail?.observedAtMs)],
    ["sourceTimestamp", formatDate(live?.header.sourceTimestampMs ?? detail?.sourceTimestampMs)],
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
      {!knownPolicy && <p className="muted">The feed policy is missing from this observation.</p>}
      <div className="row wrap">
        <button className="button button-primary" type="button" disabled={!knownPolicy || !payload || !expectedChallenge || verification.kind === "running"}
          onClick={() => void verify()}>{verification.kind === "running" ? "Verifying in browser…" : "Verify ZK proof (in browser)"}</button>
        <button className="button" type="button" onClick={() => download(observationId, { ...observation, request, commitments }, health?.brand?.id ?? VARIANT_CONFIG.variant.id)}>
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
        <section className="verification flow-small" aria-label="Proof verification" aria-live="polite">
          <div className="row split wrap">
            <h3>Browser ZK checks</h3>
            <div className="row wrap">
              <Badge tone="neutral">Groth16 WASM · {verificationData.durationMs} ms</Badge>
              <Badge tone={verificationData.ok ? "good" : "bad"}>{verificationData.ok ? "Verified locally" : "Checks failed"}</Badge>
            </div>
          </div>
          <p className="muted">
            {verificationData.ok
              ? verificationData.challengeSource === "client"
                ? "Verified locally in your browser (zero gateway calls) against this browser's challenge, the pinned verification key, and AWS Nitro Root-G1."
                : "Verified locally in your browser (zero gateway calls) as a historical archive replay against the archived challenge, the pinned verification key, and AWS Nitro Root-G1."
              : "Local browser verification rejected this observation."}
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
