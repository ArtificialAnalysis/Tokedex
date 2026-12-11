import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { format } from "prettier";
import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";

import {
  foldMarkerText,
  ONE_SHOT_MARKER,
  REPLAY_MARKER,
  TOOL_MARKER,
} from "../config/markers.ts";
import { finishCallText } from "../config/client-tools.ts";
import { isPostToolAnswer } from "../scenarios/agent-events.ts";
import { CODEX_SEED_ANSWER } from "../scenarios/prompts.ts";
import {
  CHAT_SUMMARY_TOOL_CHOICE_LIMITATION,
  requestsNoToolForSummary,
  returnsProhibitedSummaryTool,
} from "./chat-summary-limitation.ts";
import {
  COMPACTION_KEYS,
  NON_AGENT_KEYS,
  classifyExchange,
} from "./classify.ts";
import {
  CLAUDE_SUMMARIZER_MARKER,
  CODEX_SUMMARIZER_MARKER,
  STIRRUP_SUMMARIZER_MARKER,
} from "./client-markers.ts";
import {
  FIXTURE_SCHEMA,
  assertNoSecrets,
  canonicalStringify,
  fixtureId,
  fixturePath,
  loadFixture,
} from "./fixtures.ts";
import { scrubFixtureStrings } from "./fixture-hygiene.ts";
import { normalizeFixtureBody } from "./normalize.ts";
import { RETARGETED_COMMANDS } from "./template.ts";
import { toolCalls } from "./tool-calls.ts";
import { MODEL_LIMITATION_FIXTURES } from "../matrix/expected-error-rules.ts";
import { coordinateId } from "./recording-cover-policy.ts";
import {
  checkRecordingEvidence,
  hasRecordedReasoning,
} from "./recording-known-gaps.ts";
import { sentParameters } from "./capture-parameters.ts";
import {
  allowedFixtureResponses,
  inspectFixtures,
  pruneFixtures,
  fixtureReasoningCoordinates,
  type FixtureAuthority,
} from "./fixture-authority.ts";
import {
  asArray,
  isRecord,
  reassembleStream,
  requestsThinking,
  thinkingVariantKey,
} from "@tokedex/llm-replay";
import type { FixtureBody, ProxyRecord, ResponsePart } from "./types.ts";
import type { FixtureTuple } from "@tokedex/llm-replay";
import { isInvokedAsMain } from "../../../scripts/invoked-as-main.mjs";

function recordingKey(row: {
  request_body: unknown;
  wire?: string;
  request_model: string;
}) {
  return isRecord(row.request_body) &&
    requestsThinking(row.wire ?? "responses", row.request_body)
    ? thinkingVariantKey(row.request_model)
    : row.request_model;
}

/** A chat answer's text: the string content, or the text parts of a chunk list, never its thinking. */
function chatAnswerText(content: string | ResponsePart[] | undefined): string {
  if (typeof content === "string") return content;
  return (content ?? [])
    .map((part) =>
      part?.type === "text" && typeof part.text === "string" ? part.text : "",
    )
    .join("");
}

function visibleText(wire: string, body: FixtureBody) {
  if (wire === "responses") {
    return (body.output ?? []).some(
      (item) =>
        item?.type === "message" &&
        (item.content ?? []).some(
          (part) =>
            part?.type === "output_text" &&
            typeof part.text === "string" &&
            part.text.length > 0,
        ),
    );
  }
  if (wire === "chat-completions") {
    return (body.choices ?? []).some(
      (choice) => chatAnswerText(choice?.message?.content).length > 0,
    );
  }
  if (wire === "messages") {
    return (body.content ?? []).some(
      (block) =>
        block?.type === "text" &&
        typeof block.text === "string" &&
        block.text.length > 0,
    );
  }
  if (wire === "generate-content") {
    return (body.candidates ?? []).some((candidate) =>
      (candidate?.content?.parts ?? []).some(
        (part) => typeof part?.text === "string" && part.text.length > 0,
      ),
    );
  }
  return true;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasToolCall(wire: string, body: unknown) {
  return toolCalls(wire, body).length > 0;
}

const TOOL_VALIDATOR_OPTIONS = {
  addUsedSchema: false,
  strict: false,
  validateFormats: false,
} as const;
const draft07ToolValidator = new Ajv(TOOL_VALIDATOR_OPTIONS);
// Claude Code declares its tool schemas as JSON Schema 2020-12.
const draft2020ToolValidator = new Ajv2020(TOOL_VALIDATOR_OPTIONS);
const DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema";

/**
 * A schema validator for the dialect a tool schema declares. A schema that
 * does not compile is a broken fixture-tool assumption, not a bad recording,
 * so it stops generation and names the tool.
 */
function compiledToolSchema(name: string, schema: Record<string, unknown>) {
  const declared =
    typeof schema.$schema === "string"
      ? schema.$schema.replace(/#$/u, "")
      : undefined;
  const validator =
    declared === DRAFT_2020_12 ? draft2020ToolValidator : draft07ToolValidator;
  try {
    return validator.compile(schema);
  } catch (error) {
    throw new Error(
      `tool ${name}: recorded request schema does not compile (${(error as Error).message})`,
    );
  }
}

/** Validate recorded arguments, before normalization can retarget tool names. */
/** The tools a recorded request declares, by the name a call uses. */
function toolDefinitions(wire: string, request: Record<string, unknown>) {
  const definitions = new Map<unknown, { schema: unknown; custom: boolean }>();
  const tools = [
    ...asArray(request.tools),
    ...asArray(request.input).flatMap((item) =>
      isRecord(item) && item.type === "additional_tools"
        ? asArray(item.tools)
        : [],
    ),
  ].flatMap((entry) => {
    if (!isRecord(entry) || entry.type !== "namespace") return [entry];
    return asArray(entry.tools).flatMap((member) =>
      isRecord(member)
        ? [{ ...member, name: `${String(entry.name)}.${String(member.name)}` }]
        : [],
    );
  });
  for (const entry of tools) {
    if (!isRecord(entry)) continue;
    if (wire === "generate-content") {
      for (const declaration of asArray(
        entry.functionDeclarations ?? entry.function_declarations,
      )) {
        if (isRecord(declaration))
          definitions.set(declaration.name, {
            schema: declaration.parameters ?? declaration.parametersJsonSchema,
            custom: false,
          });
      }
    } else {
      const definition = isRecord(entry.function) ? entry.function : entry;
      definitions.set(definition.name, {
        schema: definition.parameters ?? definition.input_schema,
        custom: definition.type === "custom",
      });
    }
  }
  return definitions;
}

function validToolArguments(wire: string, request: unknown, response: unknown) {
  const calls = toolCalls(wire, response);
  if (calls.length === 0) return true;
  if (!isRecord(request)) return false;
  const definitions = toolDefinitions(wire, request);
  return calls.every(({ name, args }) => {
    if (typeof name !== "string") return false;
    const definition = definitions.get(name);
    if (definition === undefined) return false;
    if (definition.custom) return typeof args === "string";
    if (!isRecord(definition.schema)) return false;
    const validate = compiledToolSchema(name, definition.schema);
    let value: unknown;
    try {
      value = typeof args === "string" ? JSON.parse(args) : args;
    } catch {
      return false;
    }
    return isRecord(value) && validate(value) === true;
  });
}

/**
 * A finish-protocol client's assertion: a finish call (Stirrup's or Cline's)
 * whose answer carries the tool marker.
 */
function finishesWithMarker(wire: string, body: unknown) {
  return toolCalls(wire, body).some(({ name, args }) => {
    let parsed = args;
    if (typeof args === "string") {
      try {
        parsed = JSON.parse(args);
      } catch {
        return false;
      }
    }
    return finishCallText(String(name), parsed)?.includes(TOOL_MARKER) === true;
  });
}

/** The answer text a client shows: no reasoning items or thought parts. */
function answerText(wire: string, body: FixtureBody) {
  if (wire === "responses") {
    return (body.output ?? [])
      .flatMap((item) => item?.content ?? [])
      .map((part) =>
        part?.type === "output_text" && typeof part.text === "string"
          ? part.text
          : "",
      )
      .join(" ");
  }
  if (wire === "messages") {
    return (body.content ?? [])
      .map((block) =>
        block?.type === "text" && typeof block.text === "string"
          ? block.text
          : "",
      )
      .join(" ");
  }
  if (wire === "generate-content") {
    return (body.candidates ?? [])
      .flatMap((candidate) => candidate?.content?.parts ?? [])
      .map((part) =>
        typeof part?.text === "string" && part.thought !== true
          ? part.text
          : "",
      )
      .join(" ");
  }
  return textOf(wire, body);
}

function textOf(wire: string, body: FixtureBody) {
  if (wire === "responses") {
    return (body.output ?? [])
      .flatMap((item) => item?.content ?? [])
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join(" ");
  }
  if (wire === "chat-completions") {
    return (body.choices ?? [])
      .map((choice) => chatAnswerText(choice?.message?.content))
      .join(" ");
  }
  if (wire === "messages") {
    return (body.content ?? [])
      .map((block) => (typeof block?.text === "string" ? block.text : ""))
      .join(" ");
  }
  if (wire === "generate-content") {
    return (body.candidates ?? [])
      .flatMap((candidate) => candidate?.content?.parts ?? [])
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join(" ");
  }
  return "";
}

/**
 * Whether a recorded answer can end Codex's seed turn: visible text and no
 * tool call. A seed answer that also calls a tool keeps the turn going, and
 * on replay the next request is keyed agent-seed-post-tool again and served
 * the same call, until the compaction guard stops the cell.
 */
function isSeedAnswer(wire: string, body: FixtureBody) {
  return visibleText(wire, body) && !hasToolCall(wire, body);
}

/**
 * A recorded call may name the record run's working directory, which is
 * gone by replay time. The double serves a retargeted call with arguments of
 * its own (mock/template.ts), so the directory is not committed either.
 * Arguments that don't parse are kept as recorded; retargeting replaces them.
 */
function withoutWorkdir(wire: string, body: Record<string, unknown>) {
  const strip = (args: unknown) => {
    if (record(args)) delete args.workdir;
    return args;
  };
  const stripEncoded = (encoded: unknown) => {
    if (typeof encoded !== "string") return encoded;
    try {
      return JSON.stringify(strip(JSON.parse(encoded)));
    } catch {
      return encoded;
    }
  };
  const records = (value: unknown) => asArray(value).filter(record);
  if (wire === "responses") {
    for (const item of records(body.output)) {
      if (item.type === "function_call") {
        item.arguments = stripEncoded(item.arguments);
      }
    }
  }
  if (wire === "chat-completions") {
    for (const choice of records(body.choices)) {
      const message = record(choice.message) ? choice.message : {};
      for (const call of records(message.tool_calls)) {
        if (record(call.function)) {
          call.function.arguments = stripEncoded(call.function.arguments);
        }
      }
    }
  }
  if (wire === "messages") {
    for (const block of records(body.content)) {
      if (block.type === "tool_use") strip(block.input);
    }
  }
  if (wire === "generate-content") {
    for (const candidate of records(body.candidates)) {
      const content = record(candidate.content) ? candidate.content : {};
      for (const part of records(content.parts)) {
        if (record(part.functionCall)) strip(part.functionCall.args);
      }
    }
  }
  return body;
}

function refoldRawStream(row: ProxyRecord): ProxyRecord {
  const body = row.response_body;
  if (
    typeof body !== "object" ||
    body === null ||
    typeof body.raw !== "string" ||
    Object.keys(body).length !== 1
  ) {
    return row;
  }
  try {
    return {
      ...row,
      response_body: reassembleStream(
        row.wire ?? "responses",
        body.raw,
      ) as FixtureBody,
    };
  } catch {
    return row;
  }
}

/**
 * Whether a recorded response can serve its key's turn in a replay: it must
 * pass what the clients assert on that turn, or every cell that replays it
 * fails. A summarize turn needs visible text and no tool call: a live model
 * occasionally answers the summarize prompt with a tool call, and no client
 * continues from a summary that calls one.
 */
/** A response the provider cut off at its output cap. */
function truncatedResponse(wire: string, body: unknown) {
  if (!record(body)) return false;
  if (wire === "responses") return body.status === "incomplete";
  if (wire === "messages") return body.stop_reason === "max_tokens";
  if (wire === "chat-completions") {
    return asArray(body.choices).some(
      (choice) => record(choice) && choice.finish_reason === "length",
    );
  }
  if (wire === "generate-content") {
    return asArray(body.candidates).some(
      (candidate) =>
        record(candidate) && candidate.finishReason === "MAX_TOKENS",
    );
  }
  return false;
}

/**
 * Whether an answer is a reviewed model-limitation trigger for its fixture
 * coordinate (MODEL_LIMITATION_FIXTURES): its only output is tool calls,
 * with no visible text. With its request, every call must also name a tool
 * the request did not offer; a committed fixture keeps no request, so its
 * check is the answer's shape alone.
 */
function limitationTrigger(
  coordinate: { provider: string; wire: string; key: string; model: string },
  body: FixtureBody,
  request?: unknown,
  recorded?: Pick<ProxyRecord, "response_status" | "sent_request_body">,
) {
  const summary = CHAT_SUMMARY_TOOL_CHOICE_LIMITATION;
  if (
    coordinate.provider === summary.provider &&
    coordinate.wire === summary.wire &&
    coordinate.key === summary.key &&
    coordinate.model === summary.model
  ) {
    // Committed fixtures retain the answer. Ingestion must qualify both the
    // client request and the captured provider-bound request.
    if (request === undefined && recorded === undefined)
      return returnsProhibitedSummaryTool(200, body);
    return (
      recorded !== undefined &&
      requestsNoToolForSummary(request) &&
      requestsNoToolForSummary(recorded.sent_request_body) &&
      returnsProhibitedSummaryTool(recorded.response_status, body)
    );
  }

  const listed = MODEL_LIMITATION_FIXTURES.some(
    (entry) =>
      entry.provider === coordinate.provider &&
      entry.wire === coordinate.wire &&
      entry.key === coordinate.key &&
      entry.model === coordinate.model,
  );
  const calls = toolCalls(coordinate.wire, body);
  if (!listed || calls.length === 0 || visibleText(coordinate.wire, body))
    return false;
  if (request === undefined) return true;
  if (!isRecord(request)) return false;
  const offered = toolDefinitions(coordinate.wire, request);
  return calls.every(
    ({ name }) => typeof name === "string" && !offered.has(name),
  );
}

function rowServesKey(
  key: string,
  wire: string,
  body: FixtureBody,
  coordinate?: { provider: string; model: string },
) {
  if (
    coordinate !== undefined &&
    limitationTrigger({ ...coordinate, wire, key }, body)
  )
    return true;
  if (key === "agent-summarize") {
    // A client carries its summary into the next request, so a summary that
    // quotes a summarization request keys that request as another summary
    // and the agent never reaches its finish turn. Claude Code drops its
    // earlier user messages when it compacts, so its next turn is keyed by
    // the tool marker only if the summary's answer text carries it; a
    // client never carries reasoning forward.
    return (
      visibleText(wire, body) &&
      !hasToolCall(wire, body) &&
      answerText(wire, body).includes(TOOL_MARKER) &&
      ![
        STIRRUP_SUMMARIZER_MARKER,
        CLAUDE_SUMMARIZER_MARKER,
        CODEX_SUMMARIZER_MARKER,
      ].some((marker) => textOf(wire, body).includes(marker))
    );
  }
  if (key === "agent-seed-summarize") {
    // A summary repeating the tool marker would key Codex's READY request as
    // the tool turn. A summary that is only the seed answer carries nothing
    // forward: the model then reads the padding again and the session never
    // settles.
    return (
      visibleText(wire, body) &&
      !hasToolCall(wire, body) &&
      !textOf(wire, body).includes(TOOL_MARKER) &&
      textOf(wire, body).trim() !== CODEX_SEED_ANSWER
    );
  }
  if (key === "agent-post-tool") {
    // Each agent client requires the final answer and exactly one tool
    // execution, so the wrap-up turn must answer and call nothing more. A
    // checkpoint summary or another phrasing can look the same structurally.
    return (
      visibleText(wire, body) &&
      isPostToolAnswer(textOf(wire, body)) &&
      !hasToolCall(wire, body)
    );
  }
  // Each client requires exactly one tool execution. The double rewrites the
  // call to the requesting client's shell tool when it serves it, so its name
  // does not matter; a finish call is served as recorded.
  if (key === "agent-tool") return toolCalls(wire, body).length === 1;
  if (key === "agent-finish") return finishesWithMarker(wire, body);
  // The plain context-padding prompt asks for READY without executing a tool.
  // A tool call here restarts the seed loop when the native client resumes.
  if (key === "agent-seed") return !hasToolCall(wire, body);
  // Codex's seed prompt asks for one read; a second would double the padding.
  if (key === "agent-seed-tool") return toolCalls(wire, body).length === 1;
  // Codex's seed turn must reach turn.completed, so its answer calls no tool.
  if (key === "agent-seed-post-tool") return isSeedAnswer(wire, body);
  // A distilled non-agent answer must satisfy the assertion its scenario
  // makes on live traffic (clients/curl.ts): a flaked cell's 200 response
  // that missed its marker must never become the committed fixture - the
  // record gate tolerates that cell as variance, so this filter is the only
  // thing standing between the flake and a deterministic replay failure.
  if (key === "one-shot") {
    return foldMarkerText(textOf(wire, body)).includes(ONE_SHOT_MARKER);
  }
  if (key === "transcript-replay-turn2") {
    return foldMarkerText(textOf(wire, body))
      .toLowerCase()
      .includes(REPLAY_MARKER);
  }
  if (key === "transcript-replay-turn1") {
    return visibleText(wire, body);
  }
  return true;
}

/**
 * Distill a mockgen recording into the checked-in fixture files, one per
 * (provider, wire, key). Existing fixtures are merged per recorded model so
 * repeated runs accumulate every deployment variant routing happened to
 * select, a fallback's included. Volatile provider fields are normalized before writing,
 * so regenerating from a fresh record run produces an empty diff when
 * provider behavior is unchanged.
 */
function recordedInclude(requestBody: unknown): string[] | null {
  const include =
    typeof requestBody === "object" && requestBody !== null
      ? (requestBody as { include?: unknown }).include
      : undefined;
  return Array.isArray(include)
    ? include.filter((entry): entry is string => typeof entry === "string")
    : null;
}

async function generateFixtures(
  recordingPath: string,
  fixturesRoot: string | undefined,
  {
    keys = NON_AGENT_KEYS,
    authority,
  }: { keys?: readonly string[]; authority: FixtureAuthority },
) {
  const allows = allowedFixtureResponses(authority);
  const existingFiles = await inspectFixtures(authority, fixturesRoot);
  const raw = await readFile(recordingPath, "utf8");
  const rows: ProxyRecord[] = raw
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const usable = rows
    .filter(
      (row) =>
        row.response_status === 200 && typeof row.request_model === "string",
    )
    // A recorder that predates a wire's stream reassembly kept the raw SSE
    // text; fold it now so the recording stays usable without a re-record.
    .map((row) => refoldRawStream(row))
    // Rows from the single-wire pilot recorder carry no provider identity.
    .map((row) => ({
      ...row,
      provider: row.provider ?? "openai",
      wire: row.wire ?? "responses",
    }))
    // Re-derive the key from the recorded request rather than trusting the
    // label the recording-time classifier wrote, so old recordings stay
    // usable across classifier revisions.
    .map((row) => ({
      ...row,
      scenario: classifyExchange(row.wire, row.request_body) ?? row.scenario,
    }))
    .filter((row) => typeof row.scenario === "string")
    .filter((row) =>
      allows(row.provider, row.wire, recordingKey(row), row.scenario),
    )
    .filter((row) => !truncatedResponse(row.wire, row.response_body))
    .filter(
      (row) =>
        limitationTrigger(
          {
            provider: row.provider,
            wire: row.wire,
            key: row.scenario,
            model: row.request_model,
          },
          row.response_body,
          row.request_body,
          row,
        ) ||
        (validToolArguments(row.wire, row.request_body, row.response_body) &&
          rowServesKey(row.scenario, row.wire, row.response_body)),
    );

  // A key is a gap only when the recording has no usable exchange for it AND
  // no admitted, nonempty committed fixture covers it: fixtures accumulate across
  // scoped record runs, and some phases legitimately appear only in certain
  // scopes (the finish turn records under the tool scope, not compaction).
  const missing = [];
  for (const key of keys) {
    if (usable.some((row) => row.scenario === key)) continue;
    if (
      !existingFiles.some(
        ({ fixture }) =>
          fixture.key === key && Object.keys(fixture.responses).length > 0,
      )
    )
      missing.push(key);
  }
  if (missing.length > 0) {
    throw new Error(
      `recording ${recordingPath} has no successful exchange for: ${missing.join(", ")}`,
    );
  }

  const tuples: Map<
    string,
    {
      rows: ProxyRecord[];
      tuple: FixtureTuple;
    }
  > = new Map();
  for (const row of usable) {
    if (!keys.includes(row.scenario)) continue;
    const tuple = { key: row.scenario, provider: row.provider, wire: row.wire };
    const id = fixtureId(tuple);
    if (!tuples.has(id)) tuples.set(id, { rows: [], tuple });
    tuples.get(id)!.rows.push(row);
  }

  assertIncomingRecordingEvidence();
  const written = authority.recordingCover
    ? []
    : await pruneFixtures(authority, fixturesRoot);
  for (const { rows: tupleRows, tuple } of tuples.values()) {
    written.push(await writeTuple(tupleRows, tuple));
  }
  if (authority.recordingCover)
    written.push(...(await pruneFixtures(authority, fixturesRoot)));
  return [...new Set(written)].sort();

  function assertIncomingRecordingEvidence() {
    if (!authority.recordingCover) return;
    const reasoningPresent = fixtureReasoningCoordinates(existingFiles);
    const present = new Set(
      existingFiles.flatMap(({ fixture }) =>
        Object.keys(fixture.responses)
          .filter((model) =>
            allows(fixture.provider, fixture.wire, model, fixture.key),
          )
          .map((model) => coordinateId({ ...fixture, model })),
      ),
    );
    for (const row of usable) {
      if (!keys.includes(row.scenario)) continue;
      const model = recordingKey(row);
      const id = coordinateId({
        provider: row.provider,
        wire: row.wire,
        key: row.scenario,
        model,
      });
      // First response wins, just as the write below preserves existing bytes.
      if (
        !present.has(id) &&
        hasRecordedReasoning(row.provider, row.wire, row.response_body)
      )
        reasoningPresent.add(id);
      present.add(id);
    }
    const checks = checkRecordingEvidence(
      authority.recordingCover,
      present,
      undefined,
      reasoningPresent,
    );
    const errors = [
      ...checks.missing,
      ...checks.extras.filter((entry) => entry.startsWith("stale assignment")),
    ];
    if (errors.length) throw new Error(errors.join("\n"));
  }

  async function writeTuple(tupleRows: ProxyRecord[], tuple: FixtureTuple) {
    const existing = (await loadFixture(tuple, fixturesRoot)) ?? {
      schema: FIXTURE_SCHEMA,
      provider: tuple.provider,
      wire: tuple.wire,
      key: tuple.key,
      responses: {},
    };
    // Refreshed on every write so the pointer never outlives a classifier
    // rename.
    existing.matched_by =
      "marker and structure classification; see integration/endpoint/mock/classify.ts";
    for (const row of tupleRows) {
      // First schema-valid recording wins: provider phrasing varies between runs, so
      // overwriting would churn committed content on every regeneration.
      // New models and keys accumulate; refreshing an entry's content is a
      // deliberate act - delete the fixture file and regenerate.
      // A model answers differently with thinking on, so that recording is
      // kept beside the plain one and served to requests that turn it on.
      const responseKey = recordingKey(row);
      if (existing.responses[responseKey] !== undefined) continue;
      const body = normalizeFixtureBody({
        body: row.response_body,
        key: tuple.key,
        model: row.request_model,
        provider: tuple.provider,
        wire: tuple.wire,
      });
      existing.responses[responseKey] = {
        status: row.response_status,
        ...(row.sent_request_body === undefined
          ? {}
          : {
              request_parameters: sentParameters(
                tuple.wire,
                row.sent_request_body,
              ),
            }),
        body: RETARGETED_COMMANDS.has(tuple.key)
          ? withoutWorkdir(tuple.wire, body)
          : body,
        // For information: the provider returns encrypted reasoning whether
        // or not the request included it.
        ...(tuple.provider === "openai" &&
        tuple.wire === "responses" &&
        row.sent_request_body !== undefined
          ? { request_include: recordedInclude(row.sent_request_body) }
          : {}),
      };
    }
    const path = fixturePath(tuple, fixturesRoot);
    // Checked before the scrub too: the scrub rewrites a home directory's
    // user name, and a secret there would otherwise vanish unreported.
    assertNoSecrets(canonicalStringify(existing));
    // pnpm lint runs prettier --check over the repository, so the checked-in
    // file has to match what prettier would produce.
    const serialized = await format(
      canonicalStringify(scrubFixtureStrings(existing)),
      { filepath: path },
    );
    assertNoSecrets(serialized);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, serialized, "utf8");
    return path;
  }
}

export {
  generateFixtures,
  isSeedAnswer,
  limitationTrigger,
  rowServesKey,
  truncatedResponse,
  validToolArguments,
};

const USAGE =
  "usage: node mock/generate-fixtures.ts <recordings.jsonl> [--keys <key,...>] [--fixtures <dir>] | --prune [--fixtures <dir>]";

/** Every key the classifier assigns, so `--keys` can name agent keys too. */
const CLASSIFIED_KEYS: readonly string[] = [
  ...new Set([...NON_AGENT_KEYS, ...COMPACTION_KEYS]),
];

/** The parsed arguments, or undefined when they are malformed. */
function fixtureCliOptions(args: readonly string[]) {
  const [recordingPath, ...rest] = args;
  if (!recordingPath) return undefined;
  const mode = recordingPath === "--prune";
  if (recordingPath.startsWith("--") && !mode) return undefined;
  const options = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index]!;
    const value = rest[index + 1];
    const known = mode ? ["--fixtures"] : ["--fixtures", "--keys"];
    if (
      !known.includes(flag) ||
      !value ||
      value.startsWith("--") ||
      options.has(flag)
    )
      return undefined;
    options.set(flag, value);
  }
  const keys = options.get("--keys")?.split(",");
  if (keys?.some((key) => !CLASSIFIED_KEYS.includes(key))) return undefined;
  return { recordingPath, root: options.get("--fixtures"), keys };
}

export async function runFixtureCli(
  args: string[],
  loadAuthority: () => Promise<FixtureAuthority>,
) {
  const options = fixtureCliOptions(args);
  if (options === undefined) throw new Error(USAGE);
  const { recordingPath, root, keys } = options;
  const authority = await loadAuthority();
  const written =
    recordingPath === "--prune"
      ? await pruneFixtures(authority, root)
      : await generateFixtures(recordingPath, root, {
          authority,
          ...(keys === undefined ? {} : { keys }),
        });
  for (const path of written) console.log(`updated or removed ${path}`);
}

if (isInvokedAsMain(import.meta.url)) {
  try {
    await runFixtureCli(process.argv.slice(2), async () => {
      const { readCatalogue } = await import("../config/catalogue.ts");
      const { loadRecordingCover } =
        await import("./propose-recording-cover.ts");
      return {
        ...readCatalogue().compiled,
        recordingCover: await loadRecordingCover(),
      };
    });
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = (error as Error).message.startsWith("usage:") ? 2 : 1;
  }
}
