// Load for Pi sessions where each new user request requires a tool.
export default function requireTool(pi) {
  pi.registerFlag("answer-after-tool", {
    type: "boolean",
    description: "Answer after the tool returns on single-action requests.",
    default: false,
  });
  pi.registerFlag("tool-sequence", {
    type: "string",
    description:
      "Choose these tools in order for each user request, then answer.",
  });
  pi.on("before_provider_request", (event, ctx) => {
    const payload = event.payload;
    if (
      ctx.model?.api !== "openai-completions" ||
      !Array.isArray(payload?.messages)
    )
      return;
    if (
      !Array.isArray(payload.tools) ||
      !payload.tools.some((tool) => tool.type === "function")
    )
      return;
    if (payload.tool_choice !== undefined && payload.tool_choice !== "auto")
      return;
    const sequence = pi.getFlag("tool-sequence");
    if (typeof sequence === "string") {
      const start = payload.messages.findLastIndex(
        (message) => message.role === "user",
      );
      if (start === -1) return;
      const steps = sequence.split(",").map((name) => name.trim());
      const available = new Set(
        payload.tools.map((tool) => tool.function?.name),
      );
      if (steps.some((name) => !name || !available.has(name))) {
        throw new Error(
          "Every name in --tool-sequence must be an active function.",
        );
      }
      const history = payload.messages.slice(start + 1);
      const returned = new Set(
        history
          .filter((message) => message.role === "tool")
          .map((message) => message.tool_call_id),
      );
      const completed = history
        .filter((message) => message.role === "assistant")
        .flatMap((message) => message.tool_calls ?? [])
        .filter((call) => call.id && returned.has(call.id));
      if (
        completed.some((call, index) => call.function?.name !== steps[index])
      ) {
        throw new Error("Completed tool calls differ from --tool-sequence.");
      }
      const next = steps[completed.length];
      return {
        ...payload,
        tool_choice: next
          ? { type: "function", function: { name: next } }
          : "none",
      };
    }
    const role = payload.messages.at(-1)?.role;
    if (role === "user") return { ...payload, tool_choice: "required" };
    if (role === "tool" && pi.getFlag("answer-after-tool") === true)
      return { ...payload, tool_choice: "none" };
  });
}
