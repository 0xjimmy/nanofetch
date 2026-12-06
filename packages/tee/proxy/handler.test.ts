import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createProverProxy } from "./handler.ts";
import type { ProxyEvent, StreamTarget } from "./handler.ts";

function captureStream() {
  let statusCode = 0;
  let headers: Record<string, string> = {};
  const chunks: Buffer[] = [];
  let ended = false;
  const target: StreamTarget = {
    write(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    },
    end() {
      ended = true;
    },
  };
  const makeStream = (_base: StreamTarget, meta: { statusCode: number; headers: Record<string, string> }) => {
    statusCode = meta.statusCode;
    headers = meta.headers;
    return target;
  };
  return {
    base: target,
    makeStream,
    result: () => ({ statusCode, headers, ended, body: Buffer.concat(chunks).toString("utf8") }),
  };
}

describe("prover VPC streaming proxy", () => {
  it("rejects unauthorized requests and unknown routes", async () => {
    const proxy = createProverProxy({
      targetOrigin: "http://10.42.1.10:8080",
      token: "proxy-secret",
      fetchImpl: async () => new Response("ok"),
    });

    const unauth = captureStream();
    await proxy({ rawPath: "/health", requestContext: { http: { method: "GET" } } }, unauth.base);
    // Uses fallback without makeStream; test with makeStream:
    const c1 = captureStream();
    const proxyWithCapture = createProverProxy({
      targetOrigin: "http://10.42.1.10:8080",
      token: "proxy-secret",
      makeStream: c1.makeStream,
      fetchImpl: async () => new Response("ok"),
    });
    await proxyWithCapture({ rawPath: "/health", requestContext: { http: { method: "GET" } } }, c1.base);
    assert.equal(c1.result().statusCode, 401);

    const c2 = captureStream();
    const p2 = createProverProxy({
      targetOrigin: "http://10.42.1.10:8080",
      token: "proxy-secret",
      makeStream: c2.makeStream,
      fetchImpl: async () => new Response("ok"),
    });
    await p2({
      rawPath: "/admin",
      requestContext: { http: { method: "GET" } },
      headers: { Authorization: "Bearer proxy-secret" },
    }, c2.base);
    assert.equal(c2.result().statusCode, 404);
  });

  it("streams NDJSON responses from the private EC2 parent", async () => {
    const c = captureStream();
    let seenUrl = "";
    let seenAuth = "";
    const proxy = createProverProxy({
      targetOrigin: "http://10.42.1.10:8080",
      token: "proxy-secret",
      makeStream: c.makeStream,
      fetchImpl: async (input, init) => {
        seenUrl = String(input);
        seenAuth = new Headers(init?.headers).get("Authorization") ?? "";
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('{"event":"fetched","enclaveMs":120}\n'));
            controller.enqueue(encoder.encode('{"event":"heartbeat"}\n'));
            controller.enqueue(encoder.encode('{"event":"result","envelope":{}}\n'));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "application/x-ndjson" },
        });
      },
    });

    const event: ProxyEvent = {
      path: "/observe",
      httpMethod: "POST",
      headers: {
        authorization: "Bearer proxy-secret",
        accept: "application/x-ndjson",
        "content-type": "application/json",
      },
      body: JSON.stringify({ feed: "test" }),
    };
    await proxy(event, c.base);
    const res = c.result();
    assert.equal(seenUrl, "http://10.42.1.10:8080/observe");
    assert.equal(seenAuth, "Bearer proxy-secret");
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["Content-Type"], "application/x-ndjson");
    assert.equal(res.ended, true);
    assert.match(res.body, /"event":"fetched"/);
    assert.match(res.body, /"event":"heartbeat"/);
    assert.match(res.body, /"event":"result"/);
  });
});
