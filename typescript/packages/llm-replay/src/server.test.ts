import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { test } from "vitest";

import type { JsonRecord } from "./json.js";
import { startMockProxy } from "./server.js";

const IDLE_MS = 6_000;

test(
  "record deadlines cover stalled headers and bodies, settle once and isolate the next cell",
  async () => {
    for (const stall of ["headers", "body"]) {
      let calls = 0;
      const upstream = createServer((request, response) => {
        request.resume();
        if (++calls === 1) {
          if (stall === "body") {
            response.writeHead(200, { "content-type": "application/json" });
            response.write("{");
          }
          const timer = setTimeout(() => response.end('{"late":true}'), 400);
          response.once("close", () => clearTimeout(timer));
        } else {
          response.writeHead(200, { "content-type": "application/json" });
          response.end('{"next":true}');
        }
      });
      upstream.listen(0, "127.0.0.1");
      await once(upstream, "listening");
      const rows: JsonRecord[] = [];
      const settled: unknown[][] = [];
      const proxy = await startMockProxy({
        mode: "record",
        upstreamTimeoutMs: 100,
        credentials: { OPENAI_API_KEY: "synthetic-upstream-only" },
        upstreamBases: {
          openai: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
        },
        recordingPath: "/dev/null",
        appendRecording: async (_path, row) => {
          rows.push(row);
        },
        classify: () => "only",
        serve: () => undefined,
        spend: {
          reserve: async () => ({
            settle: async (status, body) => {
              settled.push([status, body]);
            },
          }),
        },
      });
      const post = () =>
        fetch(`${proxy.origin}/_upstream/api.openai.com/v1/responses`, {
          method: "POST",
          headers: { authorization: "Bearer local-provider-stub" },
          body: JSON.stringify({ model: "synthetic-model", input: "READY" }),
          signal: AbortSignal.timeout(1000),
        });
      try {
        const first = await post();
        assert.ok(first.status >= 500, stall);
        await first.text();
        await proxy.drain();
        assert.equal(rows.length, 0, stall);
        assert.equal(settled.length, 1, stall);
        const second = await post();
        assert.equal(second.status, 200);
        assert.deepEqual(await second.json(), { next: true });
        await proxy.drain();
        await new Promise((resolve) => setTimeout(resolve, 450));
        assert.equal(rows.length, 1, stall);
        assert.deepEqual(rows[0]!.response_body, { next: true });
        assert.equal(settled.length, 2, stall);
      } finally {
        await proxy.close();
        upstream.closeAllConnections();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
      }
    }
  },
);

/**
 * A pooled client (workerd is the one that matters here) reuses an idle
 * connection long after Node's 5 s keep-alive default would have closed it;
 * the reused socket then resets under the client. The idle wait has to
 * outlast that default for the test to mean anything.
 */
test(
  "the replay server keeps an idle connection open past the Node keep-alive default",
  async () => {
    const fixture = {
      schema: "test",
      provider: "openai",
      wire: "responses",
      key: "only",
      responses: { unary: { status: 200, body: { ok: true } } },
    };
    const proxy = await startMockProxy({
      mode: "replay",
      fixtures: { "openai/responses/only": fixture },
      classify: () => "only",
      serve: () => ({ status: 200, body: { ok: true } }),
    });
    const { port } = new URL(proxy.origin);
    const socket = connect(Number(port), "127.0.0.1");
    try {
      await once(socket, "connect");
      const request = () =>
        socket.write(
          "POST /v1/responses HTTP/1.1\r\nHost: localhost\r\ncontent-length: 2\r\nconnection: keep-alive\r\n\r\n{}",
        );
      request();
      const [first] = await once(socket, "data");
      assert.match(String(first), /^HTTP\/1\.1 200 OK/u);
      await new Promise((resolveWait) => setTimeout(resolveWait, IDLE_MS));
      assert.equal(socket.destroyed, false);
      request();
      const [second] = await once(socket, "data");
      assert.match(String(second), /^HTTP\/1\.1 200 OK/u);
      assert.equal(proxy.requestCount(), 2);
    } finally {
      socket.destroy();
      await proxy.close();
    }
  },
);

test("a take drains the fallback serves so a later pass starts empty", async () => {
  const fixture = {
    schema: "test",
    provider: "openai",
    wire: "responses",
    key: "only",
    responses: { "gpt-4o-mini": { status: 200, body: { ok: true } } },
  };
  const proxy = await startMockProxy({
    mode: "replay",
    fixtures: { "openai/responses/only": fixture },
    classify: () => "only",
    serve: () => ({
      status: 200,
      body: { ok: true },
      fallbackFrom: "gpt-4o-mini",
    }),
  });
  try {
    const response = await fetch(`${proxy.origin}/v1/responses`, {
      method: "POST",
      body: JSON.stringify({ model: "gpt-5.6-luna" }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(proxy.takeFallbackServes(), [
      {
        fixture: "openai/responses/only",
        requestedModel: "gpt-5.6-luna",
        servedModel: "gpt-4o-mini",
      },
    ]);
    assert.deepEqual(proxy.takeFallbackServes(), []);
  } finally {
    await proxy.close();
  }
});

const ONE_SHOT = {
  schema: "test",
  provider: "openai",
  wire: "chat-completions",
  key: "one-shot",
  responses: {
    "gpt-4o-mini": {
      status: 200,
      body: {
        choices: [{ message: { content: "served" }, finish_reason: "stop" }],
      },
    },
  },
};

async function faultProxy(
  intercept: NonNullable<Parameters<typeof startMockProxy>[0]["intercept"]>,
) {
  return startMockProxy({
    mode: "replay",
    fixtures: { "openai/chat-completions/one-shot": ONE_SHOT },
    classify: () => "one-shot",
    serve: () => ({
      status: 200,
      body: {
        id: "chatcmpl-1",
        object: "chat.completion",
        model: "gpt-4o-mini",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "served" },
            finish_reason: "stop",
          },
        ],
      },
    }),
    intercept,
    ledger: (id) => ({ id }),
  });
}

test("the replay double answers an intercepted request with its fault", async () => {
  const seen: unknown[] = [];
  const proxy = await faultProxy((request) => {
    seen.push({ deployment: request.deployment, model: request.model });
    return request.deployment === "a"
      ? { kind: "status", status: 429, body: { error: { code: "rate_limit" } } }
      : undefined;
  });
  const post = (path: string) =>
    fetch(`${proxy.origin}${path}`, {
      method: "POST",
      body: JSON.stringify({ model: "gpt-4o-mini" }),
    });
  try {
    const faulted = await post("/_deployment/a/v1/chat/completions");
    assert.equal(faulted.status, 429);
    assert.deepEqual(await faulted.json(), { error: { code: "rate_limit" } });
    // The tags are stripped before the wire is matched.
    const served = await post(
      "/_deployment/b/_upstream/api.openai.com/v1/chat/completions",
    );
    assert.equal(served.status, 200);
    assert.deepEqual(seen, [
      { deployment: "a", model: "gpt-4o-mini" },
      { deployment: "b", model: "gpt-4o-mini" },
    ]);
    const ledger = await fetch(`${proxy.origin}/_ledger/cell-1`);
    assert.deepEqual(await ledger.json(), { id: "cell-1" });
  } finally {
    await proxy.close();
  }
});

test("a reset fault drops the connection, before or after the first answer text", async () => {
  let fault: "reset" | "reset-after-first-content" = "reset";
  const proxy = await faultProxy(() => ({ kind: fault }));
  try {
    await assert.rejects(
      fetch(`${proxy.origin}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: "gpt-4o-mini" }),
      }),
    );
    fault = "reset-after-first-content";
    const response = await fetch(`${proxy.origin}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "gpt-4o-mini", stream: true }),
    });
    assert.equal(response.status, 200);
    const reader = response.body?.getReader();
    assert.ok(reader !== undefined);
    let received = "";
    await assert.rejects(async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) throw new Error("stream ended cleanly instead of resetting");
        received += new TextDecoder().decode(value);
      }
    }, /terminated|reset|closed|other side/iu);
    // The answer had begun, so the reset lands after commitment.
    assert.match(received, /"content":"served"/u);
    assert.doesNotMatch(received, /\[DONE\]/u);
  } finally {
    await proxy.close();
  }
});

test("a stalled request is never answered", async () => {
  const proxy = await faultProxy(() => ({ kind: "stall" }));
  try {
    await assert.rejects(
      fetch(`${proxy.origin}/v1/chat/completions`, {
        method: "POST",
        body: JSON.stringify({ model: "gpt-4o-mini" }),
        signal: AbortSignal.timeout(300),
      }),
      /timeout|aborted/iu,
    );
  } finally {
    void proxy.close().catch(() => undefined);
  }
});

test("a request tagged for another host never reaches a wire that shares its path", async () => {
  const replay = await faultProxy(() => undefined);
  const forwarded: string[] = [];
  const upstream = await startMockProxy({
    mode: "replay",
    fixtures: { "openai/chat-completions/one-shot": ONE_SHOT },
    classify: () => "one-shot",
    serve: () => {
      forwarded.push("served");
      return { status: 200, body: { ok: true } };
    },
  });
  const record = await startMockProxy({
    mode: "record",
    credentials: { OPENAI_API_KEY: "unit-test-upstream-key" },
    upstreamBases: { openai: upstream.origin },
    recordingPath: "/dev/null",
    appendRecording: async () => undefined,
    classify: () => "one-shot",
    serve: () => undefined,
  });
  const post = (origin: string, path: string) =>
    fetch(`${origin}${path}`, {
      method: "POST",
      headers: { authorization: "Bearer local-provider-stub" },
      body: JSON.stringify({ model: "grok-4" }),
    });
  try {
    for (const origin of [replay.origin, record.origin]) {
      // Together's chat path is OpenAI's, and no wire serves Together; its
      // tag keeps it off OpenAI's wire.
      const foreign = await post(
        origin,
        "/_upstream/api.together.xyz/v1/chat/completions",
      );
      assert.equal(foreign.status, 404);
      assert.match(
        ((await foreign.json()) as { error: { message: string } }).error
          .message,
        /serves no POST \/v1\/chat\/completions/u,
      );
    }
    // Recording forwards a tagged request only; an untagged one could be
    // anyone's.
    const untagged = await post(record.origin, "/v1/chat/completions");
    assert.equal(untagged.status, 400);
    assert.match(
      ((await untagged.json()) as { error: { message: string } }).error.message,
      /tagged with their upstream host/u,
    );
    assert.deepEqual(forwarded, []);
    const tagged = await post(
      record.origin,
      "/_upstream/api.openai.com/v1/chat/completions",
    );
    assert.equal(tagged.status, 200);
    assert.deepEqual(forwarded, ["served"]);
  } finally {
    await Promise.all([replay.close(), record.close(), upstream.close()]);
  }
});

test("a replay mismatch is served, recorded, and handed over once", async () => {
  const proxy = await startMockProxy({
    mode: "replay",
    fixtures: { "openai/chat-completions/one-shot": ONE_SHOT },
    classify: () => "one-shot",
    serve: () => ({
      status: 200,
      body: { ok: true },
      mismatch: "the recording cannot answer this request",
    }),
  });
  try {
    const response = await fetch(`${proxy.origin}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "gpt-4o-mini" }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(proxy.takeReplayMismatches(), [
      {
        fixture: "openai/chat-completions/one-shot",
        reason: "the recording cannot answer this request",
        requestedModel: "gpt-4o-mini",
      },
    ]);
    assert.deepEqual(proxy.takeReplayMismatches(), []);
  } finally {
    await proxy.close();
  }
});

test("recording keeps the provider's encrypted reasoning byte for byte", async () => {
  const reasoning = {
    encrypted_content: "gAAAA-provider-bytes",
    id: "rs_1",
    summary: [],
    type: "reasoning",
  };
  const upstreamBody = {
    id: "resp_1",
    model: "gpt-5-mini-2025-08-07",
    object: "response",
    output: [reasoning],
    status: "completed",
  };
  const upstream = await startMockProxy({
    mode: "replay",
    fixtures: {
      "openai/responses/one-shot": {
        key: "one-shot",
        provider: "openai",
        responses: {},
        schema: "test",
        wire: "responses",
      },
    },
    classify: () => "one-shot",
    serve: () => ({ status: 200, body: upstreamBody }),
  });
  const rows: JsonRecord[] = [];
  const record = await startMockProxy({
    mode: "record",
    credentials: { OPENAI_API_KEY: "unit-test-upstream-key" },
    upstreamBases: { openai: upstream.origin },
    recordingPath: "/dev/null",
    appendRecording: async (_path, row) => {
      rows.push(row);
    },
    classify: () => "one-shot",
    serve: () => undefined,
  });
  try {
    // No `include`: serving would withhold it, but recording never does.
    const response = await fetch(
      `${record.origin}/_upstream/api.openai.com/v1/responses`,
      {
        method: "POST",
        headers: { authorization: "Bearer local-provider-stub" },
        body: JSON.stringify({ input: "hi", model: "gpt-5-mini-2025-08-07" }),
      },
    );
    assert.equal(response.status, 200);
    assert.deepEqual(
      ((await response.json()) as { output: unknown[] }).output,
      [reasoning],
    );
    assert.deepEqual((rows[0]?.response_body as { output: unknown[] }).output, [
      reasoning,
    ]);
  } finally {
    await Promise.all([record.close(), upstream.close()]);
  }
});

test("recording forwards the gateway's Anthropic version and betas upstream, and nothing else of the caller's", async () => {
  const seen: IncomingHttpHeaders[] = [];
  const upstream = createServer((request, response) => {
    seen.push(request.headers);
    request.resume();
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ id: "msg_1", type: "message", content: [] }));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const { port } = upstream.address() as AddressInfo;
  const record = await startMockProxy({
    mode: "record",
    credentials: { ANTHROPIC_API_KEY: "unit-test-upstream-key" },
    upstreamBases: { anthropic: `http://127.0.0.1:${port}` },
    recordingPath: "/dev/null",
    appendRecording: async () => undefined,
    classify: () => "one-shot",
    serve: () => undefined,
  });
  try {
    const response = await fetch(
      `${record.origin}/_upstream/api.anthropic.com/v1/messages`,
      {
        method: "POST",
        headers: {
          "x-api-key": "local-provider-stub",
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "context-management-2025-06-27,effort-2025-11-24",
          "x-tokedex-trace": "caller-only",
        },
        body: JSON.stringify({ model: "claude-sonnet-5", messages: [] }),
      },
    );
    assert.equal(response.status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.["x-api-key"], "unit-test-upstream-key");
    assert.equal(seen[0]?.["anthropic-version"], "2023-06-01");
    assert.equal(
      seen[0]?.["anthropic-beta"],
      "context-management-2025-06-27,effort-2025-11-24",
    );
    assert.equal(seen[0]?.["x-tokedex-trace"], undefined);
  } finally {
    await record.close();
    upstream.close();
  }
});

test("fault injection is refused in record mode", async () => {
  await assert.rejects(
    startMockProxy({
      mode: "record",
      recordingPath: "/dev/null",
      appendRecording: async () => undefined,
      classify: () => undefined,
      serve: () => undefined,
      intercept: () => undefined,
    }),
    /replay-only/u,
  );
});

test("a record exchange refused for a harness credential is handed over once", async () => {
  const record = await startMockProxy({
    mode: "record",
    credentials: {},
    recordingPath: "/dev/null",
    appendRecording: async () => undefined,
    classify: () => "one-shot",
    serve: () => undefined,
  });
  try {
    const response = await fetch(
      `${record.origin}/_upstream/api.openai.com/v1/chat/completions`,
      {
        method: "POST",
        headers: { authorization: "Bearer local-provider-stub" },
        body: JSON.stringify({ model: "gpt-5" }),
      },
    );
    assert.equal(response.status, 500);
    assert.deepEqual(record.takeRecordRefusals(), [
      "no recorder credential loaded for OPENAI_API_KEY",
    ]);
    assert.deepEqual(record.takeRecordRefusals(), []);
  } finally {
    await record.close();
  }
});

test("a templated-slot wire forwards the real slot value, records the template, and hands the value over for redaction", async () => {
  const synthetic = "0123456789abcdef0123456789abcdef";
  const real = "feedfacefeedfacefeedfacefeedface";
  const template = "/client/v4/accounts/%7Baccount%7D/ai/v1/chat/completions";
  const seen: string[] = [];
  const upstream = createServer((request, response) => {
    seen.push(request.url ?? "");
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ id: "chatcmpl-1", object: "chat.completion", model: "invented/model", choices: [] }));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const { PROVIDER_WIRES } = await import("./wires.js");
  const seed = PROVIDER_WIRES.find((entry) => entry.provider === "cloudflare")!;
  const rows: { row: JsonRecord; secrets: readonly string[] }[] = [];
  const record = await startMockProxy({
    mode: "record",
    credentials: { CLOUDFLARE_WORKERS_AI_API_KEY: "unit-test-upstream-key-0123456789" },
    providerWires: [{
      ...seed,
      match: (url: URL) => (url.pathname.split("/").includes(synthetic) ? {} : undefined),
      templatePath: (pathname: string) => pathname.split("/").map((segment) => segment === synthetic ? "%7Baccount%7D" : segment).join("/"),
      resolvePath: (pathname: string) => pathname.split("/").map((segment) => segment === "%7Baccount%7D" ? real : segment).join("/"),
      forwardBase: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      recordedOrigin: "https://api.cloudflare.com",
      sensitiveValues: [real],
    }],
    recordingPath: "/dev/null",
    appendRecording: async (_path, row, secrets) => {
      rows.push({ row, secrets });
    },
    classify: () => "one-shot",
    serve: () => undefined,
  });
  try {
    const response = await fetch(`${record.origin}/_upstream/api.cloudflare.com/client/v4/accounts/${synthetic}/ai/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer local-provider-stub" },
      body: JSON.stringify({ model: "invented/model", messages: [] }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(seen, [`/client/v4/accounts/${real}/ai/v1/chat/completions`]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.row.path, template);
    assert.equal(rows[0]!.row.effective_upstream_origin, "https://api.cloudflare.com");
    assert.ok(!JSON.stringify(rows[0]!.row).includes(real) && !JSON.stringify(rows[0]!.row).includes(synthetic));
    assert.ok(rows[0]!.secrets.includes(real), "the real slot value is redacted from the row like a key");
  } finally {
    upstream.close();
    await record.close();
  }
});

test("a slot-bearing reply reaches the gateway scrubbed, buffered or streamed, and an encoded echo fails the exchange unrecorded", async () => {
  const synthetic = "0123456789abcdef0123456789abcdef";
  const real = "feedfacefeedfacefeedfacefeedface";
  const perCharacter = [...real].map((character) => `%${character.charCodeAt(0).toString(16)}`).join("");
  const upstream = createServer((request, response) => void (async () => {
    let text = "";
    for await (const chunk of request) text += String(chunk);
    const { stream, encoded } = JSON.parse(text) as { stream?: boolean; encoded?: boolean };
    if (stream === true) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "invented/model", choices: [{ index: 0, delta: { content: `acct ${real.toUpperCase()}` }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ id: "c1", object: "chat.completion", model: "invented/model", choices: [], note: encoded === true ? perCharacter : real }));
  })());
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const { PROVIDER_WIRES } = await import("./wires.js");
  const seed = PROVIDER_WIRES.find((entry) => entry.provider === "cloudflare")!;
  const rows: JsonRecord[] = [];
  const record = await startMockProxy({
    mode: "record",
    credentials: { CLOUDFLARE_WORKERS_AI_API_KEY: "unit-test-upstream-key-0123456789" },
    providerWires: [{
      ...seed,
      match: (url: URL) => (url.pathname.split("/").includes(synthetic) ? {} : undefined),
      templatePath: (pathname: string) => pathname.replace(synthetic, "%7Baccount%7D"),
      resolvePath: (pathname: string) => pathname.replace("%7Baccount%7D", real),
      forwardBase: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      recordedOrigin: "https://api.cloudflare.com",
      sensitiveValues: [real],
    }],
    recordingPath: "/dev/null",
    appendRecording: async (_path, row) => {
      rows.push(row);
    },
    classify: () => "one-shot",
    serve: () => undefined,
  });
  const send = (body: JsonRecord) => fetch(`${record.origin}/_upstream/api.cloudflare.com/client/v4/accounts/${synthetic}/ai/v1/chat/completions`, {
    method: "POST", headers: { authorization: "Bearer local-provider-stub" }, body: JSON.stringify({ model: "invented/model", messages: [], ...body }),
  });
  try {
    for (const body of [{}, { stream: true }]) {
      const response = await send(body);
      assert.equal(response.status, 200);
      const handed = await response.text();
      assert.ok(handed.includes("[redacted]") && !handed.toLowerCase().includes(real), "the gateway gets the reply without the slot value");
    }
    assert.equal(rows.length, 2);
    assert.ok(!JSON.stringify(rows).toLowerCase().includes(real));
    const encoded = await send({ encoded: true });
    assert.equal(encoded.status, 500);
    assert.ok(!(await encoded.text()).includes(perCharacter));
    assert.equal(rows.length, 2, "nothing is recorded for the refused exchange");
    assert.deepEqual(record.takeRecordRefusals(), ["recorder-exchange-failure"]);
  } finally {
    upstream.close();
    await record.close();
  }
});

test("a slot value split across two streamed deltas fails the exchange before the gateway can reassemble it", async () => {
  const synthetic = "0123456789abcdef0123456789abcdef";
  const real = "feedfacefeedfacefeedfacefeedface";
  const chunk = (content: string, finish: string | null) =>
    `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "invented/model", choices: [{ index: 0, delta: { content }, finish_reason: finish }] })}\n\n`;
  const upstream = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`${chunk(real.slice(0, 16), null)}${chunk(real.slice(16), "stop")}data: [DONE]\n\n`);
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const { PROVIDER_WIRES } = await import("./wires.js");
  const seed = PROVIDER_WIRES.find((entry) => entry.provider === "cloudflare")!;
  const rows: JsonRecord[] = [];
  const record = await startMockProxy({
    mode: "record",
    credentials: { CLOUDFLARE_WORKERS_AI_API_KEY: "unit-test-upstream-key-0123456789" },
    providerWires: [{
      ...seed,
      match: (url: URL) => (url.pathname.split("/").includes(synthetic) ? {} : undefined),
      templatePath: (pathname: string) => pathname.replace(synthetic, "%7Baccount%7D"),
      resolvePath: (pathname: string) => pathname.replace("%7Baccount%7D", real),
      forwardBase: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      recordedOrigin: "https://api.cloudflare.com",
      sensitiveValues: [real],
    }],
    recordingPath: "/dev/null",
    appendRecording: async (_path, row) => {
      rows.push(row);
    },
    classify: () => "one-shot",
    serve: () => undefined,
  });
  try {
    const response = await fetch(`${record.origin}/_upstream/api.cloudflare.com/client/v4/accounts/${synthetic}/ai/v1/chat/completions`, {
      method: "POST", headers: { authorization: "Bearer local-provider-stub" }, body: JSON.stringify({ model: "invented/model", messages: [], stream: true }),
    });
    assert.equal(response.status, 500);
    const handed = await response.text();
    assert.ok(!handed.includes(real.slice(0, 16)) && !handed.includes(real.slice(16)), "neither half reaches the gateway");
    assert.equal(rows.length, 0);
    assert.deepEqual(record.takeRecordRefusals(), ["recorder-exchange-failure"]);
  } finally {
    upstream.close();
    await record.close();
  }
});
