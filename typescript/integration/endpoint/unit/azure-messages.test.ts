import assert from "node:assert/strict";
import { test } from "vitest";
import { ProviderError } from "@tokedex/core";
import { pathTagPrefix } from "@tokedex/llm-replay";
import { createCompiledAnthropicClient, anthropic } from "@tokedex/anthropic";
import { staticRequestAuthorizer } from "@tokedex/core/provider-utils";
import { compiledWire } from "../mock/providers.ts";
import { replayProviderBindings } from "../mock/replay-bindings.ts";
import { startMockProxy, startReplayProxy } from "../mock/server.ts";
import { loopbackProviderFetch } from "../targets/gateway-compiled.ts";

// Fixture helpers retain nested NodeNext .js imports under the native harness.
await import("../../../scripts/gateway-native-types.mjs");
const { azureMessagesFixture, syntheticAzureMessagesResponse: recorded } =
  await import("./azure-messages.fixtures.ts");

assert.match(recorded.matched_by!, /Synthetic offline/u);
const body = recorded.responses["fixture-foundry-model"].body as Record<
  string,
  unknown
>;
const reply = () => Response.json(body);
const context = () => ({
  signal: new AbortController().signal,
  fidelity: {
    policy: "strict",
    providerProfileId: "anthropic:messages",
    fidelity: "native",
    degradations: [],
  } as const,
});

for (const streaming of [false, true]) {
  test(`synthetic native Foundry endpoint cells use maintained gateway replay (${streaming ? "stream" : "buffered"})`, async () => {
    let fronted: typeof fetch = async () => {
      throw new Error("Replay not started");
    };
    const calls: { url: string; init: RequestInit }[] = [];
    const fixture = azureMessagesFixture(async (input, init) => {
      calls.push({ url: String(input), init: init! });
      return fronted(input, init);
    });
    const bindings = replayProviderBindings(fixture.compiled.deployments);
    const proxy = await startReplayProxy(
      { fixtures: { "azure/messages/one-shot": recorded } },
      bindings,
    );
    fronted = loopbackProviderFetch(proxy.origin, fetch, {
      origins: bindings.origins,
    });
    try {
      assert.deepEqual(
        new Set(fixture.groups.map((group) => group.clientDialectId)),
        new Set(["anthropic.messages"]),
      );
      for (const deployment of fixture.compiled.deployments.filter(
        (entry) => entry.providerId === "azure",
      )) {
        for (const operation of deployment.operations) {
          assert.deepEqual(
            compiledWire({
              providerId: deployment.providerId,
              providerDialectId: operation.providerDialectId,
            }),
            {
              provider: "azure",
              wire: "messages",
            },
          );
        }
      }
      const before = JSON.stringify(fixture.compiled);
      for (const group of fixture.groups) {
        calls.length = 0;
        const address = {
          tenantId: "production",
          clientDialectId: group.clientDialectId,
          publicModelId: group.publicModelId,
        };
        const request = {
          model: group.publicModelId,
          input: "AA_MATRIX_ONE_SHOT_419",
          maxOutputTokens: 32,
        };
        if (streaming) {
          const events = [];
          for await (const event of fixture.engine.stream(address, request, {
            ownerKey: "fixture",
          }))
            events.push(event);
          assert.ok(JSON.stringify(events).includes("AA_MATRIX_ONE_SHOT_419"));
        } else {
          const result = await fixture.engine.respond(address, request, {
            ownerKey: "fixture",
          });
          assert.ok(
            JSON.stringify(result.responses).includes("AA_MATRIX_ONE_SHOT_419"),
          );
          assert.equal(result.responses[0]?.provider, "azure");
        }
        assert.equal(calls.length, 1);
        assert.equal(
          calls[0].url,
          "https://synthetic-resource.services.ai.azure.com/anthropic/v1/messages",
        );
        const headers = new Headers(calls[0].init.headers);
        assert.equal(
          headers.get("x-api-key"),
          "synthetic-key-not-a-credential",
        );
        assert.equal(headers.get("api-key"), null);
        assert.equal(headers.get("authorization"), null);
        assert.equal(headers.get("anthropic-version"), "2023-06-01");
        assert.equal(calls[0].init.redirect, "manual");
        assert.equal(
          JSON.parse(String(calls[0].init.body)).model,
          "fixture-foundry-model",
        );
      }
      assert.equal(JSON.stringify(fixture.compiled), before);
      assert.equal(before.includes("synthetic-resource"), false);
      assert.equal(proxy.requestCount(), fixture.groups.length);
    } finally {
      await proxy.close();
    }
  });
}

test("maintained replay resolves exact tenant ownership; unresolved seeds and neighboring hosts never match", async () => {
  const fixture = azureMessagesFixture(async () => {
    throw new Error("No provider calls authorized");
  });
  const bindings = replayProviderBindings(fixture.compiled.deployments);
  assert.deepEqual(bindings.environment, {
    AZURE_RESOURCE_NAME: "synthetic-resource",
  });
  assert.ok(
    bindings.providerWires.every((entry) => !entry.upstreamBase.includes("{")),
  );
  assert.equal(
    replayProviderBindings([]).providerWires.some(
      (entry) => entry.provider === "azure",
    ),
    false,
  );
  const fixtures = { "azure/messages/one-shot": recorded };
  const unresolved = await startMockProxy({ mode: "replay", fixtures });
  const maintained = await startReplayProxy({ fixtures }, bindings);
  const send = (origin: string, host: string) =>
    fetch(
      `${origin}${pathTagPrefix({ upstreamHost: host })}/anthropic/v1/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "fixture-foundry-model",
          messages: [{ role: "user", content: "AA_MATRIX_ONE_SHOT_419" }],
        }),
      },
    );
  try {
    assert.equal(
      (
        await send(
          unresolved.origin,
          "synthetic-resource.services.ai.azure.com",
        )
      ).status,
      404,
    );
    assert.equal(unresolved.requestCount(), 0);
    for (const host of [
      "neighbor-resource.services.ai.azure.com",
      "synthetic-resource.services.ai.azure.com.example.invalid",
    ]) {
      assert.equal((await send(maintained.origin, host)).status, 404);
    }
    assert.equal(maintained.requestCount(), 0);
    const result = await send(
      maintained.origin,
      "synthetic-resource.services.ai.azure.com",
    );
    assert.equal(result.status, 200);
    assert.ok(
      JSON.stringify(await result.json()).includes("AA_MATRIX_ONE_SHOT_419"),
    );
    assert.equal(maintained.requestCount(), 1);
    let outgoing = 0;
    const fronted = loopbackProviderFetch(
      maintained.origin,
      async () => {
        outgoing += 1;
        return reply();
      },
      { origins: bindings.origins },
    );
    await assert.rejects(
      fronted(
        "https://neighbor-resource.services.ai.azure.com/anthropic/v1/messages",
      ),
      /no loopback provider double/u,
    );
    assert.equal(outgoing, 0);
    assert.equal(maintained.requestCount(), 1);
  } finally {
    await unresolved.close();
    await maintained.close();
  }
});

test("offline replay slot resolution refuses incompatible patterns and credential references", () => {
  const fixture = azureMessagesFixture(async () => {
    throw new Error("No provider calls authorized");
  });
  const deployment = fixture.compiled.deployments.find(
    (entry) => entry.providerId === "azure",
  )!;
  assert.throws(
    () =>
      replayProviderBindings([
        {
          ...deployment,
          slots: { resource: { kind: "host-label", pattern: "^[0-9]+$" } },
        },
      ]),
    /Invalid tenant endpoint slot/u,
  );
  assert.throws(
    () =>
      replayProviderBindings([
        {
          ...deployment,
          slotResolverRefs: {
            resource: {
              kind: "environment",
              reference: deployment.credentialResolverRef.reference,
            },
          },
        },
      ]),
    /must not resolve credentials/u,
  );
});

test("a deployment that signs each request binds no replay slot, so its setting reaches no replay target", () => {
  const fixture = azureMessagesFixture(async () => {
    throw new Error("No provider calls authorized");
  });
  const deployment = fixture.compiled.deployments.find(
    (entry) => entry.providerId === "azure",
  )!;
  const signed = {
    ...deployment,
    operations: deployment.operations.map((operation) => ({
      ...operation,
      authProfile: { ...operation.authProfile, type: "aws-sigv4" },
    })),
  } as typeof deployment;
  assert.notDeepEqual(replayProviderBindings([deployment]).environment, {});
  assert.deepEqual(replayProviderBindings([signed]).environment, {});
});

test("a signing deployment a provider-pinned session readies binds its replay slot and serves through its bound wire", () => {
  const fixture = azureMessagesFixture(async () => {
    throw new Error("No provider calls authorized");
  });
  const deployment = fixture.compiled.deployments.find(
    (entry) => entry.providerId === "azure",
  )!;
  const signed = {
    ...deployment,
    operations: deployment.operations.map((operation) => ({
      ...operation,
      authProfile: { ...operation.authProfile, type: "aws-sigv4" },
    })),
  } as typeof deployment;
  const bindings = replayProviderBindings(
    [signed],
    undefined,
    new Set([signed.deploymentId]),
  );
  assert.deepEqual(
    bindings.environment,
    replayProviderBindings([deployment]).environment,
  );
  assert.ok(
    bindings.providerWires.some(
      (wire) =>
        wire.provider === signed.providerId &&
        !wire.upstreamBase.includes("{") &&
        bindings.origins.has(new URL(wire.upstreamBase).origin),
    ),
  );
});

test("a missing or invalid Foundry resource is unready without reading a credential or fetching", () => {
  for (const resource of [
    null,
    "",
    "bad.example",
    "bad/path",
    "bad@host",
    "bad_label",
  ]) {
    let calls = 0;
    const fixture = azureMessagesFixture(async () => {
      calls += 1;
      return reply();
    }, resource);
    const azureGroups = new Set(fixture.groups.map((group) => group.groupId));
    assert.ok(
      fixture.engine
        .listed()
        .every((entry) => !azureGroups.has(entry.group.groupId)),
    );
    assert.equal(fixture.credentialReads(), 0);
    assert.equal(calls, 0);
  }
});

// Generic Foundry documents error.code/message, not a Claude-specific code
// vocabulary. Unknown codes must remain status-classified, never trusted text.
for (const [
  status,
  subkind,
  message = "synthetic-key-not-a-credential synthetic-resource",
] of [
  [400, "BadRequest"],
  [400, "BadRequest", "max_tokens must be a positive integer"],
  [401, "Authentication"],
  [403, "PermissionDenied"],
  [404, "BadRequest"],
  [429, "RateLimit"],
  [503, "ServiceUnavailable"],
] as const) {
  test(`Foundry generic envelope uses HTTP ${status} without guessing error.code semantics${message.startsWith("max_tokens") ? " despite misleading prose" : ""}`, async () => {
    let calls = 0;
    const fixture = azureMessagesFixture(async () => {
      calls += 1;
      return Response.json(
        {
          error: {
            code: "synthetic-unreviewed-code",
            message,
            target: "synthetic-resource",
            details: [],
          },
        },
        { status, headers: { "retry-after-ms": "123" } },
      );
    });
    const group = fixture.groups[0];
    await assert.rejects(
      fixture.engine.respond(
        {
          tenantId: "production",
          clientDialectId: group.clientDialectId,
          publicModelId: group.publicModelId,
        },
        { model: group.publicModelId, input: "Hi", maxOutputTokens: 32 },
        { ownerKey: "fixture" },
      ),
      (error: unknown) => {
        assert.ok(error instanceof ProviderError);
        assert.equal(error.data.provider, "azure");
        assert.equal(error.data.subkind, subkind);
        assert.equal(error.data.providerType, undefined);
        assert.equal(error.data.retryAfterMs, 123);
        assert.equal(
          JSON.stringify(error).includes("synthetic-key-not-a-credential"),
          false,
        );
        assert.equal(
          JSON.stringify(error).includes("synthetic-resource"),
          false,
        );
        return true;
      },
    );
    assert.equal(calls, 1);
  });
}

test("nondefault Messages origins retain public caller cache placement and compiled automatic placement", async () => {
  const bodies: Record<string, unknown>[] = [];
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return reply();
  };
  const options = {
    baseUrl: "https://synthetic-resource.services.ai.azure.com/anthropic",
    fetch,
    messagesWire: {
      midConversationSystem: "accepted",
      thinkingBlock: "accepted",
      adaptiveThinking: "accepted",
      outputEffort: "accepted",
      disabledThinking: "accepted",
    } as const,
  };
  const request = {
    model: "fixture-foundry-model",
    input: "Hi",
    instructions: "Synthetic instruction",
    maxOutputTokens: 32,
  };
  await anthropic({ ...options, apiKey: "synthetic-key-not-a-credential" })
    .invoke!(request, context());
  assert.equal(JSON.stringify(bodies.pop()).includes("cache_control"), false);
  const compiled = createCompiledAnthropicClient(
    {
      ...options,
      providerId: "azure",
      authorize: staticRequestAuthorizer(
        { type: "api-key", header: "x-api-key" },
        () => "synthetic-key-not-a-credential",
      ),
    },
    () => {},
  );
  await compiled.invoke!(request, context());
  assert.ok(JSON.stringify(bodies.pop()).includes("cache_control"));
  await compiled.invoke!(request, {
    ...context(),
    promptCachePlacement: "caller",
  });
  assert.equal(JSON.stringify(bodies.pop()).includes("cache_control"), false);
});

// An account-scoped Chat host whose slot is a path segment: offline replay
// fills it with a synthetic value its pattern admits, and the reviewed seed
// matches the resolved path. Everything here is invented.
test("offline replay resolves a path-segment account slot and matches only that account's path", async () => {
  const account = "0123456789abcdef0123456789abcdef";
  const [messages] = azureMessagesFixture(async () => {
    throw new Error("No provider calls authorized");
  }).compiled.deployments;
  assert.ok(messages !== undefined);
  const deployment = {
    ...messages,
    providerId: "cloudflare",
    providerApiOrigin:
      "https://api.cloudflare.com/client/v4/accounts/{account}/ai",
    credentialResolverRef: {
      kind: "environment" as const,
      reference: "CLOUDFLARE_WORKERS_AI_API_KEY",
    },
    slots: {
      account: { kind: "path-segment" as const, pattern: "^[0-9a-f]{32}$" },
    },
    slotResolverRefs: {
      account: {
        kind: "environment" as const,
        reference: "CLOUDFLARE_WORKERS_AI_ACCOUNT_ID",
      },
    },
    operations: messages.operations.map((operation) => ({
      ...operation,
      providerDialectId: "openai.chat-completions",
    })),
  };
  const bindings = replayProviderBindings([deployment]);
  assert.deepEqual(bindings.environment, {
    CLOUDFLARE_WORKERS_AI_ACCOUNT_ID: account,
  });
  const wire = bindings.providerWires.find(
    (entry) =>
      entry.provider === "cloudflare" && entry.wire === "chat-completions",
  );
  assert.ok(wire !== undefined);
  assert.equal(wire.upstreamBase, "https://api.cloudflare.com");
  const path = (id: string) =>
    new URL(
      `https://api.cloudflare.com/client/v4/accounts/${id}/ai/v1/chat/completions`,
    );
  assert.notEqual(wire.match(path(account)), undefined);
  assert.equal(wire.match(path("fedcba9876543210fedcba9876543210")), undefined);
  assert.deepEqual(wire.match(path(account)), {});
  assert.equal(wire.match(path("%7Baccount%7D")), undefined);
  assert.equal(wire.match(path("{account}")), undefined);
});
