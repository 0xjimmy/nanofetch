import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { checkDependencies } from "./pins.ts";

const workspace = new Map([["@nanofetch/sdk", undefined]]);

test("allow exact pins and explicit workspace links", () => {
  checkDependencies("fixture", { hono: "5.0.4", "@nanofetch/sdk": "workspace:*" }, workspace);
});

test("reject a dependency range", () => {
  assert.throws(() => checkDependencies("fixture", { hono: "^5.0.4" }, workspace), /hono: expected an exact version/);
  assert.throws(() => checkDependencies("fixture", { "@nanofetch/sdk": "workspace:^" }, workspace), /invalid workspace version/);
  assert.throws(() => checkDependencies("fixture", { foo: 1 }, workspace), /foo: expected an exact version/);
});

test("reject a stale workspace reference", () => {
  assert.throws(() => checkDependencies("fixture", { "@nanofetch/web": "workspace:*" }, workspace),
    /unknown workspace package @nanofetch\/web/);
});

const ci = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
const deploy = parse(readFileSync(".github/workflows/deploy.yml", "utf8"));

test("check v1 pushes and PRs, reserve deployment artifacts for main pushes", () => {
  assert.deepEqual(ci.on.push.branches, ["main", "v1"]);
  assert.equal(ci.on.pull_request, null);
  assert.match(ci.jobs.proof.if, /github\.event_name == 'workflow_dispatch'/);
  let uploads = 0;
  for (const step of ci.jobs.verify.steps) {
    if (step.uses?.startsWith("actions/upload-artifact@")) {
      assert.equal(step.if, "github.event_name == 'push' && github.ref == 'refs/heads/main'");
      uploads++;
    }
  }
  assert.equal(uploads, 2);
  assert.deepEqual(deploy.on.workflow_run.branches, ["main"]);
  assert.equal(deploy.jobs.deploy.needs, "revision");
  assert.equal(deploy.jobs.deploy.if, "needs.revision.outputs.deploy == 'true'");
});

test("only main can authorize production, even if v1 points at the same commit", () => {
  const gate = deploy.jobs.revision.steps[0].run;
  function allowed(event: string, ref: string, stage = "production", sha = "current") {
    const result = spawnSync("bash", ["-eo", "pipefail", "-c", `gh() { echo current; }\n(\n${gate}\n) | cat`], {
      encoding: "utf8",
      env: {
        GITHUB_EVENT_NAME: event, GITHUB_REF: ref, REQUESTED_STAGE: stage,
        VERIFIED_BRANCH: ref.replace(/^refs\/heads\//, ""), VERIFIED_SHA: sha, GITHUB_OUTPUT: "/dev/stdout",
      },
    });
    return result.status === 0 && result.stdout.trim() === "deploy=true";
  }
  assert.ok(allowed("workflow_run", "refs/heads/main"));
  assert.ok(!allowed("workflow_run", "refs/heads/main", "production", "old"));
  assert.ok(!allowed("workflow_run", "refs/heads/v1"));
  assert.ok(allowed("workflow_dispatch", "refs/heads/main"));
  assert.ok(allowed("workflow_dispatch", "refs/heads/v1", "staging"));
  assert.ok(!allowed("workflow_dispatch", "refs/heads/v1"));
  assert.ok(!allowed("workflow_dispatch", "refs/tags/main"));
});
