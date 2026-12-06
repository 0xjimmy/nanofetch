import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DrawnCheck, LoadingStatus } from "../src/components/Activity.tsx";
import { accessOptions, selectAccess } from "../src/lib/access-options.ts";
import { activeProofLabel, querySettled, takeProofSweep, verificationButtonState } from "../src/lib/proof-progress.ts";
import type { Run } from "../src/lib/proof-progress.ts";

const waiting: Run = { kind: "waiting", jobId: "job_test" };
const completed: Run = { kind: "completed", jobId: "job_test", steps: [] };
const terms: Run = { kind: "challenge", response: { status: 402, headers: {}, body: null } };

describe("proof progress display", () => {
  it("labels the actual running stage and does not invent a step while waiting", () => {
    expect(activeProofLabel(waiting)).toBe("Waiting for a job update");
    expect(activeProofLabel(waiting, [{ name: "fleet_ready", status: "running" }])).toBe("Waiting for Nitro to start");
    expect(activeProofLabel(waiting, [{ name: "proof_generated", status: "running" }])).toBe("Generating the proof");
    expect(activeProofLabel(terms)).toBeUndefined();
    expect(activeProofLabel(completed)).toBeUndefined();
  });

  it("plays the sweep once for a completed live job and never when returning to a hidden completion", () => {
    const seen = new Set<string>();
    expect(takeProofSweep(waiting, seen, true)).toBe(false);
    expect(takeProofSweep(terms, seen, true)).toBe(false);
    expect(takeProofSweep(completed, seen, true)).toBe(true);
    expect(takeProofSweep(completed, seen, true)).toBe(false);
    const other: Run = { ...completed, jobId: "job_background" };
    expect(takeProofSweep(other, seen, false)).toBe(false);
    expect(takeProofSweep(other, seen, true)).toBe(false);
  });

  it("keeps the confirmation pending until an observation has arrived", () => {
    expect(querySettled(waiting)).toBeUndefined();
    expect(querySettled(terms)).toBe(false);
    expect(querySettled(completed)).toBe(true);
  });

  it("draws a check only for verified evidence and keeps failure retryable", () => {
    expect(verificationButtonState("running")).toMatchObject({ pending: "Verifying…", done: undefined });
    expect(verificationButtonState("failed")).toMatchObject({ label: "Retry verification", done: undefined });
    expect(verificationButtonState("passed").done).toBe("Verified in browser");
    expect(renderToStaticMarkup(createElement(DrawnCheck))).toContain("motion-safe:animate-[draw-check_");
  });

  it("announces progress and animates the spinner only when motion is allowed", () => {
    const html = renderToStaticMarkup(createElement(LoadingStatus, { children: "Generating the proof" }));
    expect(html).toContain('role="status"');
    expect(html).toContain("Generating the proof");
    expect(html).toContain("motion-safe:animate-spin");
  });
});

describe("access method cards", () => {
  it("uses only enabled methods and picks a valid fallback when settings change", () => {
    const options = accessOptions({ apiKeyEnabled: false, x402Enabled: true, mppEnabled: true });
    expect(options.map(({ value }) => value)).toEqual(["x402", "mpp"]);
    expect(selectAccess(options, "key")).toBe("x402");
    expect(selectAccess(options, "mpp")).toBe("mpp");
    expect(selectAccess([], "mpp")).toBeUndefined();
  });
});
