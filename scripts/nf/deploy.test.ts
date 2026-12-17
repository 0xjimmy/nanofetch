import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "./config.ts";
import { gatewayDomain } from "./gateway-domain.ts";
import { commandFailureDetail, runCapture, runStreaming } from "./exec.ts";
import { selectNitroAvailabilityZone } from "./ec2-placement.ts";
import { parseSstStateOutputs } from "./state.ts";

describe("Nitro subnet placement", () => {
  const offerings = ["us-east-1f", "us-east-1b", "us-east-1a", "us-east-1d", "us-east-1c"];

  it("replaces the unsupported subnet from the failed production deploy", () => {
    assert.equal(selectNitroAvailabilityZone("c6i.2xlarge", offerings, "us-east-1e"), "us-east-1a");
  });

  it("keeps a subnet that already supports the selected instance type", () => {
    assert.equal(selectNitroAvailabilityZone("c6i.2xlarge", offerings, "us-east-1b"), "us-east-1b");
  });

  it("reports an unsupported instance type before provisioning", () => {
    assert.throws(() => selectNitroAvailabilityZone("c6i.2xlarge", []), /No available Availability Zone offers c6i\.2xlarge/);
  });
});

describe("deploy command diagnostics", () => {
  it("includes stdout from a failed subprocess and redacts credentials", async () => {
    const result = await runStreaming(process.execPath, [
      "-e",
      "console.log('Client.Unsupported: unsupported Availability Zone, token=test-deploy-secret'); process.exitCode = 1;",
    ], { silent: true });

    assert.equal(result.ok, false);
    assert.equal(result.stderr, "");
    assert.equal(
      commandFailureDetail(result, ["test-deploy-secret"]),
      "Client.Unsupported: unsupported Availability Zone, token=<REDACTED>",
    );
  });

  it("reports the exit status when the subprocess has no output", () => {
    assert.equal(commandFailureDetail({ status: 1, ok: false, stderr: "", stdout: "" }, []), "Command exited with status 1 and no output.");
  });
});

describe("SST state output parsing", () => {
  it("extracts string outputs from an SST v4 top-level latest export", () => {
    const raw = JSON.stringify({
      stack: "production",
      latest: {
        resources: [
          { type: "aws:ec2/instance:Instance", outputs: { id: "i-123" } },
          {
            type: "pulumi:pulumi:Stack",
            outputs: {
              stage: "production",
              proverProxyUrl: "https://proxy.example.com",
              verifierUrl: "https://verifier.example.com",
              fleetControlUrl: "https://fleet.example.com",
              d1Id: "d1-uuid",
              ignoredNum: 42,
              ignoredEmpty: "",
            },
          },
        ],
      },
    });
    assert.deepEqual(parseSstStateOutputs(raw), {
      stage: "production",
      proverProxyUrl: "https://proxy.example.com",
      verifierUrl: "https://verifier.example.com",
      fleetControlUrl: "https://fleet.example.com",
      d1Id: "d1-uuid",
    });
  });

  it("extracts string outputs from a Pulumi checkpoint export", () => {
    const raw = JSON.stringify({
      checkpoint: {
        latest: {
          resources: [
            { type: "aws:ec2/instance:Instance", outputs: { id: "i-123" } },
            {
              type: "pulumi:pulumi:Stack",
              outputs: {
                stage: "production",
                proverProxyUrl: "https://proxy.example.com",
                verifierUrl: "https://verifier.example.com",
                fleetControlUrl: "https://fleet.example.com",
                d1Id: "d1-uuid",
                ignoredNum: 42,
                ignoredEmpty: "",
              },
            },
          ],
        },
      },
    });
    assert.deepEqual(parseSstStateOutputs(raw), {
      stage: "production",
      proverProxyUrl: "https://proxy.example.com",
      verifierUrl: "https://verifier.example.com",
      fleetControlUrl: "https://fleet.example.com",
      d1Id: "d1-uuid",
    });
  });

  it("returns an empty object when no Stack outputs exist", () => {
    assert.deepEqual(parseSstStateOutputs(JSON.stringify({ deployment: { resources: [] } })), {});
  });
});

describe("gateway domains", () => {
  const { config } = loadConfig();
  const legacy = "nanofetch.0xjimmy.xyz";

  it("keeps the SST binding and verified sender when the public origin changes", () => {
    for (const NANOFETCH_DOMAIN of ["", legacy, "nanofetch.dev"]) {
      assert.deepEqual(gatewayDomain("production", config, { NANOFETCH_DOMAIN }), {
        binding: legacy, origin: "https://nanofetch.dev", sender: `login@${legacy}`,
      });
    }
    const updated = gatewayDomain("production", config, { AUTH_EMAIL_FROM: "login@nanofetch.dev" });
    assert.equal(updated.sender, "login@nanofetch.dev");
    assert.equal(updated.binding, legacy);
  });

  it("requires enabled outbound sending and never provisions the apex domain", () => {
    const checkSender = (listing: string) => runCapture("bash", ["-c", `
      pnpm() {
        echo "$*" >&2
        echo "$LISTING"
      }
      source scripts/nf/ensure-email-domain.sh
    `], { env: { PATH: process.env.PATH, SENDER_DOMAIN: "nanofetch.dev", LISTING: listing } });
    for (const listing of ["", "│ nanofetch.dev │ no │", "│ mail.nanofetch.dev │ yes │"]) {
      const result = checkSender(listing);
      assert.equal(result.ok, false);
      assert.match(result.stderr, /Cannot verify Cloudflare Email Sending/);
      assert.doesNotMatch(result.stderr, /sending enable/);
    }
    assert.equal(checkSender("│ nanofetch.dev │ yes │").ok, true);
  });

  it("keeps custom domains and workers.dev defaults for other deployments", () => {
    assert.deepEqual(gatewayDomain("staging", config, {}), { binding: undefined, origin: "", sender: "" });
    const fork = { ...config, cloudflare: { productionDomain: "oracle.example.com" } };
    assert.deepEqual(gatewayDomain("production", fork, {}), {
      binding: "oracle.example.com", origin: "https://oracle.example.com", sender: "login@oracle.example.com",
    });
    assert.equal(gatewayDomain("staging", fork, { NANOFETCH_DOMAIN: "test.example.com" }).binding, "test.example.com");
  });
});
