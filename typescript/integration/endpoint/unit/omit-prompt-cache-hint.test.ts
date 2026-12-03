import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { classifyExchange } from "../mock/classify.ts";
import { startMockProxy } from "../mock/server.ts";

const DIGEST =
  "89a4fdd0930e18b71d17cfd6ea73fdcd681ec2734c15aaf815a8a11011981e55";

function gatewayBody(model: string) {
  return {
    input: [
      {
        content: [
          {
            text: "Reply with exactly AA_MATRIX_ONE_SHOT_419.",
            type: "input_text",
          },
        ],
        role: "user",
        type: "message",
      },
    ],
    instructions: "You are a coding agent.",
    metadata: { nested: { prompt_cache_key: DIGEST } },
    model,
    prompt_cache_key: DIGEST,
    store: false,
  };
}

/** One recorded exchange; the upstream echoes any cache hint it receives. */
async function recordOne(
  host: string,
  provider: string,
  model: string,
  optIn: boolean,
) {
  const received: Record<string, unknown>[] = [];
  const upstream = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      received.push(body);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: "resp_1",
          model,
          output: [],
          ...(body.prompt_cache_key === undefined
            ? {}
            : { prompt_cache_key: body.prompt_cache_key }),
        }),
      );
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const root = await mkdtemp(join(tmpdir(), "omit-prompt-cache-hint-"));
  const recordingPath = join(root, "recordings.jsonl");
  const credential = provider === "xai" ? "XAI_API_KEY" : "OPENAI_API_KEY";
  const proxy = await startMockProxy({
    mode: "record",
    credentials: { [credential]: "unit-test-upstream-key" },
    upstreamBases: {
      [provider]: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
    },
    recordingPath,
    ...(optIn ? { omitXaiResponsesPromptCacheHint: true } : {}),
  });
  try {
    const response = await fetch(
      `${proxy.origin}/_upstream/${host}/v1/responses`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer local-provider-stub",
          "content-type": "application/json",
        },
        body: JSON.stringify(gatewayBody(model)),
      },
    );
    assert.equal(response.status, 200);
    await response.json();
    const rows = (await readFile(recordingPath, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.equal(rows.length, 1);
    assert.equal(received.length, 1);
    return { received: received[0]!, row: rows[0] };
  } finally {
    await proxy.close();
    upstream.close();
    await rm(root, { force: true, recursive: true });
  }
}

function withoutHint(body: Record<string, unknown>) {
  const { prompt_cache_key: _omitted, ...rest } = body;
  return rest;
}

test("the gateway record lane forwards and records an xAI Responses exchange without its top-level cache hint, and nothing else changes", async () => {
  const { received, row } = await recordOne(
    "api.x.ai",
    "xai",
    "fixture-model",
    true,
  );
  const expected = withoutHint(gatewayBody("fixture-model"));
  // Parity excluding only the omitted hint: what the provider received and both
  // recorded request fields are the gateway's body minus that one key.
  assert.deepEqual(received, expected);
  assert.deepEqual(row.request_body, expected);
  assert.deepEqual(row.sent_request_body, expected);
  // The nested value is not the hint and stays.
  assert.equal(row.request_body.metadata.nested.prompt_cache_key, DIGEST);
  // With no hint sent, the provider has none to echo.
  assert.equal(Object.hasOwn(row.response_body, "prompt_cache_key"), false);
  // Classification, which keys the fixtures, ignores the hint.
  assert.equal(
    row.scenario,
    classifyExchange("responses", gatewayBody("fixture-model")) ?? null,
  );
});

test("the opt-in leaves every other provider's exchange exactly as sent", async () => {
  const { received, row } = await recordOne(
    "api.openai.com",
    "openai",
    "gpt-5-mini-2025-08-07",
    true,
  );
  assert.deepEqual(received, gatewayBody("gpt-5-mini-2025-08-07"));
  assert.deepEqual(row.request_body, gatewayBody("gpt-5-mini-2025-08-07"));
  assert.equal(row.response_body.prompt_cache_key, DIGEST);
});

test("without the opt-in, as run-capture records, an xAI exchange keeps its hint everywhere", async () => {
  const { received, row } = await recordOne(
    "api.x.ai",
    "xai",
    "fixture-model",
    false,
  );
  assert.deepEqual(received, gatewayBody("fixture-model"));
  assert.deepEqual(row.request_body, gatewayBody("fixture-model"));
  assert.deepEqual(row.sent_request_body, gatewayBody("fixture-model"));
  assert.equal(row.response_body.prompt_cache_key, DIGEST);
});

test("the opt-in is refused outside record mode", async () => {
  await assert.rejects(
    startMockProxy({
      mode: "replay",
      fixtures: {},
      omitXaiResponsesPromptCacheHint: true,
    }),
    /record mode only/u,
  );
});
