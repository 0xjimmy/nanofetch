/// <reference path="./.sst/platform/config.d.ts" />

function getAllowedCidr(): string {
  const cidr = process.env["NANOFETCH_ALLOWED_CIDR"]?.trim();
  if (!cidr) {
    throw new Error(
      "NANOFETCH_ALLOWED_CIDR is required (e.g. 203.0.113.10/32) so the Nitro parent API is restricted to the test caller. Use scripts/e2e-up.sh to detect your /32 automatically.",
    );
  }
  const match =
    /^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\/([0-9]{1,2})$/.exec(
      cidr,
    );
  if (!match) {
    throw new Error(
      `Invalid NANOFETCH_ALLOWED_CIDR "${cidr}". Expected canonical IPv4 CIDR such as 203.0.113.10/32.`,
    );
  }
  const octets = [match[1]!, match[2]!, match[3]!, match[4]!].map((s) =>
    Number.parseInt(s, 10),
  );
  for (const octet of octets) {
    if (octet < 0 || octet > 255) {
      throw new Error(`Invalid IPv4 octet ${octet} in CIDR "${cidr}".`);
    }
  }
  const prefix = Number.parseInt(match[5]!, 10);
  if (prefix < 0 || prefix > 32) {
    throw new Error(`Invalid CIDR prefix /${prefix} in "${cidr}".`);
  }
  const ipInt =
    ((BigInt(octets[0]!) << 24n) |
      (BigInt(octets[1]!) << 16n) |
      (BigInt(octets[2]!) << 8n) |
      BigInt(octets[3]!)) &
    0xffffffffn;
  const mask =
    prefix === 0 ? 0n : (0xffffffffn << BigInt(32 - prefix)) & 0xffffffffn;
  const networkInt = ipInt & mask;
  const canonical = `${Number((networkInt >> 24n) & 0xffn)}.${Number((networkInt >> 16n) & 0xffn)}.${Number((networkInt >> 8n) & 0xffn)}.${Number(networkInt & 0xffn)}/${prefix}`;
  if (canonical !== cidr) {
    throw new Error(
      `Non-canonical CIDR "${cidr}" (canonical network is "${canonical}").`,
    );
  }
  if (prefix === 0 && process.env["NANOFETCH_ALLOW_PUBLIC_API"] !== "1") {
    throw new Error(
      `Refusing to expose the Stage 1 parent API to /0 (${cidr}). Pass a /32 CIDR or explicitly set NANOFETCH_ALLOW_PUBLIC_API=1.`,
    );
  }
  return canonical;
}

function getPositiveIntEnv(
  name: string,
  fallback: number,
  maxValue?: number,
): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  if (maxValue !== undefined && parsed > maxValue) {
    throw new Error(`${name} must be <= ${maxValue}, got ${parsed}`);
  }
  return parsed;
}

export default $config({
  app(input) {
    return {
      name: "nanofetch",
      removal: input?.stage === "production" ? "retain" : "remove",
      home: "aws",
    };
  },
  async run() {
    const stage = $app.stage;
    const isProduction = stage === "production";
    const allowedCidr = getAllowedCidr();
    const instanceType =
      process.env["NANOFETCH_INSTANCE_TYPE"]?.trim() || "c6i.xlarge";
    const enclaveCpus = getPositiveIntEnv("NANOFETCH_ENCLAVE_CPUS", 2);
    const enclaveMemoryMib = getPositiveIntEnv(
      "NANOFETCH_ENCLAVE_MEMORY_MIB",
      2048,
    );
    const parentPort = getPositiveIntEnv("NANOFETCH_PARENT_PORT", 8080, 65535);

    const commonTags = {
      Project: "nanofetch",
      Stage: stage,
      ManagedBy: "sst",
    };

    const region = aws.getRegionOutput().name;

    // 1. Private S3 bucket for immutable policies, CA bundles, and Stage 1 release inputs.
    const artifactBucket = new aws.s3.Bucket("ArtifactBucket", {
      forceDestroy: !isProduction,
      tags: { ...commonTags, Role: "artifacts" },
    });

    new aws.s3.BucketPublicAccessBlock("ArtifactBucketPublicAccessBlock", {
      bucket: artifactBucket.id,
      blockPublicAcls: true,
      blockPublicPolicy: true,
      ignorePublicAcls: true,
      restrictPublicBuckets: true,
    });

    new aws.s3.BucketServerSideEncryptionConfiguration("ArtifactBucketSse", {
      bucket: artifactBucket.id,
      rules: [
        {
          applyServerSideEncryptionByDefault: {
            sseAlgorithm: "AES256",
          },
        },
      ],
    });

    // 2. Least-privilege IAM role: read-only access to the artifact bucket + SSM Session Manager ONLY
    // (explicitly excludes ssm:GetParameter* from AmazonSSMManagedInstanceCore).
    const hostRole = new aws.iam.Role("NitroHostRole", {
      assumeRolePolicy: JSON.stringify({
        Version: "2012-10-17",
        Statement: [
          {
            Effect: "Allow",
            Principal: { Service: "ec2.amazonaws.com" },
            Action: "sts:AssumeRole",
          },
        ],
      }),
      tags: { ...commonTags, Role: "nitro-prover" },
    });

    const hostArtifactPolicy = new aws.iam.RolePolicy(
      "NitroHostArtifactReadPolicy",
      {
        role: hostRole.id,
        policy: $jsonStringify({
          Version: "2012-10-17",
          Statement: [
            {
              Effect: "Allow",
              Action: ["s3:GetObject"],
              Resource: [$interpolate`${artifactBucket.arn}/*`],
            },
            {
              Effect: "Allow",
              Action: ["s3:ListBucket"],
              Resource: [artifactBucket.arn],
            },
          ],
        }),
      },
    );

    const hostSsmSessionPolicy = new aws.iam.RolePolicy(
      "NitroHostSsmSessionPolicy",
      {
        role: hostRole.id,
        policy: JSON.stringify({
          Version: "2012-10-17",
          Statement: [
            {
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
            },
          ],
        }),
      },
    );

    const hostInstanceProfile = new aws.iam.InstanceProfile(
      "NitroHostInstanceProfile",
      {
        role: hostRole.name,
        tags: { ...commonTags, Role: "nitro-prover" },
      },
    );

    // 3. Dedicated minimal public-subnet VPC (zero NAT gateway cost, clean teardown).
    const vpc = new aws.ec2.Vpc("NitroVpc", {
      cidrBlock: "10.42.0.0/16",
      enableDnsHostnames: true,
      enableDnsSupport: true,
      tags: { ...commonTags, Name: `nanofetch-${stage}-vpc` },
    });

    const igw = new aws.ec2.InternetGateway("NitroIgw", {
      vpcId: vpc.id,
      tags: { ...commonTags, Name: `nanofetch-${stage}-igw` },
    });

    const subnet = new aws.ec2.Subnet("NitroPublicSubnet", {
      vpcId: vpc.id,
      cidrBlock: "10.42.1.0/24",
      mapPublicIpOnLaunch: true,
      tags: { ...commonTags, Name: `nanofetch-${stage}-public-a` },
    });

    const routeTable = new aws.ec2.RouteTable("NitroPublicRouteTable", {
      vpcId: vpc.id,
      routes: [
        {
          cidrBlock: "0.0.0.0/0",
          gatewayId: igw.id,
        },
      ],
      tags: { ...commonTags, Name: `nanofetch-${stage}-public-rt` },
    });

    const routeAssoc = new aws.ec2.RouteTableAssociation(
      "NitroPublicRouteAssoc",
      {
        subnetId: subnet.id,
        routeTableId: routeTable.id,
      },
    );

    const hostSecurityGroup = new aws.ec2.SecurityGroup("NitroHostSg", {
      vpcId: vpc.id,
      description: `NanoFetch Stage 1 Nitro parent API (${stage}) restricted to test caller`,
      ingress: [
        {
          description: "Parent job API (GET /health and POST /observe)",
          protocol: "tcp",
          fromPort: parentPort,
          toPort: parentPort,
          cidrBlocks: [allowedCidr],
        },
      ],
      egress: [
        {
          description:
            "Outbound IPv4 traffic (HTTPS upstream feeds, DNS, AWS SSM/S3, AL2023 repos)",
          protocol: "-1",
          fromPort: 0,
          toPort: 0,
          cidrBlocks: ["0.0.0.0/0"],
        },
      ],
      tags: { ...commonTags, Name: `nanofetch-${stage}-nitro-sg` },
    });

    // 4. Warm Nitro-capable EC2 host running Amazon Linux 2023 with Nitro Enclaves enabled.
    const al2023Ami = aws.ssm.getParameterOutput({
      name: "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64",
    });

    const userData = $interpolate`#!/usr/bin/env bash
set -euo pipefail
exec > >(tee /var/log/nanofetch-bootstrap.log) 2>&1

dnf install -y aws-nitro-enclaves-cli-1.5.3-0.amzn2023.x86_64 aws-nitro-enclaves-cli-devel-1.5.3-0.amzn2023.x86_64 docker jq

usermod -aG ne ec2-user
usermod -aG docker ec2-user

cat <<'EOF' > /etc/nitro_enclaves/allocator.yaml
---
memory_mib: ${enclaveMemoryMib}
cpu_count: ${enclaveCpus}
EOF

systemctl enable --now docker nitro-enclaves-allocator.service amazon-ssm-agent

install -d -o ec2-user -g ec2-user /opt/nanofetch
cat <<'EOF' > /opt/nanofetch/config.env
NANOFETCH_STAGE=${stage}
NANOFETCH_REGION=${region}
NANOFETCH_ARTIFACT_BUCKET=${artifactBucket.bucket}
NANOFETCH_PARENT_PORT=${parentPort}
NANOFETCH_ENCLAVE_CPUS=${enclaveCpus}
NANOFETCH_ENCLAVE_MEMORY_MIB=${enclaveMemoryMib}
EOF
chown ec2-user:ec2-user /opt/nanofetch/config.env

date -u +"%Y-%m-%dT%H:%M:%SZ" > /var/log/nanofetch-bootstrap.done
`;

    const nitroHost = new aws.ec2.Instance(
      "NitroHost",
      {
        ami: al2023Ami.value,
        instanceType,
        subnetId: subnet.id,
        vpcSecurityGroupIds: [hostSecurityGroup.id],
        iamInstanceProfile: hostInstanceProfile.name,
        associatePublicIpAddress: true,
        enclaveOptions: {
          enabled: true,
        },
        metadataOptions: {
          httpEndpoint: "enabled",
          httpTokens: "required",
        },
        volumeTags: commonTags,
        rootBlockDevice: {
          volumeType: "gp3",
          volumeSize: 30,
          encrypted: true,
          deleteOnTermination: true,
        },
        userData,
        userDataReplaceOnChange: true,
        tags: {
          ...commonTags,
          Name: `nanofetch-${stage}-nitro`,
          Role: "nitro-prover",
        },
      },
      {
        dependsOn: [routeAssoc, hostArtifactPolicy, hostSsmSessionPolicy],
      },
    );

    return {
      stage,
      region,
      instanceId: nitroHost.id,
      publicIp: nitroHost.publicIp,
      parentApiUrl: $interpolate`http://${nitroHost.publicIp}:${parentPort}`,
      artifactBucket: artifactBucket.bucket,
      allowedCidr,
      instanceType,
      enclaveCpus,
      enclaveMemoryMib,
    };
  },
});
