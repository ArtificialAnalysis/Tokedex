import { cellKey, type MatrixCell } from "./cells.ts";

export const FABLE_RECORD_SCOPE = "fable-record";
export const FABLE_AGENT_RECORD_SCOPE = "fable-agent-record";
export const FABLE_RECORD_ENV = "AA_ROUTER_INTEGRATION_FABLE_RECORD";
export const FABLE_RECORD_MODEL = "anthropic/claude-fable-5.1";

export function buildFableRecordCells(): readonly MatrixCell[] {
  return Object.freeze(
    [
      { scenario: "non-agent-one-shot", client: "curl" },
      { scenario: "non-agent-transcript-replay", client: "curl" },
      { scenario: "agent-tool-turn", client: "claude-cli" },
    ].map((coordinate) => {
      const cell = {
        ...coordinate,
        slug: FABLE_RECORD_MODEL,
        protocol: "messages",
        fidelity: "strict",
      };
      return Object.freeze({
        ...cell,
        id: cellKey(cell),
        static_limitation: undefined,
      });
    }),
  );
}
