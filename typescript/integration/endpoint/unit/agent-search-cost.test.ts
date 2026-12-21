import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "vitest";
import { compilePriceCard } from "@tokedex/provider-configuration/pricing";
import type { OtelCallExport } from "@tokedex/gateway";

import type { runOrdinaryAgent } from "../clients/ordinary-agent.ts";
import { CATALOGUE_PATH } from "../config/paths.ts";
import {
  codingAgentPairs,
  searchTargets,
  type PairCatalogue,
  type PriceCatalogue,
} from "../matrix/coding-agent-pairs.ts";
import { agentCharge, type AgentCharge } from "../run/agent-cost.ts";
import { AgentProviderWire } from "../run/agent-provider-wire.ts";
import { searchAnswerProof } from "../run/agent-search.ts";
import {
  runCodingAgentPair,
  type AgentReceipt,
  type SearchAssessment,
} from "../run/coding-agent-pair.ts";
import { codingAgentSetup } from "../run/coding-agent-setup.ts";
import { verifySearchBilling } from "../run/search-billing.ts";
import { startCompiledGatewayTarget } from "../targets/gateway-compiled.ts";
import { closeServer, listenLoopback, readJsonBody } from "../targets/http.ts";

const title = "HTTP Semantics";
const uri = "https://www.rfc-editor.org/rfc/rfc9110";
const text = `${title} ${uri}`;
// One server tool invocation can represent several billable queries. The
// provider can also repeat a query in the grounding metadata.
const queries = ["RFC 9110", "RFC Editor 9110 title"];
const search = { toolType: "GOOGLE_SEARCH_WEB", id: "search" };
const fixture = {
  responseId: "search-fixture",
  candidates: [
    {
      content: {
        role: "model",
        parts: [
          { toolCall: { ...search, args: { queries } } },
          { toolResponse: { ...search, response: {} } },
          { text },
        ],
      },
      groundingMetadata: {
        webSearchQueries: [...queries, queries[0]],
        groundingChunks: [{ web: { uri, title } }],
        groundingSupports: [
          {
            segment: { partIndex: 2, text, endIndex: text.length },
            groundingChunkIndices: [0],
          },
        ],
      },
      finishReason: "STOP",
    },
  ],
  usageMetadata: {
    promptTokenCount: 23,
    candidatesTokenCount: 7,
    totalTokenCount: 30,
  },
};

// A deterministic Responses client stands in for the CLI. Read its
// visible text from the stream, independent of the verifier's terminal.
const searchClient: typeof runOrdinaryAgent = async (
  { connection },
  _mode,
  _receipt,
  origin,
  token,
  signal,
) => {
  const response = await fetch(origin + "/v1/responses", {
    method: "POST",
    signal,
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
      "x-tokedex-fidelity-policy": connection.fidelity,
    },
    body: JSON.stringify({
      model: connection.model,
      stream: true,
      store: false,
      input:
        "Find RFC 9110 on the RFC Editor website and cite its title and URL.",
      tools: [
        {
          type: "function",
          name: "exec_command",
          parameters: {
            type: "object",
            properties: { cmd: { type: "string" } },
          },
        },
        { type: "web_search", external_web_access: false },
      ],
      tool_choice: "auto",
    }),
  });
  let answer = "";
  for (const line of (await response.text()).split(/\r?\n/u)) {
    if (!line.startsWith("data: {")) continue;
    const event = JSON.parse(line.slice(6));
    if (event.type === "response.output_text.delta") answer += event.delta;
  }
  return searchAnswerProof(answer);
};

test("Codex search verifies the translated answer and the charge for distinct grounding queries", async ({
  onTestFinished,
}) => {
  const catalogue: PairCatalogue & PriceCatalogue = JSON.parse(
    await readFile(CATALOGUE_PATH, "utf8"),
  );
  const support = searchTargets(catalogue);
  // Include token charges so counting only the search fees cannot pass.
  const byEndpoint = new Map(
    catalogue.modelMetadata.endpoints.map(({ endpointId, prices }) => [
      endpointId,
      prices,
    ]),
  );
  const rates = new Map(
    catalogue.compiled.deployments.map(({ deploymentId, endpointId }) => [
      deploymentId,
      byEndpoint.get(endpointId),
    ]),
  );
  const group = catalogue.compiled.deploymentGroups.find(
    (row) =>
      row.enabled &&
      row.clientDialectId === "openai.responses" &&
      singleWireOperation(row).providerDialectId ===
        "google.generate-content" &&
      row.deploymentIds.length === 1 &&
      Number(rates.get(row.deploymentIds[0])?.input) > 0 &&
      support.cachedTargets.has(row.deploymentIds[0]) &&
      row.capabilities.includes("tools.function-roundtrip"),
  );
  assert.ok(
    group,
    "a Google Responses route with cached search translation and function tools",
  );
  const pair = codingAgentPairs(catalogue).find(
    ({ agent, routes }) =>
      agent === "codex" &&
      routes.some((route) => route.groupId === group.groupId),
  );
  assert.ok(pair, "an ordinary Codex setup for the translated route");
  const [deploymentId] = group.deploymentIds;
  const price = rates.get(deploymentId);
  assert.ok(
    price?.toolCalls?.web_search !== undefined &&
      Number(price.toolCalls.web_search) > 0,
  );
  const upstream: unknown[] = [];
  const provider = createServer(async (request, response) => {
    upstream.push(await readJsonBody(request, 1_000_000));
    response.setHeader("content-type", "text/event-stream");
    response.end(`data: ${JSON.stringify(fixture)}\n\n`);
  });
  const wire = new AgentProviderWire({ observeBilling: true });
  const charges: AgentCharge[] = [];
  const providerProxyOrigin = await listenLoopback(provider);
  onTestFinished(() => closeServer(provider));
  const target = await startCompiledGatewayTarget({
    providerProxyOrigin,
    replayOnly: true,
    isolatedReplayDeployments: new Set([deploymentId]),
    environment: {},
    agentWire: wire,
    onCost: (charge) => charges.push(charge),
  });
  onTestFinished(() => target.stop());
  assert.ok("clientProfile" in target && target.clientProfile);
  const receipts: AgentReceipt[] = [];
  const assessments: SearchAssessment[] = [];
  const result = await runCodingAgentPair(pair, {
    ...support,
    setup: codingAgentSetup(pair, target.clientProfile),
    mode: "search",
    outgoingFor: wire.forRequest,
    searchUnitsFor: wire.searchUnitsFor,
    context: { baseUrl: target.baseUrl, apiKey: target.bearer },
    failureOf: () => undefined,
    observe: (receipt) => receipts.push(receipt),
    assessSearch: (check) => assessments.push(check),
    execute: searchClient,
  });
  assert.deepEqual(result, { outcome: "passed" });
  assert.deepEqual(assessments, [
    { execution: "completed", answer: "correct", citation: "official" },
  ]);
  assert.equal(upstream.length, 1);
  assert.partialDeepStrictEqual(upstream[0], {
    tools: [
      { functionDeclarations: [{ name: "exec_command" }] },
      { googleSearch: {} },
    ],
    toolConfig: {
      functionCallingConfig: { mode: "AUTO" },
      includeServerSideToolInvocations: true,
    },
  });
  assert.equal(receipts.length, 1);
  const [proof] = receipts;
  assert.equal(proof.searchRequestId, proof.answerRequestId);
  assert.equal(proof.requests[0].searchTranslation, "cached-to-live");
  assert.equal(proof.requests[0].automatic, true);
  assert.deepEqual(proof.requests[0].outgoingSearch, ["live"]);
  assert.equal(charges.length, 1);
  const [charge] = charges;
  assert.equal(charge.requestId, proof.searchRequestId);
  assert.equal(charge.deploymentId, deploymentId);
  assert.equal(charge.searchUnits, 2);
  assert.equal(proof.requests[0].observedSearchUnits, 2);
  const tokenNano = Math.ceil(
    (23 * Number(price.input) + 7 * Number(price.output)) * 1_000,
  );
  const searchFee = 2 * Number(price.toolCalls.web_search);
  assert.equal(charge.searchFeeUsd, searchFee);
  assert.equal(charge.costUsd, (tokenNano + searchFee * 1e9) / 1e9);
  assert.equal(verifySearchBilling(proof, charges).status, "verified");
  assert.equal(
    verifySearchBilling(proof, [{ ...charge, costUsd: tokenNano / 1e9 }])
      .status,
    "mismatch",
  );
});

test("managed retries price each attempt and charge search only on the final serving model", () => {
  const turn: OtelCallExport = {
    start: {
      requestId: "turn",
      trajectoryId: "trajectory",
      endpoint: "messages",
      provider: "provider",
      model: "initial",
      startedAt: "",
      captureText: false,
      tags: [],
      requestSummary: {
        messageCount: 1,
        hasTools: true,
        hasImages: false,
        hasReasoning: false,
      },
    },
    terminal: {
      endedAt: "",
      durationMs: 1,
      finishReason: "stop",
      usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
      costUsd: 0.020009,
    },
    traceEvents: [],
  };
  const charge = agentCharge(turn, {
    dispatchedKey: () => ({
      provider: "provider",
      model: "initial",
      deploymentId: "route",
    }),
    settledAt: () => 1,
    billedAttempts: () => [
      { model: "initial", usage: { inputTokens: 1, outputTokens: 0 } },
      {
        model: "fallback",
        usage: { inputTokens: 2, outputTokens: 1, cacheCreationInputTokens: 1 },
      },
    ],
    cacheTtlSeconds: () => 3600,
    hostedCalls: () => ({ web_search: 2 }),
    pricer: {
      prices(key) {
        const input =
          key.model === "initial"
            ? { input: "1", output: "1" }
            : {
                input: "2",
                output: "2",
                cacheWriteLong: "4",
                toolCalls: { web_search: "0.01" },
              };
        return [
          {
            input,
            card: compilePriceCard(input),
            source: "catalogue",
            version: "test",
          },
        ];
      },
    },
  });
  assert.equal(charge.deploymentId, "route");
  assert.equal(charge.searchUnits, 2);
  assert.equal(charge.searchFeeUsd, 0.02);
  assert.equal(charge.expectedCostUsd, 0.020009);
});
