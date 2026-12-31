import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fetchRelease } from "./nf/fetch-release.ts";

const uri = "https://example.invalid/release.tgz?signature=private";
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const env = { RELEASE_BUNDLE_URI: uri, RELEASE_BUNDLE_SHA256: "a".repeat(64) };

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "nf-bundle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source");
  mkdirSync(source);
  writeFileSync(join(source, "manifest.json"), "{}");
  writeFileSync(join(source, "manifest.sig"), Buffer.alloc(64, 42));
  function archive(...args: string[]) {
    return execFileSync("tar", ["-czf", "-", "-C", source, ...args]);
  }
  return { root, source, archive };
}

test("Worker deployments need no release settings", async () => {
  await fetchRelease(undefined, ".", {});
});

test("Nitro requires a download URI and a lowercase SHA-256 pin", async t => {
  const { root } = fixture(t);
  for (const value of [undefined, "", " ", "http://example.invalid/private", "file:///private", "invalid"]) {
    await assert.rejects(fetchRelease("release", root, { ...env, RELEASE_BUNDLE_URI: value }), /RELEASE_BUNDLE_URI/);
  }
  for (const value of [undefined, "", " ", "a".repeat(63), "a".repeat(65), "A".repeat(64), "0x" + "g".repeat(64)]) {
    await assert.rejects(fetchRelease("release", root, { ...env, RELEASE_BUNDLE_SHA256: value }), /RELEASE_BUNDLE_SHA256/);
  }
  assert.deepEqual(readdirSync(root), ["source"]);
});

test("release paths cannot escape, follow links or overwrite files", async t => {
  const { root, source } = fixture(t);
  symlinkSync(source, join(root, "link"));
  for (const path of [".", "../outside", "a/../release", root + "-other", "link", "link/release", "source"]) {
    await assert.rejects(fetchRelease(path, root, env), /release directory|Release paths/);
  }
  assert.deepEqual(readdirSync(source), ["manifest.json", "manifest.sig"]);
});

test("download errors omit the signed URI and remove the temporary directory", async t => {
  const { root } = fixture(t);
  t.mock.method(globalThis, "fetch", async () => { throw new Error(uri); });
  await assert.rejects(fetchRelease("release", root, env), { message: "Could not download the release bundle." });
  assert.deepEqual(readdirSync(root), ["source"]);
});

test("a digest mismatch stops before tar reads the archive", async t => {
  const { root } = fixture(t);
  t.mock.method(globalThis, "fetch", async () => new Response("not a tar archive"));
  await assert.rejects(fetchRelease("release", root, env), /SHA-256 mismatch/);
  assert.deepEqual(readdirSync(root), ["source"]);
});

test("even a matching digest cannot authorize unsafe archive entries", async t => {
  const { root, source, archive } = fixture(t);
  symlinkSync("../escape", join(source, "symlink"));
  linkSync(join(source, "manifest.sig"), join(source, "hardlink"));
  execFileSync("mkfifo", [join(source, "pipe")]);
  for (const bytes of [
    archive("--transform=s|manifest.sig|../escape|", "manifest.sig"),
    archive("--transform=s|manifest.sig|/abs/path|", "manifest.sig"),
    archive("manifest.json", "symlink"),
    archive("manifest.sig", "hardlink"),
    archive("pipe"),
    archive("manifest.json", "./manifest.json"),
  ]) {
    const mock = t.mock.method(globalThis, "fetch", async () => new Response(bytes));
    await assert.rejects(fetchRelease("release", root, { ...env, RELEASE_BUNDLE_SHA256: digest(bytes) }), /Unsafe/);
    mock.mock.restore();
    assert.deepEqual(readdirSync(root), ["source"]);
  }
});

for (const scheme of ["https", "s3"]) {
  test(`extract a verified ${scheme} release into the configured directory`, async t => {
    const { root, source, archive } = fixture(t);
    const bytes = scheme === "https" ? archive(".") : archive("manifest.json", "manifest.sig");
    const settings: NodeJS.ProcessEnv = { ...env, RELEASE_BUNDLE_SHA256: digest(bytes) };
    if (scheme === "https") {
      const mock = t.mock.method(globalThis, "fetch", async () => new Response(bytes));
      await fetchRelease(".tmp/release", root, settings);
      assert.deepEqual(mock.mock.calls[0].arguments, [new URL(uri), { redirect: "error" }]);
    } else {
      writeFileSync(join(root, "aws"), `#!/bin/sh
set -eu
test "$1 $2 $3 $4" = "s3 cp --only-show-errors s3://bucket/release.tar.gz"
cp "$BUNDLE" "$5"
`, { mode: 0o755 });
      const bundle = join(root, "release.tar.gz");
      writeFileSync(bundle, bytes);
      await fetchRelease(".tmp/release", root, {
        PATH: root + ":" + process.env.PATH, BUNDLE: bundle,
        RELEASE_BUNDLE_SHA256: "0x" + digest(bytes), RELEASE_BUNDLE_URI: "s3://bucket/release.tar.gz",
      });
    }
    assert.deepEqual(readdirSync(join(root, ".tmp")), ["release"]);
    for (const name of readdirSync(source)) {
      assert.deepEqual(readFileSync(join(root, ".tmp/release", name)), readFileSync(join(source, name)));
    }
  });
}
