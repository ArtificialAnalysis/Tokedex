import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { onTestFinished, test, vi } from "vitest";
import { TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID } from "@tokedex/engine";
import type { CatalogueRuntime } from "@tokedex/provider-configuration/catalogue-file";
import { CHAT_REASONING_OUTPUT } from "@tokedex/provider-configuration";
import { intents } from "../../../scripts/compiled-consumer/capability-obligations.ts";
import { checkFixtures, pruneFixtures } from "../mock/fixture-authority.ts";
import { FIXTURE_SCHEMA, fixturePath } from "../mock/fixtures.ts";
import { generateFixtures } from "../mock/generate-fixtures.ts";
import {
  checkRecordingEvidence,
  hasRecordedReasoning,
} from "../mock/recording-known-gaps.ts";
import knownGaps from "../mock/recording-known-gaps.json" with { type: "json" };
import {
  GATEWAY_REPLAYED_SCOPES,
  REPLAYED_SCOPES,
  protectedRecordingRetentions,
} from "../mock/propose-recording-cover.ts";
import { CONFIGURED_REPLAY_SCOPES, SCOPE_NAMES } from "../mock/scope.ts";
import type { Scope } from "../mock/types.ts";
import {
  coordinateId,
  proposeCoverData,
  recordingCoverPolicy,
  type RecordingRetention,
} from "../mock/recording-cover-policy.ts";

function runtime() {
  const shape = intents["basic-response"]!.shape!;
  const operation = {
    operationId: shape.operation,
    providerDialectId: shape.dialect,
    nativeOperationId: shape.nativeOperation,
    ...shape.transport,
    effectiveBehaviorBindings: [],
    fidelityAdmission: {
      defaultMode: "strict",
      requestModes: ["strict"],
      degradationDecisions: [],
    },
  };
  return {
    compiled: {
      deploymentGroups: [
        {
          enabled: true,
          groupId: "synthetic-group",
          discovery: { listed: true },
          operations: [operation],
          routing: { fallbackRules: [] },
          publicModelId: "synthetic/public",
          clientDialectId: shape.dialect,
          deploymentIds: ["synthetic"],
          capabilities: [],
          projectionContract: {
            behaviorCeiling: [],
            fidelityCeiling: {
              allowedRequestModes: ["strict"],
              allowedDegradationIds: [],
              reportCarriers: [],
            },
          },
        },
      ],
      deployments: [
        {
          enabled: true,
          deploymentId: "synthetic",
          providerId: "openai",
          upstreamModelId: "synthetic-model",
          adapterManifestRef: { adapterId: "synthetic", adapterVersion: "1" },
          operations: [operation],
        },
      ],
      behaviorContractDefinitions: [],
      parameterDomainDefinitions: [],
    },
    registries: {
      behaviorContract: { behaviorContracts: [], parameterDomains: [] },
      adapter: {
        manifests: [
          {
            adapterId: "synthetic",
            adapterVersion: "1",
            operations: [
              {
                operationId: shape.operation,
                providerDialectId: shape.dialect,
                nativeOperationIds: [shape.nativeOperation],
                behaviorCeiling: [],
                continuationDomainIds: [],
                continuationPolicyIds: [],
                degradationRules: [],
                reportCarriers: [],
                ...shape.transport,
              },
            ],
          },
        ],
      },
    },
  } as unknown as CatalogueRuntime;
}

const coordinate = {
  provider: "openai",
  wire: "chat-completions",
  key: "one-shot",
  model: "synthetic-model",
};
const retention: RecordingRetention = {
  ...coordinate,
  key: "agent-tool",
  cells: ["protected-synthetic-cell"],
};

test("a plain Messages tool recording needs a matching plain answer", () => {
  const source = runtime();
  const tool = { ...retention, wire: "messages" };
  const answer = { ...tool, key: "agent-post-tool" };
  const policy = recordingCoverPolicy(source, proposeCoverData(source), [
    tool,
    answer,
  ]);
  const present = new Set([
    coordinateId(coordinate),
    ...[tool, answer].map((entry) =>
      coordinateId({ ...entry, model: entry.model + "+thinking" }),
    ),
  ]);
  assert.deepEqual(policy.check(present).missing, []);
  present.add(coordinateId(tool));
  const missing = policy.check(present).missing;
  assert.equal(missing.length, 1);
  assert.ok(missing[0]!.includes(coordinateId(answer)));
  present.add(coordinateId(answer));
  assert.deepEqual(policy.check(present).missing, []);
});

test("known evidence debt stays required and visible, but a new missing coordinate remains fatal", () => {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const source = runtime();
  for (const difference of [
    { provider: "unexpected-provider" },
    { wire: "responses" },
    { key: "agent-tool" },
    { model: "unexpected-model" },
  ]) {
    const unexpected = { ...coordinate, ...difference, cells: [] };
    const policy = recordingCoverPolicy(source, proposeCoverData(source), [
      unexpected,
    ]);
    const before = [...policy.required];
    const checked = checkRecordingEvidence(policy, new Set(), [coordinate]);
    assert.deepEqual(policy.required, before);
    assert.ok(policy.required.includes(coordinateId(coordinate)));
    assert.equal(policy.check(new Set()).missing.length, 2);
    assert.equal(checked.missing.length, 1);
    assert.ok(checked.missing[0]!.includes(coordinateId(unexpected)));
    assert.deepEqual(checked.extras, []);
  }
  assert.deepEqual(
    warn.mock.calls.map((call) => call[0]),
    Array(4).fill(
      `KNOWN RECORDING GAP ${coordinateId(coordinate)}: reviewed evidence debt; remains required`,
    ),
  );
});

test("reason-bearing semantic debt preserves raw requirements and resolves only when actual reasoning lands", () => {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const source = runtime();
  const semantic = {
    ...retention,
    requiresReasoning: true as const,
    reason: "The exact tool recording has no assistant reasoning.",
  };
  const unexpected = { ...semantic, model: "another-required-model" };
  const policy = recordingCoverPolicy(source, proposeCoverData(source), [
    semantic,
    unexpected,
  ]);
  const id = coordinateId(semantic);
  const otherId = coordinateId(unexpected);
  const present = new Set([coordinateId(coordinate), id, otherId]);
  const raw = policy.check(present);
  const checked = checkRecordingEvidence(
    policy,
    present,
    [semantic],
    new Set(),
  );
  assert.deepEqual(raw, { missing: [], extras: [] });
  assert.deepEqual(policy.check(present), raw);
  assert.ok(policy.required.includes(id));
  assert.deepEqual(policy.requiredReasoning, [id, otherId]);
  assert.match(
    checked.missing.join("\n"),
    /missing required reasoning recording.*another-required-model/,
  );
  assert.equal(checked.missing.length, 1);
  assert.equal(
    warn.mock.calls[0]![0],
    `KNOWN RECORDING GAP ${id}: ${semantic.reason}; remains required`,
  );
  assert.match(
    checkRecordingEvidence(policy, present, [], new Set()).missing.join("\n"),
    /missing required reasoning recording/,
  );
  // An absent key is a different failure, not covered by a semantic debt row.
  assert.match(
    checkRecordingEvidence(
      policy,
      new Set([coordinateId(coordinate), otherId]),
      [semantic],
      new Set([otherId]),
    ).missing.join("\n"),
    /missing assigned or protected recording/,
  );
  for (const reasoning of [undefined, null, "", "  ", 1, false, {}]) {
    assert.equal(
      hasRecordedReasoning("openai", "chat-completions", {
        id: "synthetic-evidence",
        choices: [{ message: { reasoning_content: reasoning } }],
      }),
      false,
    );
  }
  const body = {
    id: "synthetic-evidence",
    choices: [
      { message: { reasoning_content: "  actual recorded reasoning\n" } },
    ],
  };
  assert.equal(hasRecordedReasoning("openai", "chat-completions", body), true);
  const resolved = checkRecordingEvidence(
    policy,
    present,
    [semantic],
    new Set([id, otherId]),
  );
  assert.match(
    resolved.missing.join("\n"),
    /resolved known recording gap.*shrink/,
  );
  assert.deepEqual(
    checkRecordingEvidence(policy, present, [], new Set([id, otherId])),
    { missing: [], extras: [], known: [] },
  );
});

test("recorded reasoning uses the compiled codec aliases and never excuses conflicting evidence", () => {
  for (const message of [
    { reasoning: "recorded thought" },
    { reasoning_content: "recorded thought" },
    { reasoning: "recorded thought", reasoning_content: "recorded thought" },
  ]) {
    const body = { id: "synthetic-evidence", choices: [{ message }] };
    assert.equal(
      hasRecordedReasoning("openai", "chat-completions", body),
      true,
    );
  }
  for (const [reasoning, reasoning_content] of [
    ["one thought", "another thought"],
    ["", "recorded thought"],
    [" ", ""],
  ])
    assert.throws(
      () =>
        hasRecordedReasoning("openai", "chat-completions", {
          id: "synthetic-evidence",
          choices: [{ message: { reasoning, reasoning_content } }],
        }),
      /reasoning and reasoning_content disagree/,
    );
});

test("recorded reasoning reads a thinking-chunk host's content chunks", () => {
  const body = (content: unknown[]) => ({
    id: "synthetic-evidence",
    choices: [{ message: { role: "assistant", content } }],
  });
  const thinking = (text: string) => ({
    type: "thinking",
    thinking: [{ type: "text", text }],
  });
  assert.equal(
    hasRecordedReasoning(
      "mistral",
      "chat-completions",
      body([thinking("recorded thought"), { type: "text", text: "answer" }]),
    ),
    true,
  );
  for (const content of [
    [{ type: "text", text: "answer" }],
    [thinking("  "), { type: "text", text: "answer" }],
  ])
    assert.equal(
      hasRecordedReasoning("mistral", "chat-completions", body(content)),
      false,
    );
});

test("public fixture validation diagnoses missing required reasoning without writing or suppressing other errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "semantic-recording-"));
  try {
    const source = runtime();
    const policy = recordingCoverPolicy(source, proposeCoverData(source), [
      { ...retention, requiresReasoning: true },
    ]);
    const authority = { ...source.compiled, recordingCover: policy };
    await writeFixture(root);
    const path = await writeFixture(root, "agent-tool");
    const before = await readFile(path, "utf8");
    await assert.rejects(
      checkFixtures(authority, root),
      /missing required reasoning recording/,
    );
    assert.equal(await readFile(path, "utf8"), before);
    const fixture = JSON.parse(before);
    fixture.responses[
      coordinate.model
    ].body.choices[0].message.reasoning_content =
      "synthetic recorded reasoning";
    await writeFile(path, JSON.stringify(fixture));
    await checkFixtures(authority, root);
    await writeFixture(root, "agent-post-tool");
    await assert.rejects(checkFixtures(authority, root), /unassigned response/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("public fixture validation forces semantic debt removal when a recorded reasoning alias lands", async () => {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const root = await mkdtemp(join(tmpdir(), "resolved-semantic-recording-"));
  try {
    const debt = knownGaps.find((entry) => entry.key === "agent-tool")!;
    const source = runtime();
    source.compiled.deployments[0]!.providerId = debt.provider;
    source.compiled.deployments[0]!.upstreamModelId = debt.model;
    const policy = recordingCoverPolicy(source, proposeCoverData(source), [
      {
        ...debt,
        cells: ["synthetic-required-reasoning"],
        requiresReasoning: true,
      },
    ]);
    const authority = { ...source.compiled, recordingCover: policy };
    for (const key of ["one-shot", "agent-tool"]) {
      const path = fixturePath({ ...debt, key }, root);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(
        path,
        JSON.stringify({
          schema: FIXTURE_SCHEMA,
          ...debt,
          key,
          responses: {
            [debt.model]: {
              status: 200,
              body: {
                id: "synthetic-evidence",
                choices: [
                  { message: { role: "assistant", content: "fixture" } },
                ],
              },
            },
          },
        }),
      );
    }
    await checkFixtures(authority, root);
    const path = fixturePath(debt, root);
    const fixture = JSON.parse(await readFile(path, "utf8"));
    const message = fixture.responses[debt.model].body.choices[0].message;
    message.reasoning = "actual synthetic recorded reasoning";
    await writeFile(path, JSON.stringify(fixture));
    await assert.rejects(
      checkFixtures(authority, root),
      /resolved known recording gap.*shrink/,
    );
    message.reasoning_content = "conflicting recorded reasoning";
    await writeFile(path, JSON.stringify(fixture));
    await assert.rejects(
      checkFixtures(authority, root),
      /reasoning and reasoning_content disagree/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function writeFixture(
  root: string,
  key = "one-shot",
  model = coordinate.model,
) {
  const path = fixturePath({ ...coordinate, key }, root);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    JSON.stringify({
      schema: FIXTURE_SCHEMA,
      ...coordinate,
      key,
      responses: {
        [model]: {
          status: 200,
          body: {
            id: "synthetic-evidence",
            choices: [{ message: { content: "fixture" } }],
          },
        },
      },
    }),
  );
  return path;
}

test("check and prune give distinct actionable repairs for excess, missing recordings and stale or unassigned witnesses", async () => {
  const root = await mkdtemp(join(tmpdir(), "cover-hints-"));
  try {
    const source = runtime();
    const data = proposeCoverData(source);
    await writeFixture(root);
    for (const [diagnostic, hint] of [
      ["unassigned response excess", /generate-fixtures.ts --prune/],
      [
        "missing assigned or protected recording one-shot",
        /run-mockgen.ts --scope/,
      ],
      ["stale assignment retired", /propose-recording-cover.ts --write/],
      ["missing assigned witness new", /propose-recording-cover.ts --write/],
      [
        "missing recording scenario for mapped obligation new",
        /add scenario keys for this capability to scenarioKeys in mock\/recording-cover-policy.ts/,
      ],
    ] as const) {
      const policy = recordingCoverPolicy(source, data, []);
      policy.check = () => ({
        extras: diagnostic.startsWith("missing") ? [] : [diagnostic],
        missing: diagnostic.startsWith("missing") ? [diagnostic] : [],
      });
      const authority = { ...source.compiled, recordingCover: policy };
      const verify = (error: Error) => {
        assert.match(error.message, hint);
        if (diagnostic.startsWith("missing recording scenario")) {
          assert.doesNotMatch(error.message, /run-mockgen|--prune/);
          assert.equal(
            error.message.split("\n").at(-1),
            "add scenario keys for this capability to scenarioKeys in mock/recording-cover-policy.ts",
          );
        }
        if (diagnostic.startsWith("missing") || diagnostic.startsWith("stale"))
          assert.doesNotMatch(error.message, /--prune/);
        return true;
      };
      await assert.rejects(checkFixtures(authority, root), verify);
      if (!diagnostic.startsWith("unassigned response"))
        await assert.rejects(pruneFixtures(authority, root), verify);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("public check rejects unassigned scenarios without granting selected models blanket permission", async () => {
  const root = await mkdtemp(join(tmpdir(), "cover-policy-"));
  try {
    const source = runtime();
    const data = proposeCoverData(source);
    const authority = {
      ...source.compiled,
      recordingCover: recordingCoverPolicy(source, data, []),
    };
    await writeFixture(root);
    await checkFixtures(authority, root);
    const path = await writeFixture(root, "agent-tool");
    const before = await readFile(path, "utf8");
    await assert.rejects(checkFixtures(authority, root), /unassigned response/);
    assert.equal(await readFile(path, "utf8"), before);
    await pruneFixtures(authority, root);
    await checkFixtures(authority, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unknown contracts stay report-only and protected cell requirements are computed without persisted retention", async () => {
  const root = await mkdtemp(join(tmpdir(), "cover-policy-"));
  try {
    const source = runtime();
    source.compiled.deployments[0]!.operations[0]!.requestContractId =
      "synthetic.unknown";
    source.compiled.deployments[0]!.operations[0]!.effectiveBehaviorBindings.push(
      { behaviorContractId: "synthetic.future", parameterBindings: [] },
    );
    const data = proposeCoverData(source);
    const policy = recordingCoverPolicy(source, data, []);
    assert.ok(policy.reports.length > 0);
    assert.deepEqual(policy.required, [coordinateId(coordinate)]);
    assert.match(
      policy.check(new Set()).missing.join("\n"),
      /public basic floor/,
    );
    await assert.rejects(
      checkFixtures({ ...source.compiled, recordingCover: policy }, root),
      /public basic floor/,
    );
    await writeFixture(root);
    await checkFixtures({ ...source.compiled, recordingCover: policy }, root);
    await writeFixture(root, retention.key);
    await assert.rejects(
      checkFixtures(
        {
          ...source.compiled,
          recordingCover: recordingCoverPolicy(source, data, []),
        },
        root,
      ),
      /unassigned response/,
    );
    const changedCell = { ...retention, cells: ["different-protected-cell"] };
    const computed = recordingCoverPolicy(source, data, [changedCell]);
    await checkFixtures({ ...source.compiled, recordingCover: computed }, root);
    assert.deepEqual(computed.reasons[coordinateId(retention)], [
      "protected different-protected-cell",
    ]);
    assert.match(computed.check(new Set()).missing.join("\n"), /agent-tool/);
    assert.equal(coordinateId(retention), coordinateId(changedCell));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("invalid assigned witness cannot borrow a greedy replacement and retired atoms remain diagnosed", () => {
  const source = runtime();
  const data = proposeCoverData(source);
  data.assignments[0]!.witness.model = "nonexistent-witness";
  const policy = recordingCoverPolicy(source, data, []);
  const result = policy.check(new Set([coordinateId(coordinate)]));
  assert.match(result.missing.join("\n"), /missing assigned witness/);
  assert.match(result.extras.join("\n"), /stale assignment/);
  assert.equal(policy.allows(coordinate), true);
  assert.deepEqual(policy.reasons[coordinateId(coordinate)], [
    "public basic floor synthetic-group",
  ]);
  assert.equal(policy.allows({ ...coordinate, key: "agent-tool" }), false);
  data.assignments[0]!.atoms.push(["retired", "retired", "retired", {}]);
  const retired = recordingCoverPolicy(source, data, []);
  assert.match(retired.check(new Set()).extras.join("\n"), /retired:/);
  assert.ok(
    retired.proposal.invalidAssignments.some((entry) =>
      entry.obligationId.startsWith("retired:"),
    ),
  );
});

test("computed protected named cell adds an exact tuple without requiring denied agent route members or live-only cells", async () => {
  const calls: string[] = [];
  const cell = {
    id: "protected-synthetic-cell",
    scenario: "non-agent-one-shot",
    client: "curl",
    protocol: "chat-completions",
    slug: "synthetic-route",
    fidelity: "strict",
  };
  const denied = {
    ...cell,
    id: "denied-synthetic-agent",
    scenario: "agent-tool-turn",
  };
  const history = {
    behaviorContractId: "synthetic.history",
    parameterBindings: [],
  };
  const toolsBinding = {
    behaviorContractId: "synthetic.tools",
    parameterBindings: [],
  };
  const requiredChoice = {
    behaviorContractId: "synthetic.required-choice",
    parameterBindings: [
      {
        parameterId: "control.honoring",
        parameterDomainId: "synthetic.exact",
      },
    ],
  };
  const operationId = "chat.completions";
  const scope = {
    authority: {
      behaviorContractDefinitions: [
        {
          ...history,
          capabilityId: "conversation.history",
          parameterRequirements: [],
        },
        {
          ...toolsBinding,
          capabilityId: "tools.function-roundtrip",
          parameterRequirements: [],
        },
        {
          ...requiredChoice,
          capabilityId: "tools.required-choice",
          parameterRequirements: [
            { parameterId: "control.honoring", required: true },
          ],
        },
      ].map((definition) => ({
        ...definition,
        semanticOperationId: operationId,
        requiredBehaviorContractIds: [],
      })),
      parameterDomainDefinitions: [
        {
          parameterDomainId: "synthetic.exact",
          parameterId: "control.honoring",
          domain: { kind: "enum", values: ["EXACT"] },
        },
      ],
      deployments: [
        {
          deploymentId: "synthetic",
          enabled: true,
          providerId: "openai",
          upstreamModelId: coordinate.model,
          operations: [
            {
              operationId,
              effectiveBehaviorBindings: [
                history,
                toolsBinding,
                requiredChoice,
              ],
            },
          ],
        },
      ],
      deploymentGroups: [
        {
          groupId: "synthetic-group",
          enabled: true,
          discovery: { listed: true },
          publicModelId: cell.slug,
          clientDialectId: "openai.chat-completions",
          deploymentIds: ["synthetic"],
          capabilities: ["conversation.history"],
          operations: [
            {
              operationId,
              providerDialectId: "openai.chat-completions",
              fidelityAdmission: { requestModes: ["strict"] },
              effectiveBehaviorBindings: [history],
            },
          ],
        },
      ],
    },
    bindings: new Map([
      [cell.slug, { kind: "sealed", requestModel: cell.slug }],
    ]),
    cells: [cell, denied],
    families: new Map([
      [cell.id, new Set(["semantic_pass"])],
      [denied.id, new Set(["semantic_pass"])],
    ]),
    reportOnly: new Set(),
    gate: false,
  } as unknown as Scope;
  scope.authority!.deploymentGroups.push({
    ...scope.authority!.deploymentGroups[0]!,
    groupId: "unrelated-tools",
    publicModelId: "unrelated-route",
    capabilities: ["tools.function-roundtrip"],
    operations: [
      {
        ...singleWireOperation(scope.authority!.deploymentGroups[0]!),
        effectiveBehaviorBindings: [history, toolsBinding, requiredChoice],
      },
    ],
  });
  for (const enabled of [false, true]) {
    scope.authority!.deploymentGroups[1]!.enabled = enabled;
    const requirements = await protectedRecordingRetentions(async () => scope);
    assert.deepEqual(requirements.map(coordinateId), [
      coordinateId(coordinate),
    ]);
  }
  const requirements = await protectedRecordingRetentions(
    async (name, options) => {
      calls.push(`${name}:${options?.targetKind}`);
      return {
        ...scope,
        targetKind: options!.targetKind as Scope["targetKind"],
      };
    },
  );
  // A gateway-only scope resolves on the gateway alone.
  assert.equal(
    calls.length,
    (REPLAYED_SCOPES.length + CONFIGURED_REPLAY_SCOPES.length) *
      ["gateway", "worker"].length -
      GATEWAY_REPLAYED_SCOPES.length,
  );
  for (const name of GATEWAY_REPLAYED_SCOPES)
    assert.deepEqual(
      calls.filter((call) => call.startsWith(`${name}:`)),
      [`${name}:gateway`],
    );
  for (const excluded of ["direct-record", "pinned-live"]) {
    assert.ok(SCOPE_NAMES.includes(excluded));
    assert.ok(calls.every((call) => !call.startsWith(`${excluded}:`)));
  }
  assert.deepEqual(
    requirements.map((entry) => ({
      id: coordinateId(entry),
      cells: entry.cells,
    })),
    [{ id: coordinateId(coordinate), cells: [cell.id] }],
  );
  const configuredOnly = await protectedRecordingRetentions(
    async (_name, options) => ({
      ...scope,
      cells:
        options?.environment?.AA_ROUTER_INTEGRATION_REASONING_EFFORT ===
          "high" && options.cellIds?.length
          ? scope.cells
          : [],
    }),
  );
  assert.deepEqual(
    configuredOnly.map((entry) => ({
      id: coordinateId(entry),
      cells: entry.cells,
    })),
    [{ id: coordinateId(coordinate), cells: [cell.id] }],
    "a configured replay retains its own admitted coordinate even when default-effort partitions do not",
  );
  const source = runtime();
  const policy = recordingCoverPolicy(
    source,
    { assignments: [] },
    requirements,
  );
  assert.match(
    policy.check(new Set()).missing.join("\n"),
    /protected-synthetic-cell/,
  );
  assert.ok(policy.allows(coordinate));
  const own = scope.authority!.deploymentGroups[0]!;
  const tools = scope.authority!.deploymentGroups[1]!;
  scope.authority!.deploymentGroups = [own, tools];
  own.publicModelId = "candidate-only";
  scope.authority!.modelGroups = [
    {
      modelGroupId: "synthetic-model-group",
      publicModelId: cell.slug,
      enabled: true,
      discovery: { listed: true },
      modelGroupStrategy: { modelGroupStrategyId: "synthetic" },
      maxRequestNativeAttempts: 1,
      clientDialects: [
        {
          clientDialectId: "openai.chat-completions",
          candidates: [{ modelId: "synthetic", groupId: own.groupId }],
        },
      ],
    },
  ];
  own.capabilities = [
    "conversation.history",
    "tools.function-roundtrip",
    "tools.required-choice",
  ];
  const complete = [history, toolsBinding, requiredChoice];
  for (const missing of [history, requiredChoice]) {
    singleWireOperation(own).effectiveBehaviorBindings = complete.filter(
      (binding) => binding !== missing,
    );
    assert.deepEqual(
      (await protectedRecordingRetentions(async () => scope)).map(coordinateId),
      [coordinateId(coordinate)],
      `a required tool request cannot borrow ${missing.behaviorContractId}`,
    );
  }
  singleWireOperation(own).effectiveBehaviorBindings = complete;
  const required = await protectedRecordingRetentions(async () => scope);
  assert.deepEqual(required.map((entry) => entry.key).sort(), [
    "agent-post-tool",
    "agent-tool",
    "one-shot",
  ]);
  const finishCell = {
    ...denied,
    id: "protected-synthetic-finish",
    client: "stirrup-agent",
    static_limitation: undefined,
  };
  const finishScope = {
    ...scope,
    cells: [finishCell],
    families: new Map([[finishCell.id, new Set(["semantic_pass"])]]),
  } as Scope;
  const finishCoordinate = { ...coordinate, key: "agent-finish" };
  for (const paidCells of [[finishCell], []]) {
    const retained = await protectedRecordingRetentions(async (name) => {
      // The narrowing recovery plan is never the owner of replay evidence.
      return name === "index-groups-record"
        ? { ...finishScope, cells: paidCells }
        : finishScope;
    });
    assert.deepEqual(retained.map((entry) => entry.key).sort(), [
      "agent-finish",
      "agent-tool",
    ]);
    const durable = recordingCoverPolicy(source, { assignments: [] }, retained);
    assert.ok(durable.allows(finishCoordinate));
    assert.ok(durable.required.includes(coordinateId(finishCoordinate)));
    assert.equal(
      durable.allows({
        ...finishCoordinate,
        model: "unrelated-synthetic-model",
      }),
      false,
    );
  }
  const nonproducing = await protectedRecordingRetentions(async () => ({
    ...finishScope,
    cells: [{ ...finishCell, client: "codex-cli" }],
  }));
  assert.ok(!nonproducing.some((entry) => entry.key === "agent-finish"));
  assert.equal(
    recordingCoverPolicy(source, { assignments: [] }, nonproducing).allows(
      finishCoordinate,
    ),
    false,
  );
  // Same deployment in two candidates must not combine one's admission with
  // the other's capability or native wire.
  scope.authority!.modelGroups[0]!.clientDialects[0]!.candidates.push({
    modelId: "synthetic-tools",
    groupId: tools.groupId,
  });
  own.capabilities = ["conversation.history"];
  singleWireOperation(own).effectiveBehaviorBindings = [history];
  tools.operations = [
    {
      ...singleWireOperation(tools),
      fidelityAdmission: { requestModes: [] },
    },
  ];
  assert.deepEqual(
    (await protectedRecordingRetentions(async () => scope)).map(coordinateId),
    [coordinateId(coordinate)],
  );
  tools.operations = [
    {
      ...singleWireOperation(tools),
      providerDialectId: "openai.responses",
      fidelityAdmission: { requestModes: ["strict"] },
    },
  ];
  const separateWires = await protectedRecordingRetentions(async () => scope);
  assert.ok(
    separateWires
      .filter((entry) => entry.key.startsWith("agent-"))
      .every((entry) => entry.wire === "responses"),
  );
  assert.equal(
    separateWires.filter((entry) => entry.key.startsWith("agent-")).length,
    2,
  );
});

test("generation obeys the cover, fills assigned gaps, preserves first valid response and checks without writing", async () => {
  const root = await mkdtemp(join(tmpdir(), "cover-policy-"));
  try {
    const source = runtime();
    const authority = {
      ...source.compiled,
      recordingCover: recordingCoverPolicy(
        source,
        proposeCoverData(source),
        [],
      ),
    };
    const recording = join(root, "recordings.jsonl");
    const fixtures = join(root, "fixtures");
    const row = {
      provider: coordinate.provider,
      wire: coordinate.wire,
      request_model: coordinate.model,
      scenario: "one-shot",
      request_body: {},
      response_status: 200,
      response_body: {
        choices: [{ message: { content: "AA_ROUTER_ONE_SHOT_OK" } }],
      },
    };
    // Use the public marker so this synthetic capture exercises normal admission.
    const { ONE_SHOT_MARKER } = await import("../config/markers.ts");
    row.response_body.choices[0]!.message.content = ONE_SHOT_MARKER;
    await writeFile(
      recording,
      [row, { ...row, request_model: "not-assigned" }]
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    );
    await generateFixtures(recording, fixtures, {
      authority,
      keys: ["one-shot"],
    });
    await checkFixtures(authority, fixtures);
    const path = fixturePath(coordinate, fixtures);
    const before = await readFile(path, "utf8");
    row.response_body.choices[0]!.message.content += " second valid phrasing";
    await writeFile(recording, JSON.stringify(row));
    await generateFixtures(recording, fixtures, {
      authority,
      keys: ["one-shot"],
    });
    assert.equal(await readFile(path, "utf8"), before);
    assert.deepEqual(Object.keys(JSON.parse(before).responses), [
      coordinate.model,
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Copilot-only agent keys are covered only where the Group admits Copilot's custom tool and effort", () => {
  const fixture = () => {
    const source = runtime();
    const member = source.compiled.deployments[0]!;
    member.providerId = "fixture-provider";
    member.upstreamModelId = "fixture-model";
    member.limits = { maxNativeAttempts: 1, contextWindowTokens: 8191 };
    const kinds = [
      ["behavior.chat.history.v1", "conversation.history"],
      [
        "behavior.openai.chat-completions.function-roundtrip.v1",
        "tools.function-roundtrip",
      ],
      [
        "behavior.openai.chat-completions.custom-roundtrip.v1",
        "tools.custom-roundtrip",
      ],
      ["behavior.openai.chat-completions.streaming.v1", "streaming.lifecycle"],
      ["behavior.openai.chat-completions.reasoning.v1", "reasoning.control"],
    ];
    source.compiled.behaviorContractDefinitions = kinds.map(
      ([behaviorContractId, capabilityId]) => ({
        behaviorContractId: behaviorContractId!,
        capabilityId: capabilityId!,
        semanticOperationId: "chat.completions",
        phase: "cross-phase",
        area: "tools",
        requiredBehaviorContractIds: [],
        parameterRequirements:
          capabilityId === "reasoning.control"
            ? [{ parameterId: "reasoning.effort", required: false }]
            : [],
      }),
    );
    source.compiled.parameterDomainDefinitions = [
      {
        parameterDomainId: "fixture.effort",
        parameterId: "reasoning.effort",
        bindingScope: { kind: "unscoped" },
        domain: { kind: "enum", values: ["low", "medium", "high"] },
      },
    ];
    source.registries.behaviorContract.behaviorContracts =
      source.compiled.behaviorContractDefinitions;
    source.registries.behaviorContract.parameterDomains =
      source.compiled.parameterDomainDefinitions;
    member.operations[0]!.effectiveBehaviorBindings = kinds.map(
      ([behaviorContractId, capabilityId]) => ({
        behaviorContractId: behaviorContractId!,
        parameterBindings:
          capabilityId === "reasoning.control"
            ? [
                {
                  parameterId: "reasoning.effort",
                  parameterDomainId: "fixture.effort",
                },
              ]
            : [],
      }),
    );
    const group = source.compiled.deploymentGroups[0]!;
    group.capabilities = kinds.map(([, capabilityId]) => capabilityId!);
    singleWireOperation(group).effectiveBehaviorBindings = structuredClone(
      member.operations[0]!.effectiveBehaviorBindings,
    );
    Object.assign(singleWireOperation(group), {
      fidelityAdmission: {
        requestModes: ["strict", "best_effort"],
        degradationDecisions: [],
      },
    });
    return source;
  };
  const baseline = fixture();
  const data = proposeCoverData(baseline);
  const groupId = baseline.compiled.deploymentGroups[0]!.groupId;
  const keysFor = (source: CatalogueRuntime, model: string) =>
    Object.entries(recordingCoverPolicy(source, data, []).reasons)
      .filter(([, reasons]) =>
        reasons.some((reason) => reason.startsWith("cover ")),
      )
      .map(([id]) => JSON.parse(id) as [string, string, string, string])
      .filter((id) => id[1] === "chat-completions" && id[3] === model)
      .map((id) => id[2])
      .sort();
  const all = [
    "agent-finish",
    "agent-post-tool",
    "agent-seed",
    "agent-summarize",
    "agent-tool",
    "one-shot",
    "transcript-replay-turn1",
    "transcript-replay-turn2",
  ];
  const model = baseline.compiled.deployments[0]!.upstreamModelId;
  assert.deepEqual(keysFor(baseline, model), all);

  // Another member can admit tools for the Group. This member still serves only non-agent turns.
  const mixed = fixture();
  const operation = mixed.compiled.deployments[0]!.operations[0]!;
  operation.effectiveBehaviorBindings =
    operation.effectiveBehaviorBindings.filter(
      (binding) => !binding.behaviorContractId.includes("roundtrip"),
    );
  assert.deepEqual(
    keysFor(mixed, model),
    all.filter((key) => !key.startsWith("agent-")),
  );

  const effort = fixture();
  const group = effort.compiled.deploymentGroups.find(
    (entry) => entry.groupId === groupId,
  )!;
  // This synthetic control varies effort admission, not historical output.
  // Do not leave a max-effort observation witness on a none-only domain.
  for (const operation of [
    singleWireOperation(group),
    ...effort.compiled.deployments
      .filter((deployment) =>
        group.deploymentIds.includes(deployment.deploymentId),
      )
      .flatMap((deployment) => deployment.operations),
  ]) {
    operation.effectiveBehaviorBindings =
      operation.effectiveBehaviorBindings.filter(
        (binding) =>
          binding.behaviorContractId !==
          CHAT_REASONING_OUTPUT.behaviorContractId,
      );
  }
  const domainId = singleWireOperation(group)
    .effectiveBehaviorBindings.flatMap((binding) => binding.parameterBindings)
    .find(
      (parameter) => parameter.parameterId === "reasoning.effort",
    )!.parameterDomainId;
  const domain = effort.compiled.parameterDomainDefinitions.find(
    (entry) => entry.parameterDomainId === domainId,
  )!.domain as { values: string[] };
  // The headless agents send agent-post-tool on Chat too; the compaction
  // seed is Copilot's alone there.
  const withoutCopilot = all.filter((key) => key !== "agent-seed");
  domain.values = ["none", "max"];
  assert.deepEqual(keysFor(effort, model), withoutCopilot);
  // The tools pin, approximated at the effort path, admits Copilot's effort
  // whatever else the domain admits: the engine pins it before the domain.
  const effortDecisions = (
    singleWireOperation(group).fidelityAdmission as {
      degradationDecisions: object[];
    }
  ).degradationDecisions;
  effortDecisions.push({
    degradationId: TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID,
    action: "approximate",
    when: { canonicalPath: "$.reasoning.effort" },
  });
  assert.deepEqual(keysFor(effort, model), all);
  domain.values = ["none"];
  assert.deepEqual(keysFor(effort, model), all);
  (effortDecisions.at(-1) as { action: string }).action = "drop";
  assert.deepEqual(keysFor(effort, model), withoutCopilot);

  const custom = fixture();
  const customGroup = custom.compiled.deploymentGroups.find(
    (entry) => entry.groupId === groupId,
  )!;
  const admission = singleWireOperation(customGroup).fidelityAdmission as {
    requestModes: string[];
    degradationDecisions: { degradationId: string }[];
  };
  admission.degradationDecisions = admission.degradationDecisions.filter(
    (decision) => decision.degradationId !== "custom-tool-as-string-function",
  );
  (customGroup as { capabilities: string[] }).capabilities =
    customGroup.capabilities!.filter(
      (capability) => capability !== "tools.custom-roundtrip",
    );
  // Copilot's compaction also posts tool output; without a window only its
  // tool turn could.
  for (const deployment of custom.compiled.deployments)
    if (customGroup.deploymentIds.includes(deployment.deploymentId))
      delete (deployment.limits as { contextWindowTokens?: number })
        .contextWindowTokens;
  const withoutCopilotCompaction = all.filter(
    (key) => !["agent-seed", "agent-summarize"].includes(key),
  );
  assert.deepEqual(keysFor(custom, model), withoutCopilotCompaction);
  // The engine refuses it on a strict-only route too.
  admission.requestModes = ["strict"];
  assert.deepEqual(keysFor(custom, model), withoutCopilotCompaction);
});
