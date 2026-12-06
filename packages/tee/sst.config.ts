/// <reference path="./.sst/platform/config.d.ts" />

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
    return {
      name: "nanofetch",
      home: "aws",
      providers: { aws: { version: "7.20.0" } },
      removal: input?.stage === "production" ? "retain" : "remove",
    };
  },
  async run() {
    const { readFileSync } = await import("node:fs");
    const { isIPv4 } = await import("node:net");
    const { join } = await import("node:path");
    const stage = $app.stage;
    const tags = { Project: "nanofetch", Stage: stage, ManagedBy: "sst" };
    const hostTags = { ...tags, Role: "nitro-prover" };
    const region = aws.getRegionOutput().name;
    const parentPort = positiveInt("NANOFETCH_PARENT_PORT", 8080, 65535);
    const enclaveCpus = positiveInt("NANOFETCH_ENCLAVE_CPUS", 2);
    const enclaveMemoryMib = positiveInt("NANOFETCH_ENCLAVE_MEMORY_MIB", 2048);
    const tunnelSecretArn = process.env["NANOFETCH_TUNNEL_SECRET_ARN"]?.trim();
    if (tunnelSecretArn && !/^arn:aws(?:-[a-z]+)?:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9/_+=.@-]+$/.test(tunnelSecretArn)) {
      throw new Error("NANOFETCH_TUNNEL_SECRET_ARN must identify a specific Secrets Manager secret.");
    }

    const cidr = process.env["NANOFETCH_ALLOWED_CIDR"]?.trim() ?? "";
    const [ip = "", prefix] = cidr.split("/");
    const bits = Number(prefix);
    if (!isIPv4(ip) || !Number.isInteger(bits) || bits < 1 || bits > 32 || cidr !== `${ip}/${bits}`) {
      throw new Error("Set NANOFETCH_ALLOWED_CIDR to a canonical IPv4 CIDR such as 203.0.113.10/32");
    }
    const address = ip.split(".").reduce((n, octet) => n * 256 + Number(octet), 0);
    if (address % 2 ** (32 - bits) !== 0) {
      throw new Error("NANOFETCH_ALLOWED_CIDR must use the network address");
    }

    const bucket = new aws.s3.Bucket("ArtifactBucket", {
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
          ...(tunnelSecretArn ? [{ Effect: "Allow", Action: ["secretsmanager:GetSecretValue"], Resource: [tunnelSecretArn] }] : []),
        ],
      }),
    });
    const ssm = new aws.iam.RolePolicy("NitroHostSsmSessionPolicy", {
      role: role.id,
      // Allow SSM commands and sessions without granting Parameter Store access.
      policy: JSON.stringify({
        Version: "2012-10-17",
        Statement: [{
          Effect: "Allow",
          Action: [
            "ssm:DescribeAssociation",
            "ssm:DescribeDocument",
            "ssm:GetDocument",
            "ssm:ListAssociations",
            "ssm:ListInstanceAssociations",
            "ssm:UpdateAssociationStatus",
            "ssm:UpdateInstanceAssociationStatus",
            "ssm:UpdateInstanceInformation",
            "ssmmessages:CreateControlChannel",
            "ssmmessages:CreateDataChannel",
            "ssmmessages:OpenControlChannel",
            "ssmmessages:OpenDataChannel",
            "ec2messages:AcknowledgeMessage",
            "ec2messages:DeleteMessage",
            "ec2messages:FailMessage",
            "ec2messages:GetEndpoint",
            "ec2messages:GetMessages",
            "ec2messages:SendReply",
          ],
          Resource: "*",
        }],
      }),
    });
    const profile = new aws.iam.InstanceProfile("NitroHostInstanceProfile", {
      role: role.name,
      tags: hostTags,
    });

    // Use one public subnet and no NAT gateway for the disposable host.
    const vpc = new aws.ec2.Vpc("NitroVpc", {
      cidrBlock: "10.42.0.0/16",
      enableDnsHostnames: true,
      enableDnsSupport: true,
      tags: { ...tags, Name: `nanofetch-${stage}-vpc` },
    });
    const igw = new aws.ec2.InternetGateway("NitroIgw", {
      vpcId: vpc.id,
      tags: { ...tags, Name: `nanofetch-${stage}-igw` },
    });
    const subnet = new aws.ec2.Subnet("NitroPublicSubnet", {
      vpcId: vpc.id,
      cidrBlock: "10.42.1.0/24",
      mapPublicIpOnLaunch: true,
      tags: { ...tags, Name: `nanofetch-${stage}-public-a` },
    });
    const routes = new aws.ec2.RouteTable("NitroPublicRouteTable", {
      vpcId: vpc.id,
      routes: [{ cidrBlock: "0.0.0.0/0", gatewayId: igw.id }],
      tags: { ...tags, Name: `nanofetch-${stage}-public-rt` },
    });
    const route = new aws.ec2.RouteTableAssociation("NitroPublicRouteAssoc", {
      subnetId: subnet.id,
      routeTableId: routes.id,
    });
    const firewall = new aws.ec2.SecurityGroup("NitroHostSg", {
      vpcId: vpc.id,
      description: `NanoFetch Stage 1 Nitro parent API (${stage}) restricted to test caller`,
      ingress: [{
        description: "Parent job API (GET /health and POST /observe)",
        protocol: "tcp",
        fromPort: parentPort,
        toPort: parentPort,
        cidrBlocks: [cidr],
      }],
      egress: [{
        description: "Outbound IPv4 traffic (HTTPS upstream feeds, DNS, AWS SSM/S3, AL2023 repos)",
        protocol: "-1",
        fromPort: 0,
        toPort: 0,
        cidrBlocks: ["0.0.0.0/0"],
      }],
      tags: { ...tags, Name: `nanofetch-${stage}-nitro-sg` },
    });

    const ami = aws.ssm.getParameterOutput({
      name: "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64",
    });
    const bootstrap = readFileSync(join($cli.paths.root, "build/bootstrap-host.sh"), "utf8");
    const host = new aws.ec2.Instance("NitroHost", {
      ami: ami.value,
      instanceType: process.env["NANOFETCH_INSTANCE_TYPE"]?.trim() || "c6i.xlarge",
      subnetId: subnet.id,
      vpcSecurityGroupIds: [firewall.id],
      iamInstanceProfile: profile.name,
      associatePublicIpAddress: true,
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
      tags: { ...hostTags, Name: `nanofetch-${stage}-nitro` },
    }, { dependsOn: [route, artifactRead, ssm] });

    const fleetControl = process.env["NANOFETCH_FLEET_ENABLED"] === "1" ? new sst.aws.Function("NitroFleetControl", {
      handler: "fleet/control.handler",
      timeout: "15 seconds",
      url: { authorization: "none", cors: false },
      environment: {
        NANOFETCH_INSTANCE_ID: host.id,
        NANOFETCH_FLEET_CONTROL_TOKEN: new sst.Secret("FleetControlToken").value,
      },
      permissions: [
        { actions: ["ec2:DescribeInstances"], resources: ["*"], conditions: [{ test: "StringEquals", variable: "aws:RequestedRegion", values: [region] }] },
        { actions: ["ec2:StartInstances", "ec2:StopInstances"], resources: [host.arn] },
      ],
    }) : undefined;

    return {
      stage,
      region,
      instanceId: host.id,
      parentApiUrl: $interpolate`http://${host.publicIp}:${parentPort}`,
      ...(fleetControl ? { fleetControlUrl: fleetControl.url } : {}),
      artifactBucket: bucket.bucket,
      roleName: role.name,
      instanceProfileName: profile.name,
    };
  },
});
