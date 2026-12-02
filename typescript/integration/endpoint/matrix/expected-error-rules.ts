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
  // Stirrup's strict Chat turns on gpt-6-luna: the legacy gateway never runs
  // them (it posts OpenAI as Chat Completions) and the legacy Worker refuses
  // them, so both compiled lanes hold them to their own refusal:
  // gpt-5.6-luna takes Chat tools only with effort none.
  // Compiled refusals: endpoint-2026-09-28T07-28-15-208Z-3c4c0a0b and
  // endpoint-2026-09-28T07-35-52-484Z-8e667a87; legacy Worker refusals:
  // endpoint-2026-09-28T07-17-16-281Z-d73e58c2 and its reversed run.
  Object.freeze({
    clients: Object.freeze(["stirrup-agent"]),
    exactPaths: true,
    fidelities: Object.freeze(["strict"]),
    paths: Object.freeze(["$.reasoning.effort"]),
    protocols: Object.freeze(["chat-completions"]),
    refusalOnlyTargets: Object.freeze(["gateway-compiled", "worker-compiled"]),
    runtimes: Object.freeze(["compiled"]),
    scenarios: AGENT_SCENARIOS,
    slugs: Object.freeze(["openai/gpt-6-luna"]),
    status: 422,
  }),
  // Claude Code sends adaptive thinking on every turn. The Messages Groups
  // over OpenAI and Google models have no carrier for a reasoning mode, so
  // strict refuses it before dispatch, naming $.reasoning.mode; legacy
  // refuses these strict turns too (its mixed-group rules). Offline, every
  // such cell refused on both lanes: agent-tool
  // endpoint-2026-09-28T10-37-39-662Z-87bb096f and
  // endpoint-2026-09-28T10-37-55-252Z-0fedfefc; compaction
  // endpoint-2026-09-28T10-38-14-178Z-8a985cd7 and
  // endpoint-2026-09-28T10-38-30-106Z-57112fa4.
  Object.freeze({
    clients: Object.freeze(["claude-cli"]),
    fidelities: Object.freeze(["strict"]),
    protocols: Object.freeze(["messages"]),
    publicReason: "reasoning-control-unadmitted",
    reasonFragments: Object.freeze([
      "$.reasoning.mode",
      "is not supported by this model",
    ]),
    refusalOnlyTargets: Object.freeze(["gateway-compiled", "worker-compiled"]),
    runtimes: Object.freeze(["compiled"]),
    scenarios: AGENT_SCENARIOS,
    slugs: Object.freeze([
      "openai/gpt-6-luna",
      "google/gemini-3.8-flash",
      // The x-ai/grok-4.7 Messages Group, over an OpenAI-compatible host,
      // has no carrier for a reasoning mode either. Gate D refusals:
      // endpoint-2026-09-28T23-20-53-872Z-4b8c1b9e (gateway-compiled) and
      // endpoint-2026-09-28T23-32-44-145Z-3bda6868 (worker-compiled).
      "x-ai/grok-4.7",
      // x-ai/grok-4.5's Messages Group has reasoning.control but no carrier
      // for a mode either, so both its strict cells refuse at
      // $.reasoning.mode. Batch 4 refusals on both lanes, tool turn in
      // endpoint-2026-12-02T07-19-40-736Z-c00f91e4 (gateway) and
      // endpoint-2026-12-02T07-19-46-694Z-b40c1bca (worker), compaction in
      // endpoint-2026-12-02T07-19-28-590Z-25459012 and
      // endpoint-2026-12-02T07-19-33-398Z-fede51e8.
      "x-ai/grok-4.5",
    ]),
    status: 422,
  }),
  // Copilot sends Anthropic's manual thinking budget on every Messages turn.
  // The Messages Groups over OpenAI and Google models drop it only at best
  // effort, and Haiku 5.5 takes adaptive thinking only, so strict refuses it
  // before dispatch, naming $.reasoning.budgetTokens; legacy refuses these
  // strict turns too.
  Object.freeze({
    clients: Object.freeze(["copilot-cli"]),
    fidelities: Object.freeze(["strict"]),
    protocols: Object.freeze(["messages"]),
    publicReason: "reasoning-control-unadmitted",
    reasonFragments: Object.freeze([
      "$.reasoning.budgetTokens",
      "is not supported by this model",
    ]),
    refusalOnlyTargets: Object.freeze(["gateway-compiled", "worker-compiled"]),
    runtimes: Object.freeze(["compiled"]),
    scenarios: AGENT_SCENARIOS,
    // The x-ai/grok-4.7 Messages Group drops it only at best effort too
    // (gate D, the runs named above).
    slugs: Object.freeze([
      "openai/gpt-6-luna",
      "google/gemini-3.8-flash",
      "x-ai/grok-4.7",
      // Batch 4: the x-ai/grok-4.5 Messages Group carries no manual budget
      // either, and moonshotai/kimi-k2.6's binds no reasoning control at all.
      // Refused on both lanes in the runs named in the mode rule above; Kimi's
      // compaction cell is current recording debt rather than a refusal.
      "x-ai/grok-4.5",
      "moonshotai/kimi-k2.6",
    ]),
    status: 422,
  }),
  // claude-haiku-5-5's only member is Haiku 5.5, whose native Messages Group has
  // nothing that drops a manual budget, so Copilot is refused there at either
  // fidelity: endpoint-2026-10-15T22-53-51-388Z-c2bb2172 and endpoint-2026-10-15T23-07-31-396Z-e9ada98e.
  // MiniMax's native Messages Group binds adaptive thinking only and has no
  // drop for the budget either: both Copilot cells, at both fidelities, got
  // an admission 422 in endpoint-2026-11-03T12-56-30-373Z-556eede1
  // (gateway-compiled), and a mocked replay of that request gives this reason.
  Object.freeze({
    clients: Object.freeze(["copilot-cli"]),
    fidelities: Object.freeze(["strict", "best_effort"]),
    protocols: Object.freeze(["messages"]),
    publicReason: "reasoning-control-unadmitted",
    reasonFragments: Object.freeze([
      "$.reasoning.budgetTokens",
      "is not supported by this model",
    ]),
    refusalOnlyTargets: Object.freeze(["gateway-compiled", "worker-compiled"]),
    runtimes: Object.freeze(["compiled"]),
    scenarios: AGENT_SCENARIOS,
    slugs: Object.freeze(["anthropic/claude-haiku-5.5", "minimax/minimax-m3"]),
    status: 422,
  }),
  // Claude Code sends its environment block as a mid-conversation system
  // turn. MiniMax's Messages wire takes none, so best effort hoists it into
  // the leading system prompt and reports it, and strict refuses before
  // dispatch at exactly $.input: endpoint-2026-11-03T12-56-30-373Z-556eede1
  // (gateway-compiled) refused both strict cells there.
  Object.freeze({
    clients: Object.freeze(["claude-cli"]),
    exactPaths: true,
    fidelities: Object.freeze(["strict"]),
    paths: Object.freeze(["$.input"]),
    protocols: Object.freeze(["messages"]),
    reasonFragments: Object.freeze([
      "request cannot be represented by this deployment without losing required state:",
    ]),
    refusalOnlyTargets: Object.freeze(["gateway-compiled", "worker-compiled"]),
    runtimes: Object.freeze(["compiled"]),
    scenarios: AGENT_SCENARIOS,
    slugs: Object.freeze(["minimax/minimax-m3"]),
    status: 422,
  }),
  // Copilot's Responses compaction sends a prompt cache hint. gemini-3.8-flash's
  // Gemini Groups drop it only at best effort, so strict refuses the loop
  // before dispatch at exactly $.promptCache; the legacy Worker refuses it too
  // and the legacy gateway fails the cell. Gate D refusals on both compiled
  // lanes: endpoint-2026-09-28T23-20-53-872Z-4b8c1b9e and
  // endpoint-2026-09-28T23-32-44-145Z-3bda6868. The x-ai/grok-4.7 Responses
  // Group is not here: it carries the hint's key in a request header, so
  // strict serves the loop.
  Object.freeze({
    clients: Object.freeze(["copilot-cli"]),
    exactPaths: true,
    fidelities: Object.freeze(["strict"]),
    paths: Object.freeze(["$.promptCache"]),
    protocols: Object.freeze(["responses"]),
    refusalOnlyTargets: Object.freeze(["gateway-compiled", "worker-compiled"]),
    runtimes: Object.freeze(["compiled"]),
    scenarios: Object.freeze(["agent-native-compaction"]),
    slugs: Object.freeze(["google/gemini-3.8-flash"]),
    status: 422,
  }),
  // The x-ai/grok-4.7 Responses Group takes Copilot's custom tool by the
  // same reviewed approximation as gemini-3.8-flash below, on Chat Completions
  // (legacy never served it), so strict refuses the tool turn. Its
  // compaction loop declares no custom tool and is served.
  // claude-haiku-5-5's Haiku 5.5 takes it only reshaped too: both compiled lanes
  // refused its strict tool turn at the custom tool, endpoint-2026-10-15T22-53-51-388Z-c2bb2172
  // and endpoint-2026-10-15T23-07-31-396Z-e9ada98e.
  Object.freeze({
    clients: Object.freeze(["copilot-cli"]),
    fidelities: Object.freeze(["strict"]),
    protocols: Object.freeze(["responses"]),
    publicReason: "tool-requires-best-effort",
    reasonFragments: Object.freeze(["custom", "only at best effort"]),
    refusalOnlyTargets: Object.freeze(["gateway-compiled", "worker-compiled"]),
    runtimes: Object.freeze(["compiled"]),
    scenarios: Object.freeze(["agent-tool-turn"]),
    slugs: Object.freeze(["x-ai/grok-4.7", "anthropic/claude-haiku-5.5"]),
    status: 422,
  }),
  // Copilot declares apply_patch as a custom tool. gemini-3.8-flash serves it only
  // at best effort, as a string function, so strict refuses it before
  // dispatch, naming the tool; legacy refuses these strict turns too.
  Object.freeze({
    clients: Object.freeze(["copilot-cli"]),
    fidelities: Object.freeze(["strict"]),
    protocols: Object.freeze(["responses"]),
    publicReason: "tool-requires-best-effort",
    reasonFragments: Object.freeze(["custom", "only at best effort"]),
    refusalOnlyTargets: Object.freeze(["gateway-compiled", "worker-compiled"]),
    runtimes: Object.freeze(["compiled"]),
    scenarios: AGENT_SCENARIOS,
    slugs: Object.freeze(["google/gemini-3.8-flash"]),
    status: 422,
  }),
  // Codex asks for reasoning.summary "auto" on every model it has no metadata
  // for. gemini-3.8-flash's Gemini 3.8 Flash Groups bind no summary, so both
  // compiled lanes refuse Codex's first request at admission, naming the
  // setting, before anything is dispatched; the legacy Worker refuses both
  // cells too. Offline: compaction endpoint-2026-09-28T08-00-19-983Z-9e618819
  // (gateway-compiled) and endpoint-2026-09-28T08-00-36-978Z-fb836005
  // (worker-compiled); the tool turn in the gate's compiled runs
  // endpoint-2026-09-28T10-09-43-626Z-bb31fa99 and
  // endpoint-2026-09-28T10-17-52-442Z-65e5d5cd.
  Object.freeze({
    clients: Object.freeze(["codex-cli"]),
    fidelities: Object.freeze(["strict"]),
    protocols: Object.freeze(["responses"]),
    publicReason: "reasoning-summary-unadmitted",
    reasonFragments: Object.freeze(["model_reasoning_summary"]),
    refusalOnlyTargets: Object.freeze(["gateway-compiled", "worker-compiled"]),
    runtimes: Object.freeze(["compiled"]),
    scenarios: AGENT_SCENARIOS,
    // Haiku 5.5, claude-haiku-5-5's member, binds no summary either; this check
    // runs before its namespace-tool one. Both compiled lanes refused both
    // cells here: endpoint-2026-10-15T22-53-51-388Z-c2bb2172 (gateway-compiled)
    // and endpoint-2026-10-15T23-07-31-396Z-e9ada98e (worker-compiled).
    slugs: Object.freeze([
      "google/gemini-3.8-flash",
      "anthropic/claude-haiku-5.5",
    ]),
    status: 422,
  }),
  // x-ai/grok-4.7 binds Codex's summary but serves it only approximately (xAI always
  // returns a detailed summary), so strict refuses the loop before dispatch at
  // exactly $.reasoning.summary, as main refused it at admission. Mocked
  // compiled runs endpoint-2026-10-15T08-29-10-166Z-e990f2be (gateway) and
  // endpoint-2026-10-15T08-30-30-004Z-edf7c16f (Worker) refused both cells.
  Object.freeze({
    clients: Object.freeze(["codex-cli"]),
    exactPaths: true,
    fidelities: Object.freeze(["strict"]),
    paths: Object.freeze(["$.reasoning.summary"]),
    protocols: Object.freeze(["responses"]),
    refusalOnlyTargets: Object.freeze(["gateway-compiled", "worker-compiled"]),
    runtimes: Object.freeze(["compiled"]),
    scenarios: AGENT_SCENARIOS,
    slugs: Object.freeze(["x-ai/grok-4.7"]),
    status: 422,
  }),
  // Copilot's strict Chat turns on gpt-6-luna are refused before dispatch at
  // exactly $.reasoning.effort, as Stirrup's are above. main c6112800's own
  // gpt-6-luna Group refused both cells the same way, with the same fixtures
  // and client: offline replays endpoint-2026-11-23T09-31-55-997Z-a9c8cb2c
  // (gateway, main) against endpoint-2026-11-23T09-26-52-911Z-d7550e4c
  // (gateway, this branch), and endpoint-2026-11-23T09-36-05-230Z-88db0a05
  // (Worker, main) against endpoint-2026-11-23T09-34-45-973Z-f6caafbb
  // (Worker, this branch).
  Object.freeze({
    clients: Object.freeze(["copilot-cli"]),
    exactPaths: true,
    fidelities: Object.freeze(["strict"]),
    paths: Object.freeze(["$.reasoning.effort"]),
    protocols: Object.freeze(["chat-completions"]),
    refusalOnlyTargets: Object.freeze(["gateway-compiled", "worker-compiled"]),
    runtimes: Object.freeze(["compiled"]),
    scenarios: AGENT_SCENARIOS,
    slugs: Object.freeze(["openai/gpt-6-luna"]),
    status: 422,
    targets: Object.freeze(["gateway-compiled", "worker-compiled"]),
    unservedOnly: true,
  }),
  // Copilot's compaction turn names a reasoning effort, and Sarvam's
  // sarvam-105b, Liquid's lfm3-1.7b and Celeris's celeris-1 bind none, so
  // strict refuses it at admission, before dispatch, naming
  // $.reasoning.effort; best effort drops it with a reported degradation.
  Object.freeze({
    clients: Object.freeze(["copilot-cli"]),
    fidelities: Object.freeze(["strict"]),
    protocols: Object.freeze(["chat-completions"]),
    publicReason: "reasoning-control-unadmitted",
    reasonFragments: Object.freeze([
      "$.reasoning.effort",
      "is not supported by this model",
    ]),
    refusalOnlyTargets: Object.freeze(["gateway-compiled", "worker-compiled"]),
    runtimes: Object.freeze(["compiled"]),
    scenarios: Object.freeze(["agent-native-compaction"]),
    slugs: Object.freeze([
      "sarvamai/sarvam-105b",
      "liquid/lfm-3-1.7b",
      "celeris/celeris-1",
    ]),
    status: 422,
    targets: Object.freeze(["gateway-compiled", "worker-compiled"]),
  }),
  // Each built-in router's reviewed refusals live with its coverage.
  ...routerRefusalRules(),
  // Claude Code 2.1.280 compacts differently when the visible model id is maker-prefixed;
  // controlled before/after on main 26f4eef and #1139 5930f7a: bare 4/4 expected_client_limitation,
  // prefixed 4/4 semantic_pass_reduced_evidence, zero fallback/mismatch.

  // Copilot never compacts on the Messages dialect at best effort on
  // gpt-6-luna either: every turn is served, below the point its Responses
  // sibling compacts. main c6112800's own gpt-6-luna Group gave the same rows
  // in the gateway replays named above, and on the Worker in
  // endpoint-2026-11-23T09-40-33-261Z-a1b0b5bc (main) against
  // endpoint-2026-11-23T09-40-30-652Z-9b824a1d (this branch), every turn and
  // model call alike; only Copilot's background-task ticks differ.
  // gemini-3.8-flash has no own Messages Group on main to compare; on this
  // branch its cell matches the gpt-6-luna pattern, turn for turn and with the
  // same disclosure, in gateway endpoint-2026-11-23T09-39-50-728Z-f7d35345 and
  // Worker endpoint-2026-11-23T09-40-30-652Z-9b824a1d.
  Object.freeze({
    clientLimitation: "native automatic compaction event was absent",
    clients: Object.freeze(["copilot-cli"]),
    fidelities: Object.freeze(["best_effort"]),
    protocols: Object.freeze(["messages"]),
    runtimes: Object.freeze(["compiled"]),
    scenarios: Object.freeze(["agent-native-compaction"]),
    // Batch 4's x-ai/grok-4.5 Messages cell is the same outcome: every turn
    // served, no 4xx anywhere, and the row classifies
    // client_compaction_unavailable, in gateway
    // endpoint-2026-12-02T07-19-28-590Z-25459012 and worker
    // endpoint-2026-12-02T07-19-33-398Z-fede51e8.
    slugs: Object.freeze([
      "openai/gpt-6-luna",
      "google/gemini-3.8-flash",
      "x-ai/grok-4.5",
    ]),
  }),
  // ---------------------------------------------------------------- batch 4
  // The models batch 4 admitted bind less than the agent scenarios ask for,
  // and the compiled gateways refuse them at admission. Every rule below was
  // drawn from the same four runs on batch 4's inputs head, each cell on both
  // lanes: the tool turn in endpoint-2026-12-02T07-19-40-736Z-c00f91e4
  // (gateway-compiled) and endpoint-2026-12-02T07-19-46-694Z-b40c1bca
  // (worker-compiled), the compaction loop in
  // endpoint-2026-12-02T07-19-28-590Z-25459012 and
  // endpoint-2026-12-02T07-19-33-398Z-fede51e8. These are literal rules where
  // the derived ladder in mock/scope.ts would be better; see the cleanup note.
  //
  // Claude Code's Messages turns and Codex's Responses turns on the three
  // Groups that bind no tool roundtrip (meta-llama/llama-3.3-70b-instruct on
  // Messages, x-ai/grok-4.20 and x-ai/grok-4.3 on either wire): an agent turn
  // declares tools, the Group admits none, and public admission reports only
  // its code, so the body is the bare "request is not supported".
  ...[
    { clients: ["claude-cli"], protocols: ["messages"] },
    { clients: ["codex-cli"], protocols: ["responses"] },
  ].map(({ clients, protocols }): Readonly<FidelityRule> =>
    Object.freeze({
      clients: Object.freeze(clients),
      protocols: Object.freeze(protocols),
      publicReason: "unsupported",
      reasonFragments: Object.freeze(["request is not supported"]),
      refusalOnlyTargets: Object.freeze([
        "gateway-compiled",
        "worker-compiled",
      ]),
      runtimes: Object.freeze(["compiled"]),
      scenarios: AGENT_SCENARIOS,
      slugs: Object.freeze([
        "meta-llama/llama-3.3-70b-instruct",
        "x-ai/grok-4.20",
        "x-ai/grok-4.3",
      ]),
      status: 422,
    }),
  ),
  // Copilot's compaction loop on the same two Groups. Its tool turn is
  // refused by the derived ladder instead, naming the tool, so only the
  // compaction scenario is here.
  ...[
    {
      protocols: ["chat-completions"],
      slugs: ["meta-llama/llama-3.3-70b-instruct"],
    },
    { protocols: ["responses"], slugs: ["x-ai/grok-4.5"] },
  ].map(({ protocols, slugs }): Readonly<FidelityRule> =>
    Object.freeze({
      clients: Object.freeze(["copilot-cli"]),
      protocols: Object.freeze(protocols),
      publicReason: "unsupported",
      reasonFragments: Object.freeze(["request is not supported"]),
      refusalOnlyTargets: Object.freeze([
        "gateway-compiled",
        "worker-compiled",
      ]),
      runtimes: Object.freeze(["compiled"]),
      scenarios: Object.freeze(["agent-native-compaction"]),
      slugs: Object.freeze(slugs),
      status: 422,
    }),
  ),
  // moonshotai/kimi-k2.6's Groups bind no reasoning control, so each client's
  // own reasoning setting is refused by name on the wire it sends it: Claude
  // Code's effort on Messages, Codex's summary on Responses, Copilot's effort
  // on Chat. Only the tool turn is here; the compaction cells of those three
  // coordinates are not refusals.
  ...[
    {
      clients: ["claude-cli"],
      protocols: ["messages"],
      fidelities: ["strict"],
      path: "$.reasoning.effort",
    },
    {
      clients: ["codex-cli"],
      protocols: ["responses"],
      fidelities: ["strict"],
      path: "$.reasoning.summary",
    },
    {
      clients: ["copilot-cli"],
      protocols: ["chat-completions"],
      fidelities: ["best_effort"],
      path: "$.reasoning.effort",
    },
  ].map(({ clients, protocols, fidelities, path }): Readonly<FidelityRule> =>
    Object.freeze({
      clients: Object.freeze(clients),
      fidelities: Object.freeze(fidelities),
      protocols: Object.freeze(protocols),
      publicReason: "reasoning-control-unadmitted",
      reasonFragments: Object.freeze([path, "is not supported by this model"]),
      refusalOnlyTargets: Object.freeze([
        "gateway-compiled",
        "worker-compiled",
      ]),
      runtimes: Object.freeze(["compiled"]),
      scenarios: Object.freeze(["agent-tool-turn"]),
      slugs: Object.freeze(["moonshotai/kimi-k2.6"]),
      status: 422,
    }),
  ),
  // Codex asks for a reasoning summary on every model it has no metadata for.
  // The x-ai/grok-4.5 Responses Group binds reasoning.control but no summary,
  // so both fidelities are refused at admission, naming the Codex setting.
  Object.freeze({
    clients: Object.freeze(["codex-cli"]),
    fidelities: Object.freeze(["best_effort", "strict"]),
    protocols: Object.freeze(["responses"]),
    publicReason: "reasoning-summary-unadmitted",
    reasonFragments: Object.freeze(["model_reasoning_summary"]),
    refusalOnlyTargets: Object.freeze(["gateway-compiled", "worker-compiled"]),
    runtimes: Object.freeze(["compiled"]),
    scenarios: Object.freeze(["agent-tool-turn"]),
    slugs: Object.freeze(["x-ai/grok-4.5"]),
    status: 422,
  }),
  // Copilot declares apply_patch as a custom tool. The x-ai/grok-4.5
  // Responses Group binds tools.function-roundtrip and no custom roundtrip at
  // all, not even reshaped at best effort as grok-4.7 does, so the tool
  // itself is unadmitted at either fidelity and the refusal names it.
  Object.freeze({
    clients: Object.freeze(["copilot-cli"]),
    fidelities: Object.freeze(["best_effort", "strict"]),
    protocols: Object.freeze(["responses"]),
    publicReason: "unadmitted-tool",
    reasonFragments: Object.freeze([
      "custom",
      "is not supported by this model",
    ]),
    refusalOnlyTargets: Object.freeze(["gateway-compiled", "worker-compiled"]),
    runtimes: Object.freeze(["compiled"]),
    scenarios: Object.freeze(["agent-tool-turn"]),
    slugs: Object.freeze(["x-ai/grok-4.5"]),
    status: 422,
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
