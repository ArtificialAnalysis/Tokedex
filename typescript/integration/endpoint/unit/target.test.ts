import assert from "node:assert/strict";
import { test } from "vitest";
import { EndpointIntegrationError } from "../errors.ts";
import { buildMatrix } from "../matrix/cells.ts";
import { integrationSupportability } from "../report/classify.ts";
import { endpointRequestHeaders, runPreflight } from "../run/preflight.ts";
import {
  compiledAddress,
  directTargetSlug,
  resolveIntegrationTarget,
  targetCellSupport,
  targetFromEnvironment,
  verifiedLocalRouterTarget,
} from "../run/target.ts";
import { endpointUrl } from "../scenarios/bodies.ts";
import {
  TARGET_CAPABILITIES,
  targetKindFromEnvironment,
} from "../targets/capabilities.ts";
import { prepareEndpointIntegrationRun } from "../run/run.ts";
import type { IntegrationTarget } from "../run/target.ts";

test("the public default target is the gateway", () => {
  assert.equal(targetKindFromEnvironment({}), "gateway");
  assert.equal(
    targetKindFromEnvironment({ AA_ROUTER_INTEGRATION_TARGET_KIND: " " }),
    "gateway",
  );
});

test("public preparation refuses omitted continuation ownership before effects and rejects Worker composition", async () => {
  const environment = new Proxy(
    {
      AA_ROUTER_INTEGRATION_BASE_URL: "http://127.0.0.1:1",
      AA_ROUTER_INTEGRATION_TARGET_KIND: "worker",
    },
    {
      get() {
        throw new Error("environment read before ownership validation");
      },
    },
  );
  const target = targetFromEnvironment({
    AA_ROUTER_INTEGRATION_BASE_URL: "http://127.0.0.1:1",
    AA_ROUTER_INTEGRATION_TARGET_KIND: "worker",
  })!;
  const prepare = prepareEndpointIntegrationRun as (
    options: unknown,
  ) => Promise<unknown>;
  await assert.rejects(
    prepare({ environment, target }),
    /explicit continuation custody/u,
  );
  await assert.rejects(
    prepare({ environment, target, continuationCustody: "durable" }),
    /explicit continuation HTTP boundary/u,
  );
  await assert.rejects(
    prepare({
      environment,
      target,
      continuationCustody: {},
      continuationHttpBoundary: "authenticated-entrypoint",
    }),
    /explicit continuation custody/u,
  );
  for (const kind of ["worker", "worker-compiled"]) {
    await assert.rejects(
      resolveIntegrationTarget({
        AA_ROUTER_INTEGRATION_BASE_URL: "http://127.0.0.1:1",
        AA_ROUTER_INTEGRATION_TARGET_KIND: kind,
      }),
      /Worker runs must use the app endpoint entry/u,
    );
  }
  await assert.rejects(resolveIntegrationTarget({}), /app endpoint entry/u);
  for (const kind of ["gateway", "gateway-compiled"]) {
    assert.equal(
      (
        await resolveIntegrationTarget({
          AA_ROUTER_INTEGRATION_BASE_URL: "http://127.0.0.1:1",
          AA_ROUTER_INTEGRATION_TARGET_KIND: kind,
        })
      ).kind,
      "router",
    );
  }
});

test("runtime environment describes router and provider-native endpoints", async () => {
  const scopedEnvironment = {
    AA_ROUTER_INTEGRATION_BASE_URL: "http://127.0.0.1:8787",
    AA_ROUTER_INTEGRATION_TARGET_KIND: "worker",
    AA_ROUTER_INTEGRATION_CONTINUATION_CONTROL:
      "http://127.0.0.1:8788/private-fixture",
    AA_ROUTER_INTEGRATION_MODEL_DISCOVERY_GRANTS: JSON.stringify([
      "aa/google",
      "fixture-haiku-model-dated",
    ]),
  };
  const scoped = targetFromEnvironment(scopedEnvironment);
  assert.ok(scoped?.kind === "router");
  assert.deepEqual(scoped.modelDiscoveryGrants, [
    "aa/google",
    "fixture-haiku-model-dated",
  ]);
  for (const grants of [[], ["aa/google", "aa/google"], [1], ["*"]]) {
    assert.throws(
      () =>
        targetFromEnvironment({
          ...scopedEnvironment,
          AA_ROUTER_INTEGRATION_MODEL_DISCOVERY_GRANTS: JSON.stringify(grants),
        }),
      /distinct explicit/u,
    );
  }
  assert.throws(
    () =>
      targetFromEnvironment({
        ...scopedEnvironment,
        AA_ROUTER_INTEGRATION_CONTINUATION_CONTROL: undefined,
      }),
    /isolated continuation Worker/u,
  );
  assert.throws(
    () =>
      targetFromEnvironment({
        ...scopedEnvironment,
        AA_ROUTER_INTEGRATION_BASE_URL: "https://example.com",
      }),
    /isolated continuation Worker/u,
  );
  assert.deepEqual(
    targetFromEnvironment({
      AA_ROUTER_INTEGRATION_BASE_URL: "http://127.0.0.1:8787/",
    }),
    {
      baseUrl: "http://127.0.0.1:8787",
      capabilities: TARGET_CAPABILITIES.gateway,
      kind: "router",
      label: "127.0.0.1:8787",
      loopback: true,
      protocol: "router",
      source: "configured",
      gatewayVariant: "gateway",
    },
  );
  assert.deepEqual(
    targetFromEnvironment({
      AA_ROUTER_INTEGRATION_BASE_URL: "http://127.0.0.1:8788",
      AA_ROUTER_INTEGRATION_TARGET_KIND: "gateway",
    }),
    {
      baseUrl: "http://127.0.0.1:8788",
      capabilities: TARGET_CAPABILITIES.gateway,
      kind: "router",
      label: "127.0.0.1:8788",
      loopback: true,
      protocol: "router",
      source: "configured",
      gatewayVariant: "gateway",
    },
  );
  assert.throws(
    () =>
      targetFromEnvironment({
        AA_ROUTER_INTEGRATION_BASE_URL: "http://127.0.0.1:8788",
        AA_ROUTER_INTEGRATION_TARGET_KIND: "mainframe",
      }),
    /unknown target kind/u,
  );
  assert.throws(
    () =>
      targetFromEnvironment({
        AA_ROUTER_INTEGRATION_BASE_URL: "https://api.openai.com/v1/",
        AA_ROUTER_INTEGRATION_MODEL: "gpt-5-mini",
        AA_ROUTER_INTEGRATION_PROTOCOL: "responses",
        AA_ROUTER_INTEGRATION_TARGET_KIND: "gateway",
      }),
    /only valid for router targets/u,
  );
  assert.deepEqual(
    await resolveIntegrationTarget({
      AA_ROUTER_INTEGRATION_BASE_URL: "https://api.openai.com/v1/",
      AA_ROUTER_INTEGRATION_MODEL: "gpt-5-mini",
      AA_ROUTER_INTEGRATION_PROTOCOL: "responses",
    }),
    {
      baseUrl: "https://api.openai.com/v1",
      kind: "provider-native",
      label: "api.openai.com",
      loopback: false,
      model: "gpt-5-mini",
      protocol: "responses",
      source: "configured",
    },
  );
  assert.equal(
    endpointUrl("https://provider.example/api/v1", "chat-completions"),
    "https://provider.example/api/v1/chat/completions",
  );
  assert.equal(
    endpointUrl("https://api.anthropic.com", "messages"),
    "https://api.anthropic.com/v1/messages",
  );
  assert.deepEqual(
    endpointRequestHeaders({ protocol: "messages" }, "anthropic-key"),
    {
      "anthropic-version": "2023-06-01",
      "x-api-key": "anthropic-key",
    },
  );
  assert.deepEqual(
    endpointRequestHeaders({ protocol: "chat-completions" }, "router-key"),
    { authorization: "Bearer router-key" },
  );
  for (const unsafe of [
    "http://example.test",
    "file:///tmp/worker",
    "https://user:secret@example.test",
    "https://example.test/?token=secret",
  ]) {
    assert.throws(
      () =>
        targetFromEnvironment({
          AA_ROUTER_INTEGRATION_BASE_URL: unsafe,
        }),
      EndpointIntegrationError,
    );
  }
  assert.throws(
    () =>
      targetFromEnvironment({
        AA_ROUTER_INTEGRATION_BASE_URL: "https://api.openai.com/v1",
        AA_ROUTER_INTEGRATION_PROTOCOL: "responses",
      }),
    /MODEL is required/u,
  );
  assert.throws(
    () =>
      targetFromEnvironment({
        AA_ROUTER_INTEGRATION_BASE_URL: "https://router.example.test",
        AA_ROUTER_INTEGRATION_MODEL: "not-valid-for-router",
      }),
    /MODEL is only valid/u,
  );
  assert.throws(
    () =>
      targetFromEnvironment({
        AA_ROUTER_INTEGRATION_PROTOCOL: "messages",
      }),
    /BASE_URL is required/u,
  );
});

test("runtime endpoint configuration validates an optional reasoning effort", () => {
  assert.deepEqual(
    targetFromEnvironment({
      AA_ROUTER_INTEGRATION_BASE_URL: "https://api.anthropic.com",
      AA_ROUTER_INTEGRATION_MODEL: "claude-test",
      AA_ROUTER_INTEGRATION_PROTOCOL: "messages",
      AA_ROUTER_INTEGRATION_REASONING_EFFORT: "low",
    }),
    {
      baseUrl: "https://api.anthropic.com",
      kind: "provider-native",
      label: "api.anthropic.com",
      loopback: false,
      model: "claude-test",
      protocol: "messages",
      reasoningEffort: "low",
      source: "configured",
    },
  );
  assert.throws(
    () =>
      targetFromEnvironment({
        AA_ROUTER_INTEGRATION_BASE_URL: "https://api.openai.com/v1",
        AA_ROUTER_INTEGRATION_MODEL: "gpt-test",
        AA_ROUTER_INTEGRATION_PROTOCOL: "responses",
        AA_ROUTER_INTEGRATION_REASONING_EFFORT: "tiny",
      }),
    /AA_ROUTER_INTEGRATION_REASONING_EFFORT/u,
  );
});

test("provider-native targets select only raw HTTP cells for their protocol", async () => {
  const cells = (await buildMatrix()).filter(
    (cell) => cell.static_limitation === undefined,
  );
  const target = targetFromEnvironment({
    AA_ROUTER_INTEGRATION_BASE_URL: "https://api.openai.com/v1",
    AA_ROUTER_INTEGRATION_MODEL: "gpt-test",
    AA_ROUTER_INTEGRATION_PROTOCOL: "responses",
  });
  assert.ok(target);
  const preflight = await runPreflight({ target, apiKey: "sk-test" });
  assert.deepEqual(
    [...preflight.availableSlugs],
    [directTargetSlug("responses")],
  );
  const supported = cells.filter(
    (cell) =>
      targetCellSupport(target, cell, preflight.availableSlugs).supported,
  );
  assert.equal(supported.length, 3);
  assert.ok(supported.every((cell) => cell.client === "curl"));
  assert.ok(supported.every((cell) => cell.protocol === "responses"));
});

test("router target limitations distinguish reviewed failures from configured limitations", () => {
  const cell = {
    slug: "aa/google",
    protocol: "responses",
    client: "curl",
    scenario: "non-agent-one-shot",
    fidelity: "strict",
    id: "router-availability",
    static_limitation: undefined,
  };
  assert.deepEqual(
    targetCellSupport(
      { protocol: "router", source: "reviewed-nonprod" },
      cell,
      new Set(),
    ),
    {
      classification: "gateway_model_discovery_failure",
      expected: false,
      reason: "aa/google is unavailable at the configured endpoint",
      supported: false,
    },
  );
  assert.deepEqual(
    targetCellSupport(
      { protocol: "router", source: "configured" },
      cell,
      new Set(),
    ),
    {
      classification: "gateway_model_discovery_failure",
      expected: true,
      reason: "aa/google is unavailable at the configured endpoint",
      supported: false,
    },
  );
  assert.deepEqual(
    integrationSupportability(
      "gateway_model_discovery_failure",
      "aa/google is unavailable",
    ),
    {
      confidence: "high",
      eventually_supportable: true,
      observed_reason: "aa/google is unavailable",
      owner: "gateway_model_discovery",
      required_change: "make the endpoint integration assertion pass",
      semantics: "integration_assertion",
    },
  );
});

test("compiled bindings judge each cell per protocol and name the model sent", () => {
  const cell = {
    slug: "aa/openai",
    protocol: "chat-completions",
    client: "curl",
    scenario: "non-agent-one-shot",
    fidelity: "strict",
    id: "compiled-availability",
    static_limitation: undefined,
  };
  const router = { protocol: "router" as const, source: "configured" };
  const binding = {
    slug: "aa/openai",
    kind: "stand-in" as const,
    requestModel: "fixture-luna-model",
  };
  // Compiled groups are per dialect: the slug alone proves nothing.
  assert.deepEqual(
    targetCellSupport(router, cell, new Set(["aa/openai"]), {
      binding,
      availableAddresses: new Set([compiledAddress("aa/openai", "responses")]),
    }),
    {
      classification: "gateway_model_discovery_failure",
      expected: true,
      reason:
        "fixture-luna-model, bound for aa/openai, is unavailable on chat-completions at the configured endpoint",
      supported: false,
    },
  );
  assert.deepEqual(
    targetCellSupport(router, cell, new Set(), {
      binding,
      availableAddresses: new Set([
        compiledAddress("aa/openai", "chat-completions"),
      ]),
    }),
    { supported: true },
  );
  // An unbound slug is a limitation of the target even on a reviewed one.
  assert.deepEqual(
    targetCellSupport(
      { protocol: "router", source: "reviewed-nonprod" },
      { ...cell, slug: "aa/fast" },
      new Set(),
      {
        binding: {
          slug: "aa/fast",
          kind: "unbound",
          reason: "aa/fast has no compiled group and no compiled stand-in",
        },
        availableAddresses: new Set(),
      },
    ),
    {
      classification: "gateway_model_discovery_failure",
      expected: true,
      reason: "aa/fast has no compiled group and no compiled stand-in",
      supported: false,
    },
  );
});

test("local-provider evidence requires configured loopback and a local release", () => {
  const configured: Partial<IntegrationTarget> = {
    loopback: true,
    protocol: "router",
    source: "configured",
  };
  assert.equal(
    verifiedLocalRouterTarget(configured, { environment: "local" }),
    true,
  );
  assert.equal(
    verifiedLocalRouterTarget(configured, { environment: "nonprod" }),
    false,
  );
  assert.equal(
    verifiedLocalRouterTarget(
      { ...configured, source: "reviewed-nonprod" },
      { environment: "local" },
    ),
    false,
  );
});
