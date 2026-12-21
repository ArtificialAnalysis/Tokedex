import { singleWireOperation } from "@tokedex/provider-configuration/group-operations";
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { resolve } from "node:path";
import type { SpendGuard, SpendCall } from "@tokedex/llm-replay";
import {
  cappedCall,
  guardEndpoint,
  holdUsd,
  hostedCallCounts,
  previewReservation,
  sealedPrices,
  turnHoldUsd,
  type Ledger,
} from "./spend-guard.ts";
import {
  HOSTED_TOOLS,
  type HostedTool,
  type PriceCard,
} from "@tokedex/provider-configuration/pricing";
import { compiledWire, matchProviderWire } from "./providers.ts";
import type { TargetOptions } from "../targets/types.ts";
import type { Scope } from "./types.ts";
import { cellRequestBudget } from "../config/request-budgets.ts";
import { cellRoute, compiledCellFixtures, cellFixtureKeys } from "./scope.ts";
import { classifyExchange } from "./classify.ts";
import { nativeReservation, type CaptureExchange } from "./capture-native.ts";
import { isRecord } from "../clients/types.ts";
import { readCatalogue } from "../config/catalogue.ts";
import { REPLAY_QUESTION } from "../config/markers.ts";
import type { recordScopePreview } from "./record-selection.ts";
import {
  assertIndexGroupsRecordScope,
  INDEX_GROUPS_RECORD_DOLLAR_LIMITS,
  INDEX_GROUPS_RECORD_SCOPE,
} from "../matrix/index-groups-record-cells.ts";
import { secondReplayBody, type ResponsePayload } from "../scenarios/bodies.ts";

export const recordPlanDigest = (plan: unknown) =>
  createHash("sha256").update(JSON.stringify(plan)).digest("hex");
export function recordScopeEnvelope(scope: Scope) {
  return scope.cells.map((cell) => ({
    cellId: cell.id,
    slug: cell.slug,
    requestModel:
      scope.bindings.get(cell.slug)?.kind === "unbound"
        ? undefined
        : (
            scope.bindings.get(cell.slug) as
              { requestModel?: string } | undefined
          )?.requestModel,
    groupId: cellRoute(scope, cell)?.groupId,
    deployments: cellRoute(scope, cell)?.deployments.map((member) => ({
      deploymentId: member.deploymentId,
      provider: member.providerId,
      model: member.upstreamModelId,
    })),
    nativeAttemptsPerRequest: cellRoute(scope, cell)?.attemptCeiling,
    clientRequests: cellRequestBudget(cell.scenario, scope.requestBudgets),
    ...(scope.recordBounds === undefined ? {} : { bounds: scope.recordBounds }),
  }));
}

/** Agent cells a record scope admits only under declared per-request bounds. */
const BOUNDED_AGENT_SCENARIOS = Object.freeze([
  "agent-native-compaction",
  "agent-native-compaction-phased",
  "agent-tool-turn",
]);
const BOUNDED_AGENT_CLIENTS = Object.freeze(["codex-cli", "stirrup-agent"]);

export const boundedAgentCell = (
  scope: Pick<Scope, "recordBounds">,
  cell: { client: string; scenario: string; fidelity: string },
) =>
  scope.recordBounds !== undefined &&
  BOUNDED_AGENT_CLIENTS.includes(cell.client) &&
  BOUNDED_AGENT_SCENARIOS.includes(cell.scenario) &&
  ["strict", "best_effort"].includes(cell.fidelity);

// Bounded agent bodies may carry only text, client tool traffic, reasoning
// and compaction items; anything else, media included, could bill beyond
// its bytes (images bill by pixel) and is refused.
const list = (value: unknown) =>
  value == null || typeof value === "string"
    ? []
    : Array.isArray(value)
      ? value
      : [null];

const textParts = (value: unknown, types: readonly string[]) =>
  list(value).every(
    (part) => isRecord(part) && types.includes(String(part.type)),
  );

const RESPONSES_ITEMS: Readonly<
  Record<string, (item: Record<string, unknown>) => boolean>
> = Object.freeze({
  message: (item) =>
    textParts(item.content, ["input_text", "output_text", "refusal"]),
  function_call: () => true,
  custom_tool_call: () => true,
  function_call_output: (item) => textParts(item.output, ["input_text"]),
  custom_tool_call_output: (item) => textParts(item.output, ["input_text"]),
  reasoning: (item) =>
    textParts(item.summary, ["summary_text"]) &&
    textParts(item.content, ["reasoning_text"]),
  compaction: () => true,
});

const MESSAGES_BLOCKS = Object.freeze([
  "text",
  "tool_use",
  "thinking",
  "redacted_thinking",
]);
const GEMINI_PART_KEYS = Object.freeze([
  "text",
  "functionCall",
  "functionResponse",
  "thought",
  "thoughtSignature",
]);

function textOnlyContent(wire: string, body: Record<string, unknown>) {
  if (wire === "responses")
    return list(body.input).every((item) => {
      if (!isRecord(item)) return false;
      const check = RESPONSES_ITEMS[String(item.type ?? "message")];
      return check !== undefined && check(item);
    });
  if (wire === "chat-completions")
    return list(body.messages).every(
      (message) =>
        isRecord(message) && textParts(message.content, ["text", "refusal"]),
    );
  if (wire === "messages")
    return (
      textParts(body.system, ["text"]) &&
      list(body.messages).every(
        (message) =>
          isRecord(message) &&
          list(message.content).every(
            (block) =>
              isRecord(block) &&
              (MESSAGES_BLOCKS.includes(String(block.type)) ||
                (block.type === "tool_result" &&
                  textParts(block.content, ["text"]))),
          ),
      )
    );
  if (wire === "generate-content")
    return [body.systemInstruction, ...list(body.contents)].every(
      (content) =>
        content === undefined ||
        (isRecord(content) &&
          list(content.parts).every(
            (part) =>
              isRecord(part) &&
              Object.keys(part).every((key) => GEMINI_PART_KEYS.includes(key)),
          )),
    );
  return false;
}

// A client tool: a function or custom tool, or a Responses namespace of them.
function clientTool(wire: string, tool: unknown): boolean {
  if (!isRecord(tool)) return false;
  if (wire === "generate-content")
    return Object.keys(tool).every((key) => key === "functionDeclarations");
  if (wire === "messages")
    return tool.type === undefined || tool.type === "custom";
  if (wire === "responses" && tool.type === "namespace")
    return (
      Array.isArray(tool.tools) &&
      tool.tools.every((nested) => clientTool(wire, nested))
    );
  return tool.type === "function" || tool.type === "custom";
}

// The request fields the gateway's provider encoders emit that bill nothing
// beyond the body's bytes and its output cap; any other field is refused.
// Value-checked fields (server context, candidates, service tier, thinking)
// are listed here and screened below.
const REQUEST_FIELDS: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    responses: [
      "model",
      "input",
      "instructions",
      "stream",
      "stream_options",
      "tools",
      "tool_choice",
      "parallel_tool_calls",
      "max_tool_calls",
      "max_output_tokens",
      "temperature",
      "top_p",
      "top_logprobs",
      "text",
      "reasoning",
      "include",
      "store",
      "truncation",
      "metadata",
      "user",
      "safety_identifier",
      "prompt_cache_key",
      "prompt_cache_retention",
      "service_tier",
      "previous_response_id",
      "conversation",
      "prompt",
    ],
    "chat-completions": [
      "model",
      "messages",
      "stream",
      "stream_options",
      "tools",
      "tool_choice",
      "parallel_tool_calls",
      "max_completion_tokens",
      "max_tokens",
      "temperature",
      "top_p",
      "stop",
      "seed",
      "frequency_penalty",
      "presence_penalty",
      "logit_bias",
      "logprobs",
      "top_logprobs",
      "response_format",
      "reasoning_effort",
      "separate_reasoning",
      "reasoning_split",
      "n",
      "user",
      "safety_identifier",
      "prompt_cache_key",
      "prompt_cache_retention",
      "service_tier",
    ],
    messages: [
      "model",
      "system",
      "messages",
      "max_tokens",
      "temperature",
      "top_p",
      "top_k",
      "stop_sequences",
      "stream",
      "tools",
      "tool_choice",
      "thinking",
      "output_config",
      "metadata",
      "service_tier",
    ],
    "generate-content": [
      "contents",
      "systemInstruction",
      "generationConfig",
      "tools",
      "toolConfig",
      "safetySettings",
      "cachedContent",
    ],
  });
const GENERATION_CONFIG_FIELDS = Object.freeze([
  "temperature",
  "topP",
  "topK",
  "maxOutputTokens",
  "stopSequences",
  "candidateCount",
  "frequencyPenalty",
  "presencePenalty",
  "seed",
  "responseLogprobs",
  "logprobs",
  "responseMimeType",
  "responseJsonSchema",
  "responseModalities",
  "thinkingConfig",
]);
const OUTPUT_CONFIG_FIELDS = Object.freeze(["effort", "format"]);
// Responses `include` entries that only return what the call already bills.
const TEXT_INCLUDES = Object.freeze([
  "reasoning.encrypted_content",
  "message.output_text.logprobs",
]);

const onlyFields = (value: unknown, fields: readonly string[]) =>
  value === undefined ||
  (isRecord(value) && Object.keys(value).every((key) => fields.includes(key)));

const budget = (value: unknown, below: number) =>
  Number.isSafeInteger(value) &&
  (value as number) >= 0 &&
  (value as number) < below;

/**
 * Why a bounded agent body may bill beyond its bytes and output cap: hosted
 * tools, server-held context, a field or include entry outside the
 * allowlists, anything but text and client tool traffic,
 * extra candidates or modalities, a priced service tier, or a thinking
 * budget the cap cannot hold.
 */
export function unboundedBilling(
  wire: string,
  body: unknown,
  cap: number,
  hostedCalls: Readonly<Record<string, number>> = {},
) {
  if (!isRecord(body)) return "body";
  const hosted = list(body.tools).filter((tool) => !clientTool(wire, tool));
  if (
    typeof body.tools === "string" ||
    body.mcp_servers !== undefined ||
    hosted.some(
      (tool) =>
        !isRecord(tool) || !Object.hasOwn(hostedCalls, String(tool.type)),
    )
  )
    return "hosted tool";
  const serverContext =
    wire === "responses"
      ? ["previous_response_id", "conversation", "prompt"]
      : wire === "generate-content"
        ? ["cachedContent"]
        : [];
  if (serverContext.some((key) => body[key] != null))
    return "server-held context";
  if (
    !onlyFields(body, REQUEST_FIELDS[wire] ?? []) ||
    !onlyFields(body.generationConfig, GENERATION_CONFIG_FIELDS) ||
    !onlyFields(body.output_config, OUTPUT_CONFIG_FIELDS) ||
    typeof body.include === "string" ||
    !list(body.include).every((entry) =>
      TEXT_INCLUDES.includes(entry as string),
    )
  )
    return "field";
  if (!textOnlyContent(wire, body)) return "content";
  const config = isRecord(body.generationConfig) ? body.generationConfig : {};
  if (
    (body.n !== undefined && body.n !== 1) ||
    (config.candidateCount !== undefined && config.candidateCount !== 1)
  )
    return "candidates";
  if (
    config.responseModalities !== undefined &&
    !(
      Array.isArray(config.responseModalities) &&
      config.responseModalities.every((modality) => modality === "TEXT")
    )
  )
    return "modalities";
  if (![undefined, "auto", "default"].includes(body.service_tier as string))
    return "service tier";
  const thinking = isRecord(body.thinking) ? body.thinking : {};
  const gemini = isRecord(config.thinkingConfig) ? config.thinkingConfig : {};
  const maxTokens =
    typeof body.max_tokens === "number" ? Math.min(body.max_tokens, cap) : cap;
  if (
    (thinking.budget_tokens !== undefined &&
      !budget(thinking.budget_tokens, maxTokens)) ||
    (gemini.thinkingBudget !== undefined &&
      !budget(gemini.thinkingBudget, cap + 1))
  )
    return "thinking budget";
  return undefined;
}

/** The hosted tools a body carries: every tool its wire's client rules refuse. */
export function hostedToolTypes(wire: string, body: unknown) {
  return isRecord(body)
    ? list(body.tools)
        .filter((tool) => !clientTool(wire, tool))
        .map((tool) => (isRecord(tool) ? String(tool.type) : ""))
    : [];
}

const thinkingLevelOf = (body: unknown) =>
  isRecord(body) &&
  isRecord(body.generationConfig) &&
  isRecord(body.generationConfig.thinkingConfig) &&
  body.generationConfig.thinkingConfig.thinkingLevel !== undefined;

type DeploymentLimits = {
  contextWindowTokens?: number;
  maxOutputTokens?: number;
};

/**
 * The per-turn hold a bounded request needs beyond its bytes and output cap,
 * from its deployment's catalogue limits and its price card, or undefined
 * when it needs none. A request carrying declared hosted tools holds a full
 * context window of input, the deployment's whole output, and each declared
 * call's fee; one with a Gemini thinking level holds its bytes of input and
 * the deployment's whole output for answer and thoughts. A missing fact
 * throws.
 */
export function boundedTurnUsd(
  card: PriceCard,
  wire: string,
  limits: DeploymentLimits | undefined,
  bodyBytes: number,
  {
    hosted = [],
    thinkingLevel = false,
    hostedCalls = {},
  }: {
    hosted?: readonly string[];
    thinkingLevel?: boolean;
    hostedCalls?: Readonly<Record<string, number>>;
  },
) {
  if (hosted.length) {
    // Only Responses answers are counted at settle, as web_search_call items.
    if (wire !== "responses")
      throw new Error(`hosted calls are not counted on the ${wire} wire`);
    const toolCalls: Partial<Record<HostedTool, number>> = {};
    for (const tool of new Set(hosted)) {
      const calls = hostedCalls[tool];
      if (!calls) throw new Error(`hosted tool ${tool} has no declared cap`);
      if (card.toolCalls[tool as HostedTool] === undefined)
        throw new Error(`no hosted tool price for ${tool}`);
      toolCalls[tool as HostedTool] = calls;
    }
    if (!limits?.contextWindowTokens || !limits.maxOutputTokens)
      throw new Error(
        "hosted calls need the deployment's context window and max output",
      );
    return turnHoldUsd(card, {
      inputTokens: limits.contextWindowTokens,
      outputTokens: limits.maxOutputTokens,
      toolCalls,
    });
  }
  if (thinkingLevel) {
    if (!limits?.maxOutputTokens)
      throw new Error("a thinking level needs the deployment's max output");
    return turnHoldUsd(card, {
      inputTokens: bodyBytes,
      outputTokens: limits.maxOutputTokens,
    });
  }
  return undefined;
}

/** The catalogue limits of the scope's deployment a call reaches, if one agrees. */
function boundedLimits(
  scope: Scope,
  call: Pick<SpendCall, "provider" | "wire" | "model">,
) {
  const matches = scope.cells.flatMap(
    (cell) =>
      cellRoute(scope, cell)?.deployments.filter((deployment) => {
        const native = compiledWire(deployment);
        return (
          native.provider === call.provider &&
          native.wire === call.wire &&
          deployment.upstreamModelId === call.model
        );
      }) ?? [],
  );
  const limits = matches.map((deployment) => deployment.limits);
  return limits.length &&
    limits.every((entry) => isDeepStrictEqual(entry, limits[0]))
    ? limits[0]
    : undefined;
}

/** A bounded scope's per-turn hold for any call, for the gate and its guard. */
export function boundedExtraHold(scope: Scope) {
  return (call: SpendCall, card: PriceCard) =>
    scope.recordBounds === undefined
      ? undefined
      : boundedTurnUsd(
          card,
          call.wire,
          boundedLimits(scope, call),
          call.bodyBytes,
          {
            hosted: hostedToolTypes(call.wire, call.body),
            thinkingLevel: thinkingLevelOf(call.body),
            hostedCalls: scope.recordBounds.hostedCalls,
          },
        );
}

/**
 * Whether a Responses answer made more hosted calls of a type than its
 * request declared, or could not be read when the request carried any. It
 * stops later forwards; the calls already made are billed.
 */
export function hostedCallsExceed(
  body: unknown,
  hostedCalls: Readonly<Record<string, number>>,
  carried: boolean,
) {
  const counts = hostedCallCounts(body);
  if (counts === undefined) return carried;
  return Object.entries(counts).some(
    ([tool, calls]) => calls > (hostedCalls[tool] ?? 0),
  );
}

/**
 * Each cell's most possible spend: every client request makes its native
 * attempts at the declared byte bound and output cap, priced at the sealed
 * rate of the dearest deployment per provider. Throws when any of it cannot
 * be bounded.
 */
export function recordScopeWorstCase(
  scope: Scope,
  prices: ReadonlyMap<string, PriceCard> = sealedPrices(),
) {
  const bounds = scope.recordBounds;
  if (
    !bounds ||
    ![bounds.maxOutputTokens, bounds.maxRequestBytes].every(
      (value) => Number.isSafeInteger(value) && value > 0,
    )
  )
    throw new Error("record scope declares no output cap and byte bound");
  const hostedCalls = Object.entries(bounds.hostedCalls ?? {});
  if (
    hostedCalls.some(
      ([tool, calls]) =>
        !(HOSTED_TOOLS as readonly string[]).includes(tool) ||
        !Number.isSafeInteger(calls) ||
        calls <= 0,
    )
  )
    throw new Error("record scope declares an unknown hosted-call cap");
  const envelope = recordScopeEnvelope(scope);
  return scope.cells.map((cell, index) => {
    const { clientRequests, nativeAttemptsPerRequest } = envelope[index]!;
    const deployments = cellRoute(scope, cell)?.deployments ?? [];
    if (!nativeAttemptsPerRequest || !deployments.length)
      throw new Error(`record scope cannot bound ${cell.id}`);
    const providerUsd: Record<string, number> = {};
    for (const deployment of deployments) {
      const { provider, wire } = compiledWire(deployment);
      const call = {
        provider,
        wire,
        model: deployment.upstreamModelId,
        body: {},
        bodyBytes: bounds.maxRequestBytes,
      };
      const price = prices.get(guardEndpoint(call, prices));
      if (price === undefined)
        throw new Error(`no guard price for ${guardEndpoint(call, prices)}`);
      let turn = holdUsd(
        price,
        call,
        cappedCall(call, bounds.maxOutputTokens).cap,
      );
      // Hosted tools are admitted on Responses only; a thinking level only
      // where the deployment states its max output, as the gate holds them.
      if (hostedCalls.length && wire === "responses")
        turn = Math.max(
          turn,
          boundedTurnUsd(price, wire, deployment.limits, call.bodyBytes, {
            hosted: hostedCalls.map(([tool]) => tool),
            hostedCalls: bounds.hostedCalls,
          })!,
        );
      if (wire === "generate-content" && deployment.limits?.maxOutputTokens)
        turn = Math.max(
          turn,
          boundedTurnUsd(price, wire, deployment.limits, call.bodyBytes, {
            thinkingLevel: true,
          })!,
        );
      const usd = clientRequests * nativeAttemptsPerRequest * turn;
      providerUsd[provider] = Math.max(providerUsd[provider] ?? 0, usd);
    }
    return {
      cellId: cell.id,
      providerUsd,
      usd: Math.max(...Object.values(providerUsd)),
    };
  });
}

/**
 * Screen the plan's request shapes for its bounded agent cells before the
 * approval is claimed, under the client's own Responses rules: client tools
 * only, whatever wire the gateway sends on. A cell with no shape is refused. They are what the repository holds, not what the
 * client will build, so passing is necessary, not sufficient: the gate
 * screens every actual body again.
 */
export function assertRecordScopeDryRun(
  scope: Scope,
  plan: Pick<Awaited<ReturnType<typeof recordScopePreview>>, "cells">,
  prices: ReadonlyMap<string, PriceCard> = sealedPrices(),
) {
  const bounds = scope.recordBounds;
  if (!bounds) return;
  for (const cell of scope.cells) {
    if (!boundedAgentCell(scope, cell)) continue;
    // Both agent clients' recordings send a reasoning effort unasked, which
    // the gateway sends Gemini as a thinking level: held at max output.
    if (
      cellRoute(scope, cell)?.deployments.some(
        (deployment) =>
          compiledWire(deployment).wire === "generate-content" &&
          !deployment.limits?.maxOutputTokens,
      )
    )
      throw new Error(
        `record scope dry run refuses ${cell.id}: a thinking level needs the deployment's max output`,
      );
    const shapes =
      plan.cells.find((entry) => entry.cellId === cell.id)?.requestShapes ?? [];
    if (!shapes.length)
      throw new Error(
        `record scope dry run refuses ${cell.id}: no bounded request shape for ${cell.client}`,
      );
    for (const shape of shapes) {
      let reason = unboundedBilling(
        shape.wire,
        shape.body,
        bounds.maxOutputTokens,
        bounds.hostedCalls,
      );
      if (reason === undefined)
        try {
          const capped = cappedCall(
            { ...shape, bodyBytes: 0 },
            bounds.maxOutputTokens,
          );
          if (
            Buffer.byteLength(JSON.stringify(capped.forward ?? shape.body)) >
            bounds.maxRequestBytes
          )
            reason = "request bytes";
        } catch {
          reason = "output cap";
        }
      const hosted = hostedToolTypes(shape.wire, shape.body);
      // A shape's hosted tools must be bounded on every deployment it reaches.
      if (reason === undefined && hosted.length)
        for (const deployment of cellRoute(scope, cell)?.deployments ?? []) {
          const native = compiledWire(deployment);
          const card = prices.get(
            guardEndpoint(
              { ...native, model: deployment.upstreamModelId },
              prices,
            ),
          );
          try {
            if (!card) throw new Error("no guard price");
            boundedTurnUsd(
              card,
              native.wire,
              deployment.limits,
              bounds.maxRequestBytes,
              { hosted, hostedCalls: bounds.hostedCalls },
            );
          } catch (error) {
            reason ??= (error as Error).message;
          }
        }
      if (reason !== undefined)
        throw new Error(
          `record scope dry run refuses ${cell.id} ${shape.key}: ${reason}`,
        );
    }
  }
}

/** Refuse a bounded scope whose worst case could pass any stop. */
export function assertRecordScopeWorstCase(
  scope: Scope,
  approval: Pick<
    RecordScopeApproval,
    "stopUsd" | "providerStopsUsd" | "providerPriorUsd"
  >,
  prices?: ReadonlyMap<string, PriceCard>,
) {
  const cells = recordScopeWorstCase(scope, prices);
  const providers: Record<string, number> = {};
  for (const cell of cells)
    for (const [provider, usd] of Object.entries(cell.providerUsd))
      providers[provider] = (providers[provider] ?? 0) + usd;
  if (
    !(cells.reduce((sum, cell) => sum + cell.usd, 0) <= approval.stopUsd) ||
    Object.entries(providers).some(
      ([provider, usd]) =>
        !(
          usd + approval.providerPriorUsd[provider]! <=
          approval.providerStopsUsd[provider]!
        ),
    )
  )
    throw new Error(
      "record scope worst case exceeds its reviewed total or provider stop",
    );
  return cells;
}
export type RecordScopeApproval = {
  schema: "aa-router.record-scope-approval/v1";
  operator: string;
  reference: string;
  sourceDigest: string;
  planSha256: string;
  notBefore: string;
  expiresAt: string;
  ledgerPath: string;
  stopUsd: number;
  providerStopsUsd: Record<string, number>;
  providerPriorUsd: Record<string, number>;
  slugs: readonly string[];
  envelope: ReturnType<typeof recordScopeEnvelope>;
};

export function validateRecordScopeApproval(
  raw: string,
  checksum: string,
  context: {
    sourceDigest: string;
    plan: unknown;
    ledgerPath: string;
    slugs: readonly string[];
    scope: Scope;
  },
  now = Date.now(),
  {
    cataloguePath,
    prices,
  }: { cataloguePath?: string; prices?: ReadonlyMap<string, PriceCard> } = {},
) {
  if (
    !/^[a-f0-9]{64}$/u.test(checksum) ||
    createHash("sha256").update(raw).digest("hex") !== checksum
  )
    throw new Error("record scope approval checksum mismatch");
  const approval = JSON.parse(raw) as RecordScopeApproval;
  if (
    !approval ||
    approval.schema !== "aa-router.record-scope-approval/v1" ||
    !approval.operator?.trim() ||
    !approval.reference?.trim() ||
    approval.sourceDigest !== context.sourceDigest ||
    approval.planSha256 !== recordPlanDigest(context.plan) ||
    typeof approval.ledgerPath !== "string" ||
    resolve(approval.ledgerPath) !== resolve(context.ledgerPath) ||
    !Number.isFinite(Date.parse(approval.notBefore)) ||
    !Number.isFinite(Date.parse(approval.expiresAt)) ||
    now < Date.parse(approval.notBefore) ||
    now >= Date.parse(approval.expiresAt) ||
    !Number.isFinite(approval.stopUsd) ||
    approval.stopUsd <= 0 ||
    approval.stopUsd > 10 ||
    JSON.stringify(approval.slugs) !== JSON.stringify(context.slugs) ||
    JSON.stringify(approval.envelope) !==
      JSON.stringify(recordScopeEnvelope(context.scope))
  )
    throw new Error(
      "record scope approval source, plan, cells, bindings, envelope, budget or expiry mismatch",
    );
  const indexRecord = context.scope.name === INDEX_GROUPS_RECORD_SCOPE;
  if (indexRecord) {
    assertIndexGroupsRecordScope(context.scope);
    const providers = [
      ...new Set(
        approval.envelope.flatMap(
          (cell) => cell.deployments?.map((member) => member.provider) ?? [],
        ),
      ),
    ].sort();
    if (
      !isDeepStrictEqual(
        Object.keys(approval.providerPriorUsd).sort(),
        providers,
      ) ||
      !isDeepStrictEqual(
        Object.keys(approval.providerStopsUsd).sort(),
        providers,
      ) ||
      !isDeepStrictEqual(providers, ["openai"]) ||
      approval.stopUsd > INDEX_GROUPS_RECORD_DOLLAR_LIMITS.freshLedger ||
      approval.providerStopsUsd.openai >
        INDEX_GROUPS_RECORD_DOLLAR_LIMITS.openai ||
      !(
        approval.providerPriorUsd.openai >=
        INDEX_GROUPS_RECORD_DOLLAR_LIMITS.minimumOpenaiPrior
      )
    )
      throw new Error(
        "index recording exceeds its reviewed dollar ceilings or omits prior liability",
      );
  }
  if (
    context.scope.targetKind !== "gateway-compiled" ||
    !context.scope.cells.length ||
    (!indexRecord &&
      context.scope.cells.some(
        (cell) =>
          !boundedAgentCell(context.scope, cell) &&
          (cell.client !== "curl" ||
            cell.fidelity !== "strict" ||
            !["non-agent-one-shot", "non-agent-native-continuation"].includes(
              cell.scenario,
            )),
      ))
  )
    throw new Error(
      "record scope approval supports only maintained strict native curl one-shot/continuation cells, and codex-cli or stirrup-agent cells when the scope declares its output cap and byte bound",
    );
  for (const cell of approval.envelope) {
    const scoped = context.scope.cells.find(
      (entry) => entry.id === cell.cellId,
    );
    if (
      !scoped ||
      !cell.groupId ||
      cell.nativeAttemptsPerRequest !== 1 ||
      !cell.deployments?.length
    )
      throw new Error(
        "record scope requires bound single-attempt native Groups",
      );
    const group = readCatalogue(cataloguePath).compiled.deploymentGroups.find(
      (group) => group.groupId === cell.groupId,
    );
    if (
      !group ||
      (!indexRecord &&
        !boundedAgentCell(context.scope, scoped) &&
        group.clientDialectId !==
          singleWireOperation(group).providerDialectId) ||
      group.routing.fallbackRules.length ||
      group.routing.maxTotalNativeAttempts !== 1
    )
      throw new Error(
        "record scope requires native no-fallback Group authority",
      );
    for (const member of cell.deployments) {
      const stop = approval.providerStopsUsd?.[member.provider];
      const prior = approval.providerPriorUsd?.[member.provider];
      if (
        !Number.isFinite(stop) ||
        stop <= 0 ||
        stop > 10 ||
        !Number.isFinite(prior) ||
        prior < 0
      )
        throw new Error(
          "record scope lacks explicit provider budget/prior liabilities",
        );
    }
  }
  if (context.scope.recordBounds)
    assertRecordScopeWorstCase(context.scope, approval, prices);
  return approval;
}

/** A scoped request boundary links the exact child cell to engine selection.
 * The recorder still checks the actual native body and reserves every forward.
 */
export function recordScopeGate(
  scope: Scope,
  approval: RecordScopeApproval,
  spend: SpendGuard & { ledger: () => Ledger },
  plan: Pick<Awaited<ReturnType<typeof recordScopePreview>>, "cells">,
  prices?: Parameters<typeof nativeReservation>[1],
  now = Date.now,
  cataloguePath?: string,
) {
  const indexRecord = scope.name === INDEX_GROUPS_RECORD_SCOPE;
  if (indexRecord) assertIndexGroupsRecordScope(scope);
  const context = new AsyncLocalStorage<{
    cellId: string;
    selections: number;
  }>();
  const pending: { cellId: string; deploymentId: string | undefined }[] = [];
  const requests = new Map<string, number>();
  const responseIds = new Map<string, string>();
  const transcriptResponses = new Map<string, ResponsePayload>();
  const steps = new Map<string, number>();
  const needs = compiledCellFixtures(scope, { recording: true });
  let stopped = false;
  let reservations = Promise.resolve();
  let bound: (CaptureExchange & { cellId: string }) | undefined;
  const extraHold = boundedExtraHold(scope);
  let cards: ReadonlyMap<string, PriceCard> | undefined;
  const cardFor = (call: Pick<SpendCall, "provider" | "wire" | "model">) =>
    (cards ??= prices ?? sealedPrices(cataloguePath)).get(
      guardEndpoint(call, cards),
    );
  // Even at worst case, a provider's forwards, all ledger attempts included,
  // cannot pass its approved cells' attempts.
  const providerForwardLimit = (provider: string) =>
    approval.envelope
      .filter((cell) =>
        cell.deployments?.some((member) => member.provider === provider),
      )
      .reduce(
        (sum, cell) =>
          sum + cell.clientRequests * (cell.nativeAttemptsPerRequest ?? 0),
        0,
      );
  const deny = () => {
    stopped = true;
    return { refuse: "record-scope-not-approved" };
  };
  const captureRequest: NonNullable<TargetOptions["captureRequest"]> = async (
    request,
    next,
  ) => {
    if (request.method === "GET" || request.method === "HEAD") return next();
    const id = request.headers.get("x-tokedex-record-cell");
    // Maintained preflight sends admission-only negative probes without a cell.
    // If one ever selects a route, the observer below trips before any forward.
    if (id === null) return next();
    const cell = scope.cells.find((cell) => cell.id === id);
    const envelope = approval.envelope.find((entry) => entry.cellId === id);
    const refuse = () => {
      deny();
      return new Response("record scope request refused", { status: 403 });
    };
    if (
      stopped ||
      now() >= Date.parse(approval.expiresAt) ||
      !cell ||
      !envelope
    )
      return refuse();
    let body: unknown;
    try {
      body = await request.clone().json();
    } catch {
      return refuse();
    }
    const model = isRecord(body) ? body.model : undefined;
    const path = new URL(request.url).pathname;
    const expectedPath =
      cell.protocol === "responses"
        ? "/v1/responses"
        : cell.protocol === "chat-completions"
          ? "/v1/chat/completions"
          : cell.protocol === "messages"
            ? "/v1/messages"
            : `/v1/models/${encodeURIComponent(cell.slug)}:generateContent`;
    if (
      path !== expectedPath ||
      (cell.protocol !== "generate-content" &&
        model !== (indexRecord ? envelope.requestModel : cell.slug))
    )
      return refuse();
    const count = (requests.get(cell.id) ?? 0) + 1;
    requests.set(cell.id, count);
    if (count > envelope.clientRequests) return refuse();
    if (
      indexRecord &&
      cell.scenario === "non-agent-transcript-replay" &&
      count > 1 &&
      (!transcriptResponses.has(cell.id) ||
        !isDeepStrictEqual(
          body,
          secondReplayBody(
            { ...cell, slug: envelope.requestModel! },
            transcriptResponses.get(cell.id),
          ),
        ))
    )
      return refuse();
    if (
      cell.scenario === "non-agent-native-continuation" &&
      count > 1 &&
      (!isRecord(body) ||
        body.input !== REPLAY_QUESTION ||
        !responseIds.has(cell.id) ||
        body.previous_response_id !== responseIds.get(cell.id))
    )
      return refuse();
    return context.run({ cellId: cell.id, selections: 0 }, async () => {
      const response = await next();
      if (response.status >= 400) stopped = true;
      else if (
        indexRecord &&
        cell.scenario === "non-agent-transcript-replay" &&
        count === 1
      ) {
        const answer: unknown = await response
          .clone()
          .json()
          .catch(() => null);
        if (!isRecord(answer)) return refuse();
        transcriptResponses.set(cell.id, answer);
      } else if (
        cell.scenario === "non-agent-native-continuation" &&
        count === 1
      ) {
        const answer: unknown = await response
          .clone()
          .json()
          .catch(() => null);
        if (!isRecord(answer) || typeof answer.id !== "string" || !answer.id)
          return refuse();
        responseIds.set(cell.id, answer.id);
      }
      return response;
    });
  };
  const captureObserver: NonNullable<TargetOptions["captureObserver"]> = (
    event,
  ) => {
    if (event.stage !== "route-select") return;
    const active = context.getStore();
    if (
      !active ||
      ++active.selections !== 1 ||
      event.attempt !== 0 ||
      event.routeIndex !== 0
    ) {
      deny();
      return;
    }
    pending.push({
      cellId: active.cellId,
      deploymentId: event.route.deploymentId,
    });
  };
  return {
    captureRequest,
    captureObserver,
    beforeForward(exchange: CaptureExchange) {
      if (stopped || bound) return deny();
      const key = classifyExchange(exchange.wire, exchange.body);
      const index = pending.findIndex((entry) =>
        needs.some(
          (need) =>
            need.cellId === entry.cellId &&
            need.model === exchange.requestModel &&
            need.tuple.provider === exchange.provider &&
            need.tuple.wire === exchange.wire &&
            need.tuple.key === key,
        ),
      );
      if (index < 0) return deny();
      const selected = pending.splice(index, 1)[0];
      if (
        !approval.envelope
          .find((entry) => entry.cellId === selected.cellId)
          ?.deployments?.some(
            (member) =>
              member.deploymentId === selected.deploymentId &&
              member.provider === exchange.provider &&
              member.model === exchange.requestModel,
          )
      )
        return deny();
      const cell = scope.cells.find((cell) => cell.id === selected.cellId);
      if (!cell) return deny();
      const step = steps.get(cell.id) ?? 0;
      const keys = cellFixtureKeys(cell);
      const known = plan.cells.find((entry) => entry.cellId === cell.id)
        ?.knownNativeRequests[0];
      const fixed = (body: Record<string, unknown>) => {
        const result = { ...body };
        delete result.input;
        delete result.previous_response_id;
        return result;
      };
      if (indexRecord) {
        const member = readCatalogue(cataloguePath).compiled.deployments.find(
          (member) => member.deploymentId === selected.deploymentId,
        );
        const nativePath =
          exchange.wire === "messages"
            ? "/v1/messages"
            : exchange.wire === "responses"
              ? "/v1/responses"
              : exchange.wire === "chat-completions"
                ? "/v1/chat/completions"
                : undefined;
        const expectedKey = keys[Math.min(step, keys.length - 1)];
        if (
          !member ||
          !nativePath ||
          key !== expectedKey ||
          exchange.host !== new URL(member.providerApiOrigin).host ||
          exchange.path !== nativePath ||
          (step === 0 &&
            known &&
            !isDeepStrictEqual(exchange.body, known.reservation.body)) ||
          (cell.client === "curl" && !known)
        )
          return deny();
      } else if (boundedAgentCell(scope, cell)) {
        const bounds = scope.recordBounds;
        // No first body is known; the declared bounds hold every forward
        // instead, once nothing in the body bills beyond them.
        const member = readCatalogue(cataloguePath).compiled.deployments.find(
          (member) => member.deploymentId === selected.deploymentId,
        );
        const origin = member && new URL(member.providerApiOrigin);
        const native =
          origin &&
          matchProviderWire(new URL(exchange.path, origin), exchange.host);
        if (
          !bounds ||
          !origin ||
          exchange.host !== origin.host ||
          !exchange.path.startsWith(origin.pathname.replace(/\/?$/u, "/")) ||
          native?.entry.provider !== exchange.provider ||
          native.entry.wire !== exchange.wire ||
          (native.match.model !== undefined &&
            native.match.model !== exchange.requestModel) ||
          unboundedBilling(
            exchange.wire,
            exchange.body,
            bounds.maxOutputTokens,
            bounds.hostedCalls,
          ) !== undefined
        )
          return deny();
        const call = {
          provider: exchange.provider,
          wire: exchange.wire,
          model: exchange.requestModel,
          body: exchange.body,
          bodyBytes: 0,
        };
        const card = cardFor(call);
        try {
          if (!card) throw new Error("no guard price");
          extraHold(call, card);
        } catch {
          return deny();
        }
      } else if (
        !known ||
        keys[step] !== key ||
        exchange.host !== known.providerHost ||
        exchange.path !== known.providerPath ||
        (step === 0 &&
          !isDeepStrictEqual(exchange.body, known.reservation.body)) ||
        (step > 0 &&
          (cell.scenario !== "non-agent-native-continuation" ||
            exchange.wire !== "responses" ||
            !isDeepStrictEqual(
              fixed(exchange.body),
              fixed(known.reservation.body),
            )))
      )
        return deny();
      steps.set(cell.id, step + 1);
      bound = { ...structuredClone(exchange), cellId: cell.id };
      return undefined;
    },
    spend: {
      async reserve(call: SpendCall) {
        const expected = bound;
        bound = undefined;
        const previous = reservations;
        let release!: () => void;
        reservations = new Promise<void>((resolve) => {
          release = resolve;
        });
        await previous;
        try {
          if (
            stopped ||
            !expected ||
            now() >= Date.parse(approval.expiresAt) ||
            call.provider !== expected.provider ||
            call.wire !== expected.wire ||
            call.model !== expected.requestModel ||
            JSON.stringify(call.body) !== JSON.stringify(expected.body)
          ) {
            deny();
            return { refused: "record-scope-reservation-drift" };
          }
          try {
            const cell = scope.cells.find(
              (cell) => cell.id === expected.cellId,
            );
            if (!cell) throw new Error("unknown cell");
            const bounds = boundedAgentCell(scope, cell)
              ? scope.recordBounds
              : undefined;
            if (bounds && call.bodyBytes > bounds.maxRequestBytes)
              throw new Error("request bytes");
            const preview = indexRecord
              ? previewReservation(call, prices)
              : bounds
                ? previewReservation(call, prices, bounds.maxOutputTokens)
                : nativeReservation(call, prices);
            const card = bounds ? cardFor(call) : undefined;
            const hold = Math.max(
              preview.holdUsd,
              (card &&
                extraHold(
                  {
                    ...call,
                    bodyBytes: Math.max(call.bodyBytes, preview.bodyBytes),
                  },
                  card,
                )) ??
                0,
            );
            const carried = hostedToolTypes(call.wire, call.body).length > 0;
            const liability = spend.ledger();
            if (
              liability.calls.filter(
                (entry) => entry.provider === call.provider,
              ).length >= providerForwardLimit(call.provider)
            )
              throw new Error("provider forwards");
            const providerUsd =
              liability.calls
                .filter((entry) => entry.provider === call.provider)
                .reduce((sum, entry) => sum + entry.usd, 0) +
              approval.providerPriorUsd[call.provider] +
              hold;
            if (providerUsd > approval.providerStopsUsd[call.provider])
              throw new Error("provider stop");
            const ticket = await spend.reserve(call);
            if ("refused" in ticket) {
              deny();
              return ticket;
            }
            return {
              ...ticket,
              async settle(...args: Parameters<typeof ticket.settle>) {
                if (
                  args[0] >= 400 ||
                  (bounds &&
                    hostedCallsExceed(
                      args[1],
                      bounds.hostedCalls ?? {},
                      carried,
                    ))
                )
                  deny();
                return ticket.settle(...args);
              },
            };
          } catch {
            deny();
            return { refused: "record-scope-budget-stop" };
          }
        } finally {
          release();
        }
      },
    } satisfies SpendGuard,
  };
}
