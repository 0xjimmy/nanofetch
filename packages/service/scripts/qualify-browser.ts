// Serve an isolated browser test with an independently supplied disposable VK pin.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { VARIANT_CONFIG } from "../src/config/variant.generated.ts";
import { BUNDLED_FEEDS } from "../src/protocol/catalog.generated.ts";
import { parseProof, publicFields } from "../src/protocol/statement.ts";

const [artifactDir, wasmDir, expectedVK, port = "18142"] = process.argv.slice(2);
if (!artifactDir || !wasmDir || !expectedVK?.match(/^[0-9a-f]{64}$/) || !/^\d{1,5}$/.test(port)) {
  throw Error("Usage: qualify-browser.ts HARDWARE_ARTIFACTS WASM_DIR TEST_VK_SHA256 [PORT]");
}
const root = fileURLToPath(new URL("../../..", import.meta.url));
const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const vk = await readFile(join(artifactDir, "observation.vk"));
if (digest(vk) !== expectedVK) throw Error("Unexpected test key.");
const files = new Map<string, { body: Buffer; type: string }>();
const hashes: Record<string, string> = { "observation.vk": expectedVK };
for (const [name, directory, type] of [
  ["verify.wasm", wasmDir, "application/wasm"],
  ["wasm_exec.js", wasmDir, "text/javascript"],
  ["compact.key", artifactDir, "application/octet-stream"],
] as const) {
  const body = await readFile(join(directory, name));
  hashes[name] = digest(body);
  files.set("/proof/" + name, { body, type });
}
const manifest = Buffer.from(JSON.stringify({ sha256: hashes }));
files.set("/proof/manifest.json", { body: manifest, type: "application/json" });
const fixture = JSON.parse(await readFile(join(root, "packages/tee/verify/testdata/nitro-v2.json"), "utf8"));
const canonical = Buffer.from(fixture.canonicalPayload, "base64");
const policy = BUNDLED_FEEDS.find((p) => p.feedId === canonical.subarray(2, 34).toString("hex"));
if (!policy) throw Error("The archived request has no trusted feed.");
const evidence = parseProof(JSON.parse(await readFile(join(artifactDir, "envelope.json"), "utf8")));
if (publicFields(evidence).challenge !== canonical.subarray(147, 179).toString("hex"))
  throw Error("Unexpected challenge.");
files.set("/request.json", {
  body: Buffer.from(
    JSON.stringify({
      policy,
      evidence,
      expectedCaHash: canonical.subarray(98, 130).toString("hex"),
      expectedChallenge: canonical.subarray(147, 179).toString("hex"),
    }),
  ),
  type: "application/json",
});
const testDir = join(root, "packages/circuits/consumers/test");
files.set("/", { body: await readFile(join(testDir, "browser.html")), type: "text/html" });
const bundle = await build({
  entryPoints: [join(testDir, "timing.js")],
  write: false,
  bundle: true,
  format: "esm",
  platform: "browser",
  minify: true,
  plugins: [
    {
      name: "disposable-key-pins",
      setup(b) {
        b.onLoad({ filter: /trust\.generated\.ts$/ }, () => ({
          contents: "export const VK_SHA256=" + JSON.stringify(expectedVK),
        }));
        b.onLoad({ filter: /variant\.generated\.ts$/ }, () => ({
          contents:
            "export const VARIANT_CONFIG=" +
            JSON.stringify({
              ...VARIANT_CONFIG,
              proofRelease: { vkSha256: expectedVK, manifestSha256: digest(manifest) },
            }),
        }));
      },
    },
  ],
});
files.set("/timing.js", { body: Buffer.from(bundle.outputFiles[0]!.contents), type: "text/javascript" });
const encoded = new Map([...files].map(([k, v]) => [k, gzipSync(v.body)]));
console.log(JSON.stringify([...files].filter(([name]) => name === "/timing.js" || name.startsWith("/proof/")).map(([name, file]) => ({
  name, encoded:encoded.get(name)!.byteLength, decoded:file.body.byteLength,
}))));
createServer((req, res) => {
  const path = req.url ?? "",
    file = files.get(path);
  if (req.method !== "GET" || !file) {
    res.writeHead(404).end();
    return;
  }
  const gzip = /\bgzip\b/.test(req.headers["accept-encoding"] ?? "");
  const body = gzip ? encoded.get(path)! : file.body;
  res.writeHead(200, {
    "content-type": file.type,
    "cache-control": "no-store",
    "content-length": body.length,
    ...(gzip ? { "content-encoding": "gzip" } : {}),
  });
  res.end(body);
}).listen(Number(port), "127.0.0.1", () => console.log("Qualification server listening on port", port));
