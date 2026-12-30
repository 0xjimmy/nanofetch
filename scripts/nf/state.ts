import { findRepoRoot, runCapture } from "./exec.ts";

interface PulumiResource {
  type?: string;
  outputs?: Record<string, unknown>;
}

interface PulumiStateExport {
  latest?: {
    resources?: PulumiResource[];
  };
  checkpoint?: {
    latest?: {
      resources?: PulumiResource[];
    };
  };
  deployment?: {
    resources?: PulumiResource[];
  };
}

export function parseSstStateOutputs(rawJson: string): Record<string, string> {
  const parsed = JSON.parse(rawJson) as PulumiStateExport;
  const resources =
    parsed.latest?.resources ??
    parsed.checkpoint?.latest?.resources ??
    parsed.deployment?.resources ??
    [];
  const stack = resources.find((resource) => resource.type === "pulumi:pulumi:Stack");
  const outputs: Record<string, string> = {};
  if (!stack?.outputs || typeof stack.outputs !== "object") return outputs;
  for (const [key, value] of Object.entries(stack.outputs)) {
    if (typeof value === "string" && value.length > 0) {
      outputs[key] = value;
    }
  }
  return outputs;
}

export function readStageOutputs(stage: string, sstEnv: NodeJS.ProcessEnv): Record<string, string> {
  const res = runCapture("sst", ["state", "export", "--stage", stage], {
    cwd: findRepoRoot(),
    env: sstEnv,
  });
  if (!res.ok) {
    throw new Error(`Could not read SST state outputs for stage '${stage}'.`);
  }
  try {
    return parseSstStateOutputs(res.stdout);
  } catch {
    throw new Error("Invalid SST state export.");
  }
}
