import { expect, test } from "bun:test";
import {
  appendFields, changeSource, changeType, customTemplate, parseDraft, parseResponse,
  previewOutput, sourcePath, validateDraft, type Output,
} from "../src/routes/playground/draft";

test("multi-select keeps existing names and allocates unique names for nested fields", () => {
  const { policy } = customTemplate("https://example.org/data");
  expect(validateDraft(policy)).toContain("add an output");
  const fields = parseResponse('{"markets":[{"price":12},{"price":34}]}');
  const outputs = appendFields(policy.program.outputs, fields);
  expect(outputs.map(item => item.name)).toEqual(["price", "price2"]);
  expect(outputs.map(item => previewOutput(item, fields))).toEqual(["12", "34"]);
  expect(policy.program.outputs).toHaveLength(0);
  const draft = { ...policy, program: { ...policy.program, outputs } };
  expect(parseDraft(JSON.stringify(draft))).toEqual(draft);
  expect(validateDraft(draft)).toBeUndefined();
});

test("changing a source keeps the name, decimal conversion and cast", () => {
  const original: Output = { name: "quote", solType: "uint128", expr: "uint128(decimal($.ask) * 10**8)" };
  const changed = changeSource(original, "$.bid");
  expect(changed).toEqual({ ...original, expr: "uint128(decimal($.bid) * 10**8)" });
  expect(changeType(changed, "int256").expr).toBe("int256(decimal($.bid) * 10**8)");
  expect(changeType(changed, "string")).toEqual({ ...changed, solType: "string" });
  expect(changeType({ name: "count", solType: "string", expr: "$.count" }, "uint64").expr).toBe("uint64($.count)");
  expect(changeSource({ name: "value1", solType: "uint128", expr: "   " }, "$.bid").expr).toBe("uint128($.bid)");
  expect(changeSource({ name: "value1", solType: "string", expr: "" }, "$.symbol").expr).toBe("$.symbol");
  expect(previewOutput(changed, parseResponse('{"bid":"1.2345"}'))).toBe("123450000");
  const custom = { ...original, expr: "uint128($.a + $.b)" };
  expect(sourcePath(custom)).toBeUndefined();
  expect(changeSource(custom, "$.bid")).toEqual(custom);
  expect(previewOutput(custom, parseResponse('{"a":1,"b":2}'))).toBeUndefined();
});

test("invalid drafts and unsupported expressions cannot produce a local result", () => {
  expect(() => parseDraft('{"version":')).toThrow();
  expect(() => parseResponse('{"price":1,"price":2}')).toThrow();
  const output: Output = { name: "price", solType: "uint128", expr: "uint128(binding)" };
  expect(previewOutput(output, parseResponse('{"binding":2}'))).toBeUndefined();
});
