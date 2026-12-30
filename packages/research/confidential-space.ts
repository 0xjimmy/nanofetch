import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { jwtVerify } from "jose";

// Experimental Google Cloud Attestation OIDC profile. No Nitro fields or session output.
type Trial = {
  issuerKey: CryptoKey;
  imageDigest: string;
  osVersion: string;
  bootDigest: Uint8Array;
  challenge: Uint8Array;
  now: Date;
};

const audience = "nanofetch:research:confidential-space-tdx:1";

export function trialNonce({ bootDigest, challenge }: Pick<Trial, "bootDigest" | "challenge">) {
  assert.equal(bootDigest.length, 32);
  assert.equal(challenge.length, 32);
  return createHash("sha256").update(audience).update(bootDigest).update(challenge).digest("hex");
}

export async function inspectToken(token: string, trial: Trial) {
  assert(token.length <= 65536 && Number.isFinite(trial.now.getTime()));
  assert.match(trial.imageDigest, /^sha256:[a-f0-9]{64}$/);
  assert.match(trial.osVersion, /^[0-9]{6}$/);
  const nonce = trialNonce(trial);
  const { payload } = await jwtVerify(token, trial.issuerKey, {
    algorithms: ["RS256"],
    issuer: "https://confidentialcomputing.googleapis.com",
    audience,
    currentDate: trial.now,
    requiredClaims: ["exp", "nbf", "iat"],
    maxTokenAge: 60,
  });
  assert.equal(payload.aud, audience);
  assert.equal(payload.eat_nonce, nonce);
  assert.equal(payload.hwmodel, "GCP_INTEL_TDX");
  assert.equal(payload.swname, "CONFIDENTIAL_SPACE");
  assert.deepEqual(payload.swversion, [trial.osVersion]);
  assert.equal(payload.dbgstat, "disabled-since-boot");
  assert.equal(payload.secboot, true);
  const mods = payload.submods;
  assert(mods && typeof mods === "object" && "container" in mods);
  const container = mods.container;
  assert(container && typeof container === "object" && "image_digest" in container && "restart_policy" in container);
  assert.equal(container.image_digest, trial.imageDigest);
  assert.equal(container.restart_policy, "Never");
  for (const time of [payload.iat, payload.nbf, payload.exp]) {
    assert(typeof time === "number" && Number.isSafeInteger(time) && time > 0);
  }
  return { tokenIssuedAtSeconds: payload.iat, supportsV1Clock: false } as const;
}
