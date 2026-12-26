/// <reference types="bun" />
import { test } from "bun:test";
import assert from "node:assert/strict";
import observation from "../../../docs/examples/observation.json";
import policy from "../../../docs/examples/policy.json";
import { abiSignature, decodeAbi, encodeAbi, parsePolicy, type AbiSchema, type SolType } from "../src/index.ts";

const word = (n: number) => n.toString(16).padStart(64, "0");
const data = (hex: string) => hex.padEnd(64, "0");
const single = (solType: SolType): AbiSchema => [{ name: "value", solType }];

test("the documented price and trade time encode as two static words", () => {
  const outputs = parsePolicy(policy).program.outputs;
  const values = { price: 400000100n, tradeTimeMs: 1800000000000n };
  assert.equal(abiSignature(outputs), observation.tupleSignature);
  assert.equal(encodeAbi(outputs, values), observation.result.payload);
  assert.deepEqual(decodeAbi(outputs, observation.result.payload), values);
});

test("signed temperature, exact count and fixed binary fields use canonical padding", () => {
  const schema: AbiSchema = [
    { name: "temperature", solType: "int32" }, { name: "count", solType: "uint256" },
    { name: "active", solType: "bool" }, { name: "owner", solType: "address" },
    { name: "digest", solType: "bytes32" },
  ];
  const values = { active: true, temperature: -125n, count: (1n << 256n) - 1n,
    owner: "0x" + "12".repeat(20), digest: "0x" + "ab".repeat(32) };
  const payload = "0x" + "f".repeat(62) + "83" + "f".repeat(64) + word(1) +
    "00".repeat(12) + "12".repeat(20) + "ab".repeat(32);
  assert.equal(encodeAbi(schema, values), payload);
  assert.deepEqual(decodeAbi(schema, payload), values);
});

test("every integer width accepts both endpoints and rejects overflow", () => {
  for (let width = 8; width <= 256; width += 8) {
    for (const signed of [true, false]) {
      const schema = single(signed ? `int${width}` : `uint${width}`);
      const bound = 1n << BigInt(signed ? width - 1 : width);
      const min = signed ? -bound : 0n;
      for (const value of [min, bound - 1n]) {
        assert.deepEqual(decodeAbi(schema, encodeAbi(schema, { value })), { value });
      }
      for (const value of [min - 1n, bound]) assert.throws(() => encodeAbi(schema, { value }));
    }
  }
});

test("nested offsets start at the struct, array elements and tuple respectively", () => {
  const schema = single({ array: { tuple: [
    { name: "flags", type: { array: "bool", length: 2 } },
    { name: "tags", type: { array: "string", length: 2 } },
    { name: "raw", type: "bytes" },
  ] } });
  const values = { value: [{ flags: [true, false], tags: ["é", ""], raw: "0xdead" }] };
  assert.equal(abiSignature(schema), "((bool[2],string[2],bytes)[])");
  const payload = "0x" + [
    word(32), word(32), word(1), word(32),
    word(1), word(0), word(128), word(288),
    word(64), word(128), word(2), data("c3a9"), word(0),
    word(2), data("dead"),
  ].join("");
  assert.equal(encodeAbi(schema, values), payload);
  assert.deepEqual(decodeAbi(schema, payload), values);
  assert.equal(encodeAbi(schema, { value: [] }), "0x" + word(32) + word(32) + word(0));
});

test("reject invalid scalars, tuple keys, widths and array sizes", () => {
  for (const [type, hex] of [
    ["uint8", word(256)], ["int8", word(255)], ["int8", "f".repeat(62) + "7f"], ["bool", word(2)], ["address", "f".repeat(64)],
  ] as const) assert.throws(() => decodeAbi(single(type), "0x" + hex));
  for (const type of [
    "uint7", "int264", { array: "bool", length: 0 }, { tuple: [] },
  ] satisfies SolType[]) {
    assert.throws(() => abiSignature(single(type)), /Invalid ABI/);
  }
  assert.throws(() => abiSignature([]), /Invalid ABI/);
  let deep: SolType = "uint8";
  for (let i = 0; i < 33; i++) deep = { array: deep };
  assert.throws(() => abiSignature(single(deep)), /Invalid ABI/);
  assert.throws(() => encodeAbi(single("uint64"), { value: 1n, extra: 0n }));
  assert.throws(() => encodeAbi(single("bool"), { other: true }));
  assert.throws(() => encodeAbi(single("bytes32"), { value: "0xab" }));
  assert.throws(() => encodeAbi(single("address"), { value: "0xab" }));
  assert.throws(() => encodeAbi(single("address"), { value: "0x" + "AB".repeat(20) }));
  assert.throws(() => encodeAbi(single("bytes"), { value: "0xAB" }));
  assert.throws(() => encodeAbi(single({ array: "bool", length: 2 }), { value: [true] }));
  assert.throws(() => encodeAbi(single("string"), { value: "\ud800" }));
});

test("reject aliased tails, gaps, invalid offsets, lengths, padding, UTF-8 and trailing data", () => {
  const schema = single("string");
  const prefix = word(32) + word(32);
  const valid = prefix + word(1) + data("41");
  for (const body of [
    word(0) + valid.slice(64), word(32) + word(33) + valid.slice(128),
    word(32) + word(64) + word(0) + valid.slice(128), prefix + "f".repeat(64),
    prefix + word(1) + data("4101"), prefix + word(1) + data("ff"),
    valid.slice(0, -2), valid + word(0), valid + "0", valid.replace("4", "g"),
  ]) assert.throws(() => decodeAbi(schema, "0x" + body));
  const pair = single({ array: "bytes", length: 2 });
  assert.throws(() => decodeAbi(pair, "0x" + prefix + word(64) + word(64) + word(0)));
  const mixed: AbiSchema = [
    { name: "label", solType: "string" }, { name: "count", solType: "uint256" }, { name: "raw", solType: "bytes" },
  ];
  const mixedPayload = encodeAbi(mixed, { label: "hi", count: 7n, raw: "0xdead" });
  assert.deepEqual(decodeAbi(mixed, mixedPayload), { label: "hi", count: 7n, raw: "0xdead" });
  // Swapping tail offsets breaks canonical order even though each tail is well-formed.
  const swapped = "0x" + word(32) + word(160) + word(7) + word(96) + word(2) + data("dead") + word(2) + data("6869");
  assert.throws(() => decodeAbi(mixed, swapped));
  assert.throws(() => decodeAbi(single({ array: "bool" }), "0x" + prefix + "f".repeat(64)));
  const value = "\ufeffhello";
  assert.deepEqual(decodeAbi(schema, encodeAbi(schema, { value })), { value });
});

test("the complete struct fits at 65,536 bytes and fails one data byte over", () => {
  const schema = single("bytes");
  const value = "0x" + "aa".repeat(65_536 - 96);
  const payload = encodeAbi(schema, { value });
  assert.equal(payload.length, 2 + 2 * 65_536);
  assert.equal(decodeAbi(schema, payload).value, value);
  assert.throws(() => encodeAbi(schema, { value: value + "aa" }));
  assert.throws(() => decodeAbi(schema, payload + "00"));
});
