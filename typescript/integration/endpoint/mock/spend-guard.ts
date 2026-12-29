// The spend guard every live record run passes its provider calls through.
// Each call holds its worst-case cost at the sealed list prices before it is
// forwarded, and the hold is written to the run's ledger at once. The
// provider's reported usage then replaces the hold. A call reporting no usage
// (a failure, a broken stream, an answer that did not parse) is charged its
// whole hold, and a hold a crashed command never settled counts as spent.
//
// The worst case: a token per request byte at the highest input rate, plus
// the request's output cap. No tokenizer makes more than one token of a byte,
// and the request's JSON framing outweighs the chat template it becomes, so
// the reported prompt tokens stay under it; a call reporting no usage is then
// charged a true upper bound. A request that sets no cap is forwarded with
// GUARD_OUTPUT_CAP set in the field the gateway itself uses, so the provider
// enforces the cap the hold assumes; the recording keeps the gateway's body.
// AA_ROUTER_SPEND_GUARD_OUTPUT_CAP replaces GUARD_OUTPUT_CAP for a run whose
// provider refuses a smaller cap (a thinking budget above it, say); the hold
// is then the worst case at that cap.
// A run with its own output cap sets that instead, and lowers any higher cap
// to it. Gemini's output is held twice over, for thoughts.
// AA_ROUTER_SPEND_GUARD_OUTPUT_RESERVE holds every call at that many output
// tokens (a model's whole context, say) whatever cap it states, without
// changing the body it forwards: for a host that may not enforce the cap, so
// no call can cost more than its hold.
//
// A call whose hold alone would take settled spend past the stop is refused,
// and so is every call after it. A call that fits only once the calls in
// flight settle waits for them. So the run never spends past the stop unless a
// call costs more than its hold.
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { SpendCall, SpendGuard } from "@tokedex/llm-replay";
import {
  OPENAI_COMPATIBLE_HOSTS,
  openAiCompatibleHost,
} from "@tokedex/openai-compatible";
import {
  AZURE_MESSAGES_HOST,
  BEDROCK_MESSAGES_HOST,
  MESSAGES_HOSTS,
} from "@tokedex/provider-configuration/messages-hosts";
import {
  BEDROCK_CONVERSE_HOST,
  BEDROCK_RUNTIME_CHAT_HOST,
} from "@tokedex/provider-configuration/bedrock-hosts";
import { RESPONSES_HOSTS } from "@tokedex/provider-configuration/responses-hosts";
import {
  VERTEX_CHAT_HOST,
  VERTEX_GENERATE_CONTENT_HOST,
  VERTEX_MESSAGES_HOST,
} from "@tokedex/provider-configuration/vertex-hosts";
import {
  HOSTED_TOOLS,
  type HostedTool,
  cardInputOf,
  compilePriceCard,
  MAX_PRICED_TOKENS,
  priceUsage,
  type PriceCard,
  type PriceRates,
  type PricedUsage,
} from "@tokedex/provider-configuration/pricing";

import { readCatalogue } from "../config/catalogue.ts";
import { CATALOGUE_PATH } from "../config/paths.ts";

const GUARD_OUTPUT_CAP = 16_000;
const SPEND_LEDGER_ENV = "AA_ROUTER_SPEND_LEDGER";
const SPEND_STOP_ENV = "AA_ROUTER_SPEND_STOP_USD";
const GUARD_OUTPUT_CAP_ENV = "AA_ROUTER_SPEND_GUARD_OUTPUT_CAP";
const GUARD_OUTPUT_RESERVE_ENV = "AA_ROUTER_SPEND_GUARD_OUTPUT_RESERVE";

type LedgerEntry = {
  id: number;
  at: string;
  provider: string;
  model: string | null;
  status: number | null;
  usd: number;
  /** The worst case the call was held at; the fold reports usage above it. */
  holdUsd?: number;
  /** The guard set its own output cap on the forwarded body. */
  injectedCap?: boolean;
  /** The guard lowered the request's own cap to the run's output cap. */
  clampedCap?: { held: number; stated: number };
  /**
   * `held`: in flight in this command. `orphaned`: held by a command that
   * ended before it settled, charged its hold. `usage` or `hold`: settled.
   */
  basis: "held" | "orphaned" | "usage" | "hold" | "refused";
};

type Ledger = {
  schema: "aa-router.live-spend-ledger/v1";
  stopUsd: number;
  maxForwardCalls?: number;
  maxRequestBytes?: number;
  maxOutputTokens?: number;
  tripped: boolean;
  calls: LedgerEntry[];
};

// The sealed Endpoint each recorded provider wire is priced under.
const ENDPOINT_PREFIX: Readonly<Record<string, string>> = Object.freeze({
  "openai/responses": "openai-responses",
  "openai/chat-completions": "openai-chat-completions",
  "anthropic/messages": "anthropic-messages",
  "google/generate-content": "google-generate-content",
  "cohere/chat": "cohere-chat",
  [`${VERTEX_GENERATE_CONTENT_HOST.providerId}/generate-content`]: `${VERTEX_GENERATE_CONTENT_HOST.providerId}-generate-content`,
  [`${VERTEX_MESSAGES_HOST.providerId}/messages`]: `${VERTEX_MESSAGES_HOST.providerId}-messages`,
  [`${VERTEX_CHAT_HOST.providerId}/chat-completions`]: `${VERTEX_CHAT_HOST.providerId}-chat-completions`,
  [`${AZURE_MESSAGES_HOST.providerId}/messages`]:
    AZURE_MESSAGES_HOST.providerApiId,
  // Azure OpenAI's Responses API, on the resource of Azure's Chat row.
  [`${AZURE_MESSAGES_HOST.providerId}/responses`]: `${AZURE_MESSAGES_HOST.providerId}-responses`,
  [`${BEDROCK_MESSAGES_HOST.providerId}/messages`]:
    BEDROCK_MESSAGES_HOST.providerApiId,
  [`${BEDROCK_CONVERSE_HOST.providerId}/converse`]:
    BEDROCK_CONVERSE_HOST.providerApiId,
  // Each Responses host row's own ProviderAPI: Bedrock Runtime's, Nebius's.
  ...Object.fromEntries(
    RESPONSES_HOSTS.map((host) => [
      `${host.providerId}/responses`,
      host.providerApiId,
    ]),
  ),
  ...Object.fromEntries(
    OPENAI_COMPATIBLE_HOSTS.flatMap((host) =>
      ["chat-completions", ...("responses" in host ? ["responses"] : [])].map(
        (wire) => [`${host.providerId}/${wire}`, `${host.providerId}-${wire}`],
      ),
    ),
  ),
  ...Object.fromEntries(
    MESSAGES_HOSTS.map((host) => [
      `${host.providerId}/messages`,
      `${host.providerId}-messages`,
    ]),
  ),
});

// A wire some provider serves on more than one ProviderAPI: Vertex's Chat
// at its global and its regional address. A model is on one of them.
const ALTERNATE_ENDPOINT_PREFIXES: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    [`${VERTEX_CHAT_HOST.providerId}/chat-completions`]: [
      `${VERTEX_CHAT_HOST.providerId}-regional-chat-completions`,
    ],
    // Bedrock's Chat on Runtime beside Mantle.
    [`${BEDROCK_RUNTIME_CHAT_HOST.providerId}/chat-completions`]: [
      BEDROCK_RUNTIME_CHAT_HOST.providerApiId,
    ],
  });

/** The sealed Endpoint the guard prices a call under: with prices, the one of its wire's ProviderAPIs that serves the model. */
function guardEndpoint(
  call: {
    readonly provider: string;
    readonly wire: string;
    readonly model?: SpendCall["model"];
  },
  prices?: ReadonlyMap<string, PriceCard>,
): string {
  const key = `${call.provider}/${call.wire}`;
  const candidates = [
    ENDPOINT_PREFIX[key] ?? "?",
    ...(ALTERNATE_ENDPOINT_PREFIXES[key] ?? []),
  ].map((prefix) => `${prefix}--${call.model ?? "?"}`);
  return (
    candidates.find((endpoint) => prices?.has(endpoint) === true) ??
    candidates[0]!
  );
}

function sealedPrices(path = CATALOGUE_PATH): ReadonlyMap<string, PriceCard> {
  const artifact = readCatalogue(path).modelMetadata;
  if (artifact === undefined) {
    throw new Error(`the catalogue at ${path} has no model metadata section`);
  }
  return new Map(
    artifact.endpoints.map((entry) => [
      entry.endpointId,
      compilePriceCard(cardInputOf(entry.prices), entry.endpointId),
    ]),
  );
}

const usdFromPico = (pico: bigint) => Number(pico) / 1e12;

// Transform every tier, so priceUsage still selects by gross input.
function conservativeCard(card: PriceCard, hold = false): PriceCard {
  const rates = (rate: PriceRates): PriceRates => ({
    ...rate,
    ...(hold && rate.reasoningOutput > rate.output
      ? { output: rate.reasoningOutput }
      : {}),
    input: (hold
      ? [rate.input, rate.cachedInput, rate.cacheWrite, rate.cacheWriteLong]
      : [rate.input, rate.cacheWrite]
    ).reduce((max, value) => (value > max ? value : max)),
  });
  return {
    ...card,
    base: rates(card.base),
    tiers: card.tiers.map((tier) => ({
      ...rates(tier),
      aboveInputTokens: tier.aboveInputTokens,
    })),
  };
}

// The TTLs Bedrock names in a Converse answer's usage.cacheDetails.
const CONVERSE_CACHE_TTL_SECONDS: ReadonlyMap<unknown, number> = new Map([
  ["5m", 300],
  ["1h", 3600],
]);

const count = (value: unknown) =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= MAX_PRICED_TOKENS
    ? value
    : undefined;

// Missing optional counts mean zero; malformed counts must retain the hold.
const optionalCount = (value: unknown) =>
  value === undefined ? undefined : (count(value) ?? Number.NaN);

function field(value: unknown, ...path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

// Where each wire's request states its output cap, as the gateway sends it.
const OUTPUT_CAP_FIELD: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    responses: ["max_output_tokens"],
    "chat-completions": ["max_completion_tokens"],
    messages: ["max_tokens"],
    chat: ["max_tokens"],
    converse: ["inferenceConfig", "maxTokens"],
    "generate-content": ["generationConfig", "maxOutputTokens"],
  });

// A Chat host that reads its cap from another field ignores
// max_completion_tokens, so only that field caps the call.
function outputCapPath(call: SpendCall) {
  const hostField =
    call.wire === "chat-completions"
      ? openAiCompatibleHost(call.provider)?.maxTokensField
      : undefined;
  return hostField === undefined ? OUTPUT_CAP_FIELD[call.wire] : [hostField];
}

// The cap fields the host reads. Chat hosts that read max_completion_tokens
// also read max_tokens.
function readCapFields(call: SpendCall) {
  const path = outputCapPath(call);
  if (path === undefined)
    throw new Error(`no output cap field for the ${call.wire} wire`);
  return path[0] === "max_completion_tokens" ? [path, ["max_tokens"]] : [path];
}

function setField(
  body: Record<string, unknown>,
  path: readonly string[],
  value: number,
) {
  let target = body;
  for (const key of path.slice(0, -1)) {
    const next = target[key];
    target[key] =
      typeof next === "object" && next !== null && !Array.isArray(next)
        ? next
        : {};
    target = target[key] as Record<string, unknown>;
  }
  target[path.at(-1)!] = value;
}

/**
 * The output cap a call is held at, and the body to forward: the request's
 * own cap, or `injectedCap` (GUARD_OUTPUT_CAP unless the run sets another)
 * set on a copy when it sets none. Chat hosts
 * that read max_completion_tokens also read max_tokens, so a request stating
 * either keeps it.
 *
 * With a ceiling, a missing cap is set to the ceiling instead, and every cap
 * field above it (on Chat, both max_completion_tokens and max_tokens) is
 * lowered to it; `stated` then keeps the request's own cap.
 */
function cappedCall(
  call: SpendCall,
  ceiling?: number,
  injectedCap: number = GUARD_OUTPUT_CAP,
): {
  cap: number;
  forward?: Record<string, unknown>;
  stated?: number;
} {
  const read = readCapFields(call);
  if (ceiling !== undefined && !((count(ceiling) ?? 0) > 0))
    throw new Error("unsupported output cap ceiling");
  const fields =
    ceiling !== undefined && call.wire === "chat-completions"
      ? [
          ...read,
          ...[["max_completion_tokens"], ["max_tokens"]].filter(
            (extra) => !read.some((path) => path.join() === extra.join()),
          ),
        ]
      : read;
  for (const path of fields) {
    const value = field(call.body, ...path);
    if (value !== undefined && count(value) === undefined)
      throw new Error("unsupported output cap");
  }
  const values = read.flatMap((path) => {
    const value = count(field(call.body, ...path));
    return value === undefined ? [] : [value];
  });
  const stated =
    ceiling === undefined || values.length === 0
      ? values[0]
      : Math.max(...values);
  const over =
    ceiling === undefined
      ? []
      : fields.filter(
          (path) => (count(field(call.body, ...path)) ?? 0) > ceiling,
        );
  if (stated !== undefined && over.length === 0) return { cap: stated };
  const forward = structuredClone(call.body);
  for (const path of over) setField(forward, path, ceiling!);
  if (stated === undefined) setField(forward, read[0]!, ceiling ?? injectedCap);
  const cap =
    stated === undefined
      ? (ceiling ?? injectedCap)
      : Math.min(stated, ceiling!);
  return {
    cap,
    forward,
    ...(stated !== undefined && stated > cap ? { stated } : {}),
  };
}

/**
 * The most a call can cost at these prices, given the output cap it is held
 * at: a token per request byte, and the cap.
 */
function holdUsd(prices: PriceCard, call: SpendCall, cap: number) {
  const inputTokens = call.bodyBytes;
  const outputTokens = call.wire === "generate-content" ? cap * 2 : cap;
  if (
    !Number.isSafeInteger(call.bodyBytes) ||
    call.bodyBytes < 0 ||
    count(inputTokens) === undefined ||
    count(cap) === undefined ||
    count(outputTokens) === undefined
  )
    throw new Error("unsupported hold token counts");
  return usdFromPico(
    priceUsage({ inputTokens, outputTokens }, conservativeCard(prices, true)),
  );
}

/**
 * A hold priced from stated token counts rather than request bytes, at the
 * same conservative rates as holdUsd, plus each hosted call's fee.
 */
function turnHoldUsd(
  prices: PriceCard,
  usage: {
    inputTokens: number;
    outputTokens: number;
    toolCalls?: Partial<Record<HostedTool, number>>;
  },
) {
  if (
    [
      usage.inputTokens,
      usage.outputTokens,
      ...Object.values(usage.toolCalls ?? {}),
    ].some((value) => count(value) === undefined)
  )
    throw new Error("unsupported turn hold counts");
  return usdFromPico(priceUsage(usage, conservativeCard(prices, true)));
}

/** Price the recorder's received byte bound; capture supplies exact native bytes. */
function previewReservation(
  call: SpendCall,
  prices: ReadonlyMap<string, PriceCard> = sealedPrices(),
  outputCeiling?: number,
  injectedCap: number = GUARD_OUTPUT_CAP,
) {
  const endpoint = guardEndpoint(call, prices);
  const price = prices.get(endpoint);
  if (price === undefined) throw new Error(`no guard price for ${endpoint}`);
  if (!Number.isSafeInteger(call.bodyBytes) || call.bodyBytes < 0)
    throw new Error("unsupported received byte count");
  const capped = cappedCall(call, outputCeiling, injectedCap);
  const body = capped.forward ?? call.body;
  const serializedBody = JSON.stringify(body);
  const bodyBytes = Buffer.byteLength(serializedBody, "utf8");
  return {
    endpoint,
    body,
    serializedBody,
    bodyBytes,
    holdUsd: holdUsd(
      price,
      { ...call, bodyBytes: Math.max(call.bodyBytes, bodyBytes) },
      capped.cap,
    ),
    injectedCap: readCapFields(call).every(
      (path) => field(call.body, ...path) === undefined,
    ),
    ...(capped.stated === undefined
      ? {}
      : { clampedCap: { held: capped.cap, stated: capped.stated } }),
  };
}

/**
 * The hosted calls a Responses answer reports, one `<tool>_call` output item
 * each, or undefined when its output is not a list.
 */
function hostedCallCounts(body: unknown) {
  const output = field(body, "output");
  if (!Array.isArray(output)) return undefined;
  const counts: Partial<Record<HostedTool, number>> = {};
  for (const item of output) {
    const type = String(field(item, "type") ?? "");
    const tool = type.endsWith("_call") ? type.slice(0, -5) : "";
    if ((HOSTED_TOOLS as readonly string[]).includes(tool))
      counts[tool as HostedTool] = (counts[tool as HostedTool] ?? 0) + 1;
  }
  return counts;
}

/** A call's cost from the usage its provider reported, or undefined. */
function usageUsd(wire: string, prices: PriceCard, body: unknown) {
  let usage: PricedUsage;
  if (wire === "responses") {
    const input = count(field(body, "usage", "input_tokens"));
    const output = count(field(body, "usage", "output_tokens"));
    if (input === undefined || output === undefined) return undefined;
    const hits =
      optionalCount(
        field(body, "usage", "input_tokens_details", "cached_tokens"),
      ) ?? 0;
    // Each hosted call's fee, which the reported tokens leave out.
    const toolCalls =
      field(body, "output") === undefined ? {} : hostedCallCounts(body);
    if (toolCalls === undefined) return undefined;
    usage = {
      inputTokens: input,
      outputTokens: output,
      cachedInputTokens: hits,
      ...(Object.keys(toolCalls).length ? { toolCalls } : {}),
    };
  } else if (wire === "chat-completions") {
    const input = count(field(body, "usage", "prompt_tokens"));
    let output = count(field(body, "usage", "completion_tokens"));
    if (input === undefined || output === undefined) return undefined;
    const total = optionalCount(field(body, "usage", "total_tokens"));
    if (total !== undefined) {
      if (count(total) === undefined) return undefined;
      // Totals cover both bundled and additive reasoning on chat wires.
      output = Math.max(output, total - input);
    }
    const hits =
      optionalCount(
        field(body, "usage", "prompt_tokens_details", "cached_tokens"),
      ) ?? 0;
    usage = {
      inputTokens: input,
      outputTokens: output,
      cachedInputTokens: hits,
    };
  } else if (wire === "messages") {
    const input = count(field(body, "usage", "input_tokens"));
    const output = count(field(body, "usage", "output_tokens"));
    if (input === undefined || output === undefined) return undefined;
    const reads =
      optionalCount(field(body, "usage", "cache_read_input_tokens")) ?? 0;
    const writes =
      optionalCount(field(body, "usage", "cache_creation_input_tokens")) ?? 0;
    const short = optionalCount(
      field(body, "usage", "cache_creation", "ephemeral_5m_input_tokens"),
    );
    const long = optionalCount(
      field(body, "usage", "cache_creation", "ephemeral_1h_input_tokens"),
    );
    if (
      [short, long].some(
        (value) => value !== undefined && count(value) === undefined,
      )
    )
      return undefined;
    usage = {
      inputTokens: input + reads + writes,
      outputTokens: output,
      cachedInputTokens: reads,
      cacheCreationInputTokens: writes,
      ...(short === undefined || long === undefined
        ? {}
        : {
            cacheCreationByTtl: [
              { ttlSeconds: 300, tokens: short },
              { ttlSeconds: 3600, tokens: long },
            ],
          }),
    };
  } else if (wire === "converse") {
    // Converse counts cache reads and writes apart from inputTokens.
    const input = count(field(body, "usage", "inputTokens"));
    const output = count(field(body, "usage", "outputTokens"));
    if (input === undefined || output === undefined) return undefined;
    const reads =
      optionalCount(field(body, "usage", "cacheReadInputTokens")) ?? 0;
    const writes =
      optionalCount(field(body, "usage", "cacheWriteInputTokens")) ?? 0;
    // Each write's TTL, so one-hour writes settle at the long-write rate. An
    // unreadable breakdown or an unknown TTL keeps the whole hold.
    const details = field(body, "usage", "cacheDetails");
    let byTtl: { ttlSeconds: number; tokens: number }[] | undefined;
    if (details !== undefined) {
      if (!Array.isArray(details)) return undefined;
      byTtl = [];
      for (const detail of details) {
        // Only the exact TTL strings: never a coerced value or an inherited key.
        const ttlSeconds = CONVERSE_CACHE_TTL_SECONDS.get(field(detail, "ttl"));
        const tokens = count(field(detail, "inputTokens"));
        if (ttlSeconds === undefined || tokens === undefined) return undefined;
        byTtl.push({ ttlSeconds, tokens });
      }
      // A breakdown that doesn't account for exactly the reported writes keeps the hold.
      if (byTtl.reduce((sum, entry) => sum + entry.tokens, 0) !== writes)
        return undefined;
    }
    usage = {
      inputTokens: input + reads + writes,
      outputTokens: output,
      cachedInputTokens: reads,
      cacheCreationInputTokens: writes,
      ...(byTtl === undefined ? {} : { cacheCreationByTtl: byTtl }),
    };
  } else if (wire === "chat") {
    // Cohere separates model usage from billed units. Keep the hold if
    // the bill is missing, invalid or includes a fee we cannot settle.
    const billed = field(body, "usage", "billed_units");
    const input = count(field(billed, "input_tokens"));
    const output = count(field(billed, "output_tokens"));
    if (
      input === undefined ||
      output === undefined ||
      typeof billed !== "object" ||
      billed === null ||
      Object.keys(billed).some(
        (key) =>
          !["input_tokens", "output_tokens"].includes(key) &&
          field(billed, key) !== 0,
      )
    )
      return undefined;
    usage = { inputTokens: input, outputTokens: output };
  } else if (wire === "generate-content") {
    const input = count(field(body, "usageMetadata", "promptTokenCount"));
    // Gemini leaves a zero count out: an empty answer reports no candidates.
    if (input === undefined) return undefined;
    const candidates =
      optionalCount(field(body, "usageMetadata", "candidatesTokenCount")) ?? 0;
    const hits =
      optionalCount(field(body, "usageMetadata", "cachedContentTokenCount")) ??
      0;
    const thoughts =
      optionalCount(field(body, "usageMetadata", "thoughtsTokenCount")) ?? 0;
    usage = {
      inputTokens: input,
      outputTokens: candidates + thoughts,
      cachedInputTokens: hits,
    };
  } else {
    return undefined;
  }
  if (
    [
      usage.inputTokens,
      usage.outputTokens,
      usage.cachedInputTokens ?? 0,
      usage.cacheCreationInputTokens ?? 0,
    ].some((value) => count(value) === undefined) ||
    (usage.cachedInputTokens ?? 0) + (usage.cacheCreationInputTokens ?? 0) >
      usage.inputTokens
  )
    return undefined;
  return usdFromPico(
    priceUsage(
      usage,
      wire === "responses" || wire === "chat-completions"
        ? conservativeCard(prices)
        : prices,
    ),
  );
}

function readLedger(path: string, stopUsd: number): Ledger {
  if (!existsSync(path)) {
    return {
      schema: "aa-router.live-spend-ledger/v1",
      stopUsd,
      tripped: false,
      calls: [],
    };
  }
  const ledger = JSON.parse(readFileSync(path, "utf8")) as Ledger;
  if (
    ledger.schema !== "aa-router.live-spend-ledger/v1" ||
    ledger.stopUsd !== stopUsd
  ) {
    throw new Error(`the spend ledger ${path} belongs to another stop`);
  }
  // A hold an earlier command never settled may have been spent.
  for (const entry of ledger.calls)
    if (entry.basis === "held") entry.basis = "orphaned";
  return ledger;
}

/** Spend no call in flight here can lower: everything but this command's holds. */
function settledUsd(ledger: Ledger) {
  return ledger.calls.reduce(
    (sum, entry) => sum + (entry.basis === "held" ? 0 : entry.usd),
    0,
  );
}

function heldUsd(ledger: Ledger) {
  return ledger.calls.reduce(
    (sum, entry) => sum + (entry.basis === "held" ? entry.usd : 0),
    0,
  );
}

/** The spend guard of one live run, sharing its ledger with the run's other commands. */
function createSpendGuard({
  ledgerPath,
  stopUsd,
  maxForwardCalls,
  maxRequestBytes,
  maxOutputTokens,
  injectedOutputCap = GUARD_OUTPUT_CAP,
  extraHold,
  prices = sealedPrices(),
}: {
  ledgerPath: string;
  stopUsd: number;
  /** Bounded runs serialize forwards; all existing ledger attempts count. One process only. */
  maxForwardCalls?: number | undefined;
  /** The final UTF-8 JSON, including injected cap and replay history. */
  maxRequestBytes?: number | undefined;
  /** Every forwarded body's output cap: a missing cap is set to it, a higher one lowered. */
  maxOutputTokens?: number | undefined;
  /** The cap set on a forwarded body that states none, and its hold's output. */
  injectedOutputCap?: number | undefined;
  /**
   * A larger hold a call needs beyond its bytes and output cap, priced at
   * its card and its final bytes; a throw refuses the call.
   */
  extraHold?:
    ((call: SpendCall, prices: PriceCard) => number | undefined) | undefined;
  prices?: ReadonlyMap<string, PriceCard> | undefined;
}): SpendGuard & {
  ledger(): Ledger & { settledUsd: number; heldUsd: number };
} {
  if (!Number.isFinite(stopUsd) || stopUsd <= 0) {
    throw new Error("the spend stop must be a positive number of dollars");
  }
  const ledger = readLedger(ledgerPath, stopUsd);
  for (const [name, value] of Object.entries({
    maxForwardCalls,
    maxRequestBytes,
    maxOutputTokens,
  })) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0))
      throw new Error(`${name} must be a positive safe integer`);
    const key = name as
      "maxForwardCalls" | "maxRequestBytes" | "maxOutputTokens";
    if (ledger[key] !== undefined && ledger[key] !== value)
      throw new Error(`the spend ledger belongs to another ${name} bound`);
    if (value !== undefined) ledger[key] = value;
  }
  let nextId =
    ledger.calls.reduce((max, entry) => Math.max(max, entry.id ?? 0), 0) + 1;
  let writes: Promise<void> = Promise.resolve();
  const persist = () => {
    const snapshot = `${JSON.stringify(ledger, null, 2)}\n`;
    writes = writes.then(async () => {
      await mkdir(dirname(ledgerPath), { recursive: true });
      await writeFile(`${ledgerPath}.tmp`, snapshot, { mode: 0o600 });
      await rename(`${ledgerPath}.tmp`, ledgerPath);
    });
    return writes;
  };
  // Calls waiting for room, woken whenever a call settles.
  let wake: () => void = () => undefined;
  let settledSignal = new Promise<void>((resolve) => {
    wake = resolve;
  });
  const dollars = (value: number) => `$${value.toFixed(2)}`;
  const entry = (
    call: SpendCall,
    usd: number,
    basis: LedgerEntry["basis"],
  ): LedgerEntry => ({
    id: nextId++,
    at: new Date().toISOString(),
    provider: call.provider,
    model: call.model ?? null,
    status: null,
    usd,
    basis,
  });
  const refuse = async (call: SpendCall, reason: string) => {
    ledger.tripped = true;
    ledger.calls.push(entry(call, 0, "refused"));
    await persist();
    return {
      refused: `live spend guard: ${reason}; no further provider calls`,
    };
  };
  function spendRoom(hold: number): { refusal?: string; ready: boolean } {
    if (ledger.tripped)
      return {
        refusal: `the ${dollars(stopUsd)} stop was reached`,
        ready: false,
      };
    if (maxForwardCalls !== undefined && ledger.calls.length >= maxForwardCalls)
      return {
        refusal: `the cumulative ${maxForwardCalls} forward-call bound was reached`,
        ready: false,
      };
    const settled = settledUsd(ledger);
    if (settled + hold > stopUsd)
      return {
        refusal: `${dollars(settled)} settled + this call's worst case ${dollars(hold)} would pass the ${dollars(stopUsd)} stop`,
        ready: false,
      };
    const serialRoom =
      maxForwardCalls === undefined ||
      !ledger.calls.some((entry) => entry.basis === "held");
    return { ready: serialRoom && settled + heldUsd(ledger) + hold <= stopUsd };
  }
  function boundedReservation(call: SpendCall, price: PriceCard) {
    let extra: number | undefined;
    try {
      const preview = previewReservation(
        call,
        prices,
        maxOutputTokens,
        injectedOutputCap,
      );
      if (maxRequestBytes !== undefined && preview.bodyBytes > maxRequestBytes)
        return {
          refusal: `final native request exceeds ${maxRequestBytes} bytes`,
        };
      try {
        extra = extraHold?.(
          { ...call, bodyBytes: Math.max(call.bodyBytes, preview.bodyBytes) },
          price,
        );
      } catch (error) {
        return { refusal: (error as Error).message };
      }
      return {
        forward: preview.body === call.body ? undefined : preview.body,
        serializedBody: preview.serializedBody,
        hold: Math.max(preview.holdUsd, extra ?? 0),
        injectedCap: preview.injectedCap,
        clampedCap: preview.clampedCap,
      };
    } catch {
      return { refusal: "unsupported output cap or hold token counts" };
    }
  }
  return {
    ledger: () => ({
      ...structuredClone(ledger),
      settledUsd: settledUsd(ledger),
      heldUsd: heldUsd(ledger),
    }),
    async reserve(call) {
      if (ledger.tripped)
        return refuse(call, `the ${dollars(stopUsd)} stop was reached`);
      const endpoint = guardEndpoint(call, prices);
      const price = prices.get(endpoint);
      if (price === undefined)
        return refuse(call, `no guard price for ${endpoint}`);
      const reservation = boundedReservation(call, price);
      if (reservation.refusal !== undefined)
        return refuse(call, reservation.refusal);
      const { forward, serializedBody, hold, injectedCap, clampedCap } =
        reservation;
      for (;;) {
        const room = spendRoom(hold);
        if (room.refusal !== undefined) return refuse(call, room.refusal);
        if (room.ready) break;
        // Do not yield between an available slot and installing its hold.
        await settledSignal;
      }
      const held = {
        ...entry(call, hold, "held"),
        holdUsd: hold,
        injectedCap,
        ...(clampedCap === undefined ? {} : { clampedCap }),
      };
      ledger.calls.push(held);
      await persist();
      return {
        ...(forward === undefined ? {} : { forward }),
        serializedBody,
        async settle(status, body) {
          const reported =
            body === undefined ? undefined : usageUsd(call.wire, price, body);
          held.status = status;
          held.usd = reported ?? hold;
          held.basis = reported === undefined ? "hold" : "usage";
          await persist();
          const woken = wake;
          settledSignal = new Promise<void>((resolve) => {
            wake = resolve;
          });
          woken();
        },
      };
    },
  };
}

/** The run's spend guard from the launcher's environment; a live run needs one. */
function spendGuardFromEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
  bounds: {
    maxForwardCalls?: number;
    maxRequestBytes?: number;
    maxOutputTokens?: number;
    extraHold?: Parameters<typeof createSpendGuard>[0]["extraHold"];
  } = {},
  prices?: ReadonlyMap<string, PriceCard>,
) {
  const ledgerPath = environment[SPEND_LEDGER_ENV]?.trim();
  const stop = Number(environment[SPEND_STOP_ENV]);
  if (!ledgerPath || !Number.isFinite(stop) || stop <= 0) {
    throw new Error(
      `a live record run needs ${SPEND_LEDGER_ENV} and ${SPEND_STOP_ENV} (the run's shared spend ledger and its stop in dollars)`,
    );
  }
  const capText = environment[GUARD_OUTPUT_CAP_ENV]?.trim();
  const injectedOutputCap =
    capText === undefined || capText === ""
      ? GUARD_OUTPUT_CAP
      : Number(capText);
  if (!Number.isSafeInteger(injectedOutputCap) || injectedOutputCap <= 0) {
    throw new Error(
      `${GUARD_OUTPUT_CAP_ENV} must be a positive whole number of tokens`,
    );
  }
  const reserveText = environment[GUARD_OUTPUT_RESERVE_ENV]?.trim();
  const outputReserve =
    reserveText === undefined || reserveText === ""
      ? undefined
      : Number(reserveText);
  if (
    outputReserve !== undefined &&
    (!Number.isSafeInteger(outputReserve) || outputReserve <= 0)
  ) {
    throw new Error(
      `${GUARD_OUTPUT_RESERVE_ENV} must be a positive whole number of tokens`,
    );
  }
  const extraHold =
    outputReserve === undefined
      ? bounds.extraHold
      : (call: SpendCall, price: PriceCard) =>
          Math.max(
            bounds.extraHold?.(call, price) ?? 0,
            holdUsd(price, call, outputReserve),
          );
  return createSpendGuard({
    ledgerPath,
    stopUsd: stop,
    injectedOutputCap,
    maxForwardCalls: bounds.maxForwardCalls,
    maxRequestBytes: bounds.maxRequestBytes,
    maxOutputTokens: bounds.maxOutputTokens,
    extraHold,
    prices,
  });
}

export {
  GUARD_OUTPUT_CAP,
  GUARD_OUTPUT_RESERVE_ENV,
  GUARD_OUTPUT_CAP_ENV,
  SPEND_LEDGER_ENV,
  SPEND_STOP_ENV,
  cappedCall,
  createSpendGuard,
  guardEndpoint,
  holdUsd,
  hostedCallCounts,
  previewReservation,
  sealedPrices,
  spendGuardFromEnvironment,
  turnHoldUsd,
  usageUsd,
};
export type { Ledger };
