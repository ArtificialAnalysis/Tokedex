import {
  isCompactionScenario,
  isReasoningToolCell,
  PHASED_COMPACTION_SCENARIO,
  REASONING_TOOL_SCOPE,
} from "../matrix/cells.ts";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { companionReferences } from "@tokedex/core/provider-utils";
import {
  COMPILED_GROUP_PUBLIC_REASONS,
  TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID,
} from "@tokedex/engine";
import {
  PROVIDER_WIRES,
  recordedModels,
  thinkingVariantKey,
} from "@tokedex/llm-replay";

import { FINISH_TOOL_CLIENTS } from "../config/client-tools.ts";
import { CATALOGUE_PATH, MOCKGEN_ROOT } from "../config/paths.ts";
import { readCatalogue } from "../config/catalogue.ts";
import {
  clientDialectIdForProtocol,
  pinnedRoute,
  reasoningToolRoute,
  replayUnready,
} from "../targets/compiled-route.ts";
import { cellRequestBudget } from "../config/request-budgets.ts";
import {
  buildMatrixCells,
  catalogueSlugs,
  manifestHash,
} from "../matrix/cells.ts";

import {
  FIDELITY_RULES,
  issueCodes,
  issuePaths,
  matchesRule,
  refusalOnly,
  customToolGrammarRefusal,
  customToolRefusal,
  effortValueRefusal,
  explicitToolChoiceRefusal,
  cachedSearchRefusal,
  providerStateContinuationRefusal,
  toolRoundtripRefusal,
  unadmittedCustomToolRefusal,
  unboundEffortRefusal,
  chatEffortNoneRefusal,
} from "../matrix/expected-errors.ts";
import {
  approximatesCustomTools,
  COPILOT_REASONING_EFFORT,
  copilotEffortUnadmitted,
  copilotEffortUnbound,
  customToolGrammarUnadmitted,
  customToolUnadmitted,
  sendsCustomTool,
  strictEffortRefusedFirst,
} from "./copilot-admission.ts";
import {
  APPROVED_PARITY_EXCEPTION,
  EXPECTED_CLIENT_LIMITATION,
  EXPECTED_MODEL_LIMITATION,
  SERVED_OUTCOMES,
  dispositionAccepted,
} from "../report/classify.ts";
import {
  buildContinuationLossCells,
  continuationLossBundle,
  CONTINUATION_LOSS_STATE_MODELS,
} from "../matrix/continuation-loss-cells.ts";
import { selectShard, type ReplayShard } from "../matrix/shards.ts";
import {
  buildDirectGroupCells,
  DIRECT_GROUP_MODELS,
  DIRECT_GROUP_DELAY_SCENARIO,
} from "../matrix/direct-group-cells.ts";
import {
  buildFableRecordCells,
  FABLE_RECORD_MODEL,
  FABLE_RECORD_SCOPE,
  FABLE_AGENT_RECORD_SCOPE,
} from "../matrix/fable-record-cells.ts";
import {
  indexGroupsRecordPlan,
  indexGroupsRecordMemberBindings,
  withIndexGroupsRecordBindings,
  INDEX_GROUPS_RECORD_SCOPE,
  INDEX_GROUPS_RECORD_REQUEST_BUDGETS,
} from "../matrix/index-groups-record-cells.ts";
import {
  buildDirectRecordCells,
  DIRECT_RECORD_MODELS,
  DIRECT_RECORD_REQUEST_BUDGETS,
  DIRECT_RECORD_SCOPE,
} from "../matrix/direct-record-cells.ts";
import {
  buildProviderPinCells,
  PROVIDER_PIN_MODELS,
  PROVIDER_PIN_REQUEST_BUDGETS,
  PROVIDER_PIN_SCOPE,
} from "../matrix/provider-pin-cells.ts";
import { FAULT_CLIENT, buildFaultCells } from "../matrix/fault-cells.ts";
import { ENCRYPTED_REASONING_INCLUDE_SCENARIO } from "../scenarios/encrypted-reasoning-include.ts";
import {
  FIXTURES_ROOT,
  fixtureId,
  fixturePath,
  loadFixture,
} from "./fixtures.ts";
import {
  admissionKey,
  cachedMemberAdmission,
  carriesKnownControls,
  type MemberAdmission,
} from "./member-admission.ts";
import { requiresToolRoundtrip } from "./classify.ts";
import { OPENAI_COMPATIBLE_HOSTS } from "@tokedex/openai-compatible";
import { MESSAGES_HOSTS } from "@tokedex/provider-configuration/messages-hosts";
import { compiledWire, replayProvider, wireForProtocol } from "./providers.ts";
import {
  DEFAULT_TARGET_KIND,
  MATRIX_TARGET_KINDS,
  TARGET_CAPABILITIES,
  assertMatrixTargetKind,
  policyTargetKind,
} from "../targets/capabilities.ts";
import {
  compiledRoute,
  slugBindings,
  slugSourceFor,
  withMemberBindings,
} from "../targets/slug-bindings.ts";
import {
  COMPILED_PINNED_CELLS,
  PARITY_EXCEPTIONS,
  immutablePolicy,
} from "./policy-records.ts";
import type { CellRecord, ParityException } from "./policy-records.ts";
import type { TargetKind as TargetKindType } from "../targets/types.ts";
import type { DispositionRow, RunScope } from "../report/types.ts";
import type { MatrixCell } from "../matrix/cells.ts";
import type { Scope, Families, ReplayFallback } from "./types.ts";
import type {
  CompiledRoute,
  SlugBinding,
  CompiledAuthorityDocument,
} from "../targets/slug-bindings.ts";
import type { FidelityRule } from "../matrix/expected-error-rules.ts";
import type { FixtureTuple, Fixture, FallbackServe } from "@tokedex/llm-replay";
import type { GateStep } from "./gate-evidence.ts";

type TargetKind = TargetKindType;

/**
 * Which catalogue credentials the local proxy Worker exposes: the loopback
 * recorder swaps real keys for the OpenAI, Anthropic and Google wires outside
 * the Worker, so every slug on those providers is attemptable on a local
 * target. A slug whose deployments ride the OpenAI-compatible adapter (xAI,
 * Fireworks) has no recordings yet and is blocked as an expected target
 * limitation, on the legacy and compiled runtimes alike.
 */
const PROXY_AVAILABLE_CREDENTIALS = Object.freeze([
  "ANTHROPIC_API_KEY",
  "GOOGLE_AI_API_KEY",
  "OPENAI_API_KEY",
]);

// The compiled lanes also front the OpenAI-compatible and Messages hosts,
// from their recordings. The legacy lanes never served aa/xai or aa/glm, so
// their baselines keep those cells as target limitations.
const COMPILED_FRONTED_CREDENTIALS = Object.freeze([
  ...PROXY_AVAILABLE_CREDENTIALS,
  ...OPENAI_COMPATIBLE_HOSTS.map((host) => host.credential).sort(),
  ...MESSAGES_HOSTS.map((host) => host.credential).sort(),
]);

// Hosts recorded for only some fixture keys so far. A cell needing a key with
// no recording at all is attempted and fails at replay, rather than stopping
// the whole run for a missing fixture. A host whose record scope covers every
// key of its cells leaves this list, so a lost fixture stops the run.
const FULLY_RECORDED_HOSTS: readonly string[] = Object.freeze(["deepinfra"]);
// New host qualification must stop on missing fixtures, not accept zero work.
const STRICT_RECORDING_HOSTS: readonly string[] = Object.freeze([
  "zai",
  "baseten",
  "togetherai",
  "wafer",
  "digitalocean",
  "nebius",
  "parasail",
  "gmi",
  "makora",
  "crusoe",
]);
const PARTLY_RECORDED_PROVIDERS: readonly string[] = Object.freeze(
  OPENAI_COMPATIBLE_HOSTS.map((host) => host.providerId).filter(
    (provider) =>
      !FULLY_RECORDED_HOSTS.includes(provider) &&
      !STRICT_RECORDING_HOSTS.includes(provider),
  ),
);

/** Whether a missing fixture of this provider stops the run rather than dropping the key. */
export function recordingIsStrict(provider: string): boolean {
  return !PARTLY_RECORDED_PROVIDERS.includes(provider);
}

/** The list's record for this cell on this target, if it has one. */
function recordFor(
  list: readonly CellRecord[],
  cellId: string,
  targetKind: string,
  runtime = "compiled",
) {
  return list.find(
    (record) =>
      record.cellId === cellId &&
      record.targets.includes(
        policyTargetKind(targetKind, runtime) as TargetKind,
      ),
  );
}

/**
 * Every pin the gate excludes without re-running it. The pin audit re-runs
 * only AUDITED_PINNED_CELLS, so a change in these cells' behaviour stays
 * invisible to the gate until someone re-audits them; the gate evidence lists
 * each with its reason and age.
 */
function unauditedPins(pinnedCells = COMPILED_PINNED_CELLS) {
  return Object.entries({
    COMPILED_PINNED_CELLS: pinnedCells,
  }).flatMap(([list, records]) =>
    records.map((record) => ({
      list,
      cell_id: record.cellId,
      targets: [...record.targets],
      reason: record.reason,
      evidence: record.evidence,
      since: record.since,
    })),
  );
}

/** The pin or gateway-variant limitation that keeps a cell out of a target's runs. */
function exclusionRecord(
  cellId: string,
  targetKind: string,
  runtime = "compiled",
  pinnedCells = COMPILED_PINNED_CELLS,
) {
  for (const list of [pinnedCells]) {
    const record = recordFor(list, cellId, targetKind, runtime);
    if (record !== undefined) {
      return {
        reason: record.reason,
        since: record.since,
        ...(record.legacyRefusal === undefined
          ? {}
          : { legacyRefusal: record.legacyRefusal }),
      };
    }
  }
  return undefined;
}

function pinnedCell(
  cellId: string,
  targetKind: string,
  runtime = "compiled",
  pinnedCells = COMPILED_PINNED_CELLS,
) {
  return [pinnedCells].some(
    (list) => recordFor(list, cellId, targetKind, runtime) !== undefined,
  );
}

function parityException(
  cellId: string,
  targetKind: string,
  exceptions: readonly ParityException[] = PARITY_EXCEPTIONS,
) {
  return exceptions.find(
    (entry) =>
      entry.cellId === cellId &&
      entry.targets.includes(policyTargetKind(targetKind) as TargetKind),
  );
}

/** What an entry lacks before it may stand in the list; empty when complete. */
function parityExceptionProblems(entry: ParityException) {
  const problems: string[] = [];
  for (const field of [
    "cellId",
    "legacyOutcome",
    "clientVersion",
    "reason",
    "revisitWhen",
    "evidence",
    "approvedBy",
  ] as const) {
    if (entry[field].trim() === "") problems.push(`no ${field}`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(entry.approvedOn)) {
    problems.push("approvedOn is not a date");
  }
  const {
    publicReason,
    reasonFragments = [],
    servedClassification,
  } = entry.compiledOutcome;
  if (servedClassification !== undefined) {
    if (servedClassification.trim() === "") {
      problems.push("no served classification");
    }
    if (
      entry.compiledOutcome.publicErrorCode !== "" ||
      entry.compiledOutcome.refusedPaths.length > 0 ||
      publicReason !== undefined
    ) {
      problems.push("a served outcome names a refusal");
    }
  } else if (entry.compiledOutcome.publicErrorCode.trim() === "") {
    problems.push("no public error code");
  }
  if (servedClassification !== undefined) {
    // A served outcome is checked above.
  } else if (publicReason === undefined) {
    if (entry.compiledOutcome.refusedPaths.length === 0) {
      problems.push("no refused path");
    }
    if (reasonFragments.length > 0) {
      problems.push("reason fragments without a public reason");
    }
  } else {
    if (
      !(COMPILED_GROUP_PUBLIC_REASONS as readonly string[]).includes(
        publicReason,
      )
    ) {
      problems.push(`the Engine has no public reason ${publicReason}`);
    }
    if (reasonFragments.every((fragment) => fragment.trim() === "")) {
      problems.push("no gateway wording for the public reason");
    }
  }
  if (entry.targets.length === 0) problems.push("no target");
  for (const target of entry.targets) {
    if (TARGET_CAPABILITIES[target]?.runtime !== "compiled") {
      problems.push(`${target} is not a compiled target`);
    }
  }
  return problems;
}

const sameSet = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length &&
  [...left].sort().every((value, index) => value === [...right].sort()[index]);

/**
 * Whether a compiled row is exactly the refusal the exception approves: a
 * strict refusal (the gateway applied the caller's policy) before provider
 * dispatch, with that public error code, refusing exactly those paths in an
 * untruncated list, and naming no degradation code the entry does not. A
 * path refusal is a fidelity refusal; one matched by its public reason may
 * also be an admission refusal, and must carry the gateway's wording. A client
 * that can't tell whether it reached a provider counts as undispatched only
 * when the cell's proxy saw no deployment answer. The public error code is
 * the one the proxy read from the target's own answer, or else the one the
 * client reported.
 */
function parityExceptionMatched(
  exception: ParityException,
  row: DispositionRow & { error_code?: unknown },
) {
  const reason = String(row.reason ?? "");
  const expected = exception.compiledOutcome;
  if (expected.servedClassification !== undefined) {
    return (
      row.classification === expected.servedClassification &&
      row.fidelity_header === "honoured" &&
      row.serving_deployment_answered === true
    );
  }
  const codes = issueCodes(reason);
  const byReason = expected.publicReason !== undefined;
  return (
    (row.classification === "sdk_ir_fidelity_failure" ||
      (byReason && row.classification === "gateway_admission_failure")) &&
    row.fidelity_header === "honoured" &&
    (row.provider_dispatched === false ||
      (row.provider_dispatched === "unknown" &&
        row.serving_deployment_answered === false)) &&
    (row.proxy_error_code ?? row.error_code) === expected.publicErrorCode &&
    !/\band \d+ more\b|…/u.test(reason) &&
    sameSet(issuePaths(reason), expected.refusedPaths) &&
    (expected.reasonFragments ?? []).every((fragment) =>
      reason.includes(fragment),
    ) &&
    (codes.length === 0 || sameSet(codes, expected.degradationCodes ?? []))
  );
}

// The live gate's information-only run of the pinned and excluded cells.
const PINNED_LIVE_SCOPE = "pinned-live";

/** DeepInfra's direct Groups record every matrix cell, as aa/xai's did. */
const DEEPINFRA_RECORD_SCOPE = "deepinfra-record";
const DEEPINFRA_NEW_MODELS_RECORD_SCOPE = "deepinfra-new-models-record";
const DEEPINFRA_NEW_MODEL_SLUGS = Object.freeze([
  "z-ai/glm-5.3",
  "xiaomi/mimo-v2.6-flash",
]);
// Explicit configured replay intent, independent of default-effort CI partitions.
// Member reachability still comes from the scope's ordinary engine admission.
const CONFIGURED_REPLAY_SCOPES = [
  {
    name: "cells",
    options: {
      cellIds: [
        "agent-tool-turn::copilot-cli::chat-completions::z-ai/glm-5.3::best_effort",
      ],
      environment: { AA_ROUTER_INTEGRATION_REASONING_EFFORT: "high" },
    },
  },
] as const;
const REASONING_TOOL_PROVIDERS: Readonly<Record<string, string>> =
  Object.freeze({
    "deepinfra-reasoning-tool": "deepinfra",
    "stepfun-reasoning-tool": "stepfun",
    "coreweave-reasoning-tool": "coreweave",
  });

/**
 * A provider's reasoning-tool scope takes a cell when exactly one member of
 * its reasoning-tool route is that provider. Other hosts' members may share
 * the route; the scope records only its own member, as a host-record scope does.
 */
export function reasoningToolProviderRecords(
  route:
    | { readonly deployments: readonly { readonly providerId: string }[] }
    | undefined,
  provider: string,
): boolean {
  return (
    route?.deployments.filter(
      (deployment) => deployment.providerId === provider,
    ).length === 1
  );
}

/** The one host a host-record or provider reasoning-tool scope records. */
function scopeRecordHosts(
  name: string,
  recordHost: string | undefined,
): { readonly recordHosts?: readonly string[] } {
  const host =
    recordHost ??
    (Object.hasOwn(REASONING_TOOL_PROVIDERS, name)
      ? REASONING_TOOL_PROVIDERS[name]
      : undefined);
  return host === undefined ? {} : { recordHosts: Object.freeze([host]) };
}
const FIREWORKS_RECORD_SCOPE = "fireworks-record";
const ZAI_RECORD_SCOPE = "zai-record";
/**
 * The recordings x-ai/grok-4.7 needs on xAI's Responses API, which serves its
 * Responses and Messages clients through its own Groups at best effort;
 * raw recordings only, the fixtures come from a reviewed fold. Copilot's
 * compaction loop is the one cell that sends agent-seed, and it sends three
 * other agent keys too. Only Stirrup advertises a finish tool, so
 * agent-finish needs its own tool turn. Claude Code's tool turn records the
 * Messages client's two turns; its budget allows one more request, because
 * the client sent a third that never reached xAI.
 */
const XAI_RESPONSES_RECORD_SCOPE = "xai-responses-record";
const XAI_RESPONSES_FINISH_RECORD_SCOPE = "xai-responses-finish-record";
const XAI_RESPONSES_INCLUDE_RECORD_SCOPE = "xai-responses-include-record";
const XAI_RESPONSES_MESSAGES_RECORD_SCOPE = "xai-responses-messages-record";
const XAI_RECORD_MODEL = "grok-4.7";
const XAI_RECORD_SCOPES: Readonly<
  Record<
    string,
    {
      readonly cells: readonly string[];
      readonly budgets: Readonly<Record<string, number>>;
    }
  >
> = Object.freeze({
  [XAI_RESPONSES_RECORD_SCOPE]: {
    cells: [
      "non-agent-one-shot::curl::responses::x-ai/grok-4.7::best_effort",
      "non-agent-transcript-replay::curl::responses::x-ai/grok-4.7::best_effort",
      "agent-native-compaction::copilot-cli::responses::x-ai/grok-4.7::best_effort",
    ],
    budgets: {
      "non-agent-one-shot": 1,
      "non-agent-transcript-replay": 2,
      "agent-native-compaction": 10,
    },
  },
  [XAI_RESPONSES_FINISH_RECORD_SCOPE]: {
    cells: [
      "agent-tool-turn::stirrup-agent::responses::x-ai/grok-4.7::best_effort",
    ],
    budgets: { "agent-tool-turn": 3 },
  },
  [XAI_RESPONSES_INCLUDE_RECORD_SCOPE]: {
    cells: [
      "non-agent-one-shot::stirrup::responses::x-ai/grok-4.7::best_effort",
      "non-agent-transcript-replay::stirrup::responses::x-ai/grok-4.7::best_effort",
    ],
    budgets: {
      "non-agent-one-shot": 1,
      "non-agent-transcript-replay": 2,
    },
  },
  [XAI_RESPONSES_MESSAGES_RECORD_SCOPE]: {
    cells: [
      "agent-tool-turn::claude-cli::messages::x-ai/grok-4.7::best_effort",
    ],
    budgets: { "agent-tool-turn": 3 },
  },
});

function xaiRecordScope(name: string) {
  return Object.hasOwn(XAI_RECORD_SCOPES, name)
    ? XAI_RECORD_SCOPES[name]
    : undefined;
}

const SCOPE_NAMES = Object.freeze([
  "pilot",
  "non-agent",
  "agent-tool",
  "compaction",
  "codex-seed",
  "fast-members",
  "live-record",
  "live-record-followup",
  "live-followup",
  "live-members",
  "live-member-responses",
  "agent",
  "all",
  "fault",
  "continuation-loss",
  "direct-groups",
  DEEPINFRA_RECORD_SCOPE,
  DEEPINFRA_NEW_MODELS_RECORD_SCOPE,
  ...Object.keys(REASONING_TOOL_PROVIDERS),
  REASONING_TOOL_SCOPE,
  FIREWORKS_RECORD_SCOPE,
  ZAI_RECORD_SCOPE,
  FABLE_RECORD_SCOPE,
  FABLE_AGENT_RECORD_SCOPE,
  INDEX_GROUPS_RECORD_SCOPE,
  ...Object.keys(XAI_RECORD_SCOPES),
  DIRECT_RECORD_SCOPE,
  PROVIDER_PIN_SCOPE,
  PINNED_LIVE_SCOPE,
]);

/**
 * The member recordings the fast ModelGroups' cells fall back for, one cell
 * per missing key. Within this scope alone each slug binds to one member's
 * own Groups (FAST_MEMBER_RECORD_MODELS), so each recording names one
 * model: `aa/openai-fast` to terra's, `aa/openai` to luna's and `aa/google`
 * to flash-lite's. flash-lite's cells were recorded at best effort, while a
 * stateless (`store: false`) Responses turn on Gemini still reported a
 * withheld-state drop that strict refused.
 * Terra's Chat Group takes no tools, so no terra Chat tool or compaction
 * recording can exist. Luna's takes them at best effort, with reasoning
 * effort stated as none, so its Chat tool and compaction turns record through
 * `aa/openai` at best effort.
 */
const FAST_MEMBER_RECORD_CELLS: readonly string[] = Object.freeze([
  "non-agent-one-shot::curl::responses::aa/openai-fast::strict",
  "non-agent-transcript-replay::curl::responses::aa/openai-fast::strict",
  "non-agent-one-shot::curl::chat-completions::aa/openai-fast::strict",
  "non-agent-one-shot::curl::responses::aa/google::best_effort",
  "non-agent-transcript-replay::curl::responses::aa/google::best_effort",
  "agent-native-compaction::stirrup-agent::responses::aa/google::best_effort",
  "agent-native-compaction::stirrup-agent::responses::aa/openai::strict",
  "agent-tool-turn::copilot-cli::chat-completions::aa/openai::best_effort",
  "agent-tool-turn::stirrup-agent::chat-completions::aa/openai::best_effort",
  "agent-native-compaction::copilot-cli::chat-completions::aa/openai::best_effort",
  "agent-native-compaction::stirrup-agent::chat-completions::aa/openai::best_effort",
]);

/** The member each ModelGroup slug records through, in the fast-members scope only. */
const FAST_MEMBER_RECORD_MODELS: Readonly<Record<string, string>> =
  Object.freeze({
    "aa/openai-fast": "openai/gpt-5.6-terra",
    "aa/openai": "openai/gpt-6-luna",
    "aa/google": "google/gemini-3.5-flash-lite",
  });

/**
 * The live record run for the models the aa/* slugs serve that have no
 * recordings yet. Each binds to one slug (LIVE_RECORD_MODELS), so every
 * recording names one model. aa/quality serves both Sonnet 5.5 and sol, and a
 * slug stands in for one member per run, so sol records through aa/fast.
 * Per model and wire: a one-shot, a transcript replay, a Copilot compaction
 * loop (seed, tool, post-tool and summary) and a Stirrup one (finish). On
 * luna's Chat Group the Stirrup loop never finishes after compaction (it
 * reruns the tool each time), so a Stirrup tool turn records its finish.
 * Claude Code never compacts under the induced window when its model is a
 * Claude id it knows, so it records only tool turns. sol's Chat Group takes no tools,
 * so its Chat agent keys cannot be recorded. aa/xai runs all its cells
 * through its own Groups (LIVE_RECORD_SLUGS).
 */
const LIVE_RECORD_CELLS: readonly string[] = Object.freeze([
  // gpt-6-luna, through aa/openai
  "non-agent-one-shot::curl::responses::aa/openai::strict",
  "non-agent-transcript-replay::curl::responses::aa/openai::strict",
  "agent-native-compaction::copilot-cli::responses::aa/openai::best_effort",
  "agent-native-compaction::stirrup-agent::responses::aa/openai::best_effort",
  "non-agent-one-shot::curl::chat-completions::aa/openai::strict",
  "non-agent-transcript-replay::curl::chat-completions::aa/openai::strict",
  "agent-native-compaction::copilot-cli::chat-completions::aa/openai::best_effort",
  "agent-tool-turn::stirrup-agent::chat-completions::aa/openai::best_effort",
  // claude-haiku-5-5, through aa/anthropic
  "non-agent-one-shot::curl::messages::aa/anthropic::strict",
  "non-agent-transcript-replay::curl::messages::aa/anthropic::strict",
  "agent-tool-turn::claude-cli::messages::aa/anthropic::best_effort",
  "agent-native-compaction::copilot-cli::responses::aa/anthropic::best_effort",
  "agent-native-compaction::stirrup-agent::responses::aa/anthropic::best_effort",
  // claude-sonnet-5-5, through aa/quality
  "non-agent-one-shot::curl::messages::aa/quality::strict",
  // gpt-6.1-sol, through aa/fast
  "non-agent-one-shot::curl::responses::aa/fast::strict",
  "non-agent-transcript-replay::curl::responses::aa/fast::strict",
  "non-agent-one-shot::curl::chat-completions::aa/fast::strict",
]);

/**
 * The follow-up to the live-record run, through the same members: the cells
 * whose keys are still unrecorded. The live-record run's transcript turn 2
 * asked the earlier replay question, which no longer keys as turn 2, so each
 * model's transcript replay records again with the current wording.
 */
const LIVE_RECORD_FOLLOWUP_CELLS: readonly string[] = Object.freeze([
  "non-agent-transcript-replay::curl::responses::aa/openai::strict",
  "non-agent-transcript-replay::curl::chat-completions::aa/openai::strict",
  "non-agent-transcript-replay::curl::messages::aa/anthropic::strict",
  "non-agent-transcript-replay::curl::responses::aa/fast::strict",
]);

/**
 * aa/xai's retained matrix coordinates record through its own Groups. This
 * manual selector no longer expands into every client/model permutation.
 */
const LIVE_RECORD_SLUGS: readonly string[] = Object.freeze(["aa/xai"]);

/** The member each ModelGroup slug records through, in the live-record scope only. */
const LIVE_RECORD_MODELS: Readonly<Record<string, string>> = Object.freeze({
  "aa/openai": "openai/gpt-6-luna",
  "aa/anthropic": "anthropic/claude-haiku-5.5",
  "aa/quality": "anthropic/claude-sonnet-5.5",
  "aa/fast": "openai/gpt-6.1-sol",
});

/** The member each slug recorded through in the live-members runs, whose recordings landed. */
const LIVE_MEMBER_MODELS: Readonly<Record<string, string>> = Object.freeze({
  "aa/openai": "openai/gpt-5.6-luna",
  "aa/google": "google/gemini-3.5-flash-lite",
  "aa/fast": "openai/gpt-5.6-sol",
});

/**
 * A few requests above what a green cell of each scenario sends (at most 3
 * for a Stirrup compaction loop, 2 for a Copilot tool turn), so a looping
 * client stops early on a paid run.
 */
const LIVE_RECORD_REQUEST_BUDGETS: Readonly<Record<string, number>> =
  Object.freeze({
    "agent-native-compaction": 10,
    "agent-tool-turn": 6,
    "non-agent-one-shot": 2,
    "non-agent-transcript-replay": 4,
  });

/**
 * The follow-up live run: the served aa/xai and aa/glm Responses cells whose
 * provider requests changed after the live-record run (the prompt-cache
 * hint drop and the plain reasoning envelope), so each meets the real hosts
 * again, through their own Groups.
 */
const LIVE_FOLLOWUP_CELLS: readonly string[] = Object.freeze([
  "agent-native-compaction::copilot-cli::responses::aa/xai::best_effort",
  "agent-tool-turn::copilot-cli::responses::aa/xai::best_effort",
  "non-agent-native-continuation::curl::responses::aa/xai::strict",
  "non-agent-native-continuation::curl::responses::aa/xai::best_effort",
  "agent-native-compaction::codex-cli::responses::aa/glm::best_effort",
  "agent-native-compaction::copilot-cli::responses::aa/glm::best_effort",
  "agent-tool-turn::copilot-cli::responses::aa/glm::best_effort",
  "non-agent-native-continuation::curl::responses::aa/glm::strict",
  "non-agent-native-continuation::curl::responses::aa/glm::best_effort",
]);

const LIVE_FOLLOWUP_REQUEST_BUDGETS: Readonly<Record<string, number>> =
  Object.freeze({
    ...LIVE_RECORD_REQUEST_BUDGETS,
    "non-agent-native-continuation": 4,
  });

/**
 * Retained member-recording coordinates for the agent-seed and
 * agent-post-tool keys of the OpenAI and Google representatives. Each records
 * through its own Group (LIVE_MEMBER_MODELS), from a Claude Code or Copilot
 * compaction cell, which sends both keys, with a tool turn beside it for
 * post-tool. The pinned Claude/OpenAI coordinate remains unrun.
 */
const LIVE_MEMBER_CELLS: readonly string[] = Object.freeze([
  "agent-native-compaction::claude-cli::messages::aa/google::best_effort",
  "agent-native-compaction::claude-cli::messages::aa/openai::best_effort",
  "agent-native-compaction::copilot-cli::chat-completions::aa/openai::best_effort",
  "agent-tool-turn::claude-cli::messages::aa/google::best_effort",
  "agent-tool-turn::copilot-cli::chat-completions::aa/openai::best_effort",
]);

/**
 * The retained OpenAI Responses compaction records agent-seed and
 * agent-post-tool keys through its member Group. The Claude Code
 * compaction sibling remains pinned on its original evidence.
 */
const LIVE_MEMBER_RESPONSES_CELLS: readonly string[] = Object.freeze([
  "agent-native-compaction::copilot-cli::responses::aa/openai::best_effort",
]);

/**
 * The cell whose Codex seed turn the legacy Worker sends to Anthropic: it
 * admits the strict request and dispatches it, so its replay needs the
 * agent-seed-* recordings. Every other target refuses the cell before
 * dispatch or leaves it unbound.
 */
const CODEX_SEED_RECORD_CELLS: readonly string[] = Object.freeze([
  "agent-native-compaction::codex-cli::responses::anthropic/claude-haiku-5.5::strict",
]);

const PILOT_CELL_IDS = Object.freeze([
  "non-agent-one-shot::curl::responses::openai/gpt-6-luna::strict",
  "non-agent-transcript-replay::curl::responses::openai/gpt-6-luna::strict",
]);

/** Scopes that partition `all`; CI replays each in shards, a file a shard. */
const REPLAY_PARTITION_SCOPES: readonly string[] = Object.freeze([
  "non-agent",
  "agent-tool",
  "compaction",
]);

/**
 * The scopes a replay may run in shards, and what each keeps in one shard
 * (see selectShard). A matrix scope keeps the fidelity policies of one
 * scenario, client, protocol and slug together, so every shard runs each
 * policy, client and protocol in equal measure.
 */
const SHARD_BUNDLES: Readonly<Record<string, (cell: MatrixCell) => string>> =
  Object.freeze({
    "continuation-loss": continuationLossBundle,
    ...Object.fromEntries(
      REPLAY_PARTITION_SCOPES.map((name) => [
        name,
        (cell: MatrixCell) =>
          JSON.stringify([
            cell.scenario,
            cell.client,
            cell.protocol,
            cell.slug,
          ]),
      ]),
    ),
  });

const SCOPE_PREDICATES: Readonly<
  Record<
    string,
    (cell: MatrixCell, authority: CompiledAuthorityDocument) => boolean
  >
> = Object.freeze({
  all: () => true,
  agent: (cell) => cell.scenario.startsWith("agent-"),
  "agent-tool": (cell) => cell.scenario === "agent-tool-turn",
  compaction: (cell) => isCompactionScenario(cell.scenario),
  // The one scope a record run of Codex's legacy Worker seed turn needs.
  "codex-seed": (cell) => CODEX_SEED_RECORD_CELLS.includes(cell.id),
  // The one scope a record run of the fast ModelGroups' members needs.
  "fast-members": (cell) => FAST_MEMBER_RECORD_CELLS.includes(cell.id),
  // The one scope the combined live record run needs.
  "live-record": (cell) =>
    LIVE_RECORD_CELLS.includes(cell.id) ||
    LIVE_RECORD_SLUGS.includes(cell.slug),
  "live-record-followup": (cell) =>
    LIVE_RECORD_FOLLOWUP_CELLS.includes(cell.id),
  "live-followup": (cell) => LIVE_FOLLOWUP_CELLS.includes(cell.id),
  ...Object.fromEntries(
    Object.entries(XAI_RECORD_SCOPES).map(([name, { cells }]) => [
      name,
      (cell: MatrixCell) => cells.includes(cell.id),
    ]),
  ),
  "live-members": (cell) => LIVE_MEMBER_CELLS.includes(cell.id),
  "live-member-responses": (cell) =>
    LIVE_MEMBER_RESPONSES_CELLS.includes(cell.id),
  "non-agent": (cell) => cell.scenario.startsWith("non-agent-"),
  pilot: (cell) => PILOT_CELL_IDS.includes(cell.id),
  // Every unaudited pin's cell, which the live gate runs for information.
  [PINNED_LIVE_SCOPE]: (cell) =>
    unauditedPins().some((pin) => pin.cell_id === cell.id),
  // Selected from the fault cells, not the matrix: see resolveScope.
  fault: () => true,
  "continuation-loss": () => true,
  "direct-groups": () => true,
  [DEEPINFRA_RECORD_SCOPE]: () => true,
  [DEEPINFRA_NEW_MODELS_RECORD_SCOPE]: (cell) =>
    DEEPINFRA_NEW_MODEL_SLUGS.includes(cell.slug),
  [REASONING_TOOL_SCOPE]: isReasoningToolCell,
  ...Object.fromEntries(
    Object.entries(REASONING_TOOL_PROVIDERS).map(([name, provider]) => [
      name,
      (cell: MatrixCell, authority: CompiledAuthorityDocument) => {
        if (!isReasoningToolCell(cell)) return false;
        const raw = compiledRoute(authority, cell.slug, cell.protocol);
        const route =
          raw &&
          reasoningToolRoute(
            authority,
            raw,
            cell.fidelity,
            cell.reasoningToolEffort,
          );
        return reasoningToolProviderRecords(route, provider);
      },
    ]),
  ),
  [FIREWORKS_RECORD_SCOPE]: () => true,
  [ZAI_RECORD_SCOPE]: (cell) => cell.protocol === "chat-completions",
  [FABLE_RECORD_SCOPE]: () => true,
  [FABLE_AGENT_RECORD_SCOPE]: () => true,
  [INDEX_GROUPS_RECORD_SCOPE]: () => true,
  [DIRECT_RECORD_SCOPE]: () => true,
  [PROVIDER_PIN_SCOPE]: () => true,
});

/** Provider-boundary exchanges a green run of one cell produces. */
const SCENARIO_EXCHANGES: Readonly<
  Record<string, { min: number; max: number }>
> = Object.freeze({
  "agent-native-compaction": { max: Infinity, min: 2 },
  [PHASED_COMPACTION_SCENARIO]: { max: Infinity, min: 2 },
  "agent-tool-turn": { max: Infinity, min: 2 },
  "non-agent-native-continuation": { max: 2, min: 2 },
  "non-agent-one-shot": { max: 1, min: 1 },
  "non-agent-transcript-replay": { max: 2, min: 2 },
  "fallback-under-fault": { max: Infinity, min: 1 },
  "continuation-loss": { max: 2, min: 2 },
  [DIRECT_GROUP_DELAY_SCENARIO]: { max: 4, min: 4 },
  [ENCRYPTED_REASONING_INCLUDE_SCENARIO]: { max: 1, min: 1 },
});

function scenarioExchanges(scenario: string): { min: number; max: number } {
  const bounds = SCENARIO_EXCHANGES[scenario];
  if (bounds === undefined)
    throw new Error(`No exchange bounds for ${scenario}`);
  return bounds;
}

/** Fixture keys a scenario's replay needs served at the provider boundary. */
const SCENARIO_FIXTURE_KEYS: Readonly<Record<string, string[]>> = Object.freeze(
  {
    "agent-native-compaction": [
      "agent-seed",
      "agent-tool",
      "agent-post-tool",
      "agent-finish",
      "agent-summarize",
    ],
    "agent-tool-turn": ["agent-tool", "agent-post-tool", "agent-finish"],
    // Continuation shares the replay fixtures: the gateway materializes prior
    // history itself, so both scenarios are wire-identical at the provider.
    "non-agent-native-continuation": [
      "transcript-replay-turn1",
      "transcript-replay-turn2",
    ],
    "non-agent-one-shot": ["one-shot"],
    "fallback-under-fault": ["one-shot"],
    "continuation-loss": ["one-shot"],
    [DIRECT_GROUP_DELAY_SCENARIO]: ["agent-tool", "agent-post-tool"],
    // Scripted transport contract: deliberately has no recorded fixtures.
    [ENCRYPTED_REASONING_INCLUDE_SCENARIO]: [],
    "non-agent-transcript-replay": [
      "transcript-replay-turn1",
      "transcript-replay-turn2",
    ],
  },
);

/**
 * Codex reads its compaction padding with a tool and answers READY once it
 * has, so its seed turn has keys of its own; it has no finish tool.
 */
const CODEX_COMPACTION_FIXTURE_KEYS: readonly string[] = Object.freeze([
  "agent-seed-tool",
  "agent-seed-post-tool",
  "agent-seed-summarize",
  "agent-tool",
  "agent-post-tool",
]);

/**
 * Stirrup never sends the compaction seed prompt, and it advertises a finish
 * tool, so its turn after a tool result classifies as agent-finish. Cline
 * also advertises one (config/client-tools.ts), and runs only the tool turn.
 * Every other client answers the turn after a tool result in text.
 */
const STIRRUP_UNSENT_FIXTURE_KEYS: readonly string[] = Object.freeze([
  "agent-seed",
  "agent-post-tool",
]);

/**
 * Fixture keys one cell's replay needs served at the provider boundary. A
 * key a client sends but its cell does not predict is caught after the run
 * as a replay fallback no cell accounts for.
 */
function cellFixtureKeys(cell: Pick<MatrixCell, "client" | "scenario">) {
  if (
    cell.client === "codex-cli" &&
    cell.scenario === "agent-native-compaction"
  ) {
    return CODEX_COMPACTION_FIXTURE_KEYS;
  }
  const keys =
    SCENARIO_FIXTURE_KEYS[
      cell.scenario === PHASED_COMPACTION_SCENARIO
        ? "agent-native-compaction"
        : cell.scenario
    ];
  if (keys === undefined)
    throw new Error(`No fixture keys for ${cell.scenario}`);
  return FINISH_TOOL_CLIENTS.includes(cell.client)
    ? keys.filter((key) => !STIRRUP_UNSENT_FIXTURE_KEYS.includes(key))
    : keys.filter((key) => key !== "agent-finish");
}

/**
 * The compiled group a cell addresses on a compiled scope, or undefined for
 * an unbound slug or a protocol its model is not served on.
 */
/**
 * The one member a host-record scope records on a cell's route: the route's
 * only deployment on the scope's host, on its Chat or Messages wire (Z.ai
 * serves GLM-5.4 on Messages, its other models on Chat). The route may hold
 * other hosts' members; the scope does not record them.
 */
function hostRecordMember<
  Deployment extends {
    readonly providerId: string;
    readonly providerDialectId: string;
  },
>(
  name: string,
  host: string,
  cellId: string,
  route: { readonly deployments: readonly Deployment[] },
): Deployment {
  const own = route.deployments.filter(
    (deployment) => deployment.providerId === host,
  );
  if (own.length !== 1)
    throw new Error(
      `${name} must bind each cell to one ${host} member; ${cellId} has ${own.length === 0 ? "none" : own.length}`,
    );
  if (!["chat-completions", "messages"].includes(compiledWire(own[0]!).wire))
    throw new Error(
      `${name} must bind ${cellId} to ${host === "openai" ? "an" : "a"} ${host} Chat or Messages deployment`,
    );
  return own[0]!;
}

/**
 * The route exists and every deployment on it is one of the model's own. Its
 * own Group may hold several hosts' deployments of it (Anthropic and Bedrock
 * InvokeModel), so they are named by id.
 */
function routeServesOnly(
  route: { deployments: readonly { deploymentId: string }[] } | undefined,
  own: ReadonlySet<string>,
) {
  return (
    route !== undefined &&
    route.deployments.length > 0 &&
    route.deployments.every((deployment) => own.has(deployment.deploymentId))
  );
}

// Clients that stream every request: the engine sends a streamed request only
// to the members that bind streaming, so the others never receive their turns.
const STREAMING_CLIENTS: ReadonlySet<string> = new Set([
  "claude-cli",
  "codex-cli",
  "copilot-cli",
]);

function cellRoute(
  scope: Pick<Scope, "authority" | "bindings">,
  cell: MatrixCell,
) {
  const binding = scope.bindings.get(cell.slug);
  if (
    scope.authority === undefined ||
    binding === undefined ||
    binding.kind === "unbound"
  ) {
    return undefined;
  }
  const group = compiledRoute(
    scope.authority,
    binding.requestModel,
    cell.protocol,
  );
  // A catalogue whose members bind no streaming at all (an invented one) says
  // nothing about it, so only a Group with streaming members narrows.
  const streaming = group?.deployments.filter((deployment) =>
    deployment.capabilities.includes("streaming.lifecycle"),
  );
  const compiled =
    group && STREAMING_CLIENTS.has(cell.client) && streaming!.length > 0
      ? { ...group, deployments: streaming! }
      : group;
  // A provider-pinned cell's requests reach only its pinned members.
  const route = compiled && pinnedRoute(compiled, cell.providers);
  return route && isReasoningToolCell(cell)
    ? (reasoningToolRoute(
        scope.authority,
        route,
        cell.fidelity,
        cell.reasoningToolEffort,
      ) ?? { ...route, deployments: [] })
    : route;
}

/**
 * The members a scope's provider-pinned cells make replay-ready: every
 * member of each pinned route. Only those cells reach them, since every
 * request they send carries the pin.
 */
function providerPinReady(
  scope: Pick<Scope, "authority" | "bindings">,
  cells: readonly MatrixCell[],
): ReadonlySet<string> {
  return new Set(
    cells.flatMap((cell) =>
      cell.providers === undefined
        ? []
        : (cellRoute(scope, cell)?.deployments ?? []).map(
            (deployment) => deployment.deploymentId,
          ),
    ),
  );
}

/** Whether the loopback double fronts every deployment the route can pick. */
function frontedRoute(
  route: CompiledRoute | undefined,
  credentials: readonly string[] = COMPILED_FRONTED_CREDENTIALS,
  ready: ReadonlySet<string> = new Set(),
) {
  if (route === undefined) return false;
  // A replay session leaves a replay-unready member unready; the rest must be fronted.
  const served = route.deployments.filter(
    (deployment) => !replayUnready(deployment, ready),
  );
  if (served.length === 0) return false;
  try {
    return served.every((deployment) => {
      const { provider, wire } = compiledWire(deployment);
      return PROVIDER_WIRES.some(
        (entry) =>
          entry.provider === provider &&
          entry.wire === wire &&
          credentials.includes(entry.credential),
      );
    });
  } catch {
    return false;
  }
}

/** Whether a cell sends a tool roundtrip no Group on its compiled route admits. */
function toolRoundtripUnadmitted(
  cell: Pick<MatrixCell, "client" | "scenario">,
  route: CompiledRoute | undefined,
) {
  return (
    cellFixtureKeys(cell).some(requiresToolRoundtrip) &&
    route !== undefined &&
    route.deployments.length > 0 &&
    route.deployments.every(
      (deployment) =>
        !deployment.capabilities.includes("tools.function-roundtrip"),
    )
  );
}

/**
 * The first Group reports its custom-tool loss only if no other candidate
 * can take the strict tool turn with the stated effort.
 */
function strictCustomToolDegradations(
  cell: Pick<MatrixCell, "client" | "protocol" | "scenario" | "fidelity">,
  route: CompiledRoute | undefined,
) {
  const first = route?.deployments[0];
  // A router can select another Group that represents the custom tool exactly.
  if (
    route?.deployments.some(
      (member) =>
        member.groupId !== first?.groupId &&
        member.capabilities.includes("tools.custom-roundtrip") &&
        !approximatesCustomTools(member.degradationIds) &&
        member.reasoningEffortValues?.includes(COPILOT_REASONING_EFFORT),
    )
  )
    return [];
  const degradationIds = first?.degradationIds ?? [];
  return cell.fidelity === "strict" &&
    sendsCustomTool(cell) &&
    approximatesCustomTools(degradationIds)
    ? degradationIds
    : [];
}

function customToolBestEffortOnly(
  cell: Parameters<typeof strictCustomToolDegradations>[0],
  route: CompiledRoute | undefined,
) {
  const degradationIds = strictCustomToolDegradations(cell, route);
  // An effort outside every Group's domain, or stated where no Group binds one,
  // is refused before the custom tool.
  return (
    degradationIds.length > 0 &&
    !degradationIds.includes(TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID) &&
    !customToolUnboundEffortFirst(cell, route) &&
    !copilotEffortUnadmitted(cell, route) &&
    !copilotEffortUnbound(cell, route)
  );
}

function customToolUnboundEffortFirst(
  cell: Parameters<typeof strictCustomToolDegradations>[0],
  route: CompiledRoute | undefined,
) {
  if (
    !strictCustomToolDegradations(cell, route).includes(
      "drop-unbound-reasoning-effort",
    )
  ) {
    return false;
  }
  // The Group considers all its members before refusing a control. Its
  // reviewed drop can cover an unbound sibling even when another admits it.
  const first = route?.deployments[0]?.groupId;
  return copilotEffortUnbound(cell, {
    deployments:
      route?.deployments.filter((member) => member.groupId === first) ?? [],
  });
}

/**
 * The admission refusals a compiled target gives `cells`, derived from their
 * routes' capabilities and reviewed decisions.
 */
function admissionRules(
  cells: readonly MatrixCell[],
  scope: Pick<Scope, "authority" | "bindings">,
  targetKind: keyof typeof TARGET_CAPABILITIES,
  reasoningEffort?: string,
) {
  if (TARGET_CAPABILITIES[targetKind].runtime !== "compiled") return [];
  return cells.flatMap((cell) =>
    admissionRefusals(
      cell,
      cellRoute(scope, cell),
      targetKind,
      reasoningEffort,
    ),
  );
}

/**
 * The refusals one cell meets on a compiled target whose route is `route`,
 * in the order the engine checks them.
 */
function admissionRefusals(
  cell: Pick<
    MatrixCell,
    "client" | "protocol" | "scenario" | "slug" | "fidelity"
  >,
  route: CompiledRoute | undefined,
  targetKind: keyof typeof TARGET_CAPABILITIES,
  reasoningEffort?: string,
) {
  // Stirrup continues a Responses transcript from the provider's own state
  // rather than resending it, so its second turn echoes whatever state the
  // first answer carried. An xAI Responses answer always carries reasoning
  // state, and a Group that binds no provider-state continuation refuses that
  // turn at admission, 422 `unsupported`, while the first turn is served.
  // Held to this provider and this client on purpose: curl resends the whole
  // transcript, and a Chat host's answers carry no state to echo. The first
  // member answers the first turn, so it decides whether there is state to
  // echo; the refusal comes in public preparation, before any member is
  // picked, so later members change nothing unless one binds the continuation.
  const [first] = route?.deployments ?? [];
  // The pinned Responses client declares cached search on the first turn.
  // An eligible fallback still has to serve the request. Only a route with
  // no native binding or permitted translation must refuse before dispatch.
  if (
    cell.client === "codex-cli" &&
    cell.protocol === "responses" &&
    (cell.scenario === "agent-tool-turn" ||
      isCompactionScenario(cell.scenario)) &&
    first !== undefined &&
    route!.deployments.every(
      (member) =>
        !(
          member.providerDialectId === "openai.responses" &&
          (member.capabilities.includes("tools.web-search") ||
            member.capabilities.includes("tools.cached-web-search"))
        ) &&
        !(
          cell.fidelity === "best_effort" &&
          member.degradationIds.includes("translate-cached-web-search")
        ),
    )
  )
    return [cachedSearchRefusal(cell, targetKind)];
  if (
    cell.scenario === "non-agent-transcript-replay" &&
    cell.protocol === "responses" &&
    cell.client === "stirrup" &&
    first !== undefined &&
    first.providerId === "xai" &&
    first.providerDialectId === "openai.responses" &&
    route!.deployments.every(
      (deployment) =>
        !deployment.capabilities.includes("continuation.provider-state"),
    )
  ) {
    return [providerStateContinuationRefusal(cell, targetKind)];
  }
  if (
    first !== undefined &&
    cell.protocol === "chat-completions" &&
    (cell.client === "copilot-cli" || cell.client === "stirrup-agent") &&
    (cell.scenario === "agent-tool-turn" ||
      isCompactionScenario(cell.scenario)) &&
    route!.deployments.every((member) => member.requiresExplicitToolChoice)
  )
    return [explicitToolChoiceRefusal(cell, targetKind)];
  const customToolRefused = customToolUnadmitted(cell, route);
  // When every member refuses, public admission reports the first member's
  // error. It checks function tools before Copilot's custom tool.
  if (
    customToolRefused &&
    !route?.deployments[0]?.capabilities.includes("tools.function-roundtrip")
  )
    return [toolRoundtripRefusal(cell, targetKind)];
  const toolRefusals = [
    ...(toolRoundtripUnadmitted(cell, route)
      ? [toolRoundtripRefusal(cell, targetKind)]
      : []),
    ...(customToolBestEffortOnly(cell, route)
      ? [customToolRefusal(cell, targetKind)]
      : []),
    ...(customToolGrammarUnadmitted(cell, route)
      ? [customToolGrammarRefusal(cell, targetKind)]
      : []),
    ...(customToolUnboundEffortFirst(cell, route)
      ? [unboundEffortRefusal(cell, targetKind)]
      : []),
    ...(customToolRefused
      ? [
          strictEffortRefusedFirst(cell, route)
            ? chatEffortNoneRefusal(cell, targetKind)
            : unadmittedCustomToolRefusal(cell, targetKind),
        ]
      : []),
  ];
  // The engine checks a stated effort only after the tools.
  if (toolRefusals.length > 0) return toolRefusals;
  // With no effort configured, Kimi Code explicitly disables thinking on
  // Messages. If no Chat member admits off, the first member determines
  // whether the refusal names an unsupported parameter or an unsupported value.
  if (
    cell.client === "kimi-code" &&
    cell.protocol === "messages" &&
    cell.scenario === "agent-tool-turn" &&
    reasoningEffort === undefined &&
    first !== undefined &&
    route!.deployments.every(
      (member) =>
        member.providerDialectId === "openai.chat-completions" &&
        !member.reasoningEffortValues?.includes("none"),
    )
  ) {
    const refusal =
      first.reasoningEffortValues === undefined
        ? unboundEffortRefusal(cell, targetKind)
        : effortValueRefusal(
            cell,
            targetKind,
            first.reasoningEffortValues.length === 0,
          );
    return [{ ...refusal, unservedOnly: true as const }];
  }
  if (copilotEffortUnbound(cell, route)) {
    // Again the first member's error: the custom tool another member takes.
    const tools = route?.deployments.map(({ capabilities }) =>
      capabilities.includes("tools.custom-roundtrip"),
    );
    return [
      sendsCustomTool(cell) && tools?.[0] === false && tools.includes(true)
        ? unadmittedCustomToolRefusal(cell, targetKind)
        : unboundEffortRefusal(cell, targetKind),
    ];
  }
  return copilotEffortUnadmitted(cell, route)
    ? [
        effortValueRefusal(
          cell,
          targetKind,
          first?.reasoningEffortValues?.length === 0,
        ),
      ]
    : [];
}

function escapeForNameFilter(cellId: string) {
  return cellId.replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`);
}

/**
 * The disposition outcomes a cell may legitimately land on. Order of checks:
 * an unavailable slug is a blocked skip before anything else; a cell matched
 * by a fidelity rule MAY reject (the rules are permissive, passing is also
 * green), and MUST reject on a target the rule holds refusal-only;
 * everything else must pass. Only curl captures route headers, so
 * curl is held to the full-evidence pass and every other client to exactly
 * the reduced-evidence pass (pinned from record-run evidence: non-curl rows
 * always carry evidence_level semantic_only).
 */
function expectedFamily(
  cell: MatrixCell,
  available: boolean,
  runtime: string,
  excepted: boolean,
  targetKind: string,
  fidelityRules: readonly FidelityRule[],
) {
  if (!available) {
    return new Set(["expected_target_limitation"]);
  }
  // Raw HTTP clients read route headers; native clients cannot.
  const pass =
    cell.client === "curl" ||
    cell.client === "http" ||
    cell.client === FAULT_CLIENT
      ? ["semantic_pass"]
      : ["semantic_pass_reduced_evidence"];
  const matched = fidelityRules.filter((rule) =>
    matchesRule(cell, rule, runtime, targetKind),
  );
  if (matched.some((rule) => rule.publicReason === "web-search-unsupported")) {
    return new Set(["expected_public_contract_rejection"]);
  }
  if (matched.some((rule) => rule.clientLimitation !== undefined)) {
    return new Set([EXPECTED_CLIENT_LIMITATION]);
  }
  if (matched.some((rule) => rule.modelLimitation !== undefined)) {
    return new Set([EXPECTED_MODEL_LIMITATION]);
  }
  return new Set([
    ...(refusalOnly(cell, runtime, targetKind, fidelityRules) ? [] : pass),
    ...(matched.some((rule) => rule.publicReason === undefined)
      ? ["expected_fidelity_rejection"]
      : []),
    ...(matched.some((rule) => rule.publicReason !== undefined)
      ? ["expected_public_contract_rejection"]
      : []),
    ...(excepted ? [APPROVED_PARITY_EXCEPTION] : []),
  ]);
}

/**
 * The fewest provider exchanges a run's cells needed, by the dispositions
 * they landed on: a passing cell needs its scenario's minimum, an in-family
 * refusal or limitation needs none. An out-of-family cell is not counted:
 * its own red verdict already reports it, and it may have stopped before
 * any exchange.
 */
/** Green outcomes that are not passes but whose cells were served in full. */
const SERVED_EXPECTATIONS: ReadonlySet<string> = new Set([
  EXPECTED_CLIENT_LIMITATION,
  EXPECTED_MODEL_LIMITATION,
]);

function landedExchangeMinimum(
  scope: Pick<Scope, "cells" | "families">,
  dispositions: Readonly<
    Record<string, { green: boolean; outcome: string } | undefined>
  >,
) {
  let minimum = 0;
  for (const cell of scope.cells) {
    const disposition = dispositions[cell.id];
    const family = scope.families.get(cell.id);
    if (
      disposition === undefined ||
      family === undefined ||
      !dispositionAccepted(disposition, family) ||
      (!SERVED_OUTCOMES.has(disposition.outcome) &&
        !SERVED_EXPECTATIONS.has(disposition.outcome) &&
        cell.scenario !== "continuation-loss")
    ) {
      continue;
    }
    minimum +=
      cell.scenario === "continuation-loss" &&
      !SERVED_OUTCOMES.has(disposition.outcome) &&
      !SERVED_EXPECTATIONS.has(disposition.outcome)
        ? 1
        : scenarioExchanges(cell.scenario).min;
  }
  return minimum;
}

/** The warning a mocked run prints when its exchanges fall outside its bounds. */
function exchangeCountWarning(
  scope: Pick<Scope, "name" | "exchangeRange">,
  exchanges: number,
  minimum: number,
) {
  const { max } = scope.exchangeRange;
  if (exchanges >= minimum && exchanges <= max) return undefined;
  return `warning: expected between ${minimum} and ${max === Infinity ? "unbounded" : max} provider-boundary exchanges for scope ${scope.name}, saw ${exchanges}`;
}

function exchangeRange(
  cells: readonly MatrixCell[],
  families: Families,
  reportOnly: readonly MatrixCell[] = [],
) {
  let plannedMin = 0;
  let max = 0;
  for (const cell of cells) {
    const family = families.get(cell.id) as ReadonlySet<string>;
    if (family.has("expected_target_limitation")) continue;
    const bounds = scenarioExchanges(cell.scenario);
    plannedMin +=
      family.has("expected_fidelity_rejection") ||
      family.has("expected_public_contract_rejection") ||
      family.has(APPROVED_PARITY_EXCEPTION)
        ? cell.scenario === "continuation-loss"
          ? 1
          : 0
        : bounds.min;
    max += bounds.max;
  }
  for (const cell of reportOnly) {
    max += scenarioExchanges(cell.scenario).max;
  }
  return { max, plannedMin };
}

/**
 * The most requests the scope's clients may send their target: the request
 * budgets of every cell that may run. Whether a bound cell runs is decided
 * at run time by what the target lists, so only a cell that cannot run
 * whatever it lists is left out: here an unbound slug, as the static, pinned
 * and gateway-variant-limited cells are already. It bounds client requests, not
 * provider calls, since a request that retries or fails over reaches a
 * provider more than once.
 */
function clientRequestCeiling(
  cells: readonly MatrixCell[],
  bindings: ReadonlyMap<string, SlugBinding>,
  requestBudgets: Readonly<Record<string, number>> = {},
) {
  return cells
    .filter((cell) => bindings.get(cell.slug)?.kind !== "unbound")
    .reduce(
      (total, cell) => total + cellRequestBudget(cell.scenario, requestBudgets),
      0,
    );
}

// A record or replay of an explicit list of the full matrix's cells, such as
// the live gate's re-run of its compiled reds.
const CELLS_SCOPE = "cells";

/**
 * The listed cells, in matrix order. Each must be a cell the full scope runs
 * on this target, listed once: a pinned or gateway-variant-limited cell would be
 * dropped silently, so it is refused instead.
 */
function listedCells(
  scoped: readonly MatrixCell[],
  cellIds: readonly string[],
  targetKind: TargetKind,
  pinnedCells: readonly CellRecord[],
) {
  if (cellIds.length === 0) throw new Error("the cell list names no cells");
  const known = new Set(scoped.map((cell) => cell.id));
  const seen = new Set<string>();
  for (const cellId of cellIds) {
    if (!known.has(cellId)) {
      throw new Error(`${cellId} is not in the full matrix`);
    }
    if (seen.has(cellId)) throw new Error(`${cellId} is listed twice`);
    if (pinnedCell(cellId, targetKind, "compiled", pinnedCells)) {
      throw new Error(
        `${cellId} is pinned or gateway-variant-limited on ${targetKind}, so it never runs there`,
      );
    }
    seen.add(cellId);
  }
  return scoped.filter((cell) => seen.has(cell.id));
}

/**
 * Where a record run keeps its recordings, and whether a green run writes
 * fixtures from them. The pinned cells' runs are information: their
 * recordings stay apart, for a reviewed fold if ever, and never reach
 * mock/fixtures on their own.
 */
function recordOutputs(scope: Pick<Scope, "name">) {
  const information = scope.name === PINNED_LIVE_SCOPE;
  return {
    recordingRoot:
      scope.name === REASONING_TOOL_SCOPE
        ? join(MOCKGEN_ROOT, REASONING_TOOL_SCOPE)
        : information
          ? join(MOCKGEN_ROOT, "information")
          : MOCKGEN_ROOT,
    writesFixtures:
      !information &&
      ![
        FABLE_RECORD_SCOPE,
        FABLE_AGENT_RECORD_SCOPE,
        INDEX_GROUPS_RECORD_SCOPE,
        ...Object.keys(XAI_RECORD_SCOPES),
        DIRECT_RECORD_SCOPE,
        FIREWORKS_RECORD_SCOPE,
        DEEPINFRA_NEW_MODELS_RECORD_SCOPE,
        REASONING_TOOL_SCOPE,
      ].includes(scope.name),
  };
}

/**
 * A slug a live record run leaves out entirely, so its provider is never
 * called: a reviewed reason, and the maintainer role that approved leaving it
 * out.
 * An agent never fills in the approval. Replays never take live slug exclusions;
 * still-required recording debt is separately derived and reported, not passed.
 */
type LiveSlugExclusion = Readonly<{
  slug: string;
  reason: string;
  detail: string;
  approvedBy: string;
  approvedOn: string;
}>;

const LIVE_SLUG_EXCLUSIONS: readonly LiveSlugExclusion[] = Object.freeze([
  Object.freeze({
    slug: "aa/glm",
    reason: "provider account unavailable",
    detail:
      "Both aa/glm members are served from one upstream provider account, which answered every call of the 2026-09-29 live run with 412 PRECONDITION_FAILED. A reviewed exception: left out until that account serves again.",
    approvedBy: "repository maintainer",
    approvedOn: "2026-09-30",
  }),
]);

/** Comma-separated slugs a live step leaves out; only the live plan sets it. */
const LIVE_EXCLUDED_SLUGS_ENV = "AA_ROUTER_INTEGRATION_LIVE_EXCLUDED_SLUGS";

function liveExcludedSlugs(
  environment: NodeJS.ProcessEnv,
  { record, gate }: { record: boolean; gate: boolean },
) {
  const slugs = (environment[LIVE_EXCLUDED_SLUGS_ENV] ?? "")
    .split(",")
    .map((slug) => slug.trim())
    .filter((slug) => slug !== "");
  if (slugs.length === 0) return [];
  if (!record || gate) {
    throw new Error(
      `a live slug exclusion applies to record runs only; unset ${LIVE_EXCLUDED_SLUGS_ENV}`,
    );
  }
  const unknown = slugs.filter(
    (slug) => !LIVE_SLUG_EXCLUSIONS.some((entry) => entry.slug === slug),
  );
  if (unknown.length > 0) {
    throw new Error(
      `${LIVE_EXCLUDED_SLUGS_ENV} names a slug with no reviewed live exclusion: ${unknown.join(", ")}`,
    );
  }
  const retired = slugs.filter((slug) => RETIRED_MATRIX_SLUGS.has(slug));
  if (retired.length > 0) {
    throw new Error(
      `historical live exclusions cannot apply to the current catalogue: ${retired.join(", ")}`,
    );
  }
  return [...new Set(slugs)];
}

/** A cell list file: one cell id per line; blank lines are ignored. */
async function readCellList(path: string) {
  return (await readFile(path, "utf8"))
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

// These pins describe the retired addresses, not their replacements. Keep
// their evidence in the historical policy records, but do not apply it to
// the current matrix or silently discard typos in caller-supplied pins.
const RETIRED_MATRIX_SLUGS = new Set([
  "aa/quality",
  "aa/cost",
  "aa/fast",
  "aa/openai-fast",
  "aa/openai",
  "aa/anthropic",
  "aa/google",
  "aa/xai",
  "aa/glm",
]);

const HISTORICAL_RECORD_SCOPES = new Set([
  "fast-members",
  "live-members",
  "live-member-responses",
  "live-record",
  "live-record-followup",
  "live-followup",
]);

/**
 * Resolve a named scope to its runnable cells, Vitest name filter, per-cell
 * expected-disposition families, and provider-exchange bounds. Static
 * limitation cells never enter a scope: they neither execute against a target
 * nor take part in record/replay parity. The target kind is carried so a
 * replay loads the fixtures for the wires that target emits, and so a
 * compiled target binds each slug through its slug source; a slug the
 * source leaves unbound is an expected target limitation there. Each run
 * kind has its explicit matrix contract; cell ids pair across its targets.
 *
 * A `gate` scope is removal evidence: it binds through compiled authority
 * alone, and an unbound slug's cells must pass like any other, so they fail
 * until the slug's compiled group exists.
 */
async function resolveScope(
  name: string,
  {
    targetKind = DEFAULT_TARGET_KIND,
    environment = process.env,
    gate = false,
    parityExceptions = PARITY_EXCEPTIONS,
    pinnedCells = COMPILED_PINNED_CELLS,
    fidelityRules = FIDELITY_RULES,
    cellIds,
    shard,
    record = false,
    cataloguePath = CATALOGUE_PATH,
    slugs,
  }: {
    targetKind?: string;
    cataloguePath?: string;
    slugs?: readonly string[];
    environment?: NodeJS.ProcessEnv;
    gate?: boolean;
    /** A record run, the only kind a live slug exclusion applies to. */
    record?: boolean;
    parityExceptions?: readonly ParityException[];
    pinnedCells?: readonly CellRecord[];
    fidelityRules?: readonly FidelityRule[];
    /** The `cells` scope's explicit cells, from the full matrix. */
    cellIds?: readonly string[];
    /** One shard of a scope SHARD_BUNDLES names. */
    shard?: ReplayShard;
  } = {},
): Promise<Scope> {
  if (HISTORICAL_RECORD_SCOPES.has(name)) {
    throw new Error(
      `${name} is a historical recording scope and is not executable on the current catalogue`,
    );
  }
  const selectedRules = immutablePolicy(fidelityRules);
  const selectedPins = immutablePolicy(
    pinnedCells === COMPILED_PINNED_CELLS
      ? pinnedCells.filter(
          ({ cellId }) => !RETIRED_MATRIX_SLUGS.has(cellId.split("::")[3]!),
        )
      : pinnedCells,
  );
  const selectedExceptions = immutablePolicy(parityExceptions);
  const reasoningEffort = requestedReasoningEffort(environment);
  if (name === REASONING_TOOL_SCOPE && reasoningEffort !== undefined) {
    throw new Error("reasoning-tool does not request reasoning effort");
  }
  const validatedTargetKind = assertMatrixTargetKind(targetKind);
  if (gate && TARGET_CAPABILITIES[validatedTargetKind].runtime !== "compiled") {
    throw new Error(
      `a gate scope runs on a compiled target, not ${validatedTargetKind}`,
    );
  }
  const listed = name === CELLS_SCOPE;
  if (
    shard !== undefined &&
    (!Object.hasOwn(SHARD_BUNDLES, name) || record || gate)
  ) {
    throw new Error(
      `shards apply only to un-gated replays of ${Object.keys(SHARD_BUNDLES).join(", ")}`,
    );
  }
  if (listed !== (cellIds !== undefined)) {
    throw new Error(
      `only the ${CELLS_SCOPE} scope takes a cell list, and it always needs one`,
    );
  }
  const predicateName = listed ? "all" : name;
  const host = {
    [DEEPINFRA_RECORD_SCOPE]: "deepinfra",
    [DEEPINFRA_NEW_MODELS_RECORD_SCOPE]: "deepinfra",
    [FIREWORKS_RECORD_SCOPE]: "fireworks",
    [ZAI_RECORD_SCOPE]: "zai",
  }[predicateName];
  const hostView =
    host === undefined
      ? undefined
      : hostRecordView(host, cataloguePath, reasoningEffort);
  const scopeAuthority = readCatalogue(cataloguePath, "routes");
  const predicate =
    predicateName === PINNED_LIVE_SCOPE
      ? (cell: MatrixCell) => selectedPins.some((pin) => pin.cellId === cell.id)
      : Object.hasOwn(SCOPE_PREDICATES, predicateName)
        ? (cell: MatrixCell) =>
            SCOPE_PREDICATES[predicateName]!(cell, scopeAuthority) &&
            (hostView === undefined || hostView.reaches(cell))
        : undefined;
  if (predicate === undefined) {
    throw new Error(
      `unknown mock scope ${name}; expected one of ${SCOPE_NAMES.join(", ")}`,
    );
  }
  // The fault scope runs the fault-injection cells, which sit outside the
  // parity matrix; every other scope selects from the matrix.
  const fault = name === "fault";
  const continuationLoss = name === "continuation-loss";
  const directGroups = name === "direct-groups";
  const fableAgentRecord = name === FABLE_AGENT_RECORD_SCOPE;
  const fableRecord = name === FABLE_RECORD_SCOPE || fableAgentRecord;
  const indexRecord =
    name === INDEX_GROUPS_RECORD_SCOPE
      ? indexGroupsRecordPlan(scopeAuthority)
      : undefined;
  const xaiRecord = xaiRecordScope(name);
  const fireworksRecord = name === FIREWORKS_RECORD_SCOPE;
  const zaiRecord = name === ZAI_RECORD_SCOPE;
  const deepinfraNewModelsRecord = name === DEEPINFRA_NEW_MODELS_RECORD_SCOPE;
  const hostRecord = fireworksRecord || deepinfraNewModelsRecord || zaiRecord;
  const directRecord = name === DIRECT_RECORD_SCOPE;
  const providerPins = name === PROVIDER_PIN_SCOPE;
  // The provider-pin scope is recorded and replayed on the compiled gateway
  // alone: the managed Worker installs no SigV4 authorizer, so a Group's
  // Bedrock members are never ready there, and a pin to one could only be
  // refused.
  if (
    (xaiRecord || directRecord || hostRecord || providerPins) &&
    (gate || !["gateway", "gateway-compiled"].includes(validatedTargetKind))
  ) {
    throw new Error(
      `${name} requires a compiled gateway recording or offline metadata resolution`,
    );
  }
  if (
    (fableRecord || indexRecord !== undefined) &&
    (gate || !["gateway", "gateway-compiled"].includes(validatedTargetKind))
  ) {
    throw new Error(
      `${name} requires a compiled gateway recording or offline metadata resolution`,
    );
  }
  if (directGroups && (record || validatedTargetKind === "compiled-client"))
    throw new Error("direct-groups requires an isolated mocked HTTP gateway");
  if (continuationLoss && record)
    throw new Error(
      "continuation-loss is an isolated mocked-only lifecycle scope",
    );
  const matrixContract = record ? "ordinary" : "mocked-phased";
  // The suite registers the default catalogue's fault cells, so the scope
  // selects from those same cells whatever catalogue it resolves routes on.
  const matrix = fault
    ? buildFaultCells()
    : indexRecord !== undefined
      ? indexRecord.cells
      : continuationLoss
        ? buildContinuationLossCells()
        : directGroups
          ? buildDirectGroupCells()
          : fableRecord
            ? buildFableRecordCells().filter(
                (cell) =>
                  !fableAgentRecord || cell.scenario === "agent-tool-turn",
              )
            : directRecord
              ? buildDirectRecordCells()
              : providerPins
                ? buildProviderPinCells()
                : buildMatrixCells(
                    scopeAuthority,
                    [
                      ...(slugs ?? (await catalogueSlugs(scopeAuthority))),
                      ...(environment.ENDPOINT_RECORDER_CAPTURE_PLAN ===
                      undefined
                        ? []
                        : [
                            JSON.parse(
                              environment.ENDPOINT_RECORDER_CAPTURE_PLAN,
                            ).slug as string,
                          ]),
                    ],
                    { contract: matrixContract },
                  );
  // A pin that names no matrix cell is a silent no-op: the intended cell
  // would fail the gate with no hint a pin exists for it, and the stale
  // entry would linger against the documented ratchet.
  const matrixIds = new Set(matrix.map((cell) => cell.id));
  const unknownPins = (
    fault ||
    continuationLoss ||
    directGroups ||
    fableRecord ||
    directRecord ||
    providerPins ||
    indexRecord !== undefined
      ? []
      : selectedPins.map((record) => record.cellId)
  ).filter((cellId) => !matrixIds.has(cellId));
  if (unknownPins.length > 0) {
    throw new Error(
      `pinned cells name no matrix cell (stale slug or typo):\n  ${unknownPins.join("\n  ")}`,
    );
  }
  const excludedSlugs = liveExcludedSlugs(environment, { record, gate });
  if (
    (fableRecord ||
      directRecord ||
      providerPins ||
      hostRecord ||
      indexRecord !== undefined) &&
    excludedSlugs.length > 0
  )
    throw new Error(`the ${name} scope must retain all its approved cells`);
  if (xaiRecord && excludedSlugs.includes("aa/xai"))
    throw new Error(`${name} must retain all its approved cells`);
  const liveExcluded = matrix.filter(
    (cell) =>
      cell.static_limitation === undefined &&
      predicate(cell) &&
      excludedSlugs.includes(cell.slug),
  );
  const scoped = matrix.filter(
    (cell) =>
      cell.static_limitation === undefined &&
      predicate(cell) &&
      !excludedSlugs.includes(cell.slug),
  );
  const selectedCells =
    cellIds === undefined
      ? scoped
      : listedCells(scoped, cellIds, validatedTargetKind, selectedPins);
  // A shard deals the scope's whole inventory, static limitations included,
  // so the shards' name filters partition the scope's as their cells do.
  const shardCellIds =
    shard === undefined
      ? undefined
      : new Set(
          selectShard(
            matrix.filter(predicate),
            shard,
            SHARD_BUNDLES[name]!,
          ).map((cell) => cell.id),
        );
  const inShard = (cell: MatrixCell) => shardCellIds?.has(cell.id) ?? true;
  const cells = Object.freeze(selectedCells.filter(inShard));
  if (zaiRecord && cells.length === 0)
    throw new Error(
      `${name} requires exposed native Chat models and recording cells; none are admitted`,
    );
  if (name === REASONING_TOOL_SCOPE && cells.length === 0) {
    throw new Error(
      "reasoning-tool requires catalogue-admitted native Chat reasoning/tool cells; missing catalogue authority is not success",
    );
  }
  if (
    gate &&
    (environment.AA_ROUTER_INTEGRATION_SLUG_SOURCE?.trim() ||
      "compiled-authority") !== "compiled-authority"
  ) {
    throw new Error("a gate scope binds through compiled authority alone");
  }
  // The scope's routes come from the view it selected its cells on.
  const authority = scopeAuthority;
  const source = slugSourceFor(
    validatedTargetKind,
    gate
      ? { AA_ROUTER_INTEGRATION_SLUG_SOURCE: "compiled-authority" }
      : environment,
  );
  const sourceBindings = slugBindings(
    source,
    [
      ...(slugs ?? (await catalogueSlugs(scopeAuthority))),
      ...(environment.ENDPOINT_RECORDER_CAPTURE_PLAN === undefined
        ? []
        : [
            JSON.parse(environment.ENDPOINT_RECORDER_CAPTURE_PLAN)
              .slug as string,
          ]),
      ...(continuationLoss ? CONTINUATION_LOSS_STATE_MODELS : []),
      ...(directGroups ? DIRECT_GROUP_MODELS : []),
      ...(fableRecord ? [FABLE_RECORD_MODEL] : []),
      ...(indexRecord === undefined
        ? []
        : Object.keys(indexRecord.memberBindings)),
      ...(directRecord ? DIRECT_RECORD_MODELS : []),
      ...(providerPins ? PROVIDER_PIN_MODELS : []),
    ],
    authority,
  );
  const liveRecord = [
    "live-record",
    "live-record-followup",
    "live-members",
    "live-member-responses",
  ].includes(name);
  const memberBindings =
    indexRecord !== undefined
      ? indexGroupsRecordMemberBindings(scopeAuthority)
      : name === "fast-members"
        ? FAST_MEMBER_RECORD_MODELS
        : name === "live-record" || name === "live-record-followup"
          ? LIVE_RECORD_MODELS
          : liveRecord
            ? LIVE_MEMBER_MODELS
            : {};
  const requestBudgets =
    indexRecord !== undefined
      ? INDEX_GROUPS_RECORD_REQUEST_BUDGETS
      : name === REASONING_TOOL_SCOPE ||
          Object.hasOwn(REASONING_TOOL_PROVIDERS, name)
        ? { "agent-tool-turn": 2 }
        : xaiRecord
          ? xaiRecord.budgets
          : fableRecord
            ? {
                "non-agent-one-shot": 1,
                "non-agent-transcript-replay": 2,
                "agent-tool-turn": 3,
              }
            : directRecord
              ? DIRECT_RECORD_REQUEST_BUDGETS
              : providerPins
                ? PROVIDER_PIN_REQUEST_BUDGETS
                : liveRecord ||
                    name === DEEPINFRA_RECORD_SCOPE ||
                    deepinfraNewModelsRecord ||
                    name === FIREWORKS_RECORD_SCOPE ||
                    zaiRecord
                  ? LIVE_RECORD_REQUEST_BUDGETS
                  : name === "live-followup"
                    ? LIVE_FOLLOWUP_REQUEST_BUDGETS
                    : {};
  if (
    Object.keys(memberBindings).length > 0 &&
    TARGET_CAPABILITIES[validatedTargetKind].runtime !== "compiled"
  ) {
    throw new Error(
      `the ${name} scope records compiled members and needs a compiled target`,
    );
  }
  const bindings =
    indexRecord !== undefined
      ? withIndexGroupsRecordBindings(sourceBindings, authority, memberBindings)
      : withMemberBindings(sourceBindings, authority, memberBindings, [
          ...new Set(cells.map((cell) => cell.protocol)),
        ]);
  if (fableRecord) {
    if (source !== "compiled-authority")
      throw new Error("fable-record requires sealed compiled authority");
    for (const cell of cells) {
      const route = cellRoute({ authority, bindings }, cell);
      const ownRoute = authority
        ? compiledRoute(authority, FABLE_RECORD_MODEL, cell.protocol)
        : undefined;
      if (
        route?.deployments.length !== 1 ||
        route.deployments.some((deployment) => {
          const { provider, wire } = compiledWire(deployment);
          return (
            provider !== "anthropic" ||
            wire !== "messages" ||
            deployment.upstreamModelId !==
              ownRoute?.deployments[0]?.upstreamModelId
          );
        })
      )
        throw new Error(
          "fable-record must bind only the direct Fable anthropic/messages deployment",
        );
    }
  }
  if (xaiRecord) {
    if (source !== "compiled-authority")
      throw new Error(`${name} requires sealed compiled authority`);
    if (cells.length !== xaiRecord.cells.length)
      throw new Error(`${name} must retain all its approved cells`);
    for (const cell of cells) {
      const route = cellRoute({ authority, bindings }, cell);
      if (
        (route?.deployments.length ?? 0) === 0 ||
        route!.deployments.some((deployment) => {
          const { provider, wire } = compiledWire(deployment);
          return (
            provider !== "xai" ||
            wire !== "responses" ||
            deployment.upstreamModelId !== XAI_RECORD_MODEL
          );
        })
      )
        throw new Error(
          `${name} must bind only xai/responses ${XAI_RECORD_MODEL} deployments`,
        );
    }
  }
  if (directRecord) {
    for (const cell of cells) {
      const ownRoute = authority
        ? compiledRoute(authority, cell.slug, cell.protocol)
        : undefined;
      const own = new Set(
        ownRoute?.deployments.map((deployment) => deployment.deploymentId) ??
          [],
      );
      if (!routeServesOnly(cellRoute({ authority, bindings }, cell), own))
        throw new Error(
          `direct-record must bind ${cell.id} only to ${cell.slug}'s own deployments`,
        );
    }
  }
  if (hostRecord) {
    if (source !== "compiled-authority")
      throw new Error(`${name} requires sealed compiled authority`);
    for (const cell of cells) {
      const route = cellRoute({ authority, bindings }, cell);
      if (
        route === undefined ||
        !authority?.deploymentGroups.some(
          (group) =>
            group.groupId === route.groupId &&
            group.publicModelId === cell.slug,
        )
      )
        throw new Error(`${name} must bind ${cell.id} to its own public Group`);
      hostRecordMember(name, host!, cell.id, route);
    }
  }
  // Target data names the providers a cell pins; a pin that leaves its own
  // public Group no member is a stale target, never an empty cell.
  for (const cell of cells) {
    if (cell.providers === undefined) continue;
    const route = cellRoute({ authority, bindings }, cell);
    if (
      route === undefined ||
      route.deployments.length === 0 ||
      !authority?.deploymentGroups.some(
        (group) =>
          group.groupId === route.groupId && group.publicModelId === cell.slug,
      )
    )
      throw new Error(
        `${cell.id} pins ${cell.providers.join(", ")}, which serve no member of ${cell.slug}'s own ${cell.protocol} Group`,
      );
  }
  const replayReady = providerPinReady({ authority, bindings }, cells);
  const { runtime } = TARGET_CAPABILITIES[validatedTargetKind];
  // A fault cell needs a second member to fall back to. In a gate run a
  // group without one fails the cell: failover is what the gate asks for.
  const compiledAvailable = (cell: (typeof cells)[number]) => {
    const route = cellRoute({ authority, bindings }, cell);
    return (
      frontedRoute(route, undefined, replayReady) &&
      (!fault || gate || (route?.deployments.length ?? 0) >= 2)
    );
  };
  const compactionUnavailable = (cell: (typeof cells)[number]) => {
    const route = cellRoute({ authority, bindings }, cell);
    return (
      isCompactionScenario(cell.scenario) &&
      route !== undefined &&
      route.deployments.length > 0 &&
      route.contextWindowTokens === undefined
    );
  };
  const rules = Object.freeze([
    ...selectedRules,
    ...admissionRules(
      cells,
      { authority, bindings },
      validatedTargetKind,
      reasoningEffort,
    ),
  ]);
  const families = new Map(
    cells.map((cell) => [
      cell.id,
      expectedFamily(
        cell,
        !compactionUnavailable(cell) && (gate || compiledAvailable(cell)),
        runtime,
        parityException(cell.id, validatedTargetKind, selectedExceptions) !==
          undefined,
        validatedTargetKind,
        rules,
      ),
    ]),
  );
  // Pinned and gateway-variant-limited cells never execute under mock orchestration:
  // the suite is built to fail on them, and one failing test fails the whole
  // Vitest run. The comparator reports them as PINNED or GATEWAY_VARIANT_LIMITED.
  const included =
    name === PINNED_LIVE_SCOPE
      ? []
      : cells.filter(
          (cell) =>
            !pinnedCell(cell.id, validatedTargetKind, "compiled", selectedPins),
        );
  // A pin audit runs the audited pins report-only: they leave rows, and
  // nothing gates on them. The pinned-live scope runs every one of its cells
  // the target can serve that way, pinned there or not.
  const reportOnly = name === PINNED_LIVE_SCOPE ? [...cells] : [];
  // The full-matrix scope, and each scope CI splits it into, also runs its
  // static-limitation cells so their audit rows are recorded exactly as a
  // live run would.
  const filterCells =
    name === "all" || fault || REPLAY_PARTITION_SCOPES.includes(name)
      ? [
          ...included,
          ...reportOnly,
          ...matrix.filter(
            (cell) =>
              cell.static_limitation !== undefined &&
              predicate(cell) &&
              !excludedSlugs.includes(cell.slug) &&
              inShard(cell),
          ),
        ]
      : [...included, ...reportOnly];
  if (filterCells.length === 0) {
    throw new Error(`${name} scope has no execution or audit cells`);
  }
  const alternatives = filterCells
    .map((cell) => escapeForNameFilter(cell.id))
    .join("|");
  // A listed run anchors each id at the end of the test's full name, so no
  // other test whose name merely contains one runs.
  const nameFilter =
    listed || shard !== undefined ? `(?:${alternatives})$` : alternatives;
  const resolved = Object.freeze({
    ...(shard === undefined ? {} : { shard }),
    authority,
    bindings,
    memberAdmissions: scopeMemberAdmissions(
      cells,
      { authority, bindings },
      cataloguePath,
      reasoningEffort,
    ),
    ...statedEffort(reasoningEffort),
    cellIds: Object.freeze(cells.map((cell) => cell.id)),
    cells,
    // Fault cells run outside the request budget, so their scope has no
    // ceiling; it never records.
    clientRequestCeiling: fault
      ? Infinity
      : clientRequestCeiling(
          [...included, ...reportOnly],
          bindings,
          requestBudgets,
        ),
    exchangeRange:
      indexRecord !== undefined
        ? {
            ...exchangeRange(included, families, reportOnly),
            max: clientRequestCeiling(
              [...included, ...reportOnly],
              bindings,
              requestBudgets,
            ),
          }
        : fableRecord
          ? {
              plannedMin: fableAgentRecord ? 2 : 5,
              max: fableAgentRecord ? 3 : 6,
            }
          : exchangeRange(included, families, reportOnly),
    families,
    fidelityRules: rules,
    pinnedCells: selectedPins,
    parityExceptions: selectedExceptions,
    gate,
    liveExcludedCells: Object.freeze(liveExcluded),
    liveExcludedSlugs: Object.freeze(excludedSlugs),
    matrixContract,
    matrixHash: manifestHash(matrix),
    memberBindings,
    // A provider-pin scope records only the providers its cells pin.
    ...(providerPins
      ? {
          recordHosts: Object.freeze([
            ...new Set(cells.flatMap((cell) => cell.providers ?? [])),
          ]),
        }
      : scopeRecordHosts(name, hostRecord ? host : undefined)),
    replayReady,
    requestBudgets,
    name,
    nameFilter,
    reportOnly: new Set(reportOnly.map((cell) => cell.id)),
    slugSource: source,
    targetKind: validatedTargetKind,
  });
  if (zaiRecord)
    await assertZaiRecordContract(name, resolved, matrix, hostView!);
  return resolved;
}

/** The reasoning effort a run states, or undefined when it states none. */
function requestedReasoningEffort(environment: NodeJS.ProcessEnv) {
  return (
    environment.AA_ROUTER_INTEGRATION_REASONING_EFFORT?.trim() || undefined
  );
}

/** The scope's stated effort, with the key left out when a run states none. */
function statedEffort(reasoningEffort: string | undefined): {
  reasoningEffort?: string;
} {
  return reasoningEffort === undefined ? {} : { reasoningEffort };
}

/**
 * A host-record scope's view of its host: the host's enabled members on a
 * cell's own listed public Group, and whether any of them admits the cell.
 * A host records only what its own member admits: a cell whose known
 * controls only another member admits never reaches the host.
 */
function hostRecordView(
  host: string,
  cataloguePath: string,
  reasoningEffort: string | undefined,
) {
  const authority = readCatalogue(cataloguePath).compiled;
  const admission = cachedMemberAdmission(cataloguePath, reasoningEffort);
  const hostDeployment = (id: string) =>
    authority.deployments.some(
      (deployment) =>
        deployment.deploymentId === id &&
        deployment.enabled &&
        deployment.providerId === host,
    );
  const publicGroupOf =
    (cell: MatrixCell) =>
    (group: (typeof authority.deploymentGroups)[number]) =>
      group.enabled &&
      group.discovery.listed &&
      group.addressable !== false &&
      !group.publicModelId.startsWith("aa/") &&
      group.publicModelId === cell.slug &&
      group.clientDialectId === clientDialectIdForProtocol(cell.protocol);
  const members = (cell: MatrixCell) => {
    if (isReasoningToolCell(cell)) {
      const routeAuthority = authority as CompiledAuthorityDocument;
      const group = compiledRoute(routeAuthority, cell.slug, cell.protocol);
      const route =
        group &&
        reasoningToolRoute(
          routeAuthority,
          group,
          cell.fidelity,
          cell.reasoningToolEffort,
        );
      return (route?.deployments ?? [])
        .filter((member) => member.providerId === host)
        .map((member) => member.deploymentId);
    }
    return authority.deploymentGroups
      .filter(publicGroupOf(cell))
      .flatMap((group) => group.deploymentIds.filter(hostDeployment));
  };
  const admits = (cell: MatrixCell, deploymentId: string) =>
    !carriesKnownControls(cell, reasoningEffort) ||
    cellFixtureKeys(cell).every(
      (key) => admission(cell, cell.slug, key)?.has(deploymentId) ?? true,
    );
  return {
    host,
    authority,
    admission,
    members,
    reaches: (cell: MatrixCell) => members(cell).some((id) => admits(cell, id)),
  };
}

/**
 * For each cell fixture key with known request controls, the members of the
 * cell's Group that admit them, keyed by admissionKey.
 */
function scopeMemberAdmissions(
  cells: readonly MatrixCell[],
  scope: Pick<Scope, "authority" | "bindings">,
  cataloguePath: string,
  reasoningEffort: string | undefined,
): ReadonlyMap<string, ReadonlySet<string>> {
  const memberAdmissions = new Map<string, ReadonlySet<string>>();
  if (scope.authority === undefined) return memberAdmissions;
  const admission = cachedMemberAdmission(cataloguePath, reasoningEffort);
  for (const cell of cells) {
    const binding = scope.bindings.get(cell.slug);
    if (
      !carriesKnownControls(cell, reasoningEffort) ||
      binding === undefined ||
      binding.kind === "unbound" ||
      !routedOnCompiledGroup(scope, cell)
    )
      continue;
    for (const key of cellFixtureKeys(cell)) {
      const admitted = admission(cell, binding.requestModel, key);
      if (admitted !== undefined)
        memberAdmissions.set(admissionKey(cell.id, key), admitted);
    }
  }
  return memberAdmissions;
}

/** Whether a cell's route is one of the compiled authority's own Groups. */
function routedOnCompiledGroup(
  scope: Pick<Scope, "authority" | "bindings">,
  cell: MatrixCell,
) {
  const route = cellRoute(scope, cell);
  return (
    route !== undefined &&
    scope.authority!.deploymentGroups.some(
      (group) => group.groupId === route.groupId,
    )
  );
}

/**
 * zai-record's contract: every key of its Z.ai members is recorded, except
 * a key Z.ai cannot be sent. Such a key stays out only while that holds; a
 * key it can be sent from elsewhere needs a committed recording.
 */
async function assertZaiRecordContract(
  name: string,
  resolved: Scope,
  matrix: readonly MatrixCell[],
  hostView: ReturnType<typeof hostRecordView>,
) {
  const hostRoutes = (cell: MatrixCell) =>
    (cellRoute(resolved, cell)?.deployments ?? []).filter(
      (deployment) => deployment.providerId === hostView.host,
    );
  const recorded = await committedRecordings(
    resolved.cells.flatMap(hostRoutes),
    ZAI_UNRECEIVABLE_KEYS,
    FIXTURES_ROOT,
  );
  const exempt = hostKeyExemptions(
    name,
    ZAI_UNRECEIVABLE_KEYS,
    matrix.filter(
      (cell) =>
        cell.static_limitation === undefined &&
        SCOPE_PREDICATES[ZAI_RECORD_SCOPE]!(
          cell,
          hostView.authority as CompiledAuthorityDocument,
        ) &&
        hostView.members(cell).length > 0,
    ),
    (cell) =>
      isReasoningToolCell(cell)
        ? hostRoutes(cell).map((member) => member.deploymentId)
        : hostView.members(cell),
    hostView.admission,
    (member, key) => recorded.has(admissionKey(member, key)),
    (deploymentId) =>
      hostView.authority.deployments.find(
        (deployment) => deployment.deploymentId === deploymentId,
      )!.upstreamModelId,
  );
  // Admitted bindings remain required even if none of their cells survive
  // the pinned/non-serving filters used to derive fixture needs.
  // The scope records only Z.ai's own members.
  const expectedModels = new Set(
    resolved.cells.flatMap((cell) =>
      hostRoutes(cell).map((deployment) => deployment.upstreamModelId),
    ),
  );
  assertEightKeyRecordingCoverage(
    name,
    expectedModels,
    compiledCellFixtures(resolved, { recording: true }),
    exempt,
  );
}

/**
 * Keys a Z.ai-only run cannot record: only Copilot sends agent-seed, always
 * at medium effort, and on Chat only Copilot and curl's post-tool turn send
 * agent-post-tool, curl's after a forced first call. Z.ai admits neither
 * medium nor a forced call.
 */
const ZAI_UNRECEIVABLE_KEYS: ReadonlySet<string> = Object.freeze(
  new Set(["agent-seed", "agent-post-tool"]),
);

/**
 * The (deployment, key) pairs a committed fixture already records: a file
 * that names the deployment's own provider, wire and key, holding a
 * successful response for its upstream model.
 */
async function committedRecordings(
  deployments: readonly {
    readonly deploymentId: string;
    readonly providerId: string;
    readonly providerDialectId: string;
    readonly upstreamModelId: string;
  }[],
  keys: ReadonlySet<string>,
  root: string,
): Promise<ReadonlySet<string>> {
  const recorded = new Set<string>();
  for (const deployment of deployments) {
    const { provider, wire } = compiledWire(deployment);
    for (const key of keys) {
      const fixture = await loadFixture({ key, provider, wire }, root);
      if (
        fixture?.provider === provider &&
        fixture.wire === wire &&
        fixture.key === key &&
        fixture.responses[deployment.upstreamModelId]?.status === 200
      )
        recorded.add(admissionKey(deployment.deploymentId, key));
    }
  }
  return recorded;
}

/**
 * The (model, key) pairs a host's recording contract may leave out, each
 * proved by the engine's own admission: no cell that sends the key reaches
 * that host member, or a committed recording already holds that member's
 * model for the key. A key that some cell can send to the host otherwise
 * must be recorded.
 */
function hostKeyExemptions(
  scopeName: string,
  keys: ReadonlySet<string>,
  cells: readonly MatrixCell[],
  hostMembers: (cell: MatrixCell) => readonly string[],
  admission: MemberAdmission,
  recorded: (member: string, key: string) => boolean,
  modelOf: (deploymentId: string) => string,
): ReadonlySet<string> {
  const exempt = new Set<string>();
  for (const key of keys) {
    const sending = cells.filter((cell) => cellFixtureKeys(cell).includes(key));
    if (sending.length === 0)
      throw new Error(`${scopeName} exempts ${key}, which no cell sends`);
    for (const cell of sending) {
      const admitted = admission(cell, cell.slug, key);
      for (const member of hostMembers(cell)) {
        const reached = admitted === undefined || admitted.has(member);
        if (reached && !recorded(member, key))
          throw new Error(
            `${scopeName} exempts ${key}, but ${cell.id} can send it to ${member}; record it`,
          );
        exempt.add(admissionKey(modelOf(member), key));
      }
    }
  }
  return exempt;
}

/** Required planned coverage, not a claim that any recording has been made. */
function assertEightKeyRecordingCoverage(
  scopeName: string,
  expectedModels: ReadonlySet<string>,
  needs: readonly {
    readonly model: string;
    readonly tuple: { readonly key: string };
  }[],
  exempt: ReadonlySet<string> = new Set(),
): void {
  const keysByModel = new Map<string, Set<string>>();
  for (const { model, tuple } of needs) {
    const keys = keysByModel.get(model) ?? new Set<string>();
    keys.add(tuple.key);
    keysByModel.set(model, keys);
  }
  const required = [
    "agent-finish",
    "agent-post-tool",
    "agent-seed",
    "agent-summarize",
    "agent-tool",
    "one-shot",
    "transcript-replay-turn1",
    "transcript-replay-turn2",
  ];
  if (
    expectedModels.size === 0 ||
    [...expectedModels].some((model) =>
      required.some(
        (key) =>
          !exempt.has(admissionKey(model, key)) &&
          !keysByModel.get(model)?.has(key),
      ),
    )
  )
    throw new Error(
      `${scopeName} requires the eight-key recording contract for every exposed model`,
    );
}

/**
 * The scope's cells a replay or record run sends to a provider: pinned and
 * gateway-variant-limited cells never run (report-only ones do), and a cell whose
 * family has no pass, a target limitation or a refusal-only rule's refusal,
 * never reaches one. Only these need fixtures, which matters for a key only
 * one client's cells use.
 */
function servedCells(scope: Scope) {
  return scope.cells.filter(
    (cell) =>
      [...(scope.families.get(cell.id) as ReadonlySet<string>)].some(
        (outcome) =>
          SERVED_OUTCOMES.has(outcome) || SERVED_EXPECTATIONS.has(outcome),
      ) &&
      (scope.reportOnly.has(cell.id) ||
        !pinnedCell(cell.id, scope.targetKind, "compiled", scope.pinnedCells)),
  );
}

/** Fixture keys the scope's replay run must have available, deduplicated. */
function requiredFixtureKeys(scope: Scope) {
  const keys = new Set<string>();
  for (const cell of servedCells(scope)) {
    for (const key of cellFixtureKeys(cell)) keys.add(key);
  }
  return [...keys];
}

/**
 * A record run that names hosts loads only their keys, and its target gives
 * only their deployments a credential, so a Group with several hosts records
 * the named member. Every key of every cell must reach a named host, and
 * every named host must be reached.
 */
function recordHostFixtures(
  scope: Scope,
  hosts: readonly string[] | undefined,
) {
  const needs = compiledCellFixtures(scope, { recording: true });
  // A host-record scope records its own host; a flag cannot widen that.
  if (
    scope.recordHosts !== undefined &&
    hosts !== undefined &&
    (hosts.length !== scope.recordHosts.length ||
      hosts.some((host) => !scope.recordHosts!.includes(host)))
  )
    throw new Error(
      `${scope.name} records only ${scope.recordHosts.join(", ")}; record hosts ${hosts.join(", ")} differ`,
    );
  hosts ??= scope.recordHosts;
  if (hosts === undefined) return needs;
  if (hosts.length === 0 || new Set(hosts).size !== hosts.length)
    throw new Error("record hosts must name each host once");
  for (const host of hosts) {
    if (!needs.some(({ tuple }) => tuple.provider === host))
      throw new Error(`record host ${host} serves no Group in this scope`);
  }
  const unreached = [...new Set(needs.map(({ cellId }) => cellId))].filter(
    (cellId) =>
      !needs.some(
        (need) => need.cellId === cellId && hosts.includes(need.tuple.provider),
      ),
  );
  if (unreached.length > 0)
    throw new Error(
      `cells reach no named record host: ${unreached.sort().join(", ")}`,
    );
  assertNamedHostsAdmitEveryKey(needs, hosts);
  return needs.filter(({ tuple }) => hosts.includes(tuple.provider));
}

/**
 * Only the named hosts hold a credential, so a key no named host admits
 * fails the cell there, and its later keys are never sent.
 */
function assertNamedHostsAdmitEveryKey(
  needs: ReturnType<typeof compiledCellFixtures>,
  hosts: readonly string[],
) {
  const at = (need: (typeof needs)[number]) =>
    `${need.cellId} ${need.tuple.key}`;
  const reached = new Set(
    needs.filter((need) => hosts.includes(need.tuple.provider)).map(at),
  );
  const blocked = [...new Set(needs.map(at))].filter(
    (key) => !reached.has(key),
  );
  if (blocked.length > 0)
    throw new Error(
      `named record hosts admit no member for: ${blocked.sort().join(", ")}`,
    );
}

/** Whether one route member needs a fixture for one of a cell's keys. */
function memberNeedsFixture(
  scope: Scope,
  cellId: string,
  deployment: CompiledRoute["deployments"][number],
  tuple: FixtureTuple,
  { recording, root }: { recording: boolean; root: string },
) {
  if (refusesKnownControls(scope, cellId, tuple.key, deployment.deploymentId))
    return false;
  if (
    requiresToolRoundtrip(tuple.key) &&
    !deployment.capabilities.includes("tools.function-roundtrip")
  )
    return false;
  return (
    recording ||
    recordingIsStrict(tuple.provider) ||
    existsSync(fixturePath(tuple, root))
  );
}

/** A member that does not admit a key's known controls is never sent it. */
function refusesKnownControls(
  scope: Scope,
  cellId: string,
  key: string,
  deploymentId: string,
) {
  return (
    scope.memberAdmissions
      ?.get(admissionKey(cellId, key))
      ?.has(deploymentId) === false
  );
}

/** Credentials a record run of this scope needs in the recorder process. */
async function requiredRecordCredentials(
  scope: Scope,
  hosts: readonly string[] | undefined = undefined,
) {
  if (scope.authority !== undefined) {
    // The recorder swaps its own key per provider wire, whatever credential
    // name the compiled deployment reads.
    return [
      ...new Set(
        recordHostFixtures(scope, hosts).map(({ tuple }) => {
          const entry = PROVIDER_WIRES.find(
            (candidate) =>
              candidate.provider === tuple.provider &&
              candidate.wire === tuple.wire,
          );
          if (entry === undefined) {
            throw new Error(`no recorder wire for ${fixtureId(tuple)}`);
          }
          return entry.credential;
        }),
      ),
    ].sort();
  }
  throw new Error("recording requires compiled authority");
}

/**
 * The companions a signing member's recorder signs with beside its key (an
 * AWS access key id, and a session token when one is set), for every member
 * on the recorded hosts that the scope's cells reach.
 */
function recordCompanions(
  scope: Scope,
  hosts: readonly string[] | undefined = undefined,
) {
  const required = new Set<string>();
  const optional = new Set<string>();
  for (const cell of servedCells(scope))
    for (const deployment of cellRoute(scope, cell)?.deployments ?? []) {
      if (hosts !== undefined && !hosts.includes(deployment.providerId))
        continue;
      if (replayUnready(deployment, scope.replayReady)) continue;
      for (const operation of deployment.operations ?? []) {
        const profile = (operation as { authProfile?: { type: string } })
          .authProfile;
        if (profile === undefined) continue;
        const names = companionReferences(profile);
        for (const name of names.required) required.add(name);
        for (const name of names.optional) optional.add(name);
      }
    }
  return { required: [...required].sort(), optional: [...optional].sort() };
}

/**
 * Every (provider, wire, key) fixture a replay of this scope may need. Slugs
 * can route to any of their available deployments, so each attempted cell
 * demands fixtures for every provider its slug could select, on the wire
 * that provider emits for the cell's public protocol.
 */
async function requiredFixtures(scope: Scope) {
  const needs = compiledCellFixtures(scope);
  const tuples: Map<string, FixtureTuple> = new Map();
  for (const { tuple } of needs) tuples.set(fixtureId(tuple), tuple);
  return [...tuples.values()];
}

/**
 * On a compiled scope, each attempted cell's fixtures and the upstream model
 * a replay must hold a recording for: every deployment its route can pick,
 * on the wire that deployment's group emits. A recording needs every one,
 * the partly recorded hosts' missing keys included.
 */
function compiledCellFixtures(
  scope: Scope,
  { recording = false, root = FIXTURES_ROOT } = {},
) {
  const needs: {
    cellId: string;
    model: string;
    tuple: FixtureTuple;
  }[] = [];
  for (const cell of servedCells(scope)) {
    const route = cellRoute(scope, cell);
    // An inadmissible tool request reaches no member and needs no recording.
    if (
      route !== undefined &&
      route.deployments.length === 0 &&
      isReasoningToolCell(cell)
    )
      continue;
    if (
      route === undefined ||
      !frontedRoute(route, undefined, scope.replayReady)
    ) {
      // A gate scope attempts unbound and unrecorded cells so they fail;
      // they reach no recording and need no fixture.
      if (scope.gate) continue;
      throw new Error(
        `${cell.id} is attempted but has no fronted compiled route`,
      );
    }
    // A replay-unready member is unready in replay and is recorded nowhere yet.
    for (const deployment of route.deployments) {
      if (!replayUnready(deployment, scope.replayReady))
        retainMemberFixtures(cell, deployment);
    }
  }
  return needs;

  function retainMemberFixtures(
    cell: MatrixCell,
    deployment: CompiledRoute["deployments"][number],
  ) {
    const { provider, wire } = compiledWire(deployment);
    for (const key of cellFixtureKeys(cell)) {
      const tuple = { key, provider, wire };
      if (
        !memberNeedsFixture(scope, cell.id, deployment, tuple, {
          recording,
          root,
        })
      )
        continue;
      needs.push({
        cellId: cell.id,
        model: deployment.upstreamModelId,
        tuple,
      });
    }
  }
}

/**
 * Cells of a scope a replay would serve from another model's recording, with
 * what it would serve instead (the replay server stands in the
 * lexicographically first recorded model). Such a cell proves transport
 * only. The attribution is static: the harness cannot see which cell sent a
 * provider request, but it knows which upstream models a cell's route (or,
 * on a legacy scope, its slug) can reach.
 */
async function replayExposure(
  scope: Scope,
  fixtures: Readonly<Record<string, Fixture>>,
): Promise<ReadonlyMap<string, readonly ReplayFallback[]>> {
  const exposure = new Map<string, ReplayFallback[]>();
  const needs = compiledCellFixtures(scope);
  for (const { cellId, model, tuple } of needs) {
    const fixture = fixtures[fixtureId(tuple)];
    if (fixture === undefined) {
      throw new Error(`no loaded fixture for ${fixtureId(tuple)}`);
    }
    const recorded = recordedModels(fixture);
    // A thinking-only recording can serve a thinking request. Actual
    // variant eligibility and fallback serves are checked by the double.
    if (
      recorded.includes(model) ||
      (tuple.wire === "messages" &&
        fixture.responses[thinkingVariantKey(model)] !== undefined)
    )
      continue;
    const entries = exposure.get(cellId) ?? [];
    if (
      !entries.some(
        (entry) =>
          entry.fixture === fixtureId(tuple) && entry.requested_model === model,
      )
    ) {
      entries.push({
        fixture: fixtureId(tuple),
        requested_model: model,
        served_model: recorded[0] ?? null,
      });
    }
    exposure.set(cellId, entries);
  }
  return exposure;
}

/**
 * The exposure narrowed to the fallback serves the double actually made. A
 * legacy prediction counts every member and every key, but a strategy may
 * reach only its first member in replay, so only a predicted serve the
 * double also reports marks a cell. The double reports serves per fixture
 * and model, not per cell: every cell predicting a served (fixture, model)
 * is marked, whichever of them the double actually served.
 */
function observedExposure(
  exposure: ReadonlyMap<string, readonly ReplayFallback[]>,
  observed: readonly FallbackServe[],
) {
  const served = new Set(
    observed.map(
      ({ fixture, requestedModel }) => `${fixture}\0${requestedModel}`,
    ),
  );
  const narrowed = new Map<string, readonly ReplayFallback[]>();
  for (const [cellId, entries] of exposure) {
    const kept = entries.filter(({ fixture, requested_model }) =>
      served.has(`${fixture}\0${requested_model}`),
    );
    if (kept.length > 0) narrowed.set(cellId, kept);
  }
  return narrowed;
}

/**
 * A compiled exposure as the suite recorded it: each cell's fallbacks as its
 * row states them, after ModelGroup members that refused every request it
 * sent were dropped. A cell with no row keeps its prediction.
 */
function recordedExposure(
  exposure: ReadonlyMap<string, readonly ReplayFallback[]>,
  rows: ReadonlyMap<string, { replay_fallback?: unknown }>,
) {
  const recorded = new Map<string, readonly ReplayFallback[]>();
  for (const [cellId, predicted] of exposure) {
    const row = rows.get(cellId);
    if (row === undefined) {
      recorded.set(cellId, predicted);
    } else if (
      Array.isArray(row.replay_fallback) &&
      row.replay_fallback.length > 0
    ) {
      recorded.set(cellId, row.replay_fallback as ReplayFallback[]);
    }
  }
  return recorded;
}

/**
 * Observed fallback serves no exposed cell accounts for. Non-empty means the
 * static attribution missed a route, so the run's fallback dispositions
 * cannot be trusted.
 */
function unattributedFallbacks(
  exposure: ReadonlyMap<string, readonly ReplayFallback[]>,
  observed: readonly FallbackServe[],
) {
  const predicted = new Set(
    [...exposure.values()]
      .flat()
      .map(({ fixture, requested_model }) => `${fixture}\0${requested_model}`),
  );
  return observed.filter(
    ({ fixture, requestedModel }) =>
      !predicted.has(`${fixture}\0${requestedModel}`),
  );
}

/** The scope facts stamped into a run's mock-run.json marker. */
function scopeStamp(scope: Scope) {
  return {
    cell_count: scope.cellIds.length,
    filter_sha256: createHash("sha256")
      .update(scope.nameFilter ?? "")
      .digest("hex"),
    matrix_manifest_hash: scope.matrixHash,
    matrix_contract: scope.matrixContract,
    name: scope.name,
    ...(scope.shard === undefined ? {} : { shard: scope.shard }),
    slug_source: scope.slugSource,
    ...(scope.gate ? { gate: true } : {}),
    ...(scope.liveExcludedSlugs.length > 0
      ? { live_excluded_slugs: [...scope.liveExcludedSlugs] }
      : {}),
  };
}

/**
 * The scope a gate step's run resolved to. Only a record run takes a live
 * slug exclusion, so the live gate reads its record runs back with the
 * cells they ran.
 */
function gateStepScope(
  step: Pick<GateStep, "scope" | "target" | "cellIds"> & {
    runtime?: "legacy" | "compiled";
  },
  {
    kind,
    gate,
    environment,
  }: {
    kind: "mocked" | "record";
    gate: boolean;
    environment: Record<string, string>;
  },
) {
  if (
    ["worker", "gateway"].includes(step.target) &&
    step.runtime === "legacy"
  ) {
    throw new Error(
      "historical legacy target evidence requires its source revision; current targets are compiled",
    );
  }
  return resolveScope(step.scope, {
    environment,
    gate,
    record: kind === "record",
    parityExceptions: PARITY_EXCEPTIONS,
    targetKind: step.target,
    ...(step.cellIds === undefined ? {} : { cellIds: step.cellIds }),
  });
}

/**
 * How to resolve a stamped run's scope again: the stamp, never this shell,
 * says how the run bound its slugs and which slugs it left out.
 */
function stampedScopeOptions(stampScope: RunScope) {
  if (
    stampScope.matrix_contract !== "ordinary" &&
    stampScope.matrix_contract !== "mocked-phased"
  ) {
    throw new Error(
      "a scope stamp must name its ordinary or mocked-phased matrix contract",
    );
  }
  const excluded = stampScope.live_excluded_slugs ?? [];
  return {
    gate: stampScope.gate === true,
    record: stampScope.matrix_contract === "ordinary",
    ...(stampScope.shard === undefined ? {} : { shard: stampScope.shard }),
    environment: {
      ...(stampScope.slug_source === undefined
        ? {}
        : { AA_ROUTER_INTEGRATION_SLUG_SOURCE: stampScope.slug_source }),
      ...(excluded.length === 0
        ? {}
        : { [LIVE_EXCLUDED_SLUGS_ENV]: excluded.join(",") }),
    },
  };
}

/**
 * Parse the shared mock CLI surface: --scope <name>, --target <kind> and,
 * where allowed, --cells <file>. Returns { scopeName, targetKind, cellsFile }
 * or exits with usage on unknown arguments.
 */
function parseMockArguments(
  argv: string[],
  {
    targetKinds,
    allowCells = false,
    usage,
  }: {
    targetKinds?: readonly string[];
    allowCells?: boolean;
    usage: string;
  },
) {
  let scopeName = "all";
  let scopeNamed = false;
  let cellsFile: string | undefined;
  const allowedTargets = targetKinds ?? MATRIX_TARGET_KINDS;
  if (
    allowedTargets.length === 0 ||
    allowedTargets.some((kind) => !MATRIX_TARGET_KINDS.includes(kind))
  ) {
    console.error(
      `${usage} (owner targets must be nonempty matrix target kinds)`,
    );
    process.exit(2);
  }
  let targetKind =
    targetKinds === undefined ? DEFAULT_TARGET_KIND : (targetKinds[0] ?? "");
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--scope") {
      scopeName = argv[index + 1] ?? "";
      scopeNamed = true;
      index += 1;
    } else if (allowCells && argument === "--cells") {
      cellsFile = argv[index + 1];
      if (cellsFile === undefined || cellsFile === "") {
        console.error(`${usage} (--cells takes a cell list file)`);
        process.exit(2);
      }
      index += 1;
    } else if (argument === "--target") {
      targetKind = argv[index + 1] ?? "";
      index += 1;
    } else {
      console.error(`${usage} (unknown: ${argument})`);
      process.exit(2);
    }
  }
  if (cellsFile !== undefined && scopeNamed) {
    console.error(`${usage} (--cells runs its own list; it takes no --scope)`);
    process.exit(2);
  }
  if (!SCOPE_NAMES.includes(scopeName)) {
    console.error(
      `${usage} (unknown scope: ${scopeName}; expected ${SCOPE_NAMES.join(", ")})`,
    );
    process.exit(2);
  }
  if (!allowedTargets.includes(targetKind)) {
    console.error(
      `${usage} (unknown target: ${targetKind}; expected ${allowedTargets.join(", ")})`,
    );
    process.exit(2);
  }
  return { scopeName, targetKind, cellsFile };
}

export {
  CONFIGURED_REPLAY_SCOPES,
  DEEPINFRA_NEW_MODELS_RECORD_SCOPE,
  DEEPINFRA_NEW_MODEL_SLUGS,
  assertEightKeyRecordingCoverage,
  assertNamedHostsAdmitEveryKey,
  committedRecordings,
  hostKeyExemptions,
  hostRecordView,
  FIREWORKS_RECORD_SCOPE,
  xaiRecordScope,
  XAI_RECORD_SCOPES,
  XAI_RESPONSES_FINISH_RECORD_SCOPE,
  XAI_RESPONSES_INCLUDE_RECORD_SCOPE,
  XAI_RESPONSES_MESSAGES_RECORD_SCOPE,
  XAI_RESPONSES_RECORD_SCOPE,
  FAST_MEMBER_RECORD_CELLS,
  LIVE_EXCLUDED_SLUGS_ENV,
  LIVE_FOLLOWUP_CELLS,
  LIVE_MEMBER_CELLS,
  LIVE_MEMBER_RESPONSES_CELLS,
  LIVE_RECORD_CELLS,
  LIVE_RECORD_FOLLOWUP_CELLS,
  LIVE_RECORD_MODELS,
  LIVE_MEMBER_MODELS,
  LIVE_SLUG_EXCLUSIONS,
  FAST_MEMBER_RECORD_MODELS,
  XAI_RECORD_MODEL,
  exchangeCountWarning,
  exclusionRecord,
  landedExchangeMinimum,
  COMPILED_PINNED_CELLS,
  PARITY_EXCEPTIONS,
  pinnedCell,
  PROXY_AVAILABLE_CREDENTIALS,
  CELLS_SCOPE,
  PINNED_LIVE_SCOPE,
  REPLAY_PARTITION_SCOPES,
  SCOPE_NAMES,
  recordFor,
  cellFixtureKeys,
  cellRoute,
  compiledCellFixtures,
  parityException,
  parityExceptionMatched,
  parityExceptionProblems,
  parseMockArguments,
  readCellList,
  recordOutputs,
  replayExposure,
  requiredFixtureKeys,
  requiredFixtures,
  hostRecordMember,
  requiredRecordCredentials,
  recordCompanions,
  gateStepScope,
  resolveScope,
  routeServesOnly,
  stampedScopeOptions,
  admissionRules,
  admissionRefusals,
  toolRoundtripUnadmitted,
  scopeStamp,
  observedExposure,
  recordedExposure,
  unattributedFallbacks,
  unauditedPins,
};
export type { LiveSlugExclusion, ParityException };
