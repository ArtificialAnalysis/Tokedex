import { cellKey, type MatrixCell } from "./cells.ts";
import { FIDELITIES } from "./dimensions.ts";
import {
  buildFableRecordCells,
  FABLE_RECORD_MODEL,
} from "./fable-record-cells.ts";
import {
  ENCRYPTED_REASONING_INCLUDE_MODEL,
  ENCRYPTED_REASONING_INCLUDE_SCENARIO,
} from "../scenarios/encrypted-reasoning-include.ts";

export const DIRECT_GROUPS_ENV = "AA_ROUTER_INTEGRATION_DIRECT_GROUPS";
export const DIRECT_GROUP_DELAY_SCENARIO = "direct-group-delayed-tool-result";
export const DIRECT_GROUP_RETENTION_MS = 24 * 60 * 60 * 1000;
export const DIRECT_GROUP_DELAY_MODELS = Object.freeze([
  "openai/gpt-5.6-sol",
  "anthropic/claude-sonnet-5",
  "anthropic/claude-opus-5",
]);
export const DIRECT_GROUP_MODELS = Object.freeze([
  ...DIRECT_GROUP_DELAY_MODELS,
  FABLE_RECORD_MODEL,
  ENCRYPTED_REASONING_INCLUDE_MODEL,
]);

export function buildDirectGroupCells(): readonly MatrixCell[] {
  return Object.freeze([
    ...DIRECT_GROUP_DELAY_MODELS.flatMap((slug) => {
      const protocol = slug === "openai/gpt-5.6-sol" ? "responses" : "messages";
      const clients =
        slug === "openai/gpt-5.6-sol"
          ? ["codex-cli", "copilot-cli"]
          : ["claude-cli"];
      return FIDELITIES.flatMap((fidelity) =>
        [
          ...clients.map((client) => ({ scenario: "agent-tool-turn", client })),
          { scenario: "non-agent-one-shot", client: "curl" },
          { scenario: DIRECT_GROUP_DELAY_SCENARIO, client: "http" },
        ].map((coordinate) => {
          const cell = { ...coordinate, slug, protocol, fidelity };
          return Object.freeze({
            ...cell,
            id: cellKey(cell),
            static_limitation: undefined,
          });
        }),
      );
    }),
    ...buildFableRecordCells().flatMap((recordCell) =>
      FIDELITIES.map((fidelity) => {
        const cell = { ...recordCell, fidelity };
        return Object.freeze({ ...cell, id: cellKey(cell) });
      }),
    ),
    // A synthetic transport contract, not a fabricated provider recording.
    ...FIDELITIES.map((fidelity) => {
      const cell = {
        scenario: ENCRYPTED_REASONING_INCLUDE_SCENARIO,
        client: "curl",
        protocol: "responses",
        slug: ENCRYPTED_REASONING_INCLUDE_MODEL,
        fidelity,
      };
      return Object.freeze({
        ...cell,
        id: cellKey(cell),
        static_limitation: undefined,
      });
    }),
  ]);
}
