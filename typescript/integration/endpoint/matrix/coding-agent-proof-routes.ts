// Reviewed clients' proof coordinates. Reuse these same pinned routes for
// a small paid canary when a harness changes. Never substitute another host.
export const HEADLESS_AGENT_ROUTES: Readonly<Record<string, string>> =
  Object.freeze({
    responses: "openai/gpt-6-luna",
    "chat-completions": "deepseek/deepseek-v4-flash",
    messages: "anthropic/claude-haiku-5.5",
  });

export const PROOF_ROUTES = {
  responses: { provider: "openai", wire: "responses" },
  messages: { provider: "anthropic", wire: "messages" },
  google: { provider: "google", wire: "generate-content" },
  chat: { provider: "deepinfra", wire: "chat-completions" },
} as const;
