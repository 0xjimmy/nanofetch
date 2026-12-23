import { verifyHistory, verifyLive, type LiveLimits, type ObservationResult, type SessionRecord } from "../sdk/index.ts";

export type VerifyRequest = {
  id: string;
  result: ObservationResult;
  session: SessionRecord;
  policyHash: string;
} & ({ mode: "live"; limits: LiveLimits } | { mode: "history" });

self.onmessage = ({ data }: MessageEvent<VerifyRequest>) => {
  const { id, result, session, policyHash } = data;
  const outcome = data.mode === "live"
    ? verifyLive(result, session, policyHash, data.limits)
    : verifyHistory(result, session, policyHash);
  self.postMessage({ id, outcome });
};
