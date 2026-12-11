import {
  asArray,
  computedTokens,
  isRecord,
  rewriteToolCall,
  serveFixture as serveFixtureCore,
} from "@tokedex/llm-replay";

import {
  codeModeExecCall,
  codeModeExecDeclared,
} from "../clients/codex-code-mode.ts";
import {
  COPILOT_SHELL_TOOL,
  FINISH_TOOLS,
  finishCallArguments,
  finishCallText,
} from "../config/client-tools.ts";
import { codexSeed } from "../config/compaction.ts";
import { TOOL_MARKER } from "../config/markers.ts";
import { CODEX_PADDING_FILE } from "../scenarios/prompts.ts";
import {
  CHAT_SUMMARY_TOOL_CHOICE_LIMITATION,
  requestsNoToolForSummary,
  returnsProhibitedSummaryTool,
} from "./chat-summary-limitation.ts";
import { advertisedToolNames } from "./classify.ts";
import { toolCalls } from "./tool-calls.ts";

// Serve-time templating (model echo, unique response ids, computed usage)
// lives in @tokedex/llm-replay. What stays here is client knowledge: the
// argument shapes of the shell tools this suite's clients advertise, and the
// choice to retarget only the tool-call fixtures below.

type ShellCommand = {
  command: string;
  description: string;
  /** The output budget the call states, where its tool takes one. */
  maxOutputTokens?: number;
};

/**
 * The command each retargeted fixture's call runs: the tool turn prints the
 * matrix tool marker the scenario asserts on, and Codex's seed turn reads
 * the padding file from the cell's workspace (retargetedCommand adds the
 * budget that keeps all of it; a recorded call may have asked for less). Neither names a
 * directory, so a recorded one never reaches the client.
 */
const RETARGETED_COMMANDS = new Map<string, ShellCommand>([
  [
    "agent-tool",
    {
      command: `printf ${TOOL_MARKER}`,
      description: "Print the matrix marker",
    },
  ],
  [
    "agent-seed-tool",
    {
      command: `cat ${CODEX_PADDING_FILE}`,
      description: "Read the padding",
    },
  ],
]);

/**
 * The command a fixture's call is retargeted to. Codex's seed read states the
 * budget the provider's seed prompt asks for (config/compaction.ts), and
 * none where that prompt asks for none.
 */
function retargetedCommand(fixture: { provider: string; key: string }) {
  const shell = RETARGETED_COMMANDS.get(fixture.key);
  if (shell === undefined || fixture.key !== "agent-seed-tool") return shell;
  const { statedBudget } = codexSeed([fixture.provider]);
  return statedBudget === undefined
    ? shell
    : { ...shell, maxOutputTokens: statedBudget };
}

/**
 * Argument shapes per known tool name, taken from recorded live traffic:
 * codex and Stirrup advertise exec_command ({cmd}), claude Bash ({command,
 * description}), and Copilot, Pi, Mistral Vibe, DeepSeek Harness and Mirror
 * a `bash` tool ({command}, with a description where its schema declares
 * one). OpenCode's is `shell`, Grok Build's `Shell` and
 * Cline's `run_commands`, which takes a list.
 */
const TOOL_CALL_ARGUMENTS = new Map<
  string,
  (shell: ShellCommand) => Record<string, unknown>
>([
  ["Bash", ({ command, description }) => ({ command, description })],
  [
    COPILOT_SHELL_TOOL,
    ({ command, description }) => ({ command, description }),
  ],
  [
    "exec_command",
    ({ command, maxOutputTokens }) => ({
      cmd: command,
      ...(maxOutputTokens === undefined
        ? {}
        : { max_output_tokens: maxOutputTokens }),
    }),
  ],
  ["shell", ({ command }) => ({ command })],
  ["Shell", ({ command }) => ({ command })],
  [
    "run_terminal_command",
    ({ command, description }) => ({ command, description }),
  ],
  ["run_commands", ({ command }) => ({ commands: [command] })],
]);

/** The argument names a request's declaration of a tool lists, if any. */
function declaredProperties(wire: string, requestBody: unknown, name: string) {
  if (!isRecord(requestBody)) return undefined;
  for (const tool of asArray(requestBody.tools)) {
    if (!isRecord(tool)) continue;
    const declaration =
      wire === "chat-completions" && isRecord(tool.function)
        ? tool.function
        : tool;
    if (declaration.name !== name) continue;
    const schema =
      wire === "messages" ? declaration.input_schema : declaration.parameters;
    return isRecord(schema) && isRecord(schema.properties)
      ? new Set(Object.keys(schema.properties))
      : undefined;
  }
  return undefined;
}

/**
 * A known tool's arguments, keeping only those its declaration lists: the
 * same tool name takes a description in one client's schema and not in
 * another's.
 */
function shellArguments(
  wire: string,
  requestBody: unknown,
  name: string,
  shell: ShellCommand,
) {
  const args = TOOL_CALL_ARGUMENTS.get(name)?.(shell) ?? {};
  const declared = declaredProperties(wire, requestBody, name);
  return declared === undefined
    ? args
    : Object.fromEntries(
        Object.entries(args).filter(([key]) => declared.has(key)),
      );
}

/**
 * Serve a Responses call in the shape the request can take. Pinned Codex
 * offers some models only its code-mode `exec` (clients/codex-code-mode.ts):
 * a request that offers it and no `exec_command` function gets a code-mode
 * call running the command; any other gets a function call, which the
 * caller then names. Returns whether the call was served in code mode.
 */
function retargetResponsesCall(
  body: Parameters<typeof rewriteToolCall>[1],
  requestBody: unknown,
  names: readonly string[],
  shell: ShellCommand,
) {
  const codeMode =
    codeModeExecDeclared(requestBody) && !names.includes("exec_command");
  body.output = asArray(body.output).map((item) => {
    if (
      !isRecord(item) ||
      (item.type !== "function_call" && item.type !== "custom_tool_call")
    ) {
      return item;
    }
    if (codeMode) {
      return codeModeExecCall({
        callId: String(item.call_id),
        id: String(item.id),
        command: shell.command,
        ...(shell.maxOutputTokens === undefined
          ? {}
          : { maxOutputTokens: shell.maxOutputTokens }),
      });
    }
    if (item.type === "function_call") return item;
    return {
      arguments: "",
      call_id: item.call_id,
      id: item.id,
      name: item.name,
      status: item.status ?? "completed",
      type: "function_call",
    };
  });
  return codeMode;
}

/**
 * A fixture's recorded tool call carries the recording client's tool name,
 * but any client's request can replay it. Rewrite the call to a tool the
 * request actually advertises, preferring the known shell-style tools;
 * arguments follow the chosen tool's recorded shape.
 */
function retargetToolCall(
  wire: string,
  body: Parameters<typeof rewriteToolCall>[1],
  requestBody: unknown,
  shell: ShellCommand,
) {
  const names = advertisedToolNames(wire, requestBody);
  if (
    wire === "responses" &&
    retargetResponsesCall(body, requestBody, names, shell)
  ) {
    return;
  }
  const name =
    names.find(
      (candidate) =>
        TOOL_CALL_ARGUMENTS.has(candidate) && !FINISH_TOOLS.has(candidate),
    ) ?? names.find((candidate) => !FINISH_TOOLS.has(candidate));
  if (name === undefined) return;
  rewriteToolCall(
    wire,
    body,
    name,
    shellArguments(wire, requestBody, name, shell),
  );
}

/**
 * A recorded finish call names the recording client's finish tool. Rewrite
 * it to the finish tool the request declares, keeping its answer.
 */
function retargetFinishCall(
  wire: string,
  body: Parameters<typeof rewriteToolCall>[1],
  requestBody: unknown,
) {
  const name = advertisedToolNames(wire, requestBody).find((candidate) =>
    FINISH_TOOLS.has(candidate),
  );
  const [call] = toolCalls(wire, body);
  if (name === undefined || call === undefined || call.name === name) return;
  let args = call.args;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return;
    }
  }
  const text = finishCallText(String(call.name), args);
  if (text === undefined) return;
  rewriteToolCall(wire, body, name, finishCallArguments(name, text));
}

/**
 * A provider only calls a tool the request declared. A served call naming
 * anything else, after retargeting, is a replay the provider could not have
 * given, so it is reported as a replay mismatch.
 */
function undeclaredCallMismatch(
  wire: string,
  body: unknown,
  requestBody: unknown,
) {
  const declared = new Set(advertisedToolNames(wire, requestBody));
  const undeclared = toolCalls(wire, body)
    .map(({ name }) => String(name))
    .filter((name) => !declared.has(name));
  return undeclared.length === 0
    ? undefined
    : `the served tool call names ${undeclared.join(", ")}, which the request did not declare`;
}

/**
 * serveFixture with this suite's tool-call retargeting applied, and a served
 * call the request never declared reported as a mismatch.
 */
function serveFixture(options: Parameters<typeof serveFixtureCore>[0]) {
  const summary = CHAT_SUMMARY_TOOL_CHOICE_LIMITATION;
  const reviewedSummary =
    options.fixture.provider === summary.provider &&
    options.fixture.wire === summary.wire &&
    options.fixture.key === summary.key &&
    options.requestedModel === summary.model;
  if (reviewedSummary && !requestsNoToolForSummary(options.requestBody))
    return undefined;
  const served = serveFixtureCore({
    ...options,
    retarget: (fixture, body, requestBody) => {
      if (fixture.key === "agent-finish") {
        retargetFinishCall(fixture.wire, body, requestBody);
        return;
      }
      const shell = retargetedCommand(fixture);
      if (shell === undefined) return;
      retargetToolCall(fixture.wire, body, requestBody, shell);
    },
  });
  if (
    reviewedSummary &&
    (served === undefined ||
      served.fallbackFrom !== undefined ||
      !returnsProhibitedSummaryTool(served.status, served.body))
  )
    return undefined;
  if (served === undefined || options.requestBody === undefined) return served;
  const undeclared = undeclaredCallMismatch(
    options.fixture.wire,
    served.body,
    options.requestBody,
  );
  if (undeclared === undefined) return served;
  return {
    ...served,
    mismatch:
      served.mismatch === undefined
        ? undeclared
        : `${served.mismatch}; ${undeclared}`,
  };
}

export { RETARGETED_COMMANDS, computedTokens, retargetedCommand, serveFixture };
