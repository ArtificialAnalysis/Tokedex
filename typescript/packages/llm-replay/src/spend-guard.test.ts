import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "vitest";

import { startMockProxy } from "./server.js";
import type { SpendGuard } from "./server.js";

const COMPLETION = {
  id: "chatcmpl-1", object: "chat.completion", created: 1, model: "host-model",
  choices: [{ index: 0, message: { role: "assistant", content: "Hi" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
};

test("GenerateContent records the final capped generationConfig observed upstream", async () => {
  let observed: unknown;
  let recorded: Record<string, unknown> | undefined;
  const upstream = createServer((request, response) => void (async () => {
    let text = "";
    for await (const chunk of request) text += chunk;
    observed = JSON.parse(text);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ candidates: [] }));
  })());
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  assert.ok(address !== null && typeof address === "object");
  const original = { contents: [{ parts: [{ text: "hello" }] }] };
  const proxy = await startMockProxy({
    mode: "record", recordingPath: "recording.jsonl",
    credentials: { GOOGLE_AI_API_KEY: "obvious-placeholder" },
    upstreamBases: { google: `http://127.0.0.1:${address.port}` },
    appendRecording: async (_path, row) => { recorded = row; },
    classify: () => "only", serve: () => undefined,
    spend: { reserve: async (call) => ({
      forward: { ...call.body, generationConfig: { maxOutputTokens: 2048 } },
      settle: async () => undefined,
    }) },
  });
  try {
    const response = await fetch(`${proxy.origin}/_upstream/generativelanguage.googleapis.com/v1beta/models/synthetic:generateContent`, {
      method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": "local-provider-stub" }, body: JSON.stringify(original),
    });
    assert.equal(response.status, 200);
    await response.text();
    assert.deepEqual(observed, { ...original, generationConfig: { maxOutputTokens: 2048 } });
    assert.deepEqual(recorded?.["sent_request_body"], observed);
    assert.deepEqual(recorded?.["request_body"], original);
  } finally {
    await proxy.close(); upstream.close();
  }
});

test("a refused call is answered by name and never forwarded, and each forwarded call settles with its answer", async () => {
  let forwarded = 0;
  const upstream = createServer((_request, response) => {
    forwarded += 1;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(COMPLETION));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  assert.ok(address !== null && typeof address === "object");
  const settled: unknown[] = [];
  let allowance = 2;
  const spend: SpendGuard = {
    reserve: async (call) => {
      assert.equal(call.provider, "xai");
      assert.equal(call.model, "host-model");
      if (allowance === 0) return { refused: "spend stop reached" };
      allowance -= 1;
      return { settle: async (status, body) => { settled.push([status, body]); } };
    },
  };
  const proxy = await startMockProxy({
    mode: "record",
    recordingPath: "recording.jsonl",
    credentials: { XAI_API_KEY: "xai-real-key" },
    upstreamBases: { xai: `http://127.0.0.1:${address.port}` },
    appendRecording: async () => undefined,
    classify: () => "only",
    serve: () => undefined,
    spend,
  });
  try {
    const call = () => fetch(`${proxy.origin}/_upstream/api.x.ai/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer local-provider-stub", "content-type": "application/json" },
      body: JSON.stringify({ model: "host-model" }),
    });
    for (let index = 0; index < 2; index += 1) {
      const response = await call();
      assert.equal(response.status, 200);
      await response.text();
    }
    for (let index = 0; index < 3; index += 1) {
      const refused = await call();
      assert.equal(refused.status, 503);
      assert.match(await refused.text(), /spend-stop/u);
    }
    assert.equal(forwarded, 2, "nothing is forwarded after the guard refuses");
    assert.deepEqual(settled, [[200, COMPLETION], [200, COMPLETION]]);
  } finally {
    await proxy.close();
    upstream.close();
  }
  await assert.rejects(
    startMockProxy({ mode: "replay", fixtures: {}, classify: () => undefined, serve: () => undefined, spend }),
    /the spend guard is record-only/u,
  );
});

test("the guard's body is what is forwarded, the caller's is what is recorded, and a broken stream still settles", async () => {
  const seen: unknown[] = [];
  const upstream = createServer((request, response) => void (async () => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const sent = JSON.parse(text) as Record<string, unknown>;
    seen.push(sent);
    if (sent["stream"] === true) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write('data: {"id":"c","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"H"}}]}\n\n');
      setTimeout(() => response.destroy(), 20);
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(COMPLETION));
  })());
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  assert.ok(address !== null && typeof address === "object");
  const settled: unknown[] = [];
  const rows: Record<string, unknown>[] = [];
  const spend: SpendGuard = {
    reserve: async (call) => ({
      forward: { ...call.body, max_completion_tokens: 16_000 },
      settle: async (status, body) => { settled.push([status, body]); },
    }),
  };
  const proxy = await startMockProxy({
    mode: "record",
    recordingPath: "recording.jsonl",
    credentials: { XAI_API_KEY: "xai-real-key" },
    upstreamBases: { xai: `http://127.0.0.1:${address.port}` },
    appendRecording: async (_path, row) => { rows.push(row); },
    classify: () => "only",
    serve: () => undefined,
    spend,
  });
  const post = (body: Record<string, unknown>) => fetch(`${proxy.origin}/_upstream/api.x.ai/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: "Bearer local-provider-stub", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  try {
    const plain = await post({ model: "host-model" });
    assert.equal(plain.status, 200);
    await plain.text();
    assert.deepEqual(seen[0], { model: "host-model", max_completion_tokens: 16_000 });
    assert.deepEqual(rows[0]?.["request_body"], { model: "host-model" });
    assert.deepEqual(rows[0]?.["sent_request_body"], seen[0]);
    const broken = await post({ model: "host-model", stream: true }).then((response) => response.text()).catch(() => "");
    assert.equal(typeof broken, "string");
    for (let wait = 0; wait < 50 && settled.length < 2; wait += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(settled, [[200, COMPLETION], [200, undefined]]);
  } finally {
    await proxy.close();
    upstream.close();
  }
});
