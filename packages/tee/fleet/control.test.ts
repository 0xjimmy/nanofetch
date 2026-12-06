import assert from "node:assert/strict";
import { test } from "node:test";
import { createFleetControl } from "./control.ts";

test("the EC2 controller authenticates and only starts or stops in the right state", async () => {
  let state: "stopped" | "pending" | "running" | "stopping" = "stopped";
  let starts = 0;
  let stops = 0;
  const control = createFleetControl({
    token: "test-only-token\n",
    describe: async () => state,
    start: async () => { starts += 1; state = "pending"; },
    stop: async () => { stops += 1; state = "stopping"; },
  });
  const invoke = (action: string, bearer = "test-only-token") => control({
    requestContext: { http: { method: "POST" } },
    headers: { Authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ action }),
  });
  assert.equal((await invoke("start", "wrong")).statusCode, 401);
  assert.equal((await invoke("terminate")).statusCode, 400);
  assert.equal(starts, 0);
  assert.deepEqual(JSON.parse((await invoke("start")).body), { state: "pending" });
  assert.deepEqual(JSON.parse((await invoke("start")).body), { state: "pending" });
  assert.equal(starts, 1);
  assert.equal(stops, 0);
  state = "running";
  assert.deepEqual(JSON.parse((await invoke("stop")).body), { state: "stopping" });
  assert.deepEqual(JSON.parse((await invoke("stop")).body), { state: "stopping" });
  assert.equal(stops, 1);
});
