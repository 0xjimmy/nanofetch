import { computeFeedId, readPolicy, validatePolicy } from "./policy.ts";

function main(): void {
  const file = process.argv[2];
  if (!file || process.argv.length !== 3) throw new Error("Usage: generate <policy.json>");
  const policy = readPolicy(file);
  if (typeof policy.name !== "string") throw new Error("Policy needs a name");
  policy.feedId = computeFeedId(policy.name);
  validatePolicy(policy);
  console.log(JSON.stringify(policy, null, 2));
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
