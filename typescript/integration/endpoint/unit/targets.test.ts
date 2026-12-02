import { fixtureValue } from "./fixture-values.ts";
import { CompiledProviderConfigurationSchema } from "@tokedex/provider-configuration";
import assert from "node:assert/strict";
import { test } from "vitest";
import { deflateSync, gzipSync, zstdCompressSync } from "node:zlib";

import {
  SYNTHETIC_IMAGE_SHA256,
  SYNTHETIC_REVIEW_DIFF,
  SYNTHETIC_REVIEW_DIFF_SHA256,
  SYNTHETIC_TERMINAL_TEXT,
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
  COMPILED_CLIENT_MODELS,
  closedAnthropicObservation,
  closedResponsesObservation,
  startCompiledClientObserverProxy,
} from "../targets/compiled-client.ts";
import { createInstalledCompiledGatewayAuthority } from "../targets/compiled-gateway-dist.ts";
import { startTarget } from "../targets/index.ts";
import type { NativeObservation } from "../targets/compiled-client.ts";

const COMMIT = "c".repeat(40);
// Nothing listens here: a target under test must never reach a provider.
const DEAD_PROXY = "http://127.0.0.1:9";

test("all four cross-client routes reach their exact native text fixtures", async () => {
  for (const [routeId, client] of [
    ["codex-anthropic", "codex"],
    ["codex-google", "codex"],
    ["claude-openai", "claude"],
    ["claude-google", "claude"],
  ]) {
    for (const stream of [false, true]) {
      const target = await startTarget("compiled-client", {
        commitSha: COMMIT,
        routeId,
        client,
      });
      try {
        const body = {
          model: fixtureValue(target.route).publicModelId,
          stream,
          ...(client === "codex"
            ? { input: "synthetic cross text" }
            : {
                max_tokens: 32,
                messages: [{ role: "user", content: "synthetic cross text" }],
              }),
        };
        const reply = await fetch(
          `${target.baseUrl}${fixtureValue(target.route).path}`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${target.bearer}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          },
        );
        const wire = await reply.text();
        assert.equal(reply.status, 200, `${routeId}/${stream}: ${wire}`);
        assert.ok(
          wire.includes(SYNTHETIC_TERMINAL_TEXT[0]),
          `${routeId}/${stream}: ${wire}`,
        );
        assert.ok(
          !wire.includes('"error"') && !wire.includes('"response.failed"'),
          `${routeId}/${stream}: ${wire}`,
        );
        if (stream)
          assert.ok(
            wire.includes(
              client === "codex" ? '"response.completed"' : '"message_stop"',
            ),
            `${routeId}/${stream}: ${wire}`,
          );
        assert.equal(target.nativeObservations.length, 1);
        assert.equal(
          target.nativeObservations[0].targetId,
          fixtureValue(target.route).providerDialectId,
        );
        assert.equal(
          target.nativeObservations[0].model,
          fixtureValue(target.route).upstreamModelId,
        );
        assert.equal(target.nativeObservations[0].stream, stream);
      } finally {
        await target.stop();
      }
    }
  }
});

test("Google client fixture requires the exact diff result before issuing image Read", async () => {
  const diffPath = "/safe/boundary-check.diff";
  const imagePath = "/safe/expected-output.png";
  const target = await startTarget("compiled-client", {
    commitSha: COMMIT,
    routeId: "claude-google",
    client: "claude",
    fixtureDiffPath: diffPath,
    fixtureDiffSha256: SYNTHETIC_REVIEW_DIFF_SHA256,
    fixtureImagePath: imagePath,
  });
  const messages: { role: string; content: unknown }[] = [
    {
      role: "user",
      content:
        "COMPILED_REVIEW_TURN_1: Review the boundary-check diff and inspect the expected-output image with the permitted local tool. Report the defect; do not edit files.",
    },
  ];
  const post = () =>
    fetch(`${target.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${target.bearer}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: fixtureValue(target.route).publicModelId,
        max_tokens: 64,
        messages,
        tools: [
          {
            name: "Read",
            input_schema: {
              type: "object",
              properties: { file_path: { type: "string" } },
              required: ["file_path"],
            },
          },
        ],
      }),
    });
  try {
    const first = await post();
    const firstBody = await first.json();
    assert.equal(first.status, 200, JSON.stringify(firstBody));
    assert.equal(firstBody.content[0].input.file_path, diffPath);
    messages.push(
      { role: "assistant", content: firstBody.content },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: firstBody.content[0].id,
            content: SYNTHETIC_REVIEW_DIFF,
          },
        ],
      },
    );
    const second = await post();
    const secondBody = await second.json();
    assert.equal(second.status, 200, JSON.stringify(secondBody));
    assert.equal(secondBody.content[0].input.file_path, imagePath);
    assert.equal(target.nativeObservations.length, 2);
    messages.push(
      { role: "assistant", content: secondBody.content },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: secondBody.content[0].id,
            content: [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: "aW1hZ2U=",
                },
              },
            ],
          },
        ],
      },
    );
    for (let turn = 0; turn < 3; turn++) {
      const reply = await post();
      const body = await reply.json();
      assert.equal(reply.status, 200, JSON.stringify(body));
      assert.equal(body.content[0].text, SYNTHETIC_TERMINAL_TEXT[turn]);
      assert.equal(
        fixtureValue(target.nativeObservations.at(-1)).continuation,
        true,
      );
      assert.equal(
        fixtureValue(target.nativeObservations.at(-1))
          .imageFromLinkedToolResult,
        true,
      );
      assert.equal(
        fixtureValue(fixtureValue(target.nativeObservations.at(-1)).image)
          .bytes,
        5,
      );
      messages.push(
        { role: "assistant", content: body.content },
        { role: "user", content: `synthetic followup ${turn + 2}` },
      );
    }
    assert.equal(target.nativeObservations.length, 5);
  } finally {
    await target.stop();
  }
});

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
    (cache) => undefined,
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

test("the selectable compiled client target serves only reviewed native models through its injected transport", async () => {
  const target = await startTarget("compiled-client", { commitSha: COMMIT });
  try {
    assert.equal(target.kind, "compiled-client");
    assert.equal(target.providerMode, "synthetic-native-transport");
    assert.equal(target.sourceCommit, COMMIT);
    assert.match(
      target.compiledAuthority.contentDigest,
      /^sha256:[0-9a-f]{64}$/u,
    );
    assert.match(target.compiledAuthority.revision, /^sha256:[0-9a-f]{64}$/u);
    assert.equal(target.nativeObservations.length, 0);

    const claude = await fetch(`${target.baseUrl}/v1/messages`, {
      body: JSON.stringify({
        max_tokens: 32,
        messages: [{ content: "Claude fixture turn", role: "user" }],
        model: "anthropic/claude-sonnet-5",
      }),
      headers: {
        "anthropic-version": "2023-06-01",
        authorization: `Bearer ${target.bearer}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
    assert.equal(claude.status, 200, await claude.text());

    const codex = await fetch(`${target.baseUrl}/v1/responses`, {
      body: JSON.stringify({
        input: "Codex fixture turn",
        model: "openai/gpt-5.6-luna",
      }),
      headers: {
        authorization: `Bearer ${target.bearer}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
    assert.equal(codex.status, 200, await codex.text());

    assert.deepEqual(
      target.nativeObservations,
      [
        {
          continuation: false,
          method: "POST",
          model: "claude-sonnet-5",
          stream: false,
          targetId: "anthropic.messages",
          toolCallIds: [],
          toolResultIds: [],
          turn: 1,
        },
        {
          continuation: false,
          issuedResponseId: "resp_synthetic_compiled_client_1",
          method: "POST",
          model: "gpt-5.6-luna",
          stream: false,
          targetId: "openai.responses",
          toolCallIds: [],
          toolResultIds: [],
          turn: 2,
        },
      ],
      "each public native contract must reach exactly its reviewed injected transport",
    );

    // A model the installed authority serves on Responses but the key was not
    // granted: a key granted every installed Group would let it through.
    const ungranted = CompiledProviderConfigurationSchema.parse(
      createInstalledCompiledGatewayAuthority().authority.input,
    ).deploymentGroups.find(
      (group) =>
        group.enabled === true &&
        group.discovery?.listed === true &&
        group.addressable !== false &&
        !group.publicModelId.startsWith("aa/") &&
        group.operation.clientDialectId === "openai.responses" &&
        !COMPILED_CLIENT_MODELS.includes(group.publicModelId),
    )?.publicModelId;
    assert.ok(
      ungranted,
      "the installed authority lists no addressable, non-aa/* Responses Group outside COMPILED_CLIENT_MODELS",
    );
    const denied = await fetch(`${target.baseUrl}/v1/responses`, {
      body: JSON.stringify({
        input: "must not dispatch",
        model: ungranted,
      }),
      headers: {
        authorization: `Bearer ${target.bearer}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
    assert.equal(denied.status, 403);
    assert.equal(
      target.nativeObservations.length,
      2,
      "a model denied by the restricted virtual key must not reach native transport",
    );
  } finally {
    await target.stop();
  }
});

test("the compiled target advances from the diff read only after its exact result digest", async () => {
  const diffPath = "/safe/boundary-check.diff";
  const target = await startTarget("compiled-client", {
    commitSha: COMMIT,
    fixtureDiffPath: diffPath,
    fixtureDiffSha256: SYNTHETIC_REVIEW_DIFF_SHA256,
    fixtureImagePath: "/safe/expected-output.png",
  });
  const request = async (content: unknown) =>
    fetch(`${target.baseUrl}/v1/messages`, {
      body: JSON.stringify({
        max_tokens: 32,
        messages: content,
        model: "anthropic/claude-sonnet-5",
        tools: [
          {
            name: "Read",
            description: "Read the approved fixture only.",
            input_schema: {
              type: "object",
              properties: { file_path: { type: "string" } },
              required: ["file_path"],
            },
          },
        ],
      }),
      headers: {
        "anthropic-version": "2023-06-01",
        authorization: `Bearer ${target.bearer}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
  const history = (result: unknown) => [
    {
      content:
        "COMPILED_REVIEW_TURN_1: Review the boundary-check diff and inspect the expected-output image with the permitted local tool. Report the defect; do not edit files.",
      role: "user",
    },
    {
      content: [
        {
          id: "toolu_compiled_fixture_diff",
          input: { file_path: diffPath },
          name: "Read",
          type: "tool_use",
        },
      ],
      role: "assistant",
    },
    {
      content: [
        {
          content: result,
          tool_use_id: "toolu_compiled_fixture_diff",
          type: "tool_result",
        },
      ],
      role: "user",
    },
  ];
  try {
    const first = await request([
      {
        content:
          "COMPILED_REVIEW_TURN_1: Review the boundary-check diff and inspect the expected-output image with the permitted local tool. Report the defect; do not edit files.",
        role: "user",
      },
    ]);
    assert.equal(first.status, 200, await first.text());
    assert.equal(
      (await request(history([{ text: "wrong", type: "text" }]))).status,
      200,
    );
    assert.equal(
      target.nativeObservations.at(-1)?.toolCallIds?.at(-1),
      "toolu_compiled_fixture_diff",
    );
    assert.equal((await request(history([]))).status, 200);
    assert.equal(
      target.nativeObservations.at(-1)?.toolCallIds?.at(-1),
      "toolu_compiled_fixture_diff",
    );
    assert.equal(
      (await request(history([{ text: SYNTHETIC_REVIEW_DIFF, type: "text" }])))
        .status,
      200,
    );
    assert.equal(
      target.nativeObservations.at(-1)?.toolCallIds?.at(-1),
      "toolu_compiled_fixture_image",
    );
  } finally {
    await target.stop();
  }
});

test("the compiled target reconstructs the pinned Claude numbered Read result", async () => {
  const diffPath = "/safe/boundary-check.diff";
  const target = await startTarget("compiled-client", {
    commitSha: COMMIT,
    fixtureDiffPath: diffPath,
    fixtureDiffSha256: SYNTHETIC_REVIEW_DIFF_SHA256,
    fixtureImagePath: "/safe/expected-output.png",
  });
  const request = (messages: unknown) =>
    fetch(`${target.baseUrl}/v1/messages`, {
      body: JSON.stringify({
        max_tokens: 32,
        messages,
        model: "anthropic/claude-sonnet-5",
        tools: [
          {
            input_schema: {
              properties: { file_path: { type: "string" } },
              required: ["file_path"],
              type: "object",
            },
            name: "Read",
          },
        ],
      }),
      headers: {
        "anthropic-version": "2023-06-01",
        authorization: `Bearer ${target.bearer}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
  const numbered = [
    "1\t--- a/boundary-check.ts",
    "2\t+++ b/boundary-check.ts",
    "3\t@@",
    "4\t-  return value < 10;",
    "5\t+  return value <= 10;",
    "6\t",
  ].join("\n");
  const history = (content: unknown) => [
    {
      content:
        "COMPILED_REVIEW_TURN_1: Review the boundary-check diff and inspect the expected-output image with the permitted local tool. Report the defect; do not edit files.",
      role: "user",
    },
    {
      content: [
        {
          id: "toolu_compiled_fixture_diff",
          input: { file_path: diffPath },
          name: "Read",
          type: "tool_use",
        },
      ],
      role: "assistant",
    },
    {
      content: [
        {
          content,
          tool_use_id: "toolu_compiled_fixture_diff",
          type: "tool_result",
        },
      ],
      role: "user",
    },
  ];
  try {
    assert.equal(
      (
        await request([
          {
            content:
              "COMPILED_REVIEW_TURN_1: Review the boundary-check diff and inspect the expected-output image with the permitted local tool. Report the defect; do not edit files.",
            role: "user",
          },
        ])
      ).status,
      200,
    );
    const wrong = await request(history("1\twrong\n"));
    assert.equal(wrong.status, 200, await wrong.text());
    assert.equal(
      target.nativeObservations.at(-1)?.toolCallIds?.at(-1),
      "toolu_compiled_fixture_diff",
    );
    assert.equal((await request(history(numbered))).status, 200);
    assert.equal(
      target.nativeObservations.at(-1)?.toolCallIds?.at(-1),
      "toolu_compiled_fixture_image",
    );
  } finally {
    await target.stop();
  }
});

test("the compiled client observer records only exact native image and tool fields", async () => {
  const target = await startTarget("compiled-client", { commitSha: COMMIT });
  const image =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL6GQAAAABJRU5ErkJggg==";
  try {
    const response = await fetch(`${target.baseUrl}/v1/messages`, {
      body: JSON.stringify({
        max_tokens: 32,
        messages: [
          {
            content: [
              {
                source: {
                  data: image,
                  media_type: "image/png",
                  type: "base64",
                },
                type: "image",
              },
              {
                source: {
                  type: "url",
                  url: "https://untrusted.invalid/nope.png",
                },
                type: "image",
              },
            ],
            role: "user",
          },
        ],
        model: "anthropic/claude-sonnet-5",
      }),
      headers: {
        "anthropic-version": "2023-06-01",
        authorization: `Bearer ${target.bearer}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
    assert.equal(response.status, 200, await response.text());
    assert.deepEqual(target.nativeObservations[0], {
      continuation: false,
      image: {
        bytes: 70,
        mime: "image/png",
        sha256:
          "b47d106a235aec87a7217e020130dc82bd8cd8c35a4c805ce2b3c9c505cc9292",
      },
      method: "POST",
      model: "claude-sonnet-5",
      stream: false,
      targetId: "anthropic.messages",
      toolCallIds: [],
      toolResultIds: [],
      turn: 1,
    });
  } finally {
    const baseUrl = target.baseUrl;
    await target.stop();
    await assert.rejects(fetch(`${baseUrl}/v1/models`));
  }
});

test("the Responses observer chains each immediately issued public fixture response id", async () => {
  const target = await startTarget("compiled-client", { commitSha: COMMIT });
  const post = (body: unknown) =>
    fetch(`${target.baseUrl}/v1/responses`, {
      body: JSON.stringify(body),
      headers: {
        authorization: `Bearer ${target.bearer}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
  try {
    const first = await post({
      input: "first",
      model: "openai/gpt-5.6-luna",
    });
    const firstBody = await first.json();
    assert.equal(first.status, 200);
    assert.match(firstBody.id, /^resp_/u);
    const second = await post({
      input: "second",
      model: "openai/gpt-5.6-luna",
      previous_response_id: firstBody.id,
    });
    const secondBody = await second.json();
    assert.equal(second.status, 200);
    assert.match(secondBody.id, /^resp_/u);
    const third = await post({
      input: "third",
      model: "openai/gpt-5.6-luna",
      previous_response_id: secondBody.id,
    });
    const thirdBody = await third.json();
    assert.equal(third.status, 200);
    assert.match(thirdBody.id, /^resp_/u);
    assert.deepEqual(
      target.nativeObservations.map((observation) => observation.continuation),
      [false, true, true],
    );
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
