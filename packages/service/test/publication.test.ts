import { test } from "bun:test";
import assert from "node:assert/strict";
import { parseSession } from "@nanofetch/sdk";
import registration from "../../../docs/examples/registration.json";
import { submitToRegistry } from "../src/cloudflare/publication.ts";
import type { WorkerEnv } from "../src/cloudflare/config.ts";

test("publisher retries bind one session and one registry across a lost confirmation", async () => {
  const session = parseSession(registration.session);
  const ids = new Set<string>();
  let status = "confirmed";
  let issuedAtMs = session.issuedAtMs;
  const publisher: NonNullable<WorkerEnv["NANOFETCH_PUBLISHER"]> = {
    async fetch(url, init) {
      assert.equal(url, "https://publisher/register");
      assert.equal(init.redirect, "manual");
      const { id, target, session: sent } = JSON.parse(String(init.body));
      assert.deepEqual(sent, session);
      ids.add(id);
      return Response.json({ id, target, status, transaction: "tx1", keyHash: session.keyHash,
        deploymentId: session.deploymentId, issuedAtMs, expiresAtMs: session.expiresAtMs });
    },
  };
  const send = (target = "evm:1:registry") => submitToRegistry(publisher, "scope", "digest", session, target);
  assert.equal((await send()).status, "confirmed");
  status = "pending";
  assert.equal((await send()).status, "pending");
  assert.equal(ids.size, 1);
  await send("solana:devnet:program");
  assert.equal(ids.size, 2);
  issuedAtMs++;
  await assert.rejects(send(), /reply mismatch/);
});
