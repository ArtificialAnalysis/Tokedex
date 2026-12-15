import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "vitest";

import { OPENAI_COMPATIBLE_HOSTS } from "@tokedex/openai-compatible";

import { readCatalogue } from "../config/catalogue.ts";
import { catalogueSlugs, hostDirectSlugs } from "../matrix/cells.ts";
import { ROUTER_SLUGS } from "../matrix/router-coverage.ts";
import {
  assertSanitized,
  noMockEnvironment,
  credentialSecrets,
  redact,
  validateEvidenceRow,
} from "../report/evidence-store.ts";
import { readCompiledAuthority } from "../targets/slug-bindings.ts";
import {
  claudeAgentEvidence,
  codexAgentEvidence,
  copilotAgentEvidence,
  answersToolPrompt,
  isPostToolAnswer,
  toolTurnFailureEvidence,
} from "../scenarios/agent-events.ts";

test("matrix rejects compiled authority missing a canonical public group", async () => {
  const authority = await readCompiledAuthority();
  const { deploymentGroups, deployments, modelGroups } =
    readCatalogue().compiled;
  await assert.rejects(
    catalogueSlugs({ deploymentGroups, deployments, modelGroups }),
    /compiled authority and the endpoint matrix must cover the same public groups/u,
  );
  await assert.rejects(
    catalogueSlugs({
      ...authority,
      deploymentGroups: authority.deploymentGroups.filter(
        (group) => group.publicModelId !== "aa/fastest",
      ),
      modelGroups: authority.modelGroups?.filter(
        (group) => group.publicModelId !== "aa/fastest",
      ),
    }),
    /compiled authority and the endpoint matrix must cover the same public groups/u,
  );
  // An installed router with no coverage entry fails the same check.
  const router = authority.modelGroups!.find(({ publicModelId }) =>
    ROUTER_SLUGS.includes(publicModelId),
  )!;
  await assert.rejects(
    catalogueSlugs({
      ...authority,
      modelGroups: [
        ...authority.modelGroups!,
        { ...router, publicModelId: "aa/invented-router" },
      ],
    }),
    /each installed aa\/\* router needs an entry in matrix\/router-coverage\.ts/u,
  );
});

test("the matrix covers exactly the reviewed direct Groups of OpenAI-compatible hosts", async () => {
  const authority = await readCompiledAuthority();
  const HOST_DIRECT_MATRIX_SLUGS = hostDirectSlugs(authority);
  // A synthetic additional direct Group on a real compatible host.
  const deployment = {
    deploymentId: "fireworks-chat-completions--vendor/Model-X--default",
    enabled: true,
    providerId: "fireworks",
    upstreamModelId: "vendor/Model-X",
  };
  const [template] = authority.deploymentGroups;
  assert.ok(template !== undefined);
  const withDirect = (
    publicModelId: string,
    listed = true,
    overrides: {
      enabled?: boolean;
      addressable?: false;
      also?: string;
      host?: typeof deployment;
    } = {},
  ) => ({
    ...authority,
    deployments: [...authority.deployments, overrides.host ?? deployment],
    deploymentGroups: [
      ...authority.deploymentGroups,
      {
        ...template,
        groupId: "fireworks-model-x-chat",
        enabled: overrides.enabled ?? true,
        discovery: { listed },
        ...(overrides.addressable === false
          ? { addressable: false as const }
          : {}),
        publicModelId,
        deploymentIds: [
          (overrides.host ?? deployment).deploymentId,
          ...(overrides.also === undefined ? [] : [overrides.also]),
        ],
      },
    ],
  });
  const slug = "vendor/model-x";
  const reviewed = {
    ...HOST_DIRECT_MATRIX_SLUGS,
    fireworks: [...HOST_DIRECT_MATRIX_SLUGS["fireworks"]!, slug],
  };
  const slugs = await catalogueSlugs(withDirect(slug), reviewed);
  assert.ok(slugs.includes(slug));
  assert.ok(slugs.includes("aa/fastest"));
  // The reviewed list is keyed by the serving host.
  const onXai = {
    ...deployment,
    deploymentId: "xai-chat-completions--vendor/Model-X--default",
    providerId: "xai",
  };
  await catalogueSlugs(withDirect(slug, true, { host: onXai }), {
    ...HOST_DIRECT_MATRIX_SLUGS,
    xai: [...HOST_DIRECT_MATRIX_SLUGS["xai"]!, slug],
  });
  for (const unreviewed of [
    HOST_DIRECT_MATRIX_SLUGS,
    {
      ...HOST_DIRECT_MATRIX_SLUGS,
      xai: [...HOST_DIRECT_MATRIX_SLUGS["xai"]!, slug],
    },
  ] as Record<string, string[]>[]) {
    await assert.rejects(
      catalogueSlugs(withDirect(slug), unreviewed),
      /must cover the same direct Groups of OpenAI-compatible hosts/u,
    );
  }
  // A reviewed id must be served by a listed, enabled, addressable Group.
  for (const [listed, excluded] of [
    [false, {}],
    [true, { enabled: false }],
    [true, { addressable: false as const }],
  ] as const) {
    const authorityWith = withDirect(slug, listed, excluded);
    assert.ok(
      !(await catalogueSlugs(authorityWith, HOST_DIRECT_MATRIX_SLUGS)).includes(
        slug,
      ),
    );
    await assert.rejects(
      catalogueSlugs(authorityWith, reviewed),
      /must cover the same direct Groups of OpenAI-compatible hosts/u,
      JSON.stringify({ listed, ...excluded }),
    );
  }
  for (const wrong of [
    "Vendor/model-x",
    "vendor/model-X",
    "model-x",
    "fireworks/vendor/model-x",
    "vendor/model x",
  ]) {
    await assert.rejects(
      catalogueSlugs(withDirect(wrong), {
        ...HOST_DIRECT_MATRIX_SLUGS,
        fireworks: [...HOST_DIRECT_MATRIX_SLUGS["fireworks"]!, wrong],
      }),
      /must carry a lowercase <maker>\/<model> id/u,
      wrong,
    );
  }
  // A maker that is also a host is a valid id, on its own host or another.
  for (const { providerId: maker } of OPENAI_COMPATIBLE_HOSTS) {
    const made = `${maker}/model-x`;
    const slugsWith = await catalogueSlugs(withDirect(made), {
      ...HOST_DIRECT_MATRIX_SLUGS,
      fireworks: [...HOST_DIRECT_MATRIX_SLUGS["fireworks"]!, made],
    });
    assert.ok(slugsWith.includes(made), made);
  }
  // A compatible-host direct Group cannot also contain a first-party provider.
  const firstParty = authority.deployments.find(
    (candidate) => candidate.providerId === "openai",
  );
  assert.ok(firstParty !== undefined);
  await assert.rejects(
    catalogueSlugs(
      withDirect(slug, true, { also: firstParty.deploymentId }),
      reviewed,
    ),
    /mixes an OpenAI-compatible host with another provider/u,
  );
  await assert.rejects(
    catalogueSlugs(
      withDirect(slug, true, { also: "missing-deployment" }),
      reviewed,
    ),
    /references a missing deployment/u,
    "a member the authority does not hold",
  );
});

test("agent assertions require native tool completion and a post-tool answer", () => {
  const echoedPrompt = {
    type: "user.message",
    data: {
      content: "printf AA_MATRIX_TOOL_731; AA_MATRIX_TOOL_731; 97 is prime",
    },
  };
  assert.deepEqual(codexAgentEvidence([echoedPrompt]), {
    finalAnswerObserved: false,
    toolObserved: false,
  });
  for (const inspect of [claudeAgentEvidence, copilotAgentEvidence]) {
    assert.deepEqual(inspect([echoedPrompt]), {
      compactionObserved: false,
      finalAnswerObserved: false,
      toolObserved: false,
    });
  }

  assert.deepEqual(
    claudeAgentEvidence([
      {
        type: "assistant",
        message: {
          content: [
            {
              input: { command: "printf AA_MATRIX_TOOL_731" },
              name: "Bash",
              type: "tool_use",
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [
            {
              content: "AA_MATRIX_TOOL_731",
              is_error: false,
              type: "tool_result",
            },
          ],
        },
      },
      {
        type: "assistant",
        message: { content: "AA_MATRIX_TOOL_731; 97 is prime" },
      },
      { subtype: "compact_boundary" },
    ]),
    {
      compactionObserved: true,
      finalAnswerObserved: true,
      toolObserved: true,
    },
  );
  assert.equal(
    claudeAgentEvidence([
      {
        type: "assistant",
        message: {
          content: [
            {
              input: { command: "printf AA_MATRIX_TOOL_731" },
              name: "Bash",
              type: "tool_use",
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [
            {
              content: [{ text: "AA_MATRIX_TOOL_731", type: "text" }],
              is_error: false,
              type: "tool_result",
            },
          ],
        },
      },
    ]).toolObserved,
    true,
  );
  assert.equal(
    claudeAgentEvidence([
      {
        type: "assistant",
        message: {
          content: [
            {
              input: { command: "printf AA_MATRIX_TOOL_731" },
              name: "Bash",
              type: "tool_use",
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          content: [
            {
              content: "no tool output",
              name: "AA_MATRIX_TOOL_731",
              is_error: false,
              type: "tool_result",
            },
          ],
        },
      },
    ]).toolObserved,
    false,
  );
  assert.deepEqual(
    copilotAgentEvidence([
      {
        type: "tool.execution_complete",
        data: { result: "AA_MATRIX_TOOL_731", success: true },
      },
      {
        type: "assistant.message",
        data: { content: "AA_MATRIX_TOOL_731; 97 is prime" },
      },
      { type: "session.compaction_complete", data: { success: true } },
    ]),
    {
      compactionObserved: true,
      finalAnswerObserved: true,
      toolObserved: true,
    },
  );
  assert.equal(
    copilotAgentEvidence([
      {
        data: { result: "no tool output", success: true },
        text: "AA_MATRIX_TOOL_731",
        type: "tool.execution_complete",
      },
    ]).toolObserved,
    false,
  );
});

test("every agent client accepts exactly the post-tool answers the shared check accepts", () => {
  const withMarker = (phrase: string) => `AA_MATRIX_TOOL_731\n\n${phrase}`;
  const cases: [string, boolean][] = [
    ...[
      "97 is prime",
      "97 is a prime",
      "97 is a prime number",
      "The number 97 is prime.",
    ].map((phrase): [string, boolean] => [withMarker(phrase), true]),
    ...["97 is not prime", "97 is not a prime number", "197 is prime"].map(
      (phrase): [string, boolean] => [withMarker(phrase), false],
    ),
    ["The number 97 is prime.", false],
  ];
  const clients = {
    codex: (text: string) =>
      codexAgentEvidence([
        {
          type: "item.completed",
          item: {
            aggregated_output: "AA_MATRIX_TOOL_731",
            exit_code: 0,
            type: "command_execution",
          },
        },
        { type: "item.completed", item: { text, type: "agent_message" } },
      ]),
    claude: (text: string) =>
      claudeAgentEvidence([
        {
          type: "assistant",
          message: {
            content: [
              {
                input: { command: "printf AA_MATRIX_TOOL_731" },
                name: "Bash",
                type: "tool_use",
              },
            ],
          },
        },
        {
          type: "user",
          message: {
            content: [
              {
                content: "AA_MATRIX_TOOL_731",
                is_error: false,
                type: "tool_result",
              },
            ],
          },
        },
        { type: "assistant", message: { content: text } },
      ]),
    copilot: (text: string) =>
      copilotAgentEvidence([
        {
          type: "tool.execution_complete",
          data: { result: "AA_MATRIX_TOOL_731", success: true },
        },
        { type: "assistant.message", data: { content: text } },
      ]),
  };
  for (const [text, accepted] of cases) {
    assert.equal(isPostToolAnswer(text), accepted, text);
    // Claude's and Copilot's checks read a JSON-stringified event, where the
    // answer follows an escaped newline.
    assert.equal(
      isPostToolAnswer(JSON.stringify({ content: text })),
      accepted,
      `stringified: ${text}`,
    );
    for (const [client, inspect] of Object.entries(clients)) {
      const evidence = inspect(text);
      assert.equal(evidence.toolObserved, true, `${client}: ${text}`);
      assert.equal(
        evidence.finalAnswerObserved,
        accepted,
        `${client}: ${text}`,
      );
    }
  }
});

test("every credential-named variable in the environment is an explicit secret", () => {
  assert.deepEqual(
    credentialSecrets({
      ANTHROPIC_API_KEY: "anthropic-value",
      GEMINI_API_KEY: "gemini-value",
      SYNTHETIC_ROUTER_API_KEY: "preview-router-value",
      CLOUDFLARE_ANALYTICS_TOKEN: "analytics-token-value",
      GITHUB_TOKEN: "github-token-value",
      GHTOKEN: "gh-token-value",
      AA_ROUTER_MATRIX_KEY: "matrix-key-value",
      AA_ROUTER_MASTER_KEY: "master-key-value",
      AA_ROUTER_FINGERPRINT_KEY: "fingerprint-key-value",
      AA_ROUTER_LOCAL_TEST_KEY: "local-test-key-value",
      AA_ROUTER_ALLOWED_KEYS: "not-a-secret-list",
      KEYBOARD_LAYOUT: "british-qwerty",
      MAX_TOKENS: "4096000000",
      SIGNING_SECRET: "signing-secret-value",
      DB_PASSWORD: "database-password",
      FIREWORKS_API_KEY: "",
      SHORT_TOKEN: "1",
      AA_ROUTER_INTEGRATION_API_KEY_ENV_VAR: "AA_ROUTER_LOCAL_TEST_KEY",
      TOKENIZER_PATH: "/opt/tokenizer",
      PATH: "/bin",
    }).sort(),
    [
      "analytics-token-value",
      "anthropic-value",
      "database-password",
      "fingerprint-key-value",
      "gemini-value",
      "gh-token-value",
      "github-token-value",
      "local-test-key-value",
      "master-key-value",
      "matrix-key-value",
      "preview-router-value",
      "signing-secret-value",
    ],
  );
});

test("endpoint evidence redaction rejects credentials", () => {
  const explicit = "super-secret-value";
  const text = [
    explicit,
    "aar_dev_np.devh_0123456789abcdef0123456789abcdef.ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq",
    "key=tokedex_vk_01ARZ3NDEKTSV4RRFFQ69G5FAV_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq",
    "sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345",
    "Authorization: Bearer abcdefghijklmnopqrstuvwxyz.123456789",
  ].join("\n");
  const sanitized = redact(text, [explicit]);
  assert.ok(!sanitized.includes(explicit));
  assert.ok(!sanitized.includes("sk-ant"));
  assert.ok(!sanitized.includes("aar_dev_np"));
  assert.ok(!sanitized.includes("tokedex_vk_"));
  assert.doesNotThrow(() => assertSanitized({ sanitized }, [explicit]));
  assert.throws(
    () => assertSanitized({ leaked: explicit }, [explicit]),
    /explicit secret/u,
  );
});

test("endpoint integration rejects mock and local provider switches", () => {
  assert.equal(noMockEnvironment({}), true);
  assert.throws(
    () => noMockEnvironment({ AA_ROUTER_LOCAL_PROVIDER: "live" }),
    /forbidden/u,
  );
  assert.throws(
    () => noMockEnvironment({ AA_ROUTER_MOCK_PROVIDER: "1" }),
    /forbidden/u,
  );
});

test("artifact validation forbids synthetic passes and requires supportability", () => {
  const base = {
    run_id: "mechanics",
    timestamp: "2026-08-20T00:00:00.000Z",
    commit_sha: "0".repeat(40),
    phase: "baseline",
    cell_id: "mechanics-only",
    scenario: "mechanics-only",
    client: "mechanics-only",
    protocol: "mechanics-only",
    slug: "mechanics-only",
    fidelity: "strict",
    boundary: "mechanics",
    reason: "offline schema check",
  };
  assert.throws(
    () =>
      validateEvidenceRow({
        ...base,
        classification: "pass",
        gateway_attempted: false,
        provider_dispatched: false,
      }),
    /pass must traverse/u,
  );
  assert.throws(
    () =>
      validateEvidenceRow({
        ...base,
        classification: "harness_failure",
        gateway_attempted: false,
        provider_dispatched: false,
      }),
    /supportability/u,
  );
  assert.equal(
    validateEvidenceRow({
      ...base,
      classification: "harness_failure",
      gateway_attempted: false,
      provider_dispatched: false,
      supportability: { eventually_supportable: true },
    }),
    true,
  );
  // A compiled refusal whose phase is unknown records that, and a pass
  // still needs a positive dispatch.
  assert.equal(
    validateEvidenceRow({
      ...base,
      classification: "sdk_ir_fidelity_failure",
      gateway_attempted: true,
      provider_dispatched: "unknown",
      supportability: { eventually_supportable: true },
    }),
    true,
  );
  assert.throws(
    () =>
      validateEvidenceRow({
        ...base,
        classification: "pass",
        gateway_attempted: true,
        provider_dispatched: "unknown",
      }),
    /pass must traverse/u,
  );
  assert.throws(
    () =>
      validateEvidenceRow({
        ...base,
        classification: "harness_failure",
        gateway_attempted: true,
        provider_dispatched: "maybe",
        supportability: { eventually_supportable: true },
      }),
    /dispatch findings/u,
  );
});

test("a real model's answer may word the statement its own way, but must make it", () => {
  const cases: readonly [string, boolean][] = [
    ["AA_MATRIX_TOOL_731: 97 is prime.", true],
    [
      "**AA\\_MATRIX\\_TOOL\\_731** — and **97** is indeed a prime number.",
      true,
    ],
    ["AA_MATRIX_TOOL_731. The statement that 97 is prime is true.", true],
    ["AA_MATRIX_TOOL_731. 97 is not prime.", false],
    ["AA_MATRIX_TOOL_731. 97 isn't a prime.", false],
    ["AA_MATRIX_TOOL_731. 197 is prime.", false],
    ["97 is prime.", false],
  ];
  for (const [text, accepted] of cases) {
    assert.equal(answersToolPrompt(text, "live"), accepted, text);
    assert.equal(
      answersToolPrompt(JSON.stringify({ text }), "live"),
      accepted,
      `stringified: ${text}`,
    );
  }
});

test("inline reasoning cannot supply a missing live receipt or claim", () => {
  const receipt = "524178392";
  const answer = `${receipt}. 97 is prime.`;
  const check = (text: string) => answersToolPrompt(text, "live", receipt);
  assert.equal(check(`<reasoning>${receipt}</reasoning>97 is prime.`), false);
  assert.equal(check(`<reasoning>97 is prime.</reasoning>${receipt}`), false);
  assert.equal(check(`<reasoning>${answer}`), false);
  assert.equal(check(`<reasoning>Checking</reasoning>${answer}`), true);
});

test("a text example of a tool call cannot establish a post-tool answer", () => {
  const receipt = "739241852";
  const text =
    '```\n[bash(command="cat result.txt")]\n```\n' + receipt + " 97 is prime.";
  assert.equal(answersToolPrompt(text, "live", receipt), true);
  const responses = [
    claudeAgentEvidence(
      [{ type: "assistant", message: { content: [{ type: "text", text }] } }],
      "live",
      receipt,
    ),
    copilotAgentEvidence(
      [{ type: "assistant.message", data: { content: text } }],
      "live",
      receipt,
    ),
    codexAgentEvidence(
      [{ type: "item.completed", item: { type: "agent_message", text } }],
      "live",
      receipt,
    ),
  ];
  for (const evidence of responses) {
    assert.equal(evidence.toolObserved, false);
    assert.equal(evidence.finalAnswerObserved, false);
  }
});

test("tool failures report execution and answer evidence independently", () => {
  for (const [toolObserved, finalAnswerObserved, message] of [
    [false, false, /tool turn was missing or invalid/u],
    [false, true, /final answer was correct/u],
    [true, false, /subsequent answer was missing or incorrect/u],
  ] as const) {
    const evidence = JSON.parse(
      toolTurnFailureEvidence("copilot-cli", [], {
        toolObserved,
        finalAnswerObserved,
      }),
    );
    assert.deepEqual(evidence.completed, {
      tool_turn: toolObserved,
      final_answer: finalAnswerObserved,
    });
    assert.match(evidence.message, message);
  }
});

test("Claude Code needs a Bash use before it can credit a tool result", () => {
  const evidence = claudeAgentEvidence([
    {
      type: "user",
      message: {
        content: [{ type: "tool_result", content: "AA_MATRIX_TOOL_731" }],
      },
    },
    {
      type: "assistant",
      message: { content: "AA_MATRIX_TOOL_731. 97 is prime." },
    },
  ]);
  assert.equal(evidence.toolObserved, false);
  assert.equal(evidence.finalAnswerObserved, false);
});

test("Copilot's shell readback requires the same receipt in the tool result and the subsequent answer", () => {
  const receipt = "739241852";
  const result = {
    type: "tool.execution_complete",
    data: { success: true, result: { content: receipt } },
  };
  const answer = {
    type: "assistant.message",
    data: { content: receipt + " 97 is prime." },
  };
  const inspect = (events: Parameters<typeof copilotAgentEvidence>[0]) =>
    copilotAgentEvidence(events, "live", receipt);
  assert.equal(inspect([result, answer]).toolObserved, true);
  assert.equal(inspect([result, answer]).finalAnswerObserved, true);
  assert.equal(
    inspect([
      result,
      {
        ...answer,
        data: {
          content: `<reasoning>${receipt}</reasoning>Wrong value. 97 is prime.`,
        },
      },
    ]).finalAnswerObserved,
    false,
  );
  assert.equal(inspect([answer, result]).finalAnswerObserved, false);
  assert.equal(
    inspect([
      result,
      { ...answer, data: { content: "97 is prime.", metadata: receipt } },
    ]).finalAnswerObserved,
    false,
  );
  assert.equal(
    inspect([
      { ...result, data: { result: "other", metadata: receipt } },
      answer,
    ]).toolObserved,
    false,
  );
});
