import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { valid } from "semver";
import { parse } from "yaml";

function read(path: string) {
  return readFileSync(path, "utf8").trim();
}

function exact(label: string, value: unknown) {
  assert.ok(typeof value === "string" && valid(value) === value, `${label}: expected an exact version, got ${value}`);
}

export function checkDependencies(label: string, dependencies: Record<string, unknown>, workspace: Map<string, string | undefined>) {
  for (const [name, version] of Object.entries(dependencies)) {
    if (typeof version === "string" && version.startsWith("workspace:")) {
      assert.ok(workspace.has(name), `${label}: unknown workspace package ${name}`);
      const pinned = workspace.get(name);
      assert.ok(version === "workspace:*" || (pinned && version === `workspace:${pinned}`),
        `${label}: invalid workspace version for ${name}: ${version}`);
    } else {
      assert.ok(!workspace.has(name), `${label}: use workspace:* for ${name}`);
      exact(`${label} ${name}`, version);
    }
  }
}

function checkPins() {
  const { packages, overrides } = parse(read("pnpm-workspace.yaml"));
  const paths = [".", ...packages];
  const manifests = paths.map(path => JSON.parse(read(`${path}/package.json`)));
  const workspace = new Map<string, string | undefined>(manifests.slice(1).map(pkg => [pkg.name, pkg.version]));
  assert.equal(workspace.size, packages.length, "Duplicate workspace package");
  for (const [index, pkg] of manifests.entries()) {
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      checkDependencies(`${paths[index]} ${field}`, pkg[field] ?? {}, workspace);
    }
  }
  checkDependencies("overrides", overrides ?? {}, workspace);
  const manager = manifests[0].packageManager;
  assert.match(manager, /^pnpm@/);
  exact("pnpm", manager.slice(5));
  const node = read(".node-version");
  exact("Node.js", node);
  assert.match(node, /^24\./);
  const bun = manifests[paths.indexOf("packages/service")]?.devDependencies?.["@types/bun"];
  exact("Bun", bun);
  for (const file of readdirSync(".github/workflows").filter(name => /\.ya?ml$/.test(name))) {
    const workflow = parse(read(`.github/workflows/${file}`));
    for (const job of Object.keys(workflow.jobs)) {
      for (const step of workflow.jobs[job].steps ?? []) {
        const action = step.uses?.split("@")[0];
        if (action === "actions/setup-node") {
          assert.equal(step.with?.["node-version-file"], ".node-version", file);
          assert.equal(step.with?.["node-version"], undefined, file);
        }
        if (action === "pnpm/action-setup") assert.equal(step.with?.version, undefined, file);
        if (action === "oven-sh/setup-bun") assert.equal(step.with?.["bun-version"], bun, file);
        if (action === "actions/setup-go") {
          assert.equal(step.with?.["go-version"], undefined, file);
          const mod = step.with?.["go-version-file"];
          assert.ok(typeof mod === "string", `${file}: missing go-version-file`);
          assert.match(read(mod), /^go \d+\.\d+\.\d+$/m, mod);
        }
      }
    }
  }
}

if (import.meta.main) checkPins();
