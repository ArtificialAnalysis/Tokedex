import { fixtureValue } from "./fixture-values.ts";
import assert from "node:assert/strict";
import { test } from "vitest";
import { deflateSync, gzipSync, zstdCompressSync } from "node:zlib";

import {
  SYNTHETIC_IMAGE_SHA256,
  assertClosedReceipt,
} from "../clients/compiled-client-driver.ts";
import { runPreflight } from "../run/preflight.ts";
import { targetFromEnvironment } from "../run/target.ts";
import {
  DEVELOPER_BEARER,
  bearerFromAuthorization,
  bearerMatches,
  mintDeveloperBearer,
} from "../targets/bearer.ts";

import {
  closedAnthropicObservation,
  closedResponsesObservation,
  startCompiledClientObserverProxy,
} from "../targets/compiled-client.ts";
import { startTarget } from "../targets/index.ts";
import type { NativeObservation } from "../targets/compiled-client.ts";

const COMMIT = "c".repeat(40);
// Nothing listens here: a target under test must never reach a provider.
const DEAD_PROXY = "http://127.0.0.1:9";

test("bound compiled client ingress rejects a different route before forwarding", async () => {
  let forwards = 0;
  const proxy = await startCompiledClientObserverProxy({
    gatewayUrl: DEAD_PROXY,
    observations: [],
    route: {
      ...ROUTE_FIXTURE,
      path: "/v1/responses",
      publicModelId: "openai/gpt-5.6-luna",
      clientDialectId: "openai.responses",
      providerDialectId: "openai.responses",
    },
    fetchImpl: async () => {
      forwards++;
      throw new Error("must not forward");
    },
  });
  try {
    const response = await responseRequest(proxy, {
      model: "wrong",
      input: "hello",
    });
    assert.equal(response.status, 502);
    assert.equal(forwards, 0);
  } finally {
    await proxy.stop();
  }
});

function responseRequest(
  proxy: { baseUrl: string },
  body: unknown,
  encoding: string | undefined = undefined,
) {
  return fetch(`${proxy.baseUrl}/v1/responses`, {
    body: body instanceof Uint8Array ? new Uint8Array(body) : String(body),
    headers: {
      "content-encoding": String(encoding),
      "content-type": "application/json",
    },
    method: "POST",
  });
}

test("the compiled observer proxy bounds decoding and forwards exact encoded bytes", async () => {
  const payload = Buffer.from(
    JSON.stringify({
      input: "synthetic",
      model: "gpt-5.6-luna",
      prompt_cache_key: "cache-key",
      prompt_cache_retention: "24h",
    }),
  );
  for (const [encoding, encode] of [
    ["gzip", gzipSync],
    ["deflate", deflateSync],
    ["zstd", zstdCompressSync],
  ] as [string, (input: Buffer) => Buffer][]) {
    const observations: NativeObservation[] = [];
    const encoded = encode(payload);
    const proxy = await startCompiledClientObserverProxy({
      gatewayUrl: "http://synthetic-gateway.invalid",
      observations,
      fetchImpl: async (_url, init) => {
        assert.equal(
          new Headers(fixtureValue(init).headers).get("content-encoding"),
          encoding,
        );
        assert.deepEqual(requestBytes(init), encoded);
        observations.push({
          targetId: "openai.responses",
          toolResultIds: [],
          cache: closedResponsesObservation(
            JSON.parse(payload.toString("utf8")),
          ).cache,
        });
        return new Response("ok", { status: 200 });
      },
    });
    try {
      const result = await responseRequest(proxy, encoded, encoding);
      assert.equal(result.status, 200);
      assert.equal(await result.text(), "ok");
    } finally {
      await proxy.stop();
    }
  }

  for (const [body, encoding] of [
    [Buffer.from("{}"), "br"],
    [Buffer.alloc(2_000_001), "identity"],
    [
      gzipSync(Buffer.from(JSON.stringify({ input: "x".repeat(2_000_001) }))),
      "gzip",
    ],
  ] as [Buffer, string][]) {
    const observations: NativeObservation[] = [];
    const proxy = await startCompiledClientObserverProxy({
      gatewayUrl: "http://synthetic-gateway.invalid",
      observations,
      fetchImpl: async () => {
        throw new Error("invalid ingress must not forward");
      },
    });
    try {
      assert.equal((await responseRequest(proxy, body, encoding)).status, 502);
      assert.equal(observations.length, 0);
    } finally {
      await proxy.stop();
    }
  }
});

test("the observer proxy rejects missing, duplicate, and mutated native cache observations", async () => {
  const request = {
    input: "synthetic",
    model: "gpt-5.6-luna",
    prompt_cache_key: "cache-key",
    prompt_cache_retention: "24h",
  };
  for (const mutate of [
    () => undefined,
    (cache) => ({ ...cache, keySha256: "0".repeat(64) }),
    (cache) => ({ ...cache, retention: "0".repeat(64) }),
    (cache) => [cache],
  ] as ((
    cache: ReturnType<typeof closedResponsesObservation>["cache"],
  ) => unknown)[]) {
    const observations: NativeObservation[] = [];
    const proxy = await startCompiledClientObserverProxy({
      gatewayUrl: "http://synthetic-gateway.invalid",
      observations,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(requestBytes(init).toString("utf8"));
        observations.push({
          targetId: "openai.responses",
          toolResultIds: [],
          // @ts-expect-error Deliberately malformed native cache exercises runtime rejection.
          cache: mutate(closedResponsesObservation(body).cache),
        });
        return new Response("ok", { status: 200 });
      },
    });
    try {
      assert.equal(
        (await responseRequest(proxy, JSON.stringify(request))).status,
        502,
        "a native cache deletion or mutation must reject at the forwarding boundary",
      );
    } finally {
      await proxy.stop();
    }
  }

  const observations: NativeObservation[] = [];
  const proxy = await startCompiledClientObserverProxy({
    gatewayUrl: "http://synthetic-gateway.invalid",
    observations,
    fetchImpl: async () => new Response("ok", { status: 200 }),
  });
  try {
    assert.equal(
      (await responseRequest(proxy, JSON.stringify(request))).status,
      502,
      "a successful upstream result with zero native observations must reject",
    );
  } finally {
    await proxy.stop();
  }

  const duplicateObservations: NativeObservation[] = [];
  const duplicateProxy = await startCompiledClientObserverProxy({
    gatewayUrl: "http://synthetic-gateway.invalid",
    observations: duplicateObservations,
    fetchImpl: async (_url, init) => {
      const cache = closedResponsesObservation(
        JSON.parse(requestBytes(init).toString("utf8")),
      ).cache;
      duplicateObservations.push(
        { targetId: "openai.responses", toolResultIds: [], cache },
        { targetId: "openai.responses", toolResultIds: [], cache },
      );
      return new Response("ok", { status: 200 });
    },
  });
  try {
    assert.equal(
      (await responseRequest(duplicateProxy, JSON.stringify(request))).status,
      502,
      "a successful upstream result with two native observations must reject",
    );
  } finally {
    await duplicateProxy.stop();
  }

  const anthroObservations: NativeObservation[] = [];
  const anthroProxy = await startCompiledClientObserverProxy({
    gatewayUrl: "http://synthetic-gateway.invalid",
    observations: anthroObservations,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(requestBytes(init).toString("utf8"));
      anthroObservations.push({
        targetId: "anthropic.messages",
        toolResultIds: [],
        cache: closedAnthropicObservation({
          messages: body.messages,
          system: [
            { cache_control: { type: "ephemeral", ttl: "5m" }, text: "moved" },
          ],
        }).cache,
      });
      return new Response("ok", { status: 200 });
    },
  });
  try {
    const moved = await fetch(`${anthroProxy.baseUrl}/v1/messages`, {
      body: JSON.stringify({
        messages: [{ content: "synthetic", role: "user" }],
        model: "claude-sonnet-5",
        system: [
          { cache_control: { type: "ephemeral", ttl: "1h" }, text: "original" },
        ],
      }),
      headers: { connection: "close", "content-type": "application/json" },
      method: "POST",
    });
    assert.equal(
      moved.status,
      502,
      "moving or changing Anthropic cache fields must reject",
    );
  } finally {
    await anthroProxy.stop();
  }
});

test("the observer proxy rejects overlap and aborts forwarded inference", async () => {
  const observations: NativeObservation[] = [];
  let forwardedSignal: AbortSignal | undefined;
  let started: () => void = () => {
    throw new Error("start resolver was not initialized");
  };
  let signalAborted: () => void = () => {
    throw new Error("abort resolver was not initialized");
  };
  const upstreamStarted = new Promise((resolve) => {
    started = () => resolve(undefined);
  });

  const forwardedAbort = new Promise((resolve) => {
    signalAborted = () => resolve(undefined);
  });
  const proxy = await startCompiledClientObserverProxy({
    gatewayUrl: "http://synthetic-gateway.invalid",
    observations,
    fetchImpl: async (_url, init) => {
      forwardedSignal = fixtureValue(fixtureValue(init).signal);
      forwardedSignal.addEventListener("abort", signalAborted, { once: true });
      observations.push({
        targetId: "openai.responses",
        toolResultIds: [],
        cache: closedResponsesObservation(
          JSON.parse(requestBytes(init).toString("utf8")),
        ).cache,
      });
      started();
      return new Response(
        new ReadableStream({
          start(stream) {
            stream.enqueue(new TextEncoder().encode("streaming"));
          },
        }),
        { status: 200 },
      );
    },
  });
  try {
    const controller = new AbortController();
    const first = fetch(`${proxy.baseUrl}/v1/responses`, {
      body: JSON.stringify({ input: "first", model: "gpt-5.6-luna" }),
      headers: { connection: "close", "content-type": "application/json" },
      method: "POST",
      signal: controller.signal,
    });
    await upstreamStarted;
    const second = await responseRequest(
      proxy,
      JSON.stringify({ input: "second", model: "gpt-5.6-luna" }),
    );
    assert.equal(second.status, 429);
    await second.text();
    const firstResponse = await first;
    const reader = fixtureValue(firstResponse.body).getReader();
    await reader.read();
    await reader.cancel();
    controller.abort();
    await Promise.race([
      forwardedAbort,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("client abort did not reach forwarding")),
          250,
        ),
      ),
    ]);
    assert.equal(fixtureValue(forwardedSignal).aborted, true);
  } finally {
    await proxy.stop();
  }
});

test("minted bearers use the developer grammar and compare in constant time", () => {
  const bearer = mintDeveloperBearer();
  assert.match(bearer, DEVELOPER_BEARER);
  assert.notEqual(bearer, mintDeveloperBearer());
  assert.equal(bearerMatches(bearer, bearer), true);
  assert.equal(bearerMatches(`${bearer}x`, bearer), false);
  assert.equal(bearerMatches(undefined, bearer), false);
  assert.equal(bearerFromAuthorization(`Bearer ${bearer}`), bearer);
  assert.equal(bearerFromAuthorization("bearer   token"), "token");
  assert.equal(bearerFromAuthorization("Basic abc"), undefined);
  assert.equal(bearerFromAuthorization(undefined), undefined);
});

/**
 * A Node gateway target must pass the router preflight exactly as the local
 * Worker does, with its own auth envelope. The proxy origin is dead, so the
 * probes never leave the gateway; the preflight only sends invalid bodies.
 */
test("the public gateway target passes compiled discovery and authentication preflight", async () => {
  const target = await startTarget("gateway", {
    commitSha: COMMIT,
    providerProxyOrigin: DEAD_PROXY,
  });
  try {
    assert.equal(target.kind, "gateway");
    assert.equal(target.providerMode, "proxy");
    const resolved = targetFromEnvironment({
      AA_ROUTER_INTEGRATION_BASE_URL: target.baseUrl,
      AA_ROUTER_INTEGRATION_TARGET_KIND: "gateway",
    });
    const preflight = await runPreflight({
      target: fixtureValue(resolved),
      apiKey: target.bearer,
    });
    assert.deepEqual(preflight.errors, []);
    assert.deepEqual(preflight.release, {
      commit_sha: COMMIT,
      environment: "local",
    });
    const forged = await fetch(`${target.baseUrl}/v1/responses`, {
      body: JSON.stringify({ input: "hi", model: "aa/fast" }),
      headers: {
        authorization: `Bearer ${mintDeveloperBearer()}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
    assert.equal(forged.status, 401);
  } finally {
    await target.stop();
  }
});

test("the Anthropic observer requires fixture history, exact Read request, and nested image bytes", () => {
  const fixtureImagePath = "/safe/fixture-image.png";
  const observation = (body: Record<string, unknown>) =>
    closedAnthropicObservation(body, fixtureImagePath);
  const valid: {
    messages: { role: string; content: Record<string, unknown>[] }[];
  } = {
    messages: [
      {
        content: [
          {
            text: "COMPILED_REVIEW_TURN_1: Review the boundary-check diff and inspect the expected-output image with the permitted local tool. Report the defect; do not edit files. Diff: /safe/boundary-check.diff. Image: /safe/fixture-image.png.",
            type: "text",
          },
        ],
        role: "user",
      },
      {
        content: [
          {
            id: "toolu_compiled_fixture_image",
            input: { file_path: fixtureImagePath },
            name: "Read",
            type: "tool_use",
          },
        ],
        role: "assistant",
      },
      {
        content: [
          {
            content: [
              {
                source: {
                  data: "iVBORw0KGgoAAAANSUhEUgAAAIAAAAAyCAIAAAAbXkTiAAABiElEQVR4nO2a0W3DMAxEM0Qn6Tjdf4+0QH8cEGKPEkXKzTv4SzqRlJ5DJ0YeT9SqR3cB7y4ANOsFwMfn189lTXb8d+R6KXGiuWyWUUYlrxJhvf5oLgAEatuRKwxgxZOVayXmyvh1NismAADwV5z11pELILrWrxwA9wTgH81pLcivPBpnrn4A/C8Ac56sXNGYKzXMrR01IusHwEkArFUPdC8ASrOaixAdB8BknI0A1hNcP4b2sqv02ZFTqc1fq8TRo+kZARDYux4tAQCqEQCaNXwIRz9iegPxZxWPkmWlhVaOA6B5PO2HmBInyxMd1z36TpVbU/EDYDj7FgCU9qLHP+3mUM4NAMmeBAD+0dRv0oe0L++cZ3QbAaDIkwDAD3rCJk/Im9UeAZDsAQAAALAVwHXEfzz6ntFsFLZSf6UHAHcGgOoFgGalvY6e8yAANKv0j1lgsAJAswDQLAA0a/J1tO/xnXWbu4MA0KwtLWgkAFgBoFlFADj6kQDQrI1fQ3nwKgJAs3gd3axvQzkgaqDebeoAAAAASUVORK5CYII=",
                  media_type: "image/png",
                  type: "base64",
                },
                type: "image",
              },
            ],
            tool_use_id: "toolu_compiled_fixture_image",
            type: "tool_result",
          },
        ],
        role: "user",
      },
    ],
  };
  const observedContinuation = observation(valid);
  assert.equal(observedContinuation.continuation, true);
  assert.deepEqual(observedContinuation.image, {
    bytes: 449,
    mime: "image/png",
    sha256: SYNTHETIC_IMAGE_SHA256,
  });
  assert.equal(
    observation({
      ...valid,
      messages: valid.messages.map((message) => ({
        ...message,
        content: message.content.map((part) =>
          part.type === "tool_use"
            ? { ...part, input: { file_path: "/wrong/fixture-image.png" } }
            : part,
        ),
      })),
    }).continuation,
    false,
  );
  assert.equal(
    observation({
      ...valid,
      messages: valid.messages.map((message) => ({
        ...message,
        content: message.content.map((part) =>
          part.type === "tool_result"
            ? { ...part, content: "arbitrary" }
            : part,
        ),
      })),
    }).continuation,
    false,
  );
  assert.equal(
    observation({ ...valid, messages: valid.messages.slice(1) }).continuation,
    false,
  );
  const receipt = [
    {
      continuation: false,
      model: "claude-sonnet-5",
      stream: true,
      targetId: "anthropic.messages",
      toolCallIds: [],
      toolResultIds: [],
    },
    {
      ...observedContinuation,
      image: observedContinuation.image,
      model: "claude-sonnet-5",
      stream: true,
      targetId: "anthropic.messages",
    },
    {
      continuation: true,
      model: "claude-sonnet-5",
      stream: true,
      targetId: "anthropic.messages",
      toolCallIds: [],
      toolResultIds: [],
    },
    {
      continuation: true,
      model: "claude-sonnet-5",
      stream: true,
      targetId: "anthropic.messages",
      toolCallIds: [],
      toolResultIds: [],
    },
    {
      continuation: true,
      model: "claude-sonnet-5",
      stream: true,
      targetId: "anthropic.messages",
      toolCallIds: [],
      toolResultIds: [],
    },
  ];
  assert.doesNotThrow(() =>
    assertClosedReceipt({
      client: "claude",
      image: {
        bytes: 449,
        mime: "image/png",
        sha256: SYNTHETIC_IMAGE_SHA256,
      },
      observations: receipt,
      sessionId: "claude_fixture",
      turnRanges: [
        { start: 0, end: 3 },
        { start: 3, end: 4 },
        { start: 4, end: 5 },
      ],
    }),
  );
  const wrongTool = {
    ...valid,
    messages: valid.messages.map((message) => ({
      ...message,
      content: message.content.map((part) =>
        part.type === "tool_use" ? { ...part, name: "WrongTool" } : part,
      ),
    })),
  };
  const missingImageBytes = {
    ...valid,
    messages: valid.messages.map((message) => ({
      ...message,
      content: message.content.map((part) =>
        part.type === "tool_result"
          ? {
              ...part,
              content: [
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/png" },
                },
              ],
            }
          : part,
      ),
    })),
  };
  assert.equal(
    observation(missingImageBytes).continuation,
    false,
    "a Claude image-only tool result without bytes must not prove continuity",
  );
  const unrelatedGoodImage = {
    ...valid,
    messages: valid.messages
      .map((message) => ({
        ...message,
        content: message.content.map((part) =>
          part.type === "tool_result"
            ? { ...part, content: [{ type: "text", text: "Read completed" }] }
            : part,
        ),
      }))
      .concat({
        role: "user",
        content: [
          {
            tool_use_id: "toolu_unrelated",
            type: "tool_result",
            content: fixtureContent(valid.messages[2].content[0]),
          },
        ],
      }),
  };
  assert.equal(observation(unrelatedGoodImage).continuation, true);
  assert.equal(
    observation(unrelatedGoodImage).imageFromLinkedToolResult,
    false,
    "an unrelated image must not satisfy the linked Read image proof",
  );
  for (const resumedTurn of [3, 4]) {
    assert.equal(
      observation(wrongTool).continuation,
      false,
      `wrong tool name must not prove resumed turn ${resumedTurn + 1}`,
    );
    assert.throws(
      () =>
        assertClosedReceipt({
          client: "claude",
          image: {
            bytes: 449,
            mime: "image/png",
            sha256: SYNTHETIC_IMAGE_SHA256,
          },
          observations: receipt.map((value, index) =>
            index === resumedTurn
              ? { ...value, continuation: observation(wrongTool).continuation }
              : value,
          ),
          sessionId: "claude_fixture",
          turnRanges: [
            { start: 0, end: 3 },
            { start: 3, end: 4 },
            { start: 4, end: 5 },
          ],
        }),
      /without prior native fixture state/u,
      `wrong tool name must reject resumed turn ${resumedTurn + 1} receipt`,
    );
  }
});

function requestBytes(init: RequestInit | undefined): Buffer {
  const body = fixtureValue(init).body;
  assert.ok(
    typeof body === "string" || body instanceof Uint8Array,
    "forwarded fixture body must contain exact bytes",
  );
  return Buffer.from(body);
}
function fixtureContent(value: unknown): unknown {
  assert.ok(value !== null && typeof value === "object" && "content" in value);
  return value.content;
}
const ROUTE_FIXTURE = {
  id: "fixture",
  client: "claude",
  groupId: "fixture",
  nativeOperationId: "messages",
  sourceCommit: COMMIT,
  deploymentId: "fixture",
  upstreamModelId: "fixture",
  operationId: "messages",
  compiledConfigurationDigest: "sha256:fixture",
  compiledConfigurationRevision: "fixture",
  groupSnapshotSha256: "fixture",
};
