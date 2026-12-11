import { PROTOCOLS } from "./dimensions.ts";
import type { Coordinates } from "../report/types.ts";

const NATIVE_PROTOCOLS: Readonly<Record<string, ReadonlySet<string>>> =
  Object.freeze({
    "codex-cli": new Set(["responses"]),
    "claude-cli": new Set(["messages"]),
    "copilot-cli": new Set(PROTOCOLS.map(({ id }) => id)),
    "stirrup-agent": new Set(["responses", "chat-completions"]),
    stirrup: new Set(["responses", "chat-completions"]),
    curl: new Set(PROTOCOLS.map(({ id }) => id)),
    // The APIs the dashboard's generated setup points each headless agent at
    // (packages/gateway-dashboard/src/agent-configs.ts).
    opencode: new Set(["responses", "chat-completions"]),
    pi: new Set(["responses", "chat-completions"]),
    "grok-build": new Set(["responses", "chat-completions"]),
    "kimi-code": new Set(["responses", "messages"]),
    "mistral-vibe": new Set(["responses"]),
    "deepseek-harness": new Set(["responses", "chat-completions"]),
    mirror: new Set(["responses", "chat-completions"]),
    cline: new Set(["chat-completions"]),
  });

const CONTINUATION_PROTOCOLS = new Set(["responses"]);
const CLIENT_NATIVE_CONTINUATION: Readonly<
  Record<string, ReadonlySet<string>>
> = Object.freeze({
  stirrup: new Set<string>(),
  curl: new Set(["responses"]),
});

function staticLimitation(cell: Coordinates) {
  const native = NATIVE_PROTOCOLS[cell.client];
  if (native === undefined)
    throw new Error(`unknown matrix client: ${cell.client}`);
  if (!native.has(cell.protocol)) {
    return {
      classification: "client_interface_unsupported",
      boundary: "client_pre_dispatch",
      reason: `${cell.client} cannot natively originate ${cell.protocol}`,
      supportability: {
        eventually_supportable: false,
        confidence: "high",
        owner: "client",
        required_change: `the upstream ${cell.client} would need to add a native ${cell.protocol} transport`,
        semantics: "impossible_without_client_change",
      },
    };
  }
  if (cell.scenario === "non-agent-native-continuation") {
    if (!CONTINUATION_PROTOCOLS.has(cell.protocol)) {
      return {
        classification: "protocol_continuation_unsupported",
        boundary: "public_protocol",
        reason: `${cell.protocol} defines no server-side continuation primitive`,
        supportability: {
          eventually_supportable: false,
          confidence: "high",
          owner: "public_protocol",
          required_change:
            "use client-managed transcript replay; do not invent a continuation field",
          semantics: "fundamentally_not_in_protocol",
        },
      };
    }
    const clientProtocols = CLIENT_NATIVE_CONTINUATION[cell.client];
    if (clientProtocols === undefined || !clientProtocols.has(cell.protocol)) {
      return {
        classification: "client_interface_unsupported",
        boundary: "client_pre_dispatch",
        reason: `${cell.client} exposes no native ${cell.protocol} continuation API`,
        supportability: {
          eventually_supportable: false,
          confidence: "high",
          owner: "client",
          required_change: `the upstream ${cell.client} API would need to expose ${cell.protocol} continuation`,
          semantics: "impossible_without_client_change",
        },
      };
    }
  }
  return undefined;
}

export { staticLimitation };
