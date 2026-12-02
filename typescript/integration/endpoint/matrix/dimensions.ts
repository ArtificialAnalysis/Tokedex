const PROTOCOLS = Object.freeze([
  Object.freeze({ id: "responses", path: "/v1/responses" }),
  Object.freeze({ id: "chat-completions", path: "/v1/chat/completions" }),
  Object.freeze({ id: "messages", path: "/v1/messages" }),
]);

const FIDELITIES = Object.freeze(["strict", "best_effort"]);

const SCENARIOS = Object.freeze([
  Object.freeze({
    id: "agent-tool-turn",
    clients: Object.freeze([
      "codex-cli",
      "claude-cli",
      "copilot-cli",
      "stirrup-agent",
    ]),
  }),
  Object.freeze({
    id: "agent-native-compaction",
    clients: Object.freeze([
      "codex-cli",
      "claude-cli",
      "copilot-cli",
      "stirrup-agent",
    ]),
  }),
  Object.freeze({
    id: "non-agent-one-shot",
    clients: Object.freeze(["stirrup", "curl"]),
  }),
  Object.freeze({
    id: "non-agent-transcript-replay",
    clients: Object.freeze(["stirrup", "curl"]),
  }),
  Object.freeze({
    id: "non-agent-native-continuation",
    clients: Object.freeze(["stirrup", "curl"]),
  }),
]);

export { FIDELITIES, PROTOCOLS, SCENARIOS };
