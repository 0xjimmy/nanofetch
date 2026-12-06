import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { commandFailureDetail, runStreaming } from "./exec.ts";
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
