/**
 * The tools a finish-protocol client ends its run with, each with the
 * argument that carries its answer and the rest of a call's arguments:
 * Stirrup's `finish` and Cline's `submit_and_exit`. The turn after the tool
 * result of a client that declares one classifies as agent-finish, and the
 * replay double retargets a recorded finish call to the one the request
 * declares.
 */
const FINISH_TOOLS: ReadonlyMap<
  string,
  { text: string; rest: Readonly<Record<string, unknown>> }
> = new Map([
  ["finish", { text: "reason", rest: { paths: [] } }],
  ["submit_and_exit", { text: "summary", rest: { verified: true } }],
]);

/** The matrix clients that declare a finish tool: they send agent-finish, never agent-post-tool. */
const FINISH_TOOL_CLIENTS: readonly string[] = Object.freeze(["stirrup-agent"]);

/** A finish call's answer, or undefined for any other call. */
function finishCallText(name: string, args: unknown): string | undefined {
  const tool = FINISH_TOOLS.get(name);
  if (tool === undefined || typeof args !== "object" || args === null)
    return undefined;
  const text = (args as Record<string, unknown>)[tool.text];
  return typeof text === "string" ? text : undefined;
}

/** The arguments of a call to a finish tool that answers with `text`. */
function finishCallArguments(name: string, text: string) {
  const tool = FINISH_TOOLS.get(name);
  if (tool === undefined) throw new Error(`${name} is not a finish tool`);
  return { [tool.text]: text, ...tool.rest };
}

export {
  FINISH_TOOLS,
  FINISH_TOOL_CLIENTS,
  finishCallArguments,
  finishCallText,
};
