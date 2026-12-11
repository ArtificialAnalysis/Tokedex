import { cellKey, type MatrixCell } from "./cells.ts";

export const PROVIDER_PIN_SCOPE = "provider-pins";
export const PROVIDER_PIN_ENV = "AA_ROUTER_INTEGRATION_PROVIDER_PINS";

/**
 * Agent clients on multi-provider Groups, each tool turn pinned to one
 * provider through the gateway's provider pin, so every host a Group lists
 * is recorded and replayed on its own. Target data: which client runs on
 * which public model, at which fidelity, and the providers its cells pin.
 * Codex's Responses tool turn on gpt-oss-120b reaches its members' Chat
 * Completions wire only at best effort: strict refuses the reasoning summary
 * Codex asks for. Copilot has no cell here: it declares a custom tool
 * (apply_patch), which no gpt-oss-120b Group takes, so either dialect
 * refuses its tool turn. Claude Code pins no Bedrock member yet: the gateway
 * passes on the client's `anthropic-beta` values, and Bedrock answers 400 to
 * one it does not know (prompt-caching-scope-2026-01-05, on 2026-11-29).
 */
const PROVIDER_PIN_TARGETS = Object.freeze([
  {
    slug: "anthropic/claude-sonnet-5.5",
    client: "claude-cli",
    protocol: "messages",
    fidelity: "strict",
    providers: ["azure"],
  },
  {
    slug: "openai/gpt-oss-120b",
    client: "codex-cli",
    protocol: "responses",
    fidelity: "best_effort",
    providers: ["azure", "amazon-bedrock"],
  },
  // Azure's gpt-oss-120b streams every tool call at index 0, which the gateway
  // reads as separate calls for the other agents too, at the fidelity the
  // dashboard's setup gets. No recording holds Cline's finish call there.
  ...Object.entries({
    "claude-cli": "messages",
    "kimi-code": "messages",
    "mistral-vibe": "responses",
    opencode: "chat-completions",
    pi: "chat-completions",
    "grok-build": "chat-completions",
    "deepseek-harness": "chat-completions",
    mirror: "chat-completions",
  }).map(([client, protocol]) => ({
    slug: "openai/gpt-oss-120b",
    client,
    protocol,
    fidelity: "best_effort",
    providers: ["azure"],
  })),
]);

export const PROVIDER_PIN_MODELS = Object.freeze([
  ...new Set(PROVIDER_PIN_TARGETS.map((target) => target.slug)),
]);

export const PROVIDER_PIN_REQUEST_BUDGETS: Readonly<Record<string, number>> =
  Object.freeze({ "agent-tool-turn": 6 });

/** One tool turn per target and provider, pinned to that provider. */
export function buildProviderPinCells(): readonly MatrixCell[] {
  return Object.freeze(
    PROVIDER_PIN_TARGETS.flatMap(({ providers, ...target }) =>
      providers.map((provider) => {
        const cell = {
          scenario: "agent-tool-turn",
          client: target.client,
          protocol: target.protocol,
          slug: target.slug,
          fidelity: target.fidelity,
          providers: Object.freeze([provider]),
        };
        return Object.freeze({
          ...cell,
          id: cellKey(cell),
          static_limitation: undefined,
        });
      }),
    ),
  );
}
