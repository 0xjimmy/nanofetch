import { verifyHistory, verifyLive, type Hash, type LiveLimits, type ObservationResult, type SessionRecord } from "@nanofetch/sdk";

export type VerifyRequest = {
  id: string;
  result: ObservationResult;
  session: SessionRecord;
  policyHash: Hash;
} & ({ mode: "live"; limits: LiveLimits } | { mode: "history" });

self.onmessage = ({ data }: MessageEvent<VerifyRequest>) => {
  const { id, result, session, policyHash } = data;
  const outcome = data.mode === "live"
    ? verifyLive(result, session, policyHash, data.limits)
    : verifyHistory(result, session, policyHash);
  self.postMessage({ id, outcome });
};
