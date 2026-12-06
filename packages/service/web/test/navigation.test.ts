import { describe, expect, it } from "vitest";
import { getPage, readView } from "../src/lib/navigation.ts";

describe("frontend navigation", () => {
  it("maps the five pages and accepts a trailing slash", () => {
    for (const path of ["/", "/playground", "/docs", "/status", "/admin"]) {
      expect(getPage(path)).toBe(path);
      expect(getPage(path + "/")).toBe(path);
    }
  });

  it("does not treat API or nested admin paths as pages", () => {
    for (const path of ["/v1/policies", "/api/auth/config", "/admin/policies", "/openapi.json", "/ui-preview"]) {
      expect(getPage(path)).toBeUndefined();
    }
  });

  it("opens the archive from the playground link without a separate route", () => {
    expect(readView(new URL("https://example.com/playground?view=archive")))
      .toEqual({ page: "/playground", archive: true, hash: "" });
  });
});
