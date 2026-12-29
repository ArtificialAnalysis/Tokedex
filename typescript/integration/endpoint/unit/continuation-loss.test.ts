import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import assert from "node:assert/strict";
import { test } from "vitest";
import { createInMemoryContinuationLeaseStore } from "@tokedex/core/ir";
import { TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID } from "@tokedex/engine";
import type { CompiledProviderConfiguration } from "@tokedex/provider-configuration";

import {
  buildContinuationLossCells,
  CONTINUATION_LOSS_MODES,
  CONTINUATION_LOSS_STATE_MODELS,
  continuationLossStateModels,
  type ContinuationLossStateAuthority,
} from "../matrix/continuation-loss-cells.ts";
import { readCatalogue } from "../config/catalogue.ts";
import { PROTOCOLS } from "../matrix/dimensions.ts";
import {
  continuationChatEffort,
  continuationLossBody,
  continuationSeedBody,
} from "../scenarios/continuation-loss.ts";
import { seedContinuationToolTurn } from "../scenarios/continuation-loss-seed.ts";
import {
  revisedContinuationAuthority,
  revisedContinuationTenantConfiguration,
} from "../targets/continuation-loss-authority.ts";
import { continuationSeedDeployment } from "../targets/compiled-route.ts";
import {
  compiledRoute,
  clientDialectIdForProtocol,
  readCompiledAuthority,
} from "../targets/slug-bindings.ts";

test("continuation loss covers every protocol, root, policy and loss boundary", () => {
  const roots = ["fixture/first", "fixture/second", "fixture/third"];
  const all = buildContinuationLossCells(roots);
  const cells = all.filter((cell) => cell.state === undefined);
  assert.equal(
    cells.length,
    PROTOCOLS.length * roots.length * 2 * CONTINUATION_LOSS_MODES.length,
  );
  assert.equal(new Set(cells.map((cell) => cell.id)).size, cells.length);
  assert.ok(cells.every((cell) => cell.static_limitation === undefined));
  for (const { id: protocol } of PROTOCOLS) {
    for (const loss of CONTINUATION_LOSS_MODES) {
      const coordinates = cells.filter(
        (cell) => cell.protocol === protocol && cell.loss === loss,
      );
      assert.deepEqual(
        coordinates.map((cell) => `${cell.slug}:${cell.fidelity}`).sort(),
        roots
          .flatMap((slug) =>
            ["strict", "best_effort"].map((policy) => `${slug}:${policy}`),
          )
          .sort(),
      );
    }
  }
  const thinking = all.filter((cell) => cell.state === "thinking");
  assert.deepEqual(
    thinking.map((cell) => [
      cell.protocol,
      cell.slug,
      cell.fidelity,
      cell.loss,
    ]),
    CONTINUATION_LOSS_STATE_MODELS.flatMap((slug) =>
      ["strict", "best_effort"].flatMap((fidelity) =>
        CONTINUATION_LOSS_MODES.map((loss) => [
          "messages",
          slug,
          fidelity,
          loss,
        ]),
      ),
    ),
  );
  assert.equal(all.length, cells.length + thinking.length);
});

test("the continuation loss single-deployment control addresses actual reviewed authority", async () => {
  // The reviewed thinking-state models are the ones the shipped catalogue
  // derives, each on one credential on every protocol.
  assert.deepEqual(
    continuationLossStateModels(readCatalogue().compiled),
    CONTINUATION_LOSS_STATE_MODELS,
  );
  assert.equal(CONTINUATION_LOSS_STATE_MODELS.length, 2);
  const authority = await readCompiledAuthority();
  for (const model of CONTINUATION_LOSS_STATE_MODELS) {
    for (const { id: protocol } of PROTOCOLS) {
      const route = compiledRoute(authority, model, protocol);
      assert.ok(route, `${model} lacks a ${protocol} route`);
      assert.ok(
        route.deployments.length > 0 &&
          route.deployments.every(
            (deployment) => deployment.providerId === "anthropic",
          ),
        `${model} is not served on Anthropic Messages on ${protocol}`,
      );
    }
  }
});

test("a host joining a thinking-state model's Groups moves its cells to the next single-credential model", () => {
  // An invented catalogue: three Claude-like models on the three client
  // dialects, each on one Anthropic credential, one served only on a cloud
  // host, and one without signed state.
  const groups = (model: string, deploymentIds: readonly string[]) =>
    ["openai.chat-completions", "openai.responses", "anthropic.messages"].map(
      (clientDialectId) => ({
        groupId: `${model}-${clientDialectId}`,
        publicModelId: model,
        clientDialectId,
        enabled: true,
        discovery: { listed: true },
        deploymentIds,
        operations: [{ providerDialectId: "anthropic.messages" }],
        capabilities: ["reasoning.control", "reasoning.signed-state"],
      }),
    );
  const deployment = (
    deploymentId: string,
    reference: string,
    providerId = "anthropic",
  ) => ({
    deploymentId,
    providerId,
    providerTenantId: reference.toLowerCase(),
    credentialResolverRef: { kind: "environment", reference },
  });
  const authority = (joined: boolean): ContinuationLossStateAuthority => ({
    deploymentGroups: [
      ...groups("fixture/a", joined ? ["a", "a-cloud"] : ["a"]),
      ...groups("fixture/a-fast", ["a-fast"]),
      ...groups("fixture/b", ["b"]),
      ...groups("fixture/c", ["c"]),
      ...groups("fixture/unsigned", ["u"]).map((group) => ({
        ...group,
        capabilities: ["reasoning.control"],
      })),
    ],
    deployments: [
      deployment("a", "FIXTURE_KEY"),
      deployment("a-cloud", "FIXTURE_CLOUD_KEY", "fixture-cloud"),
      deployment("a-fast", "FIXTURE_CLOUD_KEY", "fixture-cloud"),
      deployment("b", "FIXTURE_KEY"),
      deployment("c", "FIXTURE_KEY"),
      deployment("u", "FIXTURE_KEY"),
    ],
  });
  assert.deepEqual(continuationLossStateModels(authority(false)), [
    "fixture/a",
    "fixture/b",
  ]);
  assert.deepEqual(continuationLossStateModels(authority(true)), [
    "fixture/b",
    "fixture/c",
  ]);
});

test("continuation loss history stays client-owned on every public protocol", () => {
  for (const { id: protocol } of PROTOCOLS) {
    const body = continuationLossBody(
      protocol,
      "anthropic/claude-haiku-5.5",
      "client-call-1",
    );
    const text = JSON.stringify(body);
    assert.equal(body.model, "anthropic/claude-haiku-5.5");
    assert.equal(text.match(/client-call-1/gu)?.length, 2);
    assert.ok(text.includes("client-owned-result"));
    for (const field of [
      "previous_response_id",
      "encrypted_content",
      "providerState",
      "signature",
    ]) {
      assert.ok(!text.includes(field), `${protocol} introduced ${field}`);
    }
  }
  assert.throws(
    () =>
      continuationLossBody(
        "unknown",
        "anthropic/claude-haiku-5.5",
        "client-call-1",
      ),
    /unknown continuation loss protocol/u,
  );
});

test("continuation revision changes pass the installed compiler and preserve executable groups", async () => {
  const { createInstalledCompiledGatewayAuthority } =
    await import("../targets/compiled-gateway.ts");
  const installed = createInstalledCompiledGatewayAuthority();
  const prior = installed.authority.input as CompiledProviderConfiguration;
  const revised = await revisedContinuationAuthority(
    installed,
    {
      config: { server: { port: 0, masterKeyVerifier: "fixture-verifier" } },
    },
    "continuation-fixture-replacement",
  );
  const next = revised.input as typeof prior;
  assert.notEqual(next.revision, prior.revision);
  // The Worker target hands its fixture this digest without compiling.
  assert.equal(
    next.revisionInputs.tenantConfigurationDigest,
    (
      await revisedContinuationTenantConfiguration(
        installed.authoring,
        "continuation-fixture-replacement",
      )
    ).contentDigest,
  );
  assert.deepEqual(next.deploymentGroups, prior.deploymentGroups);
  assert.deepEqual(next.deployments, prior.deployments);
  assert.equal(revised.tenantId, installed.authority.tenantId);
  assert.equal(revised.bindings, installed.authority.bindings);
  const before = installed.authority.composition;
  const after = revised.composition;
  const registryDigests = (composition: typeof before) => ({
    adapters: composition.adapters.adapterRegistryContentDigest,
    projections: composition.projections.projectionRegistryContentDigest,
    routing: composition.routingStrategies.routingStrategyRegistryContentDigest,
    behaviors: composition.behaviors.behaviorRegistryContentDigest,
    modelGroups:
      composition.modelGroupStrategies?.modelGroupStrategyRegistryContentDigest,
    metadata: composition.modelMetadata?.modelMetadataContentDigest,
  });
  const pinned = registryDigests(before);
  assert.ok(
    Object.values(pinned).every((digest) => typeof digest === "string"),
  );
  assert.deepEqual(registryDigests(after), pinned);
  for (const deployment of next.deployments) {
    const implementation = before.adapters.get(
      deployment.trustedImplementationId,
    );
    assert.ok(implementation);
    assert.equal(
      after.adapters.get(deployment.trustedImplementationId),
      implementation,
    );
  }
  for (const group of next.deploymentGroups) {
    const projection = group.projectionContract;
    const implementation = before.projections.get(
      projection.trustedImplementationId,
      projection.trustedImplementationVersion,
    );
    assert.ok(implementation);
    assert.equal(
      after.projections.get(
        projection.trustedImplementationId,
        projection.trustedImplementationVersion,
      ),
      implementation,
    );
    const strategy = group.routingStrategy;
    const routing = before.routingStrategies.get(
      strategy.routingStrategyId,
      strategy.routingStrategyVersion,
    );
    assert.ok(routing);
    assert.equal(
      after.routingStrategies.get(
        strategy.routingStrategyId,
        strategy.routingStrategyVersion,
      ),
      routing,
    );
  }
  for (const group of next.modelGroups ?? []) {
    const strategy = group.modelGroupStrategy;
    const registered = before.modelGroupStrategies?.get(
      strategy.modelGroupStrategyId,
      strategy.modelGroupStrategyVersion,
    );
    assert.ok(registered);
    assert.equal(
      after.modelGroupStrategies?.get(
        strategy.modelGroupStrategyId,
        strategy.modelGroupStrategyVersion,
      ),
      registered,
    );
  }
});

test("continuation fixtures obtain owner-scoped leases from actual canonical Engine tool turns", async () => {
  const {
    createCompiledGatewayDepsFromStore,
    createInstalledCompiledGatewayAuthority,
  } = await import("../targets/compiled-gateway.ts");
  const installed = createInstalledCompiledGatewayAuthority();
  const authority = await readCompiledAuthority();
  for (const { id: protocol } of PROTOCOLS) {
    for (const model of new Set([
      "openai/gpt-6-luna",
      "anthropic/claude-haiku-5.5",
      "google/gemini-3.8-flash",
      ...CONTINUATION_LOSS_STATE_MODELS,
    ])) {
      const route = compiledRoute(authority, model, protocol);
      assert.ok(route);
      const deployment = continuationSeedDeployment(route);
      assert.ok(deployment);
      const now = () => 1_800_000_000_000;
      const store = createInMemoryContinuationLeaseStore({ now });
      const deps = createCompiledGatewayDepsFromStore({
        authority: installed.authority,
        installed: installed.authority,
        state: {
          config: {
            server: { port: 0, masterKeyVerifier: "fixture-verifier" },
          },
        },
        baseEnv: {
          AA_ROUTER_ENVIRONMENT: "local",
          OPENAI_API_KEY: "synthetic-provider-key",
          ANTHROPIC_API_KEY: "synthetic-provider-key",
          GOOGLE_AI_API_KEY: "synthetic-provider-key",
        },
        continuationStore: store,
        now,
        continuationTtlMs: 60_000,
      });
      const seeded = await seedContinuationToolTurn({
        compiled: deps.compiled,
        ownerKey: "fixture-owner",
        clientDialectId: clientDialectIdForProtocol(protocol),
        model,
        deploymentId: deployment.deploymentId,
        callId: "fixture-client-call",
        request: deps.bindings
          .find(
            (binding) =>
              binding.clientDialectId === clientDialectIdForProtocol(protocol),
          )!
          .codec.decode(
            continuationSeedBody(protocol, model),
            undefined,
            new Headers({ "x-tokedex-fidelity-policy": "best_effort" }),
          ),
      });
      assert.equal(seeded.calls, 1);
      assert.ok(seeded.leases.length > 0);
      for (const lease of seeded.leases) {
        assert.equal(lease.ownerKey, "fixture-owner");
        assert.equal(lease.target.originDeploymentId, deployment.deploymentId);
        assert.ok(lease.publicModelGroup.includes(seeded.revision));
        assert.ok(
          lease.keys.some(
            (key) => key.type === "tool_call" && key.callId === seeded.callId,
          ),
        );
        assert.equal(lease.nativeWitness, undefined);
      }
    }
  }
});

test("continuation scope retains exact identities and durable Worker restart has no refusal exception", async () => {
  const { resolveScope, landedExchangeMinimum } =
    await import("../mock/scope.ts");
  const { refusalOnly } = await import("../matrix/expected-errors.ts");
  const ids = buildContinuationLossCells().map((cell) => cell.id);
  for (const targetKind of ["gateway-compiled", "worker-compiled"] as const) {
    const scope = await resolveScope("continuation-loss", {
      environment: {},
      targetKind,
    });
    assert.deepEqual(scope.cellIds, ids);
    assert.equal(scope.reportOnly.size, 0);
    assert.equal(scope.clientRequestCeiling, ids.length * 2);
    let minimum = 0;
    for (const cell of scope.cells) {
      const zeroHit = !(
        targetKind === "worker-compiled" &&
        "loss" in cell &&
        cell.loss === "restart"
      );
      const expected =
        zeroHit &&
        cell.slug === "google/gemini-3.8-flash" &&
        cell.fidelity === "strict";
      minimum += expected ? 1 : 2;
      assert.equal(
        refusalOnly(cell, "compiled", targetKind),
        expected,
        cell.id,
      );
      assert.deepEqual(
        [...scope.families.get(cell.id)!],
        [expected ? "expected_fidelity_rejection" : "semantic_pass"],
      );
    }
    const dispositions = Object.fromEntries(
      scope.cells.map((cell) => [
        cell.id,
        { green: true, outcome: [...scope.families.get(cell.id)!][0]! },
      ]),
    );
    assert.equal(landedExchangeMinimum(scope, dispositions), minimum);
  }
  await assert.rejects(
    resolveScope("continuation-loss", { environment: {}, record: true }),
    /mocked-only/u,
  );
});

test("continuation controller refuses unknown capabilities, concurrent cells and out-of-order transitions", async () => {
  const { startContinuationLossControl } =
    await import("../targets/continuation-loss-control.ts");
  const cell = buildContinuationLossCells()[0]!;
  const fixturePhase = {
    callId: "fixture-call",
    seedCalls: 1,
    seedModel: cell.slug,
    seedDeployment: "fixture-deployment",
    seedOwnerKey: "fixture-owner",
    seedPublicModelGroup: "fixture-namespace",
    priorRevision: "r",
    currentRevision: "r",
    instanceBefore: 1,
    instanceAfter: 1,
    mechanism: "seed" as const,
    originalLeaseHits: 1,
  };
  const fixture = await startContinuationLossControl({
    prepare: async () => fixturePhase,
    transition: async () => fixturePhase,
    inspect: async () => ({
      ownerKey: "fixture-owner",
      publicModelGroup: "fixture-namespace",
      hits: 0,
    }),
  });
  const post = (url: string, phase: string, cellId = cell.id) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cellId, phase }),
    });
  try {
    assert.equal(
      (await post(fixture.url.replace(/.$/u, "x"), "prepare")).status,
      500,
    );
    assert.equal((await post(fixture.url, "prepare", "unknown")).status, 500);
    assert.equal((await post(fixture.url, "transition")).status, 500);
    assert.equal((await post(fixture.url, "prepare")).status, 200);
    assert.equal((await post(fixture.url, "prepare")).status, 500);
    assert.equal((await post(fixture.url, "inspect")).status, 500);
    assert.equal((await post(fixture.url, "transition")).status, 500);
    assert.equal((await post(fixture.url, "inspect-present")).status, 200);
    assert.equal((await post(fixture.url, "inspect-present")).status, 500);
    assert.equal((await post(fixture.url, "transition")).status, 200);
    assert.equal((await post(fixture.url, "transition")).status, 500);
    assert.equal((await post(fixture.url, "inspect")).status, 200);
    assert.equal((await post(fixture.url, "transition")).status, 500);
  } finally {
    await fixture.stop();
  }
});

test("continuation lookup proof rejects changed owners, wrong namespaces, false hits and mislabeled mechanisms", async () => {
  const { assertContinuationLossLookup } =
    await import("../clients/continuation-loss.ts");
  for (const custody of ["embedded", "durable"] as const) {
    for (const loss of CONTINUATION_LOSS_MODES) {
      const cell = buildContinuationLossCells().find(
        (entry) => entry.loss === loss,
      )!;
      const mechanism =
        loss === "restart"
          ? custody === "durable"
            ? "durable-retained"
            : "embedded-restarted"
          : loss === "delayed"
            ? "expired"
            : loss === "config-change"
              ? "revision-replaced"
              : "model-namespace-changed";
      const changed = {
        callId: "call",
        seedCalls: 1,
        seedModel: cell.slug,
        seedDeployment: "deployment",
        seedOwnerKey: "exact-owner",
        seedPublicModelGroup:
          loss === "model-switch"
            ? "compiled-model-group\0old-revision\0tenant\0seed-model"
            : "compiled-model-group\0old-revision\0tenant\0current-model",
        priorRevision: "old-revision",
        currentRevision:
          loss === "config-change" ? "new-revision" : "old-revision",
        instanceBefore: 1,
        instanceAfter: loss === "restart" ? 2 : 1,
        originalLeaseHits: 1,
        mechanism,
      } as const;
      const prepared = {
        ...changed,
        seedPublicModelGroup:
          loss === "model-switch" || loss === "config-change"
            ? "compiled-model-group\0old-revision\0tenant\0current-model"
            : changed.seedPublicModelGroup,
      };
      const lookup = {
        ownerKey: "exact-owner",
        publicModelGroup:
          loss === "config-change"
            ? "compiled-model-group\0new-revision\0tenant\0current-model"
            : loss === "model-switch"
              ? "compiled-model-group\0old-revision\0tenant\0current-model"
              : changed.seedPublicModelGroup,
        hits: custody === "durable" && loss === "restart" ? 1 : 0,
      };
      assertContinuationLossLookup(cell, custody, prepared, changed, lookup);
      assert.throws(
        () =>
          assertContinuationLossLookup(cell, custody, prepared, changed, {
            ...lookup,
            ownerKey: "foreign-owner",
          }),
        /lease owner/u,
      );
      assert.throws(
        () =>
          assertContinuationLossLookup(cell, custody, prepared, changed, {
            ...lookup,
            hits: lookup.hits === 1 ? 0 : 1,
          }),
        /loss mechanism/u,
      );
      assert.throws(
        () =>
          assertContinuationLossLookup(
            cell,
            custody,
            prepared,
            { ...changed, mechanism: "seed" },
            lookup,
          ),
        /custody and requested mode/u,
      );
      const wrongNamespace =
        loss === "model-switch" || loss === "config-change"
          ? changed.seedPublicModelGroup
          : "wrong-namespace";
      assert.throws(() =>
        assertContinuationLossLookup(cell, custody, prepared, changed, {
          ...lookup,
          publicModelGroup: wrongNamespace,
        }),
      );
      if (loss === "config-change")
        assert.throws(() =>
          assertContinuationLossLookup(cell, custody, prepared, changed, {
            ...lookup,
            publicModelGroup:
              "compiled-model-group\0new-revision\0wrong-tenant\0current-model",
          }),
        );
    }
  }
});

test("continuation failure assessment preserves original assertions and exact refusals while cancelling the failed cell", async () => {
  const { createServer } = await import("node:http");
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { EndpointIntegrationRun } = await import("../run/run.ts");
  const { targetFromEnvironment } = await import("../run/target.ts");
  const { startContinuationLossControl, CONTINUATION_CONTROL_ENV } =
    await import("../targets/continuation-loss-control.ts");
  const { EXCHANGE_LEDGER_ENV } =
    await import("../run/model-group-admissions.ts");
  const { closeServer, listenLoopback } = await import("../targets/http.ts");
  const { ONE_SHOT_MARKER } = await import("../config/markers.ts");
  const authority = await readCompiledAuthority();
  const failedCell = buildContinuationLossCells().find(
    (cell) =>
      cell.protocol === "responses" &&
      cell.slug === "openai/gpt-6-luna" &&
      cell.fidelity === "strict" &&
      cell.loss === "delayed",
  )!;
  const refusedCell = buildContinuationLossCells().find(
    (cell) =>
      cell.protocol === "responses" &&
      cell.slug === "google/gemini-3.8-flash" &&
      cell.fidelity === "strict" &&
      cell.loss === "delayed",
  )!;
  const servedCell = {
    ...failedCell,
    fidelity: "best_effort" as const,
    id: failedCell.id.replace("::strict::", "::best_effort::"),
  };
  const directory = await mkdtemp(
    join(tmpdir(), "continuation-failure-evidence-"),
  );
  let serial = 0;
  let publicRequests = 0;
  let preparationCount = 0;
  let deployment = "";
  let mode: "assertion" | "refusal" | "served" = "assertion";
  let exchanges: { at: number; model: string }[] = [];
  let configChange = false;
  const phase = (mechanism: "seed" | "expired" | "revision-replaced") => ({
    callId: `fixture-call-${++serial}`,
    seedCalls: 1,
    seedModel: "fixture-model",
    seedDeployment: deployment,
    seedOwnerKey: "fixture-owner",
    seedPublicModelGroup:
      "compiled-model-group\0revision\0tenant\0fixture-model",
    priorRevision: "revision",
    currentRevision: mechanism === "revision-replaced" ? "next" : "revision",
    instanceBefore: 1,
    instanceAfter: 1,
    mechanism,
    originalLeaseHits: mechanism === "seed" ? 1 : 0,
  });
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/_ledger/exchanges") {
      response.end(JSON.stringify(exchanges));
      return;
    }
    publicRequests += 1;
    if (publicRequests === 1 || mode === "served")
      exchanges.push({ at: serial, model: "fixture-model" });
    if (mode === "assertion") {
      response.writeHead(503);
      response.end(JSON.stringify({ error: "original fixture HTTP failure" }));
      return;
    }
    if (publicRequests === 2 && mode === "refusal") {
      response.writeHead(422);
      response.end(
        JSON.stringify({
          error: {
            code: "unsupported",
            message:
              "request cannot be represented by this deployment without losing required state: $.input[1].providerState",
          },
        }),
      );
      return;
    }
    response.setHeader("x-tokedex-deployment", deployment);
    const selected = authority.deployments.find(
      (entry) => entry.deploymentId === deployment,
    )!;
    response.setHeader("x-tokedex-provider", selected.providerId);
    response.setHeader("x-tokedex-model", selected.upstreamModelId);
    response.setHeader(
      "x-tokedex-fidelity-policy",
      mode === "served" ? servedCell.fidelity : "strict",
    );
    response.setHeader("x-tokedex-local-provider", "proxy");
    response.end(JSON.stringify({ output_text: ONE_SHOT_MARKER }));
  });
  const origin = await listenLoopback(server);
  const control = await startContinuationLossControl({
    prepare: async (cell) => {
      preparationCount += 1;
      publicRequests = 0;
      exchanges = [];
      deployment = compiledRoute(
        authority,
        cell.slug,
        cell.protocol,
      )!.deployments.at(-1)!.deploymentId;
      return phase("seed");
    },
    transition: async () =>
      phase(configChange ? "revision-replaced" : "expired"),
    inspect: async () => ({
      ownerKey: "fixture-owner",
      publicModelGroup: `compiled-model-group\0${configChange && publicRequests > 1 ? "next" : "revision"}\0tenant\0fixture-model`,
      hits: publicRequests === 1 ? 1 : 0,
    }),
  });
  const key = "synthetic-unused-unit-key";
  const target = targetFromEnvironment({
    AA_ROUTER_INTEGRATION_BASE_URL: origin,
    AA_ROUTER_INTEGRATION_TARGET_KIND: "gateway",
  });
  assert.ok(target);
  const run = new EndpointIntegrationRun({
    continuationCustody: "embedded",
    continuationHttpBoundary: "authenticated-entrypoint",
    authority,
    apiKey: key,
    environment: {
      [CONTINUATION_CONTROL_ENV]: control.url,
      [EXCHANGE_LEDGER_ENV]: origin,
      AA_ROUTER_INTEGRATION_ORCHESTRATED_REPLAY: "mocked-replay-v1",
    },
    context: {
      apiKey: key,
      baseUrl: origin,
      allowLocalProvider: true,
      temporaryRoot: directory,
      requestHeaders: {},
      contextWindow: 64000,
      stirrupPython: "unused-python",
    },
    harnessCommit: "c".repeat(40),
    runDirectory: directory,
    runId: "continuation-failure-evidence",
    temporaryRoot: directory,
    target,
    preflight: {
      availableSlugs: new Set(),
      providerScopes: new Map(),
      contextWindows: new Map(),
      errors: [],
      checks: [],
      raw: { models: { responseText: "{}", headers: {}, status: 200 } },
      release: { commit_sha: "c".repeat(40) },
    },
  });
  try {
    await run.executeContinuationLoss(failedCell);
    mode = "refusal";
    await run.executeContinuationLoss(refusedCell);
    mode = "served";
    await run.executeContinuationLoss(servedCell);
    configChange = true;
    for (const [custody, boundary] of [
      ["embedded", "authenticated-entrypoint"],
      ["durable", "authenticated-composed-authority"],
    ] as const) {
      const configured = new EndpointIntegrationRun({
        ...run,
        continuationCustody: custody,
        continuationHttpBoundary: boundary,
      });
      const result = await configured.executeContinuationLoss({
        ...servedCell,
        id: servedCell.id.replace("delayed", "config-change"),
        loss: "config-change",
      });
      assert.equal(result.row?.classification, "pass", result.row?.reason);
    }
    const rows = (await readFile(join(directory, "attempts.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(rows.length, 5);
    assert.equal(
      rows[3].continuation_loss.http_boundary,
      "authenticated-entrypoint",
    );
    assert.equal(
      rows[4].continuation_loss.http_boundary,
      "authenticated-composed-authority",
    );
    assert.equal(rows[0].classification, "routing_or_affinity_failure");
    assert.match(rows[0].reason, /original fixture HTTP failure/u);
    assert.match(
      rows[0].supportability.observed_reason,
      /original fixture HTTP failure/u,
    );
    assert.equal(rows[1].classification, "sdk_ir_fidelity_failure");
    assert.equal(rows[1].http_status, 422);
    assert.match(
      rows[1].reason,
      /without losing required state: \$\.input\[1\]\.providerState/u,
    );
    assert.match(
      rows[1].supportability.observed_reason,
      /without losing required state: \$\.input\[1\]\.providerState/u,
    );
    assert.equal(rows[1].provider_dispatched, false);
    assert.equal(rows[2].classification, "pass");
    assert.equal(rows[2].serving_routes[0].fidelity_policy, "best_effort");
    assert.equal(rows[2].provider_dispatched, true);
    assert.equal(
      preparationCount,
      5,
      "failed cell cancellation left the controller poisoned",
    );
  } finally {
    await control.stop();
    await closeServer(server);
    await rm(directory, { recursive: true, force: true });
  }
});

test("Chat continuation effort follows the reachable Groups' tools pin", async () => {
  const shipped = await readCompiledAuthority();
  // No shipped Chat Group pins effort none for tools: OpenAI's run over its
  // Responses members. Pin gpt-6-luna's here, as its native Chat Group did.
  const authority = structuredClone(shipped);
  const admission = singleWireOperation(
    authority.deploymentGroups.find(
      (group) =>
        group.publicModelId === "openai/gpt-6-luna" &&
        group.clientDialectId === "openai.chat-completions",
    )!,
  ).fidelityAdmission!;
  admission.degradationDecisions = [
    ...admission.degradationDecisions!,
    {
      ...admission.degradationDecisions![0]!,
      degradationId: TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID,
    },
  ];
  assert.equal(continuationChatEffort(shipped, "openai/gpt-6-luna"), undefined);
  // Stated from the authority, not through compiledRoute: the root's own
  // listed Chat Group, else its listed ModelGroup's declared Chat candidates.
  // "none" exactly when each pins effort none for tools, whatever its effort
  // domain admits.
  const listedChat = (group: {
    enabled: boolean;
    discovery?: { listed?: boolean };
  }) => group.enabled && group.discovery?.listed === true;
  const pinsTools = (group: {
    groupId: string;
    operations: readonly {
      fidelityAdmission?: {
        degradationDecisions?: readonly { degradationId: string }[];
      };
    }[];
  }) =>
    singleWireOperation(group).fidelityAdmission?.degradationDecisions?.some(
      (decision) =>
        decision.degradationId === TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID,
    ) === true;
  const pinned = (root: string) => {
    const own = authority.deploymentGroups.find(
      (group) =>
        listedChat(group) &&
        group.publicModelId === root &&
        group.clientDialectId === "openai.chat-completions",
    );
    const candidates =
      authority.modelGroups
        ?.find((group) => listedChat(group) && group.publicModelId === root)
        ?.clientDialects.find(
          (dialect) => dialect.clientDialectId === "openai.chat-completions",
        )
        ?.candidates.map(({ groupId }) =>
          authority.deploymentGroups.find((group) => group.groupId === groupId),
        ) ?? [];
    const declared = own === undefined ? candidates : [own];
    const groups = declared.filter((group) => group !== undefined);
    return (
      groups.length > 0 &&
      groups.length === declared.length &&
      groups.every(pinsTools)
    );
  };
  const roots = [
    ...new Set([
      "openai/gpt-6-luna",
      "anthropic/claude-haiku-5.5",
      "google/gemini-3.8-flash",
      ...CONTINUATION_LOSS_STATE_MODELS,
    ]),
  ];
  const pinnedRoot = roots.find(pinned);
  assert.ok(pinnedRoot, "no continuation root pins Chat effort none for tools");
  assert.ok(roots.some((root) => !pinned(root)));
  for (const root of roots) {
    const effort = continuationChatEffort(authority, root);
    assert.equal(effort, pinned(root) ? "none" : undefined, root);
    const body = continuationLossBody(
      "chat-completions",
      root,
      "client-call",
      undefined,
      effort,
    );
    assert.equal(
      "reasoning_effort" in body ? body.reasoning_effort : undefined,
      effort,
    );
  }
  const candidateAuthority = structuredClone(authority);
  const chatGroup = (root: string) =>
    candidateAuthority.deploymentGroups.find(
      (entry) =>
        entry.publicModelId === root &&
        entry.clientDialectId === "openai.chat-completions",
    )!;
  const openai = chatGroup(pinnedRoot);
  const anthropic = chatGroup(roots.find((root) => !pinned(root))!);
  const modelGroup = {
    modelGroupId: "fixture-effort-model-group",
    enabled: true,
    discovery: { listed: true },
    publicModelId: "fixture-effort-root",
    modelGroupStrategy: { modelGroupStrategyId: "fixture-strategy" },
    maxRequestNativeAttempts: 2,
    clientDialects: [
      {
        clientDialectId: "openai.chat-completions",
        candidates: [
          { modelId: "fixture-openai", groupId: openai.groupId },
          { modelId: "fixture-anthropic", groupId: anthropic.groupId },
        ],
      },
    ],
  };
  candidateAuthority.modelGroups = [
    ...(candidateAuthority.modelGroups ?? []),
    modelGroup,
  ];
  assert.equal(
    continuationChatEffort(candidateAuthority, modelGroup.publicModelId),
    undefined,
  );
  modelGroup.clientDialects[0]!.candidates.pop();
  assert.equal(
    continuationChatEffort(candidateAuthority, modelGroup.publicModelId),
    "none",
  );
  // The effort domain does not decide: widening or emptying it keeps the
  // stated none while the pin stays, and removing the pin drops it.
  const modified = structuredClone(authority);
  const group = modified.deploymentGroups.find(
    (entry) =>
      entry.publicModelId === pinnedRoot &&
      entry.clientDialectId === "openai.chat-completions",
  )!;
  const binding = singleWireOperation(group)
    .effectiveBehaviorBindings!.flatMap((entry) => entry.parameterBindings)
    .find((entry) => entry.parameterId === "reasoning.effort")!;
  const domain = modified.parameterDomainDefinitions!.find(
    (entry) => entry.parameterDomainId === binding.parameterDomainId,
  )!;
  domain.domain.values = ["none"];
  assert.equal(continuationChatEffort(modified, pinnedRoot), "none");
  domain.domain.values = ["none", "low", "high"];
  assert.equal(continuationChatEffort(modified, pinnedRoot), "none");
  const modifiedAdmission = singleWireOperation(group).fidelityAdmission!;
  modifiedAdmission.degradationDecisions =
    modifiedAdmission.degradationDecisions!.filter(
      (decision) =>
        decision.degradationId !== TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID,
    );
  assert.equal(continuationChatEffort(modified, pinnedRoot), undefined);
  assert.equal(continuationChatEffort(authority, "unbound-root"), undefined);
});

test("continuation response uses selected-deployment admission and rejects missing, unmapped and incorrect echoes", async () => {
  const { assertLiveResponse } = await import("../clients/curl.ts");
  const { admittedFidelityPolicy } =
    await import("../targets/slug-bindings.ts");
  const route = structuredClone(
    compiledRoute(
      await readCompiledAuthority(),
      "openai/gpt-6-luna",
      "responses",
    )!,
  );
  const selected = route.deployments[0]!;
  // A deployment that takes only strict serves a best effort request strictly.
  selected.fidelityRequestModes = ["strict"];
  const response = {
    status: 200,
    responseText: "{}",
    headers: {
      "x-tokedex-deployment": selected.deploymentId,
      "x-tokedex-provider": selected.providerId,
      "x-tokedex-model": selected.upstreamModelId,
      "x-tokedex-fidelity-policy": "strict",
    },
  };
  const cell = { fidelity: "best_effort" };
  const proxyResponse = {
    ...response,
    headers: { ...response.headers, "x-tokedex-local-provider": "proxy" },
  };
  const fidelityEcho = (id: string | undefined) =>
    admittedFidelityPolicy(route, id, cell.fidelity);
  assert.equal(
    assertLiveResponse(proxyResponse, cell, {
      fidelityEcho,
      allowLocalProvider: true,
    })?.deployment,
    selected.deploymentId,
  );
  for (const context of [
    { fidelityEcho },
    { fidelityEcho, allowLocalProvider: false },
  ]) {
    assert.throws(
      () => assertLiveResponse(proxyResponse, cell, context),
      /proxy provider response is invalid live evidence/u,
    );
  }
  const context = {
    fidelityEcho: (id: string | undefined) =>
      admittedFidelityPolicy(route, id, cell.fidelity),
  };
  assert.doesNotThrow(() => assertLiveResponse(response, cell, context));
  for (const changed of [
    { "x-tokedex-fidelity-policy": "best_effort" },
    { "x-tokedex-fidelity-policy": "" },
    { "x-tokedex-deployment": "unmapped-deployment" },
    { "x-tokedex-deployment": "" },
  ])
    assert.throws(() =>
      assertLiveResponse(
        { ...response, headers: { ...response.headers, ...changed } },
        cell,
        context,
      ),
    );
});

test("plain Google signature loss requires exact native refusal and no dispatch", async () => {
  const { assertPlainSignatureLoss, PLAIN_SIGNATURE_LOSS_MESSAGE } =
    await import("../clients/continuation-loss.ts");
  const response = {
    status: 422,
    responseText: JSON.stringify({
      error: { code: "unsupported", message: PLAIN_SIGNATURE_LOSS_MESSAGE },
    }),
  };
  assert.doesNotThrow(() => assertPlainSignatureLoss(response, 0));
  for (const malformed of [
    { ...response, status: 400 },
    {
      ...response,
      responseText: JSON.stringify({
        error: {
          code: "invalid_request",
          message: PLAIN_SIGNATURE_LOSS_MESSAGE,
        },
      }),
    },
    {
      ...response,
      responseText: JSON.stringify({
        error: {
          code: "unsupported",
          message: PLAIN_SIGNATURE_LOSS_MESSAGE.replace("input[1]", "input[2]"),
        },
      }),
    },
    {
      ...response,
      responseText: JSON.stringify({
        error: {
          code: "unsupported",
          message: "replayed-tool-signature-requires-best-effort",
        },
      }),
    },
  ])
    assert.throws(() => assertPlainSignatureLoss(malformed, 0));
  assert.throws(() => assertPlainSignatureLoss(response, 1));
});
