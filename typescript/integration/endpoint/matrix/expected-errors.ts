import { COMPILED_GROUP_PUBLIC_REASONS } from "@tokedex/engine";

import { policyTargetKind } from "../targets/capabilities.ts";
import { FIDELITY_RULES } from "./expected-error-rules.ts";
import type { FidelityRule } from "./expected-error-rules.ts";
import type { MatrixCell } from "../matrix/cells.ts";
import type { Coordinates, DispositionRow } from "../report/types.ts";

/**
 * The compiled gateways' admission refusal of a request its Group has no
 * capability for. It names no Engine public reason, only this public code.
 */
const UNSUPPORTED_REQUEST_REASON = "unsupported";

/** Whether a rule can match a cell on `targetKind` at all. */
function ruleAppliesTo(
  rule: FidelityRule,
  targetKind: string,
  runtime = "compiled",
) {
  return (
    (rule.runtimes ?? ["compiled"]).includes(runtime) &&
    (rule.targets === undefined ||
      rule.targets.includes(policyTargetKind(targetKind, runtime)))
  );
}

/**
 * Rejects a rule whose refusal-only targets name one it never applies to,
 * where the claim could not be checked against a single row, and a public-
 * reason rule that names no reason the Engine has, reaches past the compiled
 * lane, or could match without its gateway's wording.
 */
function assertFidelityRules(rules: readonly FidelityRule[]) {
  for (const [index, rule] of rules.entries()) {
    if (rule.publicReason !== undefined) {
      const problem = ![
        ...COMPILED_GROUP_PUBLIC_REASONS,
        UNSUPPORTED_REQUEST_REASON,
      ].includes(rule.publicReason)
        ? `names public reason ${rule.publicReason}, which the Engine does not have`
        : rule.runtimes?.length !== 1 || rule.runtimes[0] !== "compiled"
          ? "names a public reason but is not compiled-only"
          : (rule.reasonFragments?.length ?? 0) === 0 ||
              rule.codes !== undefined ||
              rule.paths !== undefined
            ? "names a public reason but is not matched by reason fragments alone"
            : undefined;
      if (problem !== undefined) {
        throw new Error(`fidelity rule ${String(index)} ${problem}`);
      }
    }
    if (
      (rule.modelLimitation === undefined) !==
      (rule.modelLimitationAnswer === undefined)
    ) {
      throw new Error(
        `fidelity rule ${String(index)} names a model limitation without its last answer, or the answer alone`,
      );
    }
    if (rule.modelLimitation !== undefined) {
      const problem =
        rule.runtimes?.length !== 1 || rule.runtimes[0] !== "compiled"
          ? "names a model limitation but is not compiled-only"
          : rule.publicReason !== undefined ||
              rule.clientLimitation !== undefined ||
              rule.codes !== undefined ||
              rule.paths !== undefined ||
              rule.reasonFragments !== undefined ||
              rule.refusalOnlyTargets !== undefined
            ? "names a model limitation and another outcome"
            : undefined;
      if (problem !== undefined) {
        throw new Error(`fidelity rule ${String(index)} ${problem}`);
      }
    }
    if (rule.clientLimitation !== undefined) {
      const problem =
        rule.runtimes?.length !== 1 || rule.runtimes[0] !== "compiled"
          ? "names a client limitation but is not compiled-only"
          : rule.publicReason !== undefined ||
              rule.codes !== undefined ||
              rule.paths !== undefined ||
              rule.reasonFragments !== undefined ||
              rule.refusalOnlyTargets !== undefined
            ? "names a client limitation and a refusal"
            : !rule.scenarios.every((scenario) =>
                  scenario.includes("compaction"),
                )
              ? "names a client limitation outside compaction"
              : undefined;
      if (problem !== undefined) {
        throw new Error(`fidelity rule ${String(index)} ${problem}`);
      }
    }
    for (const target of rule.refusalOnlyTargets ?? []) {
      if (!ruleAppliesTo(rule, target)) {
        throw new Error(
          `fidelity rule ${String(index)} names refusal-only target ${target}, which it does not apply to`,
        );
      }
    }
  }
}

assertFidelityRules(FIDELITY_RULES);

type RefusalCell = Pick<
  MatrixCell,
  "client" | "protocol" | "scenario" | "slug" | "fidelity"
>;

/** A rule that holds exactly this cell, on a compiled target, to one 422 refusal. */
function cellRefusal(
  cell: RefusalCell,
  targetKind: string,
  publicReason: string | undefined,
  reasonFragments: readonly string[],
): Readonly<FidelityRule> {
  const target = policyTargetKind(targetKind);
  return Object.freeze({
    clients: Object.freeze([cell.client]),
    protocols: Object.freeze([cell.protocol]),
    scenarios: Object.freeze([cell.scenario]),
    slugs: Object.freeze([cell.slug]),
    fidelities: Object.freeze([cell.fidelity]),
    runtimes: Object.freeze(["compiled"]),
    targets: Object.freeze([target]),
    refusalOnlyTargets: Object.freeze([target]),
    ...(publicReason === undefined ? {} : { publicReason }),
    status: 422,
    reasonFragments: Object.freeze([...reasonFragments]),
  });
}

/**
 * The refusal a cell's tool roundtrip meets on a compiled route whose Groups
 * lack `tools.function-roundtrip`: the gateway refuses it at admission, so the
 * cell expects that refusal alone and needs no tool recording.
 */
function toolRoundtripRefusal(cell: RefusalCell, targetKind: string) {
  return cellRefusal(cell, targetKind, UNSUPPORTED_REQUEST_REASON, [
    UNSUPPORTED_REQUEST_REASON,
    "function tools and tool calls are not supported by this model",
  ]);
}

const SEARCH_REFUSAL =
  "This route cannot preserve the requested web search. Choose a compatible model or turn off web search in your client if it supports that option.";

function cachedSearchRefusal(cell: RefusalCell, targetKind: string) {
  return cellRefusal(cell, targetKind, "web-search-unsupported", [
    SEARCH_REFUSAL,
  ]);
}

// Search admission precedes the historical reasoning and tool refusals.
// Require the actual declaration, the gateway's complete public response
// and the replay double's evidence that no candidate was tried.
function refusedCachedSearch(row: DispositionRow) {
  const answers = modelAnswers(row);
  const [answer] = answers;
  if (
    row.classification !== "gateway_admission_failure" ||
    row.provider_dispatched !== false ||
    row.serving_deployment_answered !== false ||
    row.proxy_model_requests !== 1 ||
    answers.length !== 1 ||
    answer?.path !== "/v1/responses" ||
    answer.cachedWebSearch !== true ||
    answer.completed !== true ||
    answer.route?.deployment !== undefined ||
    answer.status !== 422 ||
    row.proxy_error_status !== 422 ||
    row.proxy_error_code !== UNSUPPORTED_REQUEST_REASON ||
    rejectionStatus(row) !== 422 ||
    !answer.error_body
  )
    return false;
  try {
    const { error } = JSON.parse(answer.error_body) as {
      error?: { code?: unknown; type?: unknown; message?: unknown };
    };
    return (
      error?.code === UNSUPPORTED_REQUEST_REASON &&
      error.type === "invalid_request_error" &&
      error.message === SEARCH_REFUSAL
    );
  } catch {
    return false;
  }
}

/**
 * The refusal a Responses continuation meets on a compiled route whose Groups
 * bind no `continuation.provider-state`: the turn carrying the provider's own
 * state is refused at admission, under the same public code as any other
 * request a Group has no capability for. The turn before it is served.
 */
function providerStateContinuationRefusal(
  cell: RefusalCell,
  targetKind: string,
) {
  return cellRefusal(cell, targetKind, UNSUPPORTED_REQUEST_REASON, [
    UNSUPPORTED_REQUEST_REASON,
    "provider state this model cannot take",
  ]);
}

/**
 * The strict refusal a compiled target gives a custom tool its Group serves
 * only at best effort, as a string function.
 */
function customToolRefusal(cell: RefusalCell, targetKind: string) {
  return cellRefusal(cell, targetKind, "tool-requires-best-effort", [
    "custom",
    "only at best effort",
  ]);
}

/**
 * The strict refusal a compiled target gives a reasoning effort its Group
 * drops only at best effort, because the model binds no effort.
 */
function unboundEffortRefusal(cell: RefusalCell, targetKind: string) {
  return cellRefusal(cell, targetKind, "reasoning-effort-unadmitted", [
    "$.reasoning.effort",
    "is not supported by this model",
  ]);
}

/**
 * The strict refusal a Chat tool turn meets when its route pins effort none
 * for tools, before the custom tool is checked.
 */
function chatEffortNoneRefusal(cell: RefusalCell, targetKind: string) {
  return cellRefusal(
    cell,
    targetKind,
    "chat-tools-require-effort-none-or-best-effort",
    ["require reasoning_effort", "on Chat Completions"],
  );
}

/**
 * The refusal a compiled target gives a custom tool its Group neither
 * round-trips nor approximates.
 */
function unadmittedCustomToolRefusal(cell: RefusalCell, targetKind: string) {
  // Client output may escape the quotes around the type.
  return cellRefusal(cell, targetKind, "unadmitted-tool", [
    "] of type ",
    "custom",
    "is not supported by this model",
  ]);
}

/**
 * The refusal a compiled target gives a custom tool whose format is a grammar
 * when its route sends custom tools to a Responses API as a function of one
 * string, which cannot carry a grammar. It names no public reason, so it is a
 * fidelity rejection. The path names the tool's index, which the client
 * decides, so only the refused field is matched.
 */
function customToolGrammarRefusal(cell: RefusalCell, targetKind: string) {
  return cellRefusal(cell, targetKind, undefined, [
    "request cannot be represented by this deployment without losing required state: $.tools[",
    "].format",
  ]);
}

/**
 * The refusal a compiled target gives a reasoning effort outside its Group's
 * effort domain.
 */
function effortValueRefusal(
  cell: RefusalCell,
  targetKind: string,
  servesWithoutEffort = false,
) {
  return cellRefusal(cell, targetKind, "reasoning-effort-value-unadmitted", [
    "$.reasoning.effort",
    servesWithoutEffort ? "serves requests without one" : "accepts only",
  ]);
}

/** A client's automatic choice must be refused on the first request, before dispatch. */
function explicitToolChoiceRefusal(
  cell: RefusalCell,
  targetKind: string,
): FidelityRule {
  const target = policyTargetKind(targetKind);
  return {
    clients: [cell.client],
    protocols: [cell.protocol],
    scenarios: [cell.scenario],
    slugs: [cell.slug],
    fidelities: [cell.fidelity],
    runtimes: ["compiled"],
    targets: [target],
    refusalOnlyTargets: [target],
    status: 422,
    paths: ["$.toolChoice"],
    exactPaths: true,
    unservedOnly: true,
  };
}

/** Whether a rule the cell matches holds it to the refusal alone there. */
function refusalOnly(
  cell: Partial<Coordinates>,
  runtime: string,
  targetKind: string,
  rules: readonly FidelityRule[] = FIDELITY_RULES,
) {
  return rules.some(
    (rule) =>
      rule.refusalOnlyTargets?.includes(
        policyTargetKind(targetKind, runtime),
      ) === true && matchesRule(cell, rule, runtime, targetKind),
  );
}

function matchesRule(
  cell: Partial<Coordinates>,
  rule: FidelityRule,
  runtime: string = "compiled",
  targetKind: string | undefined = undefined,
) {
  return (
    (rule.runtimes ?? ["compiled"]).includes(runtime) &&
    (rule.targets === undefined ||
      (targetKind !== undefined &&
        rule.targets.includes(policyTargetKind(targetKind, runtime)))) &&
    rule.clients.includes(cell.client ?? "") &&
    rule.protocols.includes(cell.protocol ?? "") &&
    rule.scenarios.includes(cell.scenario ?? "") &&
    rule.slugs.includes(cell.slug ?? "") &&
    (rule.lossModes === undefined ||
      rule.lossModes.includes(cell.loss ?? "")) &&
    (rule.fidelities ?? ["strict", "best_effort"]).includes(cell.fidelity ?? "")
  );
}

function issueCodes(reason: unknown) {
  return [
    ...new Set(
      String(reason).match(
        /(?:provider\.(?:fidelity|degradation)|gateway\.fidelity)\.[a-z0-9_.-]+/giu,
      ) ?? [],
    ),
  ];
}

// A path ends on a name or an index, never on a sentence's full stop: the
// Worker words a refusal "...: $.reasoning.effort. Tools on...".
function issuePaths(reason: unknown) {
  return [
    ...new Set(
      String(reason).match(/\$\.[A-Za-z0-9_$.[\]-]*[A-Za-z0-9_$\]]/gu) ?? [],
    ),
  ];
}

function isExpectedFidelityRejection(
  row: DispositionRow,
  rules: readonly Readonly<FidelityRule>[] = FIDELITY_RULES,
) {
  if (row.target_runtime !== "compiled") return false;
  const runtime = "compiled";
  if (
    rules.some(
      (rule) =>
        rule.publicReason === "web-search-unsupported" &&
        matchesRule(row, rule, runtime, row.target_kind),
    )
  )
    return false;
  // A gateway that ignores the caller's policy refuses at its group's
  // default, so its refusals cannot stand for the policy the cell asked for.
  if (runtime === "compiled" && row.fidelity_header !== "honoured") {
    return false;
  }
  return rules.some((rule) => {
    if (
      rule.publicReason !== undefined ||
      rule.clientLimitation !== undefined ||
      (rule.unservedOnly === true && !unserved(row, rule)) ||
      !matchesRule(row, rule, runtime, row.target_kind) ||
      (rule.toolEchoRefusalAfter !== undefined &&
        !refusedToolEcho(row, rule)) ||
      (rule.requireStatus !== false &&
        rejectionStatus(row) !== (rule.status ?? 400))
    ) {
      return false;
    }
    const observed = issueCodes(row.reason).sort();
    const allowed = [...(rule.codes ?? [])].sort();
    const codesMatch =
      observed.length > 0 &&
      (rule.exactCodes === true
        ? observed.length === allowed.length &&
          observed.every((code, index) => code === allowed[index])
        : observed.every((code) => allowed.includes(code)));
    const fragmentsMatch =
      rule.reasonFragments !== undefined &&
      rule.reasonFragments.every((fragment) =>
        String(row.reason).includes(fragment),
      );
    const pathKeyed =
      rule.codes === undefined && rule.reasonFragments === undefined;
    if (!pathKeyed && !codesMatch && !fragmentsMatch) return false;
    if (rule.paths === undefined) return !pathKeyed;
    const observedPaths = issuePaths(row.reason).sort();
    // Keyed on paths alone, a refusal that names none proves nothing.
    if (pathKeyed && observedPaths.length === 0) return false;
    const allowedPaths = [...rule.paths].sort();
    return rule.exactPaths === true
      ? observedPaths.length === allowedPaths.length &&
          observedPaths.every((path, index) => path === allowedPaths[index])
      : observedPaths.every((path) => allowedPaths.includes(path));
  });
}

function rejectionStatus(row: DispositionRow) {
  for (const candidate of [row.status, row.status_code, row.http_status]) {
    if (candidate === null || candidate === undefined || candidate === "") {
      continue;
    }
    const parsed = Number(candidate);
    if (Number.isInteger(parsed)) return parsed;
  }
  const reason = String(row.reason ?? "");
  const match = reason.match(
    /(?:unexpected status|API Error:|Error code:|HTTP)\s*(\d{3})|["'](?:api_error_status|error_status|statusCode)["']\s*:\s*(\d{3})/iu,
  );
  return Number(match?.[1] ?? match?.[2] ?? 0);
}

/**
 * The public reason of the rule whose admission refusal a compiled row is: a
 * named reason is refused before any candidate is dispatched, whatever the
 * dispatch evidence the client output left.
 */
function expectedPublicReason(
  row: DispositionRow,
  rules: readonly Readonly<FidelityRule>[] = FIDELITY_RULES,
) {
  if (row.target_runtime !== "compiled" || row.fidelity_header !== "honoured") {
    return undefined;
  }
  if (
    rules.some(
      (rule) =>
        rule.publicReason === "web-search-unsupported" &&
        matchesRule(row, rule, "compiled", row.target_kind),
    )
  )
    return refusedCachedSearch(row) ? "web-search-unsupported" : undefined;
  return rules.find(
    (rule) =>
      rule.publicReason !== undefined &&
      matchesRule(row, rule, "compiled", row.target_kind) &&
      (rule.unservedOnly
        ? row.provider_dispatched === false &&
          row.proxy_error_code === UNSUPPORTED_REQUEST_REASON &&
          unserved(row, {
            ...rule,
            paths: issuePaths(rule.reasonFragments?.join(" ")),
          })
        : rule.requireStatus === false ||
          rejectionStatus(row) === (rule.status ?? 422)) &&
      (rule.reasonFragments ?? []).every((fragment) =>
        (rule.unservedOnly
          ? modelAnswers(row)[0]?.error_body
          : String(row.reason)
        )?.includes(fragment),
      ),
  )?.publicReason;
}

/** The answers to the cell's model requests, leaving out client telemetry. */
function modelAnswers(row: DispositionRow) {
  return (row.proxy_answers ?? []).filter((answer) =>
    answer.path.startsWith("/v1/"),
  );
}

function refusedToolEcho(row: DispositionRow, rule: Readonly<FidelityRule>) {
  const answers = modelAnswers(row);
  const [first, result] = answers;
  if (
    row.provider_dispatched !== false ||
    row.serving_deployment_answered !== true ||
    row.proxy_model_requests !== 2 ||
    answers.length !== 2 ||
    row.replay_fallback?.length ||
    first?.path !== "/v1/chat/completions" ||
    first.status !== 200 ||
    !first.completed ||
    first.terminal !== "success" ||
    first.route?.deployment !== rule.toolEchoRefusalAfter ||
    first.route?.fidelity_policy !== "strict" ||
    first.admitted_fidelity_policy !== "strict" ||
    first.output?.tool_calls.join() !== "exec_command" ||
    result?.path !== first.path ||
    !result.strictChatToolEcho ||
    !result.completed ||
    result.route?.deployment ||
    result.status !== 422 ||
    row.proxy_error_status !== 422 ||
    row.proxy_error_code !== "unsupported"
  )
    return false;
  try {
    const { error } = JSON.parse(result.error_body ?? "");
    return (
      error.code === "unsupported" &&
      error.type === "invalid_request_error" &&
      error.message ===
        `request cannot be represented by this deployment without losing required state: ${rule.paths?.[0]}`
    );
  } catch {
    return false;
  }
}

/**
 * The refusal answered the cell's only model request, and that answer itself
 * names the rule's status and exactly its paths: no earlier answer served
 * the cell or failed another way, and the client retried nothing.
 */
function unserved(row: DispositionRow, rule: Readonly<FidelityRule>) {
  const answers = modelAnswers(row);
  const status = rule.status ?? 400;
  // Every path the refusal's whole body names, not only its display text.
  const observed = issuePaths(answers[0]?.error_body ?? "").sort();
  const expected = [...(rule.paths ?? [])].sort();
  return (
    row.serving_deployment_answered === false &&
    row.proxy_model_requests === 1 &&
    answers.length === 1 &&
    answers[0]!.status === status &&
    row.proxy_error_status === status &&
    expected.length > 0 &&
    observed.length === expected.length &&
    observed.every((path, index) => path === expected[index])
  );
}

/** A seed and its tool turn, at least, before the client could compact. */
const LIMITATION_MIN_TURNS = 2;

/**
 * Whether a compiled row is the client limitation a rule names. Each of the
 * client's model requests was answered by a serving deployment under the
 * policy its compiled Group admits for the cell's request, each answer
 * ended on its dialect's success terminal with no error frame and reached
 * the client whole, the client says it completed the tool turn and its
 * answer, each of its invocations ended on its own successful result, and it
 * neither tried to compact nor failed anything: its only report is the
 * rule's message, word for word.
 */
function isExpectedClientLimitation(
  row: DispositionRow,
  rules: readonly Readonly<FidelityRule>[] = FIDELITY_RULES,
) {
  if (
    row.target_runtime !== "compiled" ||
    row.fidelity_header !== "honoured" ||
    row.classification !== "client_compaction_unavailable" ||
    row.serving_deployment_answered !== true
  ) {
    return false;
  }
  const answers = modelAnswers(row);
  let evidence: {
    client?: unknown;
    message?: unknown;
    completed?: { tool_turn?: unknown; final_answer?: unknown };
    limitation?: {
      runs?: unknown;
      recoveries?: unknown;
      successful_runs?: unknown;
      errored?: unknown;
      compaction_attempted?: unknown;
    };
    event_counts?: Record<string, unknown>;
    error_messages?: unknown;
  };
  try {
    evidence = JSON.parse(String(row.reason)) as typeof evidence;
  } catch {
    return false;
  }
  const rule = rules.find(
    (rule) =>
      rule.clientLimitation !== undefined &&
      evidence.message === rule.clientLimitation &&
      matchesRule(row, rule, "compiled", row.target_kind),
  );
  if (
    !rule ||
    evidence.client !== row.client ||
    evidence.completed?.tool_turn !== true ||
    evidence.completed.final_answer !== true ||
    answers.length < LIMITATION_MIN_TURNS ||
    row.proxy_model_requests !== answers.length
  )
    return false;
  const served = (answer: (typeof answers)[number]) =>
    answer.completed === true &&
    answer.terminal === "success" &&
    answer.status >= 200 &&
    answer.status < 300 &&
    !!answer.route?.deployment &&
    answer.admitted_fidelity_policy !== undefined &&
    answer.route.fidelity_policy === answer.admitted_fidelity_policy;
  if (rule.compactionRefusalPath !== undefined) {
    // Copilot can finish a shell turn after its background summary was refused.
    // A served summary, including a recovered retry, invalidates that limitation.
    return (
      row.proxy_error_status === 422 &&
      row.proxy_error_code === "unsupported" &&
      evidence.limitation?.compaction_attempted === true &&
      evidence.limitation.errored === true &&
      evidence.limitation.recoveries === 0 &&
      evidence.limitation.successful_runs === evidence.limitation.runs &&
      Number(evidence.event_counts?.["session.compaction_complete"]) > 0 &&
      answers.some((answer) => answer.copilotSummary) &&
      answers.some(served) &&
      answers.every((answer) =>
        answer.copilotSummary
          ? answer.completed === true &&
            answer.status === 422 &&
            issuePaths(answer.error_body).join() === rule.compactionRefusalPath
          : served(answer),
      )
    );
  }
  if (
    row.provider_dispatched !== true ||
    row.proxy_error_status !== undefined ||
    !answers.every(served)
  )
    return false;
  const labels = Object.keys(evidence.event_counts ?? {});
  // A compaction the client tried and failed is not one it never tried.
  const attemptedOrFailed =
    evidence.error_messages !== undefined ||
    labels.some((label) => /error|fail|compact|summar/iu.test(label));
  if (attemptedOrFailed) {
    return false;
  }
  // The client's own account: each run it made ended on its own successful result,
  // none was repeated to recover, nothing failed, and it never began to compact.
  const limitation = evidence.limitation;
  if (
    typeof limitation?.runs !== "number" ||
    limitation.runs < LIMITATION_MIN_TURNS ||
    limitation.successful_runs !== limitation.runs ||
    limitation.recoveries !== 0 ||
    limitation.errored !== false ||
    limitation.compaction_attempted !== false
  ) {
    return false;
  }
  return true;
}

/** Whether a compiled row is the admission refusal a public-reason rule names. */
function isExpectedPublicContractRejection(
  row: DispositionRow,
  rules: readonly Readonly<FidelityRule>[] = FIDELITY_RULES,
) {
  return expectedPublicReason(row, rules) !== undefined;
}

/**
 * The client's own failure, when its reason is an `Error:` line followed by
 * its JSON result (`{"ok": false, "error": ...}`) and both say the same.
 */
function clientFailure(reason: unknown): string | undefined {
  if (typeof reason !== "string") return undefined;
  const newline = reason.indexOf("\n");
  if (newline < 0) return undefined;
  const line = reason.slice(0, newline);
  if (!line.startsWith("Error: ")) return undefined;
  let result: unknown;
  try {
    result = JSON.parse(reason.slice(newline + 1));
  } catch {
    return undefined;
  }
  // The runner may append any JSON value, `null` included.
  if (typeof result !== "object" || result === null || Array.isArray(result))
    return undefined;
  const { ok, error } = result as { ok?: unknown; error?: unknown };
  const message = line.slice("Error: ".length);
  return ok === false && error === message ? message : undefined;
}

/**
 * Whether a compiled row is the model limitation a rule names: the provider
 * was dispatched, every model request the client sent was answered whole by a
 * serving deployment with a 2xx dialect success (nothing refused, rewritten
 * or cut), the last answer is the model's own as the rule names it (no
 * text, and exactly the named tool calls, so a rewritten, dropped or renamed
 * call fails), and the client's own failure is the rule's message, word for
 * word. A row counts as dispatched when `provider_dispatched` is true, or
 * when it is "unknown" (the client's own result never said) and a serving
 * deployment answered, since an answer can come only from a dispatch.
 */
function isExpectedModelLimitation(
  row: DispositionRow,
  rules: readonly Readonly<FidelityRule>[] = FIDELITY_RULES,
) {
  const dispatched =
    row.provider_dispatched === true ||
    (row.provider_dispatched === "unknown" &&
      row.serving_deployment_answered === true);
  if (
    row.target_runtime !== "compiled" ||
    !dispatched ||
    row.serving_deployment_answered !== true ||
    row.proxy_error_status !== undefined
  ) {
    return false;
  }
  const answers = modelAnswers(row);
  if (
    answers.length === 0 ||
    row.proxy_model_requests !== answers.length ||
    !answers.every(
      (answer) =>
        answer.completed === true &&
        answer.terminal === "success" &&
        answer.status >= 200 &&
        answer.status < 300 &&
        (answer.route?.deployment ?? "") !== "",
    )
  ) {
    return false;
  }
  const failure = clientFailure(row.reason);
  const last = answers.at(-1)?.output;
  return (
    failure !== undefined &&
    last !== undefined &&
    !last.text &&
    rules.some(
      (rule) =>
        rule.modelLimitation === failure &&
        rule.modelLimitationAnswer !== undefined &&
        last.tool_calls.length ===
          rule.modelLimitationAnswer.toolCalls.length &&
        last.tool_calls.every(
          (name, index) =>
            name === rule.modelLimitationAnswer!.toolCalls[index],
        ) &&
        matchesRule(row, rule, row.target_runtime, row.target_kind),
    )
  );
}

export {
  FIDELITY_RULES,
  assertFidelityRules,
  expectedPublicReason,
  isExpectedClientLimitation,
  isExpectedModelLimitation,
  isExpectedFidelityRejection,
  isExpectedPublicContractRejection,
  issueCodes,
  issuePaths,
  matchesRule,
  refusalOnly,
  cachedSearchRefusal,
  toolRoundtripRefusal,
  providerStateContinuationRefusal,
  chatEffortNoneRefusal,
  customToolGrammarRefusal,
  customToolRefusal,
  effortValueRefusal,
  explicitToolChoiceRefusal,
  unadmittedCustomToolRefusal,
  unboundEffortRefusal,
};
