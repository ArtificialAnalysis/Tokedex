const PROTOCOLS = Object.freeze([
  Object.freeze({ id: "responses", path: "/v1/responses" }),
  Object.freeze({ id: "chat-completions", path: "/v1/chat/completions" }),
  Object.freeze({ id: "messages", path: "/v1/messages" }),
]);

const FIDELITIES = Object.freeze(["strict", "best_effort"]);

/**
 * The coding agents the gateway dashboard sets up besides Codex and Claude
 * Code (packages/gateway-dashboard/src/agent-configs.ts), each pinned in
 * clients/pins.json under its matrix client id and driven headless by
 * clients/headless-agents.ts. Cursor has no headless mode.
 */
const HEADLESS_AGENT_CLIENTS = Object.freeze([
  "opencode",
  "pi",
  "grok-build",
  "kimi-code",
  "mistral-vibe",
  "deepseek-harness",
  "mirror",
  "cline",
] as const);
export type HeadlessAgentClient = (typeof HEADLESS_AGENT_CLIENTS)[number];

function isHeadlessAgentClient(client: string): client is HeadlessAgentClient {
  return (HEADLESS_AGENT_CLIENTS as readonly string[]).includes(client);
}

const SCENARIOS = Object.freeze([
  Object.freeze({
    id: "agent-tool-turn",
    clients: Object.freeze([
      "codex-cli",
      "claude-cli",
      "copilot-cli",
      "stirrup-agent",
      ...HEADLESS_AGENT_CLIENTS,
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

export {
  FIDELITIES,
  HEADLESS_AGENT_CLIENTS,
  PROTOCOLS,
  SCENARIOS,
  isHeadlessAgentClient,
};
