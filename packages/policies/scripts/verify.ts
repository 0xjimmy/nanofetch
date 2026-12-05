import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { computePolicyHash, readPolicy, validatePolicy } from "./policy.ts";

function main(): void {
  if (process.argv.length > 3) throw new Error("Usage: verify [policy.json]");
  const files: string[] = [];
  if (process.argv[2]) {
    files.push(process.argv[2]);
  } else {
    const dir = resolve(import.meta.dirname, "../feeds");
    for (const filename of readdirSync(dir).sort()) {
      if (filename.endsWith(".json")) files.push(join(dir, filename));
    }
  }
  if (!files.length) throw new Error("No example policies found");
  for (const file of files) {
    try {
      const policy = readPolicy(file);
      validatePolicy(policy);
      console.log(policy.name, computePolicyHash(policy));
    } catch (cause) {
      throw new Error(file + ": " + (cause instanceof Error ? cause.message : cause));
    }
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
