import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import assert from "node:assert/strict";
import { VERTEX_CHAT_HOST } from "@tokedex/provider-configuration/vertex-hosts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { sealArtifact } from "@tokedex/provider-configuration";
import { composeCatalogueFile } from "@tokedex/provider-configuration/catalogue-file";
import type { CompiledAuthorityDocument } from "../targets/compiled-route.ts";
import {
  expectedPublicReason,
  FIDELITY_RULES,
  matchesRule,
  refusalOnly,
} from "../matrix/expected-errors.ts";
import {
  requiresCustomToolDisclosure,
  assertCustomToolDisclosure,
} from "../run/request-budget.ts";

function copilotRuleFixture(
  includeMixed = false,
  includeNarrowApproximate = false,
  includeUnboundApproximate = false,
) {
  const cases = [
    {
      name: "approximate",
      custom: true,
      efforts: ["medium", "high"],
      losses: ["custom-tool-as-string-function"],
    },
    {
      name: "pinned",
      custom: true,
      efforts: ["none"],
      losses: [
        "custom-tool-as-string-function",
        "pin-reasoning-effort-none-with-tools",
      ],
    },
    {
      name: "unbound",
      custom: true,
      efforts: undefined,
      losses: [
        "custom-tool-as-string-function",
        "drop-unbound-reasoning-effort",
      ],
    },
    { name: "unsupported", custom: false, efforts: ["medium"], losses: [] },
    { name: "limited", custom: false, efforts: ["none", "max"], losses: [] },
    {
      name: "none-only",
      custom: false,
      efforts: ["none"],
      losses: ["pin-reasoning-effort-none-with-tools"],
    },
    { name: "native", custom: true, efforts: ["medium"], losses: [] },
    ...(includeMixed
      ? [{ name: "narrow", custom: true, efforts: ["max"], losses: [] }]
      : []),
    ...(includeNarrowApproximate
      ? [
          {
            name: "narrow-approximate",
            custom: true,
            efforts: ["high"],
            losses: ["custom-tool-as-string-function"],
          },
        ]
      : []),
    ...(includeUnboundApproximate
      ? [
          {
            name: "unbound-approximate",
            custom: true,
            efforts: undefined,
            losses: ["custom-tool-as-string-function"],
          },
        ]
      : []),
  ];
  const mixed = includeMixed
    ? [
        {
          name: "approximate-first",
          candidates: ["approximate", "native", "unsupported"],
        },
        {
          name: "native-first",
          candidates: ["native", "approximate", "unsupported"],
        },
        {
          name: "unbound-first",
          candidates: ["unbound", "native", "unsupported"],
        },
        {
          name: "limited-first",
          candidates: ["limited", "native", "unsupported"],
        },
        { name: "all-custom-blocked", candidates: ["limited", "unsupported"] },
        { name: "all-effort-blocked", candidates: ["limited", "narrow"] },
      ]
    : [];
  const bindings = (entry: (typeof cases)[number]) => [
    { behaviorContractId: "fixture.function", parameterBindings: [] },
    ...(entry.custom
      ? [{ behaviorContractId: "fixture.custom", parameterBindings: [] }]
      : []),
    ...(entry.efforts
      ? [
          {
            behaviorContractId: "fixture.effort",
            parameterBindings: [
              {
                parameterId: "reasoning.effort",
                parameterDomainId: entry.name,
              },
            ],
          },
        ]
      : []),
  ];
  const authority: CompiledAuthorityDocument = {
    modelGroups: mixed.map((entry) => ({
      modelGroupId: entry.name,
      enabled: true,
      discovery: { listed: true },
      publicModelId: `fixture/${entry.name}`,
      modelGroupStrategy: { modelGroupStrategyId: "fixture.ordered" },
      maxRequestNativeAttempts: entry.candidates.length,
      clientDialects: [
        {
          clientDialectId: "openai.chat-completions",
          candidates: entry.candidates.map((name) => ({
            modelId: `fixture/${name}`,
            groupId: name,
          })),
        },
      ],
    })),
    behaviorContractDefinitions: [
      {
        behaviorContractId: "fixture.function",
        capabilityId: "tools.function-roundtrip",
      },
      {
        behaviorContractId: "fixture.custom",
        capabilityId: "tools.custom-roundtrip",
      },
      {
        behaviorContractId: "fixture.effort",
        capabilityId: "reasoning.control",
      },
    ],
    parameterDomainDefinitions: cases
      .filter((entry) => entry.efforts)
      .map((entry) => ({
        parameterDomainId: entry.name,
        domain: { kind: "enum", values: entry.efforts },
      })),
    deployments: cases.map((entry) => ({
      deploymentId: entry.name,
      enabled: true,
      providerId: "fixture-provider",
      upstreamModelId: `fixture/${entry.name}`,
      operations: [
        {
          operationId: "chat.completions",
          effectiveBehaviorBindings: bindings(entry),
        },
      ],
    })),
    deploymentGroups: cases.map((entry) => ({
      groupId: entry.name,
      enabled: true,
      discovery: { listed: true },
      publicModelId: `fixture/${entry.name}`,
      clientDialectId: "openai.chat-completions",
      deploymentIds: [entry.name],
      capabilities: [
        "tools.function-roundtrip",
        ...(entry.custom ? ["tools.custom-roundtrip"] : []),
        ...(entry.efforts ? ["reasoning.control"] : []),
      ],
      operations: [
        {
          operationId: "chat.completions",
          providerDialectId: "openai.chat-completions",
          effectiveBehaviorBindings: bindings(entry),
          fidelityAdmission: {
            requestModes: ["strict", "best_effort"],
            degradationDecisions: entry.losses.map((degradationId) => ({
              degradationId,
              action: "approximate",
              when: {
                canonicalPath: degradationId.includes("effort")
                  ? "$.reasoning.effort"
                  : "$.tools",
              },
            })),
          },
        },
      ],
    })),
  };
  const routes = [...cases, ...mixed];
  const cells = routes.flatMap((entry) =>
    ["agent-tool-turn", "agent-native-compaction"].flatMap((scenario) =>
      FIDELITIES.map((fidelity) => {
        const cell = {
          client: "copilot-cli",
          protocol: "chat-completions",
          scenario,
          slug: `fixture/${entry.name}`,
          fidelity,
        };
        return { ...cell, id: cellKey(cell), static_limitation: undefined };
      }),
    ),
  );
  return {
    authority,
    cells,
    bindings: new Map(
      routes.map((entry) => [
        `fixture/${entry.name}`,
        {
          kind: "sealed" as const,
          slug: `fixture/${entry.name}`,
          requestModel: `fixture/${entry.name}`,
        },
      ]),
    ),
  };
}

test("heterogeneous Copilot ModelGroups distinguish first-Group losses from all-Group admission", () => {
  const scope = copilotRuleFixture(true);
  for (const target of ["gateway", "worker"] as const) {
    const rules = admissionRules(scope.cells, scope, target);
    const expected = [
      ["approximate-first", "agent-tool-turn", "strict", undefined],
      ["approximate-first", "agent-tool-turn", "best_effort", undefined],
      ["native-first", "agent-tool-turn", "strict", undefined],
      ["unbound-first", "agent-tool-turn", "strict", undefined],
      ["unbound-first", "agent-tool-turn", "best_effort", undefined],
      ["limited-first", "agent-tool-turn", "strict", undefined],
      ["limited-first", "agent-native-compaction", "strict", undefined],
      ["all-custom-blocked", "agent-tool-turn", "strict", "unadmitted-tool"],
      [
        "all-custom-blocked",
        "agent-tool-turn",
        "best_effort",
        "unadmitted-tool",
      ],
      [
        "all-effort-blocked",
        "agent-native-compaction",
        "strict",
        "reasoning-effort-value-unadmitted",
      ],
      [
        "all-effort-blocked",
        "agent-native-compaction",
        "best_effort",
        "reasoning-effort-value-unadmitted",
      ],
    ];
    for (const [name, scenario, fidelity, reason] of expected) {
      const cell = scope.cells.find(
        (entry) =>
          entry.slug === `fixture/${name}` &&
          entry.scenario === scenario &&
          entry.fidelity === fidelity,
      )!;
      assert.ok(cell);
      assert.deepEqual(
        rules
          .filter((rule) =>
            matchesRule(cell, rule, "compiled", `${target}-compiled`),
          )
          .map((rule) => rule.publicReason),
        reason ? [reason] : [],
        `${target} ${name} ${scenario} ${fidelity}`,
      );
    }
  }
});

test("Copilot Chat custom tools are refused under strict exactly where the route's first Group serves them only as string functions, and require disclosure at best effort", async () => {
  const refused = ["fixture/approximate"];
  const served = ["fixture/pinned", "fixture/native"];
  for (const [targetKind, target] of [
    ["gateway", "gateway-compiled"],
    ["worker", "worker-compiled"],
  ] as const) {
    const scope = copilotRuleFixture();
    const copilot = scope.cells.filter(
      (cell) =>
        cell.client === "copilot-cli" &&
        cell.protocol === "chat-completions" &&
        cell.scenario === "agent-tool-turn",
    );
    const rules = admissionRules(copilot, scope, targetKind).filter(
      (rule) => rule.publicReason === "tool-requires-best-effort",
    );
    assert.deepEqual(
      [...new Set(rules.flatMap((rule) => rule.slugs))].sort(),
      refused,
    );
    for (const slug of [...refused, ...served]) {
      const cell = {
        client: "copilot-cli",
        protocol: "chat-completions",
        scenario: "agent-tool-turn",
        slug,
        fidelity: "strict",
      };
      const row = {
        ...cell,
        target_kind: target,
        target_runtime: "compiled",
        fidelity_header: "honoured" as const,
        classification: "gateway_admission_failure",
        http_status: 422,
        reason: "custom tool is served only at best effort",
      };
      assert.equal(
        expectedPublicReason(row, rules),
        refused.includes(slug) ? "tool-requires-best-effort" : undefined,
        slug,
      );
      assert.equal(
        refusalOnly(cell, "compiled", target, rules),
        refused.includes(slug),
        slug,
      );
      for (const patch of [
        { http_status: 400 },
        { reason: "custom unsupported" },
        { fidelity: "best_effort" },
        { client: "codex-cli" },
        { protocol: "responses" },
        { scenario: "agent-native-compaction" },
      ]) {
        assert.equal(
          expectedPublicReason({ ...row, ...patch }, rules),
          undefined,
        );
      }
      const best = { ...cell, fidelity: "best_effort" };
      assert.equal(requiresCustomToolDisclosure(best, "compiled"), true);
      assert.equal(requiresCustomToolDisclosure(best, "legacy"), false);
      assert.equal(requiresCustomToolDisclosure(cell, "compiled"), false);
      assert.ok(
        rules.every((rule) => !matchesRule(best, rule, "compiled", target)),
      );
    }
  }
  assert.throws(
    () => assertCustomToolDisclosure([]),
    /no successful custom-bearing/u,
  );
});

const copilotAgentRules = async (targetKind: "gateway" | "worker") => {
  const scope = copilotRuleFixture();
  const copilot = scope.cells.filter((cell) => cell.client === "copilot-cli");
  return admissionRules(copilot, scope, targetKind);
};
const ruleCells = (
  rules: Awaited<ReturnType<typeof copilotAgentRules>>,
  publicReason: string,
) =>
  rules
    .filter((rule) => rule.publicReason === publicReason)
    .map((rule) =>
      [rule.protocols, rule.scenarios, rule.slugs, rule.fidelities].join(" "),
    )
    .sort();

test("Copilot's Chat custom tool is refused at both fidelities exactly where a route neither round-trips nor approximates it", async () => {
  for (const [targetKind, target] of [
    ["gateway", "gateway-compiled"],
    ["worker", "worker-compiled"],
  ] as const) {
    const rules = await copilotAgentRules(targetKind);
    assert.deepEqual(ruleCells(rules, "unadmitted-tool"), [
      "chat-completions agent-tool-turn fixture/limited best_effort",
      "chat-completions agent-tool-turn fixture/limited strict",
      "chat-completions agent-tool-turn fixture/none-only best_effort",
      "chat-completions agent-tool-turn fixture/unsupported best_effort",
      "chat-completions agent-tool-turn fixture/unsupported strict",
    ]);
    const scope = copilotRuleFixture(true);
    const cell = scope.cells.find(
      (entry) =>
        entry.slug === "fixture/limited-first" &&
        entry.scenario === "agent-tool-turn" &&
        entry.fidelity === "best_effort",
    )!;
    assert.ok(cell);
    assert.deepEqual(
      ruleCells(admissionRules([cell], scope, targetKind), "unadmitted-tool"),
      [],
    );
    const narrowed = new Map(scope.bindings);
    narrowed.set(cell.slug, {
      kind: "sealed",
      slug: cell.slug,
      requestModel: "fixture/limited",
    });
    assert.deepEqual(
      ruleCells(
        admissionRules([cell], { ...scope, bindings: narrowed }, targetKind),
        "unadmitted-tool",
      ),
      ["chat-completions agent-tool-turn fixture/limited-first best_effort"],
    );
    const row = {
      client: "copilot-cli",
      protocol: "chat-completions",
      scenario: "agent-tool-turn",
      slug: "fixture/limited",
      fidelity: "best_effort",
      target_kind: target,
      target_runtime: "compiled",
      fidelity_header: "honoured" as const,
      classification: "gateway_admission_failure",
      http_status: 422,
      reason: String.raw`"message":"tools[4] of type \"custom\" is not supported by this model"`,
    };
    assert.equal(expectedPublicReason(row, rules), "unadmitted-tool");
    assert.equal(refusalOnly(row, "compiled", target, rules), true);
    for (const patch of [
      { http_status: 400 },
      { reason: "tools[4] of type function is not supported by this model" },
      { client: "stirrup-agent" },
    ]) {
      assert.equal(
        expectedPublicReason({ ...row, ...patch }, rules),
        undefined,
      );
    }
  }
});

test("Copilot's effort is refused at both fidelities exactly where every route Group's effort domain excludes it, save a none-only domain pinned for tools", async () => {
  for (const [targetKind, target] of [
    ["gateway", "gateway-compiled"],
    ["worker", "worker-compiled"],
  ] as const) {
    const rules = await copilotAgentRules(targetKind);
    // The tool turn there is refused for its custom tool first.
    assert.deepEqual(ruleCells(rules, "reasoning-effort-value-unadmitted"), [
      "chat-completions agent-native-compaction fixture/limited best_effort",
      "chat-completions agent-native-compaction fixture/limited strict",
    ]);
    const row = {
      client: "copilot-cli",
      protocol: "chat-completions",
      scenario: "agent-native-compaction",
      slug: "fixture/limited",
      fidelity: "strict",
      target_kind: target,
      target_runtime: "compiled",
      fidelity_header: "honoured" as const,
      classification: "gateway_admission_failure",
      http_status: 422,
      reason:
        'reasoning effort ($.reasoning.effort) on this model accepts only "none" or "max"; send one of those or omit it',
    };
    assert.equal(
      expectedPublicReason(row, rules),
      "reasoning-effort-value-unadmitted",
    );
    assert.equal(
      expectedPublicReason(
        {
          ...row,
          reason:
            "reasoning effort ($.reasoning.effort) is not supported by this model; omit it",
        },
        rules,
      ),
      undefined,
    );
  }
});
import {
  CODEX_COMPACTION,
  ENDPOINT_COMPACTION_SEED_REPETITIONS,
  ENDPOINT_COMPACTION_TEST_AUTO_COMPACT_TOKEN_LIMIT,
  ENDPOINT_COMPACTION_TEST_CONTEXT_WINDOW,
} from "../config/compaction.ts";
import {
  buildMatrix,
  buildReasoningToolCells,
  cellKey,
  CODING_AGENT_FIX_CELLS,
  FIDELITIES,
  ASTRA_SLUG,
  GEMINI_WITNESS_CELLS,
  GEMINI_WITNESS_SLUGS,
  hostDirectDialects,
  hostDirectMatrixSlugs,
  hostDirectPublicIds,
  hostDirectSlugs,
  MATRIX_SLUGS,
} from "../matrix/cells.ts";
import {
  OPENAI_COMPATIBLE_HOSTS,
  type OpenAiCompatibleHost,
} from "@tokedex/openai-compatible";
import { MESSAGES_HOSTS } from "@tokedex/provider-configuration/messages-hosts";

import { servesCalls } from "../../../packages/gateway/src/compiled/served-groups.fixtures.ts";
import { readCatalogue } from "../config/catalogue.ts";
import { TEST_CATALOGUE_PATH } from "../config/paths.ts";
import {
  HEADLESS_AGENT_CLIENTS,
  PROTOCOLS,
  SCENARIOS,
} from "../matrix/dimensions.ts";
import { staticLimitation } from "../matrix/static-limitations.ts";
import {
  admissionRules,
  requiredRecordCredentials,
  resolveScope,
} from "../mock/scope.ts";

function copilotCompactionCells(slug: string) {
  return FIDELITIES.map((fidelity) => {
    const cell = {
      client: "copilot-cli",
      protocol: "responses",
      scenario: "agent-native-compaction",
      slug,
      fidelity,
    };
    return { ...cell, id: cellKey(cell), static_limitation: undefined };
  });
}

test("matrix effort rules pair distinct reasoning contracts without imposing a sibling domain", async () => {
  const binding = (id: string) => ({
    behaviorContractId: id,
    parameterBindings: [
      { parameterId: "reasoning.effort", parameterDomainId: id },
    ],
  });
  const tools = { behaviorContractId: "fixture.tools", parameterBindings: [] };
  const slug = "fixture/paired-efforts";
  const authority: CompiledAuthorityDocument = {
    behaviorContractDefinitions: [
      {
        behaviorContractId: tools.behaviorContractId,
        capabilityId: "tools.function-roundtrip",
      },
      ...["none", "medium"].map((id) => ({
        behaviorContractId: id,
        capabilityId: "reasoning.control",
      })),
    ],
    parameterDomainDefinitions: ["none", "medium"].map((id) => ({
      parameterDomainId: id,
      domain: { kind: "enum", values: [id] },
    })),
    deploymentGroups: [
      {
        groupId: "fixture-paired",
        publicModelId: slug,
        enabled: true,
        discovery: { listed: true },
        clientDialectId: "openai.responses",
        capabilities: ["tools.function-roundtrip", "reasoning.control"],
        deploymentIds: ["none", "medium"],
        operations: [
          {
            operationId: "fixture.operation",
            providerDialectId: "fixture.native",
            effectiveBehaviorBindings: [
              tools,
              binding("none"),
              binding("medium"),
            ],
          },
        ],
      },
    ],
    deployments: ["none", "medium"].map((id) => ({
      deploymentId: id,
      enabled: true,
      providerId: "fixture",
      upstreamModelId: id,
      operations: [
        {
          operationId: "fixture.operation",
          effectiveBehaviorBindings: [tools, binding(id)],
        },
      ],
    })),
  };
  const cells = copilotCompactionCells(slug);
  assert.equal(cells.length, 2);
  const scope = {
    authority,
    bindings: new Map([
      [slug, { kind: "sealed" as const, slug, requestModel: slug }],
    ]),
  };
  assert.deepEqual(
    admissionRules(cells, scope, "gateway").map((rule) => rule.publicReason),
    [],
  );
  for (const id of ["none", "medium"]) {
    authority.deploymentGroups[0]!.deploymentIds = [id];
    assert.deepEqual(
      admissionRules(cells, scope, "gateway").map((rule) => rule.publicReason),
      id === "none"
        ? [
            "reasoning-effort-value-unadmitted",
            "reasoning-effort-value-unadmitted",
          ]
        : [],
    );
  }
});

test("heterogeneous shared public IDs derive host membership without borrowing another host's Groups", () => {
  const authority = structuredClone(
    readCatalogue(TEST_CATALOGUE_PATH).compiled,
  );
  const template = authority.deploymentGroups.find(
    (group) => group.clientDialectId === "openai.chat-completions",
  )!;
  const shared = {
    ...template,
    groupId: "shared-chat",
    publicModelId: "fixture/shared",
    enabled: true,
    discovery: { listed: true },
    deploymentIds: ["shared-deepinfra", "shared-fireworks"],
  };
  authority.deployments = [
    {
      ...authority.deployments[0]!,
      deploymentId: "shared-deepinfra",
      providerId: "deepinfra",
    },
    {
      ...authority.deployments[0]!,
      deploymentId: "shared-fireworks",
      providerId: "fireworks",
    },
    {
      ...authority.deployments[0]!,
      deploymentId: "only-coreweave",
      providerId: "coreweave",
    },
  ];
  authority.deploymentGroups = [
    shared,
    {
      ...shared,
      groupId: "only-coreweave-chat",
      publicModelId: "fixture/other",
      deploymentIds: ["only-coreweave"],
    },
    {
      ...shared,
      groupId: "private-responses",
      addressable: false,
      discovery: { listed: false },
      clientDialectId: "openai.responses",
    },
  ];
  assert.deepEqual(hostDirectSlugs(authority), {
    deepinfra: ["fixture/shared"],
    fireworks: ["fixture/shared"],
    coreweave: ["fixture/other"],
  });
  assert.deepEqual(hostDirectPublicIds(authority), [
    "fixture/shared",
    "fixture/other",
  ]);
  assert.deepEqual(
    [...hostDirectDialects(authority).get("fixture/shared")!],
    ["openai.chat-completions"],
  );
  shared.deploymentIds.reverse();
  assert.deepEqual(hostDirectSlugs(authority).deepinfra, ["fixture/shared"]);
  assert.deepEqual(hostDirectSlugs(authority).fireworks, ["fixture/shared"]);
  shared.deploymentIds.push("missing-member");
  assert.throws(
    () => hostDirectSlugs(authority),
    /references a missing deployment/u,
  );
});

test("matrix construction accepts a shared public ID across heterogeneous host members without inventing sibling dialects", async () => {
  const catalogue = structuredClone(readCatalogue(TEST_CATALOGUE_PATH));
  const group = catalogue.compiled.deploymentGroups.find(
    (group) => group.groupId === "fixture-multi-host-chat",
  )!;
  group.publicModelId = "fixture/shared";
  const control = catalogue.compiled.behaviorContractDefinitions.find(
    (definition) => definition.capabilityId === "tools.required-choice",
  )!;
  const binding = catalogue.compiled.deployments
    .flatMap((deployment) => deployment.operations)
    .flatMap((operation) => operation.effectiveBehaviorBindings)
    .find(
      (binding) => binding.behaviorContractId === control.behaviorContractId,
    )!;
  group.capabilities.push(control.capabilityId);
  singleWireOperation(group).effectiveBehaviorBindings.push(
    structuredClone(binding),
  );
  for (const deployment of catalogue.compiled.deployments.filter((deployment) =>
    group.deploymentIds.includes(deployment.deploymentId),
  )) {
    const operation = deployment.operations.find(
      (operation) =>
        operation.operationId === singleWireOperation(group).operationId,
    )!;
    if (
      !operation.effectiveBehaviorBindings.some(
        (entry) => entry.behaviorContractId === binding.behaviorContractId,
      )
    ) {
      operation.effectiveBehaviorBindings.push(structuredClone(binding));
      const upstream =
        catalogue.registries.behaviorContract.upstreamCapabilities.find(
          (entry) =>
            entry.providerApiId === deployment.providerApiId &&
            entry.upstreamModelId === deployment.upstreamModelId,
        )!;
      upstream.routes
        .find((route) => route.operationId === operation.operationId)!
        .behaviorBindings.push(structuredClone(binding));
    }
  }
  const {
    revision: _behaviorRevision,
    contentDigest: _behaviorDigest,
    ...behaviorRegistry
  } = catalogue.registries.behaviorContract;
  const behaviorContract = sealArtifact(
    "behavior-contract-registry-snapshot.v1",
    behaviorRegistry,
  );
  const registries = { ...catalogue.registries, behaviorContract };
  catalogue.compiled.revisionInputs.behaviorContractRegistry = {
    revision: behaviorContract.revision,
    contentDigest: behaviorContract.contentDigest,
  };
  catalogue.compiled.deploymentGroups.find(
    (candidate) => candidate.groupId === "aa-fireworks-responses",
  )!.publicModelId = "fixture/shared";
  const singleHost = structuredClone(group);
  singleHost.groupId = "synthetic-deepinfra";
  singleHost.publicModelId = "synthetic/provider";
  singleHost.deploymentIds = group.deploymentIds.filter((id) =>
    catalogue.compiled.deployments.some(
      (deployment) =>
        deployment.deploymentId === id && deployment.providerId === "deepinfra",
    ),
  );
  singleHost.totalNativeAttemptCeiling =
    singleHost.routing.maxTotalNativeAttempts = 1;
  catalogue.compiled.deploymentGroups.push(singleHost);
  const {
    revision: _revision,
    contentDigest: _digest,
    ...body
  } = catalogue.compiled;
  const compiled = sealArtifact("compiled-provider-configuration.v1", body);
  const directory = mkdtempSync(join(tmpdir(), "shared-host-matrix-"));
  try {
    const cataloguePath = join(directory, "catalogue.json");
    writeFileSync(
      cataloguePath,
      JSON.stringify(
        composeCatalogueFile({ ...catalogue, registries, compiled }),
      ),
    );
    const cells = await buildMatrix({
      cataloguePath,
      slugs: ["fixture/shared"],
    });
    assert.ok(cells.length > 0);
    assert.ok(
      cells.every(
        (cell) =>
          cell.slug === "fixture/shared" &&
          ["chat-completions", "responses"].includes(cell.protocol),
      ),
    );
    assert.equal(new Set(cells.map((cell) => cell.id)).size, cells.length);
    assert.deepEqual(
      cells
        .filter(
          (cell) =>
            cell.client === "curl" && cell.scenario === "agent-tool-turn",
        )
        .map((cell) => cell.id),
      [
        "agent-tool-turn::curl::chat-completions::fixture/shared::strict",
        "agent-tool-turn::curl::chat-completions::fixture/shared::best_effort",
      ],
    );
    const reasoningScope = await resolveScope("reasoning-tool", {
      cataloguePath,
      slugs: ["fixture/shared"],
      environment: {},
      targetKind: "gateway",
      pinnedCells: [],
      fidelityRules: [],
      parityExceptions: [],
    });
    assert.deepEqual(reasoningScope.cellIds, [
      "agent-tool-turn::curl::chat-completions::fixture/shared::strict",
      "agent-tool-turn::curl::chat-completions::fixture/shared::best_effort",
    ]);
    assert.deepEqual(reasoningScope.requestBudgets, { "agent-tool-turn": 2 });
    for (const name of [
      "deepinfra-reasoning-tool",
      "stepfun-reasoning-tool",
      "coreweave-reasoning-tool",
    ]) {
      const providerScope = resolveScope(name, {
        cataloguePath,
        slugs: ["fixture/shared", "synthetic/provider"],
        environment: {},
        targetKind: "gateway",
        pinnedCells: [],
        fidelityRules: [],
        parityExceptions: [],
      });
      if (name !== "deepinfra-reasoning-tool") {
        await assert.rejects(
          providerScope,
          /scope has no execution or audit cells/,
        );
        continue;
      }
      // The shared route has exactly one DeepInfra member, so the scope
      // takes it too and records only that member, as a host-record scope does.
      const deepinfraScope = await providerScope;
      assert.deepEqual(
        deepinfraScope.cellIds,
        [
          "agent-tool-turn::curl::chat-completions::fixture/shared::strict",
          "agent-tool-turn::curl::chat-completions::fixture/shared::best_effort",
          "agent-tool-turn::curl::chat-completions::synthetic/provider::strict",
          "agent-tool-turn::curl::chat-completions::synthetic/provider::best_effort",
        ],
        name,
      );
      assert.deepEqual(deepinfraScope.recordHosts, ["deepinfra"], name);
    }
    const scope = await resolveScope("deepinfra-record", {
      cataloguePath,
      slugs: ["fixture/shared"],
      environment: {},
      targetKind: "gateway",
      pinnedCells: [],
      fidelityRules: [],
      parityExceptions: [],
    });
    assert.deepEqual(
      [...new Set(scope.cells.map((cell) => cell.protocol))].sort(),
      ["chat-completions"],
    );
    // A host-record scope binds a route with other hosts' members, and
    // records only its own host's one member.
    const record = {
      slugs: ["fixture/shared"],
      environment: {},
      targetKind: "gateway",
      pinnedCells: [],
      fidelityRules: [],
      parityExceptions: [],
      record: true,
    } as const;
    // Only the chat Group is shared here.
    catalogue.compiled.deploymentGroups.find(
      (candidate) => candidate.groupId === "aa-fireworks-responses",
    )!.publicModelId = "aa/fireworks";
    const chatOnly = (() => {
      const {
        revision: _r,
        contentDigest: _d,
        ...chatBody
      } = catalogue.compiled;
      return sealArtifact("compiled-provider-configuration.v1", chatBody);
    })();
    const chatPath = join(directory, "chat-only.json");
    writeFileSync(
      chatPath,
      JSON.stringify(
        composeCatalogueFile({ ...catalogue, registries, compiled: chatOnly }),
      ),
    );
    const fireworks = await resolveScope("fireworks-record", {
      ...record,
      cataloguePath: chatPath,
    });
    assert.ok(fireworks.cells.length > 0);
    assert.deepEqual(fireworks.recordHosts, ["fireworks"]);
    assert.deepEqual(await requiredRecordCredentials(fireworks), [
      "FIREWORKS_API_KEY",
    ]);
    assert.deepEqual(
      await requiredRecordCredentials(fireworks, ["fireworks"]),
      ["FIREWORKS_API_KEY"],
    );
    for (const hosts of [["deepinfra"], ["deepinfra", "fireworks"]])
      await assert.rejects(
        requiredRecordCredentials(fireworks, hosts),
        /fireworks-record records only fireworks; record hosts .* differ/u,
      );
    // Two members on the scope's host leave it no one member to record.
    const fireworksMember = chatOnly.deployments.find(
      (deployment) =>
        group.deploymentIds.includes(deployment.deploymentId) &&
        deployment.providerId === "fireworks",
    )!;
    assert.ok(fireworksMember, "the shared Group has a Fireworks member");
    const twin = {
      ...fireworksMember,
      deploymentId: `${fireworksMember.deploymentId}-twin`,
    };
    const {
      revision: _twinRevision,
      contentDigest: _twinDigest,
      ...twinBody
    } = chatOnly;
    const twinned = sealArtifact("compiled-provider-configuration.v1", {
      ...twinBody,
      deployments: [...twinBody.deployments, twin],
      deploymentGroups: twinBody.deploymentGroups.map((candidate) =>
        candidate.groupId === group.groupId
          ? {
              ...candidate,
              deploymentIds: [...candidate.deploymentIds, twin.deploymentId],
            }
          : candidate,
      ),
    });
    const twinPath = join(directory, "twinned.json");
    writeFileSync(
      twinPath,
      JSON.stringify(
        composeCatalogueFile({ ...catalogue, registries, compiled: twinned }),
      ),
    );
    await assert.rejects(
      resolveScope("fireworks-record", { ...record, cataloguePath: twinPath }),
      /fireworks-record must bind each cell to one fireworks member; .* has 2$/u,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
import {
  endpointCompactionEvidence,
  endpointExecutionContext,
} from "../run/run.ts";

test("explicit matrix subsets validate only requested direct groups while defaults audit all authority", async () => {
  const catalogue = structuredClone(readCatalogue(TEST_CATALOGUE_PATH));
  const slug = catalogue.compiled.deploymentGroups.find(
    (group) =>
      group.groupId === "openai-fixture-openai-responses-native-responses",
  )!.publicModelId;
  const malformed = catalogue.compiled.deploymentGroups.find(
    (group) =>
      group.groupId === "deepinfra-fixture-deepinfra-chat-chat-completions",
  )!;
  assert.equal(malformed.publicModelId, "fixture/fixture-deepinfra-chat");
  // Corrupt only this private fixture copy, not the valid test catalogue.
  malformed.publicModelId = "fixture-deepinfra-chat";
  const {
    revision: _revision,
    contentDigest: _digest,
    ...body
  } = catalogue.compiled;
  const compiled = sealArtifact("compiled-provider-configuration.v1", body);
  const directory = mkdtempSync(join(tmpdir(), "matrix-subset-audit-"));
  try {
    const cataloguePath = join(directory, "catalogue.json");
    writeFileSync(
      cataloguePath,
      JSON.stringify(composeCatalogueFile({ ...catalogue, compiled })),
    );
    const cells = await buildMatrix({ cataloguePath, slugs: [slug] });
    assert.ok(
      cells.some(
        (cell) =>
          cell.id === `non-agent-one-shot::curl::responses::${slug}::strict`,
      ),
    );
    assert.ok(cells.every((cell) => cell.slug === slug));
    await assert.rejects(
      buildMatrix({ cataloguePath, slugs: [malformed.publicModelId] }),
      /must carry a lowercase <maker>\/<model> id/u,
    );
    await assert.rejects(
      buildMatrix({ cataloguePath }),
      /must carry a lowercase <maker>\/<model> id/u,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("endpoint compaction uses a bounded induced window without changing discovery evidence", async () => {
  assert.deepEqual(ENDPOINT_COMPACTION_SEED_REPETITIONS, {
    "claude-cli": [1_600],
    "copilot-cli": [900, 900],
  });
  const cells = await buildMatrix();
  const compaction = cells.find(
    (cell) =>
      cell.scenario === "agent-native-compaction" &&
      cell.client === "claude-cli" &&
      cell.static_limitation === undefined,
  );
  const codexCompaction = cells.find(
    (cell) =>
      cell.scenario === "agent-native-compaction" &&
      cell.client === "codex-cli" &&
      cell.static_limitation === undefined,
  );
  const ordinary = cells.find(
    (cell) =>
      cell.scenario === "agent-tool-turn" &&
      cell.static_limitation === undefined,
  );
  assert.ok(compaction);
  assert.ok(codexCompaction);
  assert.ok(ordinary);
  const base = { contextWindow: 64_000, marker: "base" };
  assert.deepEqual(endpointExecutionContext(base, compaction, 1_000_000), {
    advertisedContextWindow: 1_000_000,
    autoCompactTokenLimit: ENDPOINT_COMPACTION_TEST_AUTO_COMPACT_TOKEN_LIMIT,
    compactionSeedRepetitions: ENDPOINT_COMPACTION_SEED_REPETITIONS,
    contextWindow: ENDPOINT_COMPACTION_TEST_CONTEXT_WINDOW,
    marker: "base",
  });
  assert.deepEqual(endpointCompactionEvidence(compaction, 1_000_000), {
    advertised_context_window: 1_000_000,
    test_auto_compact_token_limit:
      ENDPOINT_COMPACTION_TEST_AUTO_COMPACT_TOKEN_LIMIT,
    test_context_window: ENDPOINT_COMPACTION_TEST_CONTEXT_WINDOW,
  });
  assert.deepEqual(endpointCompactionEvidence(codexCompaction, 1_000_000), {
    advertised_context_window: 1_000_000,
    test_auto_compact_token_limit: CODEX_COMPACTION.autoCompactTokenLimit,
    test_context_window: CODEX_COMPACTION.contextWindow,
  });
  assert.equal(
    endpointExecutionContext(base, codexCompaction, 1_000_000).contextWindow,
    CODEX_COMPACTION.contextWindow,
  );
  assert.deepEqual(endpointExecutionContext(base, ordinary, 200_000), {
    advertisedContextWindow: 200_000,
    contextWindow: 200_000,
    marker: "base",
  });
  assert.deepEqual(endpointCompactionEvidence(ordinary, 200_000), {});
});

test("representative routes retain client, fidelity and continuation boundaries", async () => {
  const cells = await buildMatrix();
  const ids = new Set(cells.map((cell) => cell.id));
  const nativeInterfaces = [
    ["codex-cli", "responses"],
    ["claude-cli", "messages"],
    ["copilot-cli", "responses"],
    ["copilot-cli", "chat-completions"],
    ["copilot-cli", "messages"],
    ["stirrup-agent", "responses"],
    ["stirrup-agent", "chat-completions"],
  ];
  for (const scenario of ["agent-tool-turn", "agent-native-compaction"]) {
    for (const [client, protocol] of nativeInterfaces) {
      for (const slug of [
        "openai/gpt-6-luna",
        "anthropic/claude-haiku-5.5",
        "google/gemini-3.8-flash",
      ]) {
        for (const fidelity of ["strict", "best_effort"]) {
          const id = [scenario, client, protocol, slug, fidelity].join("::");
          assert.ok(ids.has(id), id);
        }
      }
    }
  }
  const directSlugs = new Set(Object.values(hostDirectMatrixSlugs()).flat());
  const compiled = readCatalogue().compiled as CompiledAuthorityDocument;
  const listedGroup = (slug: string, dialect: string) =>
    compiled.deploymentGroups.find(
      (group) =>
        group.publicModelId === slug &&
        group.clientDialectId === dialect &&
        group.enabled &&
        group.discovery?.listed &&
        group.addressable !== false,
    );
  const memberKey = (group: { deploymentIds: readonly string[] }) =>
    [...group.deploymentIds].sort().join("\0");
  const route = (slug: string, dialect: string) => {
    const group = listedGroup(slug, dialect);
    return group === undefined ? "none" : memberKey(group);
  };
  for (const slug of new Set(cells.map((cell) => cell.slug))) {
    // Astra's direct recording cases are listed with the other witnesses below.
    if (slug === ASTRA_SLUG) continue;
    // A Gemini witness slug carries exactly its three cells: Copilot's custom-tool
    // turn and the Stirrup agent's turn on Responses, and curl's transcript
    // replay on Chat. Nothing else of the matrix.
    if (GEMINI_WITNESS_SLUGS.includes(slug)) {
      assert.deepEqual(
        cells.filter((cell) => cell.slug === slug).map((cell) => cell.id),
        GEMINI_WITNESS_CELLS.filter((id) => id.includes(`::${slug}::`)),
        slug,
      );
      continue;
    }
    // A direct host's slug whose Responses Group runs over other members than
    // its Chat Group is a Responses route of its own, with Responses cells this
    // reconstruction from Chat, Messages and the reasoning-tool cells does not
    // describe, so it takes the general expectation below. Said as the route
    // it is rather than as a list of model ids: batch 4 gives kimi-k2.6 and
    // both Llamas one each, and the next batch will give more. A curated
    // matrix slug (x-ai/grok-4.7) is never a direct host's slug in the matrix,
    // whatever its routes, so it takes the general expectation too.
    const chatRoute = route(slug, "openai.chat-completions");
    const responsesRoute = route(slug, "openai.responses");
    if (
      directSlugs.has(slug) &&
      !MATRIX_SLUGS.includes(slug) &&
      chatRoute !== "none" &&
      (responsesRoute === "none" || responsesRoute === chatRoute)
    ) {
      // A headless agent's Chat turn is a row of its own, checked with the
      // curated rows, as are the coding-agent fix cells.
      const directCells = cells.filter(
        (cell) =>
          cell.slug === slug &&
          !(HEADLESS_AGENT_CLIENTS as readonly string[]).includes(
            cell.client,
          ) &&
          !CODING_AGENT_FIX_CELLS.includes(cell.id),
      );
      const directIds = [];
      for (const [scenario, client] of [
        ["non-agent-one-shot", "curl"],
        ["non-agent-one-shot", "stirrup"],
        ["non-agent-transcript-replay", "curl"],
        ["non-agent-transcript-replay", "stirrup"],
        ["agent-tool-turn", "copilot-cli"],
        ["agent-tool-turn", "stirrup-agent"],
        ["agent-native-compaction", "copilot-cli"],
        ["agent-native-compaction", "stirrup-agent"],
      ]) {
        for (const fidelity of ["strict", "best_effort"]) {
          directIds.push(
            [scenario, client, "chat-completions", slug, fidelity].join("::"),
          );
        }
      }
      // A Messages Group over other members than the Chat Group (a host's
      // native Messages wire) is a route of its own, with its own cells.
      const chat = listedGroup(slug, "openai.chat-completions");
      const messages = listedGroup(slug, "anthropic.messages");
      if (
        messages !== undefined &&
        (chat === undefined || memberKey(messages) !== memberKey(chat))
      ) {
        for (const [scenario, client] of [
          ["non-agent-one-shot", "curl"],
          ["non-agent-transcript-replay", "curl"],
          ["agent-tool-turn", "claude-cli"],
          ["agent-tool-turn", "copilot-cli"],
          ["agent-native-compaction", "claude-cli"],
          ["agent-native-compaction", "copilot-cli"],
        ]) {
          for (const fidelity of ["strict", "best_effort"]) {
            directIds.push(
              [scenario, client, "messages", slug, fidelity].join("::"),
            );
          }
        }
      }
      const reasoningCells = buildReasoningToolCells(compiled, [slug]);
      directIds.push(...reasoningCells.map((cell) => cell.id));
      assert.deepEqual(
        directCells.map((cell) => cell.id).sort(),
        directIds.sort(),
        slug,
      );
      assert.ok(
        directCells.every((cell) => cell.static_limitation === undefined),
        slug,
      );
      continue;
    }
    for (const fidelity of ["strict", "best_effort"]) {
      for (const protocol of ["responses", "chat-completions", "messages"]) {
        const id = [
          "non-agent-one-shot",
          "curl",
          protocol,
          slug,
          fidelity,
        ].join("::");
        assert.ok(ids.has(id), id);
      }
      const continuation = [
        "non-agent-native-continuation",
        "curl",
        "responses",
        slug,
        fidelity,
      ].join("::");
      assert.ok(ids.has(continuation), continuation);
    }
  }
  // Stated apart from staticLimitation: a client refuses a protocol it has no
  // native transport for, and only curl continues natively, on Responses.
  const allProtocols = PROTOCOLS.map(({ id }) => id);
  const nativeProtocols: Record<string, readonly string[]> = {
    "codex-cli": ["responses"],
    "claude-cli": ["messages"],
    "copilot-cli": allProtocols,
    "stirrup-agent": ["responses", "chat-completions"],
    stirrup: ["responses", "chat-completions"],
    curl: allProtocols,
    opencode: ["responses", "chat-completions"],
    pi: ["responses", "chat-completions"],
    "grok-build": ["responses", "chat-completions"],
    "kimi-code": ["responses", "messages"],
    "mistral-vibe": ["responses"],
    "deepseek-harness": ["responses", "chat-completions"],
    mirror: ["responses", "chat-completions"],
    cline: ["chat-completions"],
  };
  const coordinates = SCENARIOS.flatMap((scenario) =>
    scenario.clients.flatMap((client) =>
      allProtocols.map((protocol) => ({
        scenario: scenario.id,
        client,
        protocol,
        slug: "aa/fastest",
        fidelity: "strict",
      })),
    ),
  );
  const refused = coordinates
    .filter(
      ({ scenario, client, protocol }) =>
        !nativeProtocols[client]!.includes(protocol) ||
        (scenario === "non-agent-native-continuation" &&
          !(client === "curl" && protocol === "responses")),
    )
    .map((cell) => Object.values(cell).join("::"))
    .sort();
  assert.ok(refused.length > 0);
  assert.deepEqual(
    coordinates
      .filter((cell) => staticLimitation(cell) !== undefined)
      .map((cell) => Object.values(cell).join("::"))
      .sort(),
    refused,
  );
  assert.deepEqual(
    cells
      .filter((cell) => cell.static_limitation !== undefined)
      .map((cell) => cell.id)
      .sort(),
    refused,
  );
  // The whole matrix, stated apart from cells.ts: per scenario and client, the
  // protocols, curated route families and fidelities with runnable cells.
  const catalogue = readCatalogue(undefined, "routes");
  const state = [
    "openai/gpt-6-luna",
    "anthropic/claude-haiku-5.5",
    "google/gemini-3.8-flash",
  ];
  const compatible = ["x-ai/grok-4.7"];
  const routing = (catalogue.modelGroups ?? [])
    .filter((group) => group.enabled && group.discovery?.listed === true)
    .map((group) => group.publicModelId);
  const taskStrategies = new Set([
    "model-group.cost-per-task.v1",
    "model-group.time-per-task.v1",
    "model-group.intelligence.v1",
  ]);
  const taskGroups = (catalogue.modelGroups ?? []).filter(
    (group) =>
      group.enabled &&
      group.discovery?.listed === true &&
      taskStrategies.has(group.modelGroupStrategy.modelGroupStrategyId),
  );
  const timeRoutes = taskGroups
    .filter(
      (group) =>
        group.modelGroupStrategy.modelGroupStrategyId ===
        "model-group.time-per-task.v1",
    )
    .map((group) => group.publicModelId);
  const taskRoutes = taskGroups.map((group) => group.publicModelId);
  const routes = [...state, ...compatible, ...routing];
  const both = ["strict", "best_effort"];
  const agents = ["codex-cli", "claude-cli", "copilot-cli", "stirrup-agent"];
  type Row = readonly [
    string,
    string,
    readonly string[],
    readonly string[],
    readonly string[],
  ];
  const nativeOn = (scenario: string, slugs: readonly string[]): Row[] =>
    agents.map((client) => [
      scenario,
      client,
      nativeProtocols[client]!,
      slugs,
      both,
    ]);
  const curated: Row[] = [
    ["non-agent-one-shot", "curl", allProtocols, routes, both],
    ["non-agent-one-shot", "stirrup", nativeProtocols.stirrup!, state, both],
    ["non-agent-transcript-replay", "curl", allProtocols, state, both],
    [
      "non-agent-transcript-replay",
      "curl",
      ["chat-completions"],
      compatible,
      both,
    ],
    ["non-agent-transcript-replay", "curl", ["responses"], routing, both],
    [
      "non-agent-transcript-replay",
      "curl",
      ["chat-completions"],
      timeRoutes,
      ["strict"],
    ],
    ["agent-tool-turn", "codex-cli", ["responses"], timeRoutes, ["strict"]],
    ["agent-tool-turn", "stirrup-agent", ["responses"], taskRoutes, ["strict"]],
    [
      "non-agent-transcript-replay",
      "stirrup",
      nativeProtocols.stirrup!,
      state,
      both,
    ],
    ["non-agent-native-continuation", "curl", ["responses"], routes, both],
    ...nativeOn("agent-tool-turn", state),
    [
      "agent-tool-turn",
      "copilot-cli",
      ["chat-completions"],
      [...compatible, ...routing],
      both,
    ],
    ["agent-tool-turn", "copilot-cli", ["responses"], compatible, both],
    // Each headless agent: one strict tool turn per API its dashboard setup
    // speaks, Chat on a model whose providers speak Chat.
    ...HEADLESS_AGENT_CLIENTS.flatMap((client): Row[] =>
      nativeProtocols[client]!.map((protocol) => [
        "agent-tool-turn",
        client,
        [protocol],
        [
          protocol === "messages"
            ? "anthropic/claude-haiku-5.5"
            : protocol === "chat-completions"
              ? "deepseek/deepseek-v4-flash"
              : "openai/gpt-6-luna",
        ],
        ["strict"],
      ]),
    ),
    ...buildReasoningToolCells(catalogue, [
      ...routes,
      ...Object.values(hostDirectMatrixSlugs()).flat(),
    ]).map(
      (cell) =>
        [
          cell.scenario,
          cell.client,
          [cell.protocol],
          [cell.slug],
          [cell.fidelity],
        ] as const,
    ),
    ...nativeOn("agent-native-compaction", state),
    ["agent-native-compaction", "copilot-cli", ["responses"], compatible, both],
    [
      "agent-native-compaction",
      "copilot-cli",
      ["chat-completions"],
      ["x-ai/grok-4.7"],
      both,
    ],
    // xAI Responses recording witnesses.
    [
      "non-agent-transcript-replay",
      "curl",
      ["responses"],
      ["x-ai/grok-4.7"],
      ["best_effort"],
    ],
    [
      "non-agent-one-shot",
      "stirrup",
      ["responses"],
      ["x-ai/grok-4.7"],
      ["best_effort"],
    ],
    [
      "non-agent-transcript-replay",
      "stirrup",
      ["responses"],
      ["x-ai/grok-4.7"],
      ["best_effort"],
    ],
    [
      "agent-tool-turn",
      "stirrup-agent",
      ["responses"],
      ["x-ai/grok-4.7"],
      ["best_effort"],
    ],
    [
      "agent-tool-turn",
      "claude-cli",
      ["messages"],
      ["x-ai/grok-4.7"],
      ["best_effort"],
    ],
    [
      "agent-tool-turn",
      "codex-cli",
      ["responses"],
      ["x-ai/grok-4.7"],
      ["strict"],
    ],
    [
      "agent-native-compaction",
      "codex-cli",
      ["responses"],
      ["x-ai/grok-4.7"],
      ["strict"],
    ],
  ];
  const expected = new Set(refused);
  for (const [scenario, client, protocols, slugs, fidelities] of curated)
    for (const protocol of protocols)
      for (const slug of slugs)
        for (const fidelity of fidelities)
          expected.add([scenario, client, protocol, slug, fidelity].join("::"));
  // Direct hosts come from the shipped authority: every served, listed non-aa/
  // Group whose deployments are all on one OpenAI-compatible or Messages host, on each of
  // its client dialects, at every supported coordinate. A Messages or
  // Responses Group over its Chat Group's own members only translates to that
  // Chat route, so it adds no coordinates.
  const authority = readCatalogue().compiled;
  // A host that signs each request or templates its host name has no replay
  // recordings, so such a member neither makes a Group direct nor bars one:
  // a Group needs a recorded host member (Bedrock's own Converse Group has none).
  const signedOrTemplated = new Set<string>(
    (OPENAI_COMPATIBLE_HOSTS as readonly OpenAiCompatibleHost[])
      .filter(
        (host) =>
          host.authProfile !== undefined ||
          Object.values(host.slots ?? {}).some(
            (slot) => slot.kind === "host-label",
          ),
      )
      .map(({ providerId }) => providerId),
  );
  const hostProviders = new Set<string>(
    [...OPENAI_COMPATIBLE_HOSTS, ...MESSAGES_HOSTS].map(
      ({ providerId }) => providerId,
    ),
  );
  const providerOf = new Map(
    authority.deployments.map((deployment) => [
      deployment.deploymentId,
      deployment.providerId,
    ]),
  );
  const dialectOf: Record<string, string> = {
    responses: "openai.responses",
    "chat-completions": "openai.chat-completions",
    messages: "anthropic.messages",
  };
  const servedDirect = authority.deploymentGroups.filter(
    (group) =>
      servesCalls(group) &&
      group.discovery.listed &&
      !group.publicModelId.startsWith("aa/") &&
      group.publicModelId !== "x-ai/grok-4.7" &&
      // A Vertex Chat member exchanges its key for a token, so no recording
      // serves it: it neither makes a Group a host's nor bars one. A Group
      // also needs a member that is neither signed nor templated.
      group.deploymentIds.every(
        (id) =>
          hostProviders.has(providerOf.get(id)!) ||
          providerOf.get(id) === VERTEX_CHAT_HOST.providerId,
      ) &&
      group.deploymentIds.some(
        (id) =>
          hostProviders.has(providerOf.get(id)!) &&
          !signedOrTemplated.has(providerOf.get(id)!),
      ),
  );
  const members = (group: { deploymentIds: readonly string[] }) =>
    [...group.deploymentIds].sort().join(" ");
  const directGroups = servedDirect.filter(
    (group) =>
      group.clientDialectId === "openai.chat-completions" ||
      !servedDirect.some(
        (chat) =>
          chat.clientDialectId === "openai.chat-completions" &&
          chat.publicModelId === group.publicModelId &&
          members(chat) === members(group),
      ),
  );
  assert.ok(directGroups.length > 0);
  assert.ok(directGroups.length < servedDirect.length);
  // The headless agents run only their curated routes above.
  const headless = new Set<string>(HEADLESS_AGENT_CLIENTS);
  for (const group of directGroups)
    for (const coordinate of coordinates)
      if (
        dialectOf[coordinate.protocol] === group.clientDialectId &&
        !headless.has(coordinate.client) &&
        !refused.includes(Object.values(coordinate).join("::"))
      )
        for (const fidelity of both)
          expected.add(
            Object.values({
              ...coordinate,
              slug: group.publicModelId,
              fidelity,
            }).join("::"),
          );
  // The recording witnesses are the only cells their slugs carry.
  for (const [scenario, client] of [
    ["agent-tool-turn", "codex-cli"],
    ["agent-tool-turn", "stirrup-agent"],
    ["non-agent-native-continuation", "curl"],
    ["non-agent-one-shot", "curl"],
  ])
    expected.add(
      [scenario, client, "responses", ASTRA_SLUG, "strict"].join("::"),
    );
  for (const id of GEMINI_WITNESS_CELLS) expected.add(id);
  for (const id of CODING_AGENT_FIX_CELLS) expected.add(id);
  assert.deepEqual(cells.map((cell) => cell.id).sort(), [...expected].sort());
  // Completeness and execution disposition are separate contracts: a present
  // cell must not silently become runnable (or refused) when the matrix grows.
  const refusedIds = new Set(refused);
  assert.deepEqual(
    cells
      .filter((cell) => cell.static_limitation === undefined)
      .map((cell) => cell.id)
      .sort(),
    [...expected].filter((id) => !refusedIds.has(id)).sort(),
  );
  assert.ok(
    !ids.has(
      "agent-native-compaction::copilot-cli::responses::aa/fast::best_effort",
    ),
  );
  assert.ok(
    !ids.has("non-agent-one-shot::stirrup::responses::x-ai/grok-4.7::strict"),
  );
});
