import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { rootCertificates } from "node:tls";
import { fetchCaBundle } from "../scripts/ca.ts";

test("fetches and validates the exact CA bytes on each call", async (t) => {
  const root = rootCertificates[0];
  assert.ok(root);
  const pem = root + "\n";
  const sha = createHash("sha256").update(pem).digest("hex");
  let checksum = sha;
  let body = pem;
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    requests.push(url);
    if (url.endsWith(".html")) return new Response('<a href="/ca/cacert-2026-12-03.pem">latest</a>');
    if (url.endsWith(".sha256")) return new Response(checksum);
    return new Response(body);
  });

  for (const date of ["latest", "2026-12-03"]) {
    const bundle = await fetchCaBundle(date);
    assert.equal(bundle.date, "2026-12-03");
    assert.equal(bundle.sha256, sha);
    assert.equal(Buffer.from(bundle.pem).toString(), pem);
  }
  assert.equal(requests.length, 5);
  checksum = "0".repeat(64);
  await assert.rejects(fetchCaBundle("2026-12-03"), /checksum mismatch/);
  body = "invalid PEM";
  checksum = createHash("sha256").update(body).digest("hex");
  await assert.rejects(fetchCaBundle("2026-12-03"), /Invalid PEM/);
  await assert.rejects(fetchCaBundle("2026-02-30"), /calendar date/);
});
