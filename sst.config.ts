/// <reference path="./.sst/platform/config.d.ts" />

import type { WorkersScriptArgs } from "./.sst/platform/node_modules/@pulumi/cloudflare/index.js";

function positiveInt(name: string, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const text = process.env[name]?.trim();
  if (!text) return fallback;
  const value = Number(text);
  if (!/^[0-9]+$/.test(text) || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be a positive integer up to ${max}`);
  }
  return value;
}

export default $config({
  app(input) {
    const appName = process.env["NANOFETCH_VARIANT_ID"]?.trim() || "nanofetch";
    const tier = process.env["NANOFETCH_TIER"]?.trim() || "hosted";
    const awsRegion = process.env["AWS_REGION"]?.trim();
    return {
      name: appName,
      home: "aws",
      providers: {
        aws: { version: "7.20.0", ...(awsRegion ? { region: awsRegion as aws.Region } : {}) },
        ...(tier === "prover-only" ? {} : { cloudflare: "6.15.0", command: "1.0.1" }),
      },
      removal: input?.stage === "production" ? "retain" : "remove",
    };
  },
  async run() {
    const { existsSync, readFileSync } = await import("node:fs");
    const { isIPv4 } = await import("node:net");
    const { join, relative, resolve } = await import("node:path");
    const { nitroHostPolicy, selectNitroAvailabilityZone } = await import("./scripts/nf/ec2-placement.ts");
    const parseOptionalCidr = (raw: string | undefined): string | undefined => {
      const cidr = raw?.trim();
      if (!cidr || cidr === "none") return undefined;
      const [ip = "", prefix] = cidr.split("/");
      const bits = Number(prefix);
      if (!isIPv4(ip) || !Number.isInteger(bits) || bits < 1 || bits > 32 || cidr !== `${ip}/${bits}`) {
        throw new Error("NANOFETCH_ALLOWED_CIDR must be a canonical IPv4 CIDR such as 203.0.113.10/32 or 'none'");
      }
      const address = ip.split(".").reduce((n, octet) => n * 256 + Number(octet), 0);
      if (address % 2 ** (32 - bits) !== 0) {
        throw new Error("NANOFETCH_ALLOWED_CIDR must use the network address");
      }
      return cidr;
    };
    const rootDir = $cli.paths.root;
    const configPath = process.env["NANOFETCH_CONFIG"]
      ? resolve(rootDir, process.env["NANOFETCH_CONFIG"])
      : join(rootDir, "nanofetch.config.json");
    const { gatewayConfig, loadConfig, validateDeploymentStage } = await import("./scripts/nf/config.ts");
    const { config: cfg } = loadConfig(configPath);
    const serviceOnly = process.env["NANOFETCH_SERVICE_ONLY"] === "1";
    if (!cfg.deployment && $cli.command === "deploy" && !serviceOnly) {
      const { fetchOrLocateProofRelease } = await import("./scripts/nf/proof.ts");
      const release = await fetchOrLocateProofRelease(cfg, { localOnly: true });
      if (!release.ok) throw new Error(release.errors.join(" "));
    }
    const stage = $app.stage;
    const hostPolicy = nitroHostPolicy(stage, cfg.aws.fleet.idleSeconds, ((m) => m === "spot" || m === "on-demand" ? m : cfg.aws.fleet.market)(process.env["NANOFETCH_HOST_MARKET"]?.trim()));
    const variantId = cfg.variant.id;
    const tier = (process.env["NANOFETCH_TIER"]?.trim() || cfg.tier) as typeof cfg.tier;
    const tags = { Project: variantId, Stage: stage, ManagedBy: "sst" };
    const boundary = process.env["AWS_RUNTIME_PERMISSIONS_BOUNDARY"]?.trim();
    const roleScope = boundary ? { path: "/" + variantId + "-" + stage + "/", permissionsBoundary: boundary } : {};
    // Shared internal & operator secrets (one set across AWS and Cloudflare!)
    const proverToken = new sst.Secret("ProverToken");
    const fleetControlToken = new sst.Secret("FleetControlToken");
    const verifierToken = new sst.Secret("VerifierToken");

    validateDeploymentStage(cfg, stage, tier);
    if (cfg.deployment && (serviceOnly || process.env.NANOFETCH_DOMAIN || process.env.NANOFETCH_ALLOWED_CIDR || process.env.NANOFETCH_HOST_MARKET)) {
      throw new Error("V1 requires an isolated full stack without domain, ingress or market overrides.");
    }
    const pool = cfg.deployment
      ? await (await import("./infra/nitro.ts")).nitroPool(cfg, proverToken, fleetControlToken, verifierToken, roleScope)
      : await betaPool();
    const awsOutputs = pool.outputs;

    async function betaPool() {
    const hostTags = { ...tags, Role: "nitro-prover" };
    const region = aws.getRegionOutput().name;

    const parentPort = positiveInt("NANOFETCH_PARENT_PORT", cfg.aws.parentPort, 65535);
    const enclaveCpus = positiveInt("NANOFETCH_ENCLAVE_CPUS", cfg.aws.enclaveCpus);
    const enclaveMemoryMib = positiveInt("NANOFETCH_ENCLAVE_MEMORY_MIB", cfg.aws.enclaveMemoryMib);
    const proofMaxAgeMs = positiveInt("NANOFETCH_PROOF_MAX_AGE_MS", cfg.aws.proofMaxAgeMs);
    const instanceType = process.env["NANOFETCH_INSTANCE_TYPE"]?.trim() || cfg.aws.instanceType;
    const allowedCidr = parseOptionalCidr(process.env["NANOFETCH_ALLOWED_CIDR"]);
    const fleetEnabled = process.env["NANOFETCH_FLEET_ENABLED"] !== undefined
      ? process.env["NANOFETCH_FLEET_ENABLED"] === "1"
      : cfg.aws.fleet.enabled;
    const verifierMode = (process.env["NANOFETCH_VERIFIER_MODE"]?.trim() || cfg.aws.verifier.mode) as "aws-lambda" | "external";

    const { names: availableZones } = await aws.getAvailabilityZones({
      state: "available",
      filters: [{ name: "zone-type", values: ["availability-zone"] }],
    });
    const offeredZones = availableZones.length === 0 ? [] : (await aws.ec2.getInstanceTypeOfferings({
      locationType: "availability-zone",
      filters: [
        { name: "instance-type", values: [instanceType] },
        { name: "location", values: availableZones },
      ],
    })).locations;
    const defaultZone = selectNitroAvailabilityZone(instanceType, offeredZones);

    const caHashes = Array.from(new Set([
      cfg.trust.ca.sha256,
      ...(cfg.trust.ca.additionalTrustedHashes ?? []),
      ...(process.env["TRUSTED_CA_HASHES"]?.split(",").map((s) => s.trim()).filter(Boolean) ?? []),
    ])).join(",");
    const vkPin = cfg.trust.proofRelease.vkSha256;
    const manifestPin = cfg.trust.proofRelease.manifestSha256;

    // ---- 1. AWS Artifact Bucket & IAM for Nitro EC2 ----
    const bucket = new aws.s3.Bucket("ArtifactBucket", {
      bucketPrefix: (variantId + "-" + stage + "-").slice(0, 37),
      forceDestroy: stage !== "production",
      tags: { ...tags, Role: "artifacts" },
    });
    new aws.s3.BucketPublicAccessBlock("ArtifactBucketPublicAccessBlock", {
      bucket: bucket.id,
      blockPublicAcls: true,
      blockPublicPolicy: true,
      ignorePublicAcls: true,
      restrictPublicBuckets: true,
    });
    new aws.s3.BucketServerSideEncryptionConfiguration("ArtifactBucketSse", {
      bucket: bucket.id,
      rules: [{ applyServerSideEncryptionByDefault: { sseAlgorithm: "AES256" } }],
    });

    const role = new aws.iam.Role("NitroHostRole", {
      ...roleScope,
      assumeRolePolicy: JSON.stringify({
        Version: "2012-10-17",
        Statement: [{ Effect: "Allow", Principal: { Service: "ec2.amazonaws.com" }, Action: "sts:AssumeRole" }],
      }),
      tags: hostTags,
    });
    const artifactRead = new aws.iam.RolePolicy("NitroHostArtifactReadPolicy", {
      role: role.id,
      policy: $jsonStringify({
        Version: "2012-10-17",
        Statement: [
          { Effect: "Allow", Action: ["s3:GetObject"], Resource: [$interpolate`${bucket.arn}/*`] },
          { Effect: "Allow", Action: ["s3:ListBucket"], Resource: [bucket.arn] },
        ],
      }),
    });
    const ssm = new aws.iam.RolePolicy("NitroHostSsmSessionPolicy", {
      role: role.id,
      policy: JSON.stringify({
        Version: "2012-10-17",
        Statement: [{
          Effect: "Allow",
          Action: [
            "ssm:DescribeAssociation", "ssm:DescribeDocument", "ssm:GetDocument",
            "ssm:ListAssociations", "ssm:ListInstanceAssociations",
            "ssm:UpdateAssociationStatus", "ssm:UpdateInstanceAssociationStatus",
            "ssm:UpdateInstanceInformation",
            "ssmmessages:CreateControlChannel", "ssmmessages:CreateDataChannel",
            "ssmmessages:OpenControlChannel", "ssmmessages:OpenDataChannel",
            "ec2messages:AcknowledgeMessage", "ec2messages:DeleteMessage",
            "ec2messages:FailMessage", "ec2messages:GetEndpoint",
            "ec2messages:GetMessages", "ec2messages:SendReply",
          ],
          Resource: "*",
        }],
      }),
    });
    const profile = new aws.iam.InstanceProfile("NitroHostInstanceProfile", {
      role: role.name,
      ...(roleScope.path ? { path: roleScope.path } : {}),
      tags: hostTags,
    });

    // ---- 2. AWS VPC & Zero-Public-Ingress Security Groups ----
    const vpc = new aws.ec2.Vpc("NitroVpc", {
      cidrBlock: "10.42.0.0/16",
      enableDnsHostnames: true,
      enableDnsSupport: true,
      tags: { ...tags, Name: `${variantId}-${stage}-vpc` },
    });
    const igw = new aws.ec2.InternetGateway("NitroIgw", {
      vpcId: vpc.id,
      tags: { ...tags, Name: `${variantId}-${stage}-igw` },
    });
    const subnetCidr = "10.42.1.0/24";
    const existingSubnets = aws.ec2.getSubnetsOutput({
      filters: [
        { name: "vpc-id", values: [vpc.id] },
        { name: "cidr-block", values: [subnetCidr] },
      ],
    });
    const availabilityZone = existingSubnets.ids.apply(async ([id]) => {
      if (!id) return defaultZone;
      const existing = await aws.ec2.getSubnet({ id });
      return selectNitroAvailabilityZone(instanceType, offeredZones, existing.availabilityZone);
    });
    // Release the CIDR when this subnet is replaced, even in production.
    const subnet = new aws.ec2.Subnet("NitroPublicSubnet", {
      vpcId: vpc.id,
      cidrBlock: subnetCidr,
      availabilityZone,
      mapPublicIpOnLaunch: true,
      tags: { ...tags, Name: `${variantId}-${stage}-public-a` },
    }, { deleteBeforeReplace: true, retainOnDelete: false });
    const routes = new aws.ec2.RouteTable("NitroPublicRouteTable", {
      vpcId: vpc.id,
      routes: [{ cidrBlock: "0.0.0.0/0", gatewayId: igw.id }],
      tags: { ...tags, Name: `${variantId}-${stage}-public-rt` },
    });
    const route = new aws.ec2.RouteTableAssociation("NitroPublicRouteAssoc", {
      subnetId: subnet.id,
      routeTableId: routes.id,
    });

    // Security group for the VPC-attached NitroProverProxy Lambda (egress only to VPC CIDR)
    const proxySg = new aws.ec2.SecurityGroup("NitroProxySg", {
      vpcId: vpc.id,
      description: `${variantId} VPC streaming proxy Lambda (${stage})`,
      egress: [{
        description: "Private VPC HTTP to Nitro parent",
        protocol: "tcp",
        fromPort: parentPort,
        toPort: parentPort,
        cidrBlocks: ["10.42.0.0/16"],
      }],
      tags: { ...tags, Name: `${variantId}-${stage}-proxy-sg` },
    });

    const hostIngress: aws.types.input.ec2.SecurityGroupIngress[] = [
      {
        description: "Nitro parent API from VPC streaming proxy Lambda only",
        protocol: "tcp",
        fromPort: parentPort,
        toPort: parentPort,
        securityGroups: [proxySg.id],
      },
      ...(allowedCidr ? [{
        description: "Optional direct caller access for local debugging",
        protocol: "tcp",
        fromPort: parentPort,
        toPort: parentPort,
        cidrBlocks: [allowedCidr],
      }] : []),
    ];

    const firewall = new aws.ec2.SecurityGroup("NitroHostSg", {
      vpcId: vpc.id,
      description: `${variantId} Nitro parent (${stage})`,
      ingress: hostIngress,
      egress: [{
        description: "Outbound IPv4 traffic (HTTPS upstream feeds, DNS, AWS SSM/S3, AL2023 repos)",
        protocol: "-1",
        fromPort: 0,
        toPort: 0,
        cidrBlocks: ["0.0.0.0/0"],
      }],
      tags: { ...tags, Name: `${variantId}-${stage}-nitro-sg` },
    });

    // ---- 3. AWS Nitro EC2 Host ----
    const ami = aws.ssm.getParameterOutput({
      name: "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64",
    });
    const bootstrap = readFileSync(join(rootDir, "packages/tee/build/bootstrap-host.sh"), "utf8");
    const launch = hostPolicy.market === "spot" ? new aws.ec2.LaunchTemplate("NitroSpotLaunch", {
      instanceMarketOptions: { marketType: "spot", spotOptions: { spotInstanceType: "persistent", instanceInterruptionBehavior: "stop" } },
      tagSpecifications: [{ resourceType: "spot-instances-request", tags: hostTags }],
      tags: hostTags,
    }) : undefined;
    const host = new aws.ec2.Instance("NitroHost", {
      ami: ami.value,
      instanceType,
      subnetId: subnet.id,
      vpcSecurityGroupIds: [firewall.id],
      iamInstanceProfile: profile.name,
      associatePublicIpAddress: true,
      ...(launch ? { launchTemplate: { id: launch.id, version: launch.latestVersion.apply(String) } } : {}),
      enclaveOptions: { enabled: true },
      metadataOptions: { httpEndpoint: "enabled", httpTokens: "required" },
      volumeTags: tags,
      rootBlockDevice: { volumeType: "gp3", volumeSize: 30, encrypted: true, deleteOnTermination: true },
      userData: $interpolate`#!/usr/bin/env bash
NANOFETCH_ARTIFACT_BUCKET=${bucket.bucket}
NANOFETCH_PARENT_PORT=${parentPort}
NANOFETCH_ENCLAVE_CPUS=${enclaveCpus}
NANOFETCH_ENCLAVE_MEMORY_MIB=${enclaveMemoryMib}
${bootstrap}`,
      userDataReplaceOnChange: true,
      tags: { ...hostTags, Name: `${variantId}-${stage}-nitro` },
    }, {
      dependsOn: [route, artifactRead, ssm],
      replaceOnChanges: ["launchTemplate"],
    });

    // ---- 4. AWS VPC Streaming Prover Proxy Lambda (replaces CF Tunnel & EIP) ----
    const proverProxy = new sst.aws.Function("NitroProverProxy", {
      transform: { role: roleScope },
      handler: "packages/tee/proxy/handler.handler",
      streaming: true,
      runtime: "nodejs24.x",
      memory: "256 MB",
      timeout: "10 minutes",
      vpc: {
        securityGroups: [proxySg.id],
        privateSubnets: [subnet.id],
      },
      environment: {
        NANOFETCH_PROVER_PRIVATE_IP: host.privateIp,
        NANOFETCH_PARENT_PORT: String(parentPort),
        NANOFETCH_PROVER_TOKEN: proverToken.value,
      },
    });

    // A regional REST API invokes the VPC function through Lambda's streaming API.
    const proxyApiBody = $jsonStringify({
      openapi: "3.0.1",
      info: { title: `${variantId}-${stage}-prover`, version: "1" },
      paths: Object.fromEntries([["/health", "get"], ["/observe", "post"]].map(([path, method]) => [
        path!, {
          [method!]: {
            responses: { "200": { description: "Prover response" } },
            "x-amazon-apigateway-integration": {
              type: "aws_proxy", httpMethod: "POST",
              uri: proverProxy.nodes.function.responseStreamingInvokeArn,
              responseTransferMode: "STREAM", timeoutInMillis: 600000,
            },
          },
        },
      ])),
    });
    const proxyApi = new aws.apigateway.RestApi("NitroProxyApi", {
      body: proxyApiBody, endpointConfiguration: { types: "REGIONAL" }, tags,
    });
    const proxyPermission = new aws.lambda.Permission("NitroProxyApiInvoke", {
      action: "lambda:InvokeFunction", function: proverProxy.name,
      principal: "apigateway.amazonaws.com", sourceArn: $interpolate`${proxyApi.executionArn}/*/*/*`,
    });
    const proxyDeployment = new aws.apigateway.Deployment("NitroProxyDeployment", {
      restApi: proxyApi.id, triggers: { specification: proxyApiBody },
    }, { dependsOn: [proxyPermission] });
    const proxyStage = new aws.apigateway.Stage("NitroProxyStage", {
      restApi: proxyApi.id, deployment: proxyDeployment.id, stageName: "api", tags,
    });

    // ---- 5. AWS On-Demand Fleet Controller Lambda ----
    const fleetControl = fleetEnabled ? new sst.aws.Function("NitroFleetControl", {
      transform: { role: roleScope },
      handler: "packages/tee/fleet/control.handler",
      runtime: "nodejs24.x",
      timeout: "15 seconds",
      url: { authorization: "none", cors: false },
      environment: {
        NANOFETCH_INSTANCE_ID: host.id,
        NANOFETCH_FLEET_CONTROL_TOKEN: fleetControlToken.value,
      },
      permissions: [
        { actions: ["ec2:DescribeInstances"], resources: ["*"], conditions: [{ test: "StringEquals", variable: "aws:RequestedRegion", values: [region] }] },
        { actions: ["ec2:StartInstances", "ec2:StopInstances"], resources: [host.arn] },
      ],
    }) : undefined;

    // ---- 6. AWS Stateless Native proof Verifier Lambda (Independent of EC2) ----
    let verifierLambda: sst.aws.Function | undefined;
    if (verifierMode === "aws-lambda") {
      const proofReleaseDir = resolve(
        rootDir,
        process.env["NANOFETCH_PROOF_RELEASE"]?.trim() || cfg.trust.proofRelease.localDir || "packages/circuits/target/release",
      );
      const requiredVerifierFiles = ["nitro-proof", "observation.vk", "manifest.json"];
      const missingFiles = requiredVerifierFiles.filter((file) => !existsSync(join(proofReleaseDir, file)));
      if (missingFiles.length > 0 && !$dev && $cli.command !== "remove" && !serviceOnly) {
        throw new Error(
          `Missing proof release artifacts in ${proofReleaseDir}: ${missingFiles.join(", ")}. Run 'pnpm nf proof fetch' first.`,
        );
      }
      const copyFiles = missingFiles.length === 0
        ? [
            ...requiredVerifierFiles.map((file) => ({
              from: relative(rootDir, join(proofReleaseDir, file)),
              to: `proof/${file}`,
            })),
            {
              from: relative(rootDir, resolve(rootDir, cfg.trust.measurementsPath)),
              to: "measurements.json",
            },
          ]
        : [];
      verifierLambda = new sst.aws.Function("NitroProofVerifier", {
        transform: { role: roleScope },
        handler: "packages/tee/verifier-lambda/handler.handler",
        runtime: "nodejs24.x",
        architecture: "x86_64",
        memory: "1769 MB",
        timeout: "30 seconds",
        url: { authorization: "none", cors: false },
        copyFiles,
        environment: {
          NANOFETCH_VERIFIER_TOKEN: verifierToken.value,
          NANOFETCH_VK_SHA256: vkPin,
          NANOFETCH_MANIFEST_SHA256: manifestPin,
          NANOFETCH_CA_WINDOWS:JSON.stringify(cfg.trust.ca.windows),
          TRUSTED_CA_HASHES: caHashes,
          NANOFETCH_PROOF_MAX_AGE_MS: String(proofMaxAgeMs),
        },
      });
    }

    const verifierUrl = verifierLambda
      ? verifierLambda.url
      : (process.env["NANOFETCH_VERIFIER_URL"]?.trim() || cfg.aws.verifier.externalUrl || "");

    const awsOutputs = {
      stage,
      tier,
      region,
      variantId,
      instanceId: host.id,
      instancePrivateIp: host.privateIp,
      proverProxyUrl: proxyStage.invokeUrl,
      ...(fleetControl ? { fleetControlUrl: fleetControl.url } : {}),
      verifierUrl,
      artifactBucket: bucket.bucket,
      roleName: role.name,
      instanceProfileName: profile.name,
    };

    return { outputs: { ...awsOutputs, collectorUrl: proxyStage.invokeUrl }, bindings: {
      NANOFETCH_FLEET_CONTROL_URL: fleetControl ? fleetControl.url : "",
      NANOFETCH_FLEET_IDLE_SECONDS: String(process.env["NANOFETCH_FLEET_IDLE_SECONDS"]?.trim() === "0"
        ? 0 : positiveInt("NANOFETCH_FLEET_IDLE_SECONDS", hostPolicy.idleSeconds)),
      NANOFETCH_VERIFIER_URL: verifierUrl,
      NANOFETCH_VK_SHA256: vkPin,
      NANOFETCH_MANIFEST_SHA256: manifestPin,
      NANOFETCH_CA_WINDOWS: JSON.stringify(cfg.trust.ca.windows),
      TRUSTED_CA_HASHES: caHashes,
    } };
    }

    if (tier === "prover-only") {
      return awsOutputs;
    }

    // ---- 7. Cloudflare gateway and web app ----
    const db = new sst.cloudflare.D1("ServiceDb");
    const evidenceBucket = new sst.cloudflare.Bucket("EvidenceBucket");
    const previewCache = new sst.cloudflare.Kv("PreviewCache");

    const mppSecretKey = new sst.Secret("MppSecretKey");
    const authSecret = new sst.Secret("AuthSecret");
    const authResendKey = new sst.Secret("AuthResendKey", "unset");
    const adminApiToken = new sst.Secret("AdminApiToken", "unset");

    const { gatewayDomain } = await import("./scripts/nf/gateway-domain.ts");
    const { binding, origin, sender } = gatewayDomain(stage, cfg, process.env);
    const adminEmails = process.env["ADMIN_EMAILS"]?.trim() || cfg.gateway.admin.emails.join(",");

    const cloudflareEmail = cfg.gateway.admin.emailDelivery === "cloudflare";
    let emailSetup: command.local.Command | undefined;
    if (cloudflareEmail && sender) {
      if (!/^[^\s<>@]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(sender)) {
        throw new Error("Cloudflare Email Sending requires a plain sender address in AUTH_EMAIL_FROM or gateway.admin.emailFrom.");
      }
    }
    // An isolated stage can use an existing sender, but must never alter shared DNS.
    if (!cfg.deployment && cloudflareEmail && sender) {
      // A service-only deploy targets GatewayApp and can skip AdminEmailDomain.
      if ($cli.command === "deploy" && sender.toLowerCase().endsWith("@nanofetch.dev")) {
        const { execFileSync } = await import("node:child_process");
        execFileSync("bash", ["scripts/nf/ensure-email-domain.sh"], {
          cwd: rootDir, env: { ...process.env, SENDER_DOMAIN: "nanofetch.dev" },
        });
      }
      emailSetup = new command.local.Command("AdminEmailDomain", {
        create: 'bash scripts/nf/ensure-email-domain.sh',
        dir: rootDir,
        environment: { SENDER_DOMAIN: sender.split("@")[1]! },
        triggers: [sender.split("@")[1]],
      });
    }

    const webDistDir = join(rootDir, "packages/service/dist/public");
    const hasWebDist = existsSync(join(webDistDir, "index.html"));

    const corsEnv = process.env["CORS_ORIGINS"]?.trim();
    const gateway = awsOutputs.collectorUrl.apply(url => gatewayConfig(cfg, {
      collectorUrl: cfg.gateway.collectorUrl || url,
      recipient: process.env["MPP_RECIPIENT"]?.trim() || cfg.gateway.payments.recipient || "",
      realm: process.env["MPP_REALM"]?.trim() || cfg.gateway.payments.realm || variantId,
      facilitatorUrl: process.env["X402_FACILITATOR_URL"]?.trim() || cfg.gateway.payments.facilitatorUrl,
      rpcUrl: process.env["PAYMENT_RPC_URL"]?.trim() || cfg.gateway.payments.rpcUrl || "",
      corsOrigins: corsEnv ? corsEnv.split(",").map(value => value.trim()).filter(Boolean) : cfg.gateway.corsOrigins,
    }));

    const appWorker = new sst.cloudflare.Worker("GatewayApp", {
      handler: "packages/service/src/cloudflare/worker.ts",
      url: true,
      ...(binding ? { domain: binding } : {}),
      compatibility: {
        date: cfg.cloudflare.compatibilityDate,
        flags: ["nodejs_compat", "fetch_redirect_error"],
      },
      build: {
        esbuild: {
          mainFields: ["browser", "module", "main"],
          external: ["@modelcontextprotocol/sdk/types.js"],
        },
      },
      ...(hasWebDist
        ? {
            assets: {
              directory: "packages/service/dist/public",
              notFoundHandling: "none",
              runWorkerFirst: ["/api/*"],
            },
          }
        : {}),
      link: [
        ...(cfg.deployment ? [] : [verifierToken, fleetControlToken]),
        authSecret,
        authResendKey,
        adminApiToken,
      ],
      migrations: [{ tag: "pool-coordinator", newSqliteClasses: ["PoolCoordinator"] }],
      transform: {
        worker: (args: WorkersScriptArgs) => {
          args.bindings = $resolve(args.bindings ?? []).apply((bindings) => [
            // SST makes environment values plain text unless we mark the secret bindings here.
            ...bindings.map(binding =>
              binding.name === "NANOFETCH_COLLECTOR_TOKEN" || binding.name === "NANOFETCH_FLEET_TOKEN" || binding.name === "MPP_SECRET_KEY"
                ? { ...binding, type: "secret_text" }
                : binding),
            ...(cfg.deployment?.publisher ? [{
              name: "NANOFETCH_PUBLISHER", type: "service", service: cfg.deployment.publisher,
            }] : []),
            { name: "SERVICE_DB", type: "d1", databaseId: db.databaseId },
            { name: "EVIDENCE_BUCKET", type: "r2_bucket", bucketName: evidenceBucket.name },
            { name: "PREVIEW_CACHE", type: "kv_namespace", namespaceId: previewCache.namespaceId },
            ...(cloudflareEmail && sender ? [{
              name: "ADMIN_EMAIL", type: "send_email", allowedSenderAddresses: [sender],
              ...(adminEmails.trim() ? { allowedDestinationAddresses: adminEmails.split(",").map(s => s.trim().toLowerCase()).filter(Boolean) } : {}),
            }] : []),
            { name: "NANOFETCH_GATEWAY_CONFIG", type: "json", json: $jsonStringify(gateway) },
            { name: "POOL_COORDINATOR", type: "durable_object_namespace", className: "PoolCoordinator" },
          ]);
        },
      },
      environment: {
        NANOFETCH_COLLECTOR_TOKEN: proverToken.value,
        MPP_SECRET_KEY: mppSecretKey.value,
        ...pool.bindings,
        ADMIN_EMAILS: adminEmails,
        AUTH_EMAIL_FROM: sender,
        AUTH_URL: origin,
        CONSUMER_CONTRACT_ADDRESS: process.env["CONSUMER_CONTRACT_ADDRESS"] ?? cfg.gateway.contracts?.consumerAddress ?? "",
        CONSUMER_CHAIN_ID: process.env["CONSUMER_CHAIN_ID"] ?? String(cfg.gateway.contracts?.chainId ?? 84532),
      },
    }, { dependsOn: emailSetup ? [emailSetup] : [] });

    new cloudflare.WorkersCronTrigger("GatewayCronTrigger", {
      accountId: appWorker.nodes.worker.accountId,
      scriptName: appWorker.nodes.worker.scriptName,
      schedules: [{ cron: "* * * * *" }],
    });

    return {
      ...awsOutputs,
      appUrl: origin || appWorker.url,
      workerUrl: origin || appWorker.url,
      d1Id: db.databaseId,
      r2Bucket: evidenceBucket.name,
    };
  },
});
