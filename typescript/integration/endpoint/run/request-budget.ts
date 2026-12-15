import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

import {
  formatProviderPin,
  PROVIDER_PIN_HEADER,
  RESPONSE_REPRESENTATION_REFUSAL,
} from "@tokedex/engine";

import { additionalTools } from "../clients/codex-code-mode.ts";
import { inspectSearch } from "./agent-provider-wire.ts";
import type { SearchLineage } from "./search-lineage.ts";
import { searchEvidence, type SearchFacts } from "./agent-search.ts";
import { pathApi } from "../../../packages/gateway-dashboard/test/agent-client-provider.mjs";
import {
  toolResults,
  type ToolResult,
  type toolCalls,
} from "./agent-tool-result.ts";
import { isCopilotChatSummary } from "../mock/classify.ts";
import { closeServer, listenLoopback } from "../targets/http.ts";
import { admissionDigest, type SentRequest } from "./model-group-admissions.ts";
import type { Route } from "../report/types.ts";
import type { IncomingHttpHeaders } from "node:http";

import type { AgentRequest } from "./search-preservation.ts";
export type { AgentRequest } from "./search-preservation.ts";
export type TargetAnswer = {
  cachedWebSearch?: true;
  agentRequest?: AgentRequest;
  results?: ToolResult[];
  calls?: ReturnType<typeof toolCalls>;
  path: string;
  status: number;
  customTools: boolean;
  searchSources?: readonly string[];
  searchAnswerHash?: string;
  searchLineage?: SearchLineage;
  searchFacts?: SearchFacts;
  copilotSummary?: true;
  route: Route;
  disclosure: "missing" | "malformed" | "present";
  /**
   * The target's whole answer reached the client: its body ended whole and
   * the client took all of it, or the client left only once it had been sent
   * the answer's success terminal. Not reset, cut short, or abandoned before
   * that.
   */
  completed: boolean;
  /**
   * A 2xx answer's own end, read from its body by its dialect: the dialect's
   * success terminal with no error frame, an error frame, or neither.
   */
  terminal?: "success" | "error" | "missing";
  /** An error answer's whole decoded body, bounded. */
  error_body?: string;
  /**
   * A whole 2xx Chat Completions answer's visible output: whether any choice
   * carried text, and the names of the tools it called in order, bounded.
   */
  output?: ChatOutput;
};

export type ChatOutput = { text: boolean; tool_calls: string[] };

/** At most this many tool names, each at most this long, are kept. */
const OUTPUT_TOOL_LIMIT = 16;
const OUTPUT_NAME_LIMIT = 128;

/** How much of a successful answer is read to find its terminal. */
const ANSWER_BODY_LIMIT = 16 * 1024 * 1024;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Whether a decoded event or body is an error, by any dialect's shape. */
function isErrorFrame(event: string | undefined, value: unknown) {
  return (
    event === "error" ||
    (isObject(value) &&
      ((value.error !== undefined && value.error !== null) ||
        value.type === "error" ||
        value.type === "response.failed" ||
        value.type === "response.error"))
  );
}

/**
 * The end a 2xx answer reached, by the dialect its path names: Messages ends
 * on `message_stop`, Chat Completions on `[DONE]`, Responses on
 * `response.completed`, and a whole JSON body on its completed shape. Any
 * error frame, even in a stream that closed cleanly, is an error.
 */
function answerTerminal(
  path: string,
  text: string | undefined,
): "success" | "error" | "missing" {
  if (text === undefined) return "missing";
  const dialect = /\/messages$/u.test(path)
    ? "messages"
    : /\/chat\/completions$/u.test(path)
      ? "chat"
      : /\/responses$/u.test(path)
        ? "responses"
        : undefined;
  if (dialect === undefined) return "missing";
  if (/^(?:event|data):/mu.test(text)) {
    let success = false;
    for (const frame of text.split(/\r?\n\r?\n/u)) {
      const event = /^event:[ \t]*(.*)$/mu.exec(frame)?.[1]?.trim();
      const data = [...frame.matchAll(/^data:[ ]?(.*)$/gmu)]
        .map((match) => match[1])
        .join("\n");
      let parsed: unknown;
      try {
        parsed =
          data === "" || data === "[DONE]" ? undefined : JSON.parse(data);
      } catch {
        parsed = undefined;
      }
      if (isErrorFrame(event, parsed)) return "error";
      const type = event ?? (isObject(parsed) ? parsed.type : undefined);
      if (
        (dialect === "messages" && type === "message_stop") ||
        (dialect === "chat" && data === "[DONE]") ||
        (dialect === "responses" && type === "response.completed")
      )
        success = true;
    }
    return success ? "success" : "missing";
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "missing";
  }
  if (isErrorFrame(undefined, parsed)) return "error";
  return isObject(parsed) &&
    ((dialect === "messages" && parsed.type === "message") ||
      (dialect === "chat" && Array.isArray(parsed.choices)) ||
      (dialect === "responses" && parsed.status === "completed"))
    ? "success"
    : "missing";
}

/**
 * What a whole Chat Completions answer said, buffered or streamed: whether
 * any choice carried text, and the tools it called. A streamed call's name
 * arrives once, with its first delta. A name past the bound is kept empty,
 * so it never matches one a rule names.
 */
function chatOutput(text: string): ChatOutput | undefined {
  let visible = false;
  const names = new Map<string, string>();
  const read = (choices: unknown, key: "message" | "delta") => {
    if (!Array.isArray(choices)) return;
    for (const [position, choice] of choices.entries()) {
      if (!isObject(choice) || !isObject(choice[key])) continue;
      const part = choice[key];
      if (typeof part.content === "string" && part.content !== "")
        visible = true;
      if (!Array.isArray(part.tool_calls)) continue;
      for (const [order, call] of part.tool_calls.entries()) {
        if (!isObject(call)) continue;
        const slot = `${String(isObject(choice) && typeof choice.index === "number" ? choice.index : position)}:${String(typeof call.index === "number" ? call.index : order)}`;
        const name = isObject(call.function) ? call.function.name : undefined;
        if (typeof name === "string" && name !== "" && !names.has(slot))
          names.set(slot, name.length <= OUTPUT_NAME_LIMIT ? name : "");
      }
    }
  };
  if (/^data:/mu.test(text)) {
    for (const match of text.matchAll(/^data:[ ]?(.*)$/gmu)) {
      if (match[1] === undefined || match[1] === "[DONE]") continue;
      try {
        const chunk: unknown = JSON.parse(match[1]);
        if (isObject(chunk)) read(chunk.choices, "delta");
      } catch {
        return undefined;
      }
    }
  } else {
    try {
      const body: unknown = JSON.parse(text);
      if (!isObject(body)) return undefined;
      read(body.choices, "message");
    } catch {
      return undefined;
    }
  }
  return {
    text: visible,
    tool_calls: [...names.values()].slice(0, OUTPUT_TOOL_LIMIT),
  };
}

/** Retain only bounded, public route and fidelity fields, never a header dump. */
function observedAnswer(
  headers: IncomingHttpHeaders,
): Pick<TargetAnswer, "route" | "disclosure"> {
  const route: Route = {};
  for (const [field, header] of Object.entries({
    provider: "x-tokedex-provider",
    provider_model: "x-tokedex-model",
    deployment: "x-tokedex-deployment",
    strategy: "x-tokedex-strategy",
    fidelity_policy: "x-tokedex-fidelity-policy",
  })) {
    const value = headers[header];
    if (typeof value === "string" && value.length <= 256)
      Object.assign(route, { [field]: value });
  }
  const raw = headers["x-tokedex-fidelity-v1"];
  if (raw === undefined) return { route, disclosure: "missing" };
  try {
    if (typeof raw !== "string" || raw.length > 16384) throw new Error();
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) throw new Error();
    const decision = value as Record<string, unknown>;
    if (
      !["strict", "best_effort"].includes(String(decision.policy)) ||
      !["native", "lossless_transform", "lossy_transform"].includes(
        String(decision.fidelity),
      ) ||
      typeof decision.providerProfileId !== "string" ||
      decision.providerProfileId.length > 256 ||
      !Array.isArray(decision.degradations) ||
      decision.degradations.length > 32
    )
      throw new Error();
    const degradations = decision.degradations.map((entry: unknown) => {
      if (typeof entry !== "object" || entry === null) throw new Error();
      const item = entry as Record<string, unknown>;
      const bounded: Record<string, string> = {};
      for (const field of ["code", "path", "action", "target"]) {
        const value = item[field];
        if (value === undefined && field === "target") continue;
        if (typeof value !== "string" || value.length > 256) throw new Error();
        bounded[field] = value;
      }
      return bounded;
    });
    route.fidelity_decision = {
      policy: decision.policy,
      fidelity: decision.fidelity,
      degradations,
    };
    return { route, disclosure: "present" };
  } catch {
    return { route, disclosure: "malformed" };
  }
}

/** A CLI's text is not evidence that the target disclosed the approximation. */
export function requiresCustomToolDisclosure(
  cell: {
    client: string;
    protocol: string;
    scenario: string;
    fidelity: string;
  },
  runtime: string,
): boolean {
  return (
    runtime === "compiled" &&
    cell.client === "copilot-cli" &&
    cell.protocol === "chat-completions" &&
    cell.scenario === "agent-tool-turn" &&
    cell.fidelity === "best_effort"
  );
}

export function assertCustomToolDisclosure(answers: readonly TargetAnswer[]) {
  const relevant = answers.filter(
    (answer) =>
      answer.status >= 200 &&
      answer.status < 300 &&
      answer.customTools &&
      /\/chat\/completions(?:\?|$)/u.test(answer.path),
  );
  if (relevant.length === 0)
    throw new Error(
      "no successful custom-bearing Chat response observed by the proxy",
    );
  let native = 0;
  for (const answer of relevant) {
    const decision = answer.route.fidelity_decision as
      | {
          policy?: string;
          fidelity?: string;
          degradations?: Record<string, string>[];
        }
      | undefined;
    // A Responses deployment carries custom tools as they are, so there is nothing to disclose.
    if (
      answer.disclosure === "present" &&
      answer.route.fidelity_policy === "best_effort" &&
      decision?.policy === "best_effort" &&
      decision.fidelity === "native" &&
      decision.degradations?.length === 0 &&
      typeof answer.route.deployment === "string" &&
      /-responses--/u.test(answer.route.deployment)
    ) {
      native += 1;
      continue;
    }
    if (
      answer.disclosure !== "present" ||
      answer.route.fidelity_policy !== "best_effort" ||
      decision?.policy !== "best_effort" ||
      decision.fidelity !== "lossy_transform" ||
      !decision.degradations?.some(
        (loss) =>
          loss.action === "approximate" &&
          /^provider\.degradation\.(?:[a-z0-9_]+\.)?custom_tool_as_string_function$/u.test(
            loss.code ?? "",
          ) &&
          loss.path === "$.tools" &&
          loss.target === "string_input_function_tool",
      )
    ) {
      throw new Error(
        "custom-bearing Chat response lacks actual best_effort custom-tool-as-string-function disclosure",
      );
    }
  }
  return native === relevant.length
    ? { custom_tools_native_observed: true }
    : { custom_tool_disclosure_observed: true };
}

const BUDGET_EXHAUSTED_STATUS = 508;
/** Enough of an error body to read its public code; error bodies are short. */
const ERROR_BODY_LIMIT = 64 * 1024;
/** The response header a router target names its serving deployment in. */
const SERVING_DEPLOYMENT_HEADER = "x-tokedex-deployment";
const REQUEST_ID_HEADER = "x-tokedex-request-id";
const FIDELITY_POLICY_HEADER = "x-tokedex-fidelity-policy";

/** The status, public `error.code` and body of an error response the target sent. */
export type TargetError = {
  status: number;
  code: string | undefined;
  /** The decoded body, up to the error body limit. */
  body?: string;
  /** The gateway refused the provider's answer, so a provider was reached. */
  responseRefusal?: true;
};

export type RequestBudget = {
  /** The target's base URL, reached through the counting proxy. */
  baseUrl: string;
  limit: number;
  /** Aborted by the first request over the limit. */
  signal: AbortSignal;
  /** Every request the client sent, including any refused over the limit. */
  requests: () => number;
  exhausted: () => boolean;
  /** The last error response the target itself sent the cell's client. */
  lastError: () => TargetError | undefined;
  /**
   * Whether any response to the cell named a serving deployment. Only a
   * named deployment is evidence of dispatch; a response without one proves
   * nothing either way.
   */
  deploymentAnswered: () => boolean;
  /**
   * Every request forwarded to the target whole, with the admission digest
   * the gateway variants log it under and the status the target answered.
   */
  sent: () => readonly SentRequest[];
  /** Request metadata, including a request refused over budget; no bodies or headers. */
  observed: () => readonly (SentRequest & { forwarded: boolean })[];
  answers: () => readonly TargetAnswer[];
  /** The target's id for each request it answered, where it named one. */
  requestIds: () => readonly string[];
  close: () => Promise<void>;
};

/**
 * The target's error body as text. A gateway may compress it for a client that
 * accepts that (the local Worker gzips for Copilot and Claude Code), and the
 * proxy forwards the bytes unchanged, so it decodes its own copy.
 */
function decodedBody(body: Buffer, encoding: string | undefined) {
  switch (encoding?.trim().toLowerCase()) {
    case undefined:
    case "":
    case "identity":
      return body.toString("utf8");
    case "gzip":
    case "x-gzip":
      return gunzipSync(body).toString("utf8");
    case "deflate":
      return inflateSync(body).toString("utf8");
    case "br":
      return brotliDecompressSync(body).toString("utf8");
    default:
      return undefined;
  }
}

function errorBodyText(body: Buffer, encoding: string | string[] | undefined) {
  try {
    return decodedBody(
      body,
      Array.isArray(encoding) ? encoding.join(",") : encoding,
    );
  } catch {
    return undefined;
  }
}

/** The public `error.code` of an error body, when it is JSON that has one. */
function publicErrorCode(body: string | undefined) {
  if (body === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    const error =
      typeof parsed === "object" && parsed !== null
        ? (parsed as { error?: unknown }).error
        : undefined;
    const code =
      typeof error === "object" && error !== null
        ? (error as { code?: unknown }).code
        : undefined;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A loopback proxy that forwards one cell's client traffic to the target
 * unchanged and counts it. The request that takes the count over `limit` is
 * refused, and so is every one after it, and `signal` aborts so the cell's
 * client is stopped at once rather than by its process timeout. It also
 * keeps what an agent client's own output may not carry: the target's last
 * error status and public code, whether a deployment ever answered, and a
 * digest and the timing of each request it forwarded. A provider-pinned
 * cell's requests carry its pin in the gateway's provider pin header,
 * whichever client sent them, so no client needs a header setting of its own.
 */
async function openRequestBudget(
  targetBaseUrl: string,
  limit: number,
  recordCellId?: string,
  providers?: readonly string[],
  observeAgent?: string,
): Promise<RequestBudget> {
  const pin =
    providers === undefined
      ? {}
      : { [PROVIDER_PIN_HEADER]: formatProviderPin(providers) };
  const target = new URL(targetBaseUrl);
  const forward = target.protocol === "https:" ? httpsRequest : httpRequest;
  const controller = new AbortController();
  let requests = 0;
  let lastError: TargetError | undefined;
  let deploymentAnswered = false;
  const answers: TargetAnswer[] = [];
  const requestIds: string[] = [];
  const sent: {
    request: SentRequest;
    answer?: TargetAnswer;
    complete: boolean;
    forwarded: boolean;
  }[] = [];
  const server = createServer((request, response) => {
    requests += 1;
    const record: (typeof sent)[number] = {
      request: {
        method: request.method ?? "",
        path: request.url ?? "",
        digest: "",
        sentAt: Date.now(),
      } as SentRequest,
      complete: false,
      forwarded: requests <= limit,
    };
    sent.push(record);
    if (!record.forwarded) {
      record.request = {
        ...record.request,
        status: BUDGET_EXHAUSTED_STATUS,
        answeredAt: Date.now(),
      };
      controller.abort();
      request.resume();
      response.writeHead(BUDGET_EXHAUSTED_STATUS, {
        "content-type": "application/json",
      });
      response.end(
        JSON.stringify({
          error: {
            message: `request budget exhausted: ${String(limit)} requests to the target allowed per cell`,
            type: "request_budget_exhausted",
          },
        }),
      );
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      record.request = {
        ...record.request,
        digest: admissionDigest(
          record.request.method,
          record.request.path,
          request.headers[FIDELITY_POLICY_HEADER],
          chunks,
        ),
      };
      record.complete = true;
    });
    const upstream = forward(
      {
        headers: {
          ...request.headers,
          host: target.host,
          ...(recordCellId ? { "x-tokedex-record-cell": recordCellId } : {}),
          ...pin,
        },
        hostname: target.hostname,
        method: request.method,
        path: request.url,
        port: target.port,
      },
      (answer) => {
        const status = answer.statusCode ?? 502;
        const path = record.request.path.split("?")[0]!.slice(0, 256);
        let agentRequest: AgentRequest | undefined;
        let searchRequest: unknown;
        let results: ToolResult[] = [];
        let customTools = false;
        let cachedWebSearch = false;
        let copilotSummary = false;
        try {
          const body: unknown = JSON.parse(
            Buffer.concat(chunks).toString("utf8"),
          );
          const api = pathApi(path);
          if ((observeAgent || api === "responses") && api && isObject(body)) {
            const { search, mode, selectorOnly } = inspectSearch(body);
            const automatic =
              body.tool_choice === undefined ||
              body.tool_choice === "auto" ||
              (isObject(body.tool_choice) && body.tool_choice.type === "auto");
            cachedWebSearch =
              api === "responses" &&
              automatic &&
              !selectorOnly &&
              search?.type === "web_search" &&
              mode === "cached";
            if (observeAgent) {
              results = toolResults(api, body, observeAgent);
              searchRequest = body;
              const effort =
                (isObject(body.reasoning)
                  ? body.reasoning.effort
                  : undefined) ??
                body.reasoning_effort ??
                (isObject(body.output_config)
                  ? body.output_config.effort
                  : undefined);
              const allow =
                isObject(search) && search.allowed_domains !== undefined;
              const block =
                isObject(search) && search.blocked_domains !== undefined;
              agentRequest = {
                api,
                ...(allow || block
                  ? {
                      domainFilter:
                        allow && block ? "both" : allow ? "allow" : "block",
                    }
                  : {}),
                // Historical tool results and selectors do not by themselves
                // prove the client offered a tool for the UUID task.
                tools:
                  (Array.isArray(body.tools) ? body.tools.length : 0) +
                  (api === "responses" ? additionalTools(body).length : 0),
                automatic,
                search: mode === "live" ? "declared" : mode,
                ...(typeof effort === "string" ? { reasoning: effort } : {}),
              };
            }
          }
          copilotSummary =
            path === "/v1/chat/completions" && isCopilotChatSummary(body);
          customTools =
            isObject(body) &&
            Array.isArray(body.tools) &&
            body.tools.some(
              (tool: unknown) => isObject(tool) && tool.type === "custom",
            );
        } catch {
          /* Non-JSON traffic carries no custom declaration. */
        }
        const observed: TargetAnswer = {
          path,
          status,
          customTools,
          ...(cachedWebSearch ? { cachedWebSearch: true } : {}),
          ...(agentRequest ? { agentRequest, results } : {}),
          ...(copilotSummary ? { copilotSummary: true as const } : {}),
          ...observedAnswer(answer.headers),
          completed: false,
        };
        const requestId = answer.headers[REQUEST_ID_HEADER];
        if (observeAgent) {
          // A background title request can reply before an earlier tool turn.
          // Keep the proof in submission order, including the ID of each turn.
          record.answer = observed;
          if (agentRequest) {
            agentRequest.status = status;
            const decision = observed.route.fidelity_decision;
            const policy =
              observed.route.fidelity_policy ??
              (isObject(decision) ? decision.policy : undefined) ??
              request.headers[FIDELITY_POLICY_HEADER];
            if (typeof policy === "string") agentRequest.policy = policy;
            if (isObject(decision) && Array.isArray(decision.degradations)) {
              for (const item of decision.degradations) {
                if (!isObject(item) || typeof item.code !== "string") continue;
                if (item.code.endsWith(".hosted_web_search_omitted")) {
                  agentRequest.searchTranslation = "omitted";
                  break;
                }
                if (
                  item.code ===
                  "provider.degradation.responses.cached_search_as_live_search"
                )
                  agentRequest.searchTranslation = "cached-to-live";
                if (
                  item.code ===
                  "provider.degradation.hosted_web_search_translated"
                )
                  agentRequest.searchTranslation ??= "hosted";
              }
            }
            if (typeof requestId === "string")
              agentRequest.requestId = requestId;
            if (observed.route.deployment)
              agentRequest.deployment = observed.route.deployment;
          }
        } else answers.push(observed);
        if (typeof requestId === "string") requestIds.push(requestId);
        // Complete once the upstream ended whole and the client took all of
        // it, or once the client left on the answer's success terminal.
        // Copilot closes a Chat stream as soon as it reads `[DONE]`, and the
        // body's own end reaches the proxy before or after that close by
        // chance, so the answer's evidence must not depend on which came
        // first.
        let ended = false;
        let delivered = false;
        let leftAtSuccessTerminal = false;
        const settle = () => {
          observed.completed = (ended && delivered) || leftAtSuccessTerminal;
        };
        response.on("finish", () => {
          delivered = true;
          settle();
        });
        record.request = {
          ...record.request,
          status,
          answeredAt: Date.now(),
        };
        const deployment = answer.headers[SERVING_DEPLOYMENT_HEADER];
        if (typeof deployment === "string" && deployment !== "") {
          deploymentAnswered = true;
        }
        const limit = status >= 400 ? ERROR_BODY_LIMIT : ANSWER_BODY_LIMIT;
        const bodyChunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        answer.on("data", (chunk: Buffer) => {
          if (size >= limit) {
            truncated = true;
            return;
          }
          bodyChunks.push(chunk);
          size += chunk.length;
        });
        const successful = status >= 200 && status < 300;
        const bodyText = () =>
          errorBodyText(
            Buffer.concat(bodyChunks),
            answer.headers["content-encoding"],
          );
        /** Reads a 2xx answer's terminal and output from the body received. */
        const readAnswer = (text: string | undefined) => {
          observed.terminal = truncated
            ? "missing"
            : answerTerminal(observed.path, text);
          if (observeAgent && !truncated)
            Object.assign(observed, searchEvidence(text, searchRequest));
          const output =
            !truncated &&
            text !== undefined &&
            /\/chat\/completions$/u.test(observed.path)
              ? chatOutput(text)
              : undefined;
          if (output !== undefined) observed.output = output;
        };
        response.on("close", () => {
          if (response.writableFinished || !successful || truncated) return;
          // The client left before the body's end was written to it. What it
          // had been sent is read as the answer only if that already ended
          // on the success terminal; an answer abandoned earlier stays unread.
          const text = bodyText();
          if (answerTerminal(observed.path, text) !== "success") return;
          readAnswer(text);
          leftAtSuccessTerminal = true;
          settle();
        });
        answer.on("end", () => {
          ended = answer.complete;
          settle();
          const text = bodyText();
          if (status < 400) {
            if (successful) readAnswer(text);
            return;
          }
          // A body cut at the bound may hide a path, so it names none.
          if (text !== undefined && !truncated) observed.error_body = text;
          lastError = {
            status,
            code: publicErrorCode(text),
            ...(text === undefined ? {} : { body: text }),
            ...(text?.includes(RESPONSE_REPRESENTATION_REFUSAL) === true
              ? { responseRefusal: true as const }
              : {}),
          };
        });
        response.writeHead(status, answer.headers);
        answer.pipe(response);
      },
    );
    upstream.on("error", () => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    response.on("close", () => {
      if (!response.writableFinished) upstream.destroy();
    });
    request.pipe(upstream);
  });
  const origin = await listenLoopback(server);
  const path = target.pathname.replace(/\/+$/u, "");
  return {
    baseUrl: `${origin}${path}`,
    limit,
    signal: controller.signal,
    requests: () => requests,
    exhausted: () => requests > limit,
    lastError: () => lastError,
    deploymentAnswered: () => deploymentAnswered,
    sent: () =>
      sent
        .filter((entry) => entry.complete && entry.forwarded)
        .map((entry) => entry.request),
    observed: () =>
      sent.map((entry) => ({ ...entry.request, forwarded: entry.forwarded })),
    answers: () =>
      observeAgent
        ? sent.flatMap(({ answer }) => (answer ? [answer] : []))
        : answers,
    requestIds: () => requestIds,
    close: async () => {
      server.closeAllConnections();
      await closeServer(server);
    },
  };
}

/**
 * Runs one cell's client through `budget`, then closes the proxy. A client
 * that went over fails even when it finished before the abort reached it.
 */
async function spendRequestBudget<T>(
  budget: RequestBudget,
  run: () => Promise<T>,
) {
  try {
    const result = await run();
    if (budget.exhausted()) {
      throw new Error("the client finished over its request budget");
    }
    return result;
  } finally {
    await budget.close();
  }
}

export { BUDGET_EXHAUSTED_STATUS, openRequestBudget, spendRequestBudget };
