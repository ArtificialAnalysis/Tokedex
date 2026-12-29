import { routerRefusalRules } from "./router-coverage.ts";

const AGENT_SCENARIOS = Object.freeze([
  "agent-tool-turn",
  "agent-native-compaction",
]);

export type FidelityRule = {
  reviewReason?: string;
  clients: readonly string[];
  /**
   * The degradation codes the refusal names. A rule without codes or
   * `reasonFragments` is keyed on `paths` alone, as a compiled refusal is:
   * its body names the refused paths, never the codes.
   */
  codes?: readonly string[];
  protocols: readonly string[];
  scenarios: readonly string[];
  slugs: readonly string[];
  fidelities?: readonly string[];
  lossModes?: readonly string[];
  requireStatus?: boolean;
  /**
   * The status the refusal must carry, 400 when absent. Gateways
   * refuse a strict request with 422.
   */
  status?: number;
  exactCodes?: boolean;
  reasonFragments?: readonly string[];
  paths?: readonly string[];
  exactPaths?: boolean;
  /**
   * The runtimes whose evidence the rule was drawn from; absent means the
   * compiled lane. A compiled target refuses in its own vocabulary, so a
   * compiled rule is added from compiled evidence, never inherited, and only
   * from a gateway whose preflight found it honouring `x-tokedex-fidelity-policy`;
   * a compiled row from any other gateway matches no rule.
   */
  runtimes?: readonly string[];
  /**
   * The targets whose evidence the rule was drawn from; absent means every
   * target of its runtimes. A refusal one gateway variant gives and another serves is
   * that gateway variant's alone, so a rule drawn from it must not excuse the other.
   */
  targets?: readonly string[];
  /**
   * Targets where a cell the rule matches is refused and never served: its
   * family is the refusal alone, so a served run is out of family, and it
   * needs no fixture. Each must be a target the rule applies to.
   */
  refusalOnlyTargets?: readonly string[];
  /**
   * A compiled admission refusal the gateway names by this public reason rather
   * than a fidelity refusal. The rule then covers a `gateway_admission_failure`
   * row, matched by `reasonFragments` from the gateway's wording, and must be
   * compiled-only.
   */
  publicReason?: string;
  /**
   * Instead of a refusal: the router serves every turn and the client itself
   * reports this message, so its native compaction is unavailable here. The
   * cell's family is that outcome alone; it keeps its fixtures, since it is served.
   */
  clientLimitation?: string;
  /** The sole path the gateway refused on the client’s compaction request. */
  compactionRefusalPath?: string;
  /**
   * Instead of a refusal: the router relays every model answer unchanged and
   * the client itself fails on what the model said, with exactly this
   * message. The cell is served, so it keeps its fixtures; its family is that
   * outcome alone.
   */
  modelLimitation?: string;
  /**
   * With `modelLimitation`, the cell's last model answer exactly as the
   * model gave it: no visible text, and calls to exactly these tools in this
   * order. A router that rewrote, dropped or renamed a call fails the cell.
   */
  modelLimitationAnswer?: Readonly<{ toolCalls: readonly string[] }>;
  /**
   * The refusal answers the cell's first model request: no earlier answer
   * served it, so nothing was dispatched before the refusal.
   */
  unservedOnly?: true;
  /** A strict Chat result turn after this deployment's recorded shell call. */
  toolEchoRefusalAfter?: string;
};

const FIDELITY_RULES: readonly Readonly<FidelityRule>[] = Object.freeze([
  ...["gateway-compiled", "worker-compiled"].map(
    (target): Readonly<FidelityRule> =>
      Object.freeze({
        clients: ["http"],
        protocols: ["responses", "chat-completions", "messages"],
        scenarios: ["continuation-loss"],
        slugs: ["google/gemini-3.8-flash"],
        fidelities: ["strict"],
        lossModes:
          target === "worker-compiled"
            ? ["delayed", "config-change", "model-switch"]
            : ["delayed", "restart", "config-change", "model-switch"],
        reasonFragments: [
          "request cannot be represented by this deployment without losing required state:",
        ],
        paths: ["$.input[1].providerState"],
        exactPaths: true,
        status: 422,
        requireStatus: true,
        runtimes: ["compiled"],
        targets: [target],
        refusalOnlyTargets: [target],
      }),
  ),
  // Each built-in router's reviewed refusals live with its coverage.
  ...routerRefusalRules(),
  // Gateway replay endpoint-2026-12-28T08-17-04-915Z-0c567f7b. Alibaba
  // issued the call on Messages. Strict cannot omit the echoed reasoning in
  // a mixed Group or transfer the issued tool call to the Chat host.
  Object.freeze({
    clients: Object.freeze(["stirrup-agent"]),
    protocols: Object.freeze(["chat-completions"]),
    scenarios: Object.freeze(["agent-tool-turn"]),
    slugs: Object.freeze(["qwen/qwen4-35b-a3b"]),
    fidelities: Object.freeze(["strict"]),
    runtimes: Object.freeze(["compiled"]),
    targets: Object.freeze(["gateway-compiled"]),
    toolEchoRefusalAfter: "alibaba-messages--qwen4-35b-a3b--default",
    status: 422,
    paths: Object.freeze(["$.input[4]"]),
    exactPaths: true,
  }),
  // Mistral Small 4 often, not always, answers Stirrup's compaction summarize
  // turn, which offers no tools, with only a call to `finish`, a tool from an
  // earlier turn's list: it did on 3 of 4 live summarize turns, and answered
  // the other with a text summary. The router relays that call unchanged, as
  // Mistral sent it, and Stirrup then fails, since a summary needs text. Both
  // fidelities send the same summarize request shape and share one recorded
  // fixture, so both replay the recorded call. Stirrup's own result never
  // says whether the provider was dispatched, so the row's
  // provider_dispatched is "unknown"; a serving deployment answering the
  // cell's turns stands in for it, since only a dispatch is answered.
  Object.freeze({
    clients: Object.freeze(["stirrup-agent"]),
    fidelities: Object.freeze(["best_effort", "strict"]),
    modelLimitation:
      "Summarizer response contained no text blocks; cannot summarize context",
    modelLimitationAnswer: Object.freeze({
      toolCalls: Object.freeze(["finish"]),
    }),
    protocols: Object.freeze(["chat-completions"]),
    reviewReason:
      'Mistral Small 4 often, not always (3 of 4 live summarize turns), answers a no-tools summarize turn with only a call to an earlier turn\'s tool; the router relays it unchanged and Stirrup fails to summarize. Both fidelities replay the shared recorded fixture. Stirrup never reports dispatch, so provider_dispatched "unknown" with a serving deployment answering counts as dispatched: only a dispatch is answered.',
    runtimes: Object.freeze(["compiled"]),
    scenarios: Object.freeze(["agent-native-compaction"]),
    slugs: Object.freeze(["mistralai/mistral-small-2603"]),
    targets: Object.freeze(["gateway-compiled", "worker-compiled"]),
  }),
]);

/**
 * Recorded answers the fixture generator keeps although they serve no key:
 * each is the model's own answer that a modelLimitation rule names, a call to
 * a tool its request did not offer, relayed unchanged. Kept as the fixture,
 * replay holds the cell to that limitation: if the gateway dropped, rewrote
 * or refused the call, the client's failure or the answers would change and
 * the cell would fail. Each entry names the modelLimitation rule's slug and
 * scenario it is kept for, and nothing else is admitted
 * (generate-fixtures.ts, `limitationTrigger`).
 */
const MODEL_LIMITATION_FIXTURES = Object.freeze([
  Object.freeze({
    provider: "mistral",
    wire: "chat-completions",
    key: "agent-summarize",
    model: "mistral-small-2603",
    rule: Object.freeze({
      slug: "mistralai/mistral-small-2603",
      scenario: "agent-native-compaction",
    }),
  }),
]);

for (const entry of MODEL_LIMITATION_FIXTURES) {
  if (
    !FIDELITY_RULES.some(
      (rule) =>
        rule.modelLimitation !== undefined &&
        rule.slugs?.includes(entry.rule.slug) === true &&
        rule.scenarios.includes(entry.rule.scenario),
    )
  ) {
    throw new Error(
      `model-limitation fixture ${entry.provider}/${entry.wire}/${entry.key}/${entry.model} cites no modelLimitation rule`,
    );
  }
}

export { AGENT_SCENARIOS, FIDELITY_RULES, MODEL_LIMITATION_FIXTURES };
