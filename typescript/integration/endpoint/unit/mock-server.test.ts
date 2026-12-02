import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import { toolPrompt } from "../scenarios/prompts.ts";
import { startMockProxy } from "../mock/server.ts";

const ONE_SHOT_REQUEST = {
  input: "Reply with exactly AA_MATRIX_ONE_SHOT_419. Do not call tools.",
  model: "gpt-5-mini-2025-08-07",
  store: false,
};

function oneShotFixture(text: string) {
  return {
    key: "one-shot",
    provider: "openai",
    responses: {
      "gpt-4o-mini": {
        body: {
          id: "resp_mock_fixture",
          model: "gpt-4o-mini",
          output: [
            { content: [{ text, type: "output_text" }], type: "message" },
          ],
        },
        status: 200,
      },
    },
    schema: "aa-router.endpoint-mock/v2",
    wire: "responses",
  };
}

const FIXTURES = {
  "openai/responses/one-shot": oneShotFixture("AA_MATRIX_ONE_SHOT_419"),
};

async function post(
  origin: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const response = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

test("replay mode serves fixtures and fails closed on unsupported requests", async () => {
  const proxy = await startMockProxy({ mode: "replay", fixtures: FIXTURES });
  try {
    const served = await post(proxy.origin, "/v1/responses", ONE_SHOT_REQUEST);
    assert.equal(served.status, 200);
    assert.equal(served.body.model, "gpt-5-mini-2025-08-07");
    // Serve-time templating mints a fresh response id per request.
    assert.match(served.body.id, /^resp_mock_/u);
    assert.notEqual(served.body.id, "resp_mock_fixture");

    const unknown = await post(proxy.origin, "/v1/responses", {
      input: "no scenario marker here",
      model: "gpt-5-mini-2025-08-07",
    });
    assert.equal(unknown.status, 501);
    assert.match(unknown.body.error.message, /no mock fixture/u);

    // A streaming request gets the same templated body as a synthesized SSE
    // transcript with the terminal event before [DONE].
    const streaming = await fetch(`${proxy.origin}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...ONE_SHOT_REQUEST, stream: true }),
    });
    assert.equal(streaming.status, 200);
    assert.match(streaming.headers.get("content-type") ?? "", /event-stream/u);
    const transcript = await streaming.text();
    assert.ok(
      transcript.indexOf('"response.completed"') < transcript.indexOf("[DONE]"),
    );
    assert.match(transcript, /AA_MATRIX_ONE_SHOT_419/u);

    // A provider wire with no fixture loaded still classifies but 501s with
    // its full coordinate, naming what to record.
    const chatMiss = await post(proxy.origin, "/v1/chat/completions", {
      messages: [
        {
          content:
            "Reply with exactly AA_MATRIX_ONE_SHOT_419. Do not call tools.",
          role: "user",
        },
      ],
      model: "gpt-5-mini-2025-08-07",
    });
    assert.equal(chatMiss.status, 501);
    assert.match(
      chatMiss.body.error.message,
      /openai\/chat-completions\/one-shot/u,
    );

    // A path outside the provider table is not an exchange at all.
    const wrongPath = await post(proxy.origin, "/v1/embeddings", {});
    assert.equal(wrongPath.status, 404);

    // A resident watch session hot-loads regenerated fixtures in place.
    proxy.setFixtures({
      "openai/responses/one-shot": oneShotFixture("SWAPPED_TEXT"),
    });
    const swapped = await post(proxy.origin, "/v1/responses", ONE_SHOT_REQUEST);
    assert.equal(swapped.body.output[0].content[0].text, "SWAPPED_TEXT");

    assert.equal(proxy.requestCount(), 5);
  } finally {
    await proxy.close();
  }
});

test("record mode streams provider SSE through and records the terminal body", async () => {
  const terminal = {
    id: "resp_streamed",
    model: "gpt-5-mini-2025-08-07",
    output: [
      {
        arguments: '{"command":"printf AA_MATRIX_TOOL_731"}',
        call_id: "call_1",
        id: "fc_1",
        name: "shell",
        type: "function_call",
      },
    ],
    status: "completed",
  };
  const frames =
    `data: ${JSON.stringify({ response: { id: "resp_streamed", output: [], status: "in_progress" }, type: "response.created" })}\n\n` +
    `data: ${JSON.stringify({ response: terminal, type: "response.completed" })}\n\n` +
    `data: [DONE]\n\n`;
  const upstream = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(frames);
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");

  const root = await mkdtemp(join(tmpdir(), "mock-record-stream-"));
  const recordingPath = join(root, "recordings.jsonl");
  const proxy = await startMockProxy({
    mode: "record",
    credentials: { OPENAI_API_KEY: "unit-test-upstream-key" },
    upstreamBases: {
      openai: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
    },
    recordingPath,
  });
  try {
    const response = await fetch(
      `${proxy.origin}/_upstream/api.openai.com/v1/responses`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer local-provider-stub",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          input:
            "Use the shell tool exactly once to run `printf AA_MATRIX_TOOL_731`.",
          model: "gpt-5-mini-2025-08-07",
          stream: true,
          tools: [{ name: "shell", type: "function" }],
        }),
      },
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /event-stream/u);
    // The client receives the upstream frames byte for byte.
    assert.equal(await response.text(), frames);

    // A streaming exchange's row lands just after the stream closes.
    let raw = "";
    for (let attempt = 0; attempt < 50 && raw === ""; attempt += 1) {
      raw = await readFile(recordingPath, "utf8").catch(() => "");
      if (raw === "") await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const rows = raw
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].scenario, "agent-tool");
    assert.equal(rows[0].streamed, true);
    assert.deepEqual(rows[0].response_body, terminal);
  } finally {
    await proxy.close();
    upstream.close();
    await rm(root, { force: true, recursive: true });
  }
});

test("record mode swaps credentials per wire and tees headerless rows", async () => {
  const seen: { authorization?: string; body: unknown; path?: string }[] = [];
  const upstream = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      seen.push({
        authorization: request.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
        path: request.url,
      });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ id: "resp_upstream", model: "gpt-5-mini-2025-08-07" }),
      );
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const upstreamBase = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const root = await mkdtemp(join(tmpdir(), "mock-record-"));
  const recordingPath = join(root, "recordings.jsonl");
  const proxy = await startMockProxy({
    mode: "record",
    credentials: { OPENAI_API_KEY: "unit-test-upstream-key" },
    upstreamBases: { openai: upstreamBase },
    recordingPath,
  });
  try {
    const relayed = await post(
      proxy.origin,
      "/_upstream/api.openai.com/v1/responses",
      ONE_SHOT_REQUEST,
      { authorization: "Bearer local-provider-stub" },
    );
    assert.equal(relayed.status, 200);
    assert.equal(relayed.body.id, "resp_upstream");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].authorization, "Bearer unit-test-upstream-key");
    assert.equal(seen[0].path, "/v1/responses");

    // The chat wire records under its own coordinates.
    const chat = await post(
      proxy.origin,
      "/_upstream/api.openai.com/v1/chat/completions",
      {
        messages: [
          {
            content:
              "Reply with exactly AA_MATRIX_ONE_SHOT_419. Do not call tools.",
            role: "user",
          },
        ],
        model: "gpt-4o-mini",
      },
      { authorization: "Bearer local-provider-stub" },
    );
    assert.equal(chat.status, 200);
    assert.equal(seen[1].path, "/v1/chat/completions");

    const rows = (await readFile(recordingPath, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].provider, "openai");
    assert.equal(rows[0].wire, "responses");
    assert.equal(rows[0].path, "/v1/responses");
    assert.equal(rows[0].scenario, "one-shot");
    assert.equal(rows[0].request_model, "gpt-5-mini-2025-08-07");
    assert.equal(rows[1].wire, "chat-completions");
    assert.equal(rows[1].request_model, "gpt-4o-mini");
    assert.ok(rows.every((row) => !("headers" in row)));
    assert.ok(
      !JSON.stringify(rows).includes("unit-test-upstream-key"),
      "the upstream key must never reach a recording",
    );

    // A provider-like inbound credential aborts instead of forwarding.
    const rejected = await post(
      proxy.origin,
      "/_upstream/api.openai.com/v1/responses",
      ONE_SHOT_REQUEST,
      { authorization: "Bearer sk-really-a-provider-key" },
    );
    assert.equal(rejected.status, 500);
    // So does anything other than the exact local placeholder.
    const impostor = await post(
      proxy.origin,
      "/_upstream/api.openai.com/v1/responses",
      ONE_SHOT_REQUEST,
      { authorization: "Bearer some-other-token" },
    );
    assert.equal(impostor.status, 500);
    assert.match(impostor.body.error.message, /placeholder/u);
    assert.equal(seen.length, 2);
  } finally {
    await proxy.close();
    upstream.close();
    await rm(root, { force: true, recursive: true });
  }
});

test("replay refuses failed tool output even when a post-tool fixture exists", async () => {
  const proxy = await startMockProxy({
    mode: "replay",
    fixtures: {
      "openai/responses/agent-post-tool": {
        ...oneShotFixture("AA_MATRIX_TOOL_731; 97 is prime"),
        key: "agent-post-tool",
      },
    },
  });
  try {
    const body = (output: string) => ({
      model: "gpt-4o-mini",
      input: [
        { role: "user", content: toolPrompt() },
        { type: "function_call_output", call_id: "c", output },
      ],
    });
    assert.equal(
      (await post(proxy.origin, "/v1/responses", body("AA_MATRIX_TOOL_731")))
        .status,
      200,
    );
    for (const output of [
      "Operation not permitted",
      "failed command: printf AA_MATRIX_TOOL_731",
      JSON.stringify({
        output: "AA_MATRIX_TOOL_731",
        metadata: { exit_code: 127 },
      }),
    ]) {
      assert.equal(
        (await post(proxy.origin, "/v1/responses", body(output))).status,
        501,
      );
    }
  } finally {
    await proxy.close();
  }
});
