import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fetchCaBundle } from "../../packages/policies/scripts/ca.ts";
import { createNanoFetchClient } from "@nanofetch/sdk";
import { requireProviderAuth } from "./auth.ts";
import { isValidStageName, loadConfig, validateDeploymentStage, type DeploymentTier, type NanoFetchConfig } from "./config.ts";
import { applyRemoteD1Migrations } from "./d1.ts";
import { deploymentDoctor, serviceBuilt } from "./doctor.ts";
import { collectorHealthy, stageHosts } from "./ops.ts";
import { ENV_SCHEMA } from "./env-schema.ts";
import { commandFailureDetail, findRepoRoot, flagBool, flagString, parseArgs, printJson, runCapture, runStreaming, withLocalBinPath } from "./exec.ts";
import { saveManifest, type DeploymentManifest } from "./manifest.ts";
import { fetchOrLocateProofRelease, fileDigest } from "./proof.ts";
import { buildSstEnv, ensureStageSecrets, readStageSecretsMap } from "./secrets.ts";
import { readStageOutputs } from "./state.ts";

async function waitForSsmOnline(instanceId: string, env: NodeJS.ProcessEnv, timeoutMs = 300_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = runCapture(
      "aws",
      [
        "ssm",
        "describe-instance-information",
        "--filters",
        `Key=InstanceIds,Values=${instanceId}`,
        "--query",
        "InstanceInformationList[0].PingStatus",
        "--output",
        "text",
      ],
      { env },
    );
    if (res.ok && res.stdout.trim() === "Online") return;
    await new Promise((r) => setTimeout(r, 5_000));
  }
  throw new Error(`AWS SSM did not come online for instance ${instanceId} within ${timeoutMs / 1000}s`);
}

async function runSsmShell(
  instanceId: string,
  commands: string[],
  env: NodeJS.ProcessEnv,
  timeoutSec = 900,
): Promise<{ stdout: string; stderr: string }> {
  const params = JSON.stringify({
    executionTimeout: [String(timeoutSec)],
    commands,
  });
  const send = runCapture(
    "aws",
    [
      "ssm",
      "send-command",
      "--instance-ids",
      instanceId,
      "--document-name",
      "AWS-RunShellScript",
      "--parameters",
      params,
      "--query",
      "Command.CommandId",
      "--output",
      "text",
    ],
    { env },
  );
  if (!send.ok) {
    throw new Error(`aws ssm send-command failed: ${send.stderr.trim()}`);
  }
  const commandId = send.stdout.trim();
  const deadline = Date.now() + (timeoutSec + 60) * 1000;
  while (Date.now() < deadline) {
    const poll = runCapture(
      "aws",
      [
        "ssm",
        "get-command-invocation",
        "--command-id",
        commandId,
        "--instance-id",
        instanceId,
        "--output",
        "json",
      ],
      { env },
    );
    if (poll.ok) {
      const data = JSON.parse(poll.stdout) as {
        Status?: string;
        StandardOutputContent?: string;
        StandardErrorContent?: string;
      };
      if (data.Status === "Success") {
        return { stdout: data.StandardOutputContent ?? "", stderr: data.StandardErrorContent ?? "" };
      }
      if (data.Status && !["Pending", "InProgress", "Delayed"].includes(data.Status)) {
        throw new Error(
          `SSM command ${commandId} failed with status ${data.Status}:\n${data.StandardErrorContent ?? ""}\n${data.StandardOutputContent ?? ""}`,
        );
      }
    } else if (!poll.stderr.includes("InvocationDoesNotExist")) {
      throw new Error(`aws ssm get-command-invocation error: ${poll.stderr.trim()}`);
    }
    await new Promise((r) => setTimeout(r, 5_000));
  }
  throw new Error(`SSM command ${commandId} timed out after ${timeoutSec}s`);
}

function extractPcrsFromSetupOutput(stdout: string): [string, string, string] {
  const begin = "===MEASUREMENTS_JSON_BEGIN===";
  const end = "===MEASUREMENTS_JSON_END===";
  const startIdx = stdout.indexOf(begin);
  const endIdx = stdout.indexOf(end);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    throw new Error("Enclave setup output did not include MEASUREMENTS_JSON block");
  }
  const block = stdout.slice(startIdx + begin.length, endIdx).trim();
  const parsed = JSON.parse(block) as { Measurements?: { PCR0?: string; PCR1?: string; PCR2?: string } };
  const pcrs: [string, string, string] = [
    parsed.Measurements?.PCR0 ?? "",
    parsed.Measurements?.PCR1 ?? "",
    parsed.Measurements?.PCR2 ?? "",
  ];
  for (const [idx, val] of pcrs.entries()) {
    if (!/^[0-9a-f]{96}$/.test(val)) {
      throw new Error(`Invalid PCR${idx} returned by enclave host: '${val}'`);
    }
  }
  return pcrs;
}

function readExpectedPcrs(rootDir: string, cfg: NanoFetchConfig): [string, string, string] {
  const raw = JSON.parse(readFileSync(resolve(rootDir, cfg.trust.measurementsPath), "utf8")) as {
    Measurements?: { PCR0?: string; PCR1?: string; PCR2?: string };
  };
  return [
    raw.Measurements?.PCR0 ?? "",
    raw.Measurements?.PCR1 ?? "",
    raw.Measurements?.PCR2 ?? "",
  ];
}

async function checkHealth(id: string, check: () => Promise<boolean>) {
  try {
    const ok = await check();
    return { id, ok, detail: ok ? "Ready" : "Not ready" };
  } catch {
    return { id, ok: false, detail: "Health request failed" };
  }
}

async function checkHost(url: string, token: string | undefined, requireProver: boolean) {
  const response = await fetch(url.replace(/\/$/, "") + "/health", {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  const data: unknown = await response.json();
  return response.ok && typeof data === "object" && data !== null && "ok" in data && data.ok === true
    && (!requireProver || ("zkEnabled" in data && data.zkEnabled === true));
}

export async function handleDeployCommand(argv: readonly string[]): Promise<number> {
  const { flags } = parseArgs(argv);
  const asJson = flagBool(flags, "json");

  if (flagBool(flags, "help")) {
    console.log(`Usage: pnpm nf deploy --stage <stage> [options]

End-to-end idempotent deployment for prover-only (AWS) or hosted (AWS + Cloudflare).
Requires authenticated AWS CLI (and authenticated Wrangler / CLOUDFLARE_API_TOKEN for 'hosted') BEFORE running.

Options:
  V1 requires a hosted deployment and an isolated v1- stage.
  --stage <stage>                           SST stage name (required, e.g. staging, production, dev-alice)
  --tier <prover-only|hosted>               Deployment tier override (defaults to nanofetch.config.json)
  --service-only                            Update only the Cloudflare Worker, web assets, and D1 migrations without touching AWS EC2
  --verify-mode <service|health>
                                            Post-deploy verification mode (default: service with --service-only, else health)
  --stop-after-verify                       Stop Nitro EC2 after verification ($0/hr idle; default when fleet.enabled=true)
  --no-stop-after-verify                    Leave Nitro EC2 running after deploy (beta only). V1 requires --stop-after-verify.
  --skip-build-web                          Skip 'pnpm --dir packages/service run build'
  --dry-run                                 Run auth, config, proof, and secret dry-run checks without modifying cloud resources
  --config <path>                           Alternate nanofetch.config.json path
  --json                                    Emit machine-readable JSON output`);
    return 0;
  }

  const stage = flagString(flags, "stage") ?? "";
  if (!stage || !isValidStageName(stage)) {
    console.error("Provide a valid --stage <name> (lowercase letters, digits, hyphens, max 32 chars).");
    return 1;
  }

  const { config, path: configPath } = loadConfig(flagString(flags, "config"));
  const tier = (flagString(flags, "tier") ?? config.tier) as DeploymentTier;
  const serviceOnly = flagBool(flags, "service-only");
  try {
    validateDeploymentStage(config, stage, tier);
  } catch {
    const error = "Use a complete hosted V1 configuration only with an isolated v1- stage. Check the deployment and overrides.";
    if (asJson) printJson({ ok: false, error });
    else console.error(error);
    return 1;
  }
  if (tier === "sandbox") {
    console.error("Tier 'sandbox' runs locally. Use 'pnpm dev' instead, or pass --tier prover-only|hosted.");
    return 1;
  }
  if (serviceOnly && tier !== "hosted") {
    console.error("--service-only requires --tier hosted.");
    return 1;
  }
  const verifyMode = flagString(flags, "verify-mode") ?? (serviceOnly ? "service" : "health");
  if (verifyMode !== "health" && !(verifyMode === "service" && tier === "hosted")) {
    console.error("Use --verify-mode health, or service for a hosted deployment.");
    return 1;
  }
  const dryRun = flagBool(flags, "dry-run");
  if (config.deployment) {
    if (!flagBool(flags, "stop-after-verify") || flags.has("no-stop-after-verify") ||
        serviceOnly || verifyMode !== "health" || flagBool(flags, "skip-build-web")) {
      const error = "V1 requires --stop-after-verify, a full hosted build and collector health verification.";
      if (asJson) printJson({ ok: false, error });
      else console.error(error);
      return 1;
    }
    return deployV1(config, configPath, stage, dryRun, asJson);
  }
  const stopAfterVerify = serviceOnly
    ? false
    : flagBool(flags, "no-stop-after-verify")
      ? false
      : flagBool(flags, "stop-after-verify", config.aws.fleet.enabled);

  // Step 0: Enforce AWS CLI + Wrangler/Cloudflare auth BEFORE taking any action!
  const auth = requireProviderAuth(tier, { awsRegion: config.aws.region });
  if (!auth.ok) {
    if (asJson) {
      printJson({ ok: false, phase: "auth", errors: auth.errors, remediation: auth.remediation });
    } else {
      console.error(`Deployment aborted — provider authentication check failed:\n- ${auth.errors.join("\n- ")}`);
      if (auth.remediation.length) {
        console.error(`\nHow to authenticate:\n${auth.remediation.join("\n")}`);
      }
    }
    return 2;
  }

  const log = (msg: string) => {
    if (!asJson) console.log(msg);
  };

  log(`[1/9] Loaded configuration for ${config.variant.id}.`);

  // Step 2: Verify/fetch pinned proof release (optional in --service-only when pins aren't published yet)
  const hasReleasePins = Boolean(config.trust.proofRelease.manifestSha256 && config.trust.proofRelease.vkSha256);
  const proofRes = !serviceOnly || hasReleasePins
    ? await fetchOrLocateProofRelease(config, { silent: asJson })
    : { ok: false, dir: "", source: "none" as const, errors: ["Proof release pins are not configured yet."] };
  if (!proofRes.ok && !serviceOnly) {
    if (asJson) printJson({ ok: false, phase: "proof-release", errors: proofRes.errors });
    else console.error(`Proof release not ready:\n- ${proofRes.errors.join("\n- ")}`);
    return 1;
  }
  if (proofRes.ok) {
    log(`[2/9] Proof release verified (${proofRes.source}): ${proofRes.dir}`);
  } else {
    log(`[2/9] Skipping proof release bundle in --service-only mode (${proofRes.errors[0] ?? "unpinned"}).`);
  }

  const rootDir = findRepoRoot();

  // Step 3: Build Web UI for same-origin Cloudflare Worker Assets
  if (tier === "hosted" && !flagBool(flags, "skip-build-web")) {
    if (!dryRun) {
      log(`[3/9] Building the service...`);
      const buildRes = await runStreaming("pnpm", ["--dir", "packages/service", "run", "build"], {
        cwd: rootDir,
        env: withLocalBinPath(auth.env),
        silent: asJson,
      });
      if (!buildRes.ok) {
        if (asJson) printJson({ ok: false, phase: "build-web", error: buildRes.stderr });
        else console.error(`Web build failed: ${buildRes.stderr}`);
        return 1;
      }
    } else {
      log(`[3/9] [dry-run] Would build packages/service/dist/public`);
    }
  }

  if (tier === "hosted" && !dryRun && (
    !existsSync(resolve(rootDir, "packages/service/dist/public/index.html")) ||
    !existsSync(resolve(rootDir, "packages/service/dist/server/index.js"))
  )) {
    throw new Error("Missing service assets. Run pnpm --dir packages/service run build.");
  }

  // Step 4: Ensure SST secrets
  const secRes = ensureStageSecrets({ cfg: config, stage, tier, authEnv: auth.env, dryRun });
  if (!secRes.ok) {
    if (asJson) printJson({ ok: false, phase: "secrets", errors: secRes.errors });
    else console.error(`Secret provisioning failed:\n- ${secRes.errors.join("\n- ")}`);
    return 1;
  }
  log(`[4/9] SST secrets verified for stage '${stage}'.`);

  if (dryRun) {
    const summary = {
      ok: true,
      dryRun: true,
      stage,
      tier,
      region: auth.aws?.region ?? config.aws.region,
      awsAccount: auth.aws?.account,
      cloudflareAccount: auth.cloudflare?.accountId,
      proofReleaseDir: proofRes.dir,
      secrets: secRes.secrets,
      stopAfterVerify,
    };
    if (asJson) printJson(summary);
    else console.log(`\nDry run passed. Re-run without --dry-run to deploy stage '${stage}'.`);
    return 0;
  }

  // Step 5: Run root `sst deploy --stage <stage>` (scoped to GatewayApp in --service-only mode)
  const sstEnv = buildSstEnv(config, tier, auth.env, {
    ...(proofRes.ok ? { NANOFETCH_PROOF_RELEASE: proofRes.dir } : {}),
    ...(serviceOnly ? { NANOFETCH_SERVICE_ONLY: "1" } : {}),
    NANOFETCH_CONFIG: configPath,
  });
  log(
    serviceOnly
      ? `[5/9] Deploying Cloudflare GatewayApp only (stage=${stage}, --service-only)...`
      : `[5/9] Deploying unified SST stack (stage=${stage}, tier=${tier}, region=${sstEnv["AWS_REGION"]})...`,
  );
  let manifest: DeploymentManifest;
  let manifestPath: string;
  const checks: Awaited<ReturnType<typeof checkHealth>>[] = [];
  let instanceId = "";
  try {
    const stageSecrets = readStageSecretsMap(stage, sstEnv);
    const proverToken = stageSecrets.get("ProverToken");
    if (!serviceOnly && !proverToken) throw new Error("SST did not return the provisioned ProverToken.");
    const sstArgs = serviceOnly
      ? ["deploy", "--stage", stage, "--target", "GatewayApp"]
      : ["deploy", "--stage", stage];
    const sstRes = await runStreaming("sst", sstArgs, {
      cwd: rootDir,
      env: sstEnv,
      silent: asJson,
    });
    if (!sstRes.ok) {
      if (asJson) {
        const secretEnvVars = [
          ...ENV_SCHEMA.filter((spec) => spec.sensitive).map((spec) => spec.name),
          "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "CLOUDFLARE_API_KEY",
        ];
        const error = commandFailureDetail(sstRes, [
          ...stageSecrets.values(),
          ...secretEnvVars.map((name) => sstEnv[name] ?? ""),
        ]);
        printJson({ ok: false, phase: "sst-deploy", error });
      } else console.error("sst deploy failed.");
      return 1;
    }

    const outputsPath = resolve(rootDir, ".sst/outputs.json");
    const fileOutputs = existsSync(outputsPath)
      ? (JSON.parse(readFileSync(outputsPath, "utf8")) as Record<string, string>)
      : {};
    let outputs: Record<string, string> = { ...fileOutputs };
    if (serviceOnly && (!outputs["d1Id"] || !outputs["appUrl"])) {
      try {
        outputs = { ...readStageOutputs(stage, sstEnv), ...outputs };
      } catch {
        // Keep fileOutputs and report missing keys below if incomplete.
      }
    }
    instanceId = outputs["instanceId"] ?? "";
    const artifactBucket = outputs["artifactBucket"] ?? "";
    const proverProxyUrl = outputs["proverProxyUrl"] ?? "";
    const d1Id = outputs["d1Id"];
    const requiredOutputs = serviceOnly
      ? ["d1Id", "appUrl"]
      : ["instanceId", "artifactBucket", "proverProxyUrl", ...(tier === "hosted" ? ["d1Id", "appUrl"] : [])];
    const missingOutputs = requiredOutputs.filter((key) => !outputs[key]);
    if (missingOutputs.length) {
      const msg = `SST outputs missing required keys: ${missingOutputs.join(", ")}.`;
      if (asJson) printJson({ ok: false, phase: "sst-outputs", error: msg });
      else console.error(msg);
      return 1;
    }

    let actualPcrs: [string, string, string] | undefined;

    if (serviceOnly) {
      log(`[6/9] Skipped AWS S3 sync (--service-only).`);
      log(`[7/9] Skipped EC2 Nitro provisioning (--service-only).`);
    } else {
      // Ensure EC2 instance is running before S3/SSM provisioning (for repeat deploys on a stopped fleet host)
      for (const op of [["start-instances"], ["wait", "instance-running"]]) {
        const result = runCapture("aws", ["ec2", ...op, "--instance-ids", instanceId], { env: sstEnv });
        if (!result.ok) throw new Error(`Could not start ${instanceId}: ${result.stderr}`);
      }

      // Step 6: Sync policies, pinned CA bundle, reproducible tee-src.tar.gz, and proof release tarball to S3
      const workDir = mkdtempSync(join(tmpdir(), `nf-deploy-${stage}-`));

      try {
        log(`[6/9] Uploading feeds, pinned CA (${config.trust.ca.date}), tee-src.tar.gz, and proof release to s3://${artifactBucket}...`);
        const syncFeeds = runCapture(
          "aws",
          ["s3", "sync", resolve(rootDir, config.feeds.dir), `s3://${artifactBucket}/policies/feeds`, "--delete", "--only-show-errors"],
          { env: sstEnv },
        );
        if (!syncFeeds.ok) throw new Error(`S3 feed sync failed: ${syncFeeds.stderr}`);

        const caBundle = await fetchCaBundle(config.trust.ca.date);
        if (caBundle.sha256 !== config.trust.ca.sha256) {
          throw new Error(
            `Fetched CA bundle ${config.trust.ca.date} sha256 (${caBundle.sha256}) does not match nanofetch.config.json (${config.trust.ca.sha256})`,
          );
        }
        const caFile = join(workDir, `cacert-${caBundle.date}.pem`);
        writeFileSync(caFile, caBundle.pem);
        const upCa = runCapture(
          "aws",
          ["s3", "cp", caFile, `s3://${artifactBucket}/policies/ca/cacert-${caBundle.date}.pem`, "--only-show-errors"],
          { env: sstEnv },
        );
        if (!upCa.ok) throw new Error(`S3 CA upload failed: ${upCa.stderr}`);

        const teeSrcTar = join(workDir, "tee-src.tar.gz");
        const tarSrc = runCapture(
          "tar",
          [
            "--sort=name",
            "--mtime=@0",
            "--owner=0",
            "--group=0",
            "--numeric-owner",
            "-czf",
            teeSrcTar,
            "-C",
            resolve(rootDir, "packages/tee"),
            "go.mod",
            "go.sum",
            "build",
            "protocol",
            "enclave",
            "parent",
            "verifier",
          ],
          { env: sstEnv },
        );
        if (!tarSrc.ok) throw new Error(`Failed to package tee-src.tar.gz: ${tarSrc.stderr}`);
        const teeSrcSha = createHash("sha256").update(readFileSync(teeSrcTar)).digest("hex");
        const upSrc = runCapture(
          "aws",
          ["s3", "cp", teeSrcTar, `s3://${artifactBucket}/src/tee-src.tar.gz`, "--only-show-errors"],
          { env: sstEnv },
        );
        if (!upSrc.ok) throw new Error(`S3 tee-src upload failed: ${upSrc.stderr}`);

        const proofTar = join(workDir, "release.tgz");
        const tarProof = runCapture(
          "tar",
          [
            "-C",
            proofRes.dir,
            "-czf",
            proofTar,
            "nitro-proof", "manifest.json", "observation.r1cs", "observation.pk", "observation.vk",
          ],
          { env: sstEnv },
        );
        if (!tarProof.ok) throw new Error(`Failed to package proof release.tgz: ${tarProof.stderr}`);
        const proofTarSha = await fileDigest(proofTar);
        const upProof = runCapture(
          "aws",
          ["s3", "cp", proofTar, `s3://${artifactBucket}/zk/${proofTarSha}.tgz`, "--only-show-errors"],
          { env: sstEnv },
        );
        if (!upProof.ok) throw new Error(`S3 proof release upload failed: ${upProof.stderr}`);

        // Stage prover-token.env in private AES256 S3 temporarily (never put secret literal in SSM command parameters!)
        if (proverToken) {
          const tokenFile = join(workDir, "prover-token.env");
          writeFileSync(tokenFile, `NANOFETCH_PROVER_TOKEN=${proverToken}\n`, { mode: 0o600 });
          const upTok = runCapture(
            "aws",
            ["s3", "cp", tokenFile, `s3://${artifactBucket}/runtime/prover-token.env`, "--only-show-errors"],
            { env: sstEnv },
          );
          if (!upTok.ok) throw new Error(`S3 prover-token staging failed: ${upTok.stderr}`);
        }

        // Step 7: Wait for SSM Online, sync token & run hash-gated start-host.sh, verify PCR0-2, install proof release
        log(`[7/9] Waiting for AWS SSM on ${instanceId} and provisioning Nitro enclave + proof release...`);
        await waitForSsmOnline(instanceId, sstEnv);

        const hostSetup = await runSsmShell(
          instanceId,
          [
            "set -eu",
            "cloud-init status --wait",
            "cd /opt/nanofetch",
            ". ./config.env",
            "mkdir -p src",
            ...(proverToken
              ? [
                  "umask 077",
                  `aws s3 cp "s3://$NANOFETCH_ARTIFACT_BUCKET/runtime/prover-token.env" /opt/nanofetch/prover-token.env --only-show-errors`,
                  "chmod 600 /opt/nanofetch/prover-token.env",
                  "umask 022",
                ]
              : []),
            `aws s3 cp "s3://$NANOFETCH_ARTIFACT_BUCKET/src/tee-src.tar.gz" tee-src.tar.gz --only-show-errors`,
            `echo "${teeSrcSha}  tee-src.tar.gz" | sha256sum -c -`,
            "rm -rf src && mkdir -p src && tar -xzf tee-src.tar.gz -C src",
            "bash src/build/start-host.sh up",
          ],
          sstEnv,
          900,
        );

        // Immediately clean up temporary staged token from S3
        if (proverToken) {
          runCapture("aws", ["s3", "rm", `s3://${artifactBucket}/runtime/prover-token.env`, "--only-show-errors"], {
            env: sstEnv,
          });
        }

        actualPcrs = extractPcrsFromSetupOutput(hostSetup.stdout);
        const expectedPcrs = readExpectedPcrs(rootDir, config);
        if (actualPcrs[0] !== expectedPcrs[0] || actualPcrs[1] !== expectedPcrs[1] || actualPcrs[2] !== expectedPcrs[2]) {
          throw new Error(
            `Enclave PCR mismatch!\n  Expected: ${expectedPcrs.join(", ")}\n  Actual:   ${actualPcrs.join(", ")}`,
          );
        }

        // Hash-gated proof release install on EC2
        await runSsmShell(
          instanceId,
          [`printf %s '${Buffer.from(JSON.stringify({Measurements:{PCR0:expectedPcrs[0],PCR1:expectedPcrs[1],PCR2:expectedPcrs[2]}})).toString("base64")}' | base64 -d > /opt/nanofetch/approved-measurements.json && bash /opt/nanofetch/src/build/install-prover.sh ${artifactBucket} ${proofTarSha} ${config.trust.proofRelease.manifestSha256} ${config.aws.proofMaxAgeMs}`],
          sstEnv,
          600,
        );
      } catch (err) {
        if (proverToken) {
          runCapture("aws", ["s3", "rm", `s3://${artifactBucket}/runtime/prover-token.env`, "--only-show-errors"], {
            env: sstEnv,
          });
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (asJson) printJson({ ok: false, phase: "ec2-provision", error: msg });
        else console.error(`EC2 provisioning failed:\n${msg}`);
        return 1;
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    }

    // Step 8: Apply Cloudflare D1 migrations (hosted tier)
    if (tier === "hosted" && d1Id) {
      log(`[8/9] Applying remote Cloudflare D1 migrations (${d1Id})...`);
      const migRes = applyRemoteD1Migrations({ stage, d1Id, cfEnv: sstEnv });
      if (!migRes.ok) {
        if (asJson) printJson({ ok: false, phase: "d1-migrate", error: migRes.error });
        else console.error(`D1 migration failed: ${migRes.error}`);
        return 1;
      }
    }

    // Save redacted manifest (zero secrets!)
    manifest = {
      variantId: config.variant.id,
      stage,
      tier,
      region: outputs["region"] ?? sstEnv["AWS_REGION"] ?? config.aws.region,
      deployedAt: new Date().toISOString(),
      appUrl: outputs["appUrl"],
      workerUrl: outputs["workerUrl"],
      proverProxyUrl,
      fleetControlUrl: outputs["fleetControlUrl"],
      verifierUrl: outputs["verifierUrl"],
      instanceId,
      instancePrivateIp: outputs["instancePrivateIp"] ?? "",
      artifactBucket,
      roleName: outputs["roleName"] ?? "",
      instanceProfileName: outputs["instanceProfileName"] ?? "",
      d1Id,
      r2Bucket: outputs["r2Bucket"],
      trust: {
        caDate: config.trust.ca.date,
        caSha256: config.trust.ca.sha256,
        vkSha256: config.trust.proofRelease.vkSha256,
        manifestSha256: config.trust.proofRelease.manifestSha256,
        pcrs: actualPcrs,
      },
    };
    manifestPath = saveManifest(manifest);

    // Step 9: Post-deploy verification + optional EC2 stop ($0/hr idle)
    log(`[9/9] Verifying live deployment (mode=${verifyMode})...`);
    if (verifyMode === "health") {
      checks.push(await checkHealth("prover-proxy:health", () => checkHost(proverProxyUrl, proverToken, true)));
      const verifier = manifest.verifierUrl;
      if (verifier) {
        checks.push(await checkHealth("verifier-lambda:health", () => checkHost(verifier, stageSecrets.get("VerifierToken"), false)));
      }
    }
    if (tier === "hosted") {
      const api = createNanoFetchClient({
        baseUrl: outputs["appUrl"],
        requestFetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(15_000) }),
      });
      checks.push(await checkHealth("gateway:health", async () => {
        const health = await api.getHealth();
        return health.ok && health.ready;
      }));
    }
  } finally {
    if (stopAfterVerify) {
      let hosts = instanceId ? [instanceId] : [];
      if (!instanceId) {
        // SST can launch the host and then fail before it writes the stage outputs.
        const result = runCapture("aws", ["ec2", "describe-instances", "--filters",
          "Name=tag:Project,Values=" + config.variant.id, "Name=tag:Stage,Values=" + stage,
          "Name=tag:Role,Values=nitro-prover", "Name=instance-state-name,Values=pending,running,stopping",
          "--query", "Reservations[].Instances[].InstanceId", "--output", "json"], { env: sstEnv });
        if (!result.ok) throw new Error("Could not check for running stage hosts after deployment failure.");
        hosts = JSON.parse(result.stdout) as string[];
      }
      if (hosts.length) {
        for (const op of [["stop-instances"], ["wait", "instance-stopped"]]) {
          const result = runCapture("aws", ["ec2", ...op, "--instance-ids", ...hosts], { env: sstEnv });
          if (!result.ok) throw new Error(`Could not confirm EC2 stop for ${hosts.join(", ")}: ${result.stderr}`);
        }
      }
    }
  }

  const verifyRes = { ok: checks.every(check => check.ok), stage, mode: verifyMode, checks };
  if (asJson) {
    printJson({
      ok: verifyRes.ok,
      manifestPath,
      manifest,
      verification: verifyRes,
      ec2StoppedAfterVerify: stopAfterVerify,
    });
  } else {
    console.log(`\nDeployment complete (${config.variant.id} / ${stage} / ${tier})`);
    if (manifest.appUrl) {
      console.log(`  App / Demo UI: ${manifest.appUrl}`);
    }
    console.log(`  Prover Proxy:  ${manifest.proverProxyUrl}`);
    if (manifest.verifierUrl) console.log(`  Verifier URL:  ${manifest.verifierUrl}`);
    console.log(`  Manifest:      ${manifestPath}`);
    console.log(`  Verification:  ${verifyRes.ok ? "PASSED" : "FAILED"}`);
    for (const c of verifyRes.checks) {
      console.log(`    [${c.ok ? "PASS" : "FAIL"}] ${c.id}: ${c.detail}`);
    }
  }
  return verifyRes.ok ? 0 : 1;
}

async function deployV1(config: NanoFetchConfig, configPath: string, stage: string, dryRun: boolean, asJson: boolean) {
  const { report, env, release } = await deploymentDoctor(config, configPath, stage, "deploy");
  if (!env || !release) {
    if (asJson) printJson(report);
    else for (const check of report.checks) if (check.status !== "pass") console.error(check.summary);
    return report.exitCode;
  }

  let phase = "build-web";
  try {
    if (!dryRun) {
      const build = await runStreaming("pnpm", ["--dir", "packages/service", "run", "build"], { env, silent: true });
      if (!build.ok || !serviceBuilt()) throw new Error();
    }
    phase = "secrets";
    const secrets = ensureStageSecrets({ cfg: config, stage, tier: "hosted", authEnv: env, dryRun });
    if (!secrets.ok) throw new Error();
    if (dryRun) {
      if (asJson) printJson({ ok: true, stage, dryRun });
      else console.log("V1 dry run passed.");
      return 0;
    }
    const token = readStageSecretsMap(stage, env).get("ProverToken");
    if (!token || !/^[a-f0-9]{64}$/.test(token)) throw new Error();

    const hosts = stageHosts(config, stage, env);
    try {
      phase = "sst-deploy";
      const deploy = await runStreaming("sst", ["deploy", "--stage", stage], { env, silent: true });
      if (!deploy.ok) throw new Error();
      phase = "sst-outputs";
      // The checkout-wide outputs file may belong to another deployment.
      const outputs = readStageOutputs(stage, env);
      const { instanceId, collectorUrl, d1Id, workerUrl, artifactBucket } = outputs;
      if (outputs.stage !== stage || outputs.variantId !== config.variant.id ||
          outputs.manifestDigest !== config.deployment?.verifier.manifest || !instanceId ||
          !collectorUrl || !workerUrl || !artifactBucket || !d1Id) throw new Error();
      phase = "d1-migrate";
      if (!applyRemoteD1Migrations({ stage, d1Id, cfEnv: env }).ok) throw new Error();
      phase = "collector-start";
      hosts.startCollector(instanceId);
      phase = "collector-health";
      if (!await collectorHealthy(collectorUrl, config.aws.region, token, { ...release, replicaId: instanceId })) throw new Error();
    } finally {
      // SST can fail after it launches the collector but before it publishes the outputs.
      try {
        hosts.stopCollectors();
        hosts.terminateProvers();
      } catch {
        phase = "collector-stop";
        throw new Error();
      }
    }
  } catch {
    const error = phase === "collector-stop" ? "Check the stage immediately. The collector or a temporary prover may still be running."
      : "V1 deployment failed during " + phase + ".";
    if (asJson) printJson({ ok: false, stage, phase, error });
    else console.error(error);
    return 1;
  }
  if (asJson) printJson({ ok: true, stage, tier: "hosted", ec2StoppedAfterVerify: true });
  else console.log(`Verified stage '${stage}' and stopped the collector.`);
  return 0;
}
