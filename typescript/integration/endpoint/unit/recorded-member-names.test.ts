// The members of the recorded provider answers that Tokedex does not read. No
// client is sent them. The fidelity report names one inside what the model
// said, but not one around it, so a person has to see each new name once: it
// may hold content that a client should get.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, describe, it, vi } from "vitest";

import type { ModelInvocationResult, ProviderProfile } from "@tokedex/core/ir";
import {
  ANTHROPIC_MESSAGES_PROFILE,
  decodeAnthropicResponse,
} from "@tokedex/codecs/anthropic";
import { decodeGeminiResponse, GEMINI_PROFILE } from "@tokedex/codecs/google";
import { answerReport } from "@tokedex/codecs/internal/answer-report";
import {
  decodeOpenAiChatResponse,
  OPENAI_CHAT_PROFILE,
} from "@tokedex/codecs/openai-chat";
import {
  decodeResponsesResponse,
  OPENAI_RESPONSES_PROFILE,
} from "@tokedex/codecs/responses";

// Some decoded answers hold the time of decoding.
vi.useFakeTimers({ now: 0 });
afterAll(() => vi.useRealTimers());

type Answer = Readonly<Record<string, unknown>>;
const contextFor = (profile: ProviderProfile) => ({
  profile,
  publicResponseIdFor: () => "resp_fixture",
  requestModel: "fixture-model",
});

const DECODERS: Readonly<
  Record<string, readonly ((answer: Answer) => ModelInvocationResult)[]>
> = {
  "chat-completions": [
    (answer) =>
      decodeOpenAiChatResponse(answer, contextFor(OPENAI_CHAT_PROFILE)),
    // Mistral writes an answer's text and reasoning in chunks.
    (answer) =>
      decodeOpenAiChatResponse(answer, contextFor(OPENAI_CHAT_PROFILE), {
        thinkingChunks: true,
      }),
  ],
  messages: [
    // The recordings set the totals to 0 and keep the reasoning count.
    (answer) =>
      decodeAnthropicResponse(
        JSON.parse(
          JSON.stringify(answer).replace(
            /"output_tokens":0/u,
            '"output_tokens":1000000',
          ),
        ),
        contextFor(ANTHROPIC_MESSAGES_PROFILE),
      ),
  ],
  responses: [
    (answer) =>
      decodeResponsesResponse(answer, contextFor(OPENAI_RESPONSES_PROFILE)),
  ],
  "generate-content": [
    (answer) => decodeGeminiResponse(answer, contextFor(GEMINI_PROFILE)),
  ],
};

/** Each unread member, under one word for what it is. The report names those under `noted`. */
const REVIEWED: Readonly<
  Record<string, Readonly<Record<string, readonly string[]>>>
> = {
  "chat-completions": {
    noted: ["choices[*].message.name"],
    kind: [
      "object",
      "choices[*].message.role",
      "choices[*].message.tool_calls[*].type",
    ],
    position: ["choices[*].index", "choices[*].message.tool_calls[*].index"],
    progress: ["choices[*].message.content[*].closed"],
    stop: [
      "choices[*].matched_stop",
      "choices[*].provider_specific_fields",
      "choices[*].stop_reason",
      "usage.stop_reason",
    ],
    cost: ["usage.estimated_cost", "usage.neurons"],
    tier: ["service_tier", "usage.service_tier"],
    trace: ["metadata", "request_id", "system_fingerprint", "x_groq"],
    status: ["base_resp", "usage.is_last_response"],
    // Mistral's check of the format of its own answer: "valid_text_chunk".
    check: ["choices[*].response_error"],
    moderation: [
      "input_sensitive",
      "input_sensitive_type",
      "output_sensitive",
      "output_sensitive_int",
      "output_sensitive_type",
    ],
    timing: [
      "time_info",
      "usage.completion_time",
      "usage.completion_tokens_after_first_per_sec",
      "usage.completion_tokens_after_first_per_sec_first_ten",
      "usage.completion_tokens_after_first_per_sec_graph",
      "usage.completion_tokens_per_sec",
      "usage.end_time",
      "usage.prompt_time",
      "usage.queue_time",
      "usage.start_time",
      "usage.time_to_first_token",
      "usage.time_to_first_token_graph",
      "usage.total_latency",
      "usage.total_time",
      "usage.total_tokens_per_sec",
    ],
    count: [
      "usage.cache_created_input_tokens",
      "usage.cache_creation",
      "usage.cache_read_input_tokens",
      "usage.cached_tokens",
      "usage.completion_tokens_details.audio_tokens",
      "usage.completion_tokens_details.image_tokens",
      "usage.completion_tokens_details.text_tokens",
      "usage.completion_tokens_details.video_tokens",
      "usage.output_tokens_details",
      "usage.prompt_cache_hit_tokens",
      "usage.prompt_cache_miss_tokens",
      "usage.prompt_tokens_details.audio_tokens",
      "usage.prompt_tokens_details.cache_creation_input_tokens",
      "usage.prompt_tokens_details.cache_creation_tokens",
      "usage.prompt_tokens_details.cache_read_input_tokens",
      "usage.prompt_tokens_details.created_cache_tokens",
      "usage.prompt_tokens_details.image_tokens",
      "usage.prompt_tokens_details.text_tokens",
      "usage.prompt_tokens_details.video_tokens",
      "usage.reasoning_tokens",
      "usage.total_characters",
      "usage.total_tokens",
    ],
  },
  messages: {
    kind: ["type"],
    // Which program called a tool. Without one, the model did.
    caller: ["content[*].caller"],
    tier: ["usage.inference_geo", "usage.service_tier", "usage.speed"],
    status: ["base_resp"],
    count: [
      "usage.cache_creation",
      "usage.prompt_tokens_details",
      "usage.server_tool_use",
    ],
  },
  responses: {
    noted: [
      "output[*].internal_chat_message_metadata_passthrough",
      "output[*].metadata",
    ],
    kind: ["object", "output[*].role"],
    status: ["status"],
    cost: ["billing", "usage.cost_in_usd_ticks"],
    tier: ["access_programs", "service_tier"],
    trace: ["metadata"],
    timing: ["completed_at"],
    // What the request asked for, sent back.
    echo: [
      "background",
      "frequency_penalty",
      "image",
      "instructions",
      "max_output_tokens",
      "parallel_tool_calls",
      "presence_penalty",
      "prompt_cache_key",
      "prompt_cache_retention",
      "reasoning",
      "store",
      "temperature",
      "text",
      "tool_choice",
      "tools",
      "top_logprobs",
      "top_p",
      "truncation",
    ],
    count: [
      "tool_usage.image_gen",
      "usage.context_details",
      "usage.input_tokens_details.cache_write_tokens_details",
      "usage.num_server_side_tools_used",
      "usage.num_sources_used",
      "usage.total_tokens",
    ],
  },
  "generate-content": {
    kind: ["candidates[*].content.role"],
    position: ["candidates[*].index"],
  },
};

const isObject = (value: unknown): value is Answer =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isEmpty = (value: unknown): boolean =>
  value === null ||
  value === "" ||
  (typeof value === "object" && Object.keys(value).length === 0);

/** The path of every member that says something. `[*]` is any entry of a list. */
function pathsOf(value: unknown, at = ""): readonly string[] {
  if (Array.isArray(value))
    return value.flatMap((entry) => pathsOf(entry, `${at}[*]`));
  if (!isObject(value)) return [];
  return Object.entries(value).flatMap(([name, member]) => {
    const path = at === "" ? name : `${at}.${name}`;
    return isEmpty(member) ? [] : [path, ...pathsOf(member, path)];
  });
}
/** `value` without the member at `path`, wherever it is. */
function without(value: unknown, path: string, at = ""): unknown {
  if (Array.isArray(value))
    return value.map((entry) => without(entry, path, `${at}[*]`));
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([name, member]) => {
      const here = at === "" ? name : `${at}.${name}`;
      return here === path ? [] : [[name, without(member, path, here)]];
    }),
  );
}

interface Recorded {
  readonly answer: Answer;
  readonly decode: (answer: Answer) => string;
  readonly decoded: string;
  readonly noted: readonly string[];
}

/** What Tokedex read: all but the notes and the IDs that each decoding makes up. */
const said = ({ responses }: ModelInvocationResult): string =>
  JSON.stringify(
    responses.map(({ extensions = {}, ...response }) => ({
      ...response,
      extensions: Object.entries(extensions).filter(
        ([name]) => name !== "tokedex.answer",
      ),
    })),
  ).replace(/[a-z]+_[0-9a-f]{32}/gu, "ID");

function read(api: string, answer: Answer): Recorded {
  let refusal: unknown;
  for (const decode of DECODERS[api]!) {
    try {
      const result = decode(answer);
      const { notes } = answerReport({
        clientDialectId: "fixture",
        providerDialectId: undefined,
        responses: result.responses,
        usageReported: true,
      });
      return {
        answer,
        decode: (changed) => said(decode(changed)),
        decoded: said(result),
        noted: notes
          .flatMap((note) => note.relatedPaths ?? [])
          .map((path) => path.replace("$.", "")),
      };
    } catch (error) {
      refusal ??= error;
    }
  }
  throw refusal;
}

const root = fileURLToPath(new URL("../mock/fixtures/", import.meta.url));
const recorded: Readonly<Record<string, readonly Recorded[]>> =
  Object.fromEntries(
    Object.keys(DECODERS).map((api) => [
      api,
      globSync(`*/${api}/*.json`, { cwd: root }).flatMap((file) => {
        const { responses } = JSON.parse(
          readFileSync(`${root}${file}`, "utf8"),
        ) as {
          readonly responses: Readonly<
            Record<string, { readonly status?: number; readonly body: Answer }>
          >;
        };
        return Object.values(responses)
          .filter(({ status = 200 }) => status < 400)
          .map(({ body }) => read(api, body));
      }),
    ]),
  );

describe.each(Object.keys(DECODERS))("recorded %s answers", (api) => {
  it("hold no member Tokedex leaves out that nobody has reviewed", () => {
    const answers = recorded[api]!;
    assert.ok(answers.length > 0);
    const holding = new Map<string, Recorded[]>();
    for (const answer of answers)
      for (const path of new Set(pathsOf(answer.answer)))
        holding.set(path, [...(holding.get(path) ?? []), answer]);
    // A member is read if any answer decodes differently without it.
    const isRead = (path: string): boolean =>
      holding.get(path)!.some(({ answer, decode, decoded }) => {
        try {
          return decode(without(answer, path) as Answer) !== decoded;
        } catch {
          return true;
        }
      });
    const unread: string[] = [];
    for (const path of [...holding.keys()].toSorted(
      (a, b) => a.length - b.length,
    ))
      if (
        !unread.some(
          (parent) =>
            path.startsWith(`${parent}.`) || path.startsWith(`${parent}[`),
        ) &&
        !isRead(path)
      )
        unread.push(path);
    const reviewed = REVIEWED[api] ?? {};
    assert.deepEqual(
      unread.filter((path) => !Object.values(reviewed).flat().includes(path)),
      [],
      "Tokedex leaves these members out. If one holds content, read it. Otherwise add it to REVIEWED.",
    );
    assert.deepEqual(
      [...new Set(answers.flatMap(({ noted }) => noted))].filter(
        (path) => !(reviewed["noted"] ?? []).includes(path),
      ),
      [],
      "The report names these members on every answer that holds one.",
    );
  });
});
