import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { NanoFetchConfig } from "../scripts/nf/config.ts";
import { verifyRelease } from "../scripts/nf/release.ts";

export async function nitroPool(cfg: NanoFetchConfig, collectorToken: sst.Secret,
  fleetToken: sst.Secret, master: sst.Secret, roleScope: { path?: string; permissionsBoundary?: string }) {
  const release = await verifyRelease(cfg);
  const { deployment, manifestDigest, files } = release;
  const { collector, prover } = deployment;
  const stage = $app.stage;
  const project = cfg.variant.id;
  const tags = { Project: project, Stage: stage, ManagedBy: "sst" };
  const machine = await aws.ec2.getInstanceType({ instanceType: cfg.aws.instanceType });
  if (machine.nitroEnclavesSupport !== "supported" || !machine.supportedArchitectures.includes(collector.architecture) ||
      cfg.aws.enclaveCpus % machine.defaultThreadsPerCore || cfg.aws.enclaveCpus >= machine.defaultVcpus ||
      cfg.aws.enclaveMemoryMib > machine.memorySize - 1024) {
    throw new Error("EC2 does not support the configured enclave reservation.");
  }
  const secrets = $util.all([master.value, collectorToken.value, fleetToken.value]).apply(values => {
    if (values.some(value => !/^[0-9a-f]{64}$/.test(value)) || new Set(values).size !== 3) {
      throw new Error("Use three distinct 32-byte stage secrets.");
    }
    return values;
  });
  const derive = (label: string) => secrets.apply(([secret]) =>
    createHmac("sha256", secret).update(`${project}/${stage}/${label}`).digest("hex"));
  const ticket = derive("ticket");
  const proverToken = derive("prover");
  const bucket = new aws.s3.Bucket("ReleaseBucket", { forceDestroy: true, tags });
  new aws.s3.BucketPublicAccessBlock("ReleasePrivate", {
    bucket: bucket.id, blockPublicAcls: true, ignorePublicAcls: true, blockPublicPolicy: true, restrictPublicBuckets: true,
  });
  const vpc = new aws.ec2.Vpc("CollectorVpc", { cidrBlock: "10.42.0.0/16", enableDnsHostnames: true, tags });
  const gateway = new aws.ec2.InternetGateway("Egress", { vpcId: vpc.id, tags });
  const zones = await Promise.all([cfg.aws.instanceType, prover.instanceType].map(async type =>
    (await aws.ec2.getInstanceTypeOfferings({
      locationType: "availability-zone", filters: [{ name: "instance-type", values: [type] }],
    })).locations));
  const zone = zones[0]!.sort().find(z => zones[1]!.includes(z));
  if (!zone) throw new Error("No common collector and prover availability zone.");
  const subnet = new aws.ec2.Subnet("Hosts", {
    vpcId: vpc.id, cidrBlock: "10.42.1.0/24", availabilityZone: zone, tags,
  });
  const routes = new aws.ec2.RouteTable("Outbound", {
    vpcId: vpc.id, routes: [{ cidrBlock: "0.0.0.0/0", gatewayId: gateway.id }], tags,
  });
  const route = new aws.ec2.RouteTableAssociation("HostRoute", { subnetId: subnet.id, routeTableId: routes.id });
  // Reserve the host subnet for the two fixed addresses. Lambda ENIs need no internet route.
  const proxySubnet = new aws.ec2.Subnet("ProxySubnet", {
    vpcId: vpc.id, cidrBlock: "10.42.2.0/24", availabilityZone: zone, tags,
  });
  const proxyGroup = new aws.ec2.SecurityGroup("ProxyOnly", {
    vpcId: vpc.id, tags, egress: [
      { protocol: "tcp", fromPort: 8080, toPort: 8081, cidrBlocks: ["10.42.1.0/24"] },
    ],
  });
  function host(name: "Collector" | "Prover", port: number, token: $util.Output<string>, names: string[]) {
    const sg = new aws.ec2.SecurityGroup(name + "Firewall", {
      vpcId: vpc.id, tags,
      ingress: [{ protocol: "tcp", fromPort: port, toPort: port, securityGroups: [proxyGroup.id] }],
      egress: [{ protocol: "tcp", fromPort: 443, toPort: 443, cidrBlocks: ["0.0.0.0/0"] }],
    });
    const parameter = new aws.ssm.Parameter(name + "Credential", {
      type: "SecureString", value: token, tags,
    });
    const role = new aws.iam.Role(name + "Role", {
      ...roleScope, tags, assumeRolePolicy: JSON.stringify({ Version: "2012-10-17", Statement: [
        { Effect: "Allow", Action: "sts:AssumeRole", Principal: { Service: "ec2.amazonaws.com" } },
      ] }),
    });
    const prefix = name + "/" + manifestDigest;
    const access = new aws.iam.RolePolicy(name + "Access", {
      role: role.id, policy: $jsonStringify({ Version: "2012-10-17", Statement: [
        { Effect: "Allow", Action: "s3:GetObject", Resource: $interpolate`${bucket.arn}/${prefix}/*` },
        { Effect: "Allow", Action: "ssm:GetParameter", Resource: parameter.arn },
      ] }),
    });
    const profile = new aws.iam.InstanceProfile(name + "Profile", { role: role.name, tags });
    const checks: string[] = [];
    const objects = names.map((file, index) => {
      const data = files.get(file);
      checks.push((data?.sha256 ?? manifestDigest.slice(2)) + "  " + file);
      return new aws.s3.BucketObjectv2(name + "File" + index, {
        bucket: bucket.id, key: prefix + "/" + file,
        ...(data ? { source: $asset(data.path), sourceHash: data.sha256 } : { content: release.canonical.toString() }),
      });
    });
    const script = readFileSync(join($cli.paths.root, "packages/tee/deploy/host.sh"), "utf8");
    const userData = $interpolate`#!/bin/bash
set -euo pipefail
export AWS_DEFAULT_REGION=${aws.getRegionOutput().name}
role=${name}
${name === "Prover" ? "runner=" + prover.runner : ""}
source_uri=s3://${bucket.bucket}/${prefix}
parameter=${parameter.name}
# Credential version ${parameter.version}
cpus=${cfg.aws.enclaveCpus}
memory=${cfg.aws.enclaveMemoryMib}
manifest=${manifestDigest}
checks='${checks.join("\n")}'
${script}`;
    return { sg, role, profile, userData, dependsOn: [route, access, ...objects] };
  }

  const parent = host("Collector", 8080, collectorToken.value, ["collector.eif", "nanofetch-parent"]);
  const runner = host("Prover", 8081, proverToken, ["manifest.json", "nitro-prover", "registration.r1cs",
    files.has("registration.pk.raw") ? "registration.pk.raw" : "registration.pk", "registration.vk", "compact.key"]);
  const ami = (arch: string) => aws.ssm.getParameterOutput({
    name: "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-" + arch,
  }).value;
  const metadataOptions = { httpEndpoint: "enabled", httpTokens: "required", httpPutResponseHopLimit: 1 };
  const spot = cfg.aws.fleet.market !== "on-demand" ? new aws.ec2.LaunchTemplate("CollectorSpot", {
    instanceMarketOptions: {
      marketType: "spot", spotOptions: { spotInstanceType: "persistent", instanceInterruptionBehavior: "stop" },
    },
    tagSpecifications: [{ resourceType: "spot-instances-request", tags: { ...tags, Role: "collector" } }],
    tags,
  }) : undefined;
  const instance = new aws.ec2.Instance("Collector", {
    ...(spot ? { launchTemplate: { id: spot.id, version: spot.latestVersion.apply(String) } } : {}),
    ami: ami(collector.architecture), instanceType: cfg.aws.instanceType, subnetId: subnet.id,
    vpcSecurityGroupIds: [parent.sg.id], iamInstanceProfile: parent.profile.name,
    associatePublicIpAddress: true, privateIp: "10.42.1.10", enclaveOptions: { enabled: true }, metadataOptions,
    rootBlockDevice: { volumeSize: 16, volumeType: "gp3", encrypted: true, deleteOnTermination: true },
    userData: parent.userData, userDataReplaceOnChange: true, tags: { ...tags, Role: "collector" }, volumeTags: tags,
  }, { dependsOn: parent.dependsOn, deleteBeforeReplace: true, replaceOnChanges: ["launchTemplate"] });
  const template = new aws.ec2.LaunchTemplate("TemporaryProver", {
    imageId: prover.runner === "gnark-icicle" ? aws.ssm.getParameterOutput({
      name: "/aws/service/deeplearning/ami/x86_64/base-oss-nvidia-driver-gpu-amazon-linux-2023/latest/ami-id",
    }).value : ami("x86_64"),
    instanceType: prover.instanceType, metadataOptions, tags,
    iamInstanceProfile: { name: runner.profile.name }, instanceInitiatedShutdownBehavior: "terminate",
    networkInterfaces: [{ deviceIndex: 0, subnetId: subnet.id, securityGroups: [runner.sg.id],
      privateIpAddress: "10.42.1.20", associatePublicIpAddress: "true", deleteOnTermination: "true" }],
    blockDeviceMappings: [{ deviceName: "/dev/xvda", ebs: { encrypted: "true", volumeSize: 100,
      volumeType: "gp3", deleteOnTermination: "true" } }],
    userData: runner.userData.apply(data => Buffer.from(data).toString("base64")),
  }, { dependsOn: runner.dependsOn });
  const common = { TICKET_SECRET: ticket, MANIFEST_DIGEST: manifestDigest };
  const proxy = new sst.aws.Function("CollectorProxy", {
    handler: "packages/tee/proxy/v1.handler", runtime: "nodejs24.x", timeout: "28 seconds", memory: "256 MB",
    transform: { role: roleScope }, vpc: { securityGroups: [proxyGroup.id], privateSubnets: [proxySubnet.id] },
    environment: { ...common, COLLECTOR_TOKEN: collectorToken.value, COLLECTOR_IP: instance.privateIp, PROVER_TOKEN: proverToken },
  });
  const body = $jsonStringify({
    openapi: "3.0.1", info: { title: project + "-" + stage, version: "1" },
    paths: Object.fromEntries(["/health", "/observe", "/prover/health", "/prover/prove"].map(path => [path, {
      [path.endsWith("health") ? "get" : "post"]: {
        responses: { "200": { description: "Private host response" } },
        "x-amazon-apigateway-integration": { type: "aws_proxy", httpMethod: "POST", uri: proxy.nodes.function.invokeArn },
      },
    }])),
  });
  const api = new aws.apigateway.RestApi("CollectorApi", { body, endpointConfiguration: { types: "REGIONAL" }, tags });
  const invoke = new aws.lambda.Permission("InvokeProxy", {
    action: "lambda:InvokeFunction", function: proxy.name, principal: "apigateway.amazonaws.com",
    sourceArn: $interpolate`${api.executionArn}/*/*/*`,
  });
  const version = new aws.apigateway.Deployment("CollectorVersion", {
    restApi: api.id, triggers: { specification: body },
  }, { dependsOn: [invoke] });
  const apiStage = new aws.apigateway.Stage("CollectorStage", {
    restApi: api.id, deployment: version.id, stageName: "api", tags,
  });
  const fleet = new sst.aws.Function("ProverFleet", {
    handler: "packages/tee/fleet/v1.handler", runtime: "nodejs24.x", timeout: "15 seconds", url: true,
    transform: { role: roleScope },
    environment: { ...common, FLEET_TOKEN: fleetToken.value, STAGE: stage, PROJECT: project,
      LAUNCH_TEMPLATE_ID: template.id, LAUNCH_TEMPLATE_VERSION: template.latestVersion.apply(String), SUBNET_ID: subnet.id },
    permissions: [
      { actions: ["ec2:DescribeInstances"], resources: ["*"] },
      { actions: ["iam:PassRole"], resources: [runner.role.arn] },
      { actions: ["ec2:RunInstances"], resources: [template.arn] },
      { actions: ["ec2:RunInstances"], resources: ["*"], conditions: [{ test: "ArnEquals", variable: "ec2:LaunchTemplate", values: [template.arn] }] },
      { actions: ["ec2:CreateTags"], resources: ["*"], conditions: [{ test: "StringEquals", variable: "ec2:CreateAction", values: ["RunInstances"] }] },
      { actions: ["ec2:TerminateInstances"], resources: ["*"], conditions: Object.entries({ Project: project, Stage: stage, Role: "temporary-prover" }).map(([tag, value]) => ({
        test: "StringEquals", variable: "ec2:ResourceTag/" + tag, values: [value],
      })) },
    ],
  });
  const sweep = new aws.cloudwatch.EventRule("SweepProvers", { scheduleExpression: "rate(1 minute)", tags });
  new aws.lambda.Permission("InvokeSweep", { action: "lambda:InvokeFunction", function: fleet.name,
    principal: "events.amazonaws.com", sourceArn: sweep.arn });
  new aws.cloudwatch.EventTarget("SweepTarget", { rule: sweep.name, arn: fleet.arn });

  // Use ASCII chunks below the 5 KB limit per Worker environment variable.
  const parts = Buffer.from(JSON.stringify(release.verifier)).toString("base64").match(/.{1,4096}/g)!;
  if (parts.length > 24) throw new Error("Verifier settings exceed the Worker binding budget.");
  return {
    outputs: { stage, variantId: project, manifestDigest, instanceId: instance.id, collectorUrl: apiStage.invokeUrl,
      artifactBucket: bucket.bucket, roleName: parent.role.name, instanceProfileName: parent.profile.name },
    bindings: {
      ...(deployment.autoRegister.length ? { NANOFETCH_REGISTRIES: JSON.stringify(deployment.autoRegister) } : {}),
      NANOFETCH_VERIFIER_PARTS: String(parts.length),
      ...Object.fromEntries(parts.map((part, i) => ["NANOFETCH_VERIFIER_PART_" + i, part])),
      NANOFETCH_FLEET_TOKEN: fleetToken.value,
      NANOFETCH_POOL_CONFIG: $jsonStringify({
        manifestDigest, deploymentId: release.deploymentId, releaseTag: release.releaseTag, caHash: release.caHash,
        ttlSeconds: collector.sessionTtlSeconds, renewBeforeSeconds: deployment.renewBeforeSeconds,
        market: prover.market, onDemandFallback: prover.onDemandFallback, fleetUrl: fleet.url, sharingGroup: deployment.name,
      }),
    },
  };
}
