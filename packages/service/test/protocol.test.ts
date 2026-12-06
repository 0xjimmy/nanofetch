import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import type { OutputField, ProverObserveEnvelope } from "../src/types.ts";
import {
  AWS_NITRO_ROOT_PEM, canonicalJson, checkLiveFreshness, checkObservationTime, computeFeedId,
  decodeCanonicalPayload, extractCanonicalPayloadB64, findFeedByName, findFeedByPolicyHash,
  formatScaledDecimal, getMeasurements, getPolicyCatalog, parseStrictJson, resolveRequestAndHash,
  validateAndHashPolicy, verifyNitroAttestationDoc,
} from "../src/protocol/index.ts";
import { BUNDLED_MEASUREMENTS } from "../src/protocol/catalog.generated.ts";

// Generated with Go's ComputeFeedID, LoadAndHashPolicy, and ResolveRequest.
const goCommitments = `
binance-futures-btcusdt-ask dbbade3b59f5f3562a7c653abdfa09932650a9424fc57389c53585f96e01f31c c9cc52bde7a362be66bec59a8d95b611148cc49e6a72a3e3fe7a1cb6a96f50b9 e433de2e14a6f6b2f84bd88bf81608c93d84398e43de6a0bfd4d6ded6a2b0fff
binance-futures-btcusdt-bid 763a63b0c3309b3f37c858a959c4ddf7df688e583988b5737408339d50329f1f d146345830ff70ce9a309804e517fd15289522929c9edddf5404f93223c6fe3e e433de2e14a6f6b2f84bd88bf81608c93d84398e43de6a0bfd4d6ded6a2b0fff
binance-futures-btcusdt-index 55167f9ba24edc91ffb82197a603511140c289a1487cb4444d9015679f469569 f18791e1d7a3dce3992eac8aaf67dd1d5f1516975a73454829c093077eb4923f 243d33cdd8bad9ebb12f9605e727e47340254ccea428652b0b60b4f04f954897
binance-futures-btcusdt-last fdb05babac41d2ff64415630fbfb38ff7fd6f47931b3b43dc4f18cb231f05e7f 6f45e1f2d0b9739550bcf683a58eba791ccd2a627813576bbee087dc41b393bc 08cace6bdd6aa1d797f5f812c116a42e18094548e5c7df726f59ec97e32bb6fe
binance-futures-btcusdt-mark 834bee70be9fee841952283d8b4527d8552884f72510e90751e63e76504a4fb0 fe8a0a6c833c01b3fdc11ddefbe13d824ff604d6e82f83afd85338e71e2c8b72 243d33cdd8bad9ebb12f9605e727e47340254ccea428652b0b60b4f04f954897
binance-spot-btcusdt-ask 101ead9181551098156f545e21f83170fb784e417c63172d74a7e4d49449bb26 dbf0f4405540d58b88118e4389d37ddc68313a5c7678e253341a0f3dfe9c1f43 34c47fac44eca7a69d2cc535d869840d7071f679d2585142dfe23308f42eab58
binance-spot-btcusdt-bid 2a6f08efeec9e76854125beb3d07a8af2bb95f7d375a30178430d16b2ca3e0f1 2f28834e8067d95780b6de61690044c7ebe6c46e8277e245aa381cae34d36067 34c47fac44eca7a69d2cc535d869840d7071f679d2585142dfe23308f42eab58
binance-spot-btcusdt-last fe9228cee427678df6f9b5f99ed00ce47e88e89cca97add90fce6afe22a83c1a 0b13b2a6fadbd7b6fd9f2739c1ff77faef3a4d9ad3b614ae0059e40f4580f622 843c998a4a71245e3436e43ef12c14525e4e130387d5ff6e848d20b18e11ae37
hyperliquid-perp-btc-ask 2856ae926690318fc4c953c0860a84b3678347e51409f35d8d2ec9ab324f362b 1dd752d441a4f1750cf05436eba464d3b79b58a77cff7bd6c648a76f914c39d3 a86e4d8a07762db05e8707f45410ffe415470fcfea70dd4f4d6ba844a7eaeccc
hyperliquid-perp-btc-bid 286b51d4f1772ab9bbf4f03d550f24594ca504addde857aa1c3c3bb39913b9e4 28a6e77c3e0b36ee5a891e579ce7a1b2ac05f0496de943474eb2d8fb3fc0bd24 a86e4d8a07762db05e8707f45410ffe415470fcfea70dd4f4d6ba844a7eaeccc
hyperliquid-perp-btc-last 525e1ed6bb94177c961f0681bde8e5933b3bedb62d9aab8621a4a4b747310564 09537fd9f2fc22b0eb2d8a32cc1b718c02c3ba5efcd47052144176dce22ade18 1cb38d3eb0d111f5a71e063cc71b0115870c73f48ca48ebc3ae3caf4291f5c36
hyperliquid-perp-btc-mark 4b59b086ba9c321410b186501d5caeee38a12d5798e7f11889aa08bb662bc256 60543edb337fe8aeb338d8629225d227c25963fe00cd3d47e8143f51894e9636 fc3bed81938f91bbb5d064c6c6cf4df0f589761e1aa406c054f2a63218a5bed1
hyperliquid-perp-btc-oracle ab4f090ae187b988dd77a15d54b34082dbf2d8fa512c0fd9a070e47009f3f19e c907a62f45e22324bc133effd2bf6dec8dfca108cb5c06f80b7b1c19a26d7bfd fc3bed81938f91bbb5d064c6c6cf4df0f589761e1aa406c054f2a63218a5bed1
lighter-perp-btc-ask 302bb2ba16015ad077ac7e1ae215cc7ae8552bfc55f77556309da499ba22969d 96edbbda967be8b91398dd73cbbe6b0ff58d5a8b830b5290486eb6212b7fb6d7 c1b343e5327c13fa08befec406c9e7b43a90fa894ff8e1f70bba7787966d70d4
lighter-perp-btc-bid f43971bea9564075c24d5d4eca1442d945925ef8bde8d2797fbf0cda20fb909f ef4a995b5f1493a7e7eaf283a5705a4a52dd328d696edcd1e71f470116f48f89 c1b343e5327c13fa08befec406c9e7b43a90fa894ff8e1f70bba7787966d70d4
lighter-perp-btc-index a5bf71b82423a122227340119cf3ba5595e9f1e3ff838908a7e18da38c627b92 36716236b665def6a1efa14355808dda0958214c64c769f121c718e4316a8d24 9a369b4fcd44a4071ff617cd5a4dca9eca3833f3bded57b247ecf8f8f8249bdf
lighter-perp-btc-last 323f3997ca352f27b1dbec30b5b1a2ad2706ee7b06ad7ed63b7b4cc722c54a8d a8af2a253f5fb8e34d250046d8bd3de3c856abd9bf36680ae2a5d62e3a0dc894 9a369b4fcd44a4071ff617cd5a4dca9eca3833f3bded57b247ecf8f8f8249bdf
lighter-perp-btc-mark f054af8d713a5b5caeb6e0d19ee64038d616daf6f866a472a0e1cdb7e1a8b463 51355f7f540db6e8ea96d3f9677faa431490235e7b0102017bea2837056e256f 9a369b4fcd44a4071ff617cd5a4dca9eca3833f3bded57b247ecf8f8f8249bdf
`.trim().split("\n");

describe("canonical policy JSON", () => {
  it("sorts keys by UTF-16 code units and escapes only JSON string escapes", () => {
    const value = {
      "\ufb33": "letter", "😀": "emoji", "€": "currency", "\r": "control", "1": "ascii",
      "ö": "Latin", "\u0080": "control", array: ["<>/&", "`\n\u000f", -0, Number.MAX_SAFE_INTEGER],
      ordered: { 2: "two", 10: "ten" },
    };
    expect(canonicalJson(value)).toBe(
      '{"\\r":"control","1":"ascii","array":["<>/&","`\\n\\u000f",0,9007199254740991],"ordered":{"10":"ten","2":"two"},' +
      '"\u0080":"control","ö":"Latin","€":"currency","😀":"emoji","\ufb33":"letter"}',
    );
  });

  it("rejects duplicate decoded keys and invalid JSON before parsing", () => {
    for (const raw of [
      '{"a":1,"\\u0061":2}', '[{"😀":1,"\\ud83d\\ude00":2}]', '{"a":0,}', '[1,]', '1 2', "", " \t",
      "01", "--1", "1e", "2.", "+1", '"\\ud800"', '"\\udc00"', '"\ud800"', '"\\ud800\\u0061"', '"\n"',
    ]) {
      expect(() => parseStrictJson(raw), raw).toThrow(SyntaxError);
    }
    expect(parseStrictJson('{"__proto__":{"value":1}}')).toEqual(JSON.parse('{"__proto__":{"value":1}}'));
    expect(parseStrictJson('[0, -1.25, 1e2, "\\ud83d\\ude00", null]')).toEqual([0, -1.25, 100, "😀", null]);
  });

  it("rejects values that cannot appear in canonical policy JSON", () => {
    for (const value of [1.5, NaN, Infinity, 2 ** 53, -(2 ** 53), "\ud800", undefined, new Array(1)]) {
      expect(() => canonicalJson(value)).toThrow();
    }
    expect(canonicalJson([-(2 ** 53 - 1), 2 ** 53 - 1])).toBe("[-9007199254740991,9007199254740991]");
  });
});

describe("policy catalog", () => {
  it("matches the Go feed ID, policy hash, and request hash for all 18 policies", async () => {
    const first = getPolicyCatalog();
    expect(getPolicyCatalog()).toBe(first);
    const catalog = await first;
    expect(catalog.map(({ name, feedId, policyHash, requestHash }) => `${name} ${feedId} ${policyHash} ${requestHash}`))
      .toEqual(goCommitments);
    for (const entry of catalog) {
      expect(await computeFeedId(entry.name)).toBe(entry.feedId);
      expect(await findFeedByName(entry.name)).toBe(entry);
      expect(await findFeedByPolicyHash(entry.policyHash)).toBe(entry);
    }
    expect(getMeasurements().PCR0).toMatch(/^[0-9a-f]{96}$/);
  });

  it("writes the fixed headers, body length, and request target in Go order", async () => {
    const request = {
      method: "POST",
      url: "https://EXAMPLE.org:8443/a/../b%2Fz?x=2&z=%23",
      headers: { "z-last": [" first ", "second"], "content-type": "application/json", "a-first": "" },
      body: { z: "😀", a: 3 },
    } as const;
    const resolved = await resolveRequestAndHash({
      request: { ...request, headers: { ...request.headers, "z-last": [...request.headers["z-last"]] } },
    });
    expect(resolved.host).toBe("example.org");
    expect(resolved.port).toBe(8443);
    expect(new TextDecoder().decode(resolved.wireBytes)).toBe(
      "POST /a/../b%2Fz?x=2&z=%23 HTTP/1.1\r\nHost: example.org:8443\r\nUser-Agent: NanoFetch/2\r\n" +
      "Connection: close\r\nContent-Length: 18\r\nA-First: \r\nAccept-Encoding: identity\r\n" +
      'Content-Type: application/json\r\nZ-Last: first\r\nZ-Last: second\r\n\r\n{"a":3,"z":"😀"}',
    );
  });

  it("distinguishes a JSON null body from an absent body", async () => {
    const url = "https://EXAMPLE.org:443";
    const withBody = await resolveRequestAndHash({ request: { method: "POST", url, body: null } });
    const bodylessPost = await resolveRequestAndHash({ request: { method: "POST", url: "https://example.org/hook" } });
    const absent = await resolveRequestAndHash({ request: { method: "GET", url } });
    const decoder = new TextDecoder();
    expect(decoder.decode(withBody.wireBytes)).toContain("Content-Length: 4\r\nAccept-Encoding: identity\r\n\r\nnull");
    expect(decoder.decode(bodylessPost.wireBytes)).toBe(
      "POST /hook HTTP/1.1\r\nHost: example.org\r\nUser-Agent: NanoFetch/2\r\nConnection: close\r\n" +
      "Content-Length: 0\r\nAccept-Encoding: identity\r\n\r\n",
    );
    expect(bodylessPost.requestHash).toBe("962e2b98de128fc8fa87fde71b4a99bf423300adbd219ea8c167bab2f6294f87");
    expect(decoder.decode(absent.wireBytes)).toBe(
      "GET / HTTP/1.1\r\nHost: example.org\r\nUser-Agent: NanoFetch/2\r\nConnection: close\r\nAccept-Encoding: identity\r\n\r\n",
    );
  });

  it("rejects unknown fields, malformed output, input placeholders, and transport-owned headers", async () => {
    const feed = await findFeedByName("binance-spot-btcusdt-last");
    if (!feed) throw new Error("Missing test feed");
    const { policy } = feed;
    for (const invalid of [
      { ...policy, deprecated: true },
      { ...policy, output: [] },
      { ...policy, output: [{ name: "value", expr: "$", type: "bytes33" }] },
      { ...policy, time: { mode: "event" } },
      { ...policy, feedId: "0".repeat(64) },
      { ...policy, request: { ...policy.request, url: "https://example.org/{symbol}" } },
      { ...policy, request: { ...policy.request, body: "{symbol}" } },
      { ...policy, request: { ...policy.request, headers: { "x-test": "{symbol}" } } },
      { ...policy, request: { ...policy.request, headers: { "x-test": "value\r\n" } } },
      { ...policy, request: { ...policy.request, headers: { "X-Test": "a", "x-test": "b" } } },
      ...["HOST", "Content-Length", "transfer-encoding", "Connection", "accept-encoding", "User-Agent", "trailer", "upgrade", "expect"]
        .map((key) => ({ ...policy, request: { ...policy.request, headers: { [key]: "value" } } })),
      JSON.stringify(policy).replace('"version":1', '"version":1e0'),
      JSON.stringify(policy).replace('"version":1', '"version":1,"version":1'),
    ]) {
      await expect(validateAndHashPolicy(invalid)).rejects.toThrow();
    }
  });
});

function buildPayload(body: number[], flag = 1) {
  const raw = new Uint8Array(181 + body.length);
  const view = new DataView(raw.buffer);
  view.setUint16(0, 2);
  view.setBigUint64(130, 131n);
  view.setUint8(138, flag);
  view.setBigUint64(139, flag === 1 ? 127n : 0n);
  view.setUint16(179, body.length);
  raw.set(body, 181);
  return raw;
}

describe("canonical payload", () => {
  it("decodes the real archived AWS Nitro v2 observation and matches the Go digest", async () => {
    const envelope: ProverObserveEnvelope = JSON.parse(readFileSync(
      new URL("../../tee/verify/testdata/nitro-v2.json", import.meta.url), "utf8",
    ));
    const feed = await findFeedByName("hyperliquid-perp-btc-mark");
    const b64 = extractCanonicalPayloadB64(envelope);
    if (!feed || !b64) throw new Error("Missing Nitro fixture or policy");
    expect(extractCanonicalPayloadB64({ evidenceKind: "zk", rawEvidence: envelope })).toBe(b64);
    expect(extractCanonicalPayloadB64({ evidenceKind: "unrecognized" })).toBeNull();

    const decoded = await decodeCanonicalPayload(b64, feed.output);
    expect(decoded.header).toEqual({
      version: 2, feedId: feed.feedId, policyHash: feed.policyHash, requestHash: feed.requestHash,
      caBundleHash: "e356a5219f234da64b8589947e3a6f1ed9fc0906358c8d354d804bf3c0ff2f12",
      startedAtMs: 1796434289838, hasSourceTime: false, sourceTimestampMs: null,
      challenge: "39c13fc2ccace33f86ce3d808dc8756cfb34ba032ea368cca32f403d1351308d", resultLen: 16,
    });
    expect(decoded.values).toEqual({ markPrice: "4407800000000" });
    expect(decoded.formatted.markPrice).toEqual({ raw: "4407800000000", display: "44078.00000000", type: "u128", scale: 8 });
    expect(decoded.observationDigest).toBe("cc2e4d5806a997041e28c307366af7526021e7d6d69f1e04dbff57dd8d8132e6");
  });

  it("decodes every scalar width, lists, and nested structs without precision loss", async () => {
    const schema: OutputField[] = [];
    const expected: Record<string, unknown> = {};
    const body = [];
    for (const width of [8, 16, 32, 64, 128] as const) {
      schema.push({ name: `u${width}`, type: `u${width}` }, { name: `i${width}`, type: `i${width}`, scale: 2 });
      body.push(...new Array<number>(width / 8).fill(255), 128, ...new Array<number>(width / 8 - 1).fill(0));
      expected[`u${width}`] = ((1n << BigInt(width)) - 1n).toString();
      expected[`i${width}`] = (-(1n << BigInt(width - 1))).toString();
    }
    schema.push({ name: "record", type: "struct", fields: [
      { name: "addr", type: "address" },
      { name: "text", type: "utf8", maxLen: 2 },
      { name: "blob", type: "bytes", maxLen: 1 },
      { name: "tag", type: "bytes32" },
      { name: "flags", type: "list", maxLen: 2, items: { type: "bool" } },
    ] });
    body.push(...new Array<number>(20).fill(0xaa), 0, 2, 0xc3, 0xa9, 0, 1, 0x12, ...new Array<number>(32).fill(0x34), 0, 2, 1, 0);
    expected.record = { addr: "0x" + "aa".repeat(20), text: "é", blob: "0x12", tag: "0x" + "34".repeat(32), flags: [true, false] };
    const raw = buildPayload(body);
    const offsetRaw = new Uint8Array(raw.length + 3);
    offsetRaw.set(raw, 3);
    const decoded = await decodeCanonicalPayload(offsetRaw.subarray(3), schema);
    expect(decoded.values).toEqual(expected);
    expect(decoded.header).toMatchObject({ startedAtMs: 131, hasSourceTime: true, sourceTimestampMs: 127 });
    expect(decoded.formatted.i128?.display).toBe("-1701411834604692317316873037158841057.28");
    expect(formatScaledDecimal("-1", 8)).toBe("-0.00000001");
    expect(formatScaledDecimal("-0", 0)).toBe("0");
  });

  it("rejects malformed headers, truncated or trailing data, invalid UTF-8, and invalid booleans", async () => {
    const bool: OutputField[] = [{ name: "value", type: "bool" }];
    const payload = buildPayload([1]);
    for (const raw of [payload.subarray(0, 180), payload.subarray(0, 181), buildPayload([]), buildPayload([1, 1]),
      buildPayload([2]), buildPayload([1], 2)]) {
      await expect(decodeCanonicalPayload(raw, bool)).rejects.toThrow();
    }
    const badTime = buildPayload([1], 0);
    new DataView(badTime.buffer).setBigUint64(139, 1n);
    await expect(decodeCanonicalPayload(badTime, bool)).rejects.toThrow(/timestamp/i);
    await expect(decodeCanonicalPayload(buildPayload([0, 1, 0x80]), [{ type: "utf8" }])).rejects.toThrow();
    await expect(decodeCanonicalPayload(buildPayload([0, 2, 0x61, 0x62]), [{ type: "utf8", maxLen: 1 }]))
      .rejects.toThrow(/maxLen/);
    await expect(decodeCanonicalPayload("==x!", bool)).rejects.toThrow(/base64/);
  });
});

describe("nitro attestation verification", () => {
  it("verifies the real archived Nitro COSE_Sign1 document, chain, PCRs, and timing", async () => {
    const envelope: ProverObserveEnvelope = JSON.parse(readFileSync(
      new URL("../../tee/verify/testdata/nitro-v2.json", import.meta.url), "utf8",
    ));
    const feed = await findFeedByName("hyperliquid-perp-btc-mark");
    const b64 = extractCanonicalPayloadB64(envelope);
    if (!feed || !b64 || !envelope.attestationDoc) throw new Error("Missing Nitro fixture");
    const decoded = await decodeCanonicalPayload(b64, feed.output);
    const expectedPcrs = [
      BUNDLED_MEASUREMENTS.Measurements.PCR0,
      BUNDLED_MEASUREMENTS.Measurements.PCR1,
      BUNDLED_MEASUREMENTS.Measurements.PCR2,
    ] as const;

    const verified = await verifyNitroAttestationDoc(envelope.attestationDoc, {
      trustedRootPem: AWS_NITRO_ROOT_PEM,
      expectedPcrs,
      expectedUserDataHex: decoded.observationDigest,
    });
    expect(verified.timestampMs).toBe(1796434290163);
    expect(() => checkObservationTime(feed.policy, decoded.header, verified.timestampMs)).not.toThrow();
    expect(() => checkLiveFreshness(feed.policy, decoded.header, verified, {
      nowMs: 1796434290500, maxAgeMs: 60_000, maxSkewMs: 5_000,
    })).not.toThrow();
    expect(() => checkLiveFreshness(feed.policy, decoded.header, verified, {
      nowMs: verified.timestampMs + 60_001, maxAgeMs: 60_000, maxSkewMs: 5_000,
    })).toThrow(/freshness/i);
    expect(() => checkLiveFreshness(feed.policy, decoded.header, verified, {
      nowMs: verified.timestampMs - 6_000, maxAgeMs: 60_000, maxSkewMs: 5_000,
    })).toThrow(/skew/i);
    expect(() => checkLiveFreshness(feed.policy, decoded.header, verified, {
      nowMs: verified.validUntilMs + 1, maxAgeMs: 60_000, maxSkewMs: 5_000,
    })).toThrow(/validity/i);
    for (const badSkew of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(() => checkLiveFreshness(feed.policy, decoded.header, verified, {
        nowMs: 1796434290500, maxAgeMs: 60_000, maxSkewMs: badSkew,
      })).toThrow(/valid clock/i);
    }

    // Tampered signature byte must fail Web Crypto ECDSA P-384 verification.
    const bytes = Uint8Array.from(atob(envelope.attestationDoc), (char) => char.charCodeAt(0));
    bytes[bytes.length - 5] = (bytes[bytes.length - 5] ?? 0) ^ 0xff;
    const tamperedB64 = btoa(String.fromCharCode(...bytes));
    await expect(verifyNitroAttestationDoc(tamperedB64, {
      trustedRootPem: AWS_NITRO_ROOT_PEM, expectedPcrs, expectedUserDataHex: decoded.observationDigest,
    })).rejects.toThrow();

    // Wrong PCR0 or wrong userData must fail.
    await expect(verifyNitroAttestationDoc(envelope.attestationDoc, {
      trustedRootPem: AWS_NITRO_ROOT_PEM,
      expectedPcrs: ["0".repeat(96), expectedPcrs[1], expectedPcrs[2]],
      expectedUserDataHex: decoded.observationDigest,
    })).rejects.toThrow(/PCR0/);
    await expect(verifyNitroAttestationDoc(envelope.attestationDoc, {
      trustedRootPem: AWS_NITRO_ROOT_PEM,
      expectedPcrs,
      expectedUserDataHex: "0".repeat(64),
    })).rejects.toThrow(/digest/i);
    expect(() => checkObservationTime(feed.policy, decoded.header, decoded.header.startedAtMs + 60_000)).toThrow();
  });
});
