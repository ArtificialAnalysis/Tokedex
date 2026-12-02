import assert from "node:assert/strict";
import type { MatrixCell } from "../matrix/cells.ts";
import { DIRECT_GROUP_RETENTION_MS } from "../matrix/direct-group-cells.ts";
import { TOOL_MARKER } from "../config/markers.ts";
import { toolPrompt } from "../scenarios/prompts.ts";
import { endpointUrl, textFrom } from "../scenarios/bodies.ts";
import "../scenarios/route-evidence.ts";
import type { routeEvidence } from "../scenarios/route-evidence.ts";
import { readProviderExchanges } from "../run/model-group-admissions.ts";
import type { ContinuationLookupObservation } from "../targets/continuation-loss-control.ts";
import type { CompiledRoute } from "../targets/compiled-route.ts";
import { assertLiveResponse } from "./curl.ts";
import { isRecord } from "./types.ts";

export function directGroupSeedBody(cell: MatrixCell): Record<string, unknown> {
  const opus = cell.slug === "anthropic/claude-opus-5";
  const parameters = {
    type: "object",
    properties: opus
      ? { command: { type: "string" }, description: { type: "string" } }
      : { cmd: { type: "string" } },
    required: [opus ? "command" : "cmd"],
    additionalProperties: false,
  };
  const name = opus ? "Bash" : "exec_command";
  if (cell.protocol === "responses")
    return {
      model: cell.slug,
      store: false,
      include: ["reasoning.encrypted_content"],
      input: [{ role: "user", content: toolPrompt() }],
      tools: [{ type: "function", name, parameters }],
    };
  return {
    model: cell.slug,
    max_tokens: 2048,
    messages: [{ role: "user", content: toolPrompt() }],
    tools: [
      {
        name,
        description: "Run the requested shell command",
        input_schema: parameters,
      },
    ],
  };
}

export function directGroupFollowupBody(
  cell: MatrixCell,
  seed: Record<string, unknown>,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const output =
    cell.protocol === "responses" ? payload.output : payload.content;
  assert.ok(Array.isArray(output), "recorded seed omitted native output");
  const calls = output.filter(
    (item) =>
      isRecord(item) &&
      item.type ===
        (cell.protocol === "responses" ? "function_call" : "tool_use"),
  );
  assert.equal(
    calls.length,
    1,
    "recorded seed must open exactly one function tool call",
  );
  const call = calls[0];
  assert.ok(isRecord(call));
  const callId = cell.protocol === "responses" ? call.call_id : call.id;
  assert.equal(typeof callId, "string");
  if (cell.protocol === "responses")
    return {
      ...seed,
      input: [
        ...(seed.input as unknown[]),
        ...output,
        { type: "function_call_output", call_id: callId, output: TOOL_MARKER },
      ],
    };
  return {
    ...seed,
    messages: [
      ...(seed.messages as unknown[]),
      { role: "assistant", content: output },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: callId, content: TOOL_MARKER },
        ],
      },
    ],
  };
}

export async function executeDirectGroupDelay({
  cell,
  baseUrl,
  controlUrl,
  exchangeOrigin,
  requestHeaders,
  fidelityEcho,
  sealedRoute,
}: {
  cell: MatrixCell;
  baseUrl: string;
  controlUrl: string;
  exchangeOrigin: string;
  requestHeaders: Record<string, string>;
  fidelityEcho: (deployment: string | undefined) => string | undefined;
  sealedRoute: CompiledRoute;
}) {
  const control = async <T>(phase: string): Promise<T> => {
    const response = await fetch(controlUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cellId: cell.id, phase }),
      signal: AbortSignal.timeout(30_000),
    });
    assert.equal(
      response.status,
      200,
      `${phase}: ${await response.clone().text()}`,
    );
    return response.json() as Promise<T>;
  };
  const routes: ReturnType<typeof routeEvidence>[] = [];
  const send = async (body: Record<string, unknown>) => {
    const before = await readProviderExchanges(exchangeOrigin);
    assert.ok(before, "direct Groups require the actual exchange ledger");
    const response = await fetch(endpointUrl(baseUrl, cell.protocol), {
      method: "POST",
      headers: {
        ...requestHeaders,
        "content-type": "application/json",
        "x-tokedex-fidelity-policy": cell.fidelity,
        ...(cell.protocol === "messages"
          ? { "anthropic-version": "2023-06-01" }
          : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const responseText = await response.text();
    const observed = {
      status: response.status,
      responseText,
      headers: Object.fromEntries(response.headers),
    };
    const route = assertLiveResponse(observed, cell, {
      allowLocalProvider: true,
      fidelityEcho,
    });
    assert.ok(route);
    assert.ok(
      sealedRoute.deployments.some(
        (deployment) =>
          deployment.deploymentId === route.deployment &&
          deployment.providerId === route.provider &&
          deployment.upstreamModelId === route.provider_model,
      ),
      "direct Group substituted another model",
    );
    routes.push(route);
    const after = await readProviderExchanges(exchangeOrigin);
    assert.ok(after);
    assert.equal(
      after.length - before.length,
      1,
      "each native turn must dispatch exactly once",
    );
    const payload: unknown = JSON.parse(responseText);
    assert.ok(isRecord(payload));
    return payload;
  };
  const cycle = async (expired: boolean) => {
    await control(expired ? "prepare-expiry" : "prepare");
    const seed = directGroupSeedBody(cell);
    const payload = await send(seed);
    const followup = directGroupFollowupBody(cell, seed, payload);
    const advanced = await control<{ elapsedMs: number }>(
      expired ? "advance-expiry" : "advance-six-minutes",
    );
    assert.equal(
      advanced.elapsedMs,
      expired ? DIRECT_GROUP_RETENTION_MS + 1 : 360_000,
    );
    const answer = await send(followup);
    const text = textFrom(cell.protocol, answer);
    assert.ok(
      text.includes(TOOL_MARKER) && text.includes("97"),
      "recorded post-tool answer lost its semantics",
    );
    const lookup = await control<ContinuationLookupObservation>(
      expired ? "inspect-expiry" : "inspect-six-minutes",
    );
    assert.equal(
      lookup.hits,
      expired ? 0 : 1,
      "real HTTP lease lookup disagrees with gateway retention",
    );
    assert.ok(
      lookup.ownerKey && lookup.publicModelGroup,
      "lease lookup omitted its authenticated scope",
    );
    return {
      elapsed_ms: advanced.elapsedMs,
      http_status: 200,
      provider_exchanges: 2,
      lookup,
    };
  };
  try {
    const sixMinutes = await cycle(false);
    const expired = await cycle(true);
    assert.equal(expired.lookup.ownerKey, sixMinutes.lookup.ownerKey);
    assert.equal(
      expired.lookup.publicModelGroup,
      sixMinutes.lookup.publicModelGroup,
    );
    return { sixMinutes, expired, routes, providerCalls: 4 };
  } catch (error) {
    await control("cancel").catch(() => {});
    throw error;
  }
}
