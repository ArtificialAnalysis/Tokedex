import { cellKey, type MatrixCell } from "./cells.ts";
import { FIDELITIES, PROTOCOLS } from "./dimensions.ts";

export const DIRECT_RECORD_SCOPE = "direct-record";
export const DIRECT_RECORD_ENV = "AA_ROUTER_INTEGRATION_DIRECT_RECORD";

/** The refreshed models whose own direct Groups a live run proves. */
export const DIRECT_RECORD_MODELS = Object.freeze([
  "openai/gpt-6-luna",
  "openai/gpt-6.1-sol",
  "anthropic/claude-opus-5.5",
  "anthropic/claude-sonnet-5.5",
  "anthropic/claude-haiku-5.5",
]);

export const DIRECT_RECORD_REQUEST_BUDGETS: Readonly<Record<string, number>> =
  Object.freeze({
    "non-agent-one-shot": 2,
    "agent-tool-turn": 6,
  });

/**
 * A one-shot on each client dialect, and a tool turn from the model's own
 * native agent client, at both fidelities.
 */
export function buildDirectRecordCells(): readonly MatrixCell[] {
  return Object.freeze(
    DIRECT_RECORD_MODELS.flatMap((slug) => {
      const agent = slug.startsWith("anthropic/")
        ? { client: "claude-cli", protocol: "messages" }
        : { client: "codex-cli", protocol: "responses" };
      return FIDELITIES.flatMap((fidelity) =>
        [
          ...PROTOCOLS.map(({ id }) => ({
            scenario: "non-agent-one-shot",
            client: "curl",
            protocol: id,
          })),
          { scenario: "agent-tool-turn", ...agent },
        ].map((coordinate) => {
          const cell = { ...coordinate, slug, fidelity };
          return Object.freeze({
            ...cell,
            id: cellKey(cell),
            static_limitation: undefined,
          });
        }),
      );
    }),
  );
}
