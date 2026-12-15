import { createHash } from "node:crypto";

/**
 * Codex's code-mode shell on the OpenAI Responses wire. For some models
 * (gpt-5.6-luna among them) pinned Codex declares no top-level tools: an
 * `additional_tools` developer item carries a `functions` namespace whose
 * custom `exec` tool takes code, and the model runs a command by calling it
 * with `text(await tools.exec_command({cmd:"…"}))`. The compiled-client
 * fixture scripts that call, and the replay double serves it to a request
 * that offers nothing else.
 */

type WireRecord = Record<string, unknown>;

const CODE_MODE_NAMESPACE = "functions";
const CODE_MODE_EXEC = "exec";
// Captured from the pinned Codex 0.152.0 default Responses profile.  Retain
// the digest rather than an approximation of its grammar source.
const CODE_MODE_LARK_SHA256 =
  "8eead048e20069c17fcd0b6fe5ee9ed29364868723f8e08889de146a2b4b7a8e";

function isWireRecord(value: unknown): value is WireRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function wireRecords(value: unknown): WireRecord[] {
  return Array.isArray(value) ? value.filter(isWireRecord) : [];
}

/** The tools a Responses request declares in its `additional_tools` items. */
function additionalTools(body: unknown): WireRecord[] {
  if (!isWireRecord(body)) return [];
  return wireRecords(body.input)
    .filter(
      (item) => item.type === "additional_tools" && item.role === "developer",
    )
    .flatMap((item) => wireRecords(item.tools));
}

/**
 * Every tool name a Responses request declares, at the top level and in
 * `additional_tools`; a namespace contributes its members as
 * `namespace.name`, the way a call names them.
 */
function declaredResponsesTools(body: unknown): string[] {
  const tools = [
    ...(isWireRecord(body) ? wireRecords(body.tools) : []),
    ...additionalTools(body),
  ];
  return tools.flatMap((tool) => {
    if (typeof tool.name !== "string") return [];
    if (tool.type !== "namespace") return [tool.name];
    return wireRecords(tool.tools).flatMap((member) =>
      typeof member.name === "string" ? [`${tool.name}.${member.name}`] : [],
    );
  });
}

/** The tool a Responses output item calls, as `namespace.name` when namespaced. */
function responsesCallName(item: unknown): string | undefined {
  if (!isWireRecord(item)) return undefined;
  if (item.type !== "function_call" && item.type !== "custom_tool_call") {
    return undefined;
  }
  if (typeof item.name !== "string") return undefined;
  return typeof item.namespace === "string"
    ? `${item.namespace}.${item.name}`
    : item.name;
}

/** Whether a Responses input item carries a function or custom tool's output. */
function isResponsesToolOutput(item: unknown) {
  return (
    isWireRecord(item) &&
    (item.type === "function_call_output" ||
      item.type === "custom_tool_call_output")
  );
}

/** Whether a request declares Codex's code-mode `exec` with the pinned grammar. */
function codeModeExecDeclared(body: unknown) {
  return additionalTools(body).some(
    (tool) =>
      tool.type === "namespace" &&
      tool.name === CODE_MODE_NAMESPACE &&
      wireRecords(tool.tools).some((member) => {
        const format = isWireRecord(member.format) ? member.format : {};
        return (
          member.type === "custom" &&
          member.name === CODE_MODE_EXEC &&
          format.type === "grammar" &&
          format.syntax === "lark" &&
          typeof format.definition === "string" &&
          createHash("sha256").update(format.definition).digest("hex") ===
            CODE_MODE_LARK_SHA256
        );
      }),
  );
}

/** The code a code-mode `exec` call runs for one shell command. */
function codeModeExecInput(command: string, maxOutputTokens?: number) {
  const budget =
    maxOutputTokens === undefined
      ? ""
      : `,max_output_tokens:${String(maxOutputTokens)}`;
  return `text(await tools.exec_command({cmd:${JSON.stringify(command)}${budget}}));`;
}

/** A completed code-mode `exec` call that runs `command`. */
function codeModeExecCall({
  callId,
  id,
  command,
  maxOutputTokens,
}: {
  callId: string;
  id: string;
  command: string;
  maxOutputTokens?: number;
}) {
  return {
    call_id: callId,
    id,
    input: codeModeExecInput(command, maxOutputTokens),
    name: CODE_MODE_EXEC,
    namespace: CODE_MODE_NAMESPACE,
    status: "completed",
    type: "custom_tool_call",
  };
}

export {
  CODE_MODE_EXEC,
  CODE_MODE_NAMESPACE,
  additionalTools,
  codeModeExecCall,
  codeModeExecDeclared,
  codeModeExecInput,
  declaredResponsesTools,
  isResponsesToolOutput,
  responsesCallName,
};
