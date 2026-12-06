import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fetchCaBundle } from "../../packages/policies/scripts/ca.ts";
import { requireProviderAuth } from "./auth.ts";
import { isValidStageName, loadConfig, type DeploymentTier, type NanoFetchConfig } from "./config.ts";
import { applyRemoteD1Migrations } from "./d1.ts";
import { ENV_SCHEMA } from "./env-schema.ts";
import { commandFailureDetail, findRepoRoot, flagBool, flagString, parseArgs, printJson, runCapture, runStreaming, withLocalBinPath } from "./exec.ts";
import { saveManifest, type DeploymentManifest } from "./manifest.ts";
import { fetchOrLocateProofRelease } from "./proof.ts";
import { buildSstEnv, ensureStageSecrets, readStageSecretsMap } from "./secrets.ts";
import { runVariantSync } from "./variant-sync.ts";
import { runVerifyDeploy } from "./verify-deploy.ts";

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

export async function handleDeployCommand(argv: readonly string[]): Promise<number> {
  const { flags } = parseArgs(argv);
  const asJson = flagBool(flags, "json");

  if (flagBool(flags, "help")) {
    console.log(`Usage: pnpm nf deploy --stage <stage> [options]

End-to-end idempotent deployment for prover-only (AWS) or hosted (AWS + Cloudflare).
Requires authenticated AWS CLI (and authenticated Wrangler / CLOUDFLARE_API_TOKEN for 'hosted') BEFORE running.

Options:
  --stage <stage>                  SST stage name (required, e.g. staging, production, dev-alice)
  --tier <prover-only|hosted>      Deployment tier override (defaults to nanofetch.config.json)
  --verify-mode <health|full-zk|fleet>
                                   Post-deploy verification mode (default: health)
  --stop-after-verify              Stop Nitro EC2 after verification ($0/hr idle; default when fleet.enabled=true)
  --no-stop-after-verify           Leave Nitro EC2 running after deploy
  --skip-build-web                 Skip 'pnpm --dir packages/service build:web'
  --dry-run                        Run auth, config, proof, and secret dry-run checks without modifying cloud resources
  --config <path>                  Alternate nanofetch.config.json path
  --json                           Emit machine-readable JSON output`);
    return 0;
  }

  const stage = flagString(flags, "stage") ?? "";
  if (!stage || !isValidStageName(stage)) {
    console.error("Provide a valid --stage <name> (lowercase letters, digits, hyphens, max 32 chars).");
    return 1;
  }

  const { config, path: configPath } = loadConfig(flagString(flags, "config"));
  const tier = (flagString(flags, "tier") ?? config.tier) as DeploymentTier;
  if (tier === "sandbox") {
    console.error("Tier 'sandbox' runs locally. Use 'pnpm nf sandbox' instead, or pass --tier prover-only|hosted.");
    return 1;
  }
  const verifyMode = (flagString(flags, "verify-mode") ?? "health") as "health" | "full-zk" | "fleet";
  const dryRun = flagBool(flags, "dry-run");
  const stopAfterVerify = flagBool(flags, "no-stop-after-verify")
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

  // Step 1: Variant & policy & VK pin verification
  const syncRes = await runVariantSync({ configPath: flagString(flags, "config"), checkOnly: true });
  if (!syncRes.ok) {
    if (asJson) printJson({ ok: false, phase: "variant-sync", errors: syncRes.errors });
    else console.error(`Variant sync check failed:\n- ${syncRes.errors.join("\n- ")}\nRun: pnpm nf variant sync`);
    return 1;
  }
  log(`[1/9] Config, ${syncRes.feedCount} feeds, catalog, and browser VK pins verified.`);

  // Step 2: Verify/fetch pinned proof release
  const proofRes = await fetchOrLocateProofRelease(config, { silent: asJson });
  if (!proofRes.ok) {
    if (asJson) printJson({ ok: false, phase: "proof-release", errors: proofRes.errors });
    else console.error(`Proof release not ready:\n- ${proofRes.errors.join("\n- ")}`);
    return 1;
  }
  log(`[2/9] Proof release verified (${proofRes.source}): ${proofRes.dir}`);

  const rootDir = findRepoRoot();

  // Step 3: Build Web UI for same-origin Cloudflare Worker Assets
  if (tier === "hosted" && !flagBool(flags, "skip-build-web")) {
    if (!dryRun) {
      log(`[3/9] Building Demo Console & Admin Panel web bundle...`);
      const buildRes = await runStreaming("pnpm", ["--dir", resolve(rootDir, "packages/service"), "build:web"], {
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
      log(`[3/9] [dry-run] Would build packages/service/web/dist`);
    }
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

  // Step 5: Run unified root `sst deploy --stage <stage>`
  const sstEnv = buildSstEnv(config, tier, auth.env, {
    NANOFETCH_PROOF_RELEASE: proofRes.dir,
    NANOFETCH_CONFIG: configPath,
  });
  log(`[5/9] Deploying unified SST stack (stage=${stage}, tier=${tier}, region=${sstEnv["AWS_REGION"]})...`);
  let manifest: DeploymentManifest;
  let manifestPath: string;
  let verifyRes: Awaited<ReturnType<typeof runVerifyDeploy>>;
  let instanceId = "";
  try {
    const stageSecrets = readStageSecretsMap(stage, sstEnv);
    const proverToken = stageSecrets.get("ProverToken");
    if (!proverToken) throw new Error("SST did not return the provisioned ProverToken.");
    const sstRes = await runStreaming("sst", ["deploy", "--stage", stage], {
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
    if (!existsSync(outputsPath)) {
      const msg = `SST finished but ${outputsPath} was not created.`;
      if (asJson) printJson({ ok: false, phase: "sst-outputs", error: msg });
      else console.error(msg);
      return 1;
    }
    const outputs = JSON.parse(readFileSync(outputsPath, "utf8")) as Record<string, string>;
    instanceId = outputs["instanceId"] ?? "";
    const artifactBucket = outputs["artifactBucket"] ?? "";
    const proverProxyUrl = outputs["proverProxyUrl"] ?? "";
    const d1Id = outputs["d1Id"];
    const requiredOutputs = ["instanceId", "artifactBucket", "proverProxyUrl", ...(tier === "hosted" ? ["d1Id"] : [])];
    const missingOutputs = requiredOutputs.filter((key) => !outputs[key]);
    if (missingOutputs.length) {
      const msg = `SST outputs missing required keys: ${missingOutputs.join(", ")}.`;
      if (asJson) printJson({ ok: false, phase: "sst-outputs", error: msg });
      else console.error(msg);
      return 1;
    }

    // Ensure EC2 instance is running before S3/SSM provisioning (for repeat deploys on a stopped fleet host)
    for (const op of [["start-instances"], ["wait", "instance-running"]]) {
      const result = runCapture("aws", ["ec2", ...op, "--instance-ids", instanceId], { env: sstEnv });
      if (!result.ok) throw new Error(`Could not start ${instanceId}: ${result.stderr}`);
    }

    // Step 6: Sync policies, pinned CA bundle, reproducible tee-src.tar.gz, and proof release tarball to S3
    const workDir = mkdtempSync(join(tmpdir(), `nf-deploy-${stage}-`));
    let actualPcrs: [string, string, string] | undefined;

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
          "nitro_observation.json",
          "nitro_observation.vk",
          "nitro_chain.json",
          "nitro_chain.vk",
          "ObservationVerifier.sol",
          "ChainVerifier.sol",
          "bb",
          "noir-execute",
          "nitro-proof",
          "profile.json",
          "SHA256SUMS",
        ],
        { env: sstEnv },
      );
      if (!tarProof.ok) throw new Error(`Failed to package proof release.tgz: ${tarProof.stderr}`);
      const proofTarSha = createHash("sha256").update(readFileSync(proofTar)).digest("hex");
      const upProof = runCapture(
        "aws",
        ["s3", "cp", proofTar, `s3://${artifactBucket}/zk/release.tgz`, "--only-show-errors"],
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
      const obsVk = config.trust.proofRelease.observationVkSha256;
      const chainVk = config.trust.proofRelease.chainVkSha256;
      const maxAgeMs = String(config.aws.proofMaxAgeMs);
      await runSsmShell(
        instanceId,
        [
          "set -eu",
          "install -d -m 755 /opt/nanofetch/proof",
          "cd /opt/nanofetch/proof",
          `if [ ! -f .installed-release-sha256 ] || [ "$(cat .installed-release-sha256)" != "${proofTarSha}" ]; then`,
          `  aws s3 cp "s3://${artifactBucket}/zk/release.tgz" release.tgz --only-show-errors`,
          `  echo "${proofTarSha}  release.tgz" | sha256sum -c -`,
          "  tar -xzf release.tgz",
          "  sha256sum -c SHA256SUMS",
          '  ./bb --version | grep -Fxq 6.0.0',
          '  ./noir-execute --version | grep -Fxq "noir-execute version = 1.0.0"',
          '  warmup=$(mktemp -d); trap \'rm -rf "$warmup"\' EXIT',
          '  HOME=/opt/nanofetch ./bb write_vk -b nitro_observation.json -t evm -o "$warmup"',
          '  cmp "$warmup/vk" nitro_observation.vk',
          '  HOME=/opt/nanofetch ./bb write_vk -b nitro_chain.json -t evm -o "$warmup"',
          '  cmp "$warmup/vk" nitro_chain.vk',
          `  printf '%s\\n' "${proofTarSha}" > .installed-release-sha256`,
          "fi",
          "mkdir -p /etc/systemd/system/nanofetch-parent.service.d",
          `printf "[Service]\\nEnvironment=HOME=/opt/nanofetch\\nEnvironment=NANOFETCH_PROOF_DIR=/opt/nanofetch/proof\\nEnvironment=NANOFETCH_PROOF_OBS_VK_SHA256=${obsVk}\\nEnvironment=NANOFETCH_PROOF_CHAIN_VK_SHA256=${chainVk}\\nEnvironment=NANOFETCH_MEASUREMENTS=/opt/nanofetch/measurements.json\\nEnvironment=NANOFETCH_PROOF_MAX_AGE_MS=${maxAgeMs}\\n" > /etc/systemd/system/nanofetch-parent.service.d/proof.conf`,
          "systemctl daemon-reload && systemctl restart nanofetch-parent",
        ],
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

    // Step 8: Apply Cloudflare D1 migrations (hosted tier)
    if (tier === "hosted") {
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
        observationVkSha256: config.trust.proofRelease.observationVkSha256,
        chainVkSha256: config.trust.proofRelease.chainVkSha256,
        pcrs: actualPcrs,
      },
    };
    manifestPath = saveManifest(manifest);

    // Step 9: Post-deploy verification + optional EC2 stop ($0/hr idle)
    log(`[9/9] Verifying live deployment (mode=${verifyMode})...`);
    verifyRes = await runVerifyDeploy({
      cfg: config,
      manifest,
      stage,
      tier,
      mode: verifyMode,
      authEnv: auth.env,
    });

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
      console.log(`  Admin Panel:   ${manifest.appUrl.replace(/\/$/, "")}/admin`);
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
