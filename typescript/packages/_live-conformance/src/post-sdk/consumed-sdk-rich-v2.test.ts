import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "vitest";
import { fileURLToPath } from "node:url";
import { createCallBudget } from "../framework/call-budget.js";
import { planInstalledScenariosV2 as planScenarios } from './installed-plan-v2.js';
import { authorizationForPlan } from "../framework/testing/harness.js";
import { getCompiledProviderConfiguration } from "@tokedex/provider-runtime-assets/compiled-runtime-authority";
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();
import { admitCompiledAuthorityV2 } from "./compiled-authority-v2.js";
import type { ChatResponse } from "@tokedex/core";
import type { OutputItem } from "@tokedex/core/ir";
import {
  createPostSdkRunBindingV2,
  createPostSdkV2Authorization,
} from "./binding-v2.js";
import { POST_SDK_RICH_SCENARIOS_V2 } from "./cohort-v2.js";
import {
  assertAdaptiveInitialSelectionV2,
  assertResponsesStreamOutputCoherence,
  assertConsumedSdkRichNativeRequestV2,
  createConsumedSdkRichCasePortsV2,
  createConsumedSdkRichExecutionV2,
  type ConsumedSdkRichStateV2,
} from "./consumed-sdk-rich-v2.js";
import {
  EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2,
  externalGatewayExecutorClosureDigestFromRecordsV2,
} from "./external-gateway-contract-v2.js";
import { createPostSdkRichScenarioManifestV2, createPostSdkRichScenarioManifestsV2 } from "./rich-scenarios-v2.js";
import { createPrerequisitePortV2 } from "./ports-v2.js";
import {
  createFinalEvidenceV2,
  createRunControllerV2,
} from "./run-controller-v2.js";

const compiled = admitCompiledAuthorityV2(COMPILED_PROVIDER_CONFIGURATION);
const repositoryRoot = dirname(
  fileURLToPath(new URL("../../../../../package.json", import.meta.url)),
);

function groupIdFor(scenario: (typeof POST_SDK_RICH_SCENARIOS_V2)[number]) {
  if (scenario.cellId.startsWith("openai-chat")) {
    return "openai-gpt-5-6-luna-chat";
  }
  if (scenario.cellId.startsWith("openai-responses")) {
    return "openai-gpt-5-6-luna-responses";
  }
  return scenario.cellId.startsWith("anthropic")
    ? "anthropic-claude-sonnet-5-messages"
    : "google-gemini-3-5-flash-lite-generate-content";
}

function isResponses(scenario: (typeof POST_SDK_RICH_SCENARIOS_V2)[number]) {
  return scenario.cellId.startsWith("openai-responses");
}

function isTool(scenario: (typeof POST_SDK_RICH_SCENARIOS_V2)[number]) {
  return (
    scenario.kind.includes("function") || scenario.kind.includes("signed-tool")
  );
}

async function cohortBinding(selectedScenario?: (typeof POST_SDK_RICH_SCENARIOS_V2)[number]) {
  const sources = await Promise.all(
    EXTERNAL_GATEWAY_EXECUTOR_IMPLEMENTATION_PATHS_V2.map(
      async (repoRelativePath) => ({
        repoRelativePath,
        sourceText: await readFile(
          join(repositoryRoot, repoRelativePath),
          "utf8",
        ),
      }),
    ),
  );
  const manifestInput = {
    compiled,
    reviewId: "review.post-sdk.rich-consumed-sdk.test",
    implementationClosureDigest:
      externalGatewayExecutorClosureDigestFromRecordsV2(sources),
  };
  // Targeted failure fixtures need their own sealed case, not successful
  // executions of every earlier case. The complete-cohort tests retain order
  // and shared-budget coverage; every invocation here still has a fresh budget.
  const manifest = selectedScenario === undefined
    ? createPostSdkRichScenarioManifestV2(manifestInput)
    : createPostSdkRichScenarioManifestsV2(manifestInput).find(
        (candidate) => candidate.cases[0]?.caseId === selectedScenario.id,
      );
  assert.ok(manifest, "selected rich scenario must have a reviewed manifest");
  const scenarios = selectedScenario === undefined ? POST_SDK_RICH_SCENARIOS_V2 : [selectedScenario];
  const plan = planScenarios(manifest, compiled);
  const authorization = authorizationForPlan(plan, {
    authorizationId: "authorization.post-sdk.rich-consumed-sdk",
    runId: "run.post-sdk.rich-consumed-sdk",
    evidenceId: "evidence.post-sdk.rich-consumed-sdk",
    evidenceDestinationId: "destination.post-sdk.rich-consumed-sdk",
  });
  const selections = scenarios.map((scenario) => ({
    caseId: scenario.id,
    groupId: groupIdFor(scenario),
  }));
  const v2Authorization = createPostSdkV2Authorization({
    plan,
    authorization,
    compiled,
    selections,
  });
  const budget = createCallBudget({
    budgetId: "budget.post-sdk.rich-consumed-sdk",
    authorization,
  });
  const binding = createPostSdkRunBindingV2({
    plan,
    authorization,
    budget,
    compiled,
    v2Authorization,
    cases: plan.orderedCases.map((authority, index) => ({
      authority,
      groupId: selections[index]!.groupId,
      deploymentId: authority.scenario.route.deploymentId,
      operationId: authority.scenario.route.operationId,
    })),
  });
  return {
    binding,
    scenarios,
    deployments: new Map(
      compiled.deployments.map((deployment) => [
        deployment.deploymentId,
        deployment,
      ]),
    ),
  };
}

function responseStream(frames: readonly Record<string, unknown>[]): Response {
  return new Response(
    [
      ...frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`),
      "data: [DONE]\n\n",
    ].join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function responseReply(
  model: string,
  call: number,
  stream: boolean,
  tools: boolean,
  encrypted = "encrypted-state",
  fixture?: {
    readonly terminalOutput?: readonly Record<string, unknown>[];
    readonly doneOutput?: readonly Record<string, unknown>[];
    readonly doneFrames?: readonly { readonly outputIndex: number; readonly item: Record<string, unknown> }[];
    readonly usage?: Record<string, number>;
  },
): Response {
  const reasoning = {
    type: "reasoning",
    id: "rs-1",
    status: "completed",
    content: [],
    summary: [{ type: "summary_text", text: "reasoned" }],
    encrypted_content: encrypted,
  };
  const message = {
    type: "message",
    id: "msg-1",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "alpha", annotations: [] }],
  };
  const functionCall = {
    type: "function_call",
    id: "fc-1",
    call_id: "call_weather",
    name: "get_weather",
    arguments: '{"city":"Paris"}',
    status: "completed",
  };
  const response = {
    id: `resp-${call}`,
    object: "response",
    created_at: 1,
    model,
    status: "completed",
    output: fixture?.terminalOutput ??
      (tools ? [reasoning, functionCall] : [reasoning, message]),
    usage: fixture?.usage ?? { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
  };
  if (!stream) return Response.json(response);
  if (tools) {
    const done = fixture?.doneFrames ?? (fixture?.doneOutput ?? response.output).map((item, outputIndex) => ({ outputIndex, item }));
    return responseStream([
      {
        type: "response.created",
        sequence_number: 0,
        response: { ...response, status: "in_progress", output: [] },
      },
      ...done.flatMap(({ item, outputIndex }, index) => [
        { type: "response.output_item.added", sequence_number: index * 3 + 1, output_index: outputIndex, item: { ...item, status: "in_progress" } },
        ...(item.type === "function_call" ? [(() => { const functionItem = item as { readonly id: string; readonly name: string; readonly arguments: string }; return { type: "response.function_call_arguments.done", sequence_number: index * 3 + 2, output_index: outputIndex, item_id: functionItem.id, name: functionItem.name, arguments: functionItem.arguments }; })()] : []),
        { type: "response.output_item.done", sequence_number: index * 3 + 3, output_index: outputIndex, item },
      ]),
      { type: "response.completed", sequence_number: done.length * 3 + 1, response },
    ]);
  }
  if (fixture) {
    const done = fixture.doneFrames ??
      (fixture.doneOutput ?? response.output).map((item, outputIndex) => ({
        outputIndex,
        item,
      }));
    let sequenceNumber = 1;
    return responseStream([
      {
        type: "response.created",
        sequence_number: 0,
        response: { ...response, status: "in_progress", output: [] },
      },
      ...done.flatMap(({ item, outputIndex }) => {
        const frames: Record<string, unknown>[] = [];
        if (item.type === "message") {
          const message = item as {
            readonly id: string;
            readonly content: readonly { readonly type: string; readonly text?: string }[];
          };
          const text = message.content.find((part) => part.type === "output_text")?.text;
          if (text !== undefined)
            frames.push({
              type: "response.output_text.delta",
              sequence_number: sequenceNumber++,
              output_index: outputIndex,
              item_id: message.id,
              content_index: 0,
              delta: text,
              logprobs: [],
            });
        }
        frames.push({
          type: "response.output_item.done",
          sequence_number: sequenceNumber++,
          output_index: outputIndex,
          item,
        });
        return frames;
      }),
      { type: "response.completed", sequence_number: sequenceNumber, response },
    ]);
  }
  return responseStream([
    {
      type: "response.created",
      sequence_number: 0,
      response: { ...response, status: "in_progress", output: [] },
    },
    {
      type: "response.output_item.done",
      sequence_number: 1,
      output_index: 0,
      item: reasoning,
    },
    {
      type: "response.output_text.delta",
      sequence_number: 2,
      output_index: 1,
      item_id: "msg-1",
      content_index: 0,
      delta: "alpha",
      logprobs: [],
    },
    {
      type: "response.output_item.done",
      sequence_number: 3,
      output_index: 1,
      item: message,
    },
    { type: "response.completed", sequence_number: 4, response },
  ]);
}

// The Chat Group is translated onto Responses: the upstream answers in Responses.
function translatedChatReply(model: string, call: number, stream: boolean, tools: boolean): Response {
  const message = {
    type: "message",
    id: "msg-1",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "alpha", annotations: [] }],
  };
  const functionCall = {
    type: "function_call",
    id: "fc-1",
    call_id: "call_weather",
    name: "get_weather",
    arguments: '{"city":"Paris"}',
    status: "completed",
  };
  const response = {
    id: `resp-${call}`,
    object: "response",
    created_at: 1,
    model,
    status: "completed",
    output: [tools && call === 1 ? functionCall : message],
    usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
  };
  if (!stream) return Response.json(response);
  const part = { type: "output_text", text: "", annotations: [] };
  return responseStream([
    { type: "response.created", sequence_number: 0, response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_item.added", sequence_number: 1, output_index: 0, item: { ...message, status: "in_progress", content: [] } },
    { type: "response.content_part.added", sequence_number: 2, output_index: 0, item_id: message.id, content_index: 0, part },
    { type: "response.output_text.delta", sequence_number: 3, output_index: 0, item_id: message.id, content_index: 0, delta: "alpha", logprobs: [] },
    { type: "response.output_text.done", sequence_number: 4, output_index: 0, item_id: message.id, content_index: 0, text: "alpha", logprobs: [] },
    { type: "response.content_part.done", sequence_number: 5, output_index: 0, item_id: message.id, content_index: 0, part: message.content[0] },
    { type: "response.output_item.done", sequence_number: 6, output_index: 0, item: message },
    { type: "response.completed", sequence_number: 7, response },
  ]);
}

function anthropicReply(
  model: string,
  call: number,
  tools: boolean,
  thinking = false,
): Response {
  return Response.json({
    id: `msg-${call}`,
    type: "message",
    role: "assistant",
    model,
    content:
      tools && call === 1
        ? [
            {
              type: "thinking",
              thinking: "reasoned",
              signature: "anthropic-signature",
            },
            {
              type: "tool_use",
              id: "toolu_weather",
              name: "get_weather",
              input: { city: "Paris" },
            },
          ]
        : thinking
          ? [
              {
                type: "thinking",
                thinking: "reasoned",
                signature: "anthropic-signature",
              },
              { type: "text", text: "alpha" },
            ]
          : [{ type: "text", text: "alpha" }],
    stop_reason: tools && call === 1 ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 2, output_tokens: 1 },
  });
}

function anthropicStream(model: string): Response {
  return new Response(
    [
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg-stream", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 2, output_tokens: 0 } } })}\n\n`,
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"alpha"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function googleReply(
  model: string,
  call: number,
  tools: boolean,
  reasoning: boolean,
  stream: boolean,
): Response {
  const parts =
    tools && call === 1
      ? [
          { text: "reasoned", thought: true, thoughtSignature: "google-reasoning-signature" },
          { text: "Checking the weather.", thoughtSignature: "google-text-signature" },
          {
            functionCall: { name: "get_weather", args: { city: "Paris" } },
            thoughtSignature: "google-signature",
          },
        ]
      : [
          ...(reasoning
            ? [
                {
                  text: "reasoned",
                  thought: true,
                  thoughtSignature: "google-reasoning-signature",
                },
              ]
            : []),
          { text: "alpha" },
        ];
  const body = {
    responseId: `google-${call}`,
    modelVersion: model,
    candidates: [
      { index: 0, content: { role: "model", parts }, finishReason: "STOP" },
    ],
    usageMetadata: {
      promptTokenCount: 2,
      candidatesTokenCount: 1,
      thoughtsTokenCount: reasoning ? 1 : 0,
      totalTokenCount: reasoning ? 4 : 3,
    },
  };
  return stream
    ? new Response(`data: ${JSON.stringify(body)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      })
    : Response.json(body);
}

function fakeNativeResponse(input: {
  readonly scenario: (typeof POST_SDK_RICH_SCENARIOS_V2)[number];
  readonly deployment: (typeof compiled.deployments)[number];
  readonly state: ConsumedSdkRichStateV2;
  readonly encrypted?: string;
  readonly bootstrapResponseFixture?: Parameters<typeof responseReply>[5];
  readonly responseFixture?: Parameters<typeof responseReply>[5];
  readonly anthropicFixture?: () => Response;
}): Response {
  const { scenario, deployment, state } = input;
  const call =
    scenario.kind === "function-encrypted-state-three-turn-tool-roundtrip-low"
      ? state.firstResponsesOutput === undefined
        ? 1
        : state.secondResponsesOutput === undefined
          ? 2
          : 3
      : state.firstResponsesOutput === undefined &&
          state.first === undefined &&
          state.adaptiveOutput === undefined
        ? 1
        : 2;
  if (isResponses(scenario))
    return responseReply(
      deployment.upstreamModelId,
      call,
      scenario.kind.includes("stream") ||
        scenario.kind.includes("function-encrypted-state"),
      scenario.kind.includes("function-encrypted-state") && (scenario.kind === "function-encrypted-state-three-turn-tool-roundtrip-low" ? call === 2 : call === 1),
      input.encrypted,
      scenario.kind === "function-encrypted-state-three-turn-tool-roundtrip-low"
        ? call === 1
          ? input.bootstrapResponseFixture
          : call === 2
            ? input.responseFixture
            : undefined
        : call === 1
          ? input.responseFixture
          : undefined,
    );
  if (scenario.cellId.startsWith("google-"))
    return googleReply(
      deployment.upstreamModelId,
      call,
      isTool(scenario),
      scenario.kind.includes("reasoning"),
      scenario.cellId === "google-generate-content-streamed",
    );
  if (scenario.cellId.startsWith("openai-chat"))
    return translatedChatReply(
      deployment.upstreamModelId,
      call,
      scenario.cellId === "openai-chat-streamed",
      isTool(scenario),
    );
  if (
    scenario.cellId === "anthropic-messages-streamed" &&
    (scenario.kind === "stream-text-terminal" ||
      (scenario.kind === "adaptive-signed-tool-continuation" &&
        state.adaptiveOutput !== undefined))
  )
    return anthropicStream(deployment.upstreamModelId);
  if (scenario.kind === "adaptive-reasoning-state" && input.anthropicFixture !== undefined)
    return input.anthropicFixture();
  if (scenario.kind === "adaptive-reasoning-state")
    return Response.json({
      id: `msg-${call}`,
      type: "message",
      role: "assistant",
      model: deployment.upstreamModelId,
      content: [
        { type: "thinking", thinking: "", signature: "anthropic-signature" },
        { type: "text", text: "1199, no" },
      ],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 1 },
    });
  return anthropicReply(deployment.upstreamModelId, call, isTool(scenario));
}

function caseBinding(
  fixture: Awaited<ReturnType<typeof cohortBinding>>,
  index: number,
  encrypted?: string,
  responseFixture?: Parameters<typeof responseReply>[5],
  onNativeRequest?: (request: Request) => void | Promise<void>,
  thirdResponseFixture?: () => Response,
  bootstrapResponseFixture?: Parameters<typeof responseReply>[5],
  anthropicFixture?: () => Response,
  events?: string[],
  nativeReply?: (input: {
    readonly scenario: (typeof POST_SDK_RICH_SCENARIOS_V2)[number];
    readonly deployment: (typeof compiled.deployments)[number];
    readonly state: ConsumedSdkRichStateV2;
  }) => Response | undefined,
) {
  const authority = fixture.binding.cases[index]!;
  const scenario = fixture.scenarios[index]!;
  const deployment = fixture.deployments.get(authority.deploymentId)!;
  const state: ConsumedSdkRichStateV2 = {};
  const binding = Object.freeze({
    caseId: scenario.id,
    implementationId:
      authority.authority.scenario.route.trustedImplementationId,
    revision: authority.authority.executorContractRevision,
    implementationClosureDigest:
      authority.authority.implementationClosureDigest,
    compiledConfigurationDigest: compiled.contentDigest,
    compiledConfigurationRevision: compiled.revision,
    groupId: authority.groupId,
    groupAuthorityDigest: authority.groupAuthorityDigest!,
  });
  const ports = createConsumedSdkRichCasePortsV2({
    compiled,
    caseBinding: authority,
    binding,
    execution: createConsumedSdkRichExecutionV2({
      compiled,
      deployment,
      operationId: authority.operationId,
      scenario,
      state,
      ...(events === undefined
        ? {}
        : {
            resolveCredential: (_resolvedDeployment, reservation) => {
              events.push(`credential:${reservation.callId}`);
              return "post-sdk-synthetic-key";
            },
          }),
    }),
    rawFetch: async () => {
      events?.push("fetch");
      const reply = nativeReply?.({ scenario, deployment, state });
      if (reply !== undefined) return reply;
      return scenario.kind === "function-encrypted-state-three-turn-tool-roundtrip-low" &&
        state.secondResponsesOutput !== undefined &&
        thirdResponseFixture !== undefined
        ? thirdResponseFixture()
        : fakeNativeResponse({
            scenario,
            deployment,
            state,
            ...(encrypted === undefined ? {} : { encrypted }),
            ...(bootstrapResponseFixture === undefined
              ? {}
              : { bootstrapResponseFixture }),
            ...(responseFixture === undefined ? {} : { responseFixture }),
            ...(anthropicFixture === undefined ? {} : { anthropicFixture }),
          });
    },
    assertNativeRequest: async (request) => {
      await assertConsumedSdkRichNativeRequestV2({
        scenario,
        deployment,
        state,
        request,
      });
      await onNativeRequest?.(request);
    },
  });
  return { scenario, binding, ports, state };
}

async function encryptedFixtureFailure(
  responseFixture: Parameters<typeof responseReply>[5],
  expectFailure = true,
  onNativeRequest?: (request: Request) => void | Promise<void>,
  thirdResponseFixture?: () => Response,
  bootstrapResponseFixture?: Parameters<typeof responseReply>[5],
): Promise<void> {
  const scenario = POST_SDK_RICH_SCENARIOS_V2.find((candidate) => candidate.kind.includes("function-encrypted-state"))!;
  const fixture = await cohortBinding(scenario);
  const cases = [caseBinding(fixture, 0, undefined, responseFixture, onNativeRequest, thirdResponseFixture, bootstrapResponseFixture)];
  const controller = createRunControllerV2({ binding: fixture.binding, prerequisites: cases.map((item) => createPrerequisitePortV2({ binding: item.binding, acquire: () => true })), transport: cases.map((item) => item.ports.transport), executors: cases.map((item) => item.ports.executor) });
  const run = (callNumber: number) => controller.run({ caseId: scenario.id, callNumber, validateRequest: () => undefined, signal: new AbortController().signal, timeoutMs: 5_000 });
  if (expectFailure) {
    assert.equal(await run(1), "continue");
    await assert.rejects(run(2), /executor-rejected/u);
  } else {
    assert.equal(await run(1), "continue");
    assert.equal(await run(2), "continue");
    assert.equal(await run(3), "passed");
  }
}

test(
  "complete rich cohort uses one ordered authorization and 19 controller-counted final fetches",
  async () => {
    const fixture = await cohortBinding();
    const captured: { caseId: string; url: string; body: unknown }[] = [];
    const cases = fixture.binding.cases.map((_, index) =>
      caseBinding(fixture, index, undefined, undefined, async request => {
        const scenario = POST_SDK_RICH_SCENARIOS_V2[index]!;
        const native = await request.clone().json() as Record<string, unknown>;
        const key = scenario.cellId.startsWith('google-') ? 'generationConfig' : scenario.cellId.startsWith('anthropic') ? 'max_tokens' : 'max_output_tokens';
        const limit = key === 'generationConfig' ? (native[key] as Record<string, unknown>).maxOutputTokens : native[key];
        assert.ok(typeof limit === 'number' && Number.isInteger(limit) && limit > 0 && limit <= 4096);
        captured.push({ caseId: scenario.id, url: request.url, body: native });
        for (const invalid of [undefined, 0, 4097, 1.5, '4096']) {
          const changed = structuredClone(native);
          const holder = key === 'generationConfig' ? changed[key] as Record<string, unknown> : changed;
          const field = key === 'generationConfig' ? 'maxOutputTokens' : key;
          if (invalid === undefined) delete holder[field]; else holder[field] = invalid;
          await assert.rejects(assertConsumedSdkRichNativeRequestV2({ scenario, deployment: fixture.deployments.get(fixture.binding.cases[index]!.deploymentId)!, state: cases[index]!.state, request: new Request(request.url, { method: 'POST', body: JSON.stringify(changed) }) }));
        }
      }),
    );
    const controller = createRunControllerV2({
      binding: fixture.binding,
      prerequisites: cases.map((item) =>
        createPrerequisitePortV2({
          binding: item.binding,
          acquire: () => true,
        }),
      ),
      transport: cases.map((item) => item.ports.transport),
      executors: cases.map((item) => item.ports.executor),
    });
    for (const scenario of POST_SDK_RICH_SCENARIOS_V2)
      for (let call = 1; call <= scenario.minCalls; call += 1)
        try {
          await controller.run({
            caseId: scenario.id,
            callNumber: call,
            validateRequest: () => undefined,
            signal: new AbortController().signal,
            timeoutMs: 5_000,
          });
        } catch (error) {
          throw new Error(`${scenario.id} call ${call}: ${String(error)}`);
        }
    controller.finalize();
    const evidence = createFinalEvidenceV2(controller);
    assert.deepEqual(
      [evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls],
      [19, 19, 19],
    );
    assert.equal(evidence.orderedCases.length, 14);
    assert.equal(captured.length, 19);
    assert.deepEqual(new Set(captured.map(item => item.caseId)), new Set(POST_SDK_RICH_SCENARIOS_V2.map(item => item.id)));
  },
);

test(
  "current rich executors resolve one credential immediately before each final native fetch",
  async () => {
    const fixture = await cohortBinding();
    const events: string[] = [];
    const cases = fixture.binding.cases.map((_, index) =>
      caseBinding(
        fixture,
        index,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        events,
      ),
    );
    const controller = createRunControllerV2({
      binding: fixture.binding,
      prerequisites: cases.map((item) =>
        createPrerequisitePortV2({ binding: item.binding, acquire: () => true }),
      ),
      transport: cases.map((item) => item.ports.transport),
      executors: cases.map((item) => item.ports.executor),
    });
    for (const scenario of POST_SDK_RICH_SCENARIOS_V2)
      for (let call = 1; call <= scenario.minCalls; call += 1)
        await controller.run({
          caseId: scenario.id,
          callNumber: call,
          validateRequest: () => undefined,
          signal: new AbortController().signal,
          timeoutMs: 5_000,
        });
    controller.finalize();
    const evidence = createFinalEvidenceV2(controller);
    assert.deepEqual(
      [evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls],
      [19, 19, 19],
    );
    assert.equal(events.length, 38);
    for (let index = 0; index < events.length; index += 2) {
      assert.match(events[index]!, /^credential:call\./u);
      assert.equal(events[index + 1], "fetch");
    }
  },
);

test("Google continuation oracle retains signed reasoning, signed text and tools in exact order", async () => {
  const scenario = POST_SDK_RICH_SCENARIOS_V2.find((item) => item.id === "google-signed-function-continuation-reasoning")!;
  const deployment = compiled.deployments.find((item) => item.deploymentId === "google-generate-content--gemini-3.5-flash-lite--default")!;
  const signature = (value: string) => [{ type: "google.thought_signature", signature: value, encoding: "base64" }] as const;
  const toolCalls = [{ id: "call_0", name: "get_weather", arguments: { city: "Paris" }, signature: "tool-signature" }];
  const state: ConsumedSdkRichStateV2 = { first: {
    id: "synthetic", provider: "google", model: deployment.upstreamModelId,
    text: "Checking.", reasoning: "", reasoningSignature: "reasoning-signature", toolCalls,
    finishReason: "tool_calls", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    assistant: {
      role: "assistant", content: "Checking.", reasoning: "", reasoningSignature: "reasoning-signature", toolCalls,
      replay: { schemaVersion: 1, assistantMessageId: "assistant", items: [
        { type: "reasoning", id: "reasoning", assistantMessageId: "assistant", status: "completed", content: [{ type: "reasoning_text", text: "", providerState: signature("reasoning-signature") }], summary: [] },
        { type: "message", id: "text", assistantMessageId: "assistant", status: "completed", role: "assistant", content: [{ type: "output_text", text: "Checking.", annotations: [], providerState: signature("text-signature") }] },
        { type: "function_call", id: "call_0", assistantMessageId: "assistant", status: "completed", callId: "call_0", callIdSource: "router", name: "get_weather", arguments: '{"city":"Paris"}', providerState: signature("tool-signature") },
      ] },
    },
  } };
  const parts = [
    { text: "", thought: true, thoughtSignature: "reasoning-signature" },
    { text: "Checking.", thoughtSignature: "text-signature" },
    { functionCall: { name: "get_weather", args: { city: "Paris" } }, thoughtSignature: "tool-signature" },
  ];
  const body = (replayParts: readonly unknown[]) => ({
    contents: [
      { role: "user", parts: [{ text: "Weather in Paris?" }] },
      { role: "model", parts: replayParts },
      { role: "user", parts: [{ functionResponse: { name: "get_weather", response: { result: '{"tempC":22}' } } }] },
    ],
    generationConfig: { maxOutputTokens: 4096, thinkingConfig: { thinkingBudget: 256, includeThoughts: true } },
    toolConfig: { functionCallingConfig: { mode: "AUTO" } },
  });
  const check = (value: unknown, captured = state) => assertConsumedSdkRichNativeRequestV2({ scenario, deployment, state: captured, request: new Request("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent?alt=sse", { method: "POST", body: JSON.stringify(value) }) });
  await assert.doesNotReject(check(body(parts)));
  for (const corrupted of [
    parts.slice(1),
    [parts[1], parts[0], parts[2]],
    [parts[0], { ...parts[1], text: "Changed." }, parts[2]],
    [parts[0], { ...parts[1], thoughtSignature: "wrong" }, parts[2]],
    [parts[0], { text: "Checking." }, parts[2]],
    [parts[0], parts[1], { ...parts[2], thoughtSignature: "wrong" }],
  ]) await assert.rejects(check(body(corrupted)));
  await assert.rejects(check(body(parts), { first: { ...state.first!, assistant: null } }));
});

test("adaptive signed replay rejects altered captured bytes, order, and tool-result association", async () => {
  const scenario = POST_SDK_RICH_SCENARIOS_V2.find((item) => item.kind === "adaptive-signed-tool-continuation")!;
  const deployment = compiled.deployments.find((item) => item.deploymentId === "anthropic-messages--claude-sonnet-5--default")!;
  const reasoning = { type: "reasoning", id: "reasoning", assistantMessageId: "assistant", status: "completed", content: [{ type: "reasoning_text", text: "" }], summary: [], providerState: [{ type: "anthropic.thinking", signature: "sig" }] } as OutputItem;
  const call = { type: "function_call", id: "call", assistantMessageId: "assistant", status: "completed", callId: "toolu_weather", callIdSource: "provider", name: "get_weather", arguments: '{"city":"Paris"}' } as OutputItem;
  const state: ConsumedSdkRichStateV2 = { adaptiveOutput: [reasoning, call], adaptiveCallId: "toolu_weather" };
  const base = { model: deployment.upstreamModelId, max_tokens: 4096, stream: true, thinking: { type: "adaptive" }, output_config: { effort: "high" }, messages: [{ role: "user", content: [{ type: "text", text: "Weather in Paris?" }] }, { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "sig" }, { type: "tool_use", id: "toolu_weather", name: "get_weather", input: { city: "Paris" } }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_weather", content: '{"tempC":22}' }] }] };
  const check = (body: unknown) => assertConsumedSdkRichNativeRequestV2({ scenario, deployment, state, request: new Request("https://api.anthropic.com/v1/messages", { method: "POST", body: JSON.stringify(body) }) });
  await assert.doesNotReject(check(base));
  const initial = { ...base, stream: false, messages: [base.messages[0]] };
  const initialCheck = (body: unknown) => assertConsumedSdkRichNativeRequestV2({ scenario, deployment, state: {}, request: new Request("https://api.anthropic.com/v1/messages", { method: "POST", body: JSON.stringify(body) }) });
  await assert.doesNotReject(initialCheck(initial));
  await assert.rejects(initialCheck({ ...initial, messages: [{ role: "user", content: [{ type: "text", text: "Altered context" }] }] }));
  await assert.rejects(initialCheck({ ...initial, tool_choice: { type: "any" } }));
  await assert.rejects(check({ ...base, messages: [{ role: "user", content: [{ type: "text", text: "Altered context" }] }, ...base.messages.slice(1)] }));
  for (const body of [
    { ...base, messages: [base.messages[0], { ...base.messages[1], content: [{ type: "thinking", thinking: "changed", signature: "sig" }, base.messages[1]!.content[1]] }, base.messages[2]] },
    { ...base, messages: [base.messages[0], { ...base.messages[1], content: [{ type: "thinking", thinking: "", signature: "changed" }, base.messages[1]!.content[1]] }, base.messages[2]] },
    { ...base, messages: [base.messages[0], { ...base.messages[1], content: [base.messages[1]!.content[1], base.messages[1]!.content[0]] }, base.messages[2]] },
    { ...base, messages: [base.messages[0], base.messages[1], { role: "user", content: [{ type: "tool_result", tool_use_id: "wrong", content: '{"tempC":22}' }] }] },
  ]) await assert.rejects(check(body));
  const redacted = { type: "reasoning", id: "redacted", assistantMessageId: "assistant", status: "completed", content: [], summary: [], providerState: [{ type: "anthropic.redacted_thinking", data: "opaque-redacted" }] } as OutputItem;
  const mixedState: ConsumedSdkRichStateV2 = { adaptiveOutput: [reasoning, redacted, call], adaptiveCallId: "toolu_weather" };
  const mixed = { ...base, messages: [base.messages[0], { ...base.messages[1], content: [base.messages[1]!.content[0], { type: "redacted_thinking", data: "opaque-redacted" }, base.messages[1]!.content[1]] }, base.messages[2]] };
  const mixedCheck = (body: unknown) => assertConsumedSdkRichNativeRequestV2({ scenario, deployment, state: mixedState, request: new Request("https://api.anthropic.com/v1/messages", { method: "POST", body: JSON.stringify(body) }) });
  await assert.doesNotReject(mixedCheck(mixed));
  await assert.rejects(mixedCheck({ ...mixed, messages: [mixed.messages[0], { ...mixed.messages[1], content: [mixed.messages[1]!.content[1], mixed.messages[1]!.content[0], mixed.messages[1]!.content[2]] }, mixed.messages[2]] }));
});

test(
  "missing encrypted continuation state fails after a controller-counted final fetch",
  async () => {
    const scenario = POST_SDK_RICH_SCENARIOS_V2.find((candidate) => candidate.kind.includes("function-encrypted-state"))!;
    const fixture = await cohortBinding(scenario);
    const cases = fixture.binding.cases.map((_, current) =>
      caseBinding(fixture, current, ""),
    );
    const controller = createRunControllerV2({
      binding: fixture.binding,
      prerequisites: cases.map((item) =>
        createPrerequisitePortV2({
          binding: item.binding,
          acquire: () => true,
        }),
      ),
      transport: cases.map((item) => item.ports.transport),
      executors: cases.map((item) => item.ports.executor),
    });
    await assert.rejects(
      controller.run({
        caseId: scenario.id,
        callNumber: 1,
        validateRequest: () => undefined,
        signal: new AbortController().signal,
        timeoutMs: 5_000,
      }),
      /executor-rejected/u,
    );
    controller.finalize();
    const evidence = createFinalEvidenceV2(controller);
    assert.deepEqual(
      [evidence.reservedCalls, evidence.attemptedCalls, evidence.settledCalls],
      [1, 1, 1],
    );
  },
);

test("encrypted Responses fixture rejects incoherent or ambiguous terminal output", async () => {
  const reasoning = { type: "reasoning", id: "rs-x", status: "completed", content: [], summary: [], encrypted_content: "sealed" };
  const functionCall = { type: "function_call", id: "fc-x", call_id: "call-x", name: "get_weather", arguments: "{}", status: "completed" };
  await encryptedFixtureFailure({ terminalOutput: [reasoning, functionCall], doneOutput: [] });
  await encryptedFixtureFailure({ terminalOutput: [], doneOutput: [reasoning, functionCall] });
  await encryptedFixtureFailure({ terminalOutput: [reasoning, functionCall], doneFrames: [{ outputIndex: 0, item: reasoning }, { outputIndex: 0, item: functionCall }] });
  await encryptedFixtureFailure({ terminalOutput: [reasoning, functionCall], doneFrames: [{ outputIndex: 0, item: reasoning }, { outputIndex: 2, item: functionCall }] });
  await encryptedFixtureFailure({ terminalOutput: [reasoning, functionCall], doneFrames: [{ outputIndex: 0, item: reasoning }, { outputIndex: 1, item: functionCall }, { outputIndex: 2, item: functionCall }] });
  await encryptedFixtureFailure({ terminalOutput: [reasoning, functionCall, { ...functionCall, id: "fc-y", call_id: "call-y" }], doneOutput: [reasoning, functionCall, { ...functionCall, id: "fc-y", call_id: "call-y" }] });
});

test("opaque stream coherence rejects terminal-side state and nonreasoning exceptions", () => {
  const reasoning = {
    type: "reasoning",
    id: "rs-direct",
    status: "completed",
    content: [],
    summary: [],
    encryptedContent: "done-cipher",
  } as unknown as OutputItem;
  const terminal = {
    ...reasoning,
    encryptedContent: "terminal-cipher",
  } as unknown as OutputItem;
  assert.doesNotThrow(() =>
    assertResponsesStreamOutputCoherence([reasoning], [terminal], true, "direct"),
  );
  assert.deepEqual(terminal, {
    ...reasoning,
    encryptedContent: "terminal-cipher",
  });
  const noStateReasoning = {
    ...reasoning,
    encryptedContent: undefined,
  } as unknown as OutputItem;
  assert.doesNotThrow(() =>
    assertResponsesStreamOutputCoherence(
      [noStateReasoning],
      [noStateReasoning],
      false,
      "direct",
    ),
  );
  assert.throws(() =>
    assertResponsesStreamOutputCoherence(
      [noStateReasoning],
      [terminal],
      false,
      "direct",
    ),
  );
  for (const encryptedContent of [undefined, "", null, 7])
    assert.throws(() =>
      assertResponsesStreamOutputCoherence(
        [reasoning],
        [{ ...terminal, encryptedContent } as unknown as OutputItem],
        true,
        "direct",
      ),
    );
  assert.throws(() =>
    assertResponsesStreamOutputCoherence(
      [{ type: "message", id: "msg-direct", role: "assistant", status: "completed", content: [], encryptedContent: "done-cipher" } as unknown as OutputItem],
      [{ type: "message", id: "msg-direct", role: "assistant", status: "completed", content: [], encryptedContent: "terminal-cipher" } as unknown as OutputItem],
      false,
      "direct",
    ),
  );
  assert.throws(() =>
    assertResponsesStreamOutputCoherence(
      [reasoning],
      [{ ...terminal, extraField: true } as unknown as OutputItem],
      true,
      "direct",
    ),
  );
});

test("encrypted Responses fixture preserves full interleaved terminal replay wire", async () => {
  const annotations = [
    { type: "url_citation", url: "https://example.invalid", title: "Example", start_index: 0, end_index: 4 },
    { type: "file_citation", file_id: "file-a", filename: "a.txt", index: 1 },
    { type: "provider_annotation", nested_key: { camel_case_value: "preserved" } },
  ];
  const reasoningA = { type: "reasoning", id: "rs-a", status: "completed", content: [{ type: "reasoning_text", text: "tool plan" }], summary: [{ type: "summary_text", text: "brief" }], encrypted_content: "sealed-a" };
  const reasoningB = { type: "reasoning", id: "rs-b", status: "completed", content: [], summary: [], encrypted_content: "sealed-b" };
  const messageContent = [
    { type: "output_text", text: "note", annotations },
    { type: "reasoning_text", text: "visible thought" },
    { type: "refusal", refusal: "not used" },
    { type: "output_audio", id: "audio-a", data: "AA==", transcript: "note", expires_at: 1 },
  ];
  const message = { type: "message", id: "msg-a", role: "assistant", status: "completed", phase: "final_answer", content: messageContent };
  const functionCall = { type: "function_call", id: "fc-a", call_id: "call-a", name: "get_weather", arguments: '{"city":"Paris"}', status: "completed" };
  const bootstrapReasoning = { type: "reasoning", id: "rs-bootstrap", status: "completed", content: [{ type: "reasoning_text", text: "bootstrap plan" }], summary: [{ type: "summary_text", text: "bootstrap summary" }], encrypted_content: "bootstrap-terminal" };
  const bootstrapMessage = { type: "message", id: "msg-bootstrap", role: "assistant", status: "completed", phase: "final_answer", content: [{ type: "output_text", text: "alpha", annotations }] };
  const bootstrapOutput = [
    { type: "message", role: "user", content: "Weather in Paris?" },
    { type: "reasoning", id: "rs-bootstrap", summary: [{ type: "summary_text", text: "bootstrap summary" }], content: [{ type: "reasoning_text", text: "bootstrap plan" }], encrypted_content: "bootstrap-terminal" },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "alpha", annotations }],
      id: "msg-bootstrap",
      status: "completed",
      phase: "final_answer",
    },
  ];
  const expectedStageTwoInput = [
    ...bootstrapOutput,
    { type: "message", role: "user", content: "Use get_weather to check the weather in Paris now." },
  ];
  const expectedStageThreeInput = [
    ...expectedStageTwoInput,
    { type: "reasoning", id: "rs-a", summary: [{ type: "summary_text", text: "brief" }], content: [{ type: "reasoning_text", text: "tool plan" }], encrypted_content: "sealed-a" },
    {
      type: "message",
      role: "assistant",
      content: messageContent,
      id: "msg-a",
      status: "completed",
      phase: "final_answer",
    },
    { type: "reasoning", id: "rs-b", summary: [], encrypted_content: "sealed-b" },
    { type: "function_call", id: "fc-a", call_id: "call-a", name: "get_weather", arguments: '{"city":"Paris"}' },
    { type: "function_call_output", call_id: "call-a", output: '{"tempC":22}' },
  ];
  const bootstrapFixture = { terminalOutput: [bootstrapReasoning, bootstrapMessage], doneFrames: [{ outputIndex: 1, item: bootstrapMessage }, { outputIndex: 0, item: { ...bootstrapReasoning, encrypted_content: "bootstrap-done" } }] };
  const fixture = { terminalOutput: [reasoningA, message, reasoningB, functionCall], doneFrames: [{ outputIndex: 3, item: functionCall }, { outputIndex: 1, item: message }, { outputIndex: 0, item: { ...reasoningA, encrypted_content: "done-a" } }, { outputIndex: 2, item: { ...reasoningB, encrypted_content: "done-b" } }] };
  const requests: Record<string, unknown>[] = [];
  await encryptedFixtureFailure(fixture, false, async (request) => {
    requests.push(JSON.parse(await request.clone().text()) as Record<string, unknown>);
  }, undefined, bootstrapFixture);
  assert.equal(requests.length, 3);
  assert.equal(requests[0]?.tools, undefined);
  assert.deepEqual(requests[1]?.tool_choice, { type: "function", name: "get_weather" });
  assert.deepEqual(requests[1]?.input, expectedStageTwoInput);
  assert.equal(requests[2]?.tool_choice, "auto");
  assert.deepEqual(requests[2]?.input, expectedStageThreeInput);

  const rejectTamperedStageThreeWire = async (request: Request) => {
    const native = JSON.parse(await request.clone().text()) as Record<string, unknown>;
    if (native.tool_choice === "auto")
      assert.deepEqual(native.input, expectedStageThreeInput);
  };

  for (const tampered of [
    { terminalOutput: [reasoningA, message, { ...reasoningB, encrypted_content: "tampered" }, functionCall], doneFrames: [{ outputIndex: 3, item: functionCall }, { outputIndex: 1, item: message }, { outputIndex: 0, item: reasoningA }, { outputIndex: 2, item: { ...reasoningB, encrypted_content: "tampered" } }] },
    { terminalOutput: [reasoningA, { ...message, content: [{ type: "output_text", text: "tampered", annotations: [] }] }, reasoningB, functionCall], doneFrames: [{ outputIndex: 3, item: functionCall }, { outputIndex: 1, item: { ...message, content: [{ type: "output_text", text: "tampered", annotations: [] }] } }, { outputIndex: 0, item: reasoningA }, { outputIndex: 2, item: reasoningB }] },
    { terminalOutput: [reasoningA, { ...message, phase: "commentary" }, reasoningB, functionCall], doneFrames: [{ outputIndex: 3, item: functionCall }, { outputIndex: 1, item: { ...message, phase: "commentary" } }, { outputIndex: 0, item: reasoningA }, { outputIndex: 2, item: reasoningB }] },
    { terminalOutput: [{ ...reasoningA, content: [{ type: "reasoning_text", text: "tampered plan" }] }, message, reasoningB, functionCall], doneFrames: [{ outputIndex: 3, item: functionCall }, { outputIndex: 1, item: message }, { outputIndex: 0, item: { ...reasoningA, content: [{ type: "reasoning_text", text: "tampered plan" }] } }, { outputIndex: 2, item: reasoningB }] },
    { terminalOutput: [reasoningA, { ...message, content: [{ type: "output_text", text: "note", annotations }, { type: "reasoning_text", text: "tampered visible thought" }, { type: "refusal", refusal: "not used" }, { type: "output_audio", id: "audio-a", data: "AA==", transcript: "note", expires_at: 1 }] }, reasoningB, functionCall], doneFrames: [{ outputIndex: 3, item: functionCall }, { outputIndex: 1, item: { ...message, content: [{ type: "output_text", text: "note", annotations }, { type: "reasoning_text", text: "tampered visible thought" }, { type: "refusal", refusal: "not used" }, { type: "output_audio", id: "audio-a", data: "AA==", transcript: "note", expires_at: 1 }] } }, { outputIndex: 0, item: reasoningA }, { outputIndex: 2, item: reasoningB }] },
    { terminalOutput: [reasoningA, { ...message, content: [{ type: "output_text", text: "note", annotations: [{ ...annotations[0]!, end_index: 3 }] }] }, reasoningB, functionCall], doneFrames: [{ outputIndex: 3, item: functionCall }, { outputIndex: 1, item: { ...message, content: [{ type: "output_text", text: "note", annotations: [{ ...annotations[0]!, end_index: 3 }] }] } }, { outputIndex: 0, item: reasoningA }, { outputIndex: 2, item: reasoningB }] },
    { terminalOutput: [reasoningA, message, reasoningB, { ...functionCall, arguments: '{"city":"Sydney"}' }], doneFrames: [{ outputIndex: 3, item: { ...functionCall, arguments: '{"city":"Sydney"}' } }, { outputIndex: 1, item: message }, { outputIndex: 0, item: reasoningA }, { outputIndex: 2, item: reasoningB }] },
  ])
    await assert.rejects(
      encryptedFixtureFailure(tampered, false, rejectTamperedStageThreeWire, undefined, bootstrapFixture),
      /executor-rejected/u,
    );
});

test("shared adaptive initial assertions retain tool, signed content and no-tool predicates", () => {
  const reasoning: OutputItem = { type: "reasoning", id: "synthetic-reasoning", assistantMessageId: "synthetic-turn", content: [], summary: [], providerState: [{ type: "anthropic.thinking", signature: "synthetic-signature" }] };
  const toolCall: OutputItem = { type: "function_call", id: "synthetic-tool", assistantMessageId: "synthetic-turn", callId: "synthetic-call", callIdSource: "provider", name: "get_weather", arguments: "{}" };
  const message: OutputItem = { type: "message", id: "synthetic-message", assistantMessageId: "synthetic-turn", role: "assistant", content: [{ type: "output_text", text: "synthetic visible answer", annotations: [] }] };
  for (const [output, stage, succeeds] of [
    [[reasoning, toolCall], "reasoning-content", true],
    [[reasoning, message], "no-tool-visible", true],
    [[toolCall], "tool-selection", true],
    [[{ ...reasoning, assistantMessageId: undefined }, { ...toolCall, assistantMessageId: undefined }], "signed-state", false],
    [[{ ...reasoning, assistantMessageId: "wrong" }, toolCall], "signed-state", false],
    [[{ ...reasoning, providerState: [] }, toolCall], "signed-state", false],
    [[{ ...reasoning, content: [{ type: "unexpected", text: "synthetic" }] }, toolCall], "reasoning-state", false],
    [[reasoning], "no-tool-visible", false],
  ] as const) {
    const response = { usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 }, output: output as unknown as readonly OutputItem[] };
    const observations: { reachedStage: string; positiveUsage: boolean }[] = [];
    const invoke = (observe?: (observation: unknown) => void) => assertAdaptiveInitialSelectionV2(response, "synthetic", observe, ["anthropic.thinking"]);
    if (succeeds) { invoke(); invoke(observation => observations.push(observation as typeof observations[number])); }
    else { assert.throws(() => invoke()); assert.throws(() => invoke(observation => observations.push(observation as typeof observations[number]))); }
    assert.equal(observations.length, 1);
    assert.equal(observations[0]?.reachedStage, stage);
    assert.equal(observations[0]?.positiveUsage, true);
  }
});


test('Google streaming headroom retains rejection of a truncated terminal', async () => {
  const fixture = await cohortBinding();
  const scenario = POST_SDK_RICH_SCENARIOS_V2.find(s => s.id === 'google-streaming-text-terminal')!;
  const binding = fixture.binding.cases.find(c => c.authority.scenario.caseId === scenario.id)!;
  const deployment = fixture.deployments.get(binding.deploymentId)!;
  const reservation = { callId: 'call.google-terminal.fixture', globalCallNumber: 1, providerCallNumber: 1, caseId: scenario.id, providerId: 'google', callNumber: 1 };
  for (const finishReason of ['STOP', 'MAX_TOKENS']) {
    let attempts = 0;
    const signal = new AbortController().signal;
    const execution = createConsumedSdkRichExecutionV2({ compiled, deployment, operationId: binding.operationId, scenario, state: {} });
    if (execution.mode !== 'consumed-sdk') throw new Error('Google fixture requires SDK');
    const provider = execution.createProvider({ signal, reservation, fetchImpl: async (input, init) => {
      attempts++;
      const request = new Request(input, init);
      assert.equal((await request.clone().json() as { generationConfig: { maxOutputTokens: number } }).generationConfig.maxOutputTokens, 4096);
      const value = { responseId: 'fixture', modelVersion: deployment.upstreamModelId, candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'alpha' }] }, finishReason }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 18, thoughtsTokenCount: 106, totalTokenCount: 129 } };
      return new Response(`data: ${JSON.stringify(value)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    } });
    const run = execution.execute({ provider, signal, reservation, caseBinding: binding });
    if (finishReason === 'STOP') assert.equal(await run, 'passed');
    else await assert.rejects(run, /stop/);
    assert.equal(attempts, 1);
  }
});


test('Google visible reasoning permits absence but rejects dropped, changed, and truncated emitted thoughts', async () => {
  const fixture = await cohortBinding();
  const scenario = POST_SDK_RICH_SCENARIOS_V2.find(s => s.id === 'google-buffered-visible-reasoning-budget-256')!;
  const binding = fixture.binding.cases.find(c => c.authority.scenario.caseId === scenario.id)!;
  const deployment = fixture.deployments.get(binding.deploymentId)!;
  const reservation = { callId: 'call.google-visible.fixture', globalCallNumber: 1, providerCallNumber: 1, caseId: scenario.id, providerId: 'google', callNumber: 1 };
  const visibleThought = 'A visible thought summary.';
  const response = (thought: string | undefined, finishReason = 'STOP', malformedSignature = false, text = 'alpha') => Response.json({ responseId: 'visible-fixture', modelVersion: deployment.upstreamModelId, candidates: [{ index: 0, content: { role: 'model', parts: [...(thought === undefined ? [] : [{ thought: true, text: thought }]), { text, thoughtSignature: malformedSignature ? '' : 'ordinary-signature' }] }, finishReason }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 41, thoughtsTokenCount: 122, totalTokenCount: 168 } });
  const variants: readonly {
    readonly name: string;
    readonly thought: string | undefined;
    readonly finishReason?: string;
    readonly malformedSignature?: boolean;
    readonly rejects?: boolean;
    readonly transform?: (response: ChatResponse) => ChatResponse;
    readonly text?: string;
  }[] = [
    { name: 'present', thought: visibleThought },
    { name: 'sentinel-text', thought: 'not-observed' },
    { name: 'absent', thought: undefined },
    { name: 'malformed-signature', thought: undefined, malformedSignature: true, rejects: true },
    { name: 'dropped', thought: visibleThought, transform: ({ reasoning: _reasoning, ...response }) => response, rejects: true },
    { name: 'corrupted', thought: visibleThought, transform: response => ({ ...response, reasoning: `${response.reasoning} changed` }), rejects: true },
    { name: 'truncated', thought: visibleThought, finishReason: 'MAX_TOKENS', rejects: true },
    { name: 'oversized-observation', thought: undefined, text: 'x'.repeat(1_048_577), rejects: true },
  ] as const;
  for (const variant of variants) {
    const signal = new AbortController().signal; let attempts = 0;
    const state: ConsumedSdkRichStateV2 = {};
    const execution = createConsumedSdkRichExecutionV2({ compiled, deployment, operationId: binding.operationId, scenario, state });
    if (execution.mode !== 'consumed-sdk') throw new Error('Google fixture requires SDK');
    const originalProvider = execution.createProvider({ signal, reservation, fetchImpl: async (input, init) => {
      attempts++;
      const request = input instanceof Request ? input : new Request(input, init);
      await assertConsumedSdkRichNativeRequestV2({ scenario, deployment, state, request });
      return response(variant.thought, variant.finishReason, variant.malformedSignature, variant.text);
    } });
    assert.ok(originalProvider.chat);
    const originalChat = originalProvider.chat;
    const provider = variant.transform === undefined ? originalProvider : {
      ...originalProvider,
      chat: async (...args: Parameters<typeof originalChat>) => variant.transform!(await originalChat(...args)),
    };
    const run = execution.execute({ provider, signal, reservation, caseBinding: binding });
    if (variant.rejects) await assert.rejects(run, Error, variant.name);
    else assert.equal(await run, 'passed');
    assert.equal(attempts, 1, `${variant.name} dispatches exactly once`);
  }
});
