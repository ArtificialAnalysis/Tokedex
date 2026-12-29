import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "vitest";

import { buildMatrix, manifestHash } from "../matrix/cells.ts";
import {
  FAULT_KINDS,
  REFUSAL_PROVIDERS,
  buildFaultCells,
  faultTargets,
} from "../matrix/fault-cells.ts";
import { createFaultPlan, faultAction } from "../mock/faults.ts";
import { resolveScope } from "../mock/scope.ts";
import { EndpointIntegrationRun } from "../run/run.ts";
import {
  faultMarker,
  faultRequestBody,
  judgeFaultCell,
  streamCompleted,
} from "../scenarios/fault.ts";
import { TARGET_CAPABILITIES } from "../targets/capabilities.ts";
import { fixtureValue } from "./fixture-values.ts";
import type { FaultBudget } from "../scenarios/fault.ts";
import type { CompiledAuthorityDocument } from "../targets/slug-bindings.ts";

function intercepted(
  marker: string,
  {
    deployment,
    stream = false,
  }: { deployment?: string; stream?: boolean } = {},
) {
  return {
    body: faultRequestBody("chat-completions", "gpt-4o-mini", marker, stream),
    deployment,
    key: "one-shot",
    model: "gpt-4o-mini",
    provider: "openai",
    stream,
    wire: "chat-completions",
  };
}

test("the fault cells cover every multi-host Group and stay outside the parity matrix", async () => {
  const targets = faultTargets();
  assert.ok(targets.length > 0, "the catalogue needs a Group on two hosts");
  const slugs = new Set(targets.map((target) => target.slug));
  const cells = buildFaultCells();
  assert.ok(slugs.size > 0);
  for (const fault of FAULT_KINDS) {
    const matches = cells.filter((cell) => cell.fault === fault);
    assert.equal(matches.length, targets.length, fault);
  }
  const matrix = await buildMatrix();
  const matrixIds = new Set(matrix.map((cell) => cell.id));
  assert.ok(cells.every((cell) => !matrixIds.has(cell.id)));
  for (const cell of cells.filter(
    (candidate) => candidate.fault === "refusal",
  )) {
    const target = targets.find(
      (candidate) =>
        candidate.slug === cell.slug && candidate.protocol === cell.protocol,
    );
    assert.equal(
      cell.static_limitation !== undefined,
      target!.providers.some((provider) => !REFUSAL_PROVIDERS.has(provider)),
      cell.id,
    );
  }
  // Only a refusal a member cannot classify is a static row.
  assert.ok(
    cells.every(
      (cell) =>
        cell.fault === "refusal" || cell.static_limitation === undefined,
    ),
  );
});

function inventedAuthority(
  groups: {
    publicModelId: string;
    dialect: string;
    providers: string[];
    ceiling?: number;
  }[],
): CompiledAuthorityDocument {
  const deployments = groups.flatMap((group, index) =>
    group.providers.map((providerId, member) => ({
      deploymentId: `invented-${index}-${member}`,
      providerId,
      enabled: true,
      operations: [
        {
          operationId: "chat",
          providerDialectId: "openai.chat-completions",
          effectiveBehaviorBindings: [],
        },
      ],
    })),
  );
  return {
    deployments,
    deploymentGroups: groups.map((group, index) => ({
      groupId: `invented-group-${index}`,
      publicModelId: group.publicModelId,
      clientDialectId: group.dialect,
      enabled: true,
      discovery: { listed: true },
      deploymentIds: group.providers.map(
        (_provider, member) => `invented-${index}-${member}`,
      ),
      ...(group.ceiling === undefined
        ? {}
        : { totalNativeAttemptCeiling: group.ceiling }),
      operations: [
        {
          operationId: "chat",
          providerDialectId: "openai.chat-completions",
          effectiveBehaviorBindings: [],
        },
      ],
    })),
  } as unknown as CompiledAuthorityDocument;
}

test("only Groups with members on different providers get fault cells", () => {
  const [compatible] = [...REFUSAL_PROVIDERS].filter(
    (provider) => provider !== "openai" && provider !== "google",
  );
  const authority = inventedAuthority([
    {
      publicModelId: "invented/one-host",
      dialect: "openai.chat-completions",
      providers: ["openai", "openai"],
    },
    {
      publicModelId: "invented/two-hosts",
      dialect: "openai.chat-completions",
      providers: ["openai", compatible!],
    },
    {
      publicModelId: "invented/two-hosts",
      dialect: "openai.responses",
      providers: ["openai", compatible!],
    },
    {
      publicModelId: "invented/silent-host",
      dialect: "anthropic.messages",
      providers: ["anthropic", "google"],
    },
  ]);
  assert.deepEqual(
    faultTargets(authority).map(({ slug, protocol }) => `${slug} ${protocol}`),
    [
      "invented/silent-host messages",
      "invented/two-hosts responses",
      "invented/two-hosts chat-completions",
    ],
  );
  const cells = buildFaultCells(authority);
  assert.deepEqual(
    cells
      .filter(
        (cell) =>
          cell.fault === "refusal" && cell.static_limitation !== undefined,
      )
      .map((cell) => cell.slug),
    ["invented/silent-host"],
  );
});

test("the fault plan fails the first member, then lets another serve", () => {
  const plan = createFaultPlan();
  // Tagged: every attempt at the first member fails, whatever its retries.
  const tagged = faultMarker("rate-limited", 3, "tagged");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const action = plan.intercept(intercepted(tagged, { deployment: "a" }));
    assert.equal(action?.kind, "status");
    assert.equal(action?.kind === "status" && action.status, 429);
  }
  assert.equal(
    plan.intercept(intercepted(tagged, { deployment: "b" })),
    undefined,
  );
  assert.deepEqual(
    plan.ledger("tagged")?.entries.map((entry) => entry.fault),
    ["rate-limited", "rate-limited", "rate-limited", null],
  );

  // Untagged: the first member's attempt budget, in order.
  const ordered = faultMarker("unavailable", 1, "ordered");
  assert.equal(plan.intercept(intercepted(ordered))?.kind, "status");
  assert.equal(plan.intercept(intercepted(ordered)), undefined);
  assert.deepEqual(
    plan.ledger("ordered")?.entries.map((entry) => entry.fault),
    ["unavailable", null],
  );

  // A reset drops the connection before any answer.
  assert.deepEqual(
    plan.intercept(intercepted(faultMarker("reset", 1, "dropped"))),
    { kind: "reset" },
  );
});

test("an OpenAI-compatible host refuses in OpenAI's vocabulary; Anthropic cannot refuse", () => {
  const compatible = [...REFUSAL_PROVIDERS].find(
    (provider) => provider !== "openai" && provider !== "google",
  );
  assert.deepEqual(
    faultAction("refusal", compatible!),
    faultAction("refusal", "openai"),
  );
  assert.notEqual(faultAction("refusal", "openai"), undefined);
  assert.equal(faultAction("refusal", "anthropic"), undefined);
});

test("the fault plan faults only the first answer after commitment and every refused one", () => {
  const plan = createFaultPlan();
  const midStream = faultMarker("mid-stream-reset", 3, "committed");
  assert.deepEqual(plan.intercept(intercepted(midStream, { stream: true })), {
    kind: "reset-after-first-content",
  });
  assert.equal(
    plan.intercept(intercepted(midStream, { stream: true })),
    undefined,
  );

  // Every attempt at a refusal is refused, so a second one would show.
  const refusal = faultMarker("refusal", 3, "refused");
  for (const deployment of ["a", "b"]) {
    const action = plan.intercept(intercepted(refusal, { deployment }));
    assert.equal(action?.kind === "status" && action.status, 400);
  }
  assert.deepEqual(
    plan.ledger("refused")?.entries.map((entry) => entry.deployment),
    ["a", "b"],
  );

  // A request without a marker is served and leaves no ledger.
  assert.equal(
    plan.intercept({
      ...intercepted("no marker"),
      body: faultRequestBody("chat-completions", "m", "", false),
    }),
    undefined,
  );
  assert.equal(plan.ledger("unmarked"), undefined);
});

const TAGGED = {
  evidence: "deployment-tag" as const,
  maxAttempts: 6,
  memberAttempts: 3,
  memberModels: new Map([
    ["a", "m"],
    ["b", "m"],
  ]),
  members: new Set(["a", "b"]),
};
const served = { completed: true, status: 200, text: "AA_MATRIX_ONE_SHOT_OK" };
const entry = (
  deployment: string | null,
  fault: string | null,
  model = "m",
) => ({
  deployment,
  fault,
  model,
  stream: false,
});

test("a fallback passes only when another member serves within budget and the route says so", async () => {
  const { ONE_SHOT_MARKER } = await import("../config/markers.ts");
  const answer = { ...served, text: ONE_SHOT_MARKER };
  const faulted = [
    entry("a", "unavailable"),
    entry("a", "unavailable"),
    entry("a", "unavailable"),
  ];
  const judge = (
    entries: ReturnType<typeof entry>[],
    deployment: string | undefined,
    budget: FaultBudget = TAGGED,
    observation = answer,
  ) =>
    judgeFaultCell({
      budget,
      fault: "unavailable",
      ledger: { entries },
      observation: { ...observation, deployment },
    });

  assert.deepEqual(judge([...faulted, entry("b", null)], "b"), {
    pass: true,
    reason: "unavailable on the first member fell back to b",
  });
  assert.match(
    judge([...faulted, entry("b", null)], "a").reason,
    /route names a, but b served/u,
  );
  assert.match(
    judge([...faulted, entry("b", null)], undefined).reason,
    /names no serving deployment/u,
  );
  assert.match(
    judge([...faulted.slice(0, 2), entry("b", null)], "b").reason,
    /attempted 2 times, not its budget of 3/u,
  );
  assert.match(
    judge([...faulted, entry("a", null)], "a").reason,
    /reached a, the member that failed/u,
  );
  assert.match(
    judge([...faulted, entry("b", null)], "b", { ...TAGGED, maxAttempts: 3 })
      .reason,
    /4 attempts exceed the group's ceiling of 3/u,
  );
  assert.match(
    judge([...faulted, entry("b", null)], "b", TAGGED, {
      ...answer,
      status: 503,
    }).reason,
    /fallback did not answer \(HTTP 503\)/u,
  );
  assert.match(judge([], "b").reason, /never saw the request/u);

  // Without tags only the order is known. Members serving different models
  // are told apart by the model each attempt asked for.
  const crossModel = {
    evidence: "attempt-order" as const,
    maxAttempts: 2,
    memberAttempts: 1,
    memberModels: new Map([
      ["luna", "fixture-luna-model"],
      ["haiku", "fixture-haiku-model"],
    ]),
    members: new Set(["luna", "haiku"]),
  };
  const failedLuna = entry(null, "unavailable", "fixture-luna-model");
  assert.deepEqual(
    judge(
      [failedLuna, entry(null, null, "fixture-haiku-model")],
      "haiku",
      crossModel,
    ),
    {
      pass: true,
      reason: "unavailable on the first member fell back to haiku",
    },
  );
  // A retry of the member that failed is not a fallback.
  assert.match(
    judge(
      [failedLuna, entry(null, null, "fixture-luna-model")],
      "haiku",
      crossModel,
    ).reason,
    /reached fixture-luna-model, the model that failed/u,
  );
  // The route must name the member whose model served.
  assert.match(
    judge(
      [failedLuna, entry(null, null, "fixture-haiku-model")],
      "luna",
      crossModel,
    ).reason,
    /route names luna, which serves fixture-luna-model, but fixture-haiku-model served/u,
  );
  assert.match(
    judge(
      [failedLuna, entry(null, null, "fixture-haiku-model")],
      "elsewhere",
      crossModel,
    ).reason,
    /outside the group/u,
  );
  // Members serving one model cannot be told from a retry without tags.
  const twins = {
    ...crossModel,
    memberModels: new Map([
      ["worker-a", "m"],
      ["worker-b", "m"],
    ]),
    members: new Set(["worker-a", "worker-b"]),
  };
  assert.deepEqual(
    judge([entry(null, "unavailable"), entry(null, null)], "worker-b", twins),
    {
      evidence: "member-unproven",
      pass: true,
      reason:
        "unavailable was followed by a served attempt, but members that serve one model cannot be told apart without deployment tags",
    },
  );
});

test("nothing may fall back after commitment or from a refusal", () => {
  const judge = (
    fault: string,
    entries: ReturnType<typeof entry>[],
    observation: Partial<typeof served> & { deployment?: string },
  ) =>
    judgeFaultCell({
      budget: TAGGED,
      fault,
      ledger: { entries },
      observation: { ...served, deployment: undefined, ...observation },
    });
  assert.equal(
    judge("mid-stream-reset", [entry("a", "mid-stream-reset")], {
      completed: false,
      deployment: "a",
    }).pass,
    true,
  );
  assert.match(
    judge("mid-stream-reset", [entry("a", "mid-stream-reset")], {
      completed: true,
    }).reason,
    /completed although its provider reset it/u,
  );
  assert.match(
    judge(
      "mid-stream-reset",
      [entry("a", "mid-stream-reset"), entry("b", null)],
      { completed: true },
    ).reason,
    /attempted 2 times; nothing may be attempted after it/u,
  );
  assert.equal(
    judge("refusal", [entry("a", "refusal")], { status: 400 }).pass,
    true,
  );
  assert.match(
    judge("refusal", [entry("a", "refusal")], { status: 200 }).reason,
    /refusal was answered with HTTP 200/u,
  );
  assert.match(
    judge("refusal", [entry("a", "refusal")], {
      deployment: "b",
      status: 400,
    }).reason,
    /route names b, not a/u,
  );
});

test("a stream that failed after commitment is not complete, even with a terminator", () => {
  // Chat Completions has no error event: the error chunk precedes [DONE].
  assert.equal(
    streamCompleted(
      "chat-completions",
      'data: {"choices":[{"delta":{"content":"AA"}}]}\n\ndata: {"error":{"message":"upstream"}}\n\ndata: [DONE]\n\n',
    ),
    false,
  );
  assert.equal(
    streamCompleted(
      "chat-completions",
      'data: {"choices":[{"delta":{"content":"AA"}}]}\n\ndata: [DONE]\n\n',
    ),
    true,
  );
  assert.equal(
    streamCompleted(
      "messages",
      'event: message_start\ndata: {}\n\nevent: error\ndata: {"type":"error"}\n\n',
    ),
    false,
  );
  assert.equal(
    streamCompleted("responses", "event: response.completed\ndata: {}\n\n"),
    true,
  );
});

test("the fault scope runs its own cells and leaves the matrix alone", async () => {
  const scope = await resolveScope("fault", {
    environment: {},
    targetKind: "gateway",
  });
  const all = await resolveScope("all", {
    environment: {},
    targetKind: "gateway",
  });
  // Static cells are recorded through the filter but hold no family.
  const runnable = buildFaultCells().filter(
    (cell) => cell.static_limitation === undefined,
  );
  assert.deepEqual(
    [...scope.cellIds],
    runnable.map((cell) => cell.id),
  );
  assert.deepEqual(
    [...(scope.families.get(scope.cellIds[0] ?? "") ?? [])],
    ["semantic_pass"],
  );
  // Neither suite filter reaches the other's tests.
  const faultFilter = new RegExp(scope.nameFilter, "u");
  const allFilter = new RegExp(all.nameFilter, "u");
  for (const cell of await buildMatrix()) {
    assert.ok(!faultFilter.test(`representative endpoint matrix ${cell.id}`));
  }
  for (const { id } of buildFaultCells()) {
    assert.ok(faultFilter.test(`fault-injection scenarios ${id}`));
    assert.ok(!allFilter.test(`fault-injection scenarios ${id}`));
  }
  // The matrix keeps its hash, and a fault stamp never carries it, so a
  // fault run can never pass for parity evidence.
  assert.equal(all.matrixHash, manifestHash(await buildMatrix()));
  assert.notEqual(scope.matrixHash, all.matrixHash);
});

function faultRun(
  gatewayVariant: "gateway" | "worker" | "gateway-compiled" | "worker-compiled",
  authority?: CompiledAuthorityDocument,
  root = tmpdir(),
) {
  return new EndpointIntegrationRun({
    continuationCustody: "embedded",
    continuationHttpBoundary: "authenticated-entrypoint",
    apiKey: "synthetic-unused-key",
    ...(authority === undefined ? {} : { authority }),
    context: {
      apiKey: "synthetic-unused-key",
      baseUrl: "http://127.0.0.1:1",
      contextWindow: 64_000,
      requestHeaders: {},
      stirrupPython: "python",
      temporaryRoot: root,
    },
    environment: {},
    harnessCommit: "a".repeat(40),
    preflight: {
      availableSlugs: new Set(),
      checks: [],
      contextWindows: new Map(),
      errors: [],
      providerScopes: new Map(),
      raw: { models: { headers: {}, responseText: "{}", status: 200 } },
    },
    runDirectory: root,
    runId: "fault-budget",
    target: {
      baseUrl: "http://127.0.0.1:1",
      capabilities: TARGET_CAPABILITIES[gatewayVariant],
      kind: "router",
      label: "fault budget fixture",
      loopback: true,
      protocol: "router",
      source: "configured",
      gatewayVariant,
    },
    temporaryRoot: root,
  });
}

test("each gateway variant's fault budget is its own retry policy or its compiled authority", () => {
  const cell = {
    ...fixtureValue(
      buildFaultCells().find((candidate) => candidate.fault === "unavailable"),
    ),
    protocol: "messages",
    slug: "invented/model",
  };
  for (const target of ["gateway", "worker"] as const) {
    assert.equal(faultRun(target).faultBudget(cell, undefined), undefined);
  }

  const group = (deploymentIds: string[]) => ({
    deploymentGroups: [
      {
        deploymentIds,
        discovery: { listed: true },
        enabled: true,
        groupId: "haiku-messages",
        operations: [
          {
            operationId: "chat.completions",
            providerDialectId: "anthropic.messages",
            effectiveBehaviorBindings: [],
          },
        ],
        publicModelId: "fixture-haiku-model-dated",
        clientDialectId: "anthropic.messages",
        totalNativeAttemptCeiling: 4,
      },
    ],
    deployments: ["haiku-1", "haiku-2"].map((deploymentId) => ({
      deploymentId,
      enabled: true,
      limits: { maxNativeAttempts: 2 },
      providerId: "anthropic",
      upstreamModelId: "fixture-haiku-model-dated",
      operations: [
        {
          operationId: "chat.completions",
          providerDialectId: "anthropic.messages",
          effectiveBehaviorBindings: [],
        },
      ],
    })),
  });
  const binding = {
    kind: "stand-in" as const,
    requestModel: "fixture-haiku-model-dated",
    slug: "invented/model",
  };
  assert.deepEqual(
    faultRun("gateway-compiled", group(["haiku-1", "haiku-2"])).faultBudget(
      cell,
      binding,
    ),
    {
      evidence: "deployment-tag",
      maxAttempts: 4,
      memberAttempts: 2,
      memberModels: new Map([
        ["haiku-1", "fixture-haiku-model-dated"],
        ["haiku-2", "fixture-haiku-model-dated"],
      ]),
      members: new Set(["haiku-1", "haiku-2"]),
    },
  );
  // Both current Worker targets tag compiled members through the local proxy.
  assert.equal(
    faultRun("worker", group(["haiku-1", "haiku-2"])).faultBudget(cell, binding)
      ?.evidence,
    "deployment-tag",
  );
  // A one-member Group has nothing to fall back to.
  assert.equal(
    faultRun("gateway-compiled", group(["haiku-1"])).faultBudget(cell, binding),
    undefined,
  );
  assert.equal(
    faultRun("gateway-compiled", group(["haiku-1", "haiku-2"])).faultBudget(
      cell,
      { kind: "unbound", reason: "none", slug: "invented/model" },
    ),
    undefined,
  );
});
