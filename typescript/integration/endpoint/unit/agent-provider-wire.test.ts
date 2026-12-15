import assert from "node:assert/strict";
import { test } from "vitest";
import {
  AgentProviderWire,
  providerSearch,
} from "../run/agent-provider-wire.ts";
import {
  preservationFailure,
  type AgentRequest,
} from "../run/search-preservation.ts";

test("ordinary client tools and prior results are not evidence of provider-hosted search", () => {
  for (const body of [
    { tools: [{ type: "function", name: "web_search" }] },
    { input: [{ type: "web_search_call", status: "completed" }] },
    { tools: [{ name: "web_search", input_schema: {} }] },
    { tools: [{ type: "function", function: { name: "web_search" } }] },
  ])
    assert.equal(providerSearch(body), "absent");
  for (const body of [
    { tools: [{ type: "web_search_20250305" }] },
    { tools: [{ type: "web_search_preview" }] },
    { tools: [{ type: "deepseek_web_search" }] },
    { tools: [{ googleSearch: {} }] },
    { web_search_options: {} },
  ])
    assert.equal(providerSearch(body), "live");
  assert.equal(
    providerSearch({
      input: [
        {
          role: "developer",
          type: "additional_tools",
          tools: [{ type: "web_search", external_web_access: false }],
        },
      ],
    }),
    "cached",
  );
});

test("provider receipts require an actual declaration, including inside tool containers", () => {
  const cached = { type: "web_search", external_web_access: false };
  const namespace = {
    type: "namespace",
    name: "research",
    config: { tools: [cached] },
  };
  const selector = { type: "allowed_tools", config: { tools: [cached] } };
  for (const body of [
    { tools: [namespace] },
    { tools: [{ ...namespace, tools: [cached], config: { tools: [] } }] },
    { tools: [{ ...namespace, tools: [] }] },
    { tools: [{ type: "tool_search", config: { tools: [namespace] } }] },
    { tools: [{ type: "deferred", tools: [namespace] }] },
    {
      input: [
        { type: "additional_tools", role: "developer", tools: [namespace] },
      ],
    },
    { instructions: [{ type: "tool_search_output", tools: [namespace] }] },
    { tools: [cached], tool_choice: selector },
  ])
    assert.equal(providerSearch(body), "cached");
  // A selector without its referenced declaration cannot prove preservation.
  assert.equal(providerSearch({ tool_choice: selector }), "unknown");
  assert.equal(
    providerSearch({ tools: [namespace, { type: "web_search" }] }),
    "unknown",
  );
  const local = {
    type: "function",
    name: "web_search",
    parameters: { examples: [namespace] },
    config: { tools: [cached] },
  };
  assert.equal(
    providerSearch({ tools: [{ ...namespace, config: { tools: [local] } }] }),
    "absent",
  );
});

test("overlapping helper calls and fallbacks have separate redacted wire receipts", async () => {
  const wire = new AgentProviderWire();
  const send = wire.instrument(async () => new Response("ok"));
  const turn = (id: string, tools: object[][]) =>
    wire.observe(async () => {
      for (const list of tools)
        await send("https://provider.invalid", {
          method: "POST",
          body: JSON.stringify({ input: "private", tools: list }),
        });
      return new Response(null, { headers: { "x-tokedex-request-id": id } });
    });
  await Promise.all([
    turn("a", [
      [{ type: "web_search", external_web_access: false }],
      [{ type: "web_search" }],
    ]),
    turn("b", [[]]),
    turn("refused", []),
  ]);
  assert.deepEqual(wire.forRequest("a"), ["cached", "live"]);
  assert.deepEqual(wire.forRequest("b"), ["absent"]);
  assert.deepEqual(wire.forRequest("refused"), []);
  assert.equal(wire.forRequest("unknown"), undefined);
});

test("search retention covers helpers, refusals, undisclosed live conversions and intermediate dispatches", () => {
  const request: AgentRequest = {
    api: "responses",
    tools: 2,
    automatic: true,
    status: 200,
    requestId: "1",
    deployment: "a",
    search: "cached",
    policy: "best_effort",
    outgoingSearch: ["cached"],
  };
  const converted: AgentRequest = {
    ...request,
    searchTranslation: "cached-to-live",
    outgoingSearch: ["live"],
  };
  assert.equal(preservationFailure([request, converted]), undefined);
  // Earlier attempts can use another permitted mode. The final one must
  // still match the actual disclosure delivered to the caller.
  assert.equal(
    preservationFailure([{ ...converted, outgoingSearch: ["cached", "live"] }]),
    undefined,
  );
  assert.equal(
    preservationFailure([{ ...request, outgoingSearch: ["live", "cached"] }]),
    undefined,
  );
  assert.ok(
    preservationFailure([
      { ...request, policy: "strict", outgoingSearch: ["live", "cached"] },
    ]),
  );
  assert.ok(
    preservationFailure([{ ...converted, outgoingSearch: ["live", "cached"] }]),
  );
  assert.ok(
    preservationFailure([
      { ...request, search: "declared", outgoingSearch: ["cached", "live"] },
    ]),
  );
  assert.ok(preservationFailure([{ ...request, search: "absent" }], true));
  assert.equal(preservationFailure([request], true), undefined);
  for (const loss of [
    { ...request, status: 422 },
    { ...request, searchTranslation: "omitted" as const },
    { ...converted, policy: "strict" },
    { ...request, outgoingSearch: ["live"] as const },
    { ...converted, outgoingSearch: ["absent", "live"] as const },
  ])
    assert.ok(preservationFailure([loss, request]));
});

test("only the configured service-account exchange is excluded from provider attempts", async () => {
  const endpoint = "https://auth.invalid/token";
  const wire = new AgentProviderWire();
  const send = wire.instrument(
    async () => new Response("ok"),
    new Set([endpoint]),
  );
  const exchange = {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: "test",
    }).toString(),
  };
  const request = {
    method: "POST",
    body: JSON.stringify({ tools: [{ googleSearch: {} }] }),
  };
  await wire.observe(async () => {
    await send(endpoint, exchange);
    await send("https://model.invalid", request);
    await send("https://model.invalid", exchange);
    await send(endpoint, { ...exchange, body: "invalid" });
    await send(endpoint, request);
    return new Response(null, { headers: { "x-tokedex-request-id": "test" } });
  });
  assert.deepEqual(wire.forRequest("test"), [
    "live",
    "unknown",
    "unknown",
    "live",
  ]);
});
